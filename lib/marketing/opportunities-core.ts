// Social Manager S3 — opportunity engine (pure). Finds the nights that are below the owner's occupancy target in the
// next 7 / 14 / 30 / 60 days and suggests, with reasons, what to do about each gap: market, language, channel,
// creative idea, publishing window and an expected cost range. Rules only (no AI, no network); it never acts —
// every suggestion still goes through drafting and the owner's approval (S1/S5), and paid channels are suggested only
// within the owner's monthly ads limit (unset = 0 = no paid suggestion; fail closed).
// Sold-out nights are never part of an opportunity (they also split a gap in two).
// Alias-free so tests can import it.
import { createHash } from "node:crypto";
import type { DayAggregate, PmsSnapshot } from "./pms-adapter-core.ts";

export const HORIZONS = [7, 14, 30, 60] as const;
export type Horizon = (typeof HORIZONS)[number];

export type MarketingSettings = {
  occupancyTargetPercent: number;
  /** Owner's monthly ceiling for paid ads, cents. 0 = none set → no paid channel is suggested. */
  maxMonthlyAdsCents: number;
  /** Guard rails for marketing offers (lib/marketing/offers-core.ts). */
  maxDiscountPercent: number;
  minMarginPercent: number;
  /** Direct cost of one occupied room night (cleaning, laundry, energy, amenities), cents. null = unknown. */
  costPerRoomNightCents: number | null;
  maxOfferValidityDays: number;
  /** Ignore gaps smaller than this many room nights (noise). */
  minGapRoomNights: number;
};

export const DEFAULT_SETTINGS: MarketingSettings = {
  occupancyTargetPercent: 75, maxMonthlyAdsCents: 0, maxDiscountPercent: 15, minMarginPercent: 30,
  costPerRoomNightCents: null, maxOfferValidityDays: 60, minGapRoomNights: 2,
};

const clampInt = (v: unknown, lo: number, hi: number, fallback: number) => {
  const n = Math.trunc(Number(v));
  return Number.isFinite(n) && v !== null && v !== "" && v !== undefined ? Math.min(hi, Math.max(lo, n)) : fallback;
};

/** Stored settings (row + JSON) → validated settings; anything malformed falls back to the safe default. */
export function parseSettings(row: { occupancy_target_percent?: unknown; settings_json?: unknown } | null | undefined): MarketingSettings {
  let extra: Record<string, unknown> = {};
  try { const j = JSON.parse(String(row?.settings_json ?? "{}")); if (j && typeof j === "object" && !Array.isArray(j)) extra = j as Record<string, unknown>; } catch { extra = {}; }
  const d = DEFAULT_SETTINGS;
  return {
    occupancyTargetPercent: clampInt(row?.occupancy_target_percent, 1, 100, d.occupancyTargetPercent),
    maxMonthlyAdsCents: clampInt(extra.maxMonthlyAdsCents, 0, 10_000_000, d.maxMonthlyAdsCents),
    maxDiscountPercent: clampInt(extra.maxDiscountPercent, 0, 50, d.maxDiscountPercent),
    minMarginPercent: clampInt(extra.minMarginPercent, 0, 95, d.minMarginPercent),
    costPerRoomNightCents: extra.costPerRoomNightCents === null || extra.costPerRoomNightCents === undefined ? null : clampInt(extra.costPerRoomNightCents, 0, 1_000_000, 0),
    maxOfferValidityDays: clampInt(extra.maxOfferValidityDays, 1, 365, d.maxOfferValidityDays),
    minGapRoomNights: clampInt(extra.minGapRoomNights, 1, 1000, d.minGapRoomNights),
  };
}

/** The JSON part of the settings row (the target has its own column). */
export const settingsJson = (s: MarketingSettings) => JSON.stringify({ maxMonthlyAdsCents: s.maxMonthlyAdsCents, maxDiscountPercent: s.maxDiscountPercent, minMarginPercent: s.minMarginPercent, costPerRoomNightCents: s.costPerRoomNightCents, maxOfferValidityDays: s.maxOfferValidityDays, minGapRoomNights: s.minGapRoomNights });

