// Social Manager S7 — Analytics database layer. Alias-free (tests run it on PGlite): every function takes a query
// function and the owner, every row is owner-scoped. Read-only towards bookings, folios, budgets and campaigns: the only
// writes are the S7 tables (settings, A/B registry, proposals, weekly reports). Definitions: lib/marketing/analytics-core.ts.
import { loadLedger, loadParams } from "../economics-ledger-core.ts";
import { adsSpendSummary, appLimits, loadAdsSettings, spendTotals } from "./ads-core.ts";
import {
  aiCostCents, attribute, AB_KPIS, abDefinitionHash, baselineWindows, bookingMoney, campaignRows, commissionSaved, daysIn, evaluateAbTest, exVat, incrementalEstimate, netContribution,
  normalizeAbDefinition, periodMs, previousWeek, proposalContent, validateAbDefinition, weeklyProposals, weeklyReportText,
  type AbArmResult, type AbDefinition, type AbEvaluation, type BookingMoney, type IncrementalRow, type Proposal, type ReportData, type SpendRow,
} from "./analytics-core.ts";
import { addDays } from "./calendar-core.ts";
import { suggestionStats } from "./inbox.ts";
import { findOpportunities, loadMarketingSettings, opportunityAlerts } from "./opportunities-core.ts";
import { loadPmsSnapshot } from "./pms-adapter-core.ts";

