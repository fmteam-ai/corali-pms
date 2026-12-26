// Owner request 26/12/2026: PMS → Έξυπνες κλειδαριές and the reservation's door code (Tuya, same connection as the
// presence sensors). The work itself is in scripts/door-code-worker.mjs (also run by the automation cron).
import { db } from "@/lib/db";
import { documentKey } from "@/lib/env";
import { decryptField, encryptField } from "@/lib/security/encryption";
import { stillOpens, type LockEventView } from "@/lib/smart-locks-core";
import { cachedToken, tuyaCreds } from "../scripts/room-ac-worker.mjs";
import { normalizeLockSettings, type LockSettings, type LockState } from "../scripts/tuya-lock-core.mjs";
import { createTestCode, doorCodeLine, hotelTimes, importLockLogs, lockSettings, regenerateForBooking, runDoorCodes, syncLocks } from "../scripts/door-code-worker.mjs";

const parse = <T,>(v: unknown, d: T): T => { try { return (JSON.parse(String(v)) as T) ?? d; } catch { return d; } };

/** Tuya credentials and a token getter (null when Tuya is not set up in PMS → Συνδέσεις). */
async function ctx(ownerId: string) {
  const key = documentKey();
  const unseal = (v: string) => decryptField(v, key), seal = (v: string) => encryptField(v, key);
  const tuya = await tuyaCreds(db(), ownerId, unseal);
  return { tuya, seal, unseal, getToken: async () => (tuya ? cachedToken(db(), ownerId, tuya, seal, unseal) : Promise.reject(Error("TUYA_NOT_SET_UP"))) };
}
const dropToken = (ownerId: string) => db().query(`DELETE FROM provider_tokens WHERE owner_id=$1 AND provider_key='tuya'`, [ownerId]);

export type LockView = { deviceId: string; name: string; category: string; roomId: number | null; enabled: boolean; online: boolean; battery: number | null; batteryState: string | null; dpCodes: string[]; state: LockState | null; syncedAt: number | null; logsSyncedAt: number | null; error: string };

function eventView(r: Record<string, unknown>): LockEventView {
  return { id: Number(r.id), kind: String(r.kind), at: Number(r.happened_at), approx: Number(r.approx) === 1, method: String(r.method ?? ""), who: String(r.who ?? ""), bookingId: r.booking_id === null || r.booking_id === undefined ? null : Number(r.booking_id), exitAt: r.exit_estimated_at ? Number(r.exit_estimated_at) : null, roomId: r.room_id === null || r.room_id === undefined ? null : Number(r.room_id) };
}

