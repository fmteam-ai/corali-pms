// Social Manager S7 — Analytics & Continuous Improvement (pure). Definitions in ONE place, used by the dashboard, the
// weekly report and the tests (docs/social-manager/S7-ANALYTICS-EL.md explains them for the owner):
//
//  • Attributed (single campaign per booking, click-through only): a booking belongs to the campaign whose cid its
//    booking-engine session carried, if the visitor's recorded click / landing (landing_at) is before the booking and
//    the booking was made within the attribution window (default 7 days). Without a cid, an inbox link (lead_id L<n>)
//    is attributed to «inbox» under the same rule. Never two campaigns for one booking; view-through is not measured
//    (Meta Pixel / Conversions API stay closed until the legal approval) and is reported as UNKNOWN, never estimated.
//    Cancellations: the booking stays in the count as «cancelled» with no revenue (its status is read at report time,
//    so a later cancellation reconciles every earlier report the next time it is computed).
//  • Revenue = room revenue (D-01 nights, discounts deducted) + extras − refunds, WITHOUT pass-through taxes / fees;
//    «excluding VAT» divides by (1 + VAT %) with the owner's VAT % — unset → every «ex VAT» figure is UNKNOWN.
//  • Net contribution = revenue ex VAT − OTA / channel commission − card fees − variable costs (economics cost versions)
//    − ads spend (all campaigns of the period, also those without bookings) − AI cost of the marketing features.
//    Any unknown input (VAT, € rate of the AI cost) → the net contribution is UNKNOWN with the reasons listed.
//  • CPA = ads spend / confirmed attributed bookings; ROAS = revenue ex VAT / ads spend (gross ROAS shown apart).
//  • OTA commission saved = for each confirmed direct booking, its room revenue × the configured commission % of the
//    reference OTA (economics commission versions; «assumed» when only the published default exists) — an upper
//    bound: it assumes the booking would otherwise have come through that OTA.
//  • Incremental: only against a holdout or a baseline (same period last year = 364 days earlier, same weekdays; or
//    the pace of the equally long period before the campaign), always with a 95 % interval and the sample size; under
//    the minimum sample it is «insufficient sample» and no number is claimed.
//  • A/B tests: KPI, baseline, dates, audience, arms and minimum sample per arm are fixed before the start; no winner
//    before the end date or under the minimum sample; a winner needs p < 0.05 (Bonferroni for more than two arms).
// Alias-free so tests can import it.
import { createHash } from "node:crypto";
import { commissionOn, stayLedger, type LedgerBooking, type Params } from "../economics-ledger-core.ts";
import { addDays, athensToUtc, toAthens, validDate, weekOf } from "./calendar-core.ts";

export const DAY = 86_400_000;
/** Channels the hotel sold itself (no OTA commission). */
export const OWN_CHANNELS = new Set(["direct", "phone", "walk_in", "email", "website", "pms"]);
export const NOT_COUNTED = new Set(["cancelled", "no_show"]);

export const ATTRIBUTION_RULE = Object.freeze({
  model: "single_campaign_click_through_cid",
  clickThroughOnly: true,
  viewThrough: "not_measured_without_pixel",
  precedence: ["cid", "lead_id"] as const,
  defaultWindowDays: 7,
  clockSkewMs: 5 * 60_000,
  cancellations: "status_at_report_time",
});

export const attributionRuleEl = (windowDays: number) =>
  `Κανόνας απόδοσης: κάθε κράτηση αποδίδεται σε ΜΙΑ μόνο καμπάνια — τον κωδικό καμπάνιας (cid) του συνδέσμου από τον οποίο ήρθε ο επισκέπτης, μόνο με καταγεγραμμένο κλικ (click-through) και αν η κράτηση έγινε μέσα σε ${windowDays} ημέρες από το κλικ. Χωρίς cid, ο σύνδεσμος του inbox (lead) αποδίδεται στο «Social inbox». Οι ακυρώσεις αφαιρούνται (reconciliation): η κράτηση μετριέται ως ακυρωμένη, χωρίς έσοδα. Η απόδοση με προβολή χωρίς κλικ (view-through) δεν μετριέται, γιατί το Meta Pixel μένει κλειστό μέχρι τη νομική έγκριση.`;

// ───────────────────────────── dates (Europe/Athens) ─────────────────────────────

/** [from, to] Athens dates → [startMs, endMs) instants. */
export function periodMs(from: string, to: string) {
  if (!validDate(from) || !validDate(to) || to < from) throw new Error("INVALID_PERIOD");
  return { startMs: athensToUtc(from, "00:00"), endMs: athensToUtc(addDays(to, 1), "00:00") };
}
export const daysIn = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY) + 1;
/** The last complete Monday–Sunday week before `today` (the weekly review covers it). */
export function previousWeek(today: string) {
  const start = addDays(weekOf(today).start, -7);
  return { start, end: addDays(start, 6) };
}
export const athensDate = (ms: number) => toAthens(ms).date;

// ───────────────────────────── attribution ─────────────────────────────

export type AttributionInput = { createdAt: number; cid: string | null; leadId: string | null; landingAt: number | null };
export type AttributionReason = "CID_CLICK_IN_WINDOW" | "LEAD_CLICK_IN_WINDOW" | "NO_CAMPAIGN" | "NO_CLICK" | "OUTSIDE_WINDOW";
export type Attribution = { campaign: string | null; via: "cid" | "lead" | null; reason: AttributionReason };