export type Q = (sql: string, params: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;

export class AnalyticsError extends Error {
  code: string;
  problems: string[];
  constructor(code: string, problems: string[] = []) { super(code); this.code = code; this.problems = problems; }
}

// ───────────────────────────── settings ─────────────────────────────

export type AnalyticsSettings = { attributionWindowDays: number; vatPercent: number | null; referenceOta: string; minSampleBookings: number };
export const DEFAULT_ANALYTICS_SETTINGS: AnalyticsSettings = { attributionWindowDays: 7, vatPercent: null, referenceOta: "booking.com", minSampleBookings: 10 };

export async function loadAnalyticsSettings(q: Q, ownerId: string): Promise<AnalyticsSettings> {
  const r = (await q(`SELECT attribution_window_days,vat_percent,reference_ota,min_sample_bookings FROM marketing_analytics_settings WHERE owner_id=$1`, [ownerId])).rows[0];
  if (!r) return { ...DEFAULT_ANALYTICS_SETTINGS };
  return { attributionWindowDays: Number(r.attribution_window_days), vatPercent: r.vat_percent === null || r.vat_percent === undefined ? null : Number(r.vat_percent), referenceOta: String(r.reference_ota), minSampleBookings: Number(r.min_sample_bookings) };
}

/** Owner only (the caller checks marketing.approve): measurement settings change how results are computed, never data. */
export async function saveAnalyticsSettings(q: Q, ownerId: string, x: Partial<AnalyticsSettings>, actorId: number, now = Date.now()): Promise<AnalyticsSettings> {
  const cur = await loadAnalyticsSettings(q, ownerId);
  const next = { ...cur, ...Object.fromEntries(Object.entries(x).filter(([, v]) => v !== undefined)) } as AnalyticsSettings;
  const e: string[] = [];
  if (!(Number.isInteger(next.attributionWindowDays) && next.attributionWindowDays >= 1 && next.attributionWindowDays <= 30)) e.push("WINDOW_1_30");
  if (next.vatPercent !== null && !(Number.isFinite(next.vatPercent) && next.vatPercent >= 0 && next.vatPercent <= 30)) e.push("VAT_0_30");
  if (!/^[a-z0-9._-]{1,40}$/.test(next.referenceOta)) e.push("OTA_INVALID");
  if (!(Number.isInteger(next.minSampleBookings) && next.minSampleBookings >= 5 && next.minSampleBookings <= 1000)) e.push("MIN_SAMPLE_5_1000");
  if (e.length) throw new AnalyticsError("INVALID_SETTINGS", e);
  await q(`INSERT INTO marketing_analytics_settings(owner_id,attribution_window_days,vat_percent,reference_ota,min_sample_bookings,updated_by,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7)
    ON CONFLICT (owner_id) DO UPDATE SET attribution_window_days=EXCLUDED.attribution_window_days,vat_percent=EXCLUDED.vat_percent,reference_ota=EXCLUDED.reference_ota,min_sample_bookings=EXCLUDED.min_sample_bookings,updated_by=EXCLUDED.updated_by,updated_at=EXCLUDED.updated_at`,
  [ownerId, next.attributionWindowDays, next.vatPercent, next.referenceOta, next.minSampleBookings, actorId, now]);
  return loadAnalyticsSettings(q, ownerId);
}

// ───────────────────────────── metrics of a period ─────────────────────────────

/** Bookings CREATED in [from, to] with their money (economics engine) and attribution fields. */
async function createdBookings(q: Q, ownerId: string, from: string, to: string) {
  const { startMs, endMs } = periodMs(from, to);
  const ledger = (await loadLedger(q, ownerId, { from, to: addDays(to, 1) })).filter((b) => b.createdAt >= startMs && b.createdAt < endMs);
  if (!ledger.length) return [];
  const attr = new Map((await q(`SELECT id,cid,lead_id,landing_at,guest_country FROM bookings WHERE owner_id=$1 AND id=ANY($2::bigint[])`, [ownerId, ledger.map((b) => b.id)])).rows.map((r) => [Number(r.id), r]));
  const params = await loadParams(q, ownerId);
  return ledger.map((b) => {
    const a = attr.get(b.id) ?? {};
    return { id: b.id, createdAt: b.createdAt, cid: a.cid ? String(a.cid) : null, leadId: a.lead_id ? String(a.lead_id) : null, landingAt: a.landing_at === null || a.landing_at === undefined ? null : Number(a.landing_at), money: bookingMoney(b, params) };
  });
}

export type PeriodMetrics = Awaited<ReturnType<typeof marketingMetrics>>;

/** Every S7 metric for [from, to] (Athens dates), read-only. Unknown values are null with a reason, never guessed. */
export async function marketingMetrics(q: Q, ownerId: string, from: string, to: string) {
  const { startMs, endMs } = periodMs(from, to);
  const settings = await loadAnalyticsSettings(q, ownerId);
  const [bookings, spendSummary, leads, sessions, ai, recon, params] = await Promise.all([
    createdBookings(q, ownerId, from, to),
    adsSpendSummary(q, ownerId, from, to),
    q(`SELECT count(*)::int n,count(booking_id)::int booked FROM marketing_leads WHERE owner_id=$1 AND created_at>=$2 AND created_at<$3`, [ownerId, startMs, endMs]).then((r) => r.rows[0] ?? {}),
    q(`SELECT count(*)::int n,count(*) FILTER (WHERE cid IS NOT NULL OR lead_id IS NOT NULL)::int attributed FROM booking_sessions WHERE owner_id=$1 AND created_at>=$2 AND created_at<$3`, [ownerId, startMs, endMs]).then((r) => r.rows[0] ?? {}),
    q(`SELECT COALESCE(sum(cost_micros),0)::bigint micros,count(*) FILTER (WHERE status='ok' AND cost_micros IS NULL)::int unpriced,(SELECT eur_per_usd FROM ai_budget WHERE owner_id=$1) rate FROM ai_usage WHERE owner_id=$1 AND feature LIKE 'marketing%' AND created_at>=$2 AND created_at<$3`, [ownerId, startMs, endMs]).then((r) => r.rows[0] ?? {}),
    // Reconciliation: campaign bookings made earlier and cancelled in this period (their earlier reports now show them cancelled).
    q(`SELECT count(*)::int n FROM bookings WHERE owner_id=$1 AND (cid IS NOT NULL OR lead_id IS NOT NULL) AND status IN ('cancelled','no_show') AND cancelled_at>=$2 AND cancelled_at<$3 AND created_at<$2`, [ownerId, startMs, endMs]).then((r) => r.rows[0] ?? {}),
    loadParams(q, ownerId),
  ]);
  const attributed: { campaign: string; money: BookingMoney; reason: string }[] = [];
  const reasons: Record<string, number> = {};
  for (const b of bookings) {
    const a = attribute(b, settings.attributionWindowDays);
    reasons[a.reason] = (reasons[a.reason] ?? 0) + 1;
    if (a.campaign) attributed.push({ campaign: a.campaign, money: b.money, reason: a.reason });
  }
  const spend: SpendRow[] = spendSummary.campaigns.map((c) => ({ cid: c.cid, name: c.name, spendCents: c.spendCents, clicks: c.clicks, impressions: c.impressions }));
  const rows = campaignRows(attributed, spend, settings.vatPercent);
  const rate = ai.rate === null || ai.rate === undefined ? null : Number(ai.rate);
  const aiCents = aiCostCents(Number(ai.micros ?? 0), rate);
  const net = netContribution(rows, { vatPercent: settings.vatPercent, aiCostCents: aiCents });
  const confirmed = rows.reduce((a, r) => a + r.confirmed, 0), spendCents = rows.reduce((a, r) => a + r.spendCents, 0), revenue = rows.reduce((a, r) => a + r.revenueCents, 0);
  const revenueExVat = exVat(revenue, settings.vatPercent);
  const allMoney = bookings.map((b) => b.money);
  return {
    from, to, settings,
    funnel: {
      leads: Number(leads.n ?? 0), leadsBooked: Number(leads.booked ?? 0),
      checkoutSessions: Number(sessions.n ?? 0), checkoutSessionsAttributed: Number(sessions.attributed ?? 0),
      // No page-view tracking exists (and tracking stays closed until the legal approval): visits are UNKNOWN.
      visits: null as null, visitsReason: "NOT_TRACKED",
      clicks: spend.reduce((a, s) => a + s.clicks, 0), impressions: spend.reduce((a, s) => a + s.impressions, 0),
    },
    totals: {
      bookingsCreated: bookings.length, attributed: attributed.length, confirmed, cancelled: rows.reduce((a, r) => a + r.cancelled, 0), reconciledCancellations: Number(recon.n ?? 0),
      revenueCents: revenue, revenueExVatCents: revenueExVat, spendCents,
      cpaCents: spendCents > 0 && confirmed > 0 ? Math.round(spendCents / confirmed) : null,
      roas: spendCents > 0 && revenueExVat !== null ? Math.round((revenueExVat / spendCents) * 100) / 100 : null,
      directConfirmed: allMoney.filter((m) => m.counted && ["direct", "phone", "walk_in", "email", "website", "pms"].includes(m.channel)).length,
    },
    attributionReasons: reasons,
    campaigns: rows, net,
    ai: { micros: Number(ai.micros ?? 0), eurPerUsd: rate, costCents: aiCents, unpriced: Number(ai.unpriced ?? 0) },
    saved: commissionSaved(allMoney, settings.referenceOta, params),
    savedAttributed: commissionSaved(attributed.map((x) => x.money), settings.referenceOta, params),
    viewThrough: { value: null as null, reason: "PIXEL_CLOSED_UNTIL_LEGAL_APPROVAL" },
  };
}

// ───────────────────────────── incremental ─────────────────────────────

/** Confirmed direct bookings created in [from, to] (optionally only guests from `countries`). */
async function directCount(q: Q, ownerId: string, from: string, to: string, countries: string[]) {
  const { startMs, endMs } = periodMs(from, to);
  const r = await q(`SELECT count(*)::int n FROM bookings WHERE owner_id=$1 AND created_at>=$2 AND created_at<$3 AND status NOT IN ('cancelled','no_show')
    AND COALESCE(NULLIF(lower(channel),''),'direct') IN ('direct','phone','walk_in','email','website','pms') AND (cardinality($4::text[])=0 OR upper(guest_country)=ANY($4::text[]))`, [ownerId, startMs, endMs, countries]);
  return Number(r.rows[0]?.n ?? 0);
}

/** A campaign's incremental estimates vs the same period last year and vs the pace before it (never without a sample). */
export async function incrementalForCampaign(q: Q, ownerId: string, c: { runFrom: string; runUntil: string; countries: string[] }, minSample: number, today: string) {
  const until = c.runUntil < today ? c.runUntil : addDays(today, -1);
  if (until < c.runFrom) {
    const empty = { count: 0, days: 0 };
    return { stly: incrementalEstimate("stly", empty, empty, minSample), pre: incrementalEstimate("pre_campaign_pace", empty, empty, minSample) };
  }
  const w = baselineWindows(c.runFrom, until);
  const [treated, stly, pre] = await Promise.all([directCount(q, ownerId, c.runFrom, until, c.countries), directCount(q, ownerId, w.stly.from, w.stly.to, c.countries), directCount(q, ownerId, w.pre.from, w.pre.to, c.countries)]);
  return {
    stly: incrementalEstimate("stly", { count: treated, days: w.days }, { count: stly, days: w.days }, minSample),
    pre: incrementalEstimate("pre_campaign_pace", { count: treated, days: w.days }, { count: pre, days: w.days }, minSample),
  };
}

/** Incremental rows for every ad campaign that ran (at least one day) in [from, to]. */
export async function incrementalRows(q: Q, ownerId: string, from: string, to: string, minSample: number, today: string): Promise<IncrementalRow[]> {
  const rows = (await q(`SELECT name,cid,run_from,run_until,proposal_json FROM ad_campaigns WHERE owner_id=$1 AND activated_at IS NOT NULL AND run_from<=$3 AND run_until>=$2 ORDER BY id`, [ownerId, from, to])).rows;
  const out: IncrementalRow[] = [];
  for (const r of rows) {
    let countries: string[] = [];
    try { countries = (JSON.parse(String(r.proposal_json)).audience?.countries ?? []).map((x: unknown) => String(x).toUpperCase()).filter((x: string) => /^[A-Z]{2}$/.test(x)); } catch { countries = []; }
    const inc = await incrementalForCampaign(q, ownerId, { runFrom: String(r.run_from), runUntil: String(r.run_until), countries }, minSample, today);
    out.push({ campaign: String(r.cid), name: String(r.name), ...inc });
  }
  return out;
}

// ───────────────────────────── A/B registry ─────────────────────────────

export type AbTest = AbDefinition & { id: number; status: string; definitionHash: string; result: AbEvaluation | null; winner: string | null; createdAt: number; startedAt: number | null; decidedAt: number | null };

const rowToTest = (r: Record<string, unknown>): AbTest => {
  let arms: AbDefinition["arms"] = [], result: AbEvaluation | null = null;
  try { arms = JSON.parse(String(r.arms_json)); } catch { arms = []; }
  try { result = r.result_json ? JSON.parse(String(r.result_json)) : null; } catch { result = null; }
  return {
    id: Number(r.id), name: String(r.name), hypothesis: String(r.hypothesis ?? ""), kpi: String(r.kpi) as AbDefinition["kpi"], baselineValue: Number(r.baseline_value), minSamplePerArm: Number(r.min_sample_per_arm),
    startDate: String(r.start_date), endDate: String(r.end_date), audience: String(r.audience), arms, status: String(r.status), definitionHash: String(r.definition_hash), result, winner: r.winner ? String(r.winner) : null,
    createdAt: Number(r.created_at), startedAt: r.started_at === null ? null : Number(r.started_at), decidedAt: r.decided_at === null ? null : Number(r.decided_at),
  };
};

export async function listAbTests(q: Q, ownerId: string, limit = 50): Promise<AbTest[]> {
  return (await q(`SELECT * FROM marketing_ab_tests WHERE owner_id=$1 ORDER BY id DESC LIMIT $2`, [ownerId, limit])).rows.map(rowToTest);
}
export async function getAbTest(q: Q, ownerId: string, id: number): Promise<AbTest | null> {
  const r = (await q(`SELECT * FROM marketing_ab_tests WHERE owner_id=$1 AND id=$2`, [ownerId, id])).rows[0];
  return r ? rowToTest(r) : null;
}

/** Register a test: the whole definition is validated and fixed (definition_hash) — KPI, baseline, sample, dates, audience. */
export async function createAbTest(q: Q, ownerId: string, raw: Record<string, unknown>, actorId: number, today: string, now = Date.now()) {
  const d = normalizeAbDefinition(raw);
  const problems = validateAbDefinition(d, today);
  if (problems.length) throw new AnalyticsError("INVALID_TEST", problems);
  const r = await q(`INSERT INTO marketing_ab_tests(owner_id,name,hypothesis,kpi,baseline_value,min_sample_per_arm,start_date,end_date,audience,arms_json,definition_hash,status,created_by,created_at,updated_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'draft',$12,$13,$13) RETURNING id`, [ownerId, d.name, d.hypothesis, d.kpi, d.baselineValue, d.minSamplePerArm, d.startDate, d.endDate, d.audience, JSON.stringify(d.arms), abDefinitionHash(d), actorId, now]);
  return Number(r.rows[0].id);
}

/** Start: only a draft whose stored definition still matches its hash (nothing can be changed after registration). */
export async function startAbTest(q: Q, ownerId: string, id: number, actorId: number, now = Date.now()) {
  const t = await getAbTest(q, ownerId, id);
  if (!t) throw new AnalyticsError("NOT_FOUND");
  if (t.status !== "draft") throw new AnalyticsError("NOT_DRAFT");
  if (abDefinitionHash(t) !== t.definitionHash) throw new AnalyticsError("DEFINITION_CHANGED");
  const r = await q(`UPDATE marketing_ab_tests SET status='running',started_by=$3,started_at=$4,updated_at=$4 WHERE owner_id=$1 AND id=$2 AND status='draft' RETURNING id`, [ownerId, id, actorId, now]);
  if (!r.rows.length) throw new AnalyticsError("CONCURRENT_CHANGE");
}

/** Stop early: allowed (e.g. a broken creative) — but no winner is ever recorded for a stopped test. */
export async function stopAbTest(q: Q, ownerId: string, id: number, now = Date.now()) {
  const r = await q(`UPDATE marketing_ab_tests SET status='stopped',updated_at=$3 WHERE owner_id=$1 AND id=$2 AND status IN ('draft','running') RETURNING id`, [ownerId, id, now]);
  if (!r.rows.length) throw new AnalyticsError("NOT_RUNNING");
}

/** Per arm: attributed bookings (the one rule, within the test dates), revenue, and Meta clicks / impressions / spend by cid. */
export async function abResults(q: Q, ownerId: string, t: AbTest): Promise<AbArmResult[]> {
  const settings = await loadAnalyticsSettings(q, ownerId);
  const bookings = await createdBookings(q, ownerId, t.startDate, t.endDate);
  const spend = await adsSpendSummary(q, ownerId, t.startDate, t.endDate);
  return t.arms.map((arm) => {
    const mine = bookings.filter((b) => attribute(b, settings.attributionWindowDays).campaign === arm.cid && b.money.counted);
    const s = spend.campaigns.filter((c) => c.cid === arm.cid);
    return { key: arm.key, bookings: mine.length, revenueCents: mine.reduce((a, b) => a + b.money.revenueCents, 0), clicks: s.reduce((a, c) => a + c.clicks, 0), impressions: s.reduce((a, c) => a + c.impressions, 0), spendCents: s.reduce((a, c) => a + c.spendCents, 0) };
  });
}

export async function evaluateTest(q: Q, ownerId: string, t: AbTest, today: string) {
  const arms = await abResults(q, ownerId, t);
  return { arms, evaluation: evaluateAbTest(t, arms, today) };
}

/**
 * Conclude (a person, marketing.approve): only after the end date with the minimum sample in every arm. The result
 * (winner, or «no clear winner») is computed by the rule — the person cannot pick a winner.
 */
export async function concludeAbTest(q: Q, ownerId: string, id: number, actorId: number, today: string, now = Date.now()) {
  const t = await getAbTest(q, ownerId, id);
  if (!t) throw new AnalyticsError("NOT_FOUND");
  if (t.status !== "running") throw new AnalyticsError("NOT_RUNNING");
  const { arms, evaluation } = await evaluateTest(q, ownerId, t, today);
  if (evaluation.state === "not_started" || evaluation.state === "too_early" || evaluation.state === "insufficient_sample") throw new AnalyticsError(evaluation.state === "insufficient_sample" ? "INSUFFICIENT_SAMPLE" : "TOO_EARLY", evaluation.reasons);
  const r = await q(`UPDATE marketing_ab_tests SET status='completed',result_json=$3,winner=$4,decided_by=$5,decided_at=$6,updated_at=$6 WHERE owner_id=$1 AND id=$2 AND status='running' RETURNING id`,
    [ownerId, id, JSON.stringify({ ...evaluation, arms }), evaluation.winner, actorId, now]);
  if (!r.rows.length) throw new AnalyticsError("CONCURRENT_CHANGE");
  return evaluation;
}

// ───────────────────────────── proposals (Approval Center source «marketing_proposals») ─────────────────────────────

export async function insertProposals(q: Q, ownerId: string, weekStart: string, proposals: Proposal[], now = Date.now()): Promise<number[]> {
  const ids: number[] = [];
  for (const p of proposals) {
    const r = await q(`INSERT INTO marketing_proposals(owner_id,week_start,kind,dedupe_key,title_el,title_en,reasoning_el,uncertainty_el,evidence_json,content,status,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'pending',$11)
      ON CONFLICT (owner_id,week_start,dedupe_key) DO NOTHING RETURNING id`, [ownerId, weekStart, p.kind, p.dedupeKey.slice(0, 200), p.titleEl.slice(0, 300), p.titleEn.slice(0, 300), p.reasoningEl, p.uncertaintyEl, JSON.stringify(p.evidence), proposalContent(weekStart, p), now]);
    if (r.rows.length) ids.push(Number(r.rows[0].id));
  }
  return ids;
}

/**
 * Approval Center executor: records the owner's decision on a proposal — and nothing else. No budget, campaign, post or
 * setting is touched here (the owner acts in the module, under that module's own approval).
 */
export async function decideProposal(q: Q, ownerId: string, id: number, approve: boolean, reason: string, actorId: number, now = Date.now()) {
  const r = await q(`UPDATE marketing_proposals SET status=$3,decided_by=$4,decided_at=$5,decision_reason=$6 WHERE owner_id=$1 AND id=$2 AND status='pending' RETURNING id`, [ownerId, id, approve ? "approved" : "rejected", actorId, now, String(reason ?? "").slice(0, 300)]);
  if (!r.rows.length) throw new Error("NOT_PENDING");
}

export async function listProposals(q: Q, ownerId: string, limit = 50) {
  return (await q(`SELECT id,week_start,kind,title_el,title_en,reasoning_el,uncertainty_el,status,created_at,decided_at FROM marketing_proposals WHERE owner_id=$1 ORDER BY (status='pending') DESC,id DESC LIMIT $2`, [ownerId, limit])).rows.map((r) => ({
    id: Number(r.id), weekStart: String(r.week_start), kind: String(r.kind), titleEl: String(r.title_el), titleEn: String(r.title_en), reasoningEl: String(r.reasoning_el), uncertaintyEl: String(r.uncertainty_el), status: String(r.status), createdAt: Number(r.created_at), decidedAt: r.decided_at === null ? null : Number(r.decided_at),
  }));
}

// ───────────────────────────── weekly review ─────────────────────────────

/**
 * The weekly continuous-improvement review of the last complete week: metrics, incremental estimates, A/B evaluations,
 * proposals (pending in the Approval Center — idempotent per week) and the Greek report (stored, replaced on re-run).
 * It reads and proposes only: never a budget change, never an action.
 */
export async function runWeeklyReview(q: Q, ownerId: string, x: { today: string; now?: number; actorId?: number | null }) {
  const now = x.now ?? Date.now();
  const week = previousWeek(x.today);
  const settings = await loadAnalyticsSettings(q, ownerId);
  const [metrics, incremental, tests, snapshot, mset, stats, step, scheduled] = await Promise.all([
    marketingMetrics(q, ownerId, week.start, week.end),
    incrementalRows(q, ownerId, week.start, week.end, settings.minSampleBookings, x.today),
    listAbTests(q, ownerId, 20),
    loadPmsSnapshot(q, ownerId, { today: x.today, now, horizonDays: 60 }).catch(() => null),
    loadMarketingSettings(q, ownerId),
    suggestionStats(q, ownerId, now - 30 * 86_400_000),
    q(`SELECT activation_step FROM inbox_settings WHERE owner_id=$1`, [ownerId]).then((r) => Number(r.rows[0]?.activation_step ?? 1) || 1),
    q(`SELECT count(*)::int n FROM content_items WHERE owner_id=$1 AND status IN ('approved','scheduled','pending_approval') AND scheduled_at>=$2 AND scheduled_at<$3`, [ownerId, now, now + 14 * 86_400_000]).then((r) => Number(r.rows[0]?.n ?? 0)),
  ]);
  const opportunities = snapshot ? opportunityAlerts(findOpportunities(snapshot, mset), "el", 5).map((a) => ({ id: a.id, title: a.title })) : [];
  const evaluated = [];
  for (const t of tests.filter((t) => t.status === "running")) evaluated.push({ id: t.id, name: t.name, status: t.status, evaluation: (await evaluateTest(q, ownerId, t, x.today)).evaluation });
  const proposals = weeklyProposals({ weekStart: week.start, weekEnd: week.end, campaigns: metrics.campaigns, net: metrics.net, opportunities, scheduledNext14: scheduled, inbox: { unchangedPercent: stats.unchangedPercent, sample: stats.sample, activationStep: step }, abTests: evaluated });
  // Proposals older than 21 days that nobody decided expire (the Approval Center would refuse them anyway).
  await q(`UPDATE marketing_proposals SET status='expired' WHERE owner_id=$1 AND status='pending' AND created_at<$2`, [ownerId, now - 21 * 86_400_000]);
  const inserted = await insertProposals(q, ownerId, week.start, proposals, now);
  const data: ReportData = {
    weekStart: week.start, weekEnd: week.end, windowDays: settings.attributionWindowDays, vatPercent: settings.vatPercent,
    funnel: { leads: metrics.funnel.leads, leadsBooked: metrics.funnel.leadsBooked, checkoutSessions: metrics.funnel.checkoutSessions, checkoutSessionsAttributed: metrics.funnel.checkoutSessionsAttributed, visits: null, clicks: metrics.funnel.clicks },
    totals: { attributed: metrics.totals.attributed, confirmed: metrics.totals.confirmed, cancelled: metrics.totals.cancelled, reconciledCancellations: metrics.totals.reconciledCancellations, revenueCents: metrics.totals.revenueCents, revenueExVatCents: metrics.totals.revenueExVatCents, spendCents: metrics.totals.spendCents, cpaCents: metrics.totals.cpaCents, roas: metrics.totals.roas },
    campaigns: metrics.campaigns, net: metrics.net, saved: metrics.saved, incremental,
    abTests: evaluated.map((t) => ({ name: t.name, evaluation: t.evaluation })), proposals: proposals.map((p) => ({ kind: p.kind, titleEl: p.titleEl })),
  };
  const text = weeklyReportText(data);
  await q(`INSERT INTO marketing_weekly_reports(owner_id,week_start,week_end,report_json,text_el,created_by,created_at) VALUES($1,$2,$3,$4,$5,$6,$7)
    ON CONFLICT (owner_id,week_start) DO UPDATE SET week_end=EXCLUDED.week_end,report_json=EXCLUDED.report_json,text_el=EXCLUDED.text_el,created_by=EXCLUDED.created_by,created_at=EXCLUDED.created_at`,
  [ownerId, week.start, week.end, JSON.stringify(data), text, x.actorId ?? null, now]);
  return { week, data, text, proposals: inserted, proposalCount: proposals.length };
}

export async function latestReport(q: Q, ownerId: string, weekStart?: string) {
  const r = (await q(weekStart ? `SELECT week_start,week_end,report_json,text_el,created_at FROM marketing_weekly_reports WHERE owner_id=$1 AND week_start=$2` : `SELECT week_start,week_end,report_json,text_el,created_at FROM marketing_weekly_reports WHERE owner_id=$1 ORDER BY week_start DESC LIMIT 1`, weekStart ? [ownerId, weekStart] : [ownerId])).rows[0];
  if (!r) return null;
  let data: ReportData | null = null;
  try { data = JSON.parse(String(r.report_json)); } catch { data = null; }
  return { weekStart: String(r.week_start), weekEnd: String(r.week_end), text: String(r.text_el), data, createdAt: Number(r.created_at) };
}
export async function reportWeeks(q: Q, ownerId: string, limit = 12) {
  return (await q(`SELECT week_start,week_end FROM marketing_weekly_reports WHERE owner_id=$1 ORDER BY week_start DESC LIMIT $2`, [ownerId, limit])).rows.map((r) => ({ weekStart: String(r.week_start), weekEnd: String(r.week_end) }));
}

// ───────────────────────────── dashboard pieces (alias-free) ─────────────────────────────

/** Spend vs the three app limits (S4), read only. */
export async function spendVsLimits(q: Q, ownerId: string, today: string) {
  const [settings, ads, spend] = await Promise.all([loadMarketingSettings(q, ownerId), loadAdsSettings(q, ownerId), spendTotals(q, ownerId, today)]);
  const limits = appLimits(settings, ads);
  const pct = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 1000) / 10 : null);
  return { limits, spend, todayPercent: pct(spend.todayCents, limits.dailyCents), monthPercent: pct(spend.monthCents, limits.monthlyCents), limitSet: limits.monthlyCents > 0 };
}

