// Commercial 2027 §6 — OTA Data Provider Adapter. Our own widget asks ONE interface for OTA prices; a licensed provider
// (chosen after the RFQ, docs/commercial-2027/13-RFQ-OTA-PRICE-DATA.md) plugs in behind it without changing the widget.
// Today the only provider is the null provider: it returns nothing and the widget shows our direct price alone.
// We never collect OTA prices ourselves (no scraping). Alias-free so tests import it.
//
// Safety rule: an OTA price is shown ONLY if it is provably comparable (same dates, party, room, board, cancellation,
// taxes, currency), fresh (within the provider's licensed / our maximum age), from a provider whose display rights the
// owner has recorded as approved. Anything else is dropped, with the reason, never shown "approximately".

export type OtaQuery = {
  checkIn: string; checkOut: string; adults: number; children: number; childAges: number[];
  currency: "EUR"; roomType: string; board: "room_only" | "breakfast" | "half_board"; refundable: boolean;
};

export type OtaQuote = {
  ota: string;                       // e.g. "booking.com"
  totalCents: number | null;         // whole stay, taxes per `taxesIncluded`
  currency: string;
  status: "available" | "sold_out" | "not_comparable" | "unavailable";
  fetchedAt: number;                 // ms — when the provider obtained this price
  matched: { dates: boolean; party: boolean; roomType: boolean; board: boolean; cancellation: boolean; taxesIncluded: boolean };
  memberOnly?: boolean;              // member / app / genius-type price
  /** The search this price answers, repeated by the provider (review 6 Dec: never trust «matched» alone). */
  query: { checkIn: string; checkOut: string; adults: number; children: number; roomType: string };
};

export type ProviderInfo = {
  key: string;
  /** Owner-recorded approval of the provider's written source + display rights (RFQ A1–A3). null = not approved. */
  rightsApprovedAt: number | null;
  /** Maximum age the provider's licence allows (ms). Our own cap applies too. */
  maxAgeMs: number;
};

export interface OtaRateProvider {
  info(): ProviderInfo;
  quotes(q: OtaQuery, signal?: AbortSignal): Promise<OtaQuote[]>;
}

/** The provider in use until the owner approves one: returns nothing, so nothing is shown. */
export const nullProvider: OtaRateProvider = {
  info: () => ({ key: "none", rightsApprovedAt: null, maxAgeMs: 0 }),
  quotes: async () => [],
};

// Register V-3: an OTA price on the site is fresh (target ≤ 15′) and never older than 60′.
export const OUR_MAX_AGE_MS = 60 * 60_000;
export const TARGET_AGE_MS = 15 * 60_000;
export const PROVIDER_TIMEOUT_MS = 2_000;

export type Dropped = { ota: string; reason: "rights_not_approved" | "status" | "stale" | "future_timestamp" | "not_comparable" | "currency" | "member_only" | "invalid_amount" | "duplicate" | "query_mismatch" | "no_ota" };
export type Comparison = { shown: { ota: string; totalCents: number; fetchedAt: number }[]; dropped: Dropped[]; provider: string; error: string | null };

/** Which quotes may be shown, and why each other quote is not. Pure. */
export function comparableQuotes(info: ProviderInfo, q: OtaQuery, quotes: OtaQuote[], now: number): Comparison {
  const out: Comparison = { shown: [], dropped: [], provider: info.key, error: null };
  const seen = new Set<string>();
  const maxAge = Math.min(OUR_MAX_AGE_MS, Math.max(0, info.maxAgeMs));
  for (const x of quotes) {
    const ota = String(x.ota ?? "").toLowerCase().slice(0, 40);
    const drop = (reason: Dropped["reason"]) => out.dropped.push({ ota, reason });
    if (!info.rightsApprovedAt) { drop("rights_not_approved"); continue; }
    if (!/^[a-z0-9][a-z0-9.\- ]*$/.test(ota)) { drop("no_ota"); continue; }
    const k = x.query;
    if (!k || k.checkIn !== q.checkIn || k.checkOut !== q.checkOut || k.adults !== q.adults || k.children !== q.children || k.roomType !== q.roomType) { drop("query_mismatch"); continue; }
    if (seen.has(ota)) { drop("duplicate"); continue; }
    seen.add(ota);
    if (x.status !== "available") { drop("status"); continue; }
    if (!Number.isFinite(x.fetchedAt) || x.fetchedAt > now + 60_000) { drop("future_timestamp"); continue; }
    if (now - x.fetchedAt > maxAge) { drop("stale"); continue; }
    if (x.currency !== q.currency) { drop("currency"); continue; }
    if (x.memberOnly) { drop("member_only"); continue; }
    const m = x.matched ?? ({} as OtaQuote["matched"]);
    if (!(m.dates && m.party && m.roomType && m.board && m.cancellation && m.taxesIncluded)) { drop("not_comparable"); continue; }
    if (!(Number.isSafeInteger(x.totalCents) && (x.totalCents as number) > 0)) { drop("invalid_amount"); continue; }
    out.shown.push({ ota, totalCents: x.totalCents as number, fetchedAt: x.fetchedAt });
  }
  return out;
}

/** Ask the provider with a hard timeout; any failure means «show our price alone», never a guessed OTA price. */
export async function compareWithOtas(provider: OtaRateProvider, q: OtaQuery, now = Date.now(), timeoutMs = PROVIDER_TIMEOUT_MS): Promise<Comparison> {
  const info = provider.info();
  if (!info.rightsApprovedAt) return { shown: [], dropped: [], provider: info.key, error: info.key === "none" ? null : "RIGHTS_NOT_APPROVED" };
  const ac = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const quotes = await Promise.race([
      provider.quotes(q, ac.signal),
      new Promise<never>((_, reject) => { timer = setTimeout(() => { ac.abort(); reject(new Error("PROVIDER_TIMEOUT")); }, timeoutMs); }),
    ]);
    return comparableQuotes(info, q, Array.isArray(quotes) ? quotes : [], now);
  } catch (e) {
    return { shown: [], dropped: [], provider: info.key, error: e instanceof Error ? e.message.slice(0, 80) : "PROVIDER_FAILED" };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Our direct price vs the cheapest comparable OTA price shown. null when nothing comparable is shown. savingCents < 0
 * means an OTA is cheaper: the widget must never present that as a saving (`showSaving` is false).
 */
export function directAdvantage(directCents: number, c: Comparison): { cheapestOta: string; otaCents: number; savingCents: number; showSaving: boolean } | null {
  if (!c.shown.length) return null;
  const best = c.shown.reduce((a, b) => (b.totalCents < a.totalCents ? b : a));
  const savingCents = best.totalCents - directCents;
  return { cheapestOta: best.ota, otaCents: best.totalCents, savingCents, showSaving: savingCents > 0 };
}
