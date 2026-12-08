import { sellableForArrival } from "./room-ready-core.mjs";
// Channel manager sync rules (pure; unit tested). Adapter: Channex (https://docs.channex.io).

export const CHANNEX_HOSTS = { staging: "https://staging.channex.io", production: "https://secure.channex.io" };

/** Collapse per-day availability into date ranges with equal values: [{date_from,date_to,availability}] (date_to inclusive). */
export function availabilityRanges(days) {
  const sorted = [...days].sort((a, b) => a.date.localeCompare(b.date));
  const out = [];
  for (const d of sorted) {
    const last = out.at(-1);
    const next = last ? new Date(`${last.date_to}T00:00:00Z`) : null;
    if (next) next.setUTCDate(next.getUTCDate() + 1);
    if (last && last.availability === d.available && next.toISOString().slice(0, 10) === d.date) last.date_to = d.date;
    else out.push({ date_from: d.date, date_to: d.date, availability: d.available });
  }
  return out;
}

/** Availability never goes below zero; out-of-order rooms and holds are already excluded from `free`. */
export function sellable(free) {
  return Math.max(0, Math.trunc(Number(free) || 0));
}

const otaChannel = (name) => {
  const n = String(name ?? "").toLowerCase();
  if (n.includes("booking")) return "booking.com";
  if (n.includes("expedia")) return "expedia";
  if (n.includes("airbnb")) return "airbnb";
  return n.replace(/[^a-z0-9._-]/g, "").slice(0, 40) || "ota";
};

/** Normalise a Channex booking revision into what the PMS imports (one entry per booked room). */
export function normalizeRevision(revision, roomTypeByExternalId) {
  const a = revision.attributes ?? revision;
  const customer = a.customer ?? {};
  const rooms = Array.isArray(a.rooms) ? a.rooms : [];
  const toCents = (v) => Math.round(Number(v ?? 0) * 100);
  return {
    // Red team W0 L7: a revision without an id is not "undefined" (it would collide); revisionProblems rejects it.
    revisionId: revision.id ?? a.id ? String(revision.id ?? a.id) : "",
    bookingId: String(a.booking_id ?? a.ota_reservation_code ?? revision.id),
    status: a.status === "cancelled" ? "cancelled" : a.status === "modified" ? "modified" : "new",
    channel: otaChannel(a.ota_name),
    reference: String(a.ota_reservation_code ?? a.unique_id ?? revision.id).slice(0, 60),
    currency: String(a.currency ?? "EUR").toUpperCase(),
    paymentCollect: a.payment_collect === "ota" ? "ota" : "property",
    guestName: `${customer.name ?? ""} ${customer.surname ?? ""}`.trim() || "OTA guest",
    guestEmail: customer.mail ?? null,
    guestPhone: customer.phone ?? "",
    guestCountry: customer.country ?? "",
    guestLanguage: String(customer.language ?? "en").slice(0, 2).toLowerCase(),
    notes: String(a.notes ?? "").slice(0, 2000),
    rooms: rooms.map((r) => ({
      roomType: roomTypeByExternalId[r.room_type_id] ?? null,
      externalRoomTypeId: r.room_type_id ?? null,
      checkIn: r.checkin_date ?? a.arrival_date,
      checkOut: r.checkout_date ?? a.departure_date,
      adults: Math.max(1, Number(r.occupancy?.adults ?? 1)),
      children: Math.max(0, Number(r.occupancy?.children ?? 0)),
      totalCents: toCents(r.amount ?? (rooms.length ? Number(a.amount ?? 0) / rooms.length : a.amount)),
      // D-17: per-night amounts (Channex `days`), used for the nightly accommodation lines when they cover the stay.
      nights: r.days && typeof r.days === "object" ? Object.fromEntries(Object.entries(r.days).map(([d, v]) => [d, toCents(v)])) : null,
    })),
  };
}

/**
 * Longest stay accepted from an OTA revision (a year: long Airbnb stays are real bookings and must be imported), and the
 * highest room amount per night in EUR cents (checked only for EUR revisions — other currencies are not converted here).
 */