/** Everything the «Έξυπνες κλειδαριές» page shows (no code values). */
export async function smartLocksView(ownerId: string) {
  const settings = await lockSettings(db() as never, ownerId);
  const [locks, rooms, events, idents, staff, tests, tuyaRow] = await Promise.all([
    db().query(`SELECT * FROM smart_locks WHERE owner_id=$1 ORDER BY room_id NULLS LAST, name`, [ownerId]),
    db().query(`SELECT id,code FROM rooms WHERE owner_id=$1 AND active=1 ORDER BY code`, [ownerId]),
    db().query(`SELECT * FROM lock_events WHERE owner_id=$1 AND happened_at>$2 ORDER BY happened_at DESC LIMIT 300`, [ownerId, Date.now() - 14 * 86_400_000]),
    db().query(`SELECT device_id,unlock_family,unlock_id,label,staff_user_id FROM lock_identities WHERE owner_id=$1 ORDER BY device_id,unlock_family,unlock_id`, [ownerId]),
    db().query(`SELECT id,display_name FROM pms_staff_users WHERE owner_id=$1 AND active=1 ORDER BY display_name`, [ownerId]),
    db().query(`SELECT id,device_id,mode,status,stay_key,valid_from,valid_to,error,note,created_at FROM door_codes WHERE owner_id=$1 AND purpose='test' ORDER BY id DESC LIMIT 10`, [ownerId]),
    db().query(`SELECT active FROM provider_connections WHERE owner_id=$1 AND provider_key='tuya'`, [ownerId]),
  ]);
  const times = await hotelTimes(db() as never, ownerId, settings);
  return {
    settings, times, tuya: Boolean(tuyaRow.rows[0] && Number(tuyaRow.rows[0].active)),
    rooms: rooms.rows.map((r) => ({ id: Number(r.id), code: String(r.code) })),
    locks: locks.rows.map((l): LockView => ({ deviceId: String(l.device_id), name: String(l.name), category: String(l.category), roomId: l.room_id === null ? null : Number(l.room_id), enabled: Number(l.enabled) === 1, online: Number(l.online) === 1,
      battery: l.battery === null ? null : Number(l.battery), batteryState: l.battery_state ? String(l.battery_state) : null, dpCodes: parse<string[]>(l.dp_codes, []), state: parse<LockState | null>(l.state_json, null),
      syncedAt: l.synced_at ? Number(l.synced_at) : null, logsSyncedAt: l.logs_synced_at ? Number(l.logs_synced_at) : null, error: String(l.error ?? "") })),
    events: events.rows.map(eventView),
    identities: idents.rows.map((r) => ({ deviceId: String(r.device_id), unlockFamily: String(r.unlock_family), unlockId: String(r.unlock_id), label: String(r.label), staffUserId: r.staff_user_id ? Number(r.staff_user_id) : null })),
    staff: staff.rows.map((s) => ({ id: Number(s.id), name: String(s.display_name) })),
    tests: tests.rows.map((c) => ({ id: Number(c.id), deviceId: String(c.device_id), mode: String(c.mode), status: String(c.status), kind: String(c.stay_key || "now"), from: c.valid_from ? Number(c.valid_from) : null, to: c.valid_to ? Number(c.valid_to) : null, error: String(c.error), note: String(c.note), createdAt: Number(c.created_at) })),
  };
}

export async function saveLockSettings(ownerId: string, userId: number, raw: unknown): Promise<LockSettings> {
  const s = normalizeLockSettings(raw);
  await db().query(`INSERT INTO smart_lock_settings(owner_id,settings_json,updated_by,updated_at) VALUES($1,$2,$3,$4) ON CONFLICT(owner_id) DO UPDATE SET settings_json=$2,updated_by=$3,updated_at=$4`, [ownerId, JSON.stringify(s), userId, Date.now()]);
  return s;
}

/** Lock ↔ room and on / off. A room has one lock; assigning a lock to a room frees it from any other lock. */
export async function setLock(ownerId: string, deviceId: string, roomId: number | null, enabled: boolean): Promise<string> {
  if (roomId !== null && !(await db().query(`SELECT 1 FROM rooms WHERE owner_id=$1 AND id=$2`, [ownerId, roomId])).rowCount) return "NO_ROOM";
  if (roomId !== null) await db().query(`UPDATE smart_locks SET room_id=NULL,enabled=0 WHERE owner_id=$1 AND room_id=$2 AND device_id<>$3`, [ownerId, roomId, deviceId]);
  const r = await db().query(`UPDATE smart_locks SET room_id=$3,enabled=$4,updated_at=$5 WHERE owner_id=$1 AND device_id=$2`, [ownerId, deviceId, roomId, roomId !== null && enabled ? 1 : 0, Date.now()]);
  return r.rowCount ? "" : "NOT_FOUND";
}

/** Read the locks from Tuya (and add one by its device id); then the open logs and lock state. */
export async function refreshLocks(ownerId: string, addDeviceId: string | null = null): Promise<string> {
  const c = await ctx(ownerId);
  if (!c.tuya) return "TUYA_NOT_SET_UP";
  const s = await syncLocks({ pool: db() as never, owner: ownerId, tuya: c.tuya, getToken: c.getToken, addDeviceId });
  if (s.error && /TUYA_1010|token/i.test(s.error)) await dropToken(ownerId);
  if (addDeviceId && !(await db().query(`SELECT 1 FROM smart_locks WHERE owner_id=$1 AND device_id=$2`, [ownerId, addDeviceId])).rowCount) return s.error || "NOT_FOUND";
  await importLockLogs({ pool: db() as never, owner: ownerId, tuya: c.tuya, getToken: c.getToken });
  return "";
}

