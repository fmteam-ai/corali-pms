// Review 26/12/2026 of the Tuya smart-lock door codes: each finding with its test (fake Tuya, PGlite; no network).
//  1 the clear-code help names the OLD code's room · 2 old codes that still open a door are surfaced (room's next
//  reservation, housekeeping, Reliability Center) until «Καθαρίστηκε στην κλειδαριά» · 3 the guest line only for the
//  current room / lock / dates; a failed online delete never leaves the old code presented as active · 4 a replaced
//  code is e-mailed again; a hotel time change does not mass re-issue · 5 manual codes and switching codes off keep
//  existing codes · 6 offline fallback only on a definite refusal, uncertain requests resolved first, ≤ 19 online codes
//  per lock · 7 Reliability only for bookings that still need a code · 8 Athens day bounds · 9 a rejected token is
//  dropped · 10 add-by-id only for locks · 11 reveal only the active code / a clear code of a code that still opens.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createCipheriv, createDecipheriv } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { doorCodePlan, parseTempPasswords } from "../scripts/tuya-lock-core.mjs";
import { ONLINE_CAP, doorCodeForMessage, doorCodeLine, markMessageDoorCodeSent, regenerateForBooking, resendCodes, runDoorCodes, syncLocks } from "../scripts/door-code-worker.mjs";
import { encryptField, decryptField } from "../lib/security/encryption.ts";
import { stillOpens } from "../lib/smart-locks-core.ts";
import { freshDb, harness, loadModule, loadRoute, ORIGIN, OWNER } from "./helpers/route-harness.ts";

const o = "hotel-corali", H = 3_600_000, MIN = 60_000, DAY = 86_400_000;
const SECRET = "0123456789abcdef0123456789abcdef";
const tuya = { host: "https://tuya.test", accessId: "accessid123", secret: SECRET };
const KEY = "doc-key-for-tests";
const seal = (v: string) => encryptField(v, KEY), unseal = (v: string) => decryptField(v, KEY);
type Row = Record<string, unknown>;
type Call = { method: string; path: string; body: Record<string, unknown> | null };

async function fresh() {
  const db = new PGlite();
  await db.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const query = async (sql: string, params: unknown[] = []) => { const r = await db.query<Row>(sql, params); return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length }; };
  let chain: Promise<void> = Promise.resolve();
  const connect = async () => { let release!: () => void; const prev = chain; chain = new Promise<void>((r) => { release = r; }); await prev; return { query, release }; };
  return { db, pool: { query, connect } };
}

/** Fake Tuya: online passwords are kept (list / delete); options make a request time out, a delete fail, a token be refused. */
function fakeTuya(opts: { online?: boolean; lostReply?: number; failDelete?: boolean; token1010?: boolean; device?: Record<string, unknown>; hold?: () => Promise<void>; failOffline?: boolean; garbageList?: boolean } = {}) {
  const calls: Call[] = [];
  const passwords = new Map<string, { id: string; name: string }>();
  const ticketKeyPlain = "fedcba9876543210";
  const c = createCipheriv("aes-256-ecb", Buffer.from(SECRET), null);
  const ticketKey = Buffer.concat([c.update(ticketKeyPlain, "utf8"), c.final()]).toString("hex").toUpperCase();
  let pid = 100, off = 500, lost = opts.lostReply ?? 0;
  const fetchFn = (async (url: string, init: RequestInit) => {
    const path = url.replace(tuya.host, ""), method = String(init.method), body = init.body ? JSON.parse(String(init.body)) : null;
    calls.push({ method, path, body });
    const ok = (result: unknown) => new Response(JSON.stringify({ success: true, result }), { status: 200 });
    const fail = (code: number, msg: string) => new Response(JSON.stringify({ success: false, code, msg }), { status: 200 });
    if (opts.token1010) return fail(1010, "token invalid");
    if (/^\/v1\.0\/devices\/[^/]+$/.test(path)) return ok(opts.device ?? { id: path.split("/")[3], name: "Lock", category: "jtmspro", online: opts.online ?? false, status: [] });
    if (path.endsWith("/door-lock/password-ticket")) return ok({ ticket_id: "TICKET1", ticket_key: ticketKey });
    if (path.endsWith("/door-lock/temp-password")) {
      const d = createDecipheriv("aes-128-ecb", Buffer.from(ticketKeyPlain), null);
      assert.match(Buffer.concat([d.update(Buffer.from(String(body.password), "hex")), d.final()]).toString("utf8"), /^\d{6}$/);
      const id = String(++pid);
      passwords.set(id, { id, name: String(body.name) });
      if (opts.hold) await opts.hold(); // created at Tuya; the reply is still on its way
      if (lost > 0) { lost--; throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }); } // created at Tuya, reply lost
      return ok({ id: Number(id) });
    }
    if (path.includes("/door-lock/temp-passwords?") && opts.garbageList) return ok({ total: 3, page: { items: "?" } });
    if (path.includes("/door-lock/temp-passwords?")) return ok([...passwords.values()].map((p) => ({ ...p, effective_time: 1, invalid_time: 2 })));
    if (/\/door-lock\/temp-passwords\/\d+$/.test(path) && method === "DELETE") {
      if (opts.failDelete) return fail(2001, "device is offline");
      passwords.delete(path.split("/").at(-1)!);
      return ok(true);
    }
    if (path.startsWith("/v1.1/") && path.endsWith("/offline-temp-password")) {
      if (body.type === "clear_one") return ok({ offline_temp_password: "7777000011", offline_temp_password_id: String(++off) });
      if (opts.failOffline) return fail(2002, "service unavailable");
      return ok({ offline_temp_password: `0282${String(++off).padStart(6, "0")}`, offline_temp_password_id: String(off), effective_time: body.effective_time, invalid_time: body.invalid_time });
    }
    return fail(404, `unexpected ${method} ${path}`);
  }) as unknown as typeof fetch;
  return { fetchFn, calls, passwords, set failDelete(v: boolean) { opts.failDelete = v; }, set failOffline(v: boolean) { opts.failOffline = v; }, set garbageList(v: boolean) { opts.garbageList = v; } };
}

