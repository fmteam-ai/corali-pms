// Owner request 26/12/2026: Tuya smart lock door codes per booking — offline / online paths with a fake Tuya API,
// regeneration on change, no code for cancelled bookings, revoke for online, encryption at rest, no code in
// audit / logs, open logs and lock state, identities, estimated exit.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createCipheriv, createDecipheriv } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import {
  LOCK_API, decryptTicketKey, doorCodePlan, encryptLockPassword, lockFromDevice, lockStateFrom, methodOf, newPin, normalizeLockSettings,
  offlineWindow, parseOpenLogs, stateEvents, stayWindow, zonedMs,
} from "../scripts/tuya-lock-core.mjs";
import { createTestCode, doorCodeForMessage, importLockLogs, regenerateForBooking, runDoorCodes, syncLocks, withDoorCode } from "../scripts/door-code-worker.mjs";
import { encryptField, decryptField } from "../lib/security/encryption.ts";
import { can } from "../lib/security/permissions.ts";



const o = "hotel-corali", H = 3_600_000, DAY = 86_400_000;
const SECRET = "0123456789abcdef0123456789abcdef"; // 32-char Access Secret (fake)
const tuya = { host: "https://tuya.test", accessId: "accessid123", secret: SECRET };
const KEY = "doc-key-for-tests";
const seal = (v: string) => encryptField(v, KEY), unseal = (v: string) => decryptField(v, KEY);
type Row = Record<string, unknown>;

async function fresh() {
  const db = new PGlite();
  await db.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const query = async (sql: string, params: unknown[] = []) => { const r = await db.query<Row>(sql, params); return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length }; };
  let chain: Promise<void> = Promise.resolve();
  const connect = async () => { let release!: () => void; const prev = chain; chain = new Promise<void>((r) => { release = r; }); await prev; return { query, release }; };
  return { db, pool: { query, connect } };
}

/** Fake Tuya Cloud: records every call; answers by path. */
function fakeTuya(opts: { online?: boolean; failOnline?: boolean; failV11?: boolean; logs?: unknown[]; devices?: unknown[]; status?: unknown[] } = {}) {
  const calls: { method: string; path: string; body: Record<string, unknown> | null; headers: Record<string, string> }[] = [];
  const ticketKeyPlain = "fedcba9876543210"; // 16 chars → AES-128
  const c = createCipheriv("aes-256-ecb", Buffer.from(SECRET), null);
  const ticketKey = Buffer.concat([c.update(ticketKeyPlain, "utf8"), c.final()]).toString("hex").toUpperCase();
  let pid = 100, off = 500;
  const fetchFn = (async (url: string, init: RequestInit) => {
    const path = url.replace(tuya.host, ""), method = String(init.method), body = init.body ? JSON.parse(String(init.body)) : null;
    calls.push({ method, path, body, headers: init.headers as Record<string, string> });
    const ok = (result: unknown) => new Response(JSON.stringify({ success: true, result, t: Date.now() }), { status: 200 });
    const fail = (code: number, msg: string) => new Response(JSON.stringify({ success: false, code, msg }), { status: 200 });
    if (path.startsWith("/v1.0/iot-01/associated-users/devices")) return ok({ devices: opts.devices ?? [], has_more: false });
    if (/^\/v1\.0\/devices\/[^/]+$/.test(path)) return ok({ id: path.split("/")[3], name: "Lock", category: "jtmspro", online: opts.online ?? false, status: opts.status ?? [] });
    if (path.endsWith("/door-lock/password-ticket")) return opts.failOnline ? fail(2001, "device is offline") : ok({ ticket_id: "TICKET1", ticket_key: ticketKey, expire_time: 300 });
    if (path.endsWith("/door-lock/temp-password")) {
      const pin = (() => { const d = createDecipheriv("aes-128-ecb", Buffer.from(ticketKeyPlain), null); return Buffer.concat([d.update(Buffer.from(String(body.password), "hex")), d.final()]).toString("utf8"); })();
      if (!/^\d{6}$/.test(pin)) return fail(1109, "bad password");
      return ok({ id: ++pid });
    }
    if (/\/door-lock\/temp-passwords\/\d+$/.test(path) && method === "DELETE") return ok(true);
    if (path.startsWith("/v1.1/") && path.endsWith("/offline-temp-password")) {
      if (opts.failV11) return fail(1106, "not support");
      if (body.type === "clear_one") return ok({ offline_temp_password: "7777000011", offline_temp_password_id: String(++off) });
      return ok({ offline_temp_password: `0282${String(++off).padStart(6, "0")}`, offline_temp_password_id: String(off), effective_time: body.effective_time, invalid_time: body.invalid_time, offline_temp_password_name: body.name });
    }
    if (path.startsWith("/v1.0/") && path.endsWith("/offline-temp-password")) return ok({ offline_temp_password: "9988776655" });
    if (path.includes("/door-lock/open-logs")) return ok({ total: (opts.logs ?? []).length, logs: opts.logs ?? [] });
    return fail(404, `unexpected ${method} ${path}`);
  }) as unknown as typeof fetch;
  return { fetchFn, calls };
}