export async function setIdentity(ownerId: string, x: { deviceId: string; unlockFamily: string; unlockId: string; label: string; staffUserId: number | null }): Promise<void> {
  if (!x.label && !x.staffUserId) { await db().query(`DELETE FROM lock_identities WHERE owner_id=$1 AND device_id=$2 AND unlock_family=$3 AND unlock_id=$4`, [ownerId, x.deviceId, x.unlockFamily, x.unlockId]); return; }
  const label = x.label || String((await db().query(`SELECT display_name FROM pms_staff_users WHERE owner_id=$1 AND id=$2`, [ownerId, x.staffUserId])).rows[0]?.display_name ?? "");
  await db().query(`INSERT INTO lock_identities(owner_id,device_id,unlock_family,unlock_id,label,staff_user_id,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7)
    ON CONFLICT(owner_id,device_id,unlock_family,unlock_id) DO UPDATE SET label=$5,staff_user_id=$6,updated_at=$7`, [ownerId, x.deviceId, x.unlockFamily, x.unlockId, label, x.staffUserId, Date.now()]);
  // entries already imported take the name too
  await db().query(`UPDATE lock_events SET who=$5,staff_user_id=$6 WHERE owner_id=$1 AND device_id=$2 AND kind='entry' AND unlock_id=$4 AND booking_id IS NULL AND
    (CASE WHEN method IN ('temp_code','offline_code') THEN 'code' ELSE method END)=$3`, [ownerId, x.deviceId, x.unlockFamily, x.unlockId, label, x.staffUserId]);
}

/** «Δοκιμαστικός κωδικός»: the code is returned once to the person who asked (rooms.write), never stored in clear. */
export async function testCode(ownerId: string, userId: number, deviceId: string, kind: "now" | "future") {
  const c = await ctx(ownerId);
  return createTestCode({ pool: db() as never, owner: ownerId, tuya: c.tuya, getToken: c.getToken, seal: c.seal, deviceId, kind, by: String(userId) });
}

// ---------- reservation ----------

export type DoorCodeRow = { id: number; mode: string; status: string; roomId: number | null; validFrom: number | null; validTo: number | null; error: string; note: string; sentAt: number | null; stillOpens: boolean; hasClearCode: boolean; createdAt: number };

/** The booking's door codes (no values) and the entries of its room during the stay. */
export async function bookingDoorCodes(ownerId: string, bookingId: number) {
  const now = Date.now();
  const b = (await db().query(`SELECT id,room_id,check_in,check_out,status FROM bookings WHERE owner_id=$1 AND id=$2`, [ownerId, bookingId])).rows[0];
  if (!b) return null;
  const lock = b.room_id ? (await db().query(`SELECT device_id,enabled,online,state_json FROM smart_locks WHERE owner_id=$1 AND room_id=$2`, [ownerId, b.room_id])).rows[0] : null;
  const codes = (await db().query(`SELECT * FROM door_codes WHERE owner_id=$1 AND booking_id=$2 ORDER BY id DESC LIMIT 20`, [ownerId, bookingId])).rows;
  const events = (await db().query(`SELECT * FROM lock_events WHERE owner_id=$1 AND (booking_id=$2 OR (room_id=$3 AND happened_at BETWEEN $4 AND $5)) ORDER BY happened_at DESC LIMIT 100`,
    [ownerId, bookingId, b.room_id ?? -1, Date.parse(`${String(b.check_in).slice(0, 10)}T00:00:00Z`) - 3 * 3_600_000, Date.parse(`${String(b.check_out).slice(0, 10)}T23:59:59Z`)])).rows;
  return {
    lock: lock ? { enabled: Number(lock.enabled) === 1, online: Number(lock.online) === 1, normallyOpen: parse<LockState | null>(lock.state_json, null)?.normallyOpen === true } : null,
    codes: codes.map((c): DoorCodeRow => ({ id: Number(c.id), mode: String(c.mode), status: String(c.status), roomId: c.room_id === null ? null : Number(c.room_id), validFrom: c.valid_from ? Number(c.valid_from) : null, validTo: c.valid_to ? Number(c.valid_to) : null,
      error: String(c.error), note: String(c.note), sentAt: c.sent_at ? Number(c.sent_at) : null, stillOpens: stillOpens({ mode: String(c.mode), status: String(c.status), valid_to: c.valid_to ? Number(c.valid_to) : null }, now), hasClearCode: Boolean(c.clear_code_encrypted), createdAt: Number(c.created_at) })),
    events: events.map(eventView),
  };
}

