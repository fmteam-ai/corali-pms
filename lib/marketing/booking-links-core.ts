// Social Manager S3 — direct booking links and attribution (pure).
//  • Links carry dates, party, room type, an APPROVED marketing offer (promo code) and the campaign id `cid` + UTM.
//  • Before a link is used (in a post, an ad, a reply) and again when a guest opens it, the live availability and
//    price of the booking engine are checked: sold-out dates, a room type no longer free, an offer that is not approved,
//    expired or does not apply, and a check older than LINK_CHECK_TTL_MS (stale) all make the link unusable. A guest
//    who opens such a link sees a clear message and the available alternatives — the booking itself always completes
//    through the existing engine (availability, price, coupon and payment are recomputed there).
//  • Attribution (utm_*, cid, lead_id, landing_at) is sanitised and length-limited here; it is stored with the booking
//    session / booking and NEVER used as money input.
// Alias-free so tests can import it.

export const LINK_CHECK_TTL_MS = 15 * 60_000;
export const MAX_LINK_NIGHTS = 60;
export const LANGS = ["el", "en", "fr", "de", "it", "es"] as const;
export type Lang = (typeof LANGS)[number];

// ───────────────────────────── attribution ─────────────────────────────

export const ATTRIBUTION_KEYS = ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term", "cid", "lead_id", "landing_at"] as const;
export type Attribution = {
  utm_source: string | null; utm_medium: string | null; utm_campaign: string | null; utm_content: string | null; utm_term: string | null;
  cid: string | null; lead_id: string | null; landing_at: number | null;
};
export const EMPTY_ATTRIBUTION: Attribution = { utm_source: null, utm_medium: null, utm_campaign: null, utm_content: null, utm_term: null, cid: null, lead_id: null, landing_at: null };
export const UTM_MAX = 100;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const LANDING_MAX_AGE_MS = 90 * 86_400_000;

/** A UTM value: letters (any script), digits and . _ - ~ + : / and spaces; control / markup characters removed; ≤ 100. */
export function cleanUtm(value: unknown): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const s = String(value).normalize("NFC").replace(/[^\p{L}\p{N} ._~+:/-]/gu, "").replace(/\s+/g, " ").trim().slice(0, UTM_MAX).trim();
  return s || null;
}
/** A campaign / lead id: [A-Za-z0-9_-]{1,64}, else nothing (an id is never «repaired»). */
export function cleanId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const s = value.trim();
  return ID_RE.test(s) ? s : null;
}

/** Untrusted input (request body, query string) → attribution columns. Never throws; anything odd becomes null. */
export function sanitizeAttribution(raw: unknown, now = Date.now()): Attribution {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ...EMPTY_ATTRIBUTION };
  const r = raw as Record<string, unknown>;
  const landing = Math.trunc(Number(r.landing_at));
  const out: Attribution = {
    utm_source: cleanUtm(r.utm_source), utm_medium: cleanUtm(r.utm_medium), utm_campaign: cleanUtm(r.utm_campaign),
    utm_content: cleanUtm(r.utm_content), utm_term: cleanUtm(r.utm_term),
    cid: cleanId(r.cid), lead_id: cleanId(r.lead_id ?? r.lead),
    landing_at: Number.isSafeInteger(landing) && landing >= now - LANDING_MAX_AGE_MS && landing <= now + 5 * 60_000 ? landing : null,
  };
  // A landing time alone says nothing about a campaign.
  if (ATTRIBUTION_KEYS.every((k) => k === "landing_at" || out[k] === null)) out.landing_at = null;
  return out;
}

/** Attribution read from a landing URL's query string (client and server). */
export function attributionFromSearch(search: string | URLSearchParams, now = Date.now()): Attribution {
  const p = typeof search === "string" ? new URLSearchParams(search) : search;
  const raw: Record<string, unknown> = { landing_at: now };
  for (const k of ATTRIBUTION_KEYS) if (k !== "landing_at" && p.get(k) !== null) raw[k] = p.get(k);
  if (p.get("lead") !== null && raw.lead_id === undefined) raw.lead_id = p.get("lead");
  return sanitizeAttribution(raw, now);
}

export const hasAttribution = (a: Attribution) => ATTRIBUTION_KEYS.some((k) => k !== "landing_at" && a[k] !== null);

// ───────────────────────────── link specification ─────────────────────────────

