// Party rule of the booking engine, shared by the search form, the public quote and checkout (alias-free so tests and
// the client bundle can import it). Every room of a multi-room booking becomes its own reservation and needs at least
// one adult: more rooms than adults (e.g. 1 adult / 2 rooms) is refused everywhere with the same rule. The guest's
// message is CHECKOUT_ERROR_TEXT[lang].roomsExceedAdults (lib/booking-errors-core.ts).

export const ROOMS_EXCEED_ADULTS = "ROOMS_EXCEED_ADULTS";

/** Most rooms the form offers for this many adults (never more rooms than adults, and at most `limit`). */
export function maxRoomsFor(adults: number, limit: number): number {
  const a = Math.trunc(Number(adults) || 0);
  return Math.max(1, Math.min(Math.trunc(limit), a));
}

/** True when the party cannot be split so that every room has an adult. */
export function roomsExceedAdults(adults: number, rooms: number): boolean {
  return Math.trunc(Number(rooms) || 0) > Math.trunc(Number(adults) || 0);
}
