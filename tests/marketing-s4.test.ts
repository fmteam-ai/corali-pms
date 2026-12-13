// Social Manager S4 — Meta Ads on a real schema (PGlite) with the FAKE Meta client: lifecycle, owner-only approval
// (Approval Center, content hash) invalidated by any change, creation always PAUSED, owner-only activation, the three
// spend-limit levels and automatic pause, never raising a budget, idempotent creation (timeout after send, lease,
// concurrent clicks), the Ads kill switch, insights sync + spend reconciliation, fake / Graph failure modes.
// NO network: global fetch is replaced by a function that throws for the whole file; the Graph client is only ever
// given a stub fetch.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import {
  ADS_LEGAL_GATES, AdsError, activateCampaign, adHash, adsSpendSummary, appLimits, autoPauseReasons, canonicalAd, createAdDraft, createOnMeta, decideAdCampaign,
  endCampaign, expectedCost, getAdCampaign, pauseForKillSwitch, MODE_CHANGED_EL, normalizeAdProposal, pauseCampaign, reconcileCreations, roomsForStay, runAdsGuard, saveAdsSettings, setAdsKillSwitch,
  submitAdForApproval, syncInsights, updateAdDraft, validateAdProposal, CREATE_LEASE_MS, STALE_SYNC_MS, SUGGESTED_MONTHLY_LIMIT_CENTS,
  type Actor, type AdProposal, type AlertFn, type GuardContext, type CreateContext,
} from "../lib/marketing/ads-core.ts";
import { MetaAdsError, assertNoTrackingFields, createFakeMetaAdsClient, graphAdsClient, type FakeMetaAdsClient } from "../lib/marketing/meta-ads-client.ts";
import { DEFAULT_SETTINGS } from "../lib/marketing/opportunities-core.ts";
import { APPROVAL_SOURCES, DECIDABLE, decide, loadDecidableItems } from "../lib/approval-center-core.ts";
import { DEFAULT_GRAPH_VERSION } from "../lib/meta-connect-core.ts";
import { META_GRAPH_VERSION } from "../scripts/meta-graph-version.mjs";
import { can } from "../lib/security/permissions.ts";

// Guard: any real network call in this file fails the test.
const realFetch = globalThis.fetch;
globalThis.fetch = (() => { throw new Error("NETWORK_FORBIDDEN_IN_TESTS"); }) as typeof fetch;
test.after(() => { globalThis.fetch = realFetch; });

const O = "hotel-corali";
const TODAY = "2027-06-01";
const NOW = Date.now();
const ORIGIN = "https://book.example.com";
const owner: Actor = { kind: "staff", id: 1, may: (p) => can("owner", p as never) };
const admin: Actor = { kind: "staff", id: 2, may: (p) => can("admin", p as never) };
const LIMITS = appLimits({ maxMonthlyAdsCents: 30_000 }, { dailyLimitCents: 0, nearLimitPercent: 90 }); // €300 / month, €10 / day

function days(from: string, n: number, free: Record<string, number>) {
  return Array.from({ length: n }, (_, i) => ({
    date: new Date(Date.parse(`${from}T00:00:00Z`) + i * 86_400_000).toISOString().slice(0, 10),
    byType: Object.entries(free).map(([roomType, available]) => ({ roomType, capacity: 2, occupied: 2 - available, available })),
  }));
}
const OPEN = days(TODAY, 120, { double: 2, suite: 1 });
const SOLD_OUT = days(TODAY, 120, { double: 0, suite: 0 });

function proposal(over: Partial<AdProposal> = {}): AdProposal {
  const p: AdProposal = {
    name: "Ιούλιος για ζευγάρια", objective: "OUTCOME_TRAFFIC", stayFrom: "2027-07-01", stayTo: "2027-07-05", runFrom: "2027-06-02", runUntil: "2027-06-20",
    audience: { countries: ["DE", "GR"], ageMin: 25, ageMax: 60, languages: ["de", "el"] }, roomTypes: ["double"],
    dailyBudgetCents: 500, lifetimeBudgetCents: 5_000, expectedCostCents: 0, measurement: "cid_clicks_bookings",
    creative: { assetId: 7, headline: "Θάλασσα στα πόδια σας", primaryText: "Κλείστε απευθείας στο Hotel Corali για τον Ιούλιο.", cta: "BOOK_TRAVEL", lang: "el" },
    cid: "ads-test1", landingUrl: `${ORIGIN}/book?checkIn=2027-07-01&checkOut=2027-07-05&cid=ads-test1`, ...over,
  };
  p.expectedCostCents = expectedCost(p);
  return p;
}
const vctx = (over: Record<string, unknown> = {}) => ({ today: TODAY, limits: LIMITS, days: OPEN, assetUsable: true, bookingOrigin: ORIGIN, ...over });
type AlertRec = Parameters<AlertFn>[0];
function alerts() { const list: AlertRec[] = []; const fn: AlertFn = async (x) => { list.push(x); }; return { list, fn }; }
const cctx = (over: Partial<CreateContext> = {}): CreateContext => ({ ...vctx(), killSwitch: false, pageId: "123456789", assetBase64: "iVBORw0KGgo=", ...over });
const gctx = (over: Partial<GuardContext> = {}): GuardContext => ({ today: TODAY, now: NOW, limits: LIMITS, killSwitch: false, tokenExpiresAt: null, days: OPEN, assetUsable: async () => true, ...over });

async function schema() {
  const d = new PGlite();
  await d.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const q = async (sql: string, p: unknown[]) => ({ rows: (await d.query(sql, p)).rows as Record<string, unknown>[] });
  return { d, q };
}
type QF = Awaited<ReturnType<typeof schema>>["q"];

/** Through the Approval Center's one decision procedure (permission, exact hash, idempotency). */
async function approveInCenter(q: QF, campaignId: number, actor: Actor, approve = true, key = `k-${campaignId}-${Math.random().toString(36).slice(2, 12)}-xx`) {
  const id = (await getAdCampaign(q, O, campaignId))!.approvalRequestId ?? -1;
  const items = (await loadDecidableItems(q, O, owner.may, "el")).items.filter((i) => i.source === "ad_campaigns" && i.id === id);
  const hash = items[0]?.hash ?? "missing";
  return decide(q, { ownerId: O, source: "ad_campaigns", itemId: id, approve, reason: "", hash, viewedAt: Date.now(), idempotencyKey: key, actor: { id: Number(actor.id), may: actor.may } },
    { ad_campaigns: ({ ownerId, itemId, approve: a, reason, actorId }) => decideAdCampaign(q, ownerId, itemId, a, reason, actorId) });
}

async function approved(q: QF, p = proposal()) {
  const { id, problems } = await createAdDraft(q, O, admin, p, vctx(), NOW);
  assert.deepEqual(problems, []);
  await submitAdForApproval(q, O, id, admin, vctx(), NOW);
  const r = await approveInCenter(q, id, owner);
  assert.equal(r.outcome, "approved", JSON.stringify(r));
  return id;
}
async function onMeta(q: QF, fake: FakeMetaAdsClient, p = proposal()) {
  const id = await approved(q, p);
  const r = await createOnMeta(q, fake, O, id, admin, cctx(), NOW);
  assert.equal(r.status, "created", JSON.stringify(r));
  return id;
}
async function active(q: QF, fake: FakeMetaAdsClient, p = proposal()) {
  const id = await onMeta(q, fake, p);
  await activateCampaign(q, fake, O, id, owner, gctx());
  return id;
}
const status = async (q: QF, id: number) => (await getAdCampaign(q, O, id))!.status;
const objectsOf = (fake: FakeMetaAdsClient, kind: string) => [...fake.objects.values()].filter((o) => o.kind === kind);

// ───────────────────────────── lifecycle & permissions ─────────────────────────────