const NOW = Date.parse("2027-07-10T09:00:00Z"); // 12:00 Athens
const base = (pool: unknown, fetchFn: typeof fetch, now: number) => ({ pool: pool as never, owner: o, tuya, getToken: async () => "tok", fetchFn, seal, now });
async function seed(db: PGlite, { online = false, settings = { enabled: true, leadDays: 7 } as Record<string, unknown> } = {}) {
  await db.query(`INSERT INTO rooms(id,owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES(1,$1,'101','d',2,1,1,'clean'),(2,$1,'102','d',2,1,1,'clean')`, [o]);
  await db.query(`INSERT INTO smart_locks(owner_id,device_id,room_id,name,category,enabled,online,updated_at) VALUES($1,'lockdev101',1,'Door 101','jtmspro',1,$2,1),($1,'lockdev102',2,'Door 102','jtmspro',1,$2,1)`, [o, online ? 1 : 0]);
  await db.query(`INSERT INTO smart_lock_settings(owner_id,settings_json,updated_at) VALUES($1,$2,1)`, [o, JSON.stringify(settings)]);
  await db.query(`INSERT INTO tv_settings(owner_id,settings_json) VALUES($1,$2)`, [o, JSON.stringify({ checkInTime: "15:00", checkOutTime: "11:00" })]);
}
async function booking(db: PGlite, id: number, { status = "confirmed", room = 1, ci = "2027-07-12", co = "2027-07-15", email = "guest@example.com" } = {}) {
  await db.query(`INSERT INTO bookings(id,owner_id,reference,guest_name,guest_email,guest_language,check_in,check_out,status,room_id,total_cents,balance_cents,created_at) VALUES($1,$2,$3,'Guest',$4,'de',$5,$6,$7,$8,1,0,1)`, [id, o, `CR-${id}`, email, ci, co, status, room]);
}
const codesOf = async (db: PGlite, id: number) => (await db.query<Row>(`SELECT * FROM door_codes WHERE owner_id=$1 AND booking_id=$2 ORDER BY id`, [o, id])).rows;
const setSettings = (db: PGlite, s: Record<string, unknown>) => db.query(`UPDATE smart_lock_settings SET settings_json=$2 WHERE owner_id=$1`, [o, JSON.stringify(s)]);

// ---------- pure plan: items 4 (hotel times) and 5 (manual / switched off) ----------

test("plan: codes kept when automatic codes are off or beyond the lead time; manual codes follow moves; automatic ones are revoked then", () => {
  const locks = [{ room_id: 1, device_id: "lockdev101", enabled: 1 }, { room_id: 2, device_id: "lockdev102", enabled: 1 }];
  const t = { today: "2027-07-10", now: NOW, inTime: "15:00", outTime: "11:00" };
  const key = "1|lockdev101|2027-07-12|2027-07-15|15:00|11:00";
  const code = (booking_id: number, stay_key: string, manual: number | null = null) => ({ id: booking_id * 10, booking_id, stay_key, mode: "offline", valid_from: NOW + DAY, valid_to: NOW + 6 * DAY, manual });
  const b = (id: number, room = 1, ci = "2027-07-12", co = "2027-07-15") => ({ id, status: "confirmed", room_id: room, check_in: ci, check_out: co });
  const off = doorCodePlan({ bookings: [b(1)], codes: [code(1, key)], locks, settings: { enabled: false }, ...t });
  assert.deepEqual([off.revoke.length, off.replace.length, off.create.length], [0, 0, 0], "switching codes off keeps the existing code (no silent revoke)");
  const far = doorCodePlan({ bookings: [b(1, 1, "2027-08-20", "2027-08-22")], codes: [code(1, "1|lockdev101|2027-08-20|2027-08-22|15:00|11:00", 1)], locks, settings: { enabled: false }, ...t });
  assert.deepEqual([far.revoke.length, far.replace.length], [0, 0], "a staff «Νέος κωδικός» 6 weeks ahead is not revoked as lock_off");
  const moved = doorCodePlan({ bookings: [b(1, 2), b(2, 2)], codes: [code(1, key, 1), code(2, key)], locks, settings: { enabled: false }, ...t });
  assert.deepEqual(moved.replace.map((x) => [x.booking.id, x.manual, x.stayKey]), [[1, true, "2|lockdev102|2027-07-12|2027-07-15|15:00|11:00"]], "a moved manual code is remade (still manual)");
  assert.deepEqual(moved.revoke.map((x) => [x.code.booking_id, x.reason]), [[2, "changed"]], "a moved automatic code, codes off: revoked, no new one");
  const lockOff = doorCodePlan({ bookings: [b(1)], codes: [code(1, key, 1)], locks: [{ room_id: 1, device_id: "lockdev101", enabled: 0 }], settings: { enabled: true }, ...t });
  assert.deepEqual(lockOff.revoke.map((x) => x.reason), ["lock_off"], "the room's lock switched off still takes codes back");
});

test("3rd review: a failed manual remake is retried as manual also when automatic codes are on", () => {
  const locks = [{ room_id: 1, device_id: "lockdev101", enabled: 1 }];
  const t = { today: "2027-07-10", now: NOW, inTime: "15:00", outTime: "11:00" };
  const b = { id: 1, status: "confirmed", room_id: 1, check_in: "2027-07-12", check_out: "2027-07-15" };
  const on = doorCodePlan({ bookings: [b], codes: [], locks, settings: { enabled: true, leadDays: 7 }, manualRetry: [1], ...t });
  assert.deepEqual(on.create.map((x: any) => [x.booking.id, x.manual]), [[1, true]]);
  const plain = doorCodePlan({ bookings: [b], codes: [], locks, settings: { enabled: true, leadDays: 7 }, ...t });
  assert.deepEqual(plain.create.map((x: any) => [x.booking.id, Boolean(x.manual)]), [[1, false]]);
  const src = readFileSync("scripts/door-code-worker.mjs", "utf8");
  assert.match(src, /DELETE FROM door_codes f WHERE f\.owner_id=\$1 AND f\.purpose='booking' AND f\.status='failed' AND f\.manual=1/, "a failed manual remake whose stay is over is cleaned up");
});

test("plan: a hotel check-in / check-out time change keeps covering or started codes; only not-started uncovered stays are re-issued", () => {
  const locks = [{ room_id: 1, device_id: "lockdev101", enabled: 1 }];
  const s = { enabled: true, leadDays: 7 };
  const b = { id: 1, status: "confirmed", room_id: 1, check_in: "2027-07-12", check_out: "2027-07-15" };
  const old = "1|lockdev101|2027-07-12|2027-07-15|15:00|11:00";
  const wFrom = Date.parse("2027-07-12T12:00:00Z"), wTo = Date.parse("2027-07-15T08:00:00Z");
  const code = (from: number, to: number) => ({ id: 10, booking_id: 1, stay_key: old, mode: "offline", valid_from: from, valid_to: to });
  // later check-in (16:00), same check-out: the 15:00 code covers it
  const later = doorCodePlan({ bookings: [b], codes: [code(wFrom, wTo)], locks, settings: s, today: "2027-07-10", now: NOW, inTime: "16:00", outTime: "11:00" });
  assert.deepEqual([later.keep.map((x) => [x.covered, x.stayKey]), later.replace.length], [[[true, "1|lockdev101|2027-07-12|2027-07-15|16:00|11:00"]], 0]);
  // later check-out (12:00), not started: the guest would be locked out at 11:00 → new code
  const longer = doorCodePlan({ bookings: [b], codes: [code(wFrom, wTo)], locks, settings: s, today: "2027-07-10", now: NOW, inTime: "15:00", outTime: "12:00" });
  assert.deepEqual([longer.keep.length, longer.replace.length], [0, 1]);
  // the same change once the stay has started: kept (no new code mid-stay), flagged
  const started = doorCodePlan({ bookings: [b], codes: [code(wFrom, wTo)], locks, settings: s, today: "2027-07-13", now: Date.parse("2027-07-13T09:00:00Z"), inTime: "15:00", outTime: "12:00" });
  assert.deepEqual([started.keep.map((x) => x.covered), started.replace.length], [[false], 0]);
  // a date change is never treated as a time change
  const dates = doorCodePlan({ bookings: [{ ...b, check_out: "2027-07-16" }], codes: [code(wFrom, wTo)], locks, settings: s, today: "2027-07-10", now: NOW, inTime: "15:00", outTime: "11:00" });
  assert.equal(dates.replace.length, 1);
});

