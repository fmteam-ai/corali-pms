// Owner request 26/12/2026: PMS → Έξυπνες κλειδαριές and the reservation's door code (Tuya, same connection as the
// presence sensors). The work itself is in scripts/door-code-worker.mjs (also run by the automation cron).
import { db } from "@/lib/db";
import { documentKey } from "@/lib/env";
import { decryptField, encryptField } from "@/lib/security/encryption";
import { sendEmail } from "@/lib/notifications/email";
import { STILL_OPENS_SQL, stillOpens, type LockEventView } from "@/lib/smart-locks-core";
import { cachedToken, tuyaCreds } from "../scripts/room-ac-worker.mjs";
import { normalizeLockSettings, zonedMs, type LockSettings, type LockState } from "../scripts/tuya-lock-core.mjs";
import { createTestCode, doorCodeLine, hotelTimes, importLockLogs, lockSettings, regenerateForBooking, runDoorCodes, syncLocks } from "../scripts/door-code-worker.mjs";

const DAY = 86_400_000;
/** Review 26/12/2026: day bounds in hotel time (Europe/Athens), not UTC. */
const athensToday = (ms = Date.now()) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Athens", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
const addDays = (date: string, n: number) => new Date(Date.parse(`${date.slice(0, 10)}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const dayStart = (date: string) => zonedMs(date.slice(0, 10), "00:00");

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
  // review 26/12/2026: codes already made stay valid when automatic codes are switched off (the page says so)
  const activeCodes = Number((await db().query(`SELECT count(*)::int n FROM door_codes WHERE owner_id=$1 AND purpose='booking' AND status='active'`, [ownerId])).rows[0]?.n ?? 0);
  const stale = await staleDoorCodes(ownerId);
  const times = await hotelTimes(db() as never, ownerId, settings);
  return {
    settings, times, tuya: Boolean(tuyaRow.rows[0] && Number(tuyaRow.rows[0].active)), activeCodes, stale,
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

export type DoorCodeRow = { id: number; mode: string; status: string; roomId: number | null; roomCode: string; validFrom: number | null; validTo: number | null; error: string; note: string; sentAt: number | null; stillOpens: boolean; hasClearCode: boolean; createdAt: number; manual: boolean; resendState: string; clearedAt: number | null; clearedBy: string };
/** An old code of ANOTHER booking (or a test) that still opens this booking's door during its stay. */
export type StaleCodeRow = { id: number; bookingId: number | null; reference: string; roomCode: string; mode: string; validTo: number; hasClearCode: boolean };

const codeRow = (c: Record<string, unknown>, now: number): DoorCodeRow => ({
  id: Number(c.id), mode: String(c.mode), status: String(c.status), roomId: c.room_id === null ? null : Number(c.room_id), roomCode: String(c.room_code ?? ""), validFrom: c.valid_from ? Number(c.valid_from) : null, validTo: c.valid_to ? Number(c.valid_to) : null,
  error: String(c.error), note: String(c.note), sentAt: c.sent_at ? Number(c.sent_at) : null, hasClearCode: Boolean(c.clear_code_encrypted), createdAt: Number(c.created_at),
  stillOpens: stillOpens({ mode: String(c.mode), status: String(c.status), valid_to: c.valid_to ? Number(c.valid_to) : null, cleared_at: c.cleared_at ? Number(c.cleared_at) : null }, now),
  manual: Number(c.manual) === 1, resendState: String(c.resend_state ?? ""), clearedAt: c.cleared_at ? Number(c.cleared_at) : null, clearedBy: String(c.cleared_by_name ?? ""),
});

/** The booking's door codes (no values), old codes that still open its door, and the entries of its room during the stay. */
export async function bookingDoorCodes(ownerId: string, bookingId: number) {
  const now = Date.now();
  const b = (await db().query(`SELECT id,room_id,check_in,check_out,status FROM bookings WHERE owner_id=$1 AND id=$2`, [ownerId, bookingId])).rows[0];
  if (!b) return null;
  const lock = b.room_id ? (await db().query(`SELECT device_id,enabled,online,state_json FROM smart_locks WHERE owner_id=$1 AND room_id=$2`, [ownerId, b.room_id])).rows[0] : null;
  const codes = (await db().query(`SELECT c.*,r.code room_code,s.display_name cleared_by_name FROM door_codes c LEFT JOIN rooms r ON r.owner_id=c.owner_id AND r.id=c.room_id
    LEFT JOIN pms_staff_users s ON s.owner_id=c.owner_id AND s.id=c.cleared_by WHERE c.owner_id=$1 AND c.booking_id=$2 AND c.status NOT IN ('pending','resolved') ORDER BY c.id DESC LIMIT 20`, [ownerId, bookingId])).rows;
  const ci = String(b.check_in).slice(0, 10), co = String(b.check_out).slice(0, 10);
  // the stay in hotel time: from 3 hours before the arrival day to the end of the departure day (Europe/Athens)
  const stayFrom = dayStart(ci) - 3 * 3_600_000, stayTo = dayStart(addDays(co, 1)) - 1;
  const events = (await db().query(`SELECT * FROM lock_events WHERE owner_id=$1 AND (booking_id=$2 OR (room_id=$3 AND happened_at BETWEEN $4 AND $5)) ORDER BY happened_at DESC LIMIT 100`,
    [ownerId, bookingId, b.room_id ?? -1, stayFrom, stayTo])).rows;
  // review 26/12/2026: an old code of another booking that still opens THIS room's door while this guest stays
  const stale = b.room_id && ["confirmed", "checked_in"].includes(String(b.status)) ? (await db().query(`SELECT c.id,c.booking_id,c.mode,c.valid_to,c.clear_code_encrypted,o.reference,r.code room_code FROM door_codes c
      LEFT JOIN bookings o ON o.owner_id=c.owner_id AND o.id=c.booking_id LEFT JOIN rooms r ON r.owner_id=c.owner_id AND r.id=c.room_id
     WHERE c.owner_id=$1 AND c.room_id=$2 AND c.booking_id IS DISTINCT FROM $3 AND ${STILL_OPENS_SQL} AND c.valid_to>$4 AND c.valid_to>$5 ORDER BY c.valid_to DESC LIMIT 10`,
    [ownerId, b.room_id, bookingId, now, dayStart(ci)])).rows : [];
  return {
    lock: lock ? { enabled: Number(lock.enabled) === 1, online: Number(lock.online) === 1, normallyOpen: parse<LockState | null>(lock.state_json, null)?.normallyOpen === true } : null,
    codes: codes.map((c) => codeRow(c, now)),
    staleOnRoom: stale.map((c): StaleCodeRow => ({ id: Number(c.id), bookingId: c.booking_id === null ? null : Number(c.booking_id), reference: String(c.reference ?? ""), roomCode: String(c.room_code ?? ""), mode: String(c.mode), validTo: Number(c.valid_to), hasClearCode: Boolean(c.clear_code_encrypted) })),
    events: events.map(eventView),
  };
}

/**
 * The code rows staff may act on from this booking's page: its own, or (clear code / «cleared» only) an old code of
 * another booking on the same room. Owner-scoped.
 */
async function reachableCode(ownerId: string, bookingId: number, codeId: number, sameRoom: boolean) {
  return (await db().query(`SELECT c.* FROM door_codes c WHERE c.owner_id=$1 AND c.id=$3 AND c.purpose='booking'
    AND (c.booking_id=$2 OR ($4::boolean AND c.room_id IS NOT NULL AND c.room_id=(SELECT room_id FROM bookings WHERE owner_id=$1 AND id=$2)))`, [ownerId, bookingId, codeId, sameRoom])).rows[0];
}
const opensStill = (r: Record<string, unknown>) => stillOpens({ mode: String(r.mode), status: String(r.status), valid_to: r.valid_to ? Number(r.valid_to) : null, cleared_at: r.cleared_at ? Number(r.cleared_at) : null }, Date.now());

/**
 * A code's value (staff with reservations.edit). Review 26/12/2026: only the ACTIVE code of the booking, or the «clear»
 * code of an old code that still opens the door (this booking's, or another booking's on the same room) — never the
 * value of a replaced / expired / failed code.
 */
export async function revealDoorCode(ownerId: string, bookingId: number, codeId: number, clear: boolean): Promise<string | null> {
  const r = await reachableCode(ownerId, bookingId, codeId, clear);
  if (!r || (clear ? !opensStill(r) : String(r.status) !== "active")) return null;
  const v = clear ? r.clear_code_encrypted : r.code_encrypted;
  if (!v) return null;
  try { return decryptField(String(v), documentKey()); } catch { return null; }
}

/**
 * «Καθαρίστηκε στην κλειδαριά»: staff typed the clear code on the lock (or deleted the code in the Smart Life app) —
 * recorded with who / when; the old code stops being shown as opening the door. bookingId null: from PMS → Έξυπνες
 * κλειδαριές (rooms.write), any of the owner's codes; else this booking's codes or another's on the same room.
 *
 * Review 26/12/2026 (2nd): an ONLINE code still «withdrawing» keeps that status — the cron goes on deleting it at Tuya
 * (retryWithdrawals) and it still counts toward the lock's ONLINE_CAP; only the warning is hidden (cleared_at / by).
 * From a reservation (reservations.edit) only while that booking is current — confirmed / checked in and not past
 * (hotel day); for a cancelled or past booking it takes rooms.write (`roomsWrite`).
 */
export async function markCodeCleared(ownerId: string, codeId: number, userId: number, bookingId: number | null, roomsWrite = bookingId === null): Promise<"" | "NOT_FOUND" | "FORBIDDEN"> {
  if (bookingId === null && !roomsWrite) return "FORBIDDEN";
  if (bookingId !== null && !roomsWrite) {
    const b = (await db().query(`SELECT status,check_out FROM bookings WHERE owner_id=$1 AND id=$2`, [ownerId, bookingId])).rows[0];
    if (!b) return "NOT_FOUND";
    if (!["confirmed", "checked_in"].includes(String(b.status)) || String(b.check_out).slice(0, 10) < athensToday()) return "FORBIDDEN";
  }
  const r = bookingId === null ? (await db().query(`SELECT * FROM door_codes WHERE owner_id=$1 AND id=$2 AND purpose='booking'`, [ownerId, codeId])).rows[0] : await reachableCode(ownerId, bookingId, codeId, true);
  if (!r || !opensStill(r)) return "NOT_FOUND";
  const now = Date.now();
  // status and note untouched: a «withdrawing» code stays withdrawing (retryWithdrawals reads its note)
  const u = await db().query(`UPDATE door_codes SET cleared_at=$3,cleared_by=$4,updated_at=$3 WHERE owner_id=$1 AND id=$2 AND cleared_at IS NULL`, [ownerId, codeId, now, userId]);
  return u.rowCount ? "" : "NOT_FOUND";
}

/** Old codes that still open a door (all rooms) — housekeeping and PMS → Έξυπνες κλειδαριές. No values. */
export async function staleDoorCodes(ownerId: string): Promise<StaleCodeRow[]> {
  const r = await db().query(`SELECT c.id,c.booking_id,c.mode,c.valid_to,c.clear_code_encrypted,o.reference,r.code room_code FROM door_codes c
      LEFT JOIN bookings o ON o.owner_id=c.owner_id AND o.id=c.booking_id LEFT JOIN rooms r ON r.owner_id=c.owner_id AND r.id=c.room_id
     WHERE c.owner_id=$1 AND ${STILL_OPENS_SQL} AND c.valid_to>$2 ORDER BY r.code,c.valid_to DESC LIMIT 50`, [ownerId, Date.now()]).catch(() => ({ rows: [] as Record<string, unknown>[] }));
  return r.rows.map((c) => ({ id: Number(c.id), bookingId: c.booking_id === null ? null : Number(c.booking_id), reference: String(c.reference ?? ""), roomCode: String(c.room_code ?? ""), mode: String(c.mode), validTo: Number(c.valid_to), hasClearCode: Boolean(c.clear_code_encrypted) }));
}

/** «Νέος κωδικός» / the scheduler step for one booking (after a change in the PMS). */
export async function regenerateDoorCode(ownerId: string, bookingId: number, userId: number) {
  const c = await ctx(ownerId);
  return regenerateForBooking({ pool: db() as never, owner: ownerId, tuya: c.tuya, getToken: c.getToken, seal: c.seal, unseal: c.unseal, sendEmail, bookingId, by: String(userId) });
}

export async function syncBookingDoorCode(ownerId: string, bookingId: number) {
  const c = await ctx(ownerId);
  return runDoorCodes({ pool: db() as never, owner: ownerId, tuya: c.tuya, getToken: c.getToken, seal: c.seal, unseal: c.unseal, sendEmail, bookingIds: [bookingId], by: "pms" });
}

/**
 * Review 26/12/2026: after a PMS / guest change is committed (move, room / date change, cancellation, check-out) the
 * booking's door code follows at once instead of at the next cron pass (≤ 5 minutes). Best effort: never awaited by
 * the change, never throws; the cron still does it if this fails.
 */
export function syncBookingDoorCodeSoon(ownerId: string, bookingId: number): void {
  void syncBookingDoorCode(ownerId, bookingId).catch(() => undefined);
}

/** The sentence for the guest (their language), for e-mail / WhatsApp / «Η κράτησή μου». */
export async function guestDoorCode(ownerId: string, bookingId: number, lang: string) {
  const c = await ctx(ownerId);
  return doorCodeLine({ pool: db() as never, owner: ownerId, bookingId, lang, unseal: c.unseal });
}

export async function markDoorCodeSent(ownerId: string, bookingId: number): Promise<void> {
  // (a new code waiting to be e-mailed again is not sent a second time once staff sent it themselves)
  await db().query(`UPDATE door_codes SET sent_at=$3,resend_state=CASE WHEN resend_state IN ('pending','failed','no_email','skipped') THEN 'sent' ELSE resend_state END
    WHERE owner_id=$1 AND booking_id=$2 AND purpose='booking' AND status='active'`, [ownerId, bookingId, Date.now()]);
}

/** «Η κράτησή μου»: the code while the stay is near (from the day before arrival), when the setting allows. */
export async function portalDoorCode(ownerId: string, b: Record<string, unknown>, lang: string) {
  const s = await lockSettings(db() as never, ownerId);
  if (!s.showInPortal || !["confirmed", "checked_in"].includes(String(b.status))) return null;
  const dayBefore = dayStart(addDays(String(b.check_in), -1)); // midnight hotel time, the day before arrival
  if (Date.now() < dayBefore) return null;
  return guestDoorCode(ownerId, Number(b.id), lang);
}

/** Housekeeping: today's lock records per room (entries with who / method, locking, estimated exit). */
export async function todayRoomEntries(ownerId: string): Promise<Array<LockEventView & { roomCode: string }>> {
  const since = dayStart(athensToday()); // since midnight hotel time
  const r = await db().query(`SELECT e.*,r.code room_code FROM lock_events e JOIN rooms r ON r.owner_id=e.owner_id AND r.id=e.room_id WHERE e.owner_id=$1 AND e.happened_at>$2 ORDER BY r.code,e.happened_at DESC LIMIT 200`, [ownerId, since]).catch(() => ({ rows: [] as Record<string, unknown>[] }));
  return r.rows.map((x) => ({ ...eventView(x), roomCode: String(x.room_code) }));
}