export type Channel = "organic_social" | "instagram_stories" | "email_past_guests" | "meta_ads";
export type Suggestion = {
  market: string; language: string; channels: Channel[];
  creativeIdea: { el: string; en: string };
  window: { publishFrom: string; publishUntil: string };
  expectedCost: { minCents: number; maxCents: number; paid: boolean };
  /** Considering a promo code is a suggestion only — it needs a guarded proposal and the owner's approval. */
  offerHint: boolean;
  reasons: { el: string; en: string }[];
};
export type Opportunity = {
  id: string; horizon: Horizon; from: string; to: string; nights: number; leadDays: number;
  avgOccupancyPercent: number; targetPercent: number; lyOccupancyPercent: number;
  /** Room nights needed to reach the target across the gap. */
  roomNightsToTarget: number;
  /** Fewest rooms free on any night of the gap, per category (what a link can promise for the whole stay). */
  availableByType: { roomType: string; minAvailable: number }[];
  severity: "high" | "medium" | "low";
  suggestion: Suggestion;
};

const DAY = 86_400_000;
const ms = (d: string) => Date.parse(`${d}T00:00:00Z`);
const days = (a: string, b: string) => Math.round((ms(b) - ms(a)) / DAY);
const plus = (d: string, n: number) => new Date(ms(d) + n * DAY).toISOString().slice(0, 10);

/** Horizon bucket of a night: 0–7 days → 7, 8–14 → 14, 15–30 → 30, 31–60 → 60, beyond → null. */
export function horizonOf(today: string, date: string): Horizon | null {
  const lead = days(today, date);
  if (lead < 0) return null;
  return HORIZONS.find((h) => lead <= h) ?? null; // review fix M1: day 7 is in the 7-day bucket, as documented above
}

const LANGUAGE_OF: Record<string, string> = { GR: "el", CY: "el", DE: "de", AT: "de", CH: "de", IT: "it", FR: "fr", BE: "fr", LU: "fr", ES: "es", GB: "en", IE: "en", US: "en", NL: "en", SE: "en", DK: "en", NO: "en", PL: "en", RO: "en", BG: "en", IL: "en" };
export const languageFor = (country: string) => LANGUAGE_OF[country] ?? "en";
const SUMMER = new Set(["06", "07", "08", "09"]);

