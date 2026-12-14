// Social Manager S7 — Analytics, continuous improvement and the owner dashboard: the one attribution rule (cid within
// the window, click-through, one campaign, cancellations reconciled), revenue / CPA / ROAS / net contribution (UNKNOWN
// without VAT % or the AI €/$ rate — never guessed), OTA commission saved with the configured rates, incremental only
// with a baseline + sample + 95 % interval, the A/B registry (no early winner, minimum sample, rule-picked winner), the
// weekly review (report + Approval Center proposals, idempotent, never touching a budget), the ONE kill-switch source of
// truth (master 'all' stops ads and inbox auto-send) and the signed marketing cron.
// PGlite on the real schema, fake Meta client, fake inbox deps; global fetch throws for the whole file (no network).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import {
  ATTRIBUTION_RULE, AB_SAMPLE, NEVER_AUTOMATIC_EL, aiCostCents, attribute, attributionRuleEl, baselineWindows, campaignRows, evaluateAbTest, exVat, incrementalEstimate,
  netContribution, normalizeAbDefinition, previousWeek, validateAbDefinition, weeklyProposals, weeklyReportText, type BookingMoney, type CampaignRow, type ReviewFacts,
} from "../lib/marketing/analytics-core.ts";
import {
  AnalyticsError, concludeAbTest, createAbTest, decideProposal, getAbTest, incrementalForCampaign, latestReport, listProposals, marketingMetrics, runWeeklyReview,
  saveAnalyticsSettings, startAbTest, stopAbTest, type Q,
} from "../lib/marketing/analytics.ts";
import { adsKill, adsKillState, inboxAutoSendKilled, inboxKillReason, killStatus } from "../lib/marketing/kill-switches.ts";
import { engageKillSwitch, listKillSwitches, releaseKillSwitch } from "../lib/marketing/studio.ts";
import {
  activateCampaign, appLimits, createAdDraft, createOnMeta, decideAdCampaign, expectedCost, getAdCampaign, pauseForKillSwitch, runAdsGuard, setAdsKillSwitch, submitAdForApproval,
  type Actor, type AdProposal, type CreateContext, type GuardContext,
} from "../lib/marketing/ads-core.ts";
import { createFakeMetaAdsClient, type FakeMetaAdsClient } from "../lib/marketing/meta-ads-client.ts";
import { factLinesFromAssistant, type HotelFacts } from "../lib/marketing/inbox-core.ts";
import { inboxAutoSendGate, processInbound, setActivation, type InboxDeps, type SendRequest } from "../lib/marketing/inbox.ts";
import type { LiveAvailability } from "../lib/marketing/booking-links-core.ts";
import { APPROVAL_SOURCES, DECIDABLE, decide, loadApprovals, loadDecidableItems } from "../lib/approval-center-core.ts";
import { athensToUtc } from "../lib/marketing/calendar-core.ts";
import { can } from "../lib/security/permissions.ts";
import { CYCLE_OWNERS_SQL, cycleOwners, cycleSignature, parseCycleBody, runMarketingCycle, validCycleSignature } from "../scripts/marketing-cycle-core.mjs";

const realFetch = globalThis.fetch;
globalThis.fetch = (() => { throw new Error("NETWORK_FORBIDDEN_IN_TESTS"); }) as typeof fetch;
test.after(() => { globalThis.fetch = realFetch; });

const O = "hotel-corali";
const DAY = 86_400_000;
const TODAY = "2027-05-12";
const WEEK = previousWeek(TODAY);
const at = (date: string, time = "12:00") => athensToUtc(date, time);
const ownerMay = (p: string) => can("owner", p as never);

async function db() {
  const d = new PGlite();
  await d.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const q: Q = async (sql, params) => (await d.query(sql, params)) as { rows: Record<string, unknown>[] };
  await d.query(`INSERT INTO pms_staff_users(id,owner_id,username,display_name,email,password_hash,totp_secret,role,active,created_at,updated_at) VALUES(1,$1,'eleni','Ελένη','o@x','h','','owner',1,1,1),(2,$1,'maria','Μαρία','m@x','h','','reception',1,1,1)`, [O]);
  return { d, q };
}