export const MAX_REVISION_NIGHTS = 366;
export const MAX_REVISION_NIGHT_CENTS = 5_000_000;

/**
 * Red team W0 M4: reasons a normalized revision must not be imported (empty = fine). A malformed revision is marked
 * failed and reception is notified, instead of writing impossible stays or amounts into bookings and the folio.
 */
export function revisionProblems(rev) {
  const out = [];
  if (!rev.revisionId) out.push("MISSING_REVISION_ID");
  if (rev.status === "cancelled") return out;
  if (!rev.rooms.length) out.push("NO_ROOMS");
  const iso = (d) => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;
  rev.rooms.forEach((r, i) => {
    if (!iso(r.checkIn) || !iso(r.checkOut)) { out.push(`ROOM_${i + 1}_INVALID_DATES`); return; }
    const nights = Math.round((Date.parse(`${r.checkOut}T00:00:00Z`) - Date.parse(`${r.checkIn}T00:00:00Z`)) / 86_400_000);
    if (nights < 1) out.push(`ROOM_${i + 1}_CHECKOUT_NOT_AFTER_CHECKIN`);
    else if (nights > MAX_REVISION_NIGHTS) out.push(`ROOM_${i + 1}_TOO_MANY_NIGHTS`);
    if (!Number.isSafeInteger(r.totalCents) || r.totalCents < 0) out.push(`ROOM_${i + 1}_INVALID_AMOUNT`);
    else if (rev.currency === "EUR" && nights >= 1 && r.totalCents > nights * MAX_REVISION_NIGHT_CENTS) out.push(`ROOM_${i + 1}_AMOUNT_TOO_HIGH`);
    if (!Number.isInteger(r.adults) || r.adults > 20 || !Number.isInteger(r.children) || r.children > 20) out.push(`ROOM_${i + 1}_INVALID_OCCUPANCY`);
  });
  return out;
}

/**
 * Sellable rooms per mapped room type and date ($1 owner, $2 from, $3 to, $4 now ms): active rooms that are not out of
 * order (v186: for tonight, only rooms ready — see room-ready-core), minus stays and unpaid online holds, minus OTA bookings that could not be given a room (they are sold too).
 * Shared by the sync job and the PMS connection check, so both compute the same numbers.
 */
export const AVAILABILITY_SQL = `SELECT d.day::date::text AS date, rt.room_type,
    (count(r.id) FILTER (WHERE r.operational_status<>'out_of_order'
      AND ${sellableForArrival("d.day::date::text", "(now() AT TIME ZONE 'Europe/Athens')::date::text", "$4")}
      AND NOT EXISTS (SELECT 1 FROM bookings b WHERE b.owner_id=r.owner_id AND b.room_id=r.id AND b.status IN ('confirmed','checked_in') AND b.check_in<=d.day::date::text AND b.check_out>d.day::date::text)
      AND NOT EXISTS (SELECT 1 FROM booking_sessions s WHERE s.owner_id=r.owner_id AND s.status='payment_pending' AND s.recovery_due_at>$4 AND s.check_in<=d.day::date::text AND s.check_out>d.day::date::text AND s.room_allocations::jsonb @> jsonb_build_array(r.id)))
     - (SELECT count(*) FROM bookings u WHERE u.owner_id=$1 AND u.room_id IS NULL AND u.external_room_type=rt.room_type AND u.status IN ('confirmed','checked_in') AND u.check_in<=d.day::date::text AND u.check_out>d.day::date::text))::int AS free
   FROM generate_series($2::date,$3::date,interval '1 day') AS d(day)
   CROSS JOIN (SELECT DISTINCT room_type FROM channel_room_mappings WHERE owner_id=$1) rt
   LEFT JOIN rooms r ON r.owner_id=$1 AND r.room_type=rt.room_type AND r.active=1
  GROUP BY d.day, rt.room_type`;

/**
 * How a new/modified revision is applied to the PMS bookings already imported for that OTA reservation (oldest first):
 * pair them with the revision's rooms and update in place (keeps the room, folio and payments), insert rooms that are
 * new, cancel bookings for rooms the guest dropped. Checked-in stays are only updated, never cancelled.
 */