const base = (pool: unknown, fetchFn: typeof fetch, now: number) => ({ pool: pool as never, owner: o, tuya, getToken: async () => "tok", fetchFn, seal, now });

async function seed(db: PGlite, { online = false, enabled = true, settings = { enabled: true, leadDays: 7 } } = {}) {
  await db.query(`INSERT INTO rooms(id,owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES(1,$1,'101','d',2,1,1,'clean'),(2,$1,'102','d',2,1,1,'clean')`, [o]);
  await db.query(`INSERT INTO smart_locks(owner_id,device_id,room_id,name,category,enabled,online,updated_at) VALUES($1,'lockdev101',1,'Door 101','jtmspro',$2,$3,1),($1,'lockdev102',2,'Door 102','jtmspro',1,$3,1)`, [o, enabled ? 1 : 0, online ? 1 : 0]);
  await db.query(`INSERT INTO smart_lock_settings(owner_id,settings_json,updated_at) VALUES($1,$2,1)`, [o, JSON.stringify(settings)]);
  await db.query(`INSERT INTO tv_settings(owner_id,settings_json,updated_at) VALUES($1,$2,1)`, [o, JSON.stringify({ checkInTime: "15:00", checkOutTime: "11:00" })]).catch(async () => {
    await db.query(`INSERT INTO tv_settings(owner_id,settings_json) VALUES($1,$2)`, [o, JSON.stringify({ checkInTime: "15:00", checkOutTime: "11:00" })]);
  });
}
const NOW = Date.parse("2027-07-10T09:00:00Z"); // 12:00 Athens
async function booking(db: PGlite, id: number, status = "confirmed", room = 1, ci = "2027-07-12", co = "2027-07-15") {
  await db.query(`INSERT INTO bookings(id,owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at) VALUES($1,$2,$3,'Guest',$4,$5,$6,$7,1,0,1)`, [id, o, `CR-${id}`, ci, co, status, room]);
}
const codesOf = async (db: PGlite, id: number) => (await db.query<Row>(`SELECT * FROM door_codes WHERE owner_id=$1 AND booking_id=$2 ORDER BY id`, [o, id])).rows;

// ---------- pure ----------

test("hotel time → UTC across DST; stay window check-in 15:00 → check-out 11:00; offline whole hours", () => {
  assert.equal(new Date(zonedMs("2027-07-12", "15:00")).toISOString(), "2027-07-12T12:00:00.000Z");
  assert.equal(new Date(zonedMs("2027-01-12", "15:00")).toISOString(), "2027-01-12T13:00:00.000Z");
  const w = stayWindow("2027-07-12", "2027-07-15", "15:00", "11:00");
  assert.deepEqual([new Date(w.from).toISOString(), new Date(w.to).toISOString()], ["2027-07-12T12:00:00.000Z", "2027-07-15T08:00:00.000Z"]);
  const ow = offlineWindow(Date.parse("2027-07-12T12:20:00Z"), Date.parse("2027-07-15T08:30:00Z"));
  assert.deepEqual([new Date(ow.from).toISOString(), new Date(ow.to).toISOString()], ["2027-07-12T12:00:00.000Z", "2027-07-15T09:00:00.000Z"], "start rounded down, end rounded up (never shorter)");
});