export const INBOX_CAMPAIGN = "inbox";
const LEAD_RE = /^L\d{1,15}$/;

/** The one attribution rule (see the header). Pure; one campaign or none per booking. */
export function attribute(b: AttributionInput, windowDays: number): Attribution {
  const via: "cid" | "lead" | null = b.cid ? "cid" : b.leadId && LEAD_RE.test(b.leadId) ? "lead" : null;
  if (!via) return { campaign: null, via: null, reason: "NO_CAMPAIGN" };
  if (b.landingAt === null || !Number.isFinite(b.landingAt)) return { campaign: null, via, reason: "NO_CLICK" };
  const delta = b.createdAt - b.landingAt;
  if (delta < -ATTRIBUTION_RULE.clockSkewMs || delta > windowDays * DAY) return { campaign: null, via, reason: "OUTSIDE_WINDOW" };
  return via === "cid" ? { campaign: b.cid, via, reason: "CID_CLICK_IN_WINDOW" } : { campaign: INBOX_CAMPAIGN, via, reason: "LEAD_CLICK_IN_WINDOW" };
}

// ───────────────────────────── money per booking ─────────────────────────────

export type BookingMoney = {
  id: number; channel: string; counted: boolean; checkIn: string;
  roomCents: number; revenueCents: number; commissionCents: number; feeCents: number; variableCostCents: number; refundedCents: number; retainedCents: number;
  commissionBasis: string; flags: string[];
};

/** One booking's money with the economics engine's definitions (Directive §3), plus refunds of a counted stay. */
export function bookingMoney(b: LedgerBooking, p: Params): BookingMoney {
  const s = stayLedger(b, p);
  const refunded = b.refunds.reduce((a, x) => a + x.cents, 0);
  const room = s.nights.reduce((a, n) => a + n.roomCents, 0);
  const commission = s.nights.reduce((a, n) => a + n.commissionCents, 0), fee = s.nights.reduce((a, n) => a + n.feeCents, 0);
  return {
    id: b.id, channel: s.channel, counted: s.counted, checkIn: b.checkIn,
    roomCents: s.counted ? room : 0,
    revenueCents: s.counted ? room + s.extrasCents - refunded : 0,
    commissionCents: s.counted ? commission : 0, feeCents: fee, variableCostCents: s.variableCostCents,
    refundedCents: refunded, retainedCents: s.counted ? 0 : room,
    commissionBasis: s.commissionBasis, flags: s.flags,
  };
}

export const exVat = (cents: number, vatPercent: number | null) => (vatPercent === null ? null : Math.round((cents * 100) / (100 + vatPercent)));

// ───────────────────────────── per campaign ─────────────────────────────

export type SpendRow = { cid: string; name: string; spendCents: number; clicks: number; impressions: number };
export type CampaignRow = {
  campaign: string; name: string; kind: "ads" | "link" | "inbox";
  attributed: number; confirmed: number; cancelled: number;
  revenueCents: number; revenueExVatCents: number | null; commissionCents: number; feeCents: number; variableCostCents: number; retainedFromCancellationsCents: number;
  spendCents: number; clicks: number; impressions: number;
  cpaCents: number | null; roas: number | null; roasGrossOfVat: number | null; contributionBeforeAiCents: number | null; flags: string[];
};

const round2 = (x: number) => Math.round(x * 100) / 100;

export function campaignRows(attributed: { campaign: string; money: BookingMoney }[], spend: SpendRow[], vatPercent: number | null): CampaignRow[] {
  const rows = new Map<string, CampaignRow>();
  const row = (campaign: string): CampaignRow => {
    let r = rows.get(campaign);
    if (!r) {
      r = { campaign, name: campaign === INBOX_CAMPAIGN ? "Social inbox" : campaign, kind: campaign === INBOX_CAMPAIGN ? "inbox" : "link", attributed: 0, confirmed: 0, cancelled: 0, revenueCents: 0, revenueExVatCents: null, commissionCents: 0, feeCents: 0, variableCostCents: 0, retainedFromCancellationsCents: 0, spendCents: 0, clicks: 0, impressions: 0, cpaCents: null, roas: null, roasGrossOfVat: null, contributionBeforeAiCents: null, flags: [] };
      rows.set(campaign, r);
    }
    return r;
  };
  for (const s of spend) { const r = row(s.cid); r.kind = "ads"; r.name = s.name || s.cid; r.spendCents += s.spendCents; r.clicks += s.clicks; r.impressions += s.impressions; }
  for (const { campaign, money: m } of attributed) {
    const r = row(campaign);
    r.attributed++;
    if (m.counted) { r.confirmed++; r.revenueCents += m.revenueCents; r.commissionCents += m.commissionCents; r.variableCostCents += m.variableCostCents; }
    else { r.cancelled++; r.retainedFromCancellationsCents += m.retainedCents; }
    r.feeCents += m.feeCents;
    for (const f of m.flags) if (/^(COMMISSION_UNKNOWN|COMMISSION_ASSUMED|COSTS_NOT_SET)$/.test(f) && !r.flags.includes(f)) r.flags.push(f);
  }
  for (const r of rows.values()) {
    r.revenueExVatCents = exVat(r.revenueCents, vatPercent);
    if (vatPercent === null) r.flags.push("VAT_NOT_SET");
    r.cpaCents = r.spendCents > 0 && r.confirmed > 0 ? Math.round(r.spendCents / r.confirmed) : null;
    r.roas = r.spendCents > 0 && r.revenueExVatCents !== null ? round2(r.revenueExVatCents / r.spendCents) : null;
    r.roasGrossOfVat = r.spendCents > 0 ? round2(r.revenueCents / r.spendCents) : null;
    r.contributionBeforeAiCents = r.revenueExVatCents === null ? null : r.revenueExVatCents - r.commissionCents - r.feeCents - r.variableCostCents - r.spendCents;
    if (r.spendCents > 0 && r.confirmed === 0) r.flags.push("NO_CONFIRMED_BOOKINGS");
  }
  return [...rows.values()].sort((a, b) => b.revenueCents - a.revenueCents || b.spendCents - a.spendCents || a.campaign.localeCompare(b.campaign));
}

