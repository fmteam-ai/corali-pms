// Owner 17/12/2026: the ONE rule for "which guest is in this room now" on every TV path (screen, requests, in-stay
// answers, messages to rooms, the staff room picker): a CHECKED-IN stay, the departing guest until check-out time
// (currentStay). A confirmed booking that has not arrived is nobody yet. A leaf module (no @/ imports, no db) so the
// screen, the requests and the messages share it without an import cycle, and tests run it on PGlite.
import { normalizeTvSettings, requestStay, type TvSettings, type TvStay } from "./tv-core.ts";

type Querier = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }> };
export type RoomStay = TvStay & { id: number | string };

/** The hotel's clock (Europe/Athens), HH:MM. */
export const hotelTime = (now = new Date()) => new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Athens", hour: "2-digit", minute: "2-digit", hour12: false }).format(now);

/** The TV settings of a hotel (defaults when missing or unreadable). */
export async function tvSettingsWith(q: Querier, ownerId: string): Promise<TvSettings> {
  const r = await q.query(`SELECT settings_json FROM tv_settings WHERE owner_id=$1`, [ownerId]);
  let raw: unknown = null;
  try { raw = r.rows[0] ? JSON.parse(String(r.rows[0].settings_json)) : null; } catch { raw = null; }
  return normalizeTvSettings(raw);
}

/** The checked-in stays of a room around today (what currentStay chooses from). */
export async function roomStays(q: Querier, ownerId: string, roomId: number, today: string): Promise<RoomStay[]> {
  return (await q.query(
    `SELECT id,reference,guest_name,guest_language,guest_country,check_in,check_out,status,adults,children FROM bookings WHERE owner_id=$1 AND room_id=$2 AND status='checked_in' AND check_in<=$3 AND check_out>=$3 ORDER BY check_in`,
    [ownerId, roomId, today],
  )).rows as unknown as RoomStay[];
}

/** The guest the room's TV shows now, or null (idle room). */
export async function roomStay(q: Querier, ownerId: string, roomId: number, today: string, nowTime = hotelTime(), checkOutTime?: string): Promise<RoomStay | null> {
  const co = checkOutTime ?? (await tvSettingsWith(q, ownerId)).checkOutTime;
  return requestStay(await roomStays(q, ownerId, roomId, today), today, nowTime, co);
}