test("settings default off; PINs random and not trivial; ticket encryption as Tuya documents (AES-256-ECB key, AES-128-ECB hex)", () => {
  assert.deepEqual(normalizeLockSettings(null), { enabled: false, leadDays: 7, includeInEmail: true, showInPortal: true, onlineDigits: 6, checkInTime: "", checkOutTime: "", logs: true });
  for (let i = 0; i < 200; i++) { const p = newPin(6); assert.match(p, /^\d{6}$/); assert.ok(!/^(\d)\1+$/.test(p) && p !== "123456"); }
  const c = createCipheriv("aes-256-ecb", Buffer.from(SECRET), null);
  const tk = Buffer.concat([c.update("fedcba9876543210"), c.final()]).toString("hex");
  assert.equal(decryptTicketKey(tk, SECRET), "fedcba9876543210");
  const enc = encryptLockPassword("482913", "fedcba9876543210");
  assert.match(enc, /^[0-9A-F]{32}$/);
  const d = createDecipheriv("aes-128-ecb", Buffer.from("fedcba9876543210"), null);
  assert.equal(Buffer.concat([d.update(Buffer.from(enc, "hex")), d.final()]).toString(), "482913");
  assert.throws(() => decryptTicketKey(tk, "short"), /TUYA_SECRET_LENGTH/);
});

test("endpoints: paths / versions in one place, query keys sorted (signed as sent), bad ids refused", () => {
  assert.deepEqual(LOCK_API.offlineV11("abcdef123"), { method: "POST", path: "/v1.1/devices/abcdef123/door-lock/offline-temp-password" });
  assert.equal(LOCK_API.openLogs("abcdef123", 1, 2, 1).path, "/v1.0/devices/abcdef123/door-lock/open-logs?end_time=2&page_no=1&page_size=50&start_time=1");
  assert.equal(LOCK_API.deleteTempPassword("abcdef123", "77").method, "DELETE");
  assert.throws(() => LOCK_API.ticket("../x"), /BAD_ID/);
});

test("device → lock: battery, online, data point names; lock / door state and normally-open; state changes", () => {
  const l = lockFromDevice({ id: "lockdev101", name: "Door", category: "jtmspro", online: true, status: [{ code: "residual_electricity", value: 83 }, { code: "lock_motor_state", value: true }, { code: "closed_opened", value: "closed" }] });
  assert.deepEqual([l.online, l.battery, l.dpCodes], [true, 83, ["residual_electricity", "lock_motor_state", "closed_opened"]]);
  assert.deepEqual(lockFromDevice({ id: "x1234567", status: [{ code: "battery_state", value: "low" }] }).batteryState, "low");
  const s1 = lockStateFrom([{ code: "lock_motor_state", value: false }, { code: "closed_opened", value: "open" }]);
  const s2 = lockStateFrom([{ code: "lock_motor_state", value: true, t: 1_800_000_000_000 }, { code: "closed_opened", value: "closed" }, { code: "normal_open_switch", value: true }]);
  assert.equal(s2.normallyOpen, true);
  assert.deepEqual(stateEvents(s1, s2, 1_800_000_100_000), [{ kind: "locked", at: 1_800_000_000_000, approx: false }, { kind: "door_closed", at: 1_800_000_100_000, approx: true }]);
  const none = lockStateFrom([{ code: "residual_electricity", value: 50 }]);
  assert.deepEqual([none.locked, none.doorClosed, none.reports], [null, null, { lock: false, door: false }], "a lock that reports no state: nothing guessed");
  assert.deepEqual(stateEvents(null, s2, 1), [], "first reading is not an event");
});