test("lifecycle: draft → pending_approval → approved (Approval Center) → created PAUSED → active (owner) → paused → ended", async () => {
  const { q } = await schema();
  const fake = createFakeMetaAdsClient();
  const { id } = await createAdDraft(q, O, admin, proposal(), vctx(), NOW);
  assert.equal(await status(q, id), "draft");
  await assert.rejects(createOnMeta(q, fake, O, id, admin, cctx(), NOW), (e: AdsError) => e.code === "NOT_APPROVED");
  await submitAdForApproval(q, O, id, admin, vctx(), NOW);
  assert.equal(await status(q, id), "pending_approval");
  assert.equal((await approveInCenter(q, id, owner)).outcome, "approved");
  const c = (await getAdCampaign(q, O, id))!;
  assert.equal(c.status, "approved"); assert.equal(c.approvedHash, c.contentHash); assert.equal(c.approvedBy, 1);
  assert.equal((await createOnMeta(q, fake, O, id, admin, cctx(), NOW)).status, "created");
  assert.equal(await status(q, id), "created");
  for (const k of ["campaign", "adset", "ad"]) assert.ok(objectsOf(fake, k).every((o) => o.status === "PAUSED"), `${k} created PAUSED`);
  await activateCampaign(q, fake, O, id, owner, gctx());
  assert.equal(await status(q, id), "active");
  assert.equal(objectsOf(fake, "campaign")[0].status, "ACTIVE");
  assert.deepEqual((await pauseCampaign(q, fake, O, id, admin, "MANUAL", NOW)).ok, true, "admin holds marketing.killswitch: may pause");
  assert.equal(await status(q, id), "paused");
  assert.equal(objectsOf(fake, "campaign")[0].status, "PAUSED");
  await endCampaign(q, fake, O, id, owner, "MANUAL", NOW);
  assert.equal(await status(q, id), "ended");
  const events = (await q(`SELECT event FROM ad_campaign_events WHERE campaign_id=$1 ORDER BY id`, [id])).rows.map((r) => r.event);
  assert.deepEqual(events, ["drafted", "submitted", "approved", "create_started", "created_paused", "activated", "paused", "ended"]);
});

test("permissions: the admin prepares but can neither approve nor activate; activation only by a person with marketing.spend", async () => {
  const { q } = await schema();
  const fake = createFakeMetaAdsClient();
  const { id } = await createAdDraft(q, O, admin, proposal(), vctx(), NOW);
  await submitAdForApproval(q, O, id, admin, vctx(), NOW);
  const r = await approveInCenter(q, id, admin);
  assert.equal(r.outcome, "refused"); assert.equal(r.code, "FORBIDDEN");
  assert.equal(await status(q, id), "pending_approval");
  assert.equal((await approveInCenter(q, id, owner)).outcome, "approved");
  await createOnMeta(q, fake, O, id, admin, cctx(), NOW);
  await assert.rejects(activateCampaign(q, fake, O, id, admin, gctx()), (e: AdsError) => e.code === "FORBIDDEN");
  await assert.rejects(activateCampaign(q, fake, O, id, { kind: "system", id: null, may: () => true }, gctx()), (e: AdsError) => e.code === "FORBIDDEN", "the system never activates");
  assert.equal(can("admin", "marketing.spend"), false); assert.equal(can("admin", "marketing.approve"), false); assert.equal(can("admin", "marketing.killswitch"), true);
  const src = APPROVAL_SOURCES.find((s) => s.key === "ad_campaigns");
  assert.equal(src?.permission, "marketing.approve"); assert.equal(DECIDABLE.ad_campaigns.permission, "marketing.approve");
  // The database itself refuses an active row without the person who activated it, or an approved row without approval.
  await assert.rejects(q(`UPDATE ad_campaigns SET activated_by=NULL WHERE id=$1 AND status='created'`, [id]).then(() => q(`UPDATE ad_campaigns SET status='active' WHERE id=$1`, [id])));
  await assert.rejects(q(`UPDATE ad_campaigns SET approved_by=NULL WHERE id=$1`, [id]));
});

// ───────────────────────────── approvals invalidated on change ─────────────────────────────

test("approval: any change of budget / audience / creative drops the approval; a tampered proposal is CONTENT_CHANGED", async () => {
  const { q } = await schema();
  const fake = createFakeMetaAdsClient();
  const id = await approved(q);
  // Budget change → draft, approval cleared.
  const r = await updateAdDraft(q, O, id, admin, proposal({ dailyBudgetCents: 600 }), vctx(), NOW);
  assert.equal(r.changed, true);
  let c = (await getAdCampaign(q, O, id))!;
  assert.equal(c.status, "draft"); assert.equal(c.approvedHash, null); assert.equal(c.version, 2);
  await assert.rejects(createOnMeta(q, fake, O, id, admin, cctx(), NOW), (e: AdsError) => e.code === "NOT_APPROVED");
  // Same content again: no change, no new approval needed.
  assert.equal((await updateAdDraft(q, O, id, admin, proposal({ dailyBudgetCents: 600 }), vctx(), NOW)).changed, false);
  // Pending approval, then the content changes under the owner's eyes: the decision is refused.
  await submitAdForApproval(q, O, id, admin, vctx(), NOW);
  const items = (await loadDecidableItems(q, O, owner.may, "el")).items.filter((i) => i.source === "ad_campaigns");
  await q(`UPDATE ad_campaigns SET proposal_json=$2 WHERE id=$1`, [id, canonicalAd(proposal({ dailyBudgetCents: 900 }))]);
  const reqId = (await getAdCampaign(q, O, id))!.approvalRequestId!;
  const tampered = await decide(q, { ownerId: O, source: "ad_campaigns", itemId: reqId, approve: true, reason: "", hash: items[0].hash, viewedAt: Date.now(), idempotencyKey: "tampered-key-000001", actor: { id: 1, may: owner.may } },
    { ad_campaigns: (x) => decideAdCampaign(q, x.ownerId, x.itemId, x.approve, x.reason, x.actorId) });
  assert.equal(tampered.outcome, "refused"); assert.equal(tampered.code, "CONTENT_CHANGED");
  await assert.rejects(decideAdCampaign(q, O, reqId, true, "", 1, NOW), /CONTENT_CHANGED/, "the executor re-checks the stored hash too");
  // A campaign already on Meta: audience change while paused → draft + needs_meta_update; activation impossible until re-approved and re-applied PAUSED.
  const id2 = await active(q, fake, proposal({ cid: "ads-test2", landingUrl: `${ORIGIN}/book?cid=ads-test2` }));
  await assert.rejects(updateAdDraft(q, O, id2, admin, proposal({ cid: "ads-test2", landingUrl: `${ORIGIN}/book?cid=ads-test2`, audience: { countries: ["IT"], ageMin: 30, ageMax: 60, languages: ["it"] } }), vctx(), NOW), (e: AdsError) => e.code === "PAUSE_FIRST");
  await pauseCampaign(q, fake, O, id2, owner, "MANUAL", NOW);
  const changed = proposal({ cid: "ads-test2", landingUrl: `${ORIGIN}/book?cid=ads-test2`, audience: { countries: ["IT"], ageMin: 30, ageMax: 60, languages: ["it"] }, creative: { ...proposal().creative, headline: "Νέος τίτλος" } });
  await updateAdDraft(q, O, id2, admin, changed, vctx(), NOW);
  c = (await getAdCampaign(q, O, id2))!;
  assert.equal(c.status, "draft"); assert.equal(c.needsMetaUpdate, true);
  await assert.rejects(activateCampaign(q, fake, O, id2, owner, gctx()), (e: AdsError) => e.code === "NOT_ACTIVATABLE");
  await submitAdForApproval(q, O, id2, admin, vctx(), NOW);
  assert.equal((await approveInCenter(q, id2, owner)).outcome, "approved");
  fake.calls.length = 0;
  assert.equal((await createOnMeta(q, fake, O, id2, admin, cctx(), NOW)).status, "created");
  const ops = fake.calls.map((x) => x.op);
  assert.ok(ops.includes("updateAdSet") && ops.includes("createCreative") && ops.includes("updateAd"), ops.join(","));
  assert.ok(!ops.includes("createCampaign") && !ops.some((o) => o === "setStatus:ACTIVE"), "re-applied, still PAUSED, no duplicate campaign");
  assert.equal(objectsOf(fake, "campaign").filter((o) => o.name.includes("ad" + id2)).length, 1);
  assert.equal(objectsOf(fake, "campaign").find((o) => o.name.includes(`-ad${id2}`))!.status, "PAUSED");
  // A submission changed before the decision is superseded: the old Approval Center item can no longer be decided.
  const id3 = (await createAdDraft(q, O, admin, proposal({ cid: "ads-test11", landingUrl: `${ORIGIN}/book?cid=ads-test11` }), vctx(), NOW)).id;
  const { requestId: oldReq } = await submitAdForApproval(q, O, id3, admin, vctx(), NOW);
  await updateAdDraft(q, O, id3, admin, proposal({ cid: "ads-test11", landingUrl: `${ORIGIN}/book?cid=ads-test11`, lifetimeBudgetCents: 4_000 }), vctx(), NOW);
  assert.equal((await q(`SELECT status FROM ad_approval_requests WHERE id=$1`, [oldReq])).rows[0].status, "superseded");
  await assert.rejects(decideAdCampaign(q, O, oldReq, true, "", 1, NOW), /NOT_PENDING/);
  assert.equal((await loadDecidableItems(q, O, owner.may, "el")).items.filter((i) => i.source === "ad_campaigns" && i.id === oldReq).length, 0);
});