export function planRevision(existing, rooms) {
  const active = existing.filter((b) => b.status === "confirmed" || b.status === "checked_in").sort((a, b) => Number(a.id) - Number(b.id));
  const updates = [], inserts = [], cancels = [];
  rooms.forEach((room, i) => (active[i] ? updates.push({ booking: active[i], room }) : inserts.push(room)));
  for (const b of active.slice(rooms.length)) if (b.status === "confirmed") cancels.push(b);
  return { updates, inserts, cancels };
}

/** The Channex feed is paginated (10 per page by default): keep reading while a page was full and something moved. */
export function feedHasMore(meta, pageSize, progressed) {
  return progressed && pageSize > 0 && Number(meta?.total ?? 0) > pageSize;
}

const jsonList = (v) => { if (Array.isArray(v)) return v; try { const x = JSON.parse(v ?? "[]"); return Array.isArray(x) ? x : []; } catch { return []; } };
const shiftDay = (date, n) => { const d = new Date(`${date}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const weekday = (date) => new Date(`${date}T00:00:00Z`).getUTCDay();
/** A rule limited to some rooms applies to the room type (what the OTAs sell) only when it covers all its rooms. */
const coversType = (codes, typeCodes) => { const c = jsonList(codes).map(String); return !c.length || typeCodes.every((x) => c.includes(String(x))); };

/** Minimum stay judged on the arrival date (same precedence as lib/min-stay.ts). */
function minStayOnArrival(rules, date, roomType) {
  let best = null, bestKey = [];
  for (const r of rules) {
    if (r.active !== undefined && r.active !== null && Number(r.active) !== 1) continue;
    if (r.room_type && r.room_type !== roomType) continue;
    const period = Boolean(r.starts_on && r.ends_on);
    if (period && (r.starts_on > date || r.ends_on < date)) continue;
    const span = period ? (Date.parse(r.ends_on) - Date.parse(r.starts_on)) / 86_400_000 : Number.MAX_SAFE_INTEGER;
    const key = [r.room_type ? 1 : 0, period ? 1 : 0, -span, Number(r.updated_at ?? 0), Number(r.id) || 0];
    const greater = !best || key.some((v, i) => key.slice(0, i).every((w, j) => w === bestKey[j]) && v > bestKey[i]);
    if (greater) { best = r; bestKey = key; }
  }
  return best ? Math.max(1, Math.trunc(Number(best.min_nights)) || 1) : 1;
}

/**
 * The Channex restrictions of one room type per date, from the same rules the booking engine applies
 * (lib/public-rate.ts): min-stay rules → min_stay_arrival; rate-rule minimum stay and booking-restriction minimum stay
 * (any night of the stay) → min_stay_through; closed rate rules and stop-sell restrictions → stop_sell; closed-to-arrival
 * / departure (rule flags and closed weekdays). Restrictions limited to some rate plans are web-only and skipped.
 * `dates` are the nights to send; rules must be loaded from the day before the first date (departure closures).
 */
export function computeRestrictions({ dates, roomType, roomCodes, rateRules, minStayRules, restrictions }) {
  const typeRules = rateRules.filter((r) => (jsonList(r.room_codes).length ? coversType(r.room_codes, roomCodes) : !r.room_type || r.room_type === roomType));
  const shared = restrictions.filter((r) => Number(r.active ?? 1) === 1 && !jsonList(r.rate_plan_keys).length && coversType(r.room_codes, roomCodes));
  // The rate rule in force on a night: the latest one carrying a restriction (as the booking engine picks it).
  const ruleOn = (date) => typeRules.filter((r) => r.starts_on <= date && r.ends_on >= date && (r.minimum_stay !== null || r.maximum_stay !== null || Number(r.closed) === 1 || Number(r.closed_to_arrival) === 1 || Number(r.closed_to_departure) === 1)).at(-1);
  return dates.map((date) => {
    const rule = ruleOn(date), before = ruleOn(shiftDay(date, -1));
    const active = shared.filter((r) => r.starts_on <= date && r.ends_on >= date);
    const through = Math.max(1, Number(rule?.minimum_stay ?? 1) || 1, ...active.map((r) => Number(r.minimum_stay) || 1));
    const dow = weekday(date);
    return {
      date,
      min_stay_arrival: minStayOnArrival(minStayRules, date, roomType),
      min_stay_through: through,
      stop_sell: Number(rule?.closed) === 1 || active.some((r) => Number(r.stop_sell) === 1),
      closed_to_arrival: Number(rule?.closed_to_arrival) === 1 || active.some((r) => jsonList(r.closed_arrival_weekdays).map(Number).includes(dow)),
      // The PMS closes departure on the last night; Channex on the departure date (the next day).
      closed_to_departure: Number(before?.closed_to_departure) === 1 || shared.some((r) => r.starts_on < date && shiftDay(r.ends_on, 1) >= date && jsonList(r.closed_departure_weekdays).map(Number).includes(dow)),
    };
  });
}

// "rate" is present only when rates are pushed (PMS → Integrations → Channel Manager → push rates).
const RESTRICTION_FIELDS = ["min_stay_arrival", "min_stay_through", "stop_sell", "closed_to_arrival", "closed_to_departure", "rate"];
export const restrictionKey = (v) => RESTRICTION_FIELDS.filter((f) => v[f] !== undefined).map((f) => String(v[f])).join("|");

/** Consecutive dates with identical restrictions become one {date_from,date_to,...} value. */
export function restrictionRanges(days) {
  const out = [];
  for (const d of [...days].sort((a, b) => a.date.localeCompare(b.date))) {
    const last = out.at(-1);
    if (last && shiftDay(last.date_to, 1) === d.date && restrictionKey(last) === restrictionKey(d)) last.date_to = d.date;
    else out.push({ date_from: d.date, date_to: d.date, ...Object.fromEntries(RESTRICTION_FIELDS.filter((f) => d[f] !== undefined).map((f) => [f, d[f]])) });
  }
  return out;
}

// ── Rates ────────────────────────────────────────────────────────────────────────────────────────────────────────
// The nightly price of a room type as the booking engine starts from it (lib/season-rates.ts nightlyPrice with no
// specific room: season price for all rooms or the type, else the type's base rate), plus an optional OTA markup.

const ruleApplies = (r, date) => (r.active === undefined || r.active === null || Number(r.active) === 1) && r.price_cents !== null && r.price_cents !== undefined && r.price_cents !== "" && r.starts_on <= date && r.ends_on >= date && (!jsonList(r.weekdays).length || jsonList(r.weekdays).map(Number).includes(weekday(date)));
const ruleTarget = (r, roomType) => (jsonList(r.room_codes).length ? 0 : r.room_type ? (r.room_type === roomType ? 2 : 0) : 1);
const ruleSpan = (r) => (Date.parse(`${r.ends_on}T00:00:00Z`) - Date.parse(`${r.starts_on}T00:00:00Z`)) / 86_400_000;

/** Nightly price (cents) of a room type: the winning season price (type over all rooms, then shorter period, then latest edit), else the base. */
export function typeNightlyCents(rules, date, roomType, baseCents) {
  let best = null, bestKey = [];
  for (const r of rules) {
    if (!ruleApplies(r, date)) continue;
    const target = ruleTarget(r, roomType);
    if (!target) continue;
    const key = [target, -ruleSpan(r), Number(r.updated_at ?? 0), Number(r.id) || 0];
    const greater = !best || key.some((v, i) => key.slice(0, i).every((w, j) => w === bestKey[j]) && v > bestKey[i]);
    if (greater) { best = r; bestKey = key; }
  }
  return Math.max(0, Math.round(best ? Number(best.price_cents) : Number(baseCents) || 0));
}

/** Channex rate string ("123.00") with the OTA markup in percent (−50 … +100); null when the type has no price. */
export function otaRate(cents, markupPercent) {
  const m = Math.max(-50, Math.min(100, Number(markupPercent) || 0));
  const v = Math.round(cents * (1 + m / 100));
  return v > 0 ? (v / 100).toFixed(2) : null;
}

const plusDays = (d, n) => { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
export const PUSH_HORIZON_DAYS = 500;

/**
 * v192: what each queued availability change becomes in this run, decided per queue row before anything is sent —
 *  SENT candidates (`send`): rows with at least one date in today .. today+500 (Channex takes no past dates and at
 *    most 500 days ahead); `split` = the part of such a row beyond the horizon, kept as a new OUT_OF_RANGE row;
 *  OUT_OF_RANGE (`outOfRange`): rows entirely beyond the horizon, retried on the day their first date enters it;
 *  SKIPPED (`skipped`): rows entirely in the past (nothing to send).
 * `from` / `to` is the push range (null when nothing is sendable). Only `send` rows may be marked sent, and only
 * after a push that covered every room type × date of from .. to.
 */
export function planOutbox(rows, today, horizonDays = PUSH_HORIZON_DAYS) {
  const end = plusDays(today, horizonDays);
  const send = [], skipped = [], outOfRange = [], split = [];
  for (const r of rows) {
    if (r.date_to < today) skipped.push(Number(r.id));
    else if (r.date_from > end) outOfRange.push({ id: Number(r.id), retryOn: plusDays(r.date_from, -horizonDays) });
    else {
      send.push(Number(r.id));
      if (r.date_to > end) split.push({ id: Number(r.id), keepTo: end, restFrom: plusDays(end, 1), restTo: r.date_to, retryOn: plusDays(plusDays(end, 1), -horizonDays) });
    }
  }
  const sendRows = rows.filter((r) => send.includes(Number(r.id)));
  if (!sendRows.length) return { send, skipped, outOfRange, split, from: null, to: null, end };
  const earliest = sendRows.map((r) => r.date_from).sort()[0], latest = sendRows.map((r) => r.date_to).sort().at(-1);
  return { send, skipped, outOfRange, split, from: earliest < today ? today : earliest, to: latest > end ? end : latest, end };
}

// ── D-18 / D-19 (commercial 2027, Κύμα 0) ──────────────────────────────────────────────────────────────────────────
/** Channex answers HTTP 200 with meta.warnings when some values were not applied: such a push is NOT sent. */
export function channexWarnings(ack) {
  const w = ack?.meta?.warnings ?? ack?.warnings;
  return Array.isArray(w) ? w : w && typeof w === "object" ? [w] : [];
}

/** D-19: read-back every 15 minutes (minute 5, 20, 35, 50), not once an hour. */
export const readbackDue = (minute) => minute % 15 === 5;

// Directive 2027 §3: commercial sales at least 365 days ahead. Both read-backs (availability, restrictions/rates) cover
// today … today+READBACK_HORIZON_DAYS, read in windows of READBACK_WINDOW_DAYS so no single API answer grows too large.
// lib/booking-gate-core.ts PROOF_HORIZON_DAYS must equal this (tests/booking-horizon-365.test.ts).
export const READBACK_HORIZON_DAYS = 400;
export const READBACK_WINDOW_DAYS = 100;
const plusDay = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
/** Consecutive, non-overlapping [from,to] windows (inclusive) covering from … from+horizon. */
export function readbackWindows(from, horizon = READBACK_HORIZON_DAYS, size = READBACK_WINDOW_DAYS) {
  const out = [];
  for (let start = 0; start <= horizon; start += size) out.push({ from: plusDay(from, start), to: plusDay(from, Math.min(start + size - 1, horizon)) });
  return out;
}

/** A stored restriction key (restrictionKey) back to its fields; 6 parts = with rate. */
export function parseRestrictionKey(key) {
  const p = String(key ?? "").split("|");
  if (p.length < 5) return null;
  const v = { min_stay_arrival: Number(p[0]), min_stay_through: Number(p[1]), stop_sell: p[2] === "true", closed_to_arrival: p[3] === "true", closed_to_departure: p[4] === "true" };
  if (p.length >= 6) v.rate = p[5];
  return v;
}

/**
 * Channex restrictions read (GET /restrictions?filter[restrictions]=…) → `${ratePlanId}|${date}` → fields.
 * Accepts the keyed form ({data:{ratePlanId:{date:{…}}}}) and the list form; anything else → null (never a «match»).
 */
export function parseRemoteRestrictions(body) {
  const out = {};
  const put = (plan, date, v) => { if (plan && /^\d{4}-\d{2}-\d{2}$/.test(String(date)) && v && typeof v === "object") out[`${plan}|${date}`] = v; };
  const d = body?.data;
  if (Array.isArray(d)) for (const x of d) { const a = x?.attributes ?? x; put(a?.rate_plan_id, a?.date, a); }
  else if (d && typeof d === "object") { for (const [plan, dates] of Object.entries(d)) if (dates && typeof dates === "object") for (const [date, v] of Object.entries(dates)) put(plan, date, v); }
  else return null;
  return out;
}

// Red team W0 L3: typed comparison — a value that is not a clean number/boolean (e.g. "", "abc", "yes") never matches.
const asNumber = (v) => (typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN);
const asBool = (v) => (v === true || v === "true" || v === 1 ? true : v === false || v === "false" || v === 0 ? false : null);
export const sameField = (f, a, b) => {
  if (f === "stop_sell" || f === "closed_to_arrival" || f === "closed_to_departure") { const x = asBool(a), y = asBool(b); return x !== null && x === y; }
  const x = asNumber(a), y = asNumber(b);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  return f === "rate" ? Math.round(x * 100) === Math.round(y * 100) : x === y;
};

/**
 * D-19: what the PMS last sent per rate plan/date vs what Channex holds. MATCHED only when every sent field was returned
 * and equal; a field Channex did not return makes the day NOT_RETURNED (not verified), never a match.
 */
export function compareRestrictions(expected, remote) {
  const counts = { MATCHED: 0, MISMATCHED: 0, NOT_RETURNED: 0 };
  const mismatches = [], notReturned = [];
  for (const e of expected) {
    const r = remote[`${e.ratePlanId}|${e.date}`];
    const fields = Object.keys(e.values);
    if (!r || fields.some((f) => r[f] === undefined || r[f] === null)) { counts.NOT_RETURNED++; notReturned.push({ ratePlanId: e.ratePlanId, date: e.date }); continue; }
    const wrong = fields.filter((f) => !sameField(f, e.values[f], r[f]));
    if (wrong.length) { counts.MISMATCHED++; mismatches.push({ ratePlanId: e.ratePlanId, date: e.date, fields: wrong.map((f) => ({ field: f, pms: e.values[f], channex: r[f] })) }); } else counts.MATCHED++;
  }
  return { counts, mismatches, notReturned, fullyReconciled: counts.MATCHED > 0 && counts.MISMATCHED === 0 && counts.NOT_RETURNED === 0 };
}

/**
 * Channex JSON:API lists (GET /room_types, /rate_plans). A rate plan's room type is in
 * relationships.room_type.data.id (docs.channex.io «Rate Plans Collection»); attributes.room_type_id is read only as a
 * fallback. Found on pms-test with Channex staging (8/12/2026): reading only attributes left every plan without a
 * room type, so no plan could be mapped.
 */
export function channexRoomTypeList(body) {
  return (Array.isArray(body?.data) ? body.data : []).map((x) => ({ id: String(x?.id ?? x?.attributes?.id ?? ""), title: String(x?.attributes?.title ?? ""), rooms: Number(x?.attributes?.count_of_rooms ?? 0) })).filter((x) => x.id);
}
export function channexRatePlanList(body) {
  return (Array.isArray(body?.data) ? body.data : []).map((x) => ({
    id: String(x?.id ?? x?.attributes?.id ?? ""),
    title: String(x?.attributes?.title ?? ""),
    roomTypeId: String(x?.relationships?.room_type?.data?.id ?? x?.attributes?.room_type_id ?? ""),
  })).filter((x) => x.id);
}
/** Lists default to 10 items in Channex; ask for one page of 100 (more than any hotel here has). */
export const CHANNEX_LIST_PAGE = "pagination[page]=1&pagination[limit]=100";