// ---------- worker ----------

test("5: «Νέος κωδικός» is manual and survives the cron with codes off / beyond the lead time; switching off keeps automatic codes", async () => {
  const { db, pool } = await fresh();
  await seed(db, { settings: { enabled: false, leadDays: 7 } });
  await booking(db, 1, { ci: "2027-08-20", co: "2027-08-23" }); // 6 weeks ahead
  const t = fakeTuya();
  assert.deepEqual(await regenerateForBooking({ ...base(pool, t.fetchFn, NOW), bookingId: 1, by: "7" }), { ok: true });
  assert.equal(Number((await codesOf(db, 1))[0].manual), 1);
  const r = await runDoorCodes(base(pool, t.fetchFn, NOW + 5 * MIN));
  assert.equal(r?.revoked, 0, "the cron no longer revokes it (was: lock_off within 5 minutes)");
  assert.deepEqual((await codesOf(db, 1)).map((c) => c.status), ["active"]);
  // an automatic code, then the owner switches automatic codes off
  await setSettings(db, { enabled: true, leadDays: 7 });
  await booking(db, 2, { room: 2 });
  await runDoorCodes(base(pool, t.fetchFn, NOW + 6 * MIN));
  assert.equal((await codesOf(db, 2))[0].status, "active");
  await setSettings(db, { enabled: false, leadDays: 7 });
  await runDoorCodes(base(pool, t.fetchFn, NOW + 7 * MIN));
  assert.equal((await codesOf(db, 2))[0].status, "active", "kept: no new codes are made, existing ones stay");
  await db.query(`UPDATE bookings SET status='cancelled' WHERE id=2`);
  await runDoorCodes(base(pool, t.fetchFn, NOW + 8 * MIN));
  assert.equal((await codesOf(db, 2))[0].status, "cancelled", "a cancellation still takes it back");
});

test("6: an online request that timed out is never followed by an offline code; it is found by name and deleted before a new code", async () => {
  const { db, pool } = await fresh();
  await seed(db, { online: true });
  await booking(db, 1);
  const t = fakeTuya({ online: true, lostReply: 1 });
  const r1 = await runDoorCodes(base(pool, t.fetchFn, NOW));
  assert.equal(r1?.failed, 1);
  assert.ok(!t.calls.some((c) => c.path.includes("offline-temp-password")), "no offline fallback after a timeout");
  let rows = await codesOf(db, 1);
  const marker = rows.find((c) => c.status === "uncertain")!;
  assert.ok(marker, "the attempt is recorded as uncertain");
  assert.equal([...t.passwords.values()][0].name, `CR-1#${marker.id}`, "the password is named after its row");
  assert.ok(rows.some((c) => c.status === "failed" && /TUYA_NETWORK timeout/.test(String(c.error))));
  // within 2 minutes nothing is retried
  await runDoorCodes(base(pool, t.fetchFn, NOW + MIN));
  assert.equal(t.calls.filter((c) => c.path.endsWith("/temp-password")).length, 1);
  // later: the lock's passwords are listed, the lost one deleted, then (after the back-off) one new code
  await runDoorCodes(base(pool, t.fetchFn, NOW + 3 * MIN));
  assert.ok(t.calls.some((c) => c.method === "DELETE" && c.path.endsWith("/temp-passwords/101")));
  assert.equal(t.passwords.size, 0);
  rows = await codesOf(db, 1);
  assert.deepEqual([rows.find((c) => Number(c.id) === Number(marker.id))!.status, rows.find((c) => Number(c.id) === Number(marker.id))!.note], ["resolved", "deleted"]);
  await runDoorCodes(base(pool, t.fetchFn, NOW + 20 * MIN));
  rows = await codesOf(db, 1);
  assert.deepEqual(rows.filter((c) => c.status === "active").map((c) => c.mode), ["online"]);
  assert.equal(t.passwords.size, 1, "exactly one password on the lock");
  // a row left «pending» (the code made at Tuya but not saved — e.g. a DB failure) is cleaned up the same way
  await booking(db, 3, { room: 2 });
  const p = (await db.query<Row>(`INSERT INTO door_codes(owner_id,booking_id,room_id,device_id,purpose,mode,status,created_at,updated_at) VALUES($1,3,2,'lockdev102','booking','online','pending',$2,$2) RETURNING id`, [o, NOW])).rows[0];
  t.passwords.set("900", { id: "900", name: `CR-3#${p.id}` });
  await runDoorCodes(base(pool, t.fetchFn, NOW + 30 * MIN));
  assert.ok(!t.passwords.has("900"), "the untracked password is deleted");
  assert.deepEqual((await codesOf(db, 3)).map((c) => c.status).sort(), ["active", "resolved"]);
});

test("6: a lock holding ONLINE_CAP online codes gets an offline code with a clear note", async () => {
  const { db, pool } = await fresh();
  await seed(db, { online: true });
  await booking(db, 1);
  for (let i = 0; i < ONLINE_CAP; i++) await db.query(`INSERT INTO door_codes(owner_id,room_id,device_id,purpose,mode,status,tuya_password_id,valid_from,valid_to,created_at,updated_at) VALUES($1,1,'lockdev101','test','online','active',$2,$3,$4,1,1)`, [o, String(i + 1), NOW, NOW + DAY]);
  const t = fakeTuya({ online: true });
  await runDoorCodes(base(pool, t.fetchFn, NOW));
  const [c] = await codesOf(db, 1);
  assert.deepEqual([c.mode, c.status], ["offline", "active"]);
  assert.match(String(c.note), new RegExp(`^online: lock_full ${ONLINE_CAP}/${ONLINE_CAP}`));
  assert.ok(!t.calls.some((x) => x.path.endsWith("/password-ticket")), "the online request is not even tried");
  assert.ok(ONLINE_CAP < 20, "under the lock's 20 temporary users");
});