// ───────────────────────────── PAUSED creation & legal gates ─────────────────────────────

test("creation: always PAUSED, spend_cap = approved lifetime budget, safe targeting only; custom / lookalike / pixel refused", async () => {
  const { q } = await schema();
  const fake = createFakeMetaAdsClient();
  await onMeta(q, fake);
  const creates = fake.calls.filter((c) => /^create(Campaign|AdSet|Ad)$/.test(c.op));
  assert.equal(creates.length, 3);
  for (const c of creates) assert.equal(c.body?.status, "PAUSED", c.op);
  assert.equal(fake.calls.filter((c) => c.op === "setStatus:ACTIVE").length, 0, "creation never activates");
  const camp = creates.find((c) => c.op === "createCampaign")!.body!;
  assert.equal(camp.spend_cap, 5_000); assert.deepEqual(camp.special_ad_categories, []);
  const adset = creates.find((c) => c.op === "createAdSet")!.body!;
  assert.equal(adset.daily_budget, 500);
  assert.deepEqual(Object.keys(adset.targeting as object).sort(), ["age_max", "age_min", "geo_locations", "targeting_automation"]);
  assert.deepEqual(ADS_LEGAL_GATES, { customAudiences: false, lookalikeAudiences: false, pixel: false, conversionsApi: false, remarketing: false });
  assert.ok(Object.isFrozen(ADS_LEGAL_GATES));
  const raw = normalizeAdProposal({ ...proposal(), audience: { ...proposal().audience, customAudiences: ["123"] } } as unknown as Record<string, unknown>);
  assert.equal(raw.trackingRequested, true);
  assert.ok(validateAdProposal(raw, vctx()).includes("TRACKING_DISABLED"));
  await assert.rejects(createAdDraft(q, O, admin, { ...raw, cid: "ads-x9" }, vctx(), NOW), (e: AdsError) => e.code === "TRACKING_DISABLED");
  assert.equal(normalizeAdProposal({ ...proposal(), pixelId: "1" } as unknown as Record<string, unknown>).trackingRequested, true);
  assert.throws(() => assertNoTrackingFields({ targeting: { custom_audiences: [{ id: 1 }] } }), /FORBIDDEN_FIELD/);
  assert.throws(() => assertNoTrackingFields({ promoted_object: { pixel_id: "1" } }), /FORBIDDEN_FIELD/);
  // Only approved assets: an unusable asset is refused at proposal and at creation.
  assert.ok(validateAdProposal(proposal(), vctx({ assetUsable: false })).includes("ASSET_NOT_USABLE"));
  const id2 = await approved(q, proposal({ cid: "ads-test3", landingUrl: `${ORIGIN}/book?cid=ads-test3` }));
  await assert.rejects(createOnMeta(q, fake, O, id2, admin, cctx({ assetUsable: false }), NOW), (e: AdsError) => e.code === "VALIDATION_FAILED" && e.problems.includes("ASSET_NOT_USABLE"));
  // Landing must be the booking engine with this campaign's cid.
  assert.ok(validateAdProposal(proposal({ landingUrl: "https://evil.example.com/book?cid=ads-test1" }), vctx()).includes("LANDING_INVALID"));
  assert.ok(validateAdProposal(proposal({ landingUrl: `${ORIGIN}/book?cid=other` }), vctx()).includes("LANDING_INVALID"));
});

test("proposal: every required field is checked (objective, stay & run dates, audience, rooms, budgets, expected cost, measurement)", () => {
  assert.deepEqual(validateAdProposal(proposal(), vctx()), []);
  const bad = normalizeAdProposal({ name: "x", objective: "OUTCOME_SALES", stayFrom: "2027-07-05", stayTo: "2027-07-01", runFrom: "", runUntil: "", audience: { countries: [], ageMin: 10, ageMax: 99 }, roomTypes: [], dailyBudgetCents: 10, lifetimeBudgetCents: 5, expectedCostCents: 1, measurement: "pixel", creative: {}, cid: "", landingUrl: "" });
  const problems = validateAdProposal(bad, vctx());
  for (const p of ["NAME_MISSING", "OBJECTIVE_INVALID", "STAY_DATES_INVALID", "RUN_DATES_INVALID", "AUDIENCE_INVALID", "ROOMS_MISSING", "DAILY_BUDGET_INVALID", "DAILY_ABOVE_LIFETIME", "MEASUREMENT_INVALID", "CREATIVE_TEXT_MISSING", "ASSET_NOT_USABLE", "CID_INVALID", "LANDING_INVALID"]) assert.ok(problems.includes(p as never), `${p} in ${problems}`);
  assert.ok(validateAdProposal({ ...proposal(), expectedCostCents: 1 }, vctx()).includes("EXPECTED_COST_MISMATCH"));
  assert.equal(expectedCost(proposal({ dailyBudgetCents: 500, lifetimeBudgetCents: 5_000 })), 5_000, "19 days × €5 capped at the €50 lifetime budget");
  assert.ok(validateAdProposal(proposal({ runUntil: "2027-07-05" }), vctx()).includes("RUN_AFTER_STAY"));
  assert.ok(validateAdProposal(proposal(), vctx({ days: SOLD_OUT })).includes("ROOMS_UNAVAILABLE"));
  assert.ok(validateAdProposal(proposal(), vctx({ days: null })).includes("ROOMS_UNKNOWN"), "no availability data → fail closed");
  assert.deepEqual(roomsForStay(OPEN, "2027-07-01", "2027-07-05", ["double"]), { unknown: false, soldOut: false, minAvailable: 2, nightsWithRooms: 4, nights: 4 });
});

// ───────────────────────────── spend limits ─────────────────────────────