export type NetContribution = { cents: number | null; known: boolean; reasons: string[]; warnings: string[]; parts: { revenueExVatCents: number | null; commissionCents: number; feeCents: number; variableCostCents: number; adsSpendCents: number; aiCostCents: number | null } };

/** The program's net contribution (definition in the header). Unknown inputs → cents null with the reasons. */
export function netContribution(rows: CampaignRow[], x: { vatPercent: number | null; aiCostCents: number | null }): NetContribution {
  const sum = (f: (r: CampaignRow) => number) => rows.reduce((a, r) => a + f(r), 0);
  const revenue = sum((r) => r.revenueCents), commission = sum((r) => r.commissionCents), fee = sum((r) => r.feeCents), variable = sum((r) => r.variableCostCents), ads = sum((r) => r.spendCents);
  const revenueExVat = exVat(revenue, x.vatPercent);
  const reasons: string[] = [];
  if (x.vatPercent === null) reasons.push("VAT_NOT_SET");
  if (x.aiCostCents === null) reasons.push("AI_EUR_RATE_NOT_SET");
  const warnings = [...new Set(rows.flatMap((r) => r.flags.filter((f) => f === "COMMISSION_UNKNOWN" || f === "COMMISSION_ASSUMED" || f === "COSTS_NOT_SET")))];
  const known = reasons.length === 0;
  return {
    cents: known ? (revenueExVat as number) - commission - fee - variable - ads - (x.aiCostCents as number) : null, known, reasons, warnings,
    parts: { revenueExVatCents: revenueExVat, commissionCents: commission, feeCents: fee, variableCostCents: variable, adsSpendCents: ads, aiCostCents: x.aiCostCents },
  };
}

/** AI cost in € cents from micro-USD with the owner's own rate; null when there is a cost but no rate (never guessed). */
export function aiCostCents(micros: number, eurPerUsd: number | null): number | null {
  if (!(micros > 0)) return 0;
  if (eurPerUsd === null || !(eurPerUsd > 0)) return null;
  return Math.round((micros / 10_000) * eurPerUsd);
}

// ───────────────────────────── OTA commission saved ─────────────────────────────

export type CommissionSaved = { cents: number; bookings: number; referenceOta: string; basis: "configured" | "assumed" | "unknown"; percent: number | null };

const BASIS_RANK: Record<string, number> = { configured: 0, none: 0, assumed: 1, unknown: 2 };
/** Confirmed direct bookings × the reference OTA's commission % valid on each check-in (an upper bound; see header). */
export function commissionSaved(moneys: BookingMoney[], referenceOta: string, p: Params): CommissionSaved {
  let cents = 0, bookings = 0, worst = "configured", percent: number | null = null;
  for (const m of moneys) {
    if (!m.counted || !OWN_CHANNELS.has(m.channel)) continue;
    const c = commissionOn(referenceOta, m.checkIn, p);
    if (BASIS_RANK[c.basis] > BASIS_RANK[worst]) worst = c.basis;
    if (c.basis === "unknown") continue;
    percent = c.rate.commissionPercent;
    cents += Math.round((Math.max(0, m.roomCents) * c.rate.commissionPercent) / 100);
    bookings++;
  }
  return { cents, bookings, referenceOta, basis: (worst === "none" ? "configured" : worst) as CommissionSaved["basis"], percent };
}

// ───────────────────────────── incremental (holdout / baseline) ─────────────────────────────

export type CountWindow = { count: number; days: number };
export type IncrementalMethod = "holdout" | "stly" | "pre_campaign_pace";
export type Incremental = {
  method: IncrementalMethod; status: "not_measurable" | "insufficient_sample" | "inconclusive" | "positive" | "negative";
  treated: CountWindow; baseline: CountWindow; expected: number | null; lift: number | null; liftPercent: number | null; ci95: [number, number] | null; sample: number; minSample: number;
};

/**
 * Bookings in the treated window vs the baseline (or holdout) window scaled to the same length; the difference with a
 * 95 % interval (Poisson counts: var = treated + baseline·r²). Under the minimum sample nothing is claimed.
 */
export function incrementalEstimate(method: IncrementalMethod, treated: CountWindow, baseline: CountWindow, minSample: number): Incremental {
  const base = { method, treated, baseline, expected: null, lift: null, liftPercent: null, ci95: null, sample: treated.count + baseline.count, minSample } as Incremental;
  if (!(treated.days > 0) || !(baseline.days > 0)) return { ...base, status: "not_measurable" };
  if (base.sample < minSample || baseline.count === 0) return { ...base, status: "insufficient_sample" };
  const r = treated.days / baseline.days;
  const expected = baseline.count * r, lift = treated.count - expected, se = Math.sqrt(treated.count + baseline.count * r * r);
  const ci95: [number, number] = [round2(lift - 1.96 * se), round2(lift + 1.96 * se)];
  const status = ci95[0] > 0 ? "positive" : ci95[1] < 0 ? "negative" : "inconclusive";
  return { ...base, status, expected: round2(expected), lift: round2(lift), liftPercent: expected > 0 ? Math.round((lift / expected) * 1000) / 10 : null, ci95 };
}