test("3: the guest line only for the current room, lock and dates; a failed online delete never leaves the old code active", async () => {
  const { db, pool } = await fresh();
  await seed(db, { online: true });
  await booking(db, 1);
  const t = fakeTuya({ online: true });
  await runDoorCodes(base(pool, t.fetchFn, NOW));
  const line = (now = NOW) => doorCodeLine({ pool: pool as never, owner: o, bookingId: 1, lang: "en", unseal, now });
  assert.match((await line())!.text, /^Door code for room 101: \d{6}/);
  // moved, the new code not made yet (Tuya down): nothing is shown for the old door
  await db.query(`UPDATE bookings SET room_id=2 WHERE id=1`);
  assert.equal(await line(), null, "never the code of another room");
  await db.query(`UPDATE bookings SET room_id=1,check_out='2027-07-16' WHERE id=1`);
  assert.equal(await line(), null, "never the code of other dates");
  // the replace: the old online code cannot be deleted → «withdrawing», the new code is the booking's
  t.failDelete = true;
  assert.equal((await runDoorCodes(base(pool, t.fetchFn, NOW + MIN)))?.replaced, 1);
  let rows = await codesOf(db, 1);
  assert.deepEqual(rows.map((r) => r.status), ["withdrawing", "active"]);
  assert.match(String(rows[0].error), /^revoke: TUYA_2001/);
  assert.ok(stillOpens({ mode: String(rows[0].mode), status: String(rows[0].status), valid_to: Number(rows[0].valid_to) }, NOW + MIN), "shown to staff as still opening the door");
  assert.equal((await line(NOW + MIN))!.from, Number(rows[1].valid_from), "the guest gets the new code");
  // the next run deletes it
  t.failDelete = false;
  await runDoorCodes(base(pool, t.fetchFn, NOW + 6 * MIN));
  rows = await codesOf(db, 1);
  assert.deepEqual(rows.map((r) => [r.status, r.note]), [["superseded", "deleted"], ["active", ""]]);
});

test("4: a replaced code the guest had is e-mailed again («νέος κωδικός στάλθηκε»); a time change keeps codes and is flagged", async () => {
  const { db, pool } = await fresh();
  await seed(db);
  await booking(db, 1);
  await booking(db, 2, { room: 2, email: "" });
  const t = fakeTuya();
  const sent: { to: string; subject: string; text: string }[] = [];
  const sendEmail = async (to: string, subject: string, text: string) => { sent.push({ to, subject, text }); };
  const run = (now: number) => runDoorCodes({ ...base(pool, t.fetchFn, now), unseal, sendEmail });
  await run(NOW);
  assert.equal(sent.length, 0, "a first code is not e-mailed by the cron");
  await db.query(`UPDATE door_codes SET sent_at=$1 WHERE owner_id=$2 AND status='active'`, [NOW, o]); // staff sent both codes
  await db.query(`UPDATE bookings SET check_out='2027-07-16' WHERE id IN (1,2)`);
  const r = await run(NOW + MIN);
  assert.deepEqual([r?.replaced, r?.resent], [2, 1]);
  const now1 = (await codesOf(db, 1)).at(-1)!;
  assert.deepEqual([now1.resend_state, Number(now1.sent_at)], ["sent", NOW + MIN]);
  assert.equal(sent[0].to, "guest@example.com");
  assert.match(sent[0].subject, /^Türcode · CR-1$/);
  assert.equal(sent[0].text, (await doorCodeLine({ pool: pool as never, owner: o, bookingId: 1, lang: "de", unseal, now: NOW + MIN }))!.text, "the same text as «Αποστολή κωδικού στον επισκέπτη»");
  assert.equal((await codesOf(db, 2)).at(-1)!.resend_state, "no_email", "no address: staff told to send it");
  // arrival tomorrow, never sent: still re-sent (the guest may already rely on «Η κράτησή μου»)
  await booking(db, 3, { room: 1, ci: "2027-07-11", co: "2027-07-12" });
  await run(NOW + 2 * MIN);
  await db.query(`UPDATE bookings SET check_out='2027-07-13' WHERE id=3`);
  await run(NOW + 3 * MIN);
  assert.equal((await codesOf(db, 3)).at(-1)!.resend_state, "sent");
  // the hotel's check-out time moves to 10:00: the 11:00 codes cover it → nothing re-issued, nothing sent
  const before = sent.length, ticketsBefore = t.calls.length;
  await setSettings(db, { enabled: true, leadDays: 7, checkOutTime: "10:00" });
  const k = await run(NOW + 4 * MIN);
  assert.deepEqual([k?.replaced, k?.kept], [0, 3]);
  assert.equal(sent.length, before);
  assert.equal(t.calls.length, ticketsBefore, "no Tuya call at all");
  // booking 3 has started; check-out moves to 12:00 → its code is kept (no new code mid-stay) and flagged
  await setSettings(db, { enabled: true, leadDays: 7, checkOutTime: "12:00" });
  const k2 = await run(Date.parse("2027-07-11T14:00:00Z"));
  const c3 = (await codesOf(db, 3)).at(-1)!;
  assert.deepEqual([c3.status, String(c3.note).includes("times_changed")], ["active", true]);
  assert.equal(k2?.replaced, 2, "the not-started stays get a new code (their 11:00 code would lock them out at 11:00)");
});

test("9: a token Tuya rejects (1010) is dropped from the cache by the cron and «Νέος κωδικός»", async () => {
  const { db, pool } = await fresh();
  await seed(db);
  await booking(db, 1);
  const t = fakeTuya({ token1010: true });
  await db.query(`INSERT INTO provider_tokens(owner_id,provider_key,token_encrypted,expires_at) VALUES($1,'tuya','x',$2)`, [o, NOW + H]);
  await runDoorCodes(base(pool, t.fetchFn, NOW));
  assert.equal((await db.query(`SELECT 1 FROM provider_tokens WHERE owner_id=$1`, [o])).rows.length, 0);
  await db.query(`INSERT INTO provider_tokens(owner_id,provider_key,token_encrypted,expires_at) VALUES($1,'tuya','x',$2)`, [o, NOW + H]);
  assert.deepEqual(await regenerateForBooking({ ...base(pool, t.fetchFn, NOW), bookingId: 1, by: "7" }), { error: "TUYA_FAILED" });
  assert.equal((await db.query(`SELECT 1 FROM provider_tokens WHERE owner_id=$1`, [o])).rows.length, 0);
});