test("spend limits: default 0 = no ads; app daily / monthly limits; per-campaign spend_cap never above the monthly limit", async () => {
  assert.equal(DEFAULT_SETTINGS.maxMonthlyAdsCents, 0, "no ads until the owner sets a limit");
  assert.equal(SUGGESTED_MONTHLY_LIMIT_CENTS, 30_000);
  const none = appLimits(DEFAULT_SETTINGS, { dailyLimitCents: 0, nearLimitPercent: 90 });
  assert.deepEqual(none, { monthlyCents: 0, dailyCents: 0, nearPercent: 90 });
  assert.ok(validateAdProposal(proposal(), vctx({ limits: none })).includes("ADS_LIMIT_NOT_SET"));
  assert.deepEqual(LIMITS, { monthlyCents: 30_000, dailyCents: 1_000, nearPercent: 90 }, "daily = monthly / 30 when unset");
  assert.equal(appLimits({ maxMonthlyAdsCents: 30_000 }, { dailyLimitCents: 50_000, nearLimitPercent: 90 }).dailyCents, 30_000, "daily never above monthly");
  assert.ok(validateAdProposal(proposal({ dailyBudgetCents: 1_500, lifetimeBudgetCents: 5_000 }), vctx()).includes("DAILY_ABOVE_APP_LIMIT"));
  assert.ok(validateAdProposal(proposal({ dailyBudgetCents: 1_000, lifetimeBudgetCents: 40_000 }), vctx()).includes("LIFETIME_ABOVE_MONTHLY_LIMIT"));
  // Activation refused when the active campaigns' daily budgets would exceed the app daily limit.
  const { q } = await schema();
  const fake = createFakeMetaAdsClient();
  await active(q, fake, proposal({ dailyBudgetCents: 800 }));
  const id2 = await onMeta(q, fake, proposal({ cid: "ads-test4", landingUrl: `${ORIGIN}/book?cid=ads-test4`, dailyBudgetCents: 500 }));
  await assert.rejects(activateCampaign(q, fake, O, id2, owner, gctx()), (e: AdsError) => e.code === "ACTIVATION_REFUSED" && e.problems.includes("DAILY_LIMIT_EXCEEDED"));
  await assert.rejects(activateCampaign(q, fake, O, id2, owner, gctx({ limits: none })), (e: AdsError) => e.problems.includes("ADS_LIMIT_NOT_SET"));
  // Settings: owner only; the sandbox flag can only be turned off with the typed confirmation.
  await assert.rejects(saveAdsSettings(q, O, admin, { dailyLimitCents: 100 }), (e: AdsError) => e.code === "FORBIDDEN");
  await assert.rejects(saveAdsSettings(q, O, owner, { sandbox: false }), (e: AdsError) => e.code === "LIVE_CONFIRMATION_REQUIRED");
  const s = await saveAdsSettings(q, O, owner, { adAccountId: "act_123456", dailyLimitCents: 700 });
  assert.equal(s.sandbox, true); assert.equal(s.dailyLimitCents, 700);
});

// ───────────────────────────── auto-pause & never auto-raise ─────────────────────────────

test("auto-pause: spend near the monthly limit, rooms sold out, stale data; re-activation only by a person; budgets never raised", async () => {
  const { q } = await schema();
  const fake = createFakeMetaAdsClient();
  const a = alerts();
  const id = await active(q, fake);
  const budgets = async () => (await q(`SELECT daily_budget_cents,lifetime_budget_cents,proposal_json FROM ad_campaigns WHERE id=$1`, [id])).rows[0];
  const before = await budgets();
  const meta = (await getAdCampaign(q, O, id))!.meta.campaignId!;
  // Healthy: synced, below limits → keeps running.
  fake.insights.set(meta, [{ day: "2027-06-02", spendCents: 300, impressions: 1000, clicks: 20 }]);
  await syncInsights(q, fake, O, { today: "2027-06-02", now: NOW, alert: a.fn });
  let g = await runAdsGuard(q, fake, O, gctx({ today: "2027-06-02", alert: a.fn }));
  assert.deepEqual(g.paused, []); assert.equal(await status(q, id), "active");
  // Another campaign spent most of the month (app level): ≥ 90% of €300 → every active campaign pauses.
  const other = await onMeta(q, fake, proposal({ cid: "ads-test5", landingUrl: `${ORIGIN}/book?cid=ads-test5` }));
  await q(`INSERT INTO ad_spend_daily(owner_id,campaign_id,day,spend_cents,impressions,clicks,synced_at) VALUES($1,$2,'2027-06-01',26800,0,0,$3)`, [O, other, NOW]);
  fake.calls.length = 0;
  g = await runAdsGuard(q, fake, O, gctx({ today: "2027-06-02", alert: a.fn }));
  assert.equal(g.paused.length, 1); assert.ok(g.paused[0].reasons.includes("MONTHLY_LIMIT_NEAR"), JSON.stringify(g.paused));
  assert.equal(await status(q, id), "paused");
  assert.ok(a.list.some((x) => x.key === `ads:auto-paused:${id}`));
  assert.ok(!fake.calls.some((c) => /^(update|create)/.test(c.op) || c.op === "setStatus:ACTIVE"), `guard only pauses: ${fake.calls.map((c) => c.op)}`);
  // Condition gone: the guard never re-activates.
  await q(`DELETE FROM ad_spend_daily WHERE campaign_id=$1`, [other]);
  await runAdsGuard(q, fake, O, gctx({ today: "2027-06-02" }));
  assert.equal(await status(q, id), "paused", "re-activation is a person's decision");
  const c = (await getAdCampaign(q, O, id))!;
  assert.equal(c.pausedBy, null); assert.match(c.pausedReason, /MONTHLY_LIMIT_NEAR/);
  assert.deepEqual(await budgets(), before, "the system never changes (raises) a budget");
  // A person re-activates; then the rooms sell out → paused again.
  await q(`UPDATE ad_campaigns SET last_sync_at=$2 WHERE id=$1`, [id, NOW]);
  await activateCampaign(q, fake, O, id, owner, gctx({ today: "2027-06-02" }));
  g = await runAdsGuard(q, fake, O, gctx({ today: "2027-06-02", days: SOLD_OUT }));
  assert.deepEqual(g.paused[0].reasons, ["ROOMS_SOLD_OUT"]);
  await assert.rejects(activateCampaign(q, fake, O, id, owner, gctx({ days: SOLD_OUT })), (e: AdsError) => e.problems.includes("ROOMS_SOLD_OUT"));
  // Insufficient data: no successful sync for longer than STALE_SYNC_MS.
  await activateCampaign(q, fake, O, id, owner, gctx());
  g = await runAdsGuard(q, fake, O, gctx({ now: NOW + STALE_SYNC_MS + 60_000 }));
  assert.ok(g.paused[0].reasons.includes("INSUFFICIENT_DATA"));
  assert.deepEqual(await budgets(), before);
  // Run window over → ended (paused on Meta first).
  await q(`UPDATE ad_campaigns SET last_sync_at=$2 WHERE id=$1`, [id, NOW]);
  await activateCampaign(q, fake, O, id, owner, gctx());
  g = await runAdsGuard(q, fake, O, gctx({ today: "2027-06-21" }));
  assert.deepEqual(g.ended, [id]); assert.equal(await status(q, id), "ended");
  assert.equal(objectsOf(fake, "campaign").find((o) => o.id === meta)!.status, "PAUSED");
  // Pure rules.
  const base = { now: NOW, killSwitch: false, account: { ok: true, reason: null }, limits: LIMITS, todaySpendCents: 0, monthSpendCents: 0, campaign: { spendCents: 0, activatedAt: NOW, lastSyncAt: NOW, lifetimeBudgetCents: 5_000 }, rooms: { soldOut: false, unknown: false }, assetUsable: true } as const;
  assert.deepEqual(autoPauseReasons(base), []);
  assert.deepEqual(autoPauseReasons({ ...base, todaySpendCents: 900 }), ["DAILY_LIMIT_NEAR"]);
  assert.deepEqual(autoPauseReasons({ ...base, campaign: { ...base.campaign, spendCents: 4_500 } }), ["CAMPAIGN_BUDGET_NEAR"]);
  assert.deepEqual(autoPauseReasons({ ...base, assetUsable: false }), ["ASSET_NOT_USABLE"]);
  assert.deepEqual(autoPauseReasons({ ...base, limits: appLimits(DEFAULT_SETTINGS, { dailyLimitCents: 0, nearLimitPercent: 90 }) }), ["LIMIT_NOT_SET"]);
});