/** The windows of a campaign's baselines: same period last year (364 days = same weekdays) and the period before. */
export function baselineWindows(runFrom: string, runUntil: string) {
  const len = daysIn(runFrom, runUntil);
  return { stly: { from: addDays(runFrom, -364), to: addDays(runUntil, -364) }, pre: { from: addDays(runFrom, -len), to: addDays(runFrom, -1) }, days: len };
}

// ───────────────────────────── A/B tests ─────────────────────────────

export const AB_KPIS = ["bookings", "revenue", "booking_rate_per_click", "ctr", "cpa"] as const;
export type AbKpi = (typeof AB_KPIS)[number];
/** The unit the minimum sample counts, and its floor (a test with fewer can never decide). */
export const AB_SAMPLE: Record<AbKpi, { unit: "bookings" | "clicks" | "impressions"; floor: number }> = {
  bookings: { unit: "bookings", floor: 10 }, revenue: { unit: "bookings", floor: 10 }, cpa: { unit: "bookings", floor: 10 },
  booking_rate_per_click: { unit: "clicks", floor: 100 }, ctr: { unit: "impressions", floor: 1000 },
};
export const AB_MIN_DAYS = 7, AB_MAX_DAYS = 90, AB_ALPHA = 0.05;

export type AbArm = { key: string; cid: string; label: string };
export type AbDefinition = { name: string; hypothesis: string; kpi: AbKpi; baselineValue: number; minSamplePerArm: number; startDate: string; endDate: string; audience: string; arms: AbArm[] };

export function normalizeAbDefinition(raw: Record<string, unknown>): AbDefinition {
  const arms = Array.isArray(raw.arms) ? (raw.arms as Record<string, unknown>[]).map((a) => ({ key: String(a?.key ?? "").trim().slice(0, 20), cid: String(a?.cid ?? "").trim().slice(0, 64), label: String(a?.label ?? "").trim().slice(0, 80) })) : [];
  return {
    name: String(raw.name ?? "").trim().slice(0, 120), hypothesis: String(raw.hypothesis ?? "").trim().slice(0, 500), kpi: String(raw.kpi ?? "") as AbKpi,
    baselineValue: Number(raw.baselineValue), minSamplePerArm: Math.trunc(Number(raw.minSamplePerArm)), startDate: String(raw.startDate ?? ""), endDate: String(raw.endDate ?? ""),
    audience: String(raw.audience ?? "").trim().slice(0, 300), arms,
  };
}

export function validateAbDefinition(d: AbDefinition, today: string): string[] {
  const e: string[] = [];
  if (d.name.length < 3) e.push("NAME_REQUIRED");
  if (!(AB_KPIS as readonly string[]).includes(d.kpi)) e.push("KPI_REQUIRED");
  if (!(Number.isFinite(d.baselineValue) && d.baselineValue >= 0)) e.push("BASELINE_REQUIRED");
  if (!d.audience) e.push("AUDIENCE_REQUIRED");
  if (!validDate(d.startDate) || !validDate(d.endDate) || d.endDate <= d.startDate) e.push("DATES_INVALID");
  else {
    if (d.startDate < today) e.push("START_IN_PAST");
    const n = daysIn(d.startDate, d.endDate);
    if (n < AB_MIN_DAYS) e.push("DURATION_TOO_SHORT");
    if (n > AB_MAX_DAYS) e.push("DURATION_TOO_LONG");
  }
  if ((AB_KPIS as readonly string[]).includes(d.kpi) && !(Number.isSafeInteger(d.minSamplePerArm) && d.minSamplePerArm >= AB_SAMPLE[d.kpi].floor)) e.push("MIN_SAMPLE_TOO_LOW");
  if (d.arms.length < 2 || d.arms.length > 4) e.push("ARMS_2_TO_4");
  const ids = /^[A-Za-z0-9_-]{1,64}$/;
  if (d.arms.some((a) => !a.key || !ids.test(a.cid))) e.push("ARM_INVALID");
  if (new Set(d.arms.map((a) => a.key)).size !== d.arms.length || new Set(d.arms.map((a) => a.cid)).size !== d.arms.length) e.push("ARMS_NOT_UNIQUE");
  return e;
}

export const abDefinitionHash = (d: AbDefinition) => createHash("sha256").update(JSON.stringify([d.name, d.hypothesis, d.kpi, d.baselineValue, d.minSamplePerArm, d.startDate, d.endDate, d.audience, d.arms.map((a) => [a.key, a.cid, a.label])]), "utf8").digest("hex");

export type AbArmResult = { key: string; bookings: number; revenueCents: number; clicks: number; impressions: number; spendCents: number };
export const abSample = (kpi: AbKpi, a: AbArmResult) => (AB_SAMPLE[kpi].unit === "bookings" ? a.bookings : AB_SAMPLE[kpi].unit === "clicks" ? a.clicks : a.impressions);
export function abKpiValue(kpi: AbKpi, a: AbArmResult): number | null {
  if (kpi === "bookings") return a.bookings;
  if (kpi === "revenue") return a.revenueCents;
  if (kpi === "booking_rate_per_click") return a.clicks > 0 ? a.bookings / a.clicks : null;
  if (kpi === "ctr") return a.impressions > 0 ? a.clicks / a.impressions : null;
  return a.bookings > 0 ? a.spendCents / a.bookings : null; // cpa (lower is better)
}