test("10: add by device id stores only door locks", async () => {
  const { db, pool } = await fresh();
  await seed(db);
  const plug = fakeTuya({ device: { id: "plug9999999", name: "Plug", category: "cz", online: true, status: [{ code: "switch_1", value: true }] } });
  const s = await syncLocks({ ...base(pool, plug.fetchFn, NOW), addDeviceId: "plug9999999" });
  assert.equal(s.error, "NOT_A_LOCK");
  assert.equal((await db.query(`SELECT 1 FROM smart_locks WHERE device_id='plug9999999'`)).rows.length, 0);
  const odd = fakeTuya({ device: { id: "lockodd1234", name: "Lock", category: "zz_lock", online: false, status: [{ code: "unlock_fingerprint", value: 1 }, { code: "residual_electricity", value: 80 }] } });
  await syncLocks({ ...base(pool, odd.fetchFn, NOW), addDeviceId: "lockodd1234" });
  assert.equal((await db.query(`SELECT 1 FROM smart_locks WHERE device_id='lockodd1234'`)).rows.length, 1, "a lock whose category we do not list, by its lock data points");
});

test("7 + 2: Reliability — failures only for bookings still needing a code; old codes that still open a door until cleared", async () => {
  const { db, pool } = await fresh();
  await seed(db);
  const now = Date.now();
  const day = (n: number) => new Date(now + n * DAY).toISOString().slice(0, 10);
  await booking(db, 1, { status: "cancelled", ci: day(2), co: day(4) });
  await booking(db, 2, { ci: day(-5), co: day(-2) });
  await booking(db, 3, { ci: day(2), co: day(4), room: 2 });
  for (const id of [1, 2, 3]) await db.query(`INSERT INTO door_codes(owner_id,booking_id,room_id,device_id,purpose,mode,status,error,attempts,created_at,updated_at) VALUES($1,$2,1,'lockdev101','booking','offline','failed','TUYA_1010 token invalid',3,$3,$3)`, [o, id, now]);
  const stale = (await db.query<Row>(`INSERT INTO door_codes(owner_id,booking_id,room_id,device_id,purpose,mode,status,clear_code_encrypted,valid_from,valid_to,created_at,updated_at) VALUES($1,1,1,'lockdev101','booking','offline','cancelled',$2,$3,$4,$3,$3) RETURNING id`, [o, seal("7777000011"), now - H, now + 2 * DAY])).rows[0];
  const { checkReliability } = await import("../scripts/reliability-core.mjs");
  const keys = async () => (await checkReliability({ pool: pool as never, owner: o, now })).areas.flatMap((a: { items: Array<{ key: string; text: string }> }) => a.items);
  let items = await keys();
  assert.deepEqual(items.filter((i: { key: string }) => i.key.startsWith("door:")).map((i: { key: string }) => i.key), ["door:3"], "cancelled / ended bookings no longer alert");
  const open = items.find((i: { key: string }) => i.key === `door-open:${stale.id}`);
  assert.ok(open, "the old code that still opens room 101 is listed");
  assert.match(open.text, /Παλιός κωδικός πόρτας δωμ\. 101 \(CR-1\) ανοίγει ακόμη την πόρτα έως .*«Κωδικό ακύρωσης».*«Καθαρίστηκε στην κλειδαριά»/);
  assert.doesNotMatch(JSON.stringify(items), /7777000011/, "never a code value");
  await db.query(`UPDATE door_codes SET cleared_at=$2,cleared_by=7 WHERE id=$1`, [stale.id, now]);
  items = await keys();
  assert.ok(!items.some((i: { key: string }) => i.key === `door-open:${stale.id}`), "gone once staff marked it cleared");
});

// ---------- PMS: the reservation page, housekeeping (real route, harness) ----------