test("open logs: unlock methods, idempotent keys, ignores other records", () => {
  assert.equal(methodOf("unlock_fingerprint"), "fingerprint");
  assert.equal(methodOf("unlock_offline_pd"), "offline_code");
  assert.equal(methodOf("unlock_temporary"), "temp_code");
  assert.equal(methodOf("unlock_card"), "card");
  assert.equal(methodOf("unlock_app"), "app");
  assert.equal(methodOf("alarm_lock"), null);
  const e = parseOpenLogs({ logs: [{ status: { code: "unlock_fingerprint", value: "3" }, update_time: 1_800_000_000_000, nick_name: "Maria" }, { status: [{ code: "alarm_lock", value: "x" }], update_time: 1 }, { status: { code: "unlock_card", value: 9 }, update_time: 1_800_000_000 }] });
  assert.deepEqual(e.map((x) => [x.method, x.unlockId, x.at, x.nick]), [["fingerprint", "3", 1_800_000_000_000, "Maria"], ["card", "9", 1_800_000_000_000, ""]]);
  assert.equal(e[0].key, "1800000000000|unlock_fingerprint|3");
});

test("plan: create within the lead time, replace on room / date change, revoke on cancel / checkout / lock off, never for cancelled", () => {
  const locks = [{ room_id: 1, device_id: "lockdev101", enabled: 1 }, { room_id: 2, device_id: "lockdev102", enabled: 1 }, { room_id: 3, device_id: "lockdev103", enabled: 0 }];
  const s = { enabled: true, leadDays: 7 }, t = { today: "2027-07-10", now: NOW, inTime: "15:00", outTime: "11:00" };
  const b = (id: number, status: string, room: number, ci = "2027-07-12", co = "2027-07-15") => ({ id, status, room_id: room, check_in: ci, check_out: co });
  const p = doorCodePlan({ bookings: [b(1, "confirmed", 1), b(2, "cancelled", 1), b(3, "confirmed", 3), b(4, "confirmed", 2, "2027-08-30", "2027-09-02"), b(5, "pending", 1)], codes: [], locks, settings: s, ...t });
  assert.deepEqual(p.create.map((x) => x.booking.id), [1], "cancelled / lock off / too far / pending: no code");
  assert.equal(p.create[0].stayKey, "1|lockdev101|2027-07-12|2027-07-15|15:00|11:00");
  const code = (booking_id: number, stay_key: string) => ({ id: booking_id * 10, booking_id, stay_key, mode: "offline", valid_to: NOW + DAY });
  const p2 = doorCodePlan({ bookings: [b(1, "confirmed", 2), b(2, "cancelled", 1), b(6, "checked_out", 1), b(7, "confirmed", 1, "2027-07-12", "2027-07-16")], codes: [code(1, "1|lockdev101|2027-07-12|2027-07-15|15:00|11:00"), code(2, "x"), code(6, "x"), code(7, "1|lockdev101|2027-07-12|2027-07-15|15:00|11:00"), code(8, "x")], locks, settings: s, ...t });
  assert.deepEqual(p2.replace.map((x) => x.booking.id), [1, 7], "room change and date change");
  assert.deepEqual(p2.revoke.map((x) => [x.code.booking_id, x.reason]), [[2, "cancelled"], [6, "checked_out"], [8, "deleted"]]);
  assert.equal(doorCodePlan({ bookings: [b(1, "confirmed", 1)], codes: [], locks, settings: { enabled: false }, ...t }).create.length, 0, "switched off: nothing");
});

// ---------- worker with a fake Tuya ----------