/** Standard normal CDF (Abramowitz–Stegun 7.1.26, |error| < 1.5e-7). */
export function normCdf(z: number): number {
  const t = 1 / (1 + 0.3275911 * (Math.abs(z) / Math.SQRT2));
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-(z * z) / 2);
  return z >= 0 ? (1 + y) / 2 : (1 - y) / 2;
}
const twoSidedP = (z: number) => 2 * (1 - normCdf(Math.abs(z)));

/** p-value of «arm a differs from arm b» for the KPI (two-proportion z for rates; Poisson counts otherwise). */
export function abPValue(kpi: AbKpi, a: AbArmResult, b: AbArmResult): number | null {
  if (kpi === "ctr" || kpi === "booking_rate_per_click") {
    const [na, nb, xa, xb] = kpi === "ctr" ? [a.impressions, b.impressions, a.clicks, b.clicks] : [a.clicks, b.clicks, a.bookings, b.bookings];
    if (!(na > 0 && nb > 0)) return null;
    const pool = (xa + xb) / (na + nb), se = Math.sqrt(pool * (1 - pool) * (1 / na + 1 / nb));
    return se > 0 ? twoSidedP((xa / na - xb / nb) / se) : null;
  }
  // bookings, revenue, cpa: the booking counts of equally long arms (revenue / CPA decide only when the counts do).
  const n = a.bookings + b.bookings;
  return n > 0 ? twoSidedP((a.bookings - b.bookings) / Math.sqrt(n)) : null;
}

export type AbEvaluation = { state: "not_started" | "too_early" | "insufficient_sample" | "no_clear_winner" | "winner"; winner: string | null; pValue: number | null; alpha: number; perArm: { key: string; sample: number; value: number | null }[]; reasons: string[] };

/** The decision rule: nothing before the end date or under the minimum sample; a winner only at p < alpha (Bonferroni). */
export function evaluateAbTest(d: Pick<AbDefinition, "kpi" | "minSamplePerArm" | "startDate" | "endDate">, arms: AbArmResult[], today: string): AbEvaluation {
  const perArm = arms.map((a) => ({ key: a.key, sample: abSample(d.kpi, a), value: abKpiValue(d.kpi, a) }));
  const alpha = arms.length > 2 ? AB_ALPHA / (arms.length - 1) : AB_ALPHA;
  const out = (state: AbEvaluation["state"], reasons: string[], winner: string | null = null, pValue: number | null = null): AbEvaluation => ({ state, winner, pValue, alpha, perArm, reasons });
  if (today < d.startDate) return out("not_started", ["BEFORE_START"]);
  if (today <= d.endDate) return out("too_early", ["NO_EARLY_WINNER"]);
  const short = perArm.filter((a) => a.sample < d.minSamplePerArm);
  if (short.length) return out("insufficient_sample", short.map((a) => `ARM_${a.key}_SAMPLE_${a.sample}_LT_${d.minSamplePerArm}`));
  const lowerBetter = d.kpi === "cpa";
  const ranked = arms.map((a, i) => ({ a, v: perArm[i].value })).filter((x) => x.v !== null).sort((x, y) => (lowerBetter ? (x.v as number) - (y.v as number) : (y.v as number) - (x.v as number)));
  if (ranked.length < 2) return out("no_clear_winner", ["KPI_NOT_COMPUTABLE"]);
  const p = abPValue(d.kpi, ranked[0].a, ranked[1].a);
  if (p === null) return out("no_clear_winner", ["TEST_NOT_COMPUTABLE"]);
  const pr = Math.round(p * 10_000) / 10_000;
  // For revenue / CPA the count test must agree with the KPI's direction (more bookings for the better arm).
  if ((d.kpi === "revenue" || d.kpi === "cpa") && ranked[0].a.bookings < ranked[1].a.bookings) return out("no_clear_winner", ["DIRECTION_DISAGREES"], null, pr);
  return p < alpha ? out("winner", [], ranked[0].a.key, pr) : out("no_clear_winner", ["NOT_SIGNIFICANT"], null, pr);
}

// ───────────────────────────── weekly review → proposals ─────────────────────────────

export const PROPOSAL_KINDS = ["strategy", "content", "audience", "budget", "pause", "test"] as const;
export type ProposalKind = (typeof PROPOSAL_KINDS)[number];
export type Proposal = { kind: ProposalKind; dedupeKey: string; titleEl: string; titleEn: string; reasoningEl: string; uncertaintyEl: string; evidence: Record<string, unknown> };

export const PROPOSAL_RULES = Object.freeze({ pauseMinSpendCents: 3_000, pauseMinClicks: 50, budgetMinConfirmed: 3, budgetMinRoas: 3, inboxMinSample: 30, inboxUnchangedPercent: 90 });
export const NEVER_AUTOMATIC_EL = "Η εφαρμογή δεν εκτελεί τίποτα αυτόματα: η έγκριση καταγράφει μόνο την απόφασή σας. Οποιαδήποτε αλλαγή (π.χ. budget) γίνεται από εσάς στη σχετική σελίδα, με τη δική της έγκριση.";

export type ReviewFacts = {
  weekStart: string; weekEnd: string;
  campaigns: CampaignRow[]; net: NetContribution;
  opportunities: { id: string; title: string }[]; scheduledNext14: number;
  inbox: { unchangedPercent: number | null; sample: number; activationStep: number };
  abTests: { id: number; name: string; status: string; evaluation: AbEvaluation }[];
};