test("1 + 2 + 8 + 11: reservation page — each code's room, the clear help for the OLD room, the room's next guest warned, «cleared», reveal limits, Athens day bounds", async () => {
  const d = await freshDb();
  harness.db = d;
  harness.user = { id: 7, ownerId: OWNER, username: "rec", role: "reception", permissions: {}, displayName: "Μαρία" };
  const docKey = "k".repeat(64);
  const sealPms = (v: string) => encryptField(v, docKey);
  await d.query(`INSERT INTO pms_staff_users(id,owner_id,username,display_name,email,password_hash,totp_secret) VALUES(7,$1,'rec','Μαρία','m@example.com','x','x')`.replace("totp_secret)", "totp_secret,created_at,updated_at)").replace("'x','x')", "'x','x',1,1)"), [OWNER]);
  await d.query(`INSERT INTO rooms(id,owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES(1,$1,'101','d',2,1,1,'clean'),(2,$1,'102','d',2,1,1,'clean')`, [OWNER]);
  await d.query(`INSERT INTO smart_locks(owner_id,device_id,room_id,name,category,enabled,online,updated_at) VALUES($1,'lockdev101',1,'Door 101','jtmspro',1,0,1),($1,'lockdev102',2,'Door 102','jtmspro',1,0,1)`, [OWNER]);
  const now = Date.now();
  const day = (n: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Athens", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(now + n * DAY));
  // booking 1 was in 101, moved to 102: its old offline code for 101 still opens 101; booking 2 is 101's next guest
  for (const [id, room] of [[1, 2], [2, 1]]) await d.query(`INSERT INTO bookings(id,owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at) VALUES($1,$2,$3,'G',$4,$5,'confirmed',$6,1,0,1)`, [id, OWNER, `CR-${id}`, day(1), day(4), room]);
  const old = (await d.query(`INSERT INTO door_codes(owner_id,booking_id,room_id,device_id,purpose,mode,status,code_encrypted,clear_code_encrypted,valid_from,valid_to,created_at,updated_at) VALUES($1,1,1,'lockdev101','booking','offline','superseded',$2,$3,$4,$5,1,1) RETURNING id`, [OWNER, sealPms("0282000501"), sealPms("7777000011"), now, now + 4 * DAY])).rows[0];
  const cur = (await d.query(`INSERT INTO door_codes(owner_id,booking_id,room_id,device_id,purpose,mode,status,code_encrypted,stay_key,valid_from,valid_to,created_at,updated_at) VALUES($1,1,2,'lockdev102','booking','offline','active',$2,'x',$3,$4,2,2) RETURNING id`, [OWNER, sealPms("0282000502"), now, now + 4 * DAY])).rows[0];
  // entries in room 102: 19:00 UTC the evening before arrival = 22:00 Athens (inside the stay window from 21:00 Athens); 22:00 UTC on departure day = 01:00 Athens next day (outside)
  const athensMidnight = (date: string) => { const z = loadModule("scripts/tuya-lock-core.mjs").zonedMs; return z(date, "00:00") as number; };
  const inside = athensMidnight(day(1)) - 2 * H, outside = athensMidnight(day(5)) + H;
  for (const [k, at] of [["in", inside], ["out", outside]] as const) await d.query(`INSERT INTO lock_events(owner_id,device_id,room_id,event_key,kind,happened_at,method,imported_at) VALUES($1,'lockdev102',2,$2,'entry',$3,'card',1)`, [OWNER, k, at]);
  const route = loadRoute("app/api/pms/reservations/[id]/door-code/route.ts") as { GET: (r: Request, c: unknown) => Promise<Response>; POST: (r: Request, c: unknown) => Promise<Response> };
  const ctx = (id: number) => ({ params: Promise.resolve({ id: String(id) }) });
  const get = async (id: number) => (await route.GET(new Request(`${ORIGIN}/api/pms/reservations/${id}/door-code`), ctx(id))).json();
  const post = async (id: number, body: unknown) => { const r = await route.POST(new Request(`${ORIGIN}/api/pms/reservations/${id}/door-code`, { method: "POST", headers: { "Content-Type": "application/json", Origin: ORIGIN, "Sec-Fetch-Site": "same-origin" }, body: JSON.stringify(body) }), ctx(id)); return { status: r.status, body: await r.json() }; };
  const v1 = await get(1);
  assert.deepEqual(v1.codes.map((c: { status: string; roomCode: string; stillOpens: boolean }) => [c.status, c.roomCode, c.stillOpens]), [["active", "102", false], ["superseded", "101", true]], "each code shows its own room");
  assert.deepEqual(v1.events.map((e: { at: number }) => e.at), [inside], "stay window in hotel time (Europe/Athens), not UTC");
  const v2 = await get(2);
  assert.deepEqual(v2.staleOnRoom.map((c: { id: number; reference: string; roomCode: string }) => [c.id, c.reference, c.roomCode]), [[Number(old.id), "CR-1", "101"]], "101's next guest: an old code still opens this door");
  assert.equal(JSON.stringify(v2).includes("7777000011") || JSON.stringify(v1).includes("0282000501"), false, "no values in the view");
  // reveal: the active code yes; the superseded code's value never; its clear code from either booking
  assert.equal((await post(1, { action: "reveal", id: Number(cur.id), clear: false })).body.code, "0282000502");
  assert.equal((await post(1, { action: "reveal", id: Number(old.id), clear: false })).status, 404, "never the value of a replaced code");
  assert.equal((await post(2, { action: "reveal", id: Number(old.id), clear: true })).body.code, "7777000011", "the room's next booking can show the clear code");
  assert.equal((await post(2, { action: "reveal", id: Number(cur.id), clear: false })).status, 404, "never another booking's active code");
  // «Καθαρίστηκε στην κλειδαριά» from 101's next booking: who / when recorded; no longer «still opens»
  const cl = await post(2, { action: "cleared", id: Number(old.id) });
  assert.equal(cl.status, 200);
  assert.deepEqual(cl.body.staleOnRoom, []);
  const row = (await d.query(`SELECT cleared_at,cleared_by FROM door_codes WHERE id=$1`, [old.id])).rows[0];
  assert.ok(Number(row.cleared_at) >= now && Number(row.cleared_by) === 7);
  const v1b = await get(1);
  assert.deepEqual([v1b.codes[1].stillOpens, v1b.codes[1].clearedBy], [false, "Μαρία"]);
  assert.equal((await post(2, { action: "reveal", id: Number(old.id), clear: true })).status, 404, "a cleared code's clear code is not shown again");
  const audit = JSON.stringify((await d.query(`SELECT * FROM audit_logs`)).rows);
  assert.doesNotMatch(audit, /7777000011|0282000502/, "no code in the audit trail");
  // housekeeping read: nothing once cleared
  const lib = loadModule("lib/smart-locks.ts");
  assert.deepEqual(await lib.staleDoorCodes(OWNER), []);
  // the panel names the old code's room in the clear help, and shows each code's room
  const panel = readFileSync("app/pms/reservations/[id]/door-code-panel.tsx", "utf8");
  assert.match(panel, /t\("dc\.clearHelp", \{ room: c\.roomCode \|\| roomCode \}\)/);
  assert.match(panel, /t\("dc\.room", \{ room: c\.roomCode \}\)/);
  // no UTC day bounds left in the lib
  assert.doesNotMatch(readFileSync("lib/smart-locks.ts", "utf8"), /check_(in|out)\)\.slice\(0, 10\)\}T00:00:00Z|T23:59:59Z|Date\.now\(\) - 24 \* 3_600_000/);
  harness.db = null; harness.user = null;
});

test("3: the PMS change paths and the guest's own change sync the door code after commit (best effort)", () => {
  const route = readFileSync("app/api/pms/reservations/[id]/route.ts", "utf8");
  assert.match(route, /if\(\["move","cancel","no_show","check_out"\]\.includes\(input\.action\)\)syncBookingDoorCodeSoon\(user\.ownerId,id\);/);
  assert.ok(route.indexOf("syncBookingDoorCodeSoon(user.ownerId,id)") > route.indexOf("await withTransaction("), "after the transaction");
  const guest = readFileSync("lib/guest-self-service.ts", "utf8");
  assert.equal((guest.match(/doorCodeFollows\(/g) ?? []).length, 3, "date change + cancellation (+ the helper)");
  const lib = readFileSync("lib/smart-locks.ts", "utf8");
  assert.match(lib, /void syncBookingDoorCode\(ownerId, bookingId\)\.catch\(\(\) => undefined\)/);
});

// ---------- second review 26/12/2026 ----------

/**
 * Two «sessions» on one PGlite: transactions are not real (BEGIN / COMMIT no-ops) but advisory locks are — held per
 * client until its COMMIT / ROLLBACK; pg_advisory_xact_lock waits, pg_try_advisory_xact_lock answers false when busy.
 */
function lockingPool(db: PGlite) {
  const held = new Map<string, number>();
  let ids = 0, waiting = 0;
  const query = async (sql: string, params: unknown[] = []) => { const r = await db.query<Row>(sql, params); return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length }; };
  const connect = async () => {
    const me = ++ids, mine = new Set<string>();
    const q = async (sql: string, params: unknown[] = []) => {
      if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(sql)) { if (sql !== "BEGIN") { for (const k of mine) held.delete(k); mine.clear(); } return { rows: [] as Row[], rowCount: 0 }; }
      if (sql.includes("advisory_xact_lock")) {
        const k = String(params[0]), busy = () => held.has(k) && held.get(k) !== me;
        if (sql.includes("pg_try_")) { if (busy()) return { rows: [{ ok: false }] as Row[], rowCount: 1 }; }
        else { waiting++; while (busy()) await new Promise((r) => setTimeout(r, 5)); waiting--; }
        held.set(k, me); mine.add(k);
        return { rows: [{ ok: true }] as Row[], rowCount: 1 };
      }
      return query(sql, params);
    };
    return { query: q, release() {} };
  };
  return { pool: { query, connect }, get waiting() { return waiting; } };
}
const until = async (cond: () => boolean | Promise<boolean>) => { for (let i = 0; i < 400 && !(await cond()); i++) await new Promise((r) => setTimeout(r, 5)); };