test("auto-pause: ad account not responding — pause not confirmed stays visible (active + pause_requested + critical alert), retried next run", async () => {
  const { q } = await schema();
  const fake = createFakeMetaAdsClient();
  const a = alerts();
  const id = await active(q, fake);
  await q(`UPDATE ad_campaigns SET last_sync_at=$2 WHERE id=$1`, [id, NOW]);
  fake.failAll("UNAVAILABLE");
  let g = await runAdsGuard(q, fake, O, gctx({ alert: a.fn }));
  assert.deepEqual(g.account, { ok: false, reason: "ACCOUNT_NOT_RESPONDING" });
  assert.equal(g.paused[0].ok, false);
  const c = (await getAdCampaign(q, O, id))!;
  assert.equal(c.status, "active", "never shown as paused while it may still spend");
  assert.ok(c.pauseRequestedAt);
  assert.ok(a.list.some((x) => x.key === `ads:pause-failed:${id}` && x.priority === "critical"));
  fake.failAll(null);
  fake.failNext("getAccount", "TOKEN_EXPIRED");
  g = await runAdsGuard(q, fake, O, gctx({ alert: a.fn }));
  assert.deepEqual(g.account, { ok: false, reason: "TOKEN_EXPIRED" });
  assert.equal(await status(q, id), "paused");
  assert.equal((await getAdCampaign(q, O, id))!.pauseRequestedAt, null);
  // Disabled account → refused activation.
  fake.account.status = 2;
  await assert.rejects(activateCampaign(q, fake, O, id, owner, gctx()), (e: AdsError) => e.problems.includes("ACCOUNT_DISABLED"));
  fake.account.status = 1;
  await assert.rejects(activateCampaign(q, fake, O, id, owner, gctx({ tokenExpiresAt: NOW - 1 })), (e: AdsError) => e.problems.includes("TOKEN_EXPIRED"));
});

// ───────────────────────────── idempotency ─────────────────────────────

test("idempotency: two clicks at once create one campaign; timeout after send → uncertain → reconciled by key, no duplicate", async () => {
  const { q } = await schema();
  const fake = createFakeMetaAdsClient();
  const id = await approved(q);
  const both = await Promise.allSettled([createOnMeta(q, fake, O, id, admin, cctx(), NOW), createOnMeta(q, fake, O, id, admin, cctx(), NOW)]);
  assert.equal(both.filter((r) => r.status === "fulfilled").length, 1);
  assert.ok(both.some((r) => r.status === "rejected" && (r.reason as AdsError).code === "ALREADY_IN_PROGRESS"));
  assert.equal(objectsOf(fake, "campaign").length, 1);
  // Timeout after send: Meta created the campaign but the answer was lost.
  const fake2 = createFakeMetaAdsClient();
  const a = alerts();
  const id2 = await approved(q, proposal({ cid: "ads-test6", landingUrl: `${ORIGIN}/book?cid=ads-test6` }));
  fake2.failNext("createCampaign", "TIMEOUT_AFTER_SEND", { applied: true });
  const r = await createOnMeta(q, fake2, O, id2, admin, cctx({ alert: a.fn }), NOW);
  assert.equal(r.status, "uncertain");
  let c = (await getAdCampaign(q, O, id2))!;
  assert.equal(c.status, "uncertain"); assert.equal(c.uncertainStep, "campaign"); assert.equal(c.meta.campaignId, null);
  assert.ok(a.list.some((x) => x.key === `ads:uncertain:${id2}`));
  await assert.rejects(createOnMeta(q, fake2, O, id2, admin, cctx(), NOW), (e: AdsError) => e.code === "NOT_APPROVED", "an uncertain creation is never blindly retried");
  const rec = await reconcileCreations(q, fake2, O, Date.now());
  assert.deepEqual(rec, [{ id: id2, outcome: "found" }]);
  c = (await getAdCampaign(q, O, id2))!;
  assert.equal(c.status, "approved"); assert.equal(c.meta.campaignId, objectsOf(fake2, "campaign")[0].id);
  assert.equal((await createOnMeta(q, fake2, O, id2, admin, cctx(), NOW)).status, "created");
  for (const k of ["campaign", "adset", "creative", "ad"]) assert.equal(objectsOf(fake2, k).length, 1, `exactly one ${k}`);
  // Timeout after send that did NOT reach Meta: not found → after the settle time back to approved, then created once.
  const fake3 = createFakeMetaAdsClient();
  const id3 = await approved(q, proposal({ cid: "ads-test7", landingUrl: `${ORIGIN}/book?cid=ads-test7` }));
  fake3.failNext("createAdSet", "TIMEOUT_AFTER_SEND", { applied: false });
  assert.equal((await createOnMeta(q, fake3, O, id3, admin, cctx(), NOW)).status, "uncertain");
  assert.deepEqual(await reconcileCreations(q, fake3, O, Date.now()), [{ id: id3, outcome: "wait" }]);
  assert.deepEqual(await reconcileCreations(q, fake3, O, Date.now() + 6 * 60_000), [{ id: id3, outcome: "not_found" }]);
  assert.equal((await createOnMeta(q, fake3, O, id3, admin, cctx(), NOW)).status, "created");
  assert.equal(objectsOf(fake3, "campaign").length, 1); assert.equal(objectsOf(fake3, "adset").length, 1);
  // A worker that died mid-creation: its lease expires → uncertain (never left «creating»).
  const id4 = await approved(q, proposal({ cid: "ads-test8", landingUrl: `${ORIGIN}/book?cid=ads-test8` }));
  await q(`UPDATE ad_campaigns SET status='creating',create_started_at=$2,create_step='adset' WHERE id=$1`, [id4, NOW - CREATE_LEASE_MS - 1]);
  await reconcileCreations(q, fake3, O, NOW);
  assert.equal((await getAdCampaign(q, O, id4))!.status, "uncertain");
});

// ───────────────────────────── kill switch ─────────────────────────────

test("kill switch: pauses every active ad now, blocks creation and activation; only the owner turns it off and nothing restarts by itself", async () => {
  const { q } = await schema();
  const fake = createFakeMetaAdsClient();
  const id = await active(q, fake);
  const id2 = await approved(q, proposal({ cid: "ads-test9", landingUrl: `${ORIGIN}/book?cid=ads-test9` }));
  const r = await setAdsKillSwitch(q, fake, O, true, admin, "έλεγχος", NOW);
  assert.deepEqual(r.paused, [{ id, ok: true }]);
  assert.equal(await status(q, id), "paused");
  assert.equal((await getAdCampaign(q, O, id))!.pausedReason, "KILL_SWITCH");
  await assert.rejects(createOnMeta(q, fake, O, id2, admin, cctx({ killSwitch: true }), NOW), (e: AdsError) => e.code === "KILL_SWITCH");
  await assert.rejects(activateCampaign(q, fake, O, id, owner, gctx({ killSwitch: true })), (e: AdsError) => e.problems.includes("KILL_SWITCH"));
  await assert.rejects(setAdsKillSwitch(q, fake, O, false, admin, "", NOW), (e: AdsError) => e.code === "FORBIDDEN");
  await assert.rejects(setAdsKillSwitch(q, fake, O, true, { kind: "staff", id: 9, may: (p) => can("reception", p as never) }, "", NOW), (e: AdsError) => e.code === "FORBIDDEN");
  await setAdsKillSwitch(q, fake, O, false, owner, "ok", NOW);
  assert.equal((await q(`SELECT kill_switch FROM ads_settings WHERE owner_id=$1`, [O])).rows[0].kill_switch, false);
  assert.equal(await status(q, id), "paused", "turning the switch off re-activates nothing");
  // The guard also pauses anything active while the switch is on.
  await q(`UPDATE ad_campaigns SET last_sync_at=$2 WHERE id=$1`, [id, NOW]);
  await activateCampaign(q, fake, O, id, owner, gctx());
  const g = await runAdsGuard(q, fake, O, gctx({ killSwitch: true }));
  assert.ok(g.paused[0].reasons.includes("KILL_SWITCH"));
});

// ───────────────────────────── fake client failure modes ─────────────────────────────