const eurEl = new Intl.NumberFormat("el-GR", { style: "currency", currency: "EUR" });
export const eur = (cents: number | null) => (cents === null ? "ΑΓΝΩΣΤΟ" : eurEl.format(cents / 100));

/** Deterministic, conservative rules → proposals for the Approval Center. Never a budget change, never an action. */
export function weeklyProposals(f: ReviewFacts): Proposal[] {
  const out: Proposal[] = [];
  for (const c of f.campaigns) {
    if (c.kind === "ads" && c.spendCents >= PROPOSAL_RULES.pauseMinSpendCents && c.clicks >= PROPOSAL_RULES.pauseMinClicks && c.confirmed === 0) out.push({
      kind: "pause", dedupeKey: `pause:${c.campaign}`,
      titleEl: `Εξετάστε παύση ή νέο δημιουργικό για «${c.name}»`, titleEn: `Consider pausing or a new creative for «${c.name}»`,
      reasoningEl: `Την εβδομάδα ${f.weekStart} – ${f.weekEnd} η καμπάνια ξόδεψε ${eur(c.spendCents)} με ${c.clicks} κλικ και καμία επιβεβαιωμένη κράτηση που αποδίδεται σε αυτήν. ${NEVER_AUTOMATIC_EL}`,
      uncertaintyEl: `Δείγμα: ${c.clicks} κλικ, 0 κρατήσεις. Οι κρατήσεις έρχονται συχνά μέρες μετά το κλικ (παράθυρο απόδοσης) και η απόδοση μετρά μόνο κλικ, όχι προβολές· μπορεί να υπάρχει επίδραση που δεν φαίνεται.`,
      evidence: { campaign: c.campaign, spendCents: c.spendCents, clicks: c.clicks, confirmed: 0 },
    });
    if (c.kind === "ads" && c.confirmed >= PROPOSAL_RULES.budgetMinConfirmed && c.roas !== null && c.roas >= PROPOSAL_RULES.budgetMinRoas && (c.contributionBeforeAiCents ?? 0) > 0) out.push({
      kind: "budget", dedupeKey: `budget:${c.campaign}`,
      titleEl: `Πιθανή ανακατανομή budget προς «${c.name}» (απόφαση δική σας)`, titleEn: `Possible budget reallocation towards «${c.name}» (your decision)`,
      reasoningEl: `${c.confirmed} επιβεβαιωμένες κρατήσεις, ROAS ${c.roas} (έσοδα χωρίς ΦΠΑ / δαπάνη), συνεισφορά πριν το κόστος AI ${eur(c.contributionBeforeAiCents)}. Η εφαρμογή ΔΕΝ αυξάνει ποτέ μόνη της τον προϋπολογισμό· αν συμφωνείτε, αλλάξτε τον εσείς στη σελίδα Διαφημίσεις (χρειάζεται νέα έγκριση και ισχύουν τα όρια δαπάνης). ${NEVER_AUTOMATIC_EL}`,
      uncertaintyEl: `Αποδιδόμενα, όχι πρόσθετα (incremental): μερικές από αυτές τις κρατήσεις μπορεί να γίνονταν ούτως ή άλλως. Δείγμα ${c.confirmed} κρατήσεων — μικρό· η επόμενη εβδομάδα μπορεί να διαφέρει.`,
      evidence: { campaign: c.campaign, confirmed: c.confirmed, roas: c.roas, spendCents: c.spendCents, contributionBeforeAiCents: c.contributionBeforeAiCents },
    });
  }
  if (f.opportunities.length && f.scheduledNext14 === 0) out.push({
    kind: "content", dedupeKey: `content:${f.opportunities.map((o) => o.id).sort().join(",").slice(0, 120)}`,
    titleEl: "Προγραμματίστε περιεχόμενο για τα κενά πληρότητας", titleEn: "Schedule content for the occupancy gaps",
    reasoningEl: `Υπάρχουν ${f.opportunities.length} ευκαιρίες εσόδων (π.χ. ${f.opportunities[0].title}) και καμία προγραμματισμένη ανάρτηση τις επόμενες 14 ημέρες. Προτείνεται να δημιουργηθούν πρόχειρα στο Ημερολόγιο περιεχομένου (περνούν από έγκριση). ${NEVER_AUTOMATIC_EL}`,
    uncertaintyEl: "Οι ευκαιρίες βασίζονται στη σημερινή πληρότητα και στον στόχο σας· οι κρατήσεις των επόμενων ημερών μπορεί να τις καλύψουν.",
    evidence: { opportunities: f.opportunities.map((o) => o.id), scheduledNext14: f.scheduledNext14 },
  });
  if (f.inbox.activationStep === 1 && f.inbox.sample >= PROPOSAL_RULES.inboxMinSample && (f.inbox.unchangedPercent ?? 0) >= PROPOSAL_RULES.inboxUnchangedPercent) out.push({
    kind: "strategy", dedupeKey: "inbox:step2-test",
    titleEl: "Εξετάστε το βήμα 2 των αυτόματων απαντήσεων (μόνο στο pms-test)", titleEn: "Consider inbox step 2 (pms-test only)",
    reasoningEl: `Το ${f.inbox.unchangedPercent}% των προτεινόμενων απαντήσεων στάλθηκε χωρίς αλλαγή (δείγμα ${f.inbox.sample}). Η ενεργοποίηση γίνεται μόνο από τον ιδιοκτήτη στη σελίδα Εισερχόμενα. ${NEVER_AUTOMATIC_EL}`,
    uncertaintyEl: `Δείγμα ${f.inbox.sample} απαντήσεων· τα θέματα των επόμενων μηνυμάτων μπορεί να διαφέρουν.`,
    evidence: { unchangedPercent: f.inbox.unchangedPercent, sample: f.inbox.sample },
  });
  for (const t of f.abTests) {
    if (t.status !== "running" || (t.evaluation.state !== "winner" && t.evaluation.state !== "no_clear_winner")) continue;
    out.push({
      kind: "test", dedupeKey: `ab:${t.id}`,
      titleEl: `Κλείστε το A/B test «${t.name}»`, titleEn: `Close the A/B test «${t.name}»`,
      reasoningEl: t.evaluation.state === "winner" ? `Η περίοδος τελείωσε, το ελάχιστο δείγμα συμπληρώθηκε και η παραλλαγή ${t.evaluation.winner} υπερέχει (p = ${t.evaluation.pValue}). ${NEVER_AUTOMATIC_EL}` : `Η περίοδος τελείωσε με επαρκές δείγμα, χωρίς στατιστικά σημαντική διαφορά (p = ${t.evaluation.pValue ?? "—"}). ${NEVER_AUTOMATIC_EL}`,
      uncertaintyEl: `Όριο σημαντικότητας ${t.evaluation.alpha}. Δείγμα ανά παραλλαγή: ${t.evaluation.perArm.map((a) => `${a.key}=${a.sample}`).join(", ")}.`,
      evidence: { test: t.id, evaluation: t.evaluation },
    });
  }
  if (!f.net.known) out.push({
    kind: "strategy", dedupeKey: `measurement:${f.net.reasons.join(",")}`,
    titleEl: "Συμπληρώστε τα στοιχεία για να μετρηθεί η καθαρή συνεισφορά", titleEn: "Complete the settings so the net contribution can be measured",
    reasoningEl: `Η καθαρή συνεισφορά δεν μπορεί να υπολογιστεί: ${f.net.reasons.map((r) => (r === "VAT_NOT_SET" ? "δεν έχει οριστεί ΦΠΑ % (marketing → ρυθμίσεις μέτρησης)" : r === "AI_EUR_RATE_NOT_SET" ? "δεν έχει οριστεί ισοτιμία €/$ για το κόστος AI (Χρήση AI)" : r)).join("· ")}.`,
    uncertaintyEl: "Μέχρι τότε η αναφορά δείχνει τη συνεισφορά ως ΑΓΝΩΣΤΗ — δεν γίνεται εκτίμηση.",
    evidence: { reasons: f.net.reasons },
  });
  return out;
}