test("2nd review A1: a password still being created by another run is never deleted as abandoned (per-booking lock); a run for some bookings resolves only theirs", async () => {
  const { db } = await fresh();
  const lp = lockingPool(db);
  await seed(db, { online: true });
  await booking(db, 1);
  let open!: () => void;
  const gate = new Promise<void>((r) => { open = r; });
  const t = fakeTuya({ online: true, hold: () => gate });
  // run A (e.g. «Νέος κωδικός»): Tuya made the password, the reply is slow
  const runA = runDoorCodes(base(lp.pool, t.fetchFn, NOW));
  await until(() => t.passwords.size === 1);
  const pending = (await codesOf(db, 1)).find((c) => c.status === "pending")!;
  assert.ok(pending && Number(pending.updated_at) >= NOW && Number(pending.updated_at) < NOW + MIN, "stamped when written (the run's clock), not at the run's start");
  // run B, for its clock 5 minutes later (another owner-wide run outside the cron lease): the row looks 5 minutes old
  const runB = runDoorCodes(base(lp.pool, t.fetchFn, NOW + 5 * MIN));
  try {
    await until(() => lp.waiting > 0); // B reached the booking's lock (its resolveUncertain is done)
    assert.ok(!t.calls.some((c) => c.method === "DELETE"), "B did not delete A's password");
    assert.equal((await codesOf(db, 1)).find((c) => Number(c.id) === Number(pending.id))?.status, "pending", "left alone: the booking is busy");
  } finally { open(); }
  await Promise.all([runA, runB]);
  const rows = await codesOf(db, 1);
  assert.deepEqual(rows.map((c) => c.status), ["active"], "A's code saved; its marker removed; B made nothing more");
  assert.equal(t.passwords.size, 1, "the guest's password is still on the lock");
  assert.equal(String([...t.passwords.values()][0].name), `CR-1#${pending.id}`);
  // scope: an old uncertain row of booking 1 is not touched by a run for booking 2 (syncBookingDoorCodeSoon) …
  await booking(db, 2, { room: 2 });
  const u = (await db.query<Row>(`INSERT INTO door_codes(owner_id,booking_id,room_id,device_id,purpose,mode,status,created_at,updated_at) VALUES($1,1,1,'lockdev101','booking','online','uncertain',$2,$2) RETURNING id`, [o, NOW])).rows[0];
  t.passwords.set("950", { id: "950", name: `CR-1#${u.id}` });
  await runDoorCodes({ ...base(lp.pool, t.fetchFn, NOW + 10 * MIN), bookingIds: [2] });
  assert.ok(t.passwords.has("950"), "not resolved by a run for another booking");
  // … but by a run for booking 1
  await runDoorCodes({ ...base(lp.pool, t.fetchFn, NOW + 11 * MIN), bookingIds: [1] });
  assert.ok(!t.passwords.has("950"));
  assert.equal((await db.query<Row>(`SELECT status FROM door_codes WHERE id=$1`, [u.id])).rows[0].status, "resolved");
});

test("2nd review A2: a password list Tuya answers in a shape we cannot read leaves the request «uncertain» (never «not_created»)", async () => {
  assert.equal(parseTempPasswords({ total: 3 }), null);
  assert.equal(parseTempPasswords([{ id: 1 }]), null, "an entry without a name: not understood");
  assert.equal(parseTempPasswords(null), null);
  assert.deepEqual(parseTempPasswords([]), [], "a well-formed empty list");
  assert.deepEqual(parseTempPasswords({ list: [{ id: 7, name: "CR-1#3" }] })!.map((p: { id: string; name: string }) => [p.id, p.name]), [["7", "CR-1#3"]]);
  const { db, pool } = await fresh();
  await seed(db, { online: true });
  await booking(db, 1);
  const t = fakeTuya({ online: true, lostReply: 1 });
  await runDoorCodes(base(pool, t.fetchFn, NOW));
  const marker = (await codesOf(db, 1)).find((c) => c.status === "uncertain")!;
  t.garbageList = true;
  await runDoorCodes(base(pool, t.fetchFn, NOW + 3 * MIN));
  let row = (await codesOf(db, 1)).find((c) => Number(c.id) === Number(marker.id))!;
  assert.deepEqual([row.status, String(row.error)], ["uncertain", "check: TUYA_UNREADABLE_PASSWORD_LIST"]);
  assert.equal(t.passwords.size, 1, "the password made at Tuya is still known to be possibly there");
  assert.equal(t.calls.filter((c) => c.path.endsWith("/temp-password")).length, 1, "no second code meanwhile");
  t.garbageList = false;
  await runDoorCodes(base(pool, t.fetchFn, NOW + 6 * MIN));
  row = (await codesOf(db, 1)).find((c) => Number(c.id) === Number(marker.id))!;
  assert.deepEqual([row.status, row.note], ["resolved", "deleted"]);
});

test("2nd review A5: «Νέος κωδικός» that fails after the old code was withdrawn is retried by the cron with automatic codes off", async () => {
  const { db, pool } = await fresh();
  await seed(db, { settings: { enabled: false, leadDays: 7 } });
  await booking(db, 1);
  const t = fakeTuya();
  assert.deepEqual(await regenerateForBooking({ ...base(pool, t.fetchFn, NOW), bookingId: 1, by: "7" }), { ok: true });
  t.failOffline = true;
  assert.deepEqual(await regenerateForBooking({ ...base(pool, t.fetchFn, NOW + MIN), bookingId: 1, by: "7" }), { error: "TUYA_FAILED" });
  let rows = await codesOf(db, 1);
  assert.deepEqual(rows.map((c) => [c.status, Number(c.manual)]), [["superseded", 1], ["failed", 1]], "the old code is gone; the failure is a manual one");
  t.failOffline = false;
  const r1 = await runDoorCodes(base(pool, t.fetchFn, NOW + 5 * MIN));
  assert.equal(r1?.waiting, 1, "backed off first");
  const r2 = await runDoorCodes(base(pool, t.fetchFn, NOW + 20 * MIN));
  assert.equal(r2?.issued, 1, "retried with automatic codes off");
  rows = await codesOf(db, 1);
  assert.deepEqual(rows.filter((c) => c.status === "active").map((c) => Number(c.manual)), [1], "a manual code again (kept by later runs)");
  assert.ok(!rows.some((c) => c.status === "failed"));
  const r3 = await runDoorCodes(base(pool, t.fetchFn, NOW + 30 * MIN));
  assert.deepEqual([r3?.issued, r3?.revoked], [0, 0]);
});