/** The rule-based suggestion for one gap. */
export function suggestFor(o: Omit<Opportunity, "suggestion" | "id">, snapshot: Pick<PmsSnapshot, "countryMixByMonth" | "today">, settings: MarketingSettings): Suggestion {
  const reasons: { el: string; en: string }[] = [];
  const month = o.from.slice(5, 7);
  const mix = (snapshot.countryMixByMonth[month] ?? []).filter((c) => c.country !== "OTHER");
  let market: string;
  if (o.leadDays <= 14) {
    market = "GR";
    reasons.push({ el: `Μόνο ${o.leadDays} ημέρες μέχρι την άφιξη: οι κοντινές αγορές (εγχώρια) κλείνουν πιο αργά.`, en: `Only ${o.leadDays} days to arrival: nearby (domestic) guests book latest.` });
  } else if (mix.length) {
    market = mix[0].country;
    reasons.push({ el: `Τον ίδιο μήνα τα προηγούμενα χρόνια η μεγαλύτερη αγορά ήταν ${market} (${mix[0].sharePercent}% των διανυκτερεύσεων).`, en: `In the same month of earlier years the largest market was ${market} (${mix[0].sharePercent}% of room nights).` });
  } else {
    market = "INTL";
    reasons.push({ el: "Δεν υπάρχει ιστορικό αγορών για τον μήνα: διεθνές κοινό στα αγγλικά.", en: "No market history for the month: international audience in English." });
  }
  const language = market === "INTL" ? "en" : languageFor(market);
  const channels: Channel[] = ["organic_social"];
  if (o.leadDays <= 7) channels.push("instagram_stories");
  channels.push("email_past_guests");
  reasons.push({ el: "Οργανικά social και e-mail σε προηγούμενους επισκέπτες (μόνο με συγκατάθεση marketing) δεν κοστίζουν.", en: "Organic social and e-mail to past guests (marketing consent only) cost nothing." });
  // Paid: only within the owner's monthly limit, never at the last minute (no time for approval + learning).
  const paidWanted = o.leadDays > 7 && o.roomNightsToTarget >= 4;
  let expectedCost = { minCents: 0, maxCents: 0, paid: false };
  if (paidWanted && settings.maxMonthlyAdsCents > 0) {
    channels.push("meta_ads");
    const min = Math.min(settings.maxMonthlyAdsCents, o.roomNightsToTarget * 300), max = Math.min(settings.maxMonthlyAdsCents, o.roomNightsToTarget * 800);
    expectedCost = { minCents: min, maxCents: Math.max(min, max), paid: true };
    reasons.push({ el: `Διαφήμιση Meta: εκτίμηση 3–8 € ανά διανυκτέρευση που λείπει, έως το μηνιαίο όριο σας.`, en: `Meta ads: estimate €3–8 per missing room night, capped at your monthly limit.` });
  } else if (paidWanted) {
    reasons.push({ el: "Θα ταίριαζε διαφήμιση, αλλά δεν έχετε ορίσει μηνιαίο όριο δαπάνης: δεν προτείνεται.", en: "Ads would fit, but no monthly spend limit is set: not suggested." });
  }
  const weekend = Array.from({ length: o.nights }, (_, i) => new Date(ms(o.from) + i * DAY).getUTCDay()).every((d) => d === 5 || d === 6);
  const top = [...o.availableByType].sort((a, b) => b.minAvailable - a.minAvailable)[0];
  const theme = SUMMER.has(month) ? { el: "θάλασσα, παραλία και καλοκαιρινές στιγμές", en: "sea, beach and summer moments" } : { el: "ήπιος καιρός, ησυχία και αυθεντική Ελλάδα εκτός σεζόν", en: "mild weather, quiet and authentic off-season Greece" };
  const urgency = o.leadDays <= 7 ? { el: "τελευταίας στιγμής", en: "last-minute" } : weekend ? { el: "Σαββατοκύριακου", en: "weekend" } : { el: "ημερομηνιών", en: "dates" };
  const room = top ? ` · ${top.roomType}` : "";
  const creativeIdea = { el: `Απόδραση ${urgency.el} ${o.from}→${o.to}: ${theme.el}${room}, με σύνδεσμο απευθείας κράτησης.`, en: `${urgency.en[0].toUpperCase()}${urgency.en.slice(1)} escape ${o.from}→${o.to}: ${theme.en}${room}, with a direct booking link.` };
  const publishFrom = o.leadDays > 21 ? plus(o.from, -21) : snapshot.today;
  const publishUntil = plus(o.from, -1) < snapshot.today ? snapshot.today : plus(o.from, -1);
  const offerHint = o.leadDays <= 14 && o.targetPercent - o.avgOccupancyPercent >= 30;
  if (offerHint) reasons.push({ el: "Μεγάλο κενό κοντά στην άφιξη: εξετάστε προσφορά (με όρια περιθωρίου και έγκριση ιδιοκτήτη· ποτέ αυτόματη).", en: "Large gap close to arrival: consider an offer (margin guard rails and owner approval; never automatic)." });
  reasons.unshift({ el: `Πληρότητα ${o.avgOccupancyPercent}% έναντι στόχου ${o.targetPercent}%: λείπουν ${o.roomNightsToTarget} διανυκτερεύσεις.`, en: `Occupancy ${o.avgOccupancyPercent}% against a ${o.targetPercent}% target: ${o.roomNightsToTarget} room nights short.` });
  return { market, language, channels, creativeIdea, window: { publishFrom, publishUntil }, expectedCost, offerHint, reasons };
}

const severityOf = (gapPoints: number, lead: number): Opportunity["severity"] => (gapPoints >= 30 || (lead <= 7 && gapPoints >= 15) ? "high" : gapPoints >= 15 ? "medium" : "low");

/** Stable id of a gap (same horizon + dates + target → same id), so dashboards and drafts can refer to it. */
export const opportunityId = (h: number, from: string, to: string, target: number) => createHash("sha256").update(`${h}|${from}|${to}|${target}`).digest("hex").slice(0, 16);

/**
 * Gaps per horizon: runs of consecutive nights below the target, not sold out, within one horizon bucket. A run is
 * dropped when it needs fewer than `minGapRoomNights` to reach the target.
 */