/** Exactly what the owner approves (hashed by the Approval Center). */
export const proposalContent = (weekStart: string, p: Proposal) => JSON.stringify({ week: weekStart, kind: p.kind, key: p.dedupeKey, title: p.titleEl, reasoning: p.reasoningEl, uncertainty: p.uncertaintyEl, evidence: p.evidence, automatic: false });

// ───────────────────────────── weekly report (Greek) ─────────────────────────────

export type IncrementalRow = { campaign: string; name: string; stly: Incremental; pre: Incremental };
export type ReportData = {
  weekStart: string; weekEnd: string; windowDays: number; vatPercent: number | null;
  funnel: { leads: number; leadsBooked: number; checkoutSessions: number; checkoutSessionsAttributed: number; visits: null; clicks: number };
  totals: { attributed: number; confirmed: number; cancelled: number; reconciledCancellations: number; revenueCents: number; revenueExVatCents: number | null; spendCents: number; cpaCents: number | null; roas: number | null };
  campaigns: CampaignRow[]; net: NetContribution; saved: CommissionSaved; incremental: IncrementalRow[];
  abTests: { name: string; evaluation: AbEvaluation }[]; proposals: { kind: string; titleEl: string }[];
};

const INC_EL: Record<Incremental["status"], string> = {
  not_measurable: "δεν μετριέται", insufficient_sample: "ανεπαρκές δείγμα — δεν δίνεται αριθμός", inconclusive: "χωρίς σαφές αποτέλεσμα (το διάστημα περιέχει το 0)",
  positive: "θετική πρόσθετη ζήτηση", negative: "αρνητική διαφορά",
};
const incLine = (label: string, i: Incremental) =>
  `${label}: ${INC_EL[i.status]}${i.lift !== null && i.ci95 ? ` — διαφορά ${i.lift} κρατήσεις (95%: ${i.ci95[0]} έως ${i.ci95[1]})` : ""}· δείγμα ${i.sample} (ελάχιστο ${i.minSample}), ${i.treated.count} έναντι ${i.baseline.count} κρατήσεων σε ${i.treated.days}/${i.baseline.days} ημέρες.`;