/** A code's value (staff with reservations.edit): the active code, or the «clear» code of an offline one. */
export async function revealDoorCode(ownerId: string, bookingId: number, codeId: number, clear: boolean): Promise<string | null> {
  const r = (await db().query(`SELECT code_encrypted,clear_code_encrypted FROM door_codes WHERE owner_id=$1 AND booking_id=$2 AND id=$3`, [ownerId, bookingId, codeId])).rows[0];
  const v = clear ? r?.clear_code_encrypted : r?.code_encrypted;
  if (!v) return null;
  try { return decryptField(String(v), documentKey()); } catch { return null; }
}

/** «Νέος κωδικός» / the scheduler step for one booking (after a change in the PMS). */
export async function regenerateDoorCode(ownerId: string, bookingId: number, userId: number) {
  const c = await ctx(ownerId);
  return regenerateForBooking({ pool: db() as never, owner: ownerId, tuya: c.tuya, getToken: c.getToken, seal: c.seal, bookingId, by: String(userId) });
}

export async function syncBookingDoorCode(ownerId: string, bookingId: number) {
  const c = await ctx(ownerId);
  return runDoorCodes({ pool: db() as never, owner: ownerId, tuya: c.tuya, getToken: c.getToken, seal: c.seal, bookingIds: [bookingId], by: "pms" });
}

/** The sentence for the guest (their language), for e-mail / WhatsApp / «Η κράτησή μου». */
export async function guestDoorCode(ownerId: string, bookingId: number, lang: string) {
  const c = await ctx(ownerId);
  return doorCodeLine({ pool: db() as never, owner: ownerId, bookingId, lang, unseal: c.unseal });
}

export async function markDoorCodeSent(ownerId: string, bookingId: number): Promise<void> {
  await db().query(`UPDATE door_codes SET sent_at=$3 WHERE owner_id=$1 AND booking_id=$2 AND purpose='booking' AND status='active'`, [ownerId, bookingId, Date.now()]);
}

/** «Η κράτησή μου»: the code while the stay is near (from the day before arrival), when the setting allows. */
export async function portalDoorCode(ownerId: string, b: Record<string, unknown>, lang: string) {
  const s = await lockSettings(db() as never, ownerId);
  if (!s.showInPortal || !["confirmed", "checked_in"].includes(String(b.status))) return null;
  const dayBefore = Date.parse(`${String(b.check_in).slice(0, 10)}T00:00:00Z`) - 86_400_000;
  if (Date.now() < dayBefore) return null;
  return guestDoorCode(ownerId, Number(b.id), lang);
}

/** Housekeeping: today's lock records per room (entries with who / method, locking, estimated exit). */
export async function todayRoomEntries(ownerId: string): Promise<Array<LockEventView & { roomCode: string }>> {
  const since = Date.now() - 24 * 3_600_000;
  const r = await db().query(`SELECT e.*,r.code room_code FROM lock_events e JOIN rooms r ON r.owner_id=e.owner_id AND r.id=e.room_id WHERE e.owner_id=$1 AND e.happened_at>$2 ORDER BY r.code,e.happened_at DESC LIMIT 200`, [ownerId, since]).catch(() => ({ rows: [] as Record<string, unknown>[] }));
  return r.rows.map((x) => ({ ...eventView(x), roomCode: String(x.room_code) }));
}