test("offline path (no gateway): v1.1 time-limited code, stored encrypted, window from the hotel times, idempotent", async () => {
  const { db, pool } = await fresh();
  await seed(db);
  await booking(db, 1);
  await booking(db, 2, "cancelled");
  const t = fakeTuya();
  const r = await runDoorCodes(base(pool, t.fetchFn, NOW));
  assert.equal(r?.issued, 1);
  const [c] = await codesOf(db, 1);
  assert.deepEqual([c.mode, c.status, c.tuya_password_id], ["offline", "active", "501"]);
  assert.ok(!String(c.code_encrypted).includes("0282"), "the code is never stored in clear");
  assert.match(unseal(String(c.code_encrypted)), /^0282\d{6}$/);
  assert.deepEqual([new Date(Number(c.valid_from)).toISOString(), new Date(Number(c.valid_to)).toISOString()], ["2027-07-12T12:00:00.000Z", "2027-07-15T08:00:00.000Z"]);
  const call = t.calls.find((x) => x.path.endsWith("/offline-temp-password"))!;
  assert.deepEqual(call.body, { name: "CR-1", type: "multiple", effective_time: Date.parse("2027-07-12T12:00:00Z") / 1000, invalid_time: Date.parse("2027-07-15T08:00:00Z") / 1000 });
  assert.equal(call.headers.access_token, "tok");
  assert.equal((await codesOf(db, 2)).length, 0, "no code for a cancelled booking");
  const again = await runDoorCodes(base(pool, t.fetchFn, NOW + 5 * 60_000));
  assert.deepEqual([again?.issued, again?.replaced], [0, 0]);
  assert.equal(t.calls.filter((x) => x.path.endsWith("/offline-temp-password")).length, 1, "a second run does nothing");
  // the guest message: {{doorCode}} or appended, in the guest's language
  const door = await doorCodeForMessage({ pool: pool as never, owner: o, bookingId: 1, lang: "de", unseal, now: NOW });
  assert.match(door!.text, /^Türcode für Zimmer 101: 0282\d{6} \(gültig von/);
  assert.equal(withDoorCode("Hallo", door), "Hallo\n\n{{doorCode}}");
  assert.equal(withDoorCode("Code: {{doorCode}}", door), "Code: {{doorCode}}");
});

test("offline fallback to v1.0 when v1.1 is refused; concurrent runs make one code", async () => {
  const { db, pool } = await fresh();
  await seed(db);
  await booking(db, 1);
  const t = fakeTuya({ failV11: true });
  const [a, b] = await Promise.all([runDoorCodes(base(pool, t.fetchFn, NOW)), runDoorCodes(base(pool, t.fetchFn, NOW))]);
  assert.equal((a?.issued ?? 0) + (b?.issued ?? 0), 1);
  const rows = await codesOf(db, 1);
  assert.equal(rows.filter((r) => r.status === "active").length, 1);
  assert.equal(unseal(String(rows[0].code_encrypted)), "9988776655");
  assert.ok(t.calls.some((x) => x.path.startsWith("/v1.0/") && x.body?.lang === "en" && x.body?.type === 0));
});

test("online path (gateway): ticket-encrypted temp password; room change deletes the old one; cancel deletes; checkout deletes", async () => {
  const { db, pool } = await fresh();
  await seed(db, { online: true });
  await booking(db, 1);
  const t = fakeTuya({ online: true });
  assert.equal((await runDoorCodes(base(pool, t.fetchFn, NOW)))?.issued, 1);
  let [c] = await codesOf(db, 1);
  assert.deepEqual([c.mode, c.tuya_password_id], ["online", "101"]);
  const tp = t.calls.find((x) => x.path.endsWith("/temp-password"))!;
  assert.deepEqual([tp.body!.password_type, tp.body!.ticket_id, tp.body!.type], ["ticket", "TICKET1", 0]);
  assert.equal(String(tp.body!.password).length, 32, "the PIN only travels encrypted");
  assert.equal(unseal(String(c.code_encrypted)).length, 6);
  // room change → old one deleted at Tuya, new one on the new room's lock
  await db.query(`UPDATE bookings SET room_id=2 WHERE id=1`);
  assert.equal((await runDoorCodes(base(pool, t.fetchFn, NOW + 60_000)))?.replaced, 1);
  assert.ok(t.calls.some((x) => x.method === "DELETE" && x.path === "/v1.0/devices/lockdev101/door-lock/temp-passwords/101"));
  const rows = await codesOf(db, 1);
  assert.deepEqual(rows.map((r) => [r.status, r.device_id]), [["superseded", "lockdev101"], ["active", "lockdev102"]]);
  // cancellation → deleted
  await db.query(`UPDATE bookings SET status='cancelled' WHERE id=1`);
  assert.equal((await runDoorCodes(base(pool, t.fetchFn, NOW + 2 * 60_000)))?.revoked, 1);
  assert.ok(t.calls.some((x) => x.method === "DELETE" && x.path === "/v1.0/devices/lockdev102/door-lock/temp-passwords/102"));
  assert.equal((await codesOf(db, 1)).at(-1)!.status, "revoked");
  // checkout of another booking → deleted (the lock holds only 20 temporary users)
  await booking(db, 3, "checked_in", 1, "2027-07-09", "2027-07-12");
  await runDoorCodes(base(pool, t.fetchFn, NOW + 3 * 60_000));
  await db.query(`UPDATE bookings SET status='checked_out' WHERE id=3`);
  await runDoorCodes(base(pool, t.fetchFn, NOW + 4 * 60_000));
  assert.equal((await codesOf(db, 3)).at(-1)!.status, "revoked");
  void c; c = rows[0];
});

test("online code that cannot be made (lock offline at Tuya) falls back to offline; an expired online code is deleted", async () => {
  const { db, pool } = await fresh();
  await seed(db, { online: true });
  await booking(db, 1, "checked_in", 1, "2027-07-09", "2027-07-11");
  const t = fakeTuya({ online: true, failOnline: true });
  await runDoorCodes(base(pool, t.fetchFn, NOW));
  const [c] = await codesOf(db, 1);
  assert.equal(c.mode, "offline");
  assert.match(String(c.note), /^online: TUYA_2001/);
  // an online code past its end is removed from the lock
  await db.query(`INSERT INTO door_codes(owner_id,booking_id,room_id,device_id,purpose,mode,status,code_encrypted,tuya_password_id,valid_from,valid_to,created_at,updated_at) VALUES($1,NULL,2,'lockdev102','test','online','active',$2,'555',$3,$4,1,1)`, [o, seal("123123"), NOW - 2 * H, NOW - H]);
  const r = await runDoorCodes(base(pool, t.fetchFn, NOW));
  assert.ok((r?.expired ?? 0) >= 1);
  assert.ok(t.calls.some((x) => x.method === "DELETE" && x.path.endsWith("/temp-passwords/555")));
});

test("offline code on room change / cancellation: cannot be revoked → marked, with a Tuya «clear» code", async () => {
  const { db, pool } = await fresh();
  await seed(db);
  await booking(db, 1);
  const t = fakeTuya();
  await runDoorCodes(base(pool, t.fetchFn, NOW));
  await db.query(`UPDATE bookings SET check_out='2027-07-16' WHERE id=1`);
  assert.equal((await runDoorCodes(base(pool, t.fetchFn, NOW + 60_000)))?.replaced, 1, "date change → new code");
  let rows = await codesOf(db, 1);
  assert.deepEqual([rows[0].status, rows[0].note], ["superseded", "offline_still_valid"]);
  assert.equal(unseal(String(rows[0].clear_code_encrypted)), "7777000011");
  assert.ok(t.calls.some((x) => x.body?.type === "clear_one" && x.body?.password_id === "501"));
  await db.query(`UPDATE bookings SET status='cancelled' WHERE id=1`);
  await runDoorCodes(base(pool, t.fetchFn, NOW + 2 * 60_000));
  rows = await codesOf(db, 1);
  assert.deepEqual([rows[1].status, rows[1].note], ["cancelled", "cancelled · offline_still_valid"]);
  // a failed creation is kept as «failed» (Reliability Center) and retried with a back-off
  await booking(db, 5, "confirmed", 2);
  const bad = fakeTuya({ failV11: true });
  const broken = (async () => new Response(JSON.stringify({ success: false, code: 1010, msg: "token invalid" }))) as unknown as typeof fetch;
  void bad;
  assert.equal((await runDoorCodes(base(pool, broken, NOW + 3 * 60_000)))?.failed, 1);
  assert.equal((await codesOf(db, 5))[0].status, "failed");
  assert.equal((await runDoorCodes(base(pool, broken, NOW + 4 * 60_000)))?.waiting, 1, "backed off");
  assert.equal((await runDoorCodes(base(pool, t.fetchFn, NOW + 30 * 60_000)))?.issued, 1);
  assert.deepEqual((await codesOf(db, 5)).map((r) => r.status), ["active"], "the failure row is replaced by the code");
});

test("test codes: «now» ≥ 30 minutes from now, «future» starts later (must be refused today); regenerate", async () => {
  const { db, pool } = await fresh();
  await seed(db);
  const t = fakeTuya();
  const now = Date.parse("2027-07-10T09:20:00Z");
  const a = await createTestCode({ ...base(pool, t.fetchFn, now), deviceId: "lockdev101", kind: "now", by: "7" });
  assert.equal(a.mode, "offline");
  assert.ok(a.from! <= now && a.to! >= now + 30 * 60_000, "valid now, for at least 30 minutes");
  const f = await createTestCode({ ...base(pool, t.fetchFn, now), deviceId: "lockdev101", kind: "future", by: "7" });
  assert.ok(f.from! > now + H - 1, "the «out of validity» code starts in the future");
  const stored = (await db.query<Row>(`SELECT code_encrypted,purpose FROM door_codes WHERE id=$1`, [a.id])).rows[0];
  assert.equal(unseal(String(stored.code_encrypted)), a.code);
  await booking(db, 1);
  assert.deepEqual(await regenerateForBooking({ ...base(pool, t.fetchFn, now), bookingId: 1, by: "7" }), { ok: true });
  await booking(db, 2, "cancelled");
  assert.deepEqual(await regenerateForBooking({ ...base(pool, t.fetchFn, now), bookingId: 2, by: "7" }), { error: "NOT_ACTIVE" });
});

test("locks from Tuya: list, data point names, lock state events; open logs import idempotently with attribution and estimated exit", async () => {
  const { db, pool } = await fresh();
  await seed(db, { online: true });
  const t = fakeTuya({ online: true, devices: [
    { id: "lockdev101", name: "Door 101", category: "jtmspro", online: true, status: [{ code: "residual_electricity", value: 70 }, { code: "lock_motor_state", value: false }] },
    { id: "plug9999999", name: "Plug", category: "cz", online: true, status: [] },
  ] });
  const s = await syncLocks(base(pool, t.fetchFn, NOW));
  assert.equal(s.locks, 2, "101 from the list + 102 read by id; the plug is not a lock");
  const l = (await db.query<Row>(`SELECT * FROM smart_locks WHERE device_id='lockdev101'`)).rows[0];
  assert.deepEqual([Number(l.battery), JSON.parse(String(l.dp_codes))], [70, ["residual_electricity", "lock_motor_state"]]);
  const t2 = fakeTuya({ online: true, devices: [{ id: "lockdev101", name: "Door 101", category: "jtmspro", online: true, status: [{ code: "lock_motor_state", value: true }] }] });
  await syncLocks(base(pool, t2.fetchFn, NOW + 60_000));
  const ev = (await db.query<Row>(`SELECT kind,approx,room_id FROM lock_events WHERE device_id='lockdev101'`)).rows;
  assert.deepEqual(ev.map((x) => [x.kind, Number(x.approx), Number(x.room_id)]), [["locked", 1, 1]]);

  // a booking code, a staff fingerprint, and a presence sensor in room 1
  await booking(db, 1, "checked_in", 1, "2027-07-09", "2027-07-12");
  await runDoorCodes(base(pool, t.fetchFn, NOW));
  const pid = String((await codesOf(db, 1))[0].tuya_password_id);
  await db.query(`INSERT INTO lock_identities(owner_id,device_id,unlock_family,unlock_id,label,updated_at) VALUES($1,'lockdev101','fingerprint','3','Maria (καθαρίστρια)',1)`, [o]);
  const entryAt = NOW - 50 * 60_000;
  await db.query(`INSERT INTO room_ac_devices(owner_id,room_id,device_id,presence_device_id,presence_motion_at,presence_empty_at,updated_at) VALUES($1,1,'shelly1','sensor1',$2,$3,1)`, [o, entryAt + 20 * 60_000, entryAt + 30 * 60_000]);
  const logs = [
    { status: { code: "unlock_temporary", value: pid }, update_time: NOW - 2 * H, nick_name: "" },
    { status: { code: "unlock_fingerprint", value: "3" }, update_time: entryAt, nick_name: "Admin" },
    { status: { code: "unlock_card", value: "8" }, update_time: NOW - 3 * H, nick_name: "Card 8" },
  ];
  const t3 = fakeTuya({ online: true, logs });
  await db.query(`UPDATE smart_locks SET room_id=NULL WHERE device_id='lockdev102'`); // only room 1's lock has these logs
  assert.equal((await importLockLogs(base(pool, t3.fetchFn, NOW))).imported, 3);
  assert.equal((await importLockLogs(base(pool, t3.fetchFn, NOW + 60_000))).imported, 0, "idempotent");
  const entries = (await db.query<Row>(`SELECT method,who,booking_id,exit_estimated_at,happened_at FROM lock_events WHERE kind='entry' ORDER BY happened_at`)).rows;
  assert.deepEqual(entries.map((e) => [e.method, e.who, e.booking_id === null ? null : Number(e.booking_id)]), [["card", "Card 8", null], ["temp_code", "CR-1", 1], ["fingerprint", "Maria (καθαρίστρια)", null]]);
  assert.equal(Number(entries[2].exit_estimated_at), entryAt + 20 * 60_000, "estimated exit = last presence before the room read empty");
});

test("secrets: no code in audit payloads / logs; permissions: setup owner-level, codes reception, not housekeeping / read-only", async () => {
  // the PMS routes audit only the request body ({action,…}) — never the code; the worker never console.logs
  const worker = readFileSync("scripts/door-code-worker.mjs", "utf8"), core = readFileSync("scripts/tuya-lock-core.mjs", "utf8");
  assert.doesNotMatch(worker + core, /console\.(log|error|warn|info)/);
  const route = readFileSync("app/api/pms/smart-locks/route.ts", "utf8"), resRoute = readFileSync("app/api/pms/reservations/[id]/door-code/route.ts", "utf8");
  for (const src of [route, resRoute]) { assert.match(src, /audited\(/); assert.doesNotMatch(src, /console\.(log|info)\([^)]*code/i); }
  // the routes audit only an allow-list of the body (action, ids, settings) — a code can never reach audit_logs
  for (const src of [route, resRoute]) assert.match(src, /audited\("[a-z_]+", handlePOST, \{ redact: auditBody \}\)/);
  const { auditBody } = await import("../lib/smart-locks-core.ts");
  assert.deepEqual(auditBody({ action: "send", bookingId: 4, code: "482913", password: "x", label: "Maria" }), { action: "send", bookingId: 4, label: "Maria" });
  assert.equal(can("reception", "rooms.write"), false);
  assert.equal(can("admin", "rooms.write"), true);
  assert.equal(can("reception", "reservations.edit"), true);
  assert.equal(can("housekeeping", "reservations.edit"), false);
  assert.equal(can("readonly", "reservations.edit"), false);
  assert.match(resRoute, /requireApiUser\("reservations\.edit"\)/);
  assert.match(route, /rooms\.write/);
});

test("{{doorCode}} is a template variable; a failed door code shows in the Reliability Center", async () => {
  const { interpolate, templateVariables } = await import("../scripts/automation-core.mjs");
  assert.ok(templateVariables.includes("doorCode"));
  assert.equal(interpolate("Code: {{doorCode}}", { doorCode: "Door code for room 101: 123" }), "Code: Door code for room 101: 123");
  const { db, pool } = await fresh();
  await seed(db);
  const day = (n: number) => new Date(Date.now() + n * DAY).toISOString().slice(0, 10);
  await booking(db, 9, "confirmed", 1, day(2), day(4));
  const broken = (async () => new Response(JSON.stringify({ success: false, code: 1010, msg: "token invalid" }))) as unknown as typeof fetch;
  await runDoorCodes(base(pool, broken, Date.now()));
  const { checkReliability } = await import("../scripts/reliability-core.mjs");
  const r = await checkReliability({ pool: pool as never, owner: o });
  const items = r.areas.flatMap((a: { items: Array<{ key: string; text: string }> }) => a.items);
  const door = items.find((i: { key: string }) => i.key === "door:9");
  assert.ok(door, "door code failure listed");
  assert.match(door.text, /Κωδικός πόρτας CR-9 \(δωμ\. 101\): δεν δημιουργήθηκε · TUYA_1010/);
});