export type LinkSpec = {
  checkIn: string; checkOut: string; adults: number; children: number; rooms: number; lang: Lang;
  roomType?: string | null; offerCode?: string | null; cid: string;
  utm: { source: string; medium: string; campaign: string; content?: string | null; term?: string | null };
  leadId?: string | null;
};
export type LinkProblem =
  | "INVALID_DATES" | "DATES_PAST" | "TOO_LONG" | "INVALID_PARTY" | "INVALID_CID" | "INVALID_UTM" | "INVALID_ROOM_TYPE" | "INVALID_OFFER"
  | "INVALID_LANG" | "SOLD_OUT" | "ROOM_TYPE_UNAVAILABLE" | "OFFER_NOT_APPROVED" | "OFFER_EXPIRED" | "OFFER_NOT_APPLICABLE" | "STALE_AVAILABILITY" | "BOOKING_CLOSED";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const validDate = (d: unknown): d is string => typeof d === "string" && DATE_RE.test(d) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;
const nightsOf = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
const ROOM_TYPE_RE = /^[\p{L}\p{N} ._()&'-]{1,120}$/u;
const CODE_RE = /^[A-Z0-9-]{3,40}$/;

/** Shape problems of a link (no database): dates, party, ids, UTM, room type and code format. */
export function validateLinkSpec(s: LinkSpec, today: string): LinkProblem[] {
  const p: LinkProblem[] = [];
  if (!validDate(s.checkIn) || !validDate(s.checkOut) || s.checkOut <= s.checkIn) p.push("INVALID_DATES");
  else {
    if (s.checkIn < today) p.push("DATES_PAST");
    if (nightsOf(s.checkIn, s.checkOut) > MAX_LINK_NIGHTS) p.push("TOO_LONG");
  }
  const intIn = (v: number, lo: number, hi: number) => Number.isInteger(v) && v >= lo && v <= hi;
  // Never more rooms than adults: every room needs an adult (the booking engine's rule, lib/booking-party-core.ts).
  if (!intIn(s.adults, 1, 10) || !intIn(s.children, 0, 6) || !intIn(s.rooms, 1, 5) || s.rooms > s.adults) p.push("INVALID_PARTY");
  if (!cleanId(s.cid)) p.push("INVALID_CID");
  if (!cleanUtm(s.utm?.source) || !cleanUtm(s.utm?.medium) || !cleanUtm(s.utm?.campaign) || cleanUtm(s.utm.source) !== String(s.utm.source).trim()) p.push("INVALID_UTM");
  if (s.roomType && !ROOM_TYPE_RE.test(s.roomType)) p.push("INVALID_ROOM_TYPE");
  if (s.offerCode && !CODE_RE.test(s.offerCode)) p.push("INVALID_OFFER");
  if (!(LANGS as readonly string[]).includes(s.lang)) p.push("INVALID_LANG");
  return [...new Set(p)];
}

/** The booking URL (booking engine page `/book`). Throws when the specification is invalid. */
export function buildBookingLink(origin: string, s: LinkSpec, today: string): string {
  const problems = validateLinkSpec(s, today);
  if (problems.length) throw new Error(`INVALID_LINK:${problems.join(",")}`);
  const url = new URL("/book", origin);
  const q = url.searchParams;
  q.set("checkIn", s.checkIn); q.set("checkOut", s.checkOut);
  q.set("adults", String(s.adults)); q.set("children", String(s.children)); q.set("rooms", String(s.rooms)); q.set("lang", s.lang);
  if (s.roomType) q.set("roomType", s.roomType);
  if (s.offerCode) q.set("coupon", s.offerCode);
  q.set("cid", s.cid);
  q.set("utm_source", cleanUtm(s.utm.source)!); q.set("utm_medium", cleanUtm(s.utm.medium)!); q.set("utm_campaign", cleanUtm(s.utm.campaign)!);
  const content = cleanUtm(s.utm.content), term = cleanUtm(s.utm.term), lead = cleanId(s.leadId);
  if (content) q.set("utm_content", content);
  if (term) q.set("utm_term", term);
  if (lead) q.set("lead", lead);
  return url.toString();
}

/** A link's query string → specification (for the check when a guest opens it). Unknown / bad values are dropped. */
export function specFromSearch(search: string | URLSearchParams): LinkSpec {
  const p = typeof search === "string" ? new URLSearchParams(search) : search;
  const n = (k: string, d: number) => { const v = p.get(k); const x = Number(v); return v !== null && Number.isInteger(x) ? x : d; };
  const lang = (LANGS as readonly string[]).includes(String(p.get("lang"))) ? (p.get("lang") as Lang) : "en";
  const code = String(p.get("coupon") ?? "").trim().toUpperCase();
  return {
    checkIn: String(p.get("checkIn") ?? ""), checkOut: String(p.get("checkOut") ?? ""), adults: n("adults", 2), children: n("children", 0), rooms: n("rooms", 1), lang,
    roomType: p.get("roomType") ? String(p.get("roomType")).slice(0, 120) : null, offerCode: code ? code.slice(0, 40) : null,
    cid: cleanId(p.get("cid")) ?? "", utm: { source: cleanUtm(p.get("utm_source")) ?? "", medium: cleanUtm(p.get("utm_medium")) ?? "", campaign: cleanUtm(p.get("utm_campaign")) ?? "", content: cleanUtm(p.get("utm_content")), term: cleanUtm(p.get("utm_term")) },
    leadId: cleanId(p.get("lead")),
  };
}

// ───────────────────────────── live check ─────────────────────────────

/** What the booking engine (publicAvailability) answered, reduced to what a link needs. */
export type LiveAvailability = {
  checkedAt: number; bookingOpen: boolean;
  rooms: { roomType: string; name?: string; availableCount: number; plans: { key: string; totalCents: number; couponCents?: number }[] }[];
  coupon: { code: string; problem: string | null; applied: boolean } | null;
};
/** The marketing offer behind a promo code (lib/marketing/offers-core.ts). */
export type OfferState = { code: string; status: "pending" | "approved" | "rejected" | "withdrawn"; couponActive: boolean; validTo: string };

export type LinkCheck = { ok: boolean; problems: LinkProblem[]; checkedAt: number; priceFromCents: number | null; roomTypes: string[] };

/**
 * Is this link good to use right now? Fails closed: sold out, the requested room type gone, a code that is not an
 * approved, active, unexpired marketing offer that actually applies to these dates, or engine bookings closed.
 */
export function checkLink(s: LinkSpec, live: LiveAvailability, o: { today: string; offer?: OfferState | null }): LinkCheck {
  const problems: LinkProblem[] = validateLinkSpec(s, o.today).filter((x) => x !== "INVALID_CID" && x !== "INVALID_UTM");
  if (!live.bookingOpen) problems.push("BOOKING_CLOSED");
  const free = live.rooms.filter((r) => r.availableCount >= s.rooms && r.plans.length > 0);
  if (!free.length) problems.push("SOLD_OUT");
  else if (s.roomType && !free.some((r) => r.roomType === s.roomType)) problems.push("ROOM_TYPE_UNAVAILABLE");
  if (s.offerCode) {
    const offer = o.offer;
    if (!offer || offer.code !== s.offerCode || offer.status !== "approved" || !offer.couponActive) problems.push("OFFER_NOT_APPROVED");
    else if (offer.validTo < o.today) problems.push("OFFER_EXPIRED");
    if (!live.coupon || live.coupon.code !== s.offerCode || live.coupon.problem) {
      if (live.coupon?.problem === "EXPIRED") problems.push("OFFER_EXPIRED");
      else if (!problems.includes("OFFER_NOT_APPROVED")) problems.push("OFFER_NOT_APPLICABLE");
    } else if (!live.coupon.applied && free.length) problems.push("OFFER_NOT_APPLICABLE");
  }
  const pool = s.roomType ? free.filter((r) => r.roomType === s.roomType) : free;
  const prices = pool.flatMap((r) => r.plans.map((p) => p.totalCents)).filter((c) => Number.isFinite(c) && c > 0);
  const unique = [...new Set(problems)];
  return { ok: unique.length === 0, problems: unique, checkedAt: live.checkedAt, priceFromCents: prices.length ? Math.min(...prices) : null, roomTypes: free.map((r) => r.roomType) };
}

/** A check is only good for LINK_CHECK_TTL_MS: older → STALE_AVAILABILITY, check again before using the link. */
export function linkUsable(c: LinkCheck, now = Date.now()): { usable: boolean; problems: LinkProblem[] } {
  const stale = !(now - c.checkedAt <= LINK_CHECK_TTL_MS && c.checkedAt <= now + 60_000);
  const problems = stale ? [...c.problems, "STALE_AVAILABILITY" as const] : c.problems;
  return { usable: c.ok && !stale, problems };
}

/** The check as callers see it: a stale check is not ok and says so (STALE_AVAILABILITY in problems, so pages can show it). */
export function freshCheck<C extends LinkCheck>(c: C, now = Date.now()): C {
  const u = linkUsable(c, now);
  return { ...c, ok: u.usable, problems: u.problems };
}

/** Same-length stays shifted by ±1…maxShift days (nearest first), never before today. */
export function shiftedStays(s: Pick<LinkSpec, "checkIn" | "checkOut">, today: string, maxShift = 3): { checkIn: string; checkOut: string }[] {
  if (!validDate(s.checkIn) || !validDate(s.checkOut) || s.checkOut <= s.checkIn) return [];
  const n = nightsOf(s.checkIn, s.checkOut), out: { checkIn: string; checkOut: string }[] = [];
  const at = (d: number) => new Date(Date.parse(`${s.checkIn}T00:00:00Z`) + d * 86_400_000).toISOString().slice(0, 10);
  for (let k = 1; k <= Math.min(7, maxShift); k++) for (const d of [k, -k]) {
    const checkIn = at(d);
    if (checkIn >= today) out.push({ checkIn, checkOut: new Date(Date.parse(`${checkIn}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10) });
  }
  return out;
}

export type Alternative = { kind: "other_room" | "other_dates"; checkIn: string; checkOut: string; roomType: string; name: string; priceFromCents: number };

/**
 * What to offer instead: other room types for the same dates first (cheapest first), then the requested room type
 * (or any room) on nearby dates. Only rooms the engine says are free, with a price.
 */
export function rankAlternatives(s: LinkSpec, sameDates: LiveAvailability | null, probes: { checkIn: string; checkOut: string; live: LiveAvailability }[], limit = 4): Alternative[] {
  const cheapest = (r: LiveAvailability["rooms"][number]) => Math.min(...r.plans.map((p) => p.totalCents).filter((c) => c > 0));
  const usable = (r: LiveAvailability["rooms"][number]) => r.availableCount >= s.rooms && r.plans.some((p) => p.totalCents > 0);
  const out: Alternative[] = [];
  if (sameDates?.bookingOpen) for (const r of sameDates.rooms.filter((r) => usable(r) && r.roomType !== s.roomType).sort((a, b) => cheapest(a) - cheapest(b)))
    out.push({ kind: "other_room", checkIn: s.checkIn, checkOut: s.checkOut, roomType: r.roomType, name: r.name ?? r.roomType, priceFromCents: cheapest(r) });
  for (const p of probes) {
    if (!p.live.bookingOpen) continue;
    const rooms = p.live.rooms.filter(usable);
    const pick = (s.roomType ? rooms.find((r) => r.roomType === s.roomType) : undefined) ?? [...rooms].sort((a, b) => cheapest(a) - cheapest(b))[0];
    if (pick) out.push({ kind: "other_dates", checkIn: p.checkIn, checkOut: p.checkOut, roomType: pick.roomType, name: pick.name ?? pick.roomType, priceFromCents: cheapest(pick) });
  }
  return out.slice(0, Math.max(0, limit));
}

/** Plain-language message for the guest (Greek / English; other languages fall back to English). */
export function linkMessage(problems: LinkProblem[], lang: Lang): string {
  const el = lang === "el";
  if (problems.includes("BOOKING_CLOSED")) return el ? "Οι online κρατήσεις για αυτές τις ημερομηνίες δεν είναι ανοιχτές αυτή τη στιγμή. Επικοινωνήστε μαζί μας." : "Online booking for these dates is not open right now. Please contact us.";
  if (problems.includes("SOLD_OUT")) return el ? "Δυστυχώς δεν υπάρχει πλέον διαθεσιμότητα για τις ημερομηνίες του συνδέσμου. Δείτε παρακάτω διαθέσιμες εναλλακτικές." : "Sorry, the dates in this link are no longer available. See the available alternatives below.";
  if (problems.includes("ROOM_TYPE_UNAVAILABLE")) return el ? "Ο τύπος δωματίου του συνδέσμου δεν είναι πλέον διαθέσιμος. Δείτε τα διαθέσιμα δωμάτια και τις εναλλακτικές." : "The room type in this link is no longer available. See the available rooms and alternatives.";
  if (problems.includes("OFFER_EXPIRED")) return el ? "Η προσφορά του συνδέσμου έχει λήξει. Οι τιμές που βλέπετε είναι οι τρέχουσες." : "The offer in this link has expired. The prices shown are the current ones.";
  if (problems.includes("OFFER_NOT_APPROVED") || problems.includes("OFFER_NOT_APPLICABLE") || problems.includes("INVALID_OFFER")) return el ? "Η προσφορά του συνδέσμου δεν ισχύει για αυτές τις ημερομηνίες. Οι τιμές που βλέπετε είναι οι τρέχουσες." : "The offer in this link does not apply to these dates. The prices shown are the current ones.";
  if (problems.includes("STALE_AVAILABILITY")) return el ? "Η διαθεσιμότητα δεν επιβεβαιώθηκε πρόσφατα. Ελέγξτε ξανά πριν χρησιμοποιήσετε τον σύνδεσμο." : "Availability was not confirmed recently. Check again before using the link.";
  if (problems.includes("DATES_PAST") || problems.includes("INVALID_DATES") || problems.includes("TOO_LONG")) return el ? "Οι ημερομηνίες του συνδέσμου δεν ισχύουν πια. Επιλέξτε νέες ημερομηνίες." : "The dates in this link are no longer valid. Please choose new dates.";
  return "";
}