export function findOpportunities(snapshot: Pick<PmsSnapshot, "days" | "today" | "countryMixByMonth">, settings: MarketingSettings): Opportunity[] {
  const target = settings.occupancyTargetPercent;
  const runs: { horizon: Horizon; list: DayAggregate[] }[] = [];
  let cur: { horizon: Horizon; list: DayAggregate[] } | null = null;
  for (const d of snapshot.days) {
    const h = horizonOf(snapshot.today, d.date);
    const gap = h !== null && d.capacity > 0 && !d.soldOut && d.available > 0 && d.occupancyPercent < target;
    const contiguous = cur && cur.horizon === h && days(cur.list[cur.list.length - 1].date, d.date) === 1;
    if (!gap) { cur = null; continue; }
    if (!contiguous) { cur = { horizon: h!, list: [] }; runs.push(cur); }
    cur!.list.push(d);
  }
  return runs.flatMap(({ horizon, list }) => {
    const from = list[0].date, to = plus(list[list.length - 1].date, 1);
    const nights = list.length, leadDays = days(snapshot.today, from);
    const avg = Math.round((list.reduce((s, d) => s + d.occupancyPercent, 0) / nights) * 10) / 10;
    const ly = Math.round((list.reduce((s, d) => s + d.lyOccupancyPercent, 0) / nights) * 10) / 10;
    const roomNightsToTarget = list.reduce((s, d) => s + Math.min(d.available, Math.max(0, Math.ceil((target * d.capacity) / 100) - d.occupied)), 0);
    if (roomNightsToTarget < settings.minGapRoomNights) return [];
    const types = list[0].byType.map((t) => t.roomType);
    const availableByType = types.map((roomType) => ({ roomType, minAvailable: Math.min(...list.map((d) => d.byType.find((t) => t.roomType === roomType)?.available ?? 0)) })).filter((t) => t.minAvailable > 0);
    const base = { horizon, from, to, nights, leadDays, avgOccupancyPercent: avg, targetPercent: target, lyOccupancyPercent: ly, roomNightsToTarget, availableByType, severity: severityOf(target - avg, leadDays) };
    return [{ id: opportunityId(horizon, from, to, target), ...base, suggestion: suggestFor(base, snapshot, settings) }];
  }).sort((a, b) => ({ high: 0, medium: 1, low: 2 })[a.severity] - ({ high: 0, medium: 1, low: 2 })[b.severity] || a.from.localeCompare(b.from));
}

export type DashboardAlert = { id: string; level: "warning" | "info"; title: string; body: string; href: string };

/** Opportunities as dashboard alerts (Greek first). */
export function opportunityAlerts(opps: Opportunity[], lang: "el" | "en" = "el", limit = 5): DashboardAlert[] {
  return opps.slice(0, limit).map((o) => ({
    id: `marketing-gap-${o.id}`,
    level: o.severity === "high" ? "warning" : "info",
    title: lang === "el" ? `Κενό ${o.from} → ${o.to}: ${o.avgOccupancyPercent}% (στόχος ${o.targetPercent}%)` : `Gap ${o.from} → ${o.to}: ${o.avgOccupancyPercent}% (target ${o.targetPercent}%)`,
    body: lang === "el" ? o.suggestion.creativeIdea.el : o.suggestion.creativeIdea.en,
    href: `/pms/marketing/opportunities#${o.id}`,
  }));
}

type Q = (sql: string, params: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;

/** The owner's settings (defaults when never saved). */
export async function loadMarketingSettings(q: Q, ownerId: string): Promise<MarketingSettings> {
  const r = await q(`SELECT occupancy_target_percent,settings_json FROM marketing_settings WHERE owner_id=$1`, [ownerId]);
  return parseSettings(r.rows[0] ?? null);
}

/** Save (validated through parseSettings, so out-of-range values are clamped, never stored raw). */
export async function saveMarketingSettings(q: Q, ownerId: string, input: Partial<MarketingSettings>, actorId: number | null, now = Date.now()): Promise<MarketingSettings> {
  const s = parseSettings({ occupancy_target_percent: input.occupancyTargetPercent, settings_json: JSON.stringify({ ...input }) });
  await q(`INSERT INTO marketing_settings(owner_id,occupancy_target_percent,settings_json,updated_by,updated_at) VALUES($1,$2,$3,$4,$5)
    ON CONFLICT (owner_id) DO UPDATE SET occupancy_target_percent=EXCLUDED.occupancy_target_percent,settings_json=EXCLUDED.settings_json,updated_by=EXCLUDED.updated_by,updated_at=EXCLUDED.updated_at`,
  [ownerId, s.occupancyTargetPercent, settingsJson(s), actorId, now]);
  return s;
}