test("failure modes: rate limit and token expiry apply nothing (safe retry, no duplicate); uncertain activation is paused at once", async () => {
  const { q } = await schema();
  const fake = createFakeMetaAdsClient();
  const a = alerts();
  const id = await approved(q);
  fake.failNext("createAdSet", "RATE_LIMIT");
  let r = await createOnMeta(q, fake, O, id, admin, cctx({ alert: a.fn }), NOW);
  assert.deepEqual([r.status, (r as { code?: string }).code], ["failed", "RATE_LIMIT"]);
  let c = (await getAdCampaign(q, O, id))!;
  assert.equal(c.status, "approved"); assert.equal(c.lastError, "RATE_LIMIT"); assert.ok(c.meta.campaignId, "the campaign id saved before the failure is kept");
  r = await createOnMeta(q, fake, O, id, admin, cctx(), NOW);
  assert.equal(r.status, "created");
  assert.equal(objectsOf(fake, "campaign").length, 1, "the retry continued, it did not create a second campaign");
  // Token expired before anything was created.
  const fake2 = createFakeMetaAdsClient();
  const id2 = await approved(q, proposal({ cid: "ads-test10", landingUrl: `${ORIGIN}/book?cid=ads-test10` }));
  fake2.failNext("findByKey", "TOKEN_EXPIRED");
  r = await createOnMeta(q, fake2, O, id2, admin, cctx({ alert: a.fn }), NOW);
  assert.equal((r as { code?: string }).code, "TOKEN_EXPIRED");
  assert.equal(await status(q, id2), "approved"); assert.equal(fake2.objects.size, 0);
  assert.ok(a.list.some((x) => x.key === "ads:token"));
  // Activation whose final call times out after send: the campaign is paused right away and stays «created».
  fake.failNext("setStatus:ACTIVE", "TIMEOUT_AFTER_SEND", { applied: true, times: 3 });
  await assert.rejects(activateCampaign(q, fake, O, id, owner, gctx({ alert: a.fn })), (e: AdsError) => e.code === "ACTIVATION_UNCERTAIN");
  c = (await getAdCampaign(q, O, id))!;
  assert.equal(c.status, "created"); assert.match(c.lastError, /ACTIVATION_TIMEOUT_AFTER_SEND/);
  assert.equal(objectsOf(fake, "campaign")[0].status, "PAUSED", "fail safe: paused on Meta");
  assert.ok(a.list.some((x) => x.key === `ads:activation:${id}` && x.priority === "critical"));
  // A campaign created in test (fake) mode can never be activated through a real client.
  const sandbox = { ...createFakeMetaAdsClient(), mode: "sandbox" as const };
  await assert.rejects(activateCampaign(q, sandbox, O, id, owner, gctx()), (e: AdsError) => e.problems.includes("MODE_CHANGED"));
});

// ───────────────────────────── insights & reconciliation ─────────────────────────────

test("insights: daily spend stored, Meta total reconciled (difference alerted), overspend alerted; S7 summary with cid bookings", async () => {
  const { q, d } = await schema();
  const fake = createFakeMetaAdsClient();
  const a = alerts();
  const id = await active(q, fake);
  const meta = (await getAdCampaign(q, O, id))!.meta.campaignId!;
  fake.insights.set(meta, [{ day: "2027-06-02", spendCents: 700, impressions: 2000, clicks: 40 }, { day: "2027-06-03", spendCents: 800, impressions: 2500, clicks: 55 }]);
  let s = await syncInsights(q, fake, O, { today: "2027-06-03", now: NOW, alert: a.fn });
  assert.deepEqual(s, [{ id, ok: true, diffCents: 0 }]);
  let c = (await getAdCampaign(q, O, id))!;
  assert.deepEqual([c.spendCents, c.impressions, c.clicks, c.reconcileDiffCents], [1500, 4500, 95, 0]);
  // Meta's lifetime total disagrees with the days by more than the tolerance.
  fake.reportedTotal.set(meta, 2500);
  s = await syncInsights(q, fake, O, { today: "2027-06-03", now: NOW, alert: a.fn });
  assert.equal(s[0].diffCents, 1000);
  c = (await getAdCampaign(q, O, id))!;
  assert.equal(c.reconcileDiffCents, 1000); assert.equal(c.spendCents, 2500, "the higher figure is used for limits (fail closed)");
  assert.ok(a.list.some((x) => x.key === `ads:reconcile:${id}`));
  fake.reportedTotal.set(meta, 6000);
  await syncInsights(q, fake, O, { today: "2027-06-03", now: NOW, alert: a.fn });
  assert.ok(a.list.some((x) => x.key === `ads:overspend:${id}` && x.priority === "critical"));
  // Sync failures are counted and alerted after three.
  fake.failNext("getInsights", "UNAVAILABLE", { times: 3 });
  for (let i = 0; i < 3; i++) await syncInsights(q, fake, O, { today: "2027-06-03", now: NOW, alert: a.fn });
  assert.equal((await getAdCampaign(q, O, id))!.syncFailures, 3);
  assert.ok(a.list.some((x) => x.key === `ads:sync:${id}`));
  // S7 summary: spend per campaign / day + PMS bookings carrying the campaign's cid.
  await d.query(`INSERT INTO bookings(owner_id,reference,guest_name,guest_email,guest_phone,check_in,check_out,channel,status,total_cents,balance_cents,created_at,cid) VALUES($1,'CR-AD1','A','a@example.com','+30 6900000000','2027-07-01','2027-07-04','direct','confirmed',45000,0,$2,'ads-test1')`, [O, Date.parse("2027-06-03T10:00:00Z")]);
  const sum = await adsSpendSummary(q, O, "2027-06-01", "2027-06-30");
  assert.equal(sum.totals.spendCents, 1500); assert.equal(sum.totals.clicks, 95);
  assert.deepEqual([sum.campaigns[0].bookings, sum.campaigns[0].revenueCents], [1, 45000]);
  assert.equal(sum.measurement, "cid_clicks_bookings");
});

// ───────────────────────────── Graph client with a stub fetch (no network) ─────────────────────────────

test("graph client: one shared API version, PAUSED + spend_cap on create, error classification (429, 190, timeout after send, 5xx)", async () => {
  assert.equal(DEFAULT_GRAPH_VERSION, META_GRAPH_VERSION, "one Graph API version constant (R7)");
  const seen: { url: string; method: string; body: URLSearchParams | null }[] = [];
  let reply: () => Promise<Response> = async () => Response.json({ id: "1200000000001" });
  const stub = (async (url: string, init: RequestInit) => { seen.push({ url: String(url), method: String(init.method), body: (init.body as URLSearchParams) ?? null }); return reply(); }) as unknown as typeof fetch;
  const g = graphAdsClient({ accountId: "123456", token: "t", sandbox: true, fetchImpl: stub });
  assert.equal(g.mode, "sandbox");
  const id = await g.createCampaign({ name: "x [k]", objective: "OUTCOME_TRAFFIC", spendCapCents: 5000 });
  assert.equal(id, "1200000000001");
  assert.equal(seen[0].url, `https://graph.facebook.com/${META_GRAPH_VERSION}/act_123456/campaigns`);
  assert.equal(seen[0].body!.get("status"), "PAUSED"); assert.equal(seen[0].body!.get("spend_cap"), "5000"); assert.equal(seen[0].body!.get("special_ad_categories"), "[]");
  await g.createAdSet({ name: "a", campaignId: id, dailyBudgetCents: 500, lifetimeBudgetCents: null, startTime: "s", endTime: "e", targeting: { countries: ["GR"], ageMin: 25, ageMax: 60, locales: [] }, optimizationGoal: "LINK_CLICKS" });
  assert.equal(seen[1].body!.get("status"), "PAUSED"); assert.ok(!seen[1].body!.get("targeting")!.includes("custom_audiences"));
  const code = async (fn: () => Promise<unknown>) => { try { await fn(); return "ok"; } catch (e) { return (e as MetaAdsError).code; } };
  reply = async () => new Response(JSON.stringify({ error: { code: 17, message: "limit" } }), { status: 400 });
  assert.equal(await code(() => g.createCampaign({ name: "x", objective: "OUTCOME_TRAFFIC", spendCapCents: 1 })), "RATE_LIMIT");
  reply = async () => new Response("{}", { status: 429 });
  assert.equal(await code(() => g.getAccount()), "RATE_LIMIT");
  reply = async () => new Response(JSON.stringify({ error: { code: 190, message: "expired" } }), { status: 401 });
  assert.equal(await code(() => g.getAccount()), "TOKEN_EXPIRED");
  reply = async () => { throw new DOMException("timeout", "TimeoutError"); };
  assert.equal(await code(() => g.createAd({ name: "a", adSetId: "1", creativeId: "2" })), "TIMEOUT_AFTER_SEND");
  assert.equal(await code(() => g.getAccount()), "TIMEOUT");
  reply = async () => new Response("bad gateway", { status: 502 });
  assert.equal(await code(() => g.setStatus("campaign", "1", "PAUSED")), "TIMEOUT_AFTER_SEND");
  reply = async () => new Response(JSON.stringify({ error: { code: 100, message: "invalid" } }), { status: 400 });
  assert.equal(await code(() => g.setStatus("campaign", "1", "PAUSED")), "REJECTED");
  reply = async () => Response.json({ data: [{ date_start: "2027-06-02", spend: "7.35", impressions: "100", clicks: "4" }] });
  const ins = await g.getInsights("1", "2027-06-01", "2027-06-02");
  assert.deepEqual(ins.days, [{ day: "2027-06-02", spendCents: 735, impressions: 100, clicks: 4 }]);
  assert.equal(new MetaAdsError("TIMEOUT_AFTER_SEND").uncertain, true); assert.equal(new MetaAdsError("RATE_LIMIT").uncertain, false);
  assert.ok(adHash(proposal()).length === 64);
});