/** Scheduled content (next 14 days) and live / waiting ad campaigns. */
export async function scheduledWork(q: Q, ownerId: string, now = Date.now()) {
  const [items, ads] = await Promise.all([
    q(`SELECT id,format,language,left(caption,80) AS caption,status,scheduled_at FROM content_items WHERE owner_id=$1 AND status IN ('approved','scheduled','pending_approval') AND (scheduled_at IS NULL OR scheduled_at>=$2) ORDER BY scheduled_at NULLS LAST,id LIMIT 30`, [ownerId, now - 3_600_000]),
    q(`SELECT id,name,status,run_from,run_until,daily_budget_cents,lifetime_budget_cents FROM ad_campaigns WHERE owner_id=$1 AND status IN ('pending_approval','approved','created','active','paused','uncertain') ORDER BY id DESC LIMIT 30`, [ownerId]),
  ]);
  return {
    posts: items.rows.map((r) => ({ id: Number(r.id), format: String(r.format), language: String(r.language), caption: String(r.caption ?? ""), status: String(r.status), scheduledAt: r.scheduled_at === null ? null : Number(r.scheduled_at) })),
    campaigns: ads.rows.map((r) => ({ id: Number(r.id), name: String(r.name), status: String(r.status), runFrom: String(r.run_from), runUntil: String(r.run_until), dailyBudgetCents: Number(r.daily_budget_cents), lifetimeBudgetCents: Number(r.lifetime_budget_cents) })),
  };
}

export { AB_KPIS, daysIn };