type B = { ref: string; created: number; total: number; channel?: string; status?: string; cid?: string | null; lead?: string | null; landing?: number | null; cancelledAt?: number | null; country?: string; checkIn?: string; checkOut?: string };
async function booking(q: Q, b: B) {
  const r = await q(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,channel,status,total_cents,balance_cents,adults,children,created_at,cid,lead_id,landing_at,cancelled_at,guest_country)
    VALUES($1,$2,'G',$3,$4,$5,$6,$7,0,2,0,$8,$9,$10,$11,$12,$13) RETURNING id`,
  [O, b.ref, b.checkIn ?? "2027-07-01", b.checkOut ?? "2027-07-05", b.channel ?? "direct", b.status ?? "confirmed", b.total, b.created, b.cid ?? null, b.lead ?? null, b.landing ?? null, b.cancelledAt ?? null, b.country ?? "DE"]);
  return Number(r.rows[0].id);
}
async function adCampaignRow(q: Q, cid: string, over: { runFrom?: string; runUntil?: string; activatedAt?: number | null; countries?: string[] } = {}) {
  const r = await q(`INSERT INTO ad_campaigns(owner_id,name,cid,objective,stay_from,stay_to,run_from,run_until,daily_budget_cents,lifetime_budget_cents,expected_cost_cents,measurement,proposal_json,content_hash,status,activated_at,created_at,updated_at)
    VALUES($1,$2,$3,'OUTCOME_TRAFFIC','2027-07-01','2027-07-05',$4,$5,1000,10000,0,'cid_clicks_bookings',$6,'h','draft',$7,1,1) RETURNING id`,
  [O, `Καμπάνια ${cid}`, cid, over.runFrom ?? WEEK.start, over.runUntil ?? WEEK.end, JSON.stringify({ audience: { countries: over.countries ?? [] } }), over.activatedAt ?? null]);
  return Number(r.rows[0].id);
}
const spend = (q: Q, campaignId: number, day: string, cents: number, clicks: number, impressions = clicks * 20) =>
  q(`INSERT INTO ad_spend_daily(owner_id,campaign_id,day,spend_cents,impressions,clicks,synced_at) VALUES($1,$2,$3,$4,$5,$6,1)`, [O, campaignId, day, cents, impressions, clicks]);

// ───────────────────────────── pure: the attribution rule ─────────────────────────────

test("attribution rule: cid within the window, click-through only, one campaign per booking, cid before lead", () => {
  const t = Date.UTC(2027, 4, 5, 10);
  assert.deepEqual(attribute({ createdAt: t, cid: "ads-jul", leadId: "L5", landingAt: t - 2 * DAY }, 7), { campaign: "ads-jul", via: "cid", reason: "CID_CLICK_IN_WINDOW" }, "one campaign: the cid wins over the lead");
  assert.equal(attribute({ createdAt: t, cid: null, leadId: "L5", landingAt: t - 3_600_000 }, 7).campaign, "inbox");
  assert.equal(attribute({ createdAt: t, cid: "ads-jul", leadId: null, landingAt: null }, 7).reason, "NO_CLICK", "no recorded click → not attributed (no view-through)");
  assert.equal(attribute({ createdAt: t, cid: "ads-jul", leadId: null, landingAt: t - 8 * DAY }, 7).reason, "OUTSIDE_WINDOW");
  assert.equal(attribute({ createdAt: t, cid: "ads-jul", leadId: null, landingAt: t - 8 * DAY }, 14).reason, "CID_CLICK_IN_WINDOW", "the window is the owner's setting");
  assert.equal(attribute({ createdAt: t, cid: "ads-jul", leadId: null, landingAt: t + 10 * 60_000 }, 7).reason, "OUTSIDE_WINDOW", "a click after the booking is not its cause");
  assert.equal(attribute({ createdAt: t, cid: null, leadId: "not-a-lead", landingAt: t }, 7).reason, "NO_CAMPAIGN");
  assert.equal(ATTRIBUTION_RULE.clickThroughOnly, true);
  assert.match(attributionRuleEl(7), /ΜΙΑ μόνο καμπάνια/);
  assert.match(attributionRuleEl(7), /7 ημέρες/);
});

const money = (over: Partial<BookingMoney>): BookingMoney => ({ id: 1, channel: "direct", counted: true, checkIn: "2027-07-01", roomCents: 40000, revenueCents: 40000, commissionCents: 0, feeCents: 0, variableCostCents: 0, refundedCents: 0, retainedCents: 0, commissionBasis: "none", flags: [], ...over });

test("per campaign: CPA, ROAS (ex VAT), cancellations; net contribution UNKNOWN without VAT % or the AI rate", () => {
  const rows = campaignRows([
    { campaign: "ads-jul", money: money({ id: 1 }) },
    { campaign: "ads-jul", money: money({ id: 2, counted: false, revenueCents: 0, roomCents: 0, retainedCents: 5000 }) },
    { campaign: "inbox", money: money({ id: 3, revenueCents: 20000, roomCents: 20000 }) },
  ], [{ cid: "ads-jul", name: "Ιούλιος", spendCents: 10000, clicks: 120, impressions: 3000 }, { cid: "ads-dead", name: "Νεκρή", spendCents: 5000, clicks: 80, impressions: 2000 }], null);
  const jul = rows.find((r) => r.campaign === "ads-jul")!;
  assert.equal(jul.confirmed, 1);
  assert.equal(jul.cancelled, 1);
  assert.equal(jul.retainedFromCancellationsCents, 5000, "a cancellation keeps only what the hotel retained, not revenue");
  assert.equal(jul.cpaCents, 10000);
  assert.equal(jul.roas, null, "no VAT % → no ROAS");
  assert.equal(jul.roasGrossOfVat, 4);
  assert.ok(jul.flags.includes("VAT_NOT_SET"));
  assert.ok(rows.find((r) => r.campaign === "ads-dead")!.flags.includes("NO_CONFIRMED_BOOKINGS"));
  assert.equal(rows.find((r) => r.campaign === "inbox")!.kind, "inbox");
  const unknown = netContribution(rows, { vatPercent: null, aiCostCents: 0 });
  assert.equal(unknown.cents, null);
  assert.deepEqual(unknown.reasons, ["VAT_NOT_SET"]);
  assert.deepEqual(netContribution(rows, { vatPercent: 13, aiCostCents: null }).reasons, ["AI_EUR_RATE_NOT_SET"]);
  const withVat = campaignRows([{ campaign: "ads-jul", money: money({}) }], [{ cid: "ads-jul", name: "Ιούλιος", spendCents: 10000, clicks: 120, impressions: 3000 }], 13);
  assert.equal(withVat[0].revenueExVatCents, exVat(40000, 13));
  assert.equal(withVat[0].roas, Math.round((exVat(40000, 13)! / 10000) * 100) / 100);
  const net = netContribution(withVat, { vatPercent: 13, aiCostCents: 90 });
  assert.equal(net.cents, exVat(40000, 13)! - 10000 - 90);
  assert.equal(aiCostCents(1_000_000, 0.9), 90, "$1 at 0.9 €/$ = 90 cents");
  assert.equal(aiCostCents(1_000_000, null), null, "a cost without a rate is never guessed");
  assert.equal(aiCostCents(0, null), 0);
});

test("incremental: never claimed without a sample; with one, a 95 % interval and the sample size", () => {
  const small = incrementalEstimate("stly", { count: 3, days: 7 }, { count: 2, days: 7 }, 10);
  assert.equal(small.status, "insufficient_sample");
  assert.equal(small.lift, null);
  assert.equal(small.sample, 5);
  const noBase = incrementalEstimate("pre_campaign_pace", { count: 30, days: 7 }, { count: 0, days: 7 }, 10);
  assert.equal(noBase.status, "insufficient_sample", "no baseline bookings → nothing to compare with");
  const big = incrementalEstimate("stly", { count: 60, days: 14 }, { count: 30, days: 14 }, 10);
  assert.equal(big.status, "positive");
  assert.equal(big.lift, 30);
  assert.ok(big.ci95 && big.ci95[0] > 0 && big.ci95[1] > big.ci95[0]);
  assert.equal(big.sample, 90);
  assert.equal(incrementalEstimate("stly", { count: 22, days: 14 }, { count: 20, days: 14 }, 10).status, "inconclusive");
  assert.equal(incrementalEstimate("holdout", { count: 1, days: 0 }, { count: 1, days: 7 }, 1).status, "not_measurable");
  const w = baselineWindows("2027-07-05", "2027-07-11");
  assert.deepEqual(w, { stly: { from: "2026-07-06", to: "2026-07-12" }, pre: { from: "2027-06-28", to: "2027-07-04" }, days: 7 });
});

// ───────────────────────────── A/B registry (pure) ─────────────────────────────

const AB = { name: "Φωτογραφία πισίνας vs θάλασσας", hypothesis: "Η θάλασσα φέρνει περισσότερες κρατήσεις", kpi: "bookings", baselineValue: 4, minSamplePerArm: 10, startDate: "2027-05-13", endDate: "2027-06-02", audience: "DE/AT 25-60, ζευγάρια", arms: [{ key: "A", cid: "ab-pool", label: "Πισίνα" }, { key: "B", cid: "ab-sea", label: "Θάλασσα" }] };

test("A/B definition: KPI, baseline, duration, audience, minimum sample, unique arms — all required up front", () => {
  assert.deepEqual(validateAbDefinition(normalizeAbDefinition(AB), TODAY), []);
  const bad = validateAbDefinition(normalizeAbDefinition({ ...AB, kpi: "likes", baselineValue: -1, audience: "", startDate: "2027-05-01", endDate: "2027-05-04", arms: [{ key: "A", cid: "x" }] }), TODAY);
  for (const code of ["KPI_REQUIRED", "BASELINE_REQUIRED", "AUDIENCE_REQUIRED", "START_IN_PAST", "DURATION_TOO_SHORT", "ARMS_2_TO_4"]) assert.ok(bad.includes(code), code);
  assert.ok(validateAbDefinition(normalizeAbDefinition({ ...AB, minSamplePerArm: 3 }), TODAY).includes("MIN_SAMPLE_TOO_LOW"), `floor ${AB_SAMPLE.bookings.floor} bookings`);
  assert.ok(validateAbDefinition(normalizeAbDefinition({ ...AB, endDate: "2027-09-30" }), TODAY).includes("DURATION_TOO_LONG"));
  assert.ok(validateAbDefinition(normalizeAbDefinition({ ...AB, arms: [AB.arms[0], { ...AB.arms[1], cid: "ab-pool" }] }), TODAY).includes("ARMS_NOT_UNIQUE"));
});

test("A/B decision: no early winner, minimum sample in every arm, winner only at p < alpha (picked by the rule)", () => {
  const d = normalizeAbDefinition(AB);
  const arms = (a: number, b: number) => [{ key: "A", bookings: a, revenueCents: a * 30000, clicks: 500, impressions: 10000, spendCents: 20000 }, { key: "B", bookings: b, revenueCents: b * 30000, clicks: 500, impressions: 10000, spendCents: 20000 }];
  assert.equal(evaluateAbTest(d, arms(5, 40), "2027-05-12").state, "not_started");
  const early = evaluateAbTest(d, arms(5, 40), "2027-05-20");
  assert.equal(early.state, "too_early", "even a huge difference is not a winner before the end date");
  assert.equal(early.winner, null);
  assert.equal(evaluateAbTest(d, arms(5, 40), "2027-06-02").state, "too_early", "the end date itself is still running");
  assert.equal(evaluateAbTest(d, arms(5, 40), "2027-06-03").state, "insufficient_sample", "arm A under the minimum sample");
  const win = evaluateAbTest(d, arms(12, 40), "2027-06-03");
  assert.equal(win.state, "winner");
  assert.equal(win.winner, "B");
  assert.ok(win.pValue !== null && win.pValue < 0.05);
  assert.equal(evaluateAbTest(d, arms(18, 21), "2027-06-03").state, "no_clear_winner");
});

// ───────────────────────────── weekly proposals (pure) ─────────────────────────────

const row = (over: Partial<CampaignRow>): CampaignRow => ({ campaign: "ads-x", name: "X", kind: "ads", attributed: 0, confirmed: 0, cancelled: 0, revenueCents: 0, revenueExVatCents: 0, commissionCents: 0, feeCents: 0, variableCostCents: 0, retainedFromCancellationsCents: 0, spendCents: 0, clicks: 0, impressions: 0, cpaCents: null, roas: null, roasGrossOfVat: null, contributionBeforeAiCents: null, flags: [], ...over });

test("weekly proposals: conservative rules, every one says nothing is automatic; a budget idea never raises a budget", () => {
  const f: ReviewFacts = {
    weekStart: WEEK.start, weekEnd: WEEK.end,
    campaigns: [
      row({ campaign: "ads-dead", name: "Νεκρή", spendCents: 4000, clicks: 90 }),
      row({ campaign: "ads-good", name: "Καλή", confirmed: 4, revenueCents: 160000, revenueExVatCents: 141593, spendCents: 20000, clicks: 300, roas: 7.08, contributionBeforeAiCents: 100000 }),
      row({ campaign: "ads-small", name: "Μικρή", spendCents: 500, clicks: 10 }),
    ],
    net: netContribution([], { vatPercent: null, aiCostCents: 0 }),
    opportunities: [{ id: "gap-2027-06", title: "Κενό Ιουνίου" }], scheduledNext14: 0,
    inbox: { unchangedPercent: 95, sample: 40, activationStep: 1 },
    abTests: [],
  };
  const p = weeklyProposals(f);
  const kinds = p.map((x) => `${x.kind}:${x.dedupeKey}`);
  assert.ok(kinds.includes("pause:pause:ads-dead"));
  assert.ok(kinds.includes("budget:budget:ads-good"));
  assert.ok(!kinds.some((k) => k.includes("ads-small")), "too little spend for a conclusion → no proposal");
  assert.ok(kinds.some((k) => k.startsWith("content:")));
  assert.ok(kinds.includes("strategy:inbox:step2-test"));
  assert.ok(kinds.some((k) => k.startsWith("strategy:measurement:")), "missing VAT % → a measurement proposal, not a guess");
  for (const x of p) { assert.ok(x.uncertaintyEl.length > 20, `${x.dedupeKey} states its uncertainty`); assert.ok(x.reasoningEl.length > 20); }
  const budget = p.find((x) => x.kind === "budget")!;
  assert.match(budget.reasoningEl, /ΔΕΝ αυξάνει ποτέ μόνη της/);
  assert.match(budget.reasoningEl, new RegExp(NEVER_AUTOMATIC_EL.slice(0, 40)));
  assert.match(budget.uncertaintyEl, /incremental/);
});

// ───────────────────────────── database: metrics ─────────────────────────────

async function seedWeek(q: Q) {
  const created = at(WEEK.start, "12:00"), mid = at(WEEK.start, "12:00") + 2 * DAY;
  await q(`INSERT INTO channel_commissions(owner_id,channel,commission_percent,payment_fee_percent,updated_at) VALUES($1,'booking.com',15,0,1)`, [O]);
  const camp = await adCampaignRow(q, "ads-jul");
  await spend(q, camp, WEEK.start, 6000, 70);
  await spend(q, camp, WEEK.end, 4000, 50);
  await booking(q, { ref: "A", created, total: 40000, cid: "ads-jul", landing: created - DAY });            // attributed, confirmed
  await booking(q, { ref: "B", created: mid, total: 50000, cid: "ads-jul", landing: mid - 10 * DAY });       // outside the window
  await booking(q, { ref: "C", created: mid, total: 20000, lead: "L5", landing: mid - 3_600_000 });         // inbox lead
  await booking(q, { ref: "D", created: mid, total: 30000, cid: "ads-jul", landing: mid - DAY, status: "cancelled", cancelledAt: mid + DAY }); // attributed, cancelled
  await booking(q, { ref: "E", created: mid, total: 30000 });                                                // direct, no campaign
  await booking(q, { ref: "F", created: mid, total: 50000, channel: "Booking.com" });                       // OTA
  await booking(q, { ref: "G", created: created - 20 * DAY, total: 10000, cid: "ads-jul", landing: created - 21 * DAY, status: "cancelled", cancelledAt: mid }); // older campaign booking cancelled now
  await q(`INSERT INTO marketing_leads(owner_id,platform,sender_id,status,sla_due_at,last_inbound_at,created_at,updated_at) VALUES($1,'instagram','IG1','new',$2,$2,$2,$2),($1,'instagram','IG2','new',$2,$2,$2,$2)`, [O, mid]);
  return camp;
}

test("metrics of a week: funnel, attributed vs not, cancellations reconciled, CPA / ROAS, commission saved, net UNKNOWN → known", async () => {
  const { d, q } = await db();
  await seedWeek(q);
  let m = await marketingMetrics(q, O, WEEK.start, WEEK.end);
  assert.equal(m.funnel.visits, null, "booking-engine visits are not tracked → UNKNOWN");
  assert.equal(m.funnel.visitsReason, "NOT_TRACKED");
  assert.equal(m.funnel.leads, 2);
  assert.equal(m.funnel.clicks, 120);
  assert.equal(m.totals.bookingsCreated, 6, "G was created before the week");
  assert.equal(m.totals.attributed, 3, "A, C (inbox) and D");
  assert.equal(m.attributionReasons.OUTSIDE_WINDOW, 1);
  assert.equal(m.totals.confirmed, 2);
  assert.equal(m.totals.cancelled, 1);
  assert.equal(m.totals.reconciledCancellations, 1, "G: an earlier campaign booking cancelled this week is reported");
  const jul = m.campaigns.find((c) => c.campaign === "ads-jul")!;
  assert.equal(jul.confirmed, 1);
  assert.equal(jul.cancelled, 1);
  assert.equal(jul.revenueCents, 40000, "the cancelled booking brings no revenue");
  assert.equal(jul.spendCents, 10000);
  assert.equal(jul.cpaCents, 10000);
  assert.equal(jul.roas, null);
  assert.equal(m.campaigns.find((c) => c.campaign === "inbox")!.revenueCents, 20000);
  assert.equal(m.net.cents, null);
  assert.ok(m.net.reasons.includes("VAT_NOT_SET"));
  assert.equal(m.saved.referenceOta, "booking.com");
  assert.equal(m.saved.basis, "configured");
  assert.equal(m.saved.bookings, 4, "A, B, C and E — every confirmed direct booking (not the OTA one, not the cancelled one)");
  assert.equal(m.saved.cents, Math.round(40000 * 0.15) + Math.round(50000 * 0.15) + Math.round(20000 * 0.15) + Math.round(30000 * 0.15));
  assert.equal(m.savedAttributed.cents, Math.round(40000 * 0.15) + Math.round(20000 * 0.15));
  assert.equal(m.viewThrough.value, null);

  // AI cost without the €/$ rate → still unknown; with it → known.
  await q(`INSERT INTO ai_usage(owner_id,feature,cost_micros,status,created_at) VALUES($1,'marketing_inbox',1000000,'ok',$2)`, [O, at(WEEK.start, "13:00")]);
  await saveAnalyticsSettings(q, O, { vatPercent: 13 }, 1);
  m = await marketingMetrics(q, O, WEEK.start, WEEK.end);
  assert.deepEqual(m.net.reasons, ["AI_EUR_RATE_NOT_SET"]);
  await q(`INSERT INTO ai_budget(owner_id,eur_per_usd,updated_at) VALUES($1,0.9,1)`, [O]);
  m = await marketingMetrics(q, O, WEEK.start, WEEK.end);
  assert.equal(m.ai.costCents, 90);
  assert.equal(m.net.known, true);
  const p = m.net.parts;
  assert.equal(p.revenueExVatCents, exVat(60000, 13));
  assert.equal(p.adsSpendCents, 10000);
  assert.equal(m.net.cents, (p.revenueExVatCents as number) - p.commissionCents - p.feeCents - p.variableCostCents - p.adsSpendCents - 90);
  assert.equal(m.campaigns.find((c) => c.campaign === "ads-jul")!.roas, Math.round((exVat(40000, 13)! / 10000) * 100) / 100);
  await assert.rejects(saveAnalyticsSettings(q, O, { vatPercent: 99 }, 1), (e: AnalyticsError) => e.code === "INVALID_SETTINGS" && e.problems.includes("VAT_0_30"));
  await d.close();
});

test("incremental on the database: same period last year / pre-campaign pace, only above the minimum sample", async () => {
  const { d, q } = await db();
  const run = { runFrom: "2027-05-03", runUntil: "2027-05-09", countries: ["DE"] };
  for (let i = 0; i < 3; i++) await booking(q, { ref: `T${i}`, created: at("2027-05-04") + i * 3_600_000, total: 1000 });
  let r = await incrementalForCampaign(q, O, run, 10, TODAY);
  assert.equal(r.stly.status, "insufficient_sample");
  assert.equal(r.pre.status, "insufficient_sample");
  assert.equal(r.stly.lift, null);
  for (let i = 0; i < 25; i++) await booking(q, { ref: `U${i}`, created: at("2027-05-05") + i * 60_000, total: 1000 });
  for (let i = 0; i < 6; i++) await booking(q, { ref: `S${i}`, created: at("2026-05-05") + i * 60_000, total: 1000 });
  for (let i = 0; i < 4; i++) await booking(q, { ref: `X${i}`, created: at("2027-05-05") + i * 60_000, total: 1000, country: "FR" });
  r = await incrementalForCampaign(q, O, run, 10, TODAY);
  assert.equal(r.stly.treated.count, 28, "only the campaign's countries");
  assert.equal(r.stly.baseline.count, 6);
  assert.equal(r.stly.status, "positive");
  assert.ok(r.stly.ci95);
  assert.equal(r.pre.status, "insufficient_sample", "no bookings in the week before → not claimed");
  await d.close();
});

// ───────────────────────────── database: A/B registry ─────────────────────────────

test("A/B on the database: registered definition is fixed, no conclusion before the end / under the sample, rule-picked result", async () => {
  const { d, q } = await db();
  await assert.rejects(createAbTest(q, O, { ...AB, kpi: "likes" }, 1, TODAY), (e: AnalyticsError) => e.code === "INVALID_TEST");
  const id = await createAbTest(q, O, AB, 1, TODAY, 1);
  await d.query(`UPDATE marketing_ab_tests SET min_sample_per_arm=1 WHERE id=$1`, [id]);
  await assert.rejects(startAbTest(q, O, id, 1), (e: AnalyticsError) => e.code === "DEFINITION_CHANGED", "a definition edited after registration cannot start");
  await d.query(`UPDATE marketing_ab_tests SET min_sample_per_arm=10 WHERE id=$1`, [id]);
  await startAbTest(q, O, id, 1, 2);
  await assert.rejects(concludeAbTest(q, O, id, 1, "2027-05-20"), (e: AnalyticsError) => e.code === "TOO_EARLY");
  // Arm B: 12 attributed bookings, arm A: 2 — the end date has passed but arm A is under the minimum sample.
  const base = at("2027-05-20");
  for (let i = 0; i < 12; i++) await booking(q, { ref: `B${i}`, created: base + i * 60_000, total: 30000, cid: "ab-sea", landing: base - 3_600_000 });
  for (let i = 0; i < 2; i++) await booking(q, { ref: `A${i}`, created: base + i * 60_000, total: 30000, cid: "ab-pool", landing: base - 3_600_000 });
  await assert.rejects(concludeAbTest(q, O, id, 1, "2027-06-03"), (e: AnalyticsError) => e.code === "INSUFFICIENT_SAMPLE");
  for (let i = 2; i < 10; i++) await booking(q, { ref: `A${i}`, created: base + i * 60_000, total: 30000, cid: "ab-pool", landing: base - 3_600_000 });
  for (let i = 12; i < 34; i++) await booking(q, { ref: `B${i}`, created: base + i * 60_000, total: 30000, cid: "ab-sea", landing: base - 3_600_000 });
  const ev = await concludeAbTest(q, O, id, 1, "2027-06-03", 3);
  assert.equal(ev.state, "winner");
  assert.equal(ev.winner, "B");
  const t = (await getAbTest(q, O, id))!;
  assert.equal(t.status, "completed");
  assert.equal(t.winner, "B");
  // A stopped test never records a winner (also enforced by the schema).
  const id2 = await createAbTest(q, O, { ...AB, name: "Δεύτερο test", arms: [{ key: "A", cid: "ab-x" }, { key: "B", cid: "ab-y" }] }, 1, TODAY);
  await stopAbTest(q, O, id2);
  await assert.rejects(d.query(`UPDATE marketing_ab_tests SET winner='A' WHERE id=$1`, [id2]));
  await d.close();
});

// ───────────────────────────── database: weekly review + Approval Center ─────────────────────────────

test("weekly review: stores the Greek report and pending proposals (idempotent); approving one changes no budget or campaign", async () => {
  const { d, q } = await db();
  const camp = await seedWeek(q);
  const dead = await adCampaignRow(q, "ads-dead");
  await spend(q, dead, WEEK.start, 5000, 90);
  await q(`INSERT INTO ads_settings(owner_id,daily_limit_cents,updated_at) VALUES($1,1000,1)`, [O]);
  const now = Date.now();
  const r = await runWeeklyReview(q, O, { today: TODAY, now, actorId: 1 });
  assert.deepEqual(r.week, WEEK);
  assert.ok(r.proposals.length >= 2);
  assert.match(r.text, /^# Εβδομαδιαία αναφορά marketing/);
  for (const s of ["Επισκέψεις στη μηχανή κρατήσεων: ΑΓΝΩΣΤΟ", "ΑΓΝΩΣΤΗ (VAT_NOT_SET", "Αποδιδόμενη έναντι πρόσθετης", "Αβεβαιότητα", "Κανόνας απόδοσης", "δεν εκτελεί τίποτα αυτόματα"]) assert.ok(r.text.includes(s), s);
  const again = await runWeeklyReview(q, O, { today: TODAY, now: now + 1000, actorId: 1 });
  assert.equal(again.proposals.length, 0, "re-running the same week adds no duplicate proposals");
  assert.equal(Number((await d.query<{ n: number }>(`SELECT count(*)::int n FROM marketing_weekly_reports WHERE owner_id=$1`, [O])).rows[0].n), 1, "one report per week (replaced)");
  assert.equal((await latestReport(q, O))!.weekStart, WEEK.start);

  // The proposals are an Approval Center source (owner only) and show in the pending counts.
  assert.ok(APPROVAL_SOURCES.some((s) => s.key === "marketing_proposals" && s.permission === "marketing.approve"));
  assert.ok(DECIDABLE.marketing_proposals);
  const counts = await loadApprovals(q, O, ownerMay, "el", now);
  assert.equal(counts.find((c) => c.key === "marketing_proposals")!.count, r.proposals.length);
  assert.equal((await loadApprovals(q, O, (p) => can("reception", p as never), "el", now)).some((c) => c.key === "marketing_proposals"), false);

  const before = JSON.stringify((await d.query(`SELECT * FROM ad_campaigns ORDER BY id`)).rows) + JSON.stringify((await d.query(`SELECT * FROM ads_settings`)).rows);
  const items = (await loadDecidableItems(q, O, ownerMay, "el", now)).items.filter((i) => i.source === "marketing_proposals");
  assert.equal(items.length, r.proposals.length);
  const pause = items.find((i) => /Νεκρή|ads-dead/.test(String(i.title ?? "")) || /pause:ads-dead/.test(String(i.content ?? ""))) ?? items[0];
  const out = await decide(q, { ownerId: O, source: "marketing_proposals", itemId: pause.id, approve: true, reason: "", hash: pause.hash, viewedAt: now, idempotencyKey: `s7-${pause.id}-approve-key`, actor: { id: 1, may: ownerMay } },
    { marketing_proposals: ({ ownerId, itemId, approve, reason, actorId }) => decideProposal(q, ownerId, itemId, approve, reason, actorId) }, now);
  assert.equal(out.outcome, "approved", JSON.stringify(out));
  const after = JSON.stringify((await d.query(`SELECT * FROM ad_campaigns ORDER BY id`)).rows) + JSON.stringify((await d.query(`SELECT * FROM ads_settings`)).rows);
  assert.equal(after, before, "approving a proposal never touches a campaign, a budget or a limit");
  assert.equal(Number((await d.query<{ b: number }>(`SELECT daily_budget_cents b FROM ad_campaigns WHERE id=$1`, [camp])).rows[0].b), 1000);
  assert.equal((await listProposals(q, O)).find((p) => p.id === pause.id)!.status, "approved");
  await assert.rejects(decideProposal(q, O, pause.id, false, "", 1), /NOT_PENDING/);
  const reception = await decide(q, { ownerId: O, source: "marketing_proposals", itemId: items[1].id, approve: true, reason: "", hash: items[1].hash, viewedAt: now, idempotencyKey: `s7-${items[1].id}-reception-key`, actor: { id: 2, may: (p) => can("reception", p as never) } },
    { marketing_proposals: ({ ownerId, itemId, approve, reason, actorId }) => decideProposal(q, ownerId, itemId, approve, reason, actorId) }, now);
  assert.notEqual(reception.outcome, "approved", "only the owner decides proposals");
  await d.close();
});

// ───────────────────────────── kill switches: ONE source of truth ─────────────────────────────

const ADS_TODAY = "2027-06-01";
const ORIGIN = "https://book.example.com";
const LIMITS = appLimits({ maxMonthlyAdsCents: 30_000 }, { dailyLimitCents: 0, nearLimitPercent: 90 });
const OPEN = Array.from({ length: 120 }, (_, i) => ({ date: new Date(Date.parse(`${ADS_TODAY}T00:00:00Z`) + i * DAY).toISOString().slice(0, 10), byType: [{ roomType: "double", capacity: 2, occupied: 0, available: 2 }] }));
const owner: Actor = { kind: "staff", id: 1, may: ownerMay };
const admin: Actor = { kind: "staff", id: 2, may: (p) => can("admin", p as never) };
function proposal(cid = "ads-test1"): AdProposal {
  const p: AdProposal = {
    name: "Ιούλιος για ζευγάρια", objective: "OUTCOME_TRAFFIC", stayFrom: "2027-07-01", stayTo: "2027-07-05", runFrom: "2027-06-02", runUntil: "2027-06-20",
    audience: { countries: ["DE", "GR"], ageMin: 25, ageMax: 60, languages: ["de", "el"] }, roomTypes: ["double"],
    dailyBudgetCents: 500, lifetimeBudgetCents: 5_000, expectedCostCents: 0, measurement: "cid_clicks_bookings",
    creative: { assetId: 7, headline: "Θάλασσα στα πόδια σας", primaryText: "Κλείστε απευθείας στο Hotel Corali για τον Ιούλιο.", cta: "BOOK_TRAVEL", lang: "el" },
    cid, landingUrl: `${ORIGIN}/book?checkIn=2027-07-01&checkOut=2027-07-05&cid=${cid}`,
  };
  p.expectedCostCents = expectedCost(p);
  return p;
}
const vctx = () => ({ today: ADS_TODAY, limits: LIMITS, days: OPEN, assetUsable: true, bookingOrigin: ORIGIN });
const cctx = (over: Partial<CreateContext> = {}): CreateContext => ({ ...vctx(), killSwitch: false, pageId: "123456789", assetBase64: "iVBORw0KGgo=", ...over });
const gctx = (over: Partial<GuardContext> = {}): GuardContext => ({ today: ADS_TODAY, now: Date.now(), limits: LIMITS, killSwitch: false, tokenExpiresAt: null, days: OPEN, assetUsable: async () => true, ...over });
async function activeAd(q: Q, fake: FakeMetaAdsClient, cid = "ads-test1") {
  const { id, problems } = await createAdDraft(q, O, admin, proposal(cid), vctx(), Date.now());
  assert.deepEqual(problems, []);
  await submitAdForApproval(q, O, id, admin, vctx(), Date.now());
  const approvalId = (await getAdCampaign(q, O, id))!.approvalRequestId ?? -1;
  const item = (await loadDecidableItems(q, O, ownerMay, "el")).items.find((i) => i.source === "ad_campaigns" && i.id === approvalId)!;
  const r = await decide(q, { ownerId: O, source: "ad_campaigns", itemId: approvalId, approve: true, reason: "", hash: item.hash, viewedAt: Date.now(), idempotencyKey: `ad-${id}-${Math.random().toString(36).slice(2, 12)}-key-xx`, actor: { id: 1, may: ownerMay } },
    { ad_campaigns: ({ ownerId, itemId, approve, reason, actorId }) => decideAdCampaign(q, ownerId, itemId, approve, reason, actorId) });
  assert.equal(r.outcome, "approved", JSON.stringify(r));
  assert.equal((await createOnMeta(q, fake, O, id, admin, cctx(), Date.now())).status, "created");
  await activateCampaign(q, fake, O, id, owner, gctx());
  assert.equal((await getAdCampaign(q, O, id))!.status, "active");
  return id;
}

test("kill switch 'all' (S5 master table) also stops ads: the guard pauses, activation and creation are refused", async () => {
  const { d, q } = await db();
  const fake = createFakeMetaAdsClient();
  const id = await activeAd(q, fake);
  assert.equal((await adsKillState(q, O)).killSwitch, false);
  await engageKillSwitch(q, O, "channel", "all", "έλεγχος S7", 1, Date.now());
  const kill = await adsKillState(q, O);
  assert.equal(kill.killSwitch, true);
  const g = await runAdsGuard(q, fake, O, gctx({ killSwitch: kill.killSwitch, campaignKilled: kill.campaignKilled }));
  assert.ok(g.paused.some((p) => p.reasons.includes("KILL_SWITCH")), JSON.stringify(g));
  assert.equal((await getAdCampaign(q, O, id))!.status, "paused");
  await assert.rejects(activateCampaign(q, fake, O, id, owner, gctx({ killSwitch: kill.killSwitch, campaignKilled: kill.campaignKilled })), (e: { problems?: string[] }) => !!e.problems?.includes("KILL_SWITCH"));
  const status = await killStatus(q, O);
  assert.equal(status.sourceOfTruth, "marketing_kill_switches");
  assert.equal(status.all, true);
  assert.equal(status.ads.stopped, true);
  assert.ok(status.ads.by.some((b) => b.source === "marketing_kill_switches" && b.key === "channel:all"));
  assert.deepEqual(status.inbox.byPlatform, { facebook: true, instagram: true, whatsapp: true });
  assert.deepEqual(status.publisher, { facebook: true, instagram: true, tiktok: true });
  await d.close();
});

test("immediate pause on engage: channel 'ads' / a campaign row pause active ads; other channels leave ads alone", async () => {
  const { d, q } = await db();
  const fake = createFakeMetaAdsClient();
  const a = await activeAd(q, fake, "ads-one"), b = await activeAd(q, fake, "ads-two");
  assert.deepEqual((await pauseForKillSwitch(q, fake, O, "channel", "instagram", Date.now())).paused, [], "an Instagram switch is not an ads switch");
  await engageKillSwitch(q, O, "campaign", "ads-one", "μόνο αυτή", 1, Date.now());
  const r = await pauseForKillSwitch(q, fake, O, "campaign", "ads-one", Date.now());
  assert.deepEqual(r.paused.map((p) => p.id), [a]);
  assert.equal((await getAdCampaign(q, O, b))!.status, "active");
  const kill = await adsKillState(q, O);
  assert.equal(kill.killSwitch, false);
  assert.equal(kill.campaignKilled("ads-one"), true);
  assert.equal(kill.campaignKilled("ads-two"), false);
  await assert.rejects(activateCampaign(q, fake, O, a, owner, gctx({ killSwitch: kill.killSwitch, campaignKilled: kill.campaignKilled })), (e: { problems?: string[] }) => !!e.problems?.includes("KILL_SWITCH"));
  await engageKillSwitch(q, O, "channel", "ads", "όλες οι διαφημίσεις", 1, Date.now());
  assert.deepEqual((await pauseForKillSwitch(q, fake, O, "channel", "ads", Date.now())).paused.map((p) => p.id), [b]);
  await d.close();
});

test("S4 button and S5 'ads' switch stay one: each mirrors the other; release is the owner's", async () => {
  const { d, q } = await db();
  const fake = createFakeMetaAdsClient();
  await setAdsKillSwitch(q, fake, O, true, admin, "από τη σελίδα διαφημίσεων", Date.now());
  assert.ok((await listKillSwitches(q, O)).some((k) => k.scope === "channel" && k.key === "ads" && k.active), "S4 writes the master row");
  let s = await killStatus(q, O);
  assert.equal(s.ads.stopped, true);
  assert.equal(s.ads.legacyFlag, true);
  await setAdsKillSwitch(q, fake, O, false, owner, "ok", Date.now());
  assert.equal((await listKillSwitches(q, O)).some((k) => k.key === "ads" && k.active), false);
  assert.equal((await adsKillState(q, O)).killSwitch, false);
  await engageKillSwitch(q, O, "channel", "ads", "από το ημερολόγιο", 2, Date.now());
  assert.equal((await d.query<{ kill_switch: boolean }>(`SELECT kill_switch FROM ads_settings WHERE owner_id=$1`, [O])).rows[0].kill_switch, true, "S5 mirrors to ads_settings");
  await assert.rejects(releaseKillSwitch(q, O, "channel", "ads", { id: 2, isOwner: false }, Date.now()));
  await releaseKillSwitch(q, O, "channel", "ads", { id: 1, isOwner: true }, Date.now());
  assert.equal((await d.query<{ kill_switch: boolean }>(`SELECT kill_switch FROM ads_settings WHERE owner_id=$1`, [O])).rows[0].kill_switch, false);
  s = await killStatus(q, O);
  assert.equal(s.ads.stopped, false);
  // A pre-S7 flag alone is still honoured (nothing restarts because the table was introduced).
  await d.query(`UPDATE ads_settings SET kill_switch=true WHERE owner_id=$1`, [O]);
  assert.equal((await adsKillState(q, O)).killSwitch, true);
  assert.equal(adsKill([], true).campaignKilled("any"), true);
  await d.close();
});

const NOW6 = Date.UTC(2027, 4, 1, 9);
function inboxFake() {
  const sent: SendRequest[] = [];
  const facts: HotelFacts = { lines: factLinesFromAssistant([{ topic: "location", text: "Location: Piso Livadi, Paros." }]), catalog: "Double room: Wi-Fi, balcony." };
  const live: LiveAvailability = { checkedAt: NOW6, bookingOpen: true, rooms: [{ roomType: "DBL", name: "Double", availableCount: 2, plans: [{ key: "std", totalCents: 36000 }] }], coupon: null };
  let n = 0;
  const deps: InboxDeps = {
    now: () => NOW6, today: "2027-05-01", origin: "https://book.corali.test", facts: async () => facts, classify: null, live: async () => live, testEnvironment: async () => true,
    send: async (x) => { sent.push(x); return { ok: true, externalId: `ext-${++n}` }; }, notify: async () => {},
  };
  return { deps, sent };
}
const dm = async (q: Q, text: string, platform: string, sender: string) => Number((await q(`INSERT INTO social_messages(owner_id,platform,sender_id,sender_name,direction,body,external_id,status,created_at) VALUES($1,$2,$3,'Guest','in',$4,$5,'new',$6) RETURNING id`,
  [O, platform, sender, text, `mid.${Math.random().toString(36).slice(2)}`, NOW6])).rows[0].id);

test("inbox auto-send obeys the master switches: platform switch stops that platform only, 'inbox' / 'all' stop all", async () => {
  const { d, q } = await db();
  await setActivation(q, O, { to: 2, actor: { id: 1, role: "owner", mayApprove: true, mayStop: true }, stepUpVerified: false }, true, NOW6);
  await engageKillSwitch(q, O, "channel", "instagram", "σταματήστε το Instagram", 1, NOW6);
  const f = inboxFake();
  const ig = (await processInbound(q, O, await dm(q, "Hi, a room 15-18 August for 2 adults?", "instagram", "IGU1"), f.deps))!;
  assert.equal(ig.decision, "auto_allowed");
  assert.equal(ig.autoSent, false);
  assert.equal(ig.autoSendReason, "KILL_SWITCH");
  assert.equal(f.sent.length, 0, "nothing sent on a stopped platform");
  const fb = (await processInbound(q, O, await dm(q, "Hi, a room 15-18 August for 2 adults?", "facebook", "FBU1"), f.deps))!;
  assert.equal(fb.autoSent, true, "Facebook was not stopped (step 2 in pms-test)");
  assert.equal(await inboxAutoSendKilled(q, O, "whatsapp"), null);
  assert.deepEqual(await inboxAutoSendGate(q, O, true), { allowed: true, reason: "TEST_ENVIRONMENT" });
  await engageKillSwitch(q, O, "channel", "inbox", "όλες οι αυτόματες απαντήσεις", 1, NOW6);
  assert.deepEqual(await inboxAutoSendGate(q, O, true), { allowed: false, reason: "KILL_SWITCH" }, "the booking-message auto reply stops too");
  const fb2 = (await processInbound(q, O, await dm(q, "Hi, a room 15-18 August for 2 adults?", "facebook", "FBU2"), f.deps))!;
  assert.equal(fb2.autoSent, false);
  assert.equal(fb2.autoSendReason, "KILL_SWITCH");
  assert.equal(f.sent.length, 1);
  const s = await killStatus(q, O);
  assert.equal(s.inbox.autoSendStoppedAll, true);
  assert.equal(s.inbox.activationStep, 2);
  assert.equal(inboxKillReason([], "instagram"), null);
  await d.close();
});

// ───────────────────────────── the signed marketing cron ─────────────────────────────

test("cron: signed per owner, 5-minute window, one owner's failure never stops the others; the route verifies the signature", async () => {
  const key = "k".repeat(40), now = Date.UTC(2027, 4, 12, 7, 40);
  const body = JSON.stringify({ job: "ads", owner: O }), ts = String(now);
  const sig = cycleSignature(key, ts, body);
  assert.equal(validCycleSignature(key, ts, body, sig, now), true);
  assert.equal(validCycleSignature(key, ts, body, sig, now + 6 * 60_000), false, "expired");
  assert.equal(validCycleSignature(key, ts, body.replace("ads", "weekly"), sig, now), false, "body changed");
  assert.equal(validCycleSignature("other-key-other-key-other", ts, body, sig, now), false);
  assert.equal(validCycleSignature(key, "123", body, sig, now), false);
  assert.equal(validCycleSignature("", ts, body, sig, now), false);
  assert.deepEqual(parseCycleBody(body), { job: "ads", owner: O });
  assert.equal(parseCycleBody(JSON.stringify({ job: "spend", owner: O })), null, "only the two read / stop-only jobs exist");
  assert.equal(parseCycleBody("{"), null);
  assert.deepEqual(cycleOwners([{ owner_id: "b-hotel" }, { owner_id: O }, { owner_id: "bad owner!" }], O), ["b-hotel", O]);

  const calls: { url: string; headers: Record<string, string>; body: string }[] = [];
  const fakeFetch = (async (url: string, init: RequestInit) => {
    const headers = init.headers as Record<string, string>;
    calls.push({ url, headers, body: String(init.body) });
    const ok = validCycleSignature(key, headers["x-corali-ts"], String(init.body), headers["x-corali-sig"], now);
    if (JSON.parse(String(init.body)).owner === "b-hotel") return new Response(JSON.stringify({ ok: false, error: "FAILED" }), { status: 500 });
    return new Response(JSON.stringify(ok ? { ok: true, result: { mode: "fake" } } : { ok: false, error: "UNAUTHORIZED" }), { status: ok ? 200 : 401 });
  }) as unknown as typeof fetch;
  const out = await runMarketingCycle({ fetchImpl: fakeFetch, origin: "https://pms.example.test/", key, owners: ["b-hotel", O], job: "ads", now: () => now });
  assert.equal(out.failed, 1);
  assert.deepEqual(out.results.map((r) => [r.owner, r.ok]), [["b-hotel", false], [O, true]]);
  assert.equal(calls[1].url, "https://pms.example.test/api/pms/marketing/cycle");
  await assert.rejects(runMarketingCycle({ fetchImpl: fakeFetch, origin: "", key, owners: [O], job: "ads" }), /PMS_ORIGIN_NOT_SET/);
  await assert.rejects(runMarketingCycle({ fetchImpl: fakeFetch, origin: "https://x", key, owners: [O], job: "spend" as "ads" }), /UNKNOWN_JOB/);

  const { d, q } = await db();
  await q(`INSERT INTO ads_settings(owner_id,updated_at) VALUES('b-hotel',1)`, []);
  assert.deepEqual(cycleOwners((await q(CYCLE_OWNERS_SQL, [])).rows, O), ["b-hotel", O], "the owner query runs on the real schema");
  await d.close();

  const route = readFileSync("app/api/pms/marketing/cycle/route.ts", "utf8");
  assert.match(route, /validCycleSignature\(documentKey\(\)/);
  assert.match(route, /runAdsCycle\(x\.owner\)/);
  assert.doesNotMatch(route, /activateCampaign|createOnMeta|saveAdsSettings|staffSend/, "the cron route never activates, creates, raises or sends");
  for (const list of ["scripts/package-cpanel.sh", "scripts/verify-package.sh"]) {
    const s = readFileSync(list, "utf8");
    assert.ok(s.includes("scripts/run-marketing-cycle.mjs") && s.includes("scripts/marketing-cycle-core.mjs"), list);
  }
});

// ───────────────────────────── wiring, permissions, schema ─────────────────────────────

test("wiring: analytics API permissions, kill-switch engage pauses ads, dashboard + report pages, schema block", () => {
  const api = readFileSync("app/api/pms/marketing/analytics/route.ts", "utf8");
  assert.match(api, /requireApiUser\("marketing\.analytics"\)/);
  assert.match(api, /ab_conclude" \|\| x\.action === "settings" \? "marketing\.approve"/);
  assert.match(api, /assertTrustedOrigin\(request\)/);
  assert.match(api, /audited\("marketing_analytics"/);
  assert.doesNotMatch(api, /saveAdsSettings|setAdsKillSwitch|activate/, "the analytics API changes no budget and acts on nothing");
  const cal = readFileSync("app/api/pms/marketing/calendar/route.ts", "utf8");
  assert.match(cal, /pauseAdsAfterKill/);
  assert.match(readFileSync("lib/marketing/ads.ts", "utf8"), /adsKillState/);
  assert.match(readFileSync("lib/marketing/inbox.ts", "utf8"), /inboxAutoSendKilled/);
  const page = readFileSync("app/pms/marketing/page.tsx", "utf8");
  for (const s of ["requireUser(\"marketing.analytics\")", "ΑΠΟΔΙΔΟΜΕΝΑ", "INCREMENTAL", "Kill switches", "Δαπάνη έναντι ορίων", "Περιμένουν έγκριση", "Ευκαιρίες", "Καθαρή συνεισφορά", "Προγραμματισμένα"]) assert.ok(page.includes(s), s);
  assert.match(readFileSync("app/pms/marketing/report/page.tsx", "utf8"), /requireUser\("marketing\.analytics"\)/);
  assert.match(readFileSync("app/pms/layout.tsx", "utf8"), /href:"\/pms\/marketing",label:"nav\.marketingDashboard",permission:"marketing\.analytics"/);
  assert.equal(can("reception", "marketing.analytics" as never), false);
  assert.equal(can("readonly", "marketing.analytics" as never), true);
  assert.equal(can("readonly", "marketing.approve" as never), false);

  const sql = readFileSync("server/postgres-schema.sql", "utf8");
  const s7 = sql.indexOf("-- S7 analytics"), s7End = sql.indexOf("-- Social Manager · Video & Reels", s7);
  const block = sql.slice(s7, s7End > s7 ? s7End : undefined); // only the S7 block (later additive blocks follow it)
  assert.ok(sql.indexOf("-- S7 analytics") > sql.indexOf("-- S3 attribution"), "the S7 block is appended after S3");
  for (const t of ["marketing_analytics_settings", "marketing_ab_tests", "marketing_proposals", "marketing_weekly_reports"]) assert.ok(block.includes(`CREATE TABLE IF NOT EXISTS ${t}`), t);
  assert.doesNotMatch(block, /ALTER TABLE (bookings|ad_campaigns|ads_settings|content_items)/, "S7 changes no existing table");
  assert.doesNotMatch(sql.slice(sql.indexOf("-- S3 attribution")), /GENERATED/);
});

test("weekly report text: Greek, data + reasoning + uncertainty, UNKNOWN where unknown", () => {
  const text = weeklyReportText({
    weekStart: WEEK.start, weekEnd: WEEK.end, windowDays: 7, vatPercent: null,
    funnel: { leads: 3, leadsBooked: 1, checkoutSessions: 10, checkoutSessionsAttributed: 4, visits: null, clicks: 120 },
    totals: { attributed: 2, confirmed: 2, cancelled: 0, reconciledCancellations: 0, revenueCents: 60000, revenueExVatCents: null, spendCents: 10000, cpaCents: 5000, roas: null },
    campaigns: [], net: netContribution([], { vatPercent: null, aiCostCents: 0 }), saved: { cents: 9000, bookings: 2, referenceOta: "booking.com", basis: "configured", percent: 15 },
    incremental: [{ campaign: "ads-jul", name: "Ιούλιος", stly: incrementalEstimate("stly", { count: 3, days: 7 }, { count: 2, days: 7 }, 10), pre: incrementalEstimate("pre_campaign_pace", { count: 60, days: 14 }, { count: 30, days: 14 }, 10) }],
    abTests: [], proposals: [],
  });
  for (const s of ["Ποσοστό μετατροπής επισκέψεων: ΑΓΝΩΣΤΟ", "χωρίς ΦΠΑ: ΑΓΝΩΣΤΟ", "ανεπαρκές δείγμα — δεν δίνεται αριθμός", "95%:", "δείγμα 90 (ελάχιστο 10)", "ανώτατο όριο"]) assert.ok(text.includes(s), s);
});
