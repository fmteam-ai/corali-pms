// Owner 26/12/2026: «Κλείσιμο κρατήσεων για περίοδο» — the hotel closes bookings for one or more periods (from – to,
// on / off each, optional message to the guest). Stored as booking_restrictions rows with stop_sell=1 and
// kind='closed_period': every path that already honours a stop sell (booking engine, checkout, guest date changes, the
// Channex restriction push) closes those nights. Pure — the booking engine, the PMS page and the tests use the same rule.
// `starts_on` is the first closed night and `ends_on` the last closed night (inclusive, like every booking restriction);
// the hotel reopens on the day after `ends_on` (an arrival that day is possible).

export const CLOSED_PERIOD_KIND = "closed_period";
export const CLOSED_MESSAGE_MAX = 500;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export function addDays(date, n) {
  return new Date(Date.parse(`${date}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}

/** A valid, switched-on closed period (a broken row never closes anything). */
export function isClosedPeriod(row) {
  if (!row || String(row.kind ?? "") !== CLOSED_PERIOD_KIND) return false;
  if (Number(row.active ?? 1) !== 1 || Number(row.stop_sell ?? 1) !== 1) return false;
  const from = String(row.starts_on ?? ""), to = String(row.ends_on ?? "");
  return DATE.test(from) && DATE.test(to) && to >= from;
}

/** Closed periods merged into continuous blocks (touching or overlapping periods form one block), sorted. */
export function closedBlocks(periods) {
  const list = (periods ?? []).filter(isClosedPeriod).map((p) => ({ from: String(p.starts_on), to: String(p.ends_on), message: String(p.guest_message ?? "").trim() })).sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0));
  const out = [];
  for (const p of list) {
    const last = out.at(-1);
    if (last && p.from <= addDays(last.to, 1)) {
      if (p.to > last.to) last.to = p.to;
      if (!last.message && p.message) last.message = p.message;
    } else out.push({ ...p });
  }
  return out;
}

/** The nights of a stay (check-in … the night before check-out) that fall in a closed period. */
export function closedNights(periods, checkIn, checkOut) {
  const blocks = closedBlocks(periods), out = [];
  if (!DATE.test(String(checkIn)) || !DATE.test(String(checkOut))) return out;
  for (let d = String(checkIn); d < String(checkOut); d = addDays(d, 1)) if (blocks.some((b) => b.from <= d && b.to >= d)) out.push(d);
  return out;
}

/**
 * Whether a stay touches a closed period, and what the guest is told: the closed block (from, to), the day the hotel
 * reopens (the day after the block's last night) and the hotel's message. null when every night is open.
 */
export function closedStay(periods, checkIn, checkOut) {
  const nights = closedNights(periods, checkIn, checkOut);
  if (!nights.length) return null;
  const block = closedBlocks(periods).find((b) => b.from <= nights[0] && b.to >= nights[0]);
  return { from: block.from, to: block.to, reopensOn: addDays(block.to, 1), message: block.message, nights: nights.length };
}

/**
 * The first stay of the same length, starting on or after `checkIn` (never before `today`), with no closed night.
 * Searches at most `horizonDays` ahead; null when none.
 */
export function firstOpenStay(periods, checkIn, nights, today, horizonDays = 800) {
  const n = Math.max(1, Math.trunc(Number(nights)) || 1);
  const blocks = closedBlocks(periods);
  let start = String(checkIn) < String(today ?? "") ? String(today) : String(checkIn);
  const limit = addDays(start, horizonDays);
  while (start <= limit) {
    const end = addDays(start, n);
    // the last closed block that has a night in [start, end)
    const hit = blocks.filter((b) => b.from < end && b.to >= start).at(-1);
    if (!hit) return { checkIn: start, checkOut: end };
    start = addDays(hit.to, 1);
  }
  return null;
}
