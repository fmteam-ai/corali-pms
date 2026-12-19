// Owner 19/12/2026: a surcharge on one-night stays (e.g. +20%). The hotel switches it on / off in the PMS, sets the
// percentage, the period it applies to (arrival date; none = all year) and the room categories (none = all).
// Pure — the booking engine (lib/public-rate.ts publicAvailability) and the PMS page use the same rule.

export const ONE_NIGHT_MIN_PERCENT = 1;
export const ONE_NIGHT_MAX_PERCENT = 100;
export const ONE_NIGHT_DEFAULT_PERCENT = 20;

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** The room categories a rule names (stored as a JSON array of room types); [] = every category. */
export function surchargeRoomTypes(value) {
  let parsed = value;
  if (typeof value === "string") {
    try { parsed = JSON.parse(value || "[]"); } catch { return []; }
  }
  return Array.isArray(parsed) ? [...new Set(parsed.map((x) => String(x ?? "").trim()).filter(Boolean))] : [];
}

/** A valid stored percentage (1–100), else null — a broken row never changes a price. */
export function surchargePercent(value) {
  const n = Number(value);
  return Number.isInteger(n) && n >= ONE_NIGHT_MIN_PERCENT && n <= ONE_NIGHT_MAX_PERCENT ? n : null;
}

/** Whether one rule covers a one-night stay arriving on `checkIn` in a room of `roomType`. */
export function surchargeRuleApplies(rule, stay) {
  if (!rule || Number(rule.active ?? 1) !== 1) return false;
  if (Number(stay.nights) !== 1) return false;
  if (surchargePercent(rule.percent) === null) return false;
  const from = rule.starts_on ?? null, to = rule.ends_on ?? null;
  if (from !== null || to !== null) {
    // a period needs both dates (the PMS form and the API require it); a half-set period never applies
    if (!DATE.test(String(from)) || !DATE.test(String(to))) return false;
    if (stay.checkIn < from || stay.checkIn > to) return false;
  }
  const types = surchargeRoomTypes(rule.room_types);
  return !types.length || types.includes(String(stay.roomType));
}

/** The surcharge percentage for this stay: the highest of the rules that apply (they never add up); 0 = none. */
export function oneNightSurchargePercent(rules, stay) {
  let best = 0;
  for (const rule of rules ?? []) if (surchargeRuleApplies(rule, stay)) best = Math.max(best, surchargePercent(rule.percent));
  return best;
}

/** A price in cents with the surcharge added (rounded to the cent). */
export function withSurcharge(cents, percent) {
  const c = Number(cents) || 0, p = Number(percent) || 0;
  return p > 0 ? Math.round((c * (100 + p)) / 100) : c;
}