export function weeklyReportText(r: ReportData): string {
  const L: string[] = [];
  const pct = (x: number | null) => (x === null ? "ΑΓΝΩΣΤΟ" : `${Math.round(x * 1000) / 10}%`);
  L.push(`# Εβδομαδιαία αναφορά marketing · ${r.weekStart} – ${r.weekEnd}`, "");
  L.push("## Αποτελέσματα πωλήσεων (αποδιδόμενα)");
  L.push(`- Ερωτήματα (leads) από social: ${r.funnel.leads} (με κράτηση: ${r.funnel.leadsBooked})`);
  L.push(`- Επισκέψεις στη μηχανή κρατήσεων: ΑΓΝΩΣΤΟ (δεν καταγράφονται επισκέψεις — το tracking μένει κλειστό μέχρι τη νομική έγκριση)`);
  L.push(`- Κλικ διαφημίσεων (Meta): ${r.funnel.clicks} · ξεκινημένα checkout: ${r.funnel.checkoutSessions} (με καμπάνια: ${r.funnel.checkoutSessionsAttributed})`);
  L.push(`- Ποσοστό μετατροπής επισκέψεων: ΑΓΝΩΣΤΟ · checkout με καμπάνια → κράτηση: ${r.funnel.checkoutSessionsAttributed ? pct(r.totals.confirmed / r.funnel.checkoutSessionsAttributed) : "—"} · κλικ → κράτηση: ${r.funnel.clicks ? pct(r.totals.confirmed / r.funnel.clicks) : "—"}`);
  L.push(`- Κρατήσεις που αποδίδονται σε καμπάνια: ${r.totals.attributed} (επιβεβαιωμένες ${r.totals.confirmed}, ακυρωμένες ${r.totals.cancelled}); ακυρώσεις αυτή την εβδομάδα παλαιότερων κρατήσεων καμπάνιας: ${r.totals.reconciledCancellations}`);
  L.push(`- Έσοδα (χωρίς φόρους/τέλη, μείον επιστροφές): ${eur(r.totals.revenueCents)} · χωρίς ΦΠΑ: ${r.vatPercent === null ? "ΑΓΝΩΣΤΟ (δεν έχει οριστεί ΦΠΑ %)" : eur(r.totals.revenueExVatCents)}`);
  L.push(`- Δαπάνη διαφήμισης: ${eur(r.totals.spendCents)} · CPA: ${r.totals.cpaCents === null ? "—" : eur(r.totals.cpaCents)} · ROAS: ${r.totals.roas === null ? "—" : r.totals.roas}`);
  L.push(`- Καθαρή συνεισφορά: ${r.net.known ? eur(r.net.cents) : `ΑΓΝΩΣΤΗ (${r.net.reasons.join(", ")})`}${r.net.warnings.length ? ` · προειδοποιήσεις: ${r.net.warnings.join(", ")}` : ""}`);
  L.push(`- Εξοικονόμηση προμήθειας OTA (απευθείας κρατήσεις, έναντι ${r.saved.referenceOta}${r.saved.percent !== null ? ` ${r.saved.percent}%` : ""}, βάση: ${r.saved.basis}): ${eur(r.saved.cents)} σε ${r.saved.bookings} κρατήσεις — ανώτατο όριο, αν οι κρατήσεις θα έρχονταν από την OTA`, "");
  L.push("## Ανά καμπάνια");
  if (!r.campaigns.length) L.push("- Καμία κράτηση ή δαπάνη καμπάνιας αυτή την εβδομάδα.");
  for (const c of r.campaigns) L.push(`- ${c.name}: ${c.confirmed} επιβ. / ${c.cancelled} ακυρ., έσοδα ${eur(c.revenueCents)}, δαπάνη ${eur(c.spendCents)}, CPA ${c.cpaCents === null ? "—" : eur(c.cpaCents)}, ROAS ${c.roas ?? "—"}${c.flags.length ? ` [${c.flags.join(", ")}]` : ""}`);
  L.push("", "## Αποδιδόμενη έναντι πρόσθετης (incremental) ζήτησης");
  L.push("Τα παραπάνω είναι ΑΠΟΔΙΔΟΜΕΝΑ (κλικ + cid). Η πρόσθετη ζήτηση μετριέται χωριστά, μόνο έναντι baseline ή ομάδας ελέγχου, πάντα με αβεβαιότητα:");
  if (!r.incremental.length) L.push("- Καμία καμπάνια διαφήμισης στην περίοδο — δεν μετριέται.");
  for (const i of r.incremental) { L.push(`- ${i.name}`); L.push(`  - ${incLine("Ίδια περίοδος πέρσι", i.stly)}`); L.push(`  - ${incLine("Ρυθμός πριν την καμπάνια", i.pre)}`); }
  L.push("", "## A/B tests");
  if (!r.abTests.length) L.push("- Κανένα ενεργό test.");
  for (const t of r.abTests) L.push(`- ${t.name}: ${t.evaluation.state}${t.evaluation.winner ? ` (νικήτρια παραλλαγή ${t.evaluation.winner}, p = ${t.evaluation.pValue})` : ""} · δείγμα ${t.evaluation.perArm.map((a) => `${a.key}=${a.sample}`).join(", ")}`);
  L.push("", "## Προτάσεις (στο Approval Center)");
  if (!r.proposals.length) L.push("- Καμία πρόταση αυτή την εβδομάδα.");
  for (const p of r.proposals) L.push(`- [${p.kind}] ${p.titleEl}`);
  L.push(NEVER_AUTOMATIC_EL, "");
  L.push("## Αβεβαιότητα και κανόνες");
  L.push(`- ${attributionRuleEl(r.windowDays)}`);
  L.push("- Μικρά δείγματα (λίγες κρατήσεις την εβδομάδα) σημαίνουν μεγάλη τυχαία διακύμανση· οι αριθμοί δεν είναι πρόβλεψη.");
  L.push("- Οι στόχοι ορίζονται μετά τη συλλογή baseline, χωρίς εγγυήσεις αποτελέσματος.");
  return L.join("\n");
}
