// T26 «one price everywhere» (owner test 02/01/2027): the PMS price overview must show the base price the booking
// engine charges (lib/public-rate.ts). There a room with no base price (0 €) takes the highest base price of its
// room type, and a room type sells at the price of its first free room, rooms ordered by category display order, then code.

const order = (r) => (Number.isFinite(Number(r.displayOrder)) && r.displayOrder !== null && r.displayOrder !== undefined ? Number(r.displayOrder) : 999);
const typeRooms = (rooms, type) => rooms.filter((r) => r.roomType === type).slice().sort((a, b) => order(a) - order(b) || String(a.code).localeCompare(String(b.code)));

/** Base price (cents) a guest pays for one room (`code`) or, without a code, for the room type's first room. */
export function effectiveRoomBase(rooms, type, code = null) {
  const list = typeRooms(rooms, type);
  if (!list.length) return 0;
  const top = Math.max(0, ...list.map((r) => Number(r.baseCents) || 0));
  const room = code ? list.find((r) => r.code === code) ?? list[0] : list[0];
  return Number(room.baseCents) > 0 ? Number(room.baseCents) : top;
}

/** [lowest, highest] effective base price when the rooms of a type sell at different prices, else null. */
export function baseSpread(rooms, type) {
  const prices = typeRooms(rooms, type).map((r) => effectiveRoomBase(rooms, type, r.code));
  if (!prices.length) return null;
  const lo = Math.min(...prices), hi = Math.max(...prices);
  return lo === hi ? null : [lo, hi];
}

/** Name the guest sees on the booking page for this room type (its category name), or "" when none is set. */
export function guestNameOf(rooms, type) {
  return String(typeRooms(rooms, type).find((r) => r.guestName)?.guestName ?? "");
}