test("2nd review A4 + A6: the message marks exactly the code it carried; a re-send stuck at «sending» is taken again after 10 minutes and flagged", async () => {
  const { db, pool } = await fresh();
  await seed(db);
  await booking(db, 1);
  const t = fakeTuya();
  await runDoorCodes(base(pool, t.fetchFn, NOW));
  const door = await doorCodeForMessage({ pool: pool as never, owner: o, bookingId: 1, lang: "en", unseal, now: NOW });
  const first = (await codesOf(db, 1))[0];
  assert.equal(door?.id, Number(first.id), "the message knows which code it carries");
  // the code is replaced while the message is being sent: the new code is NOT marked sent
  await db.query(`UPDATE bookings SET check_out='2027-07-16' WHERE id=1`);
  await runDoorCodes(base(pool, t.fetchFn, NOW + MIN));
  await markMessageDoorCodeSent(pool, o, door, NOW + 2 * MIN);
  const now2 = (await codesOf(db, 1)).at(-1)!;
  assert.equal(now2.status, "active");
  assert.equal(now2.sent_at, null, "the replacement was not in the message");
  const auto = readFileSync("scripts/run-message-automations.mjs", "utf8");
  assert.doesNotMatch(auto, /UPDATE door_codes SET sent_at=\$3 WHERE owner_id=\$1 AND booking_id=\$2/, "no «whatever is active» update left");
  assert.equal((auto.match(/markMessageDoorCodeSent\(pool,owner,door\)/g) ?? []).length, 2, "e-mail and WhatsApp");
  assert.match(auto, /if\(door\?\.text&&whatsappVariables\(event,values,template\.whatsappTemplate\)\.includes\(door\.text\)\)await markMessageDoorCodeSent/);
  // a re-send claimed by a run that died
  await db.query(`UPDATE door_codes SET resend_state='sending',updated_at=$2 WHERE id=$1`, [now2.id, NOW + 2 * MIN]);
  const sent: string[] = [];
  const sendEmail = async (to: string) => { sent.push(to); };
  await resendCodes({ pool: pool as never, owner: o, unseal, sendEmail, now: NOW + 5 * MIN });
  assert.equal(sent.length, 0, "not within 10 minutes (it may still be sending)");
  const { checkReliability } = await import("../scripts/reliability-core.mjs");
  const flagged = async (now: number) => (await checkReliability({ pool: pool as never, owner: o, now })).areas.flatMap((a: { items: Array<{ key: string }> }) => a.items).some((i: { key: string }) => i.key === `door-resend:${now2.id}`);
  assert.equal(await flagged(NOW + 5 * MIN), false);
  assert.equal(await flagged(NOW + 40 * MIN), true, "stuck for 30 minutes: in the Reliability Center");
  await resendCodes({ pool: pool as never, owner: o, unseal, sendEmail, now: NOW + 13 * MIN });
  assert.deepEqual(sent, ["guest@example.com"]);
  const after = (await codesOf(db, 1)).at(-1)!;
  assert.deepEqual([after.resend_state, Number(after.sent_at)], ["sent", NOW + 13 * MIN]);
});

test("2nd review A3: «Καθαρίστηκε» keeps an online code «withdrawing» (still deleted by the cron, still counted); from a reservation only while it is current", async () => {
  const d = await freshDb();
  harness.db = d;
  harness.user = { id: 7, ownerId: OWNER, username: "rec", role: "reception", permissions: {}, displayName: "Μαρία" };
  await d.query(`INSERT INTO rooms(id,owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES(1,$1,'101','d',2,1,1,'clean')`, [OWNER]);
  await d.query(`INSERT INTO smart_locks(owner_id,device_id,room_id,name,category,enabled,online,updated_at) VALUES($1,'lockdev101',1,'Door 101','jtmspro',1,1,1)`, [OWNER]);
  const now = Date.now();
  const day = (n: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Athens", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(now + n * DAY));
  for (const [id, status, ci, co] of [[1, "confirmed", day(0), day(3)], [2, "cancelled", day(0), day(3)], [3, "checked_out", day(-4), day(-1)]] as const)
    await d.query(`INSERT INTO bookings(id,owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at) VALUES($1,$2,$3,'G',$4,$5,$6,1,1,0,1)`, [id, OWNER, `CR-${id}`, ci, co, status]);
  const code = async (bookingId: number) => Number((await d.query(`INSERT INTO door_codes(owner_id,booking_id,room_id,device_id,purpose,mode,status,tuya_password_id,note,valid_from,valid_to,created_at,updated_at) VALUES($1,$2,1,'lockdev101','booking','online','withdrawing','555','replaced',$3,$4,1,1) RETURNING id`, [OWNER, bookingId, now - DAY, now + 2 * DAY])).rows[0].id);
  const w1 = await code(1), w2 = await code(2), w3 = await code(3);
  const route = loadRoute("app/api/pms/reservations/[id]/door-code/route.ts") as { POST: (r: Request, c: unknown) => Promise<Response> };
  const post = async (id: number, body: unknown) => { const r = await route.POST(new Request(`${ORIGIN}/api/pms/reservations/${id}/door-code`, { method: "POST", headers: { "Content-Type": "application/json", Origin: ORIGIN, "Sec-Fetch-Site": "same-origin" }, body: JSON.stringify(body) }), { params: Promise.resolve({ id: String(id) }) }); return { status: r.status }; };
  assert.equal((await post(1, { action: "cleared", id: w1 })).status, 200);
  const row = (await d.query(`SELECT status,note,cleared_at,cleared_by FROM door_codes WHERE id=$1`, [w1])).rows[0];
  assert.deepEqual([row.status, row.note, Number(row.cleared_by) === 7, Number(row.cleared_at) >= now], ["withdrawing", "replaced", true, true], "still withdrawing: the cron keeps deleting it at Tuya");
  assert.equal((await post(2, { action: "cleared", id: w2 })).status, 403, "a cancelled booking's page: rooms.write only");
  assert.equal((await post(3, { action: "cleared", id: w3 })).status, 403, "a past booking's page: rooms.write only");
  harness.user = { id: 8, ownerId: OWNER, username: "mgr", role: "admin", permissions: {}, displayName: "Γιώργος" }; // Manager
  assert.equal((await post(2, { action: "cleared", id: w2 })).status, 200, "a manager (rooms.write) may");
  const lib = readFileSync("lib/smart-locks.ts", "utf8");
  assert.doesNotMatch(lib, /THEN 'revoked'|cleared_by_staff/);
  harness.db = null; harness.user = null;
});