// ───────────────────────────── review fixes (A1–A5, M2) ─────────────────────────────

test("A1 sandbox: on a real account in sandbox mode nothing is ever set ACTIVE; a new ad account / token goes back to sandbox", async () => {
  const { q } = await schema();
  const sb = Object.assign(createFakeMetaAdsClient(), { mode: "sandbox" as const });
  const id = await onMeta(q, sb as FakeMetaAdsClient);
  await assert.rejects(activateCampaign(q, sb, O, id, owner, gctx()), (e: AdsError) => e.code === "ACTIVATION_REFUSED" && e.problems.includes("SANDBOX_NO_ACTIVATION"));
  assert.ok(objectsOf(sb as FakeMetaAdsClient, "campaign").every((o) => o.status === "PAUSED"));
  assert.ok(!sb.calls.some((c) => c.op === "setStatus:ACTIVE"), "no ACTIVE call reached the account");
  // Defence in depth in the Graph client itself: ACTIVE is refused before any request in sandbox mode.
  let calls = 0;
  const stub = (async () => { calls++; return Response.json({ success: true }); }) as unknown as typeof fetch;
  const g = graphAdsClient({ accountId: "123456", token: "t", sandbox: true, fetchImpl: stub });
  await assert.rejects(g.setStatus("campaign", "1", "ACTIVE"), (e: MetaAdsError) => e.code === "REJECTED" && /SANDBOX_NO_ACTIVATION/.test(e.message));
  assert.equal(calls, 0);
  await g.setStatus("campaign", "1", "PAUSED");
  assert.equal(calls, 1, "pausing is always allowed");
  // Settings: live needs the typed words; changing the account or the token resets to sandbox.
  await saveAdsSettings(q, O, owner, { adAccountId: "act_11111", tokenEncrypted: "enc1" }, NOW);
  await assert.rejects(saveAdsSettings(q, O, owner, { sandbox: false }, NOW), (e: AdsError) => e.code === "LIVE_CONFIRMATION_REQUIRED");
  let s = await saveAdsSettings(q, O, owner, { sandbox: false, confirmLive: "ΠΡΑΓΜΑΤΙΚΗ ΔΑΠΑΝΗ" }, NOW);
  assert.equal(s.sandbox, false);
  s = await saveAdsSettings(q, O, owner, { dailyLimitCents: 900 }, NOW);
  assert.equal(s.sandbox, false, "an unrelated change keeps live");
  s = await saveAdsSettings(q, O, owner, { adAccountId: "act_22222" }, NOW);
  assert.equal(s.sandbox, true, "a different ad account starts in sandbox");
  s = await saveAdsSettings(q, O, owner, { sandbox: false, confirmLive: "ΠΡΑΓΜΑΤΙΚΗ ΔΑΠΑΝΗ" }, NOW);
  assert.equal(s.sandbox, false);
  s = await saveAdsSettings(q, O, owner, { adAccountId: "22222" }, NOW);
  assert.equal(s.sandbox, false, "the same account written without act_ is not a change");
  // Second review N1: renewing the token of the SAME account keeps live (a 60-day renewal must not strand live
  // campaigns); only a different account needs the confirmation again — even when sent together with a new token.
  s = await saveAdsSettings(q, O, owner, { tokenEncrypted: "enc2", tokenExpiresAt: null }, NOW);
  assert.equal(s.sandbox, false, "token renewal keeps live");
  s = await saveAdsSettings(q, O, owner, { tokenEncrypted: null }, NOW);
  assert.equal(s.sandbox, false, "removing the token keeps the mode (the fake client is used until a token is back)");
  await assert.rejects(saveAdsSettings(q, O, owner, { adAccountId: "act_33333", tokenEncrypted: "enc3", sandbox: false }, NOW), (e: AdsError) => e.code === "LIVE_CONFIRMATION_REQUIRED", "a new account needs the words again, even with sandbox=false");
  s = await saveAdsSettings(q, O, owner, { adAccountId: "act_33333", tokenEncrypted: "enc3" }, NOW);
  assert.equal(s.sandbox, true, "a new account (with its token) starts in sandbox");
});

test("N1 a mode mismatch never blocks a pause: guard, manual pause and kill switch reach a live campaign through the sandbox client", async () => {
  const { q } = await schema();
  // Created and activated live; then the client runs in sandbox (e.g. settings changed): the campaign must still stop.
  const fake = Object.assign(createFakeMetaAdsClient(), { mode: "live" as "live" | "sandbox" });
  const id = await active(q, fake as unknown as FakeMetaAdsClient);
  const meta = (await getAdCampaign(q, O, id))!.meta.campaignId!;
  fake.mode = "sandbox";
  // Reading through the sandbox client is the same real Graph API: synced, not «unreachable».
  fake.insights.set(meta, [{ day: "2027-06-02", spendCents: 100, impressions: 1, clicks: 0 }]);
  const a = alerts();
  const sync = await syncInsights(q, fake, O, { today: "2027-06-02", now: NOW, alert: a.fn });
  assert.deepEqual(sync.map((x) => [x.id, x.ok]), [[id, true]]);
  assert.ok(!a.list.some((x) => x.key === `ads:unreachable:${id}`));
  const r = await pauseCampaign(q, fake, O, id, owner, "MANUAL", NOW, a.fn);
  assert.equal(r.ok, true, "manual pause works across modes");
  assert.equal((await getAdCampaign(q, O, id))!.status, "paused");
  assert.equal(objectsOf(fake as unknown as FakeMetaAdsClient, "campaign").find((o) => o.id === meta)?.status, "PAUSED", "PAUSED actually sent to Meta");
  // Kill switch and guard on a second live campaign while the client is in sandbox.
  fake.mode = "live";
  const id2 = await active(q, fake as unknown as FakeMetaAdsClient, proposal({ cid: "ads-test2", landingUrl: `${ORIGIN}/book?cid=ads-test2` }));
  fake.mode = "sandbox";
  const k = await pauseForKillSwitch(q, fake, O, "channel", "all", NOW, a.fn);
  assert.deepEqual(k.paused, [{ id: id2, ok: true }]);
  assert.equal((await getAdCampaign(q, O, id2))!.status, "paused");
  // Activation of a campaign created in another mode stays refused, with the Greek «new proposal in live mode» text.
  await assert.rejects(activateCampaign(q, fake, O, id2, owner, gctx()), (e: AdsError) => e.problems.includes("MODE_CHANGED"));
  assert.match(MODE_CHANGED_EL, /νέα πρόταση/);
  assert.match(readFileSync("app/api/pms/marketing/ads/route.ts", "utf8"), /message: MODE_CHANGED_EL/);
});

