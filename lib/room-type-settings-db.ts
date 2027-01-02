// Owner 02/01/2027: PMS → Δωμάτια → Τύποι δωματίων — each room type (rooms.room_type) with the rooms it has, one price
// per night for all of them and how many are sold online (scripts/room-type-inventory-core.mjs is the rule).
import type { PoolClient } from "pg";
import { loadTypeInventory } from "../scripts/room-type-inventory-core.mjs";

type Queryable = Pick<PoolClient, "query">;

export type RoomTypeRow = {
  roomType: string;
  guestName: string;
  rooms: { code: string; baseCents: number }[];
  roomCount: number;
  baseRateCents: number | null;
  onlineLimit: number | null;
  periods: { startsOn: string; endsOn: string; onlineLimit: number }[];
  /** [lowest, highest] of the rooms' own prices when they differ (then the type price makes them equal). */
  roomPriceSpread: [number, number] | null;
};

/** Every room type with active rooms, in booking-page order (category display order, then type name). */
export async function roomTypeOverview(client: Queryable, ownerId: string, lang: "el" | "en" = "el"): Promise<RoomTypeRow[]> {
  const [rooms, inv] = await Promise.all([
    client.query(`SELECT r.code,r.room_type,r.base_rate_cents,COALESCE(NULLIF(CASE WHEN $2='en' THEN c.name_en ELSE c.name_el END,''),NULLIF(c.name_el,''),NULLIF(c.name_en,''),'') AS guest_name,COALESCE(c.display_order,999) AS ord
      FROM rooms r LEFT JOIN room_categories c ON c.id=r.category_id AND c.owner_id=r.owner_id WHERE r.owner_id=$1 AND r.active=1 ORDER BY COALESCE(c.display_order,999),r.room_type,r.code`, [ownerId, lang]),
    loadTypeInventory((sql, params) => client.query(sql, params), ownerId),
  ]);
  const byType = new Map<string, RoomTypeRow>();
  for (const r of rooms.rows) {
    const type = String(r.room_type);
    const row = byType.get(type) ?? { roomType: type, guestName: "", rooms: [], roomCount: 0, baseRateCents: inv.types[type]?.baseCents ?? null, onlineLimit: inv.types[type]?.limit ?? null, periods: inv.periods.filter((p) => p.roomType === type).map((p) => ({ startsOn: p.startsOn, endsOn: p.endsOn, onlineLimit: p.limit })), roomPriceSpread: null };
    if (!row.guestName && r.guest_name) row.guestName = String(r.guest_name);
    row.rooms.push({ code: String(r.code), baseCents: Number(r.base_rate_cents) || 0 });
    row.roomCount = row.rooms.length;
    byType.set(type, row);
  }
  for (const row of byType.values()) {
    const top = Math.max(0, ...row.rooms.map((x) => x.baseCents));
    const prices = row.rooms.map((x) => (x.baseCents > 0 ? x.baseCents : top));
    const lo = Math.min(...prices), hi = Math.max(...prices);
    row.roomPriceSpread = lo === hi ? null : [lo, hi];
  }
  return [...byType.values()];
}

/** Active rooms of a type (the «Διαθέσιμα online» maximum). */
export async function activeRoomCount(client: Queryable, ownerId: string, roomType: string): Promise<number> {
  return Number((await client.query(`SELECT count(*)::int AS n FROM rooms WHERE owner_id=$1 AND room_type=$2 AND active=1`, [ownerId, roomType])).rows[0]?.n ?? 0);
}

/** Save one type's settings and replace its periods (call inside a transaction). */
export async function saveRoomTypeSettings(client: Queryable, ownerId: string, roomType: string, value: { baseRateCents: number | null; onlineLimit: number | null; periods: { startsOn: string; endsOn: string; onlineLimit: number }[] }, userId: number | null): Promise<void> {
  const now = Date.now();
  await client.query(`INSERT INTO room_type_settings(owner_id,room_type,base_rate_cents,online_limit,updated_by,updated_at) VALUES($1,$2,$3,$4,$5,$6)
    ON CONFLICT(owner_id,room_type) DO UPDATE SET base_rate_cents=EXCLUDED.base_rate_cents,online_limit=EXCLUDED.online_limit,updated_by=EXCLUDED.updated_by,updated_at=EXCLUDED.updated_at`,
  [ownerId, roomType, value.baseRateCents, value.onlineLimit, userId, now]);
  await client.query(`DELETE FROM room_type_limits WHERE owner_id=$1 AND room_type=$2`, [ownerId, roomType]);
  for (const p of value.periods) await client.query(`INSERT INTO room_type_limits(owner_id,room_type,starts_on,ends_on,online_limit,created_by,created_at) VALUES($1,$2,$3,$4,$5,$6,$7)`, [ownerId, roomType, p.startsOn, p.endsOn, p.onlineLimit, userId, now]);
}

/** Before-snapshot for the audit log. */
export async function roomTypeSnapshot(client: Queryable, ownerId: string, roomType: string) {
  const inv = await loadTypeInventory((sql, params) => client.query(sql, params), ownerId);
  return { roomType, baseRateCents: inv.types[roomType]?.baseCents ?? null, onlineLimit: inv.types[roomType]?.limit ?? null, periods: inv.periods.filter((p) => p.roomType === roomType).map((p) => ({ startsOn: p.startsOn, endsOn: p.endsOn, onlineLimit: p.limit })) };
}