test("A2 fallback client: a campaign on a real account is never «synced» through the fake client; stale + critical alert + paused", async () => {
  const { q } = await schema();
  const live = Object.assign(createFakeMetaAdsClient(), { mode: "live" as const });
  const id = await active(q, live as FakeMetaAdsClient);
  const meta = (await getAdCampaign(q, O, id))!.meta.campaignId!;
  live.insights.set(meta, [{ day: "2027-06-02", spendCents: 900, impressions: 10, clicks: 1 }]);
  await syncInsights(q, live, O, { today: "2027-06-02", now: NOW });
  const before = (await getAdCampaign(q, O, id))!;
  assert.equal(before.spendCents, 900);
  // The token became undecryptable / was removed: adsClientFor now hands out the fake client.
  const fallback = createFakeMetaAdsClient();
  const a = alerts();
  const s = await syncInsights(q, fallback, O, { today: "2027-06-02", now: NOW + 60_000, alert: a.fn });
  assert.deepEqual(s, [{ id, ok: false, code: "ACCOUNT_NOT_RESPONDING" }]);
  const after = (await getAdCampaign(q, O, id))!;
  assert.equal(after.lastSyncAt, before.lastSyncAt, "last_sync_at untouched");
  assert.equal(after.spendCents, 900, "spend not overwritten with 0");
  assert.ok(after.syncFailures >= 1);
  assert.equal(fallback.calls.filter((c) => c.op === "getInsights").length, 0);
  assert.ok(a.list.some((x) => x.key === `ads:unreachable:${id}` && x.priority === "critical"));
  const g = await runAdsGuard(q, fallback, O, gctx({ now: NOW + 60_000, alert: a.fn }));
  assert.ok(g.paused.some((p) => p.id === id && p.reasons.includes("ACCOUNT_NOT_RESPONDING")));
  // The pause cannot be confirmed through another client: visible as active + pause requested + critical alert.
  const c = (await getAdCampaign(q, O, id))!;
  assert.equal(c.status, "active"); assert.ok(c.pauseRequestedAt);
  assert.ok(a.list.some((x) => x.key === `ads:pause-failed:${id}` && x.priority === "critical"));
});

test("A3 re-approved change of a campaign on Meta: name and start applied; the objective cannot change (new campaign needed)", async () => {
  const { q } = await schema();
  const fake = createFakeMetaAdsClient();
  const id = await onMeta(q, fake);
  await assert.rejects(updateAdDraft(q, O, id, admin, proposal({ objective: "OUTCOME_AWARENESS" }), vctx(), NOW), (e: AdsError) => e.code === "OBJECTIVE_LOCKED_ON_META");
  const changed = await updateAdDraft(q, O, id, admin, proposal({ name: "Ιούλιος — νέο όνομα", runFrom: "2027-06-05" }), vctx(), NOW);
  assert.equal(changed.changed, true);
  await submitAdForApproval(q, O, id, admin, vctx(), NOW);
  assert.equal((await approveInCenter(q, id, owner)).outcome, "approved");
  assert.equal((await createOnMeta(q, fake, O, id, admin, cctx(), NOW)).status, "created");
  const campaign = objectsOf(fake, "campaign")[0], adset = objectsOf(fake, "adset")[0];
  assert.match(campaign.name, /^Ιούλιος — νέο όνομα \[/); assert.equal(campaign.data.name, campaign.name);
  assert.match(adset.name, /^Ιούλιος — νέο όνομα \[.*:adset\]$/);
  assert.equal(adset.data.start_time, "2027-06-05T06:00:00+0000");
  assert.equal(objectsOf(fake, "campaign").length, 1, "updated in place, not created again");
});

test("A4 daily above lifetime: refused with DAILY_ABOVE_LIFETIME before the database (no generic failure)", async () => {
  const { q } = await schema();
  const bad = proposal({ dailyBudgetCents: 6_000, lifetimeBudgetCents: 5_000 });
  await assert.rejects(createAdDraft(q, O, admin, bad, vctx(), NOW), (e: AdsError) => e instanceof AdsError && e.code === "DAILY_ABOVE_LIFETIME");
  assert.equal((await q(`SELECT count(*)::int n FROM ad_campaigns`, [])).rows[0].n, 0);
  const { id } = await createAdDraft(q, O, admin, proposal(), vctx(), NOW);
  await assert.rejects(updateAdDraft(q, O, id, admin, bad, vctx(), NOW), (e: AdsError) => e instanceof AdsError && e.code === "DAILY_ABOVE_LIFETIME");
  const route = readFileSync("app/api/pms/marketing/ads/route.ts", "utf8");
  assert.match(route, /DAILY_ABOVE_LIFETIME[^\n]*status: 400/);
});

test("A5 decision in one transaction: the app wraps decideAdCampaign in withTransaction; a failure rolls both rows back", async () => {
  const src = readFileSync("lib/marketing/ads.ts", "utf8");
  assert.match(src, /withTransaction\(\(c\) => decideAdCampaign\(/);
  const { q, d } = await schema();
  const { id } = await createAdDraft(q, O, admin, proposal(), vctx(), NOW);
  const { requestId } = await submitAdForApproval(q, O, id, admin, vctx(), NOW);
  // The event insert fails after both updates: inside a transaction nothing stays approved.
  await assert.rejects(d.transaction(async (tx) => {
    const tq = async (sql: string, p: unknown[]) => {
      if (/INSERT INTO ad_campaign_events/.test(sql)) throw new Error("BOOM");
      return { rows: (await tx.query(sql, p)).rows as Record<string, unknown>[] };
    };
    await decideAdCampaign(tq, O, requestId, true, "", 1, NOW);
  }), /BOOM/);
  assert.equal(await status(q, id), "pending_approval");
  assert.equal((await q(`SELECT status FROM ad_approval_requests WHERE id=$1`, [requestId])).rows[0].status, "pending");
  await d.transaction(async (tx) => decideAdCampaign(async (sql, p) => ({ rows: (await tx.query(sql, p)).rows as Record<string, unknown>[] }), O, requestId, true, "", 1, NOW));
  assert.equal(await status(q, id), "approved");
});

test("M2 ads summary: bookings counted by hotel day (Europe/Athens), not UTC day", async () => {
  const { q, d } = await schema();
  const fake = createFakeMetaAdsClient();
  const id = await active(q, fake);
  const meta = (await getAdCampaign(q, O, id))!.meta.campaignId!;
  fake.insights.set(meta, [{ day: "2027-06-02", spendCents: 700, impressions: 10, clicks: 1 }]);
  await syncInsights(q, fake, O, { today: "2027-06-02", now: NOW });
  // 2027-06-02 23:30 UTC = 2027-06-03 02:30 in Athens → outside [06-01, 06-02]; 2027-05-31 22:30 UTC = 06-01 01:30 Athens → inside.
  for (const [ref, at] of [["CR-L", "2027-06-02T23:30:00Z"], ["CR-E", "2027-05-31T22:30:00Z"]] as const) {
    await d.query(`INSERT INTO bookings(owner_id,reference,guest_name,guest_email,guest_phone,check_in,check_out,channel,status,total_cents,balance_cents,created_at,cid) VALUES($1,$2,'A','a@example.com','+30 6900000000','2027-07-01','2027-07-04','direct','confirmed',10000,0,$3,'ads-test1')`, [O, ref, Date.parse(at)]);
  }
  const sum = await adsSpendSummary(q, O, "2027-06-01", "2027-06-02");
  assert.deepEqual([sum.campaigns[0].bookings, sum.campaigns[0].revenueCents], [1, 10000]);
});
