// v207 (Corali TV 1.22, zero-touch) — red team: key rotation, firmware / profile capability enforcement and guest
// privacy after a TV is replaced or moved. Real schema (PGlite), simulated TVs with real P-256 keys, and the real
// lib/tv-privacy.ts, lib/tv-commands.ts, lib/tv-messages.ts and the urgent route (transpiled, @/lib/db → PGlite).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { createHash, generateKeyPairSync, sign, randomUUID, type KeyObject } from "node:crypto";
import ts from "typescript";
import { PGlite } from "@electric-sql/pglite";
import * as tv2 from "../scripts/tv2.mjs";
import { CAPABILITIES, CAPABILITY_NAMES, deviceIdOf, signedMessage } from "../scripts/tv2-core.mjs";
import { deviceAccess, mayActAsTv } from "../scripts/tv-device-auth.mjs";
import { approveInstallation, enrollOnSetup, releaseBinding } from "../scripts/tv-identity.mjs";
import { APPROVED_PACKAGES } from "../scripts/tv-privacy-core.mjs";

const o = "hotel-corali", other = "hotel-other", origin = "https://booking.example";
type Row = Record<string, unknown>;
type Q = (sql: string, params?: unknown[]) => Promise<{ rows: Row[]; rowCount: number }>;
type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any

// ─────────────────────────────── database ───────────────────────────────
async function fresh() {
  const pg = new PGlite();
  await pg.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const query: Q = async (sql, params = []) => { const r = await pg.query<Row>(sql, params); return { rows: r.rows, rowCount: r.affectedRows || r.rows.length }; };
  // one connection: transactions and pool clients are serialised (what pg row locks give in production)
  let chain: Promise<void> = Promise.resolve();
  const lock = async () => { let release!: () => void; const prev = chain; chain = new Promise<void>((r) => { release = r; }); await prev; return release; };
  const tx = async <T>(fn: (c: { query: Q }) => Promise<T>): Promise<T> => {
    const release = await lock();
    try { await query("BEGIN"); const r = await fn({ query }); await query("COMMIT"); return r; } catch (e) { await query("ROLLBACK"); throw e; } finally { release(); }
  };
  const pool = { query, connect: async () => { const release = await lock(); return { query, release }; } };
  return { query, tx, pool, c: { query } };
}
type DB = Awaited<ReturnType<typeof fresh>>;

// ─────────────────────── the real lib modules, @/lib/db → the current PGlite ───────────────────────
let cur: DB;
const dbDep = { db: () => cur.pool, withTransaction: (fn: (c: unknown) => Promise<unknown>) => cur.tx(fn as never) };
function load(path: string, deps: Record<string, unknown> = {}) {
  const abs = resolve(path);
  const req = createRequire(abs);
  const js = ts.transpileModule(readFileSync(abs, "utf8"), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  const exports: Record<string, unknown> = {};
  vm.runInNewContext(js, { exports, require: (n: string) => (n in deps ? deps[n] : req(n)), console, Date, JSON, String, Number, Boolean, Math, Map, Set, Array, Error, Promise, Object, RegExp, Buffer, Response, Request, URL, URLSearchParams, Intl }, { filename: abs });
  return exports as Any;
}
const today = "2026-12-01";
const commonDeps = { "@/lib/db": dbDep, "@/lib/tape-chart": { hotelToday: () => today }, "@/lib/tv": { hotelTime: () => "12:00", loadTvSettings: async () => ({}) } };
const notes: { titleEl: string; link?: string }[] = [];
const commands = load("lib/tv-commands.ts", { ...commonDeps, "@/lib/pms-notifications": { pushNotification: async (_c: unknown, _o: string, n: { titleEl: string; link?: string }) => { notes.push(n); } }, "@/lib/tv-pilot": { pilotAvailable: async () => false, pilotRoomTaken: async () => null }, "@/lib/tv-power": { loadPowerSettings: async () => ({ settings: { enabled: false } }), POWER_METHOD_SQL: "COALESCE(power_method, CASE WHEN power_device_id<>'' THEN 'shelly' ELSE 'manual' END)" } });
let pilotOn = false; // v207: the physical-pilot switch (TEST db + hotel-signed file) as lib/tv-pilot.ts would answer
const privacy = load("lib/tv-privacy.ts", { "@/lib/db": dbDep, "@/lib/env": { env: () => ({ PMS_OWNER_ID: o }) }, "@/lib/tv-commands": commands, "@/lib/tv-pilot": { pilotAvailable: async () => pilotOn } });
const messages = load("lib/tv-messages.ts", { ...commonDeps, "@/lib/tv-stay": load("lib/tv-stay.ts", { "./tv-core.ts": load("lib/tv-core.ts") }), "@/lib/tv-messages-core": load("lib/tv-messages-core.ts") });
const urgentRoute = load("app/api/public/tv/[token]/urgent/route.ts", { "@/lib/tv-commands": commands, "@/lib/tv-messages": messages, "@/lib/tv-privacy": privacy });

// ─────────────────────────────── fixtures ───────────────────────────────
async function room(q: Q, code: string, owner = o) {
  const now = Date.now();
  const id = Number((await q(`INSERT INTO rooms(owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,$2,'qa',2,1,10000,'clean') RETURNING id`, [owner, code])).rows[0].id);
  const token = `tok-${code}-${now}-${Math.random().toString(36).slice(2, 10)}`;
  const screen = Number((await q(`INSERT INTO tv_screens(owner_id,room_id,token,created_at,active,privacy_clear,privacy_executor,power_method) VALUES($1,$2,$3,$4,1,1,'tv_agent','android_agent') RETURNING id`, [owner, id, token, now])).rows[0].id);
  return { id, screen, token, code };
}
type Room = Awaited<ReturnType<typeof room>>;
const FW_A = "horizon/fw:11/RP1A/100:user/release-keys", FW_B = "horizon/fw:12/OTA/200:user/release-keys";
const INFO = { manufacturer: "HORIZON", model: "43HQ8590U/D", deviceName: "tv", androidRelease: "11", sdkInt: 30, buildFingerprint: FW_A, appVersion: 23, keySecurity: "TEE" };
const CAPS: Row = {
  volume_control: { mechanisms: ["audiomanager"], permission: true }, settings_lock: { mechanisms: ["menulock"], permission: true },
  standby: { mechanisms: ["device_admin", "black_screen"], permission: true }, wake: { mechanisms: ["wakelock"], permission: true },
  power_control: { mechanisms: ["ir"], permission: true }, privacy_cleanup: { mechanisms: ["self_adb"], permission: true },
  app_update: { mechanisms: ["package_installer"], permission: true }, factory_menu: { mechanisms: ["mediatek_factory"], permission: true },
  language: { mechanisms: ["self_adb_locale"], permission: true },
};
/** The mechanism each capability is verified with in these tests. */
const MECH: Record<string, string> = { volume_control: "audiomanager", settings_lock: "menulock", standby: "device_admin", wake: "wakelock", power_control: "ir", privacy_cleanup: "self_adb", app_update: "package_installer", factory_menu: "mediatek_factory", language: "self_adb_locale" };

function makeTv(info: Row = INFO, caps: Row = CAPS) {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const spki = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const deviceId = deviceIdOf(spki);
  const signAs = (key: KeyObject, id: string, purpose: string, nonce: string, ts: number, body: unknown = null) =>
    sign("sha256", Buffer.from(signedMessage({ owner: o, origin, deviceId: id, purpose, nonce, ts, body })), { key, dsaEncoding: "der" }).toString("base64");
  const signFor = (purpose: string, nonce: string, ts: number, body: unknown = null) => signAs(privateKey, deviceId, purpose, nonce, ts, body);
  return { spki, deviceId, privateKey, info, caps, signFor, signAs };
}
type Tv = ReturnType<typeof makeTv>;
const ch = async (db: DB, id: string, purpose: string) => ((await tv2.issueChallenge(db.c, { owner: o, deviceId: id, purpose })) as Any).nonce as string;
async function registerTv(db: DB, tv: Tv) {
  const pre = deviceIdOf(generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ type: "spki", format: "der" }).toString("base64"));
  const nonce = await ch(db, pre, "register"); const ts = Date.now();
  const payload = JSON.stringify({ spki: tv.spki, device: tv.info, caps: tv.caps, attestation: null });
  return db.tx((c) => tv2.register(c, { owner: o, origin, payload, challengeId: pre, nonce, ts, sig: tv.signFor("register", nonce, ts, payload), ip: "10.0.0.5" })) as Promise<Any>;
}
async function session(db: DB, tv: Tv) {
  const nonce = await ch(db, tv.deviceId, "session"); const ts = Date.now();
  return db.tx((c) => tv2.createSession(c, { owner: o, origin, deviceId: tv.deviceId, nonce, ts, sig: tv.signFor("session", nonce, ts) })) as Promise<Any>;
}
async function ack(db: DB, tv: Tv) {
  const nonce = await ch(db, tv.deviceId, "identify-ack"); const ts = Date.now();
  return db.tx((c) => tv2.identifyAck(c, { owner: o, origin, deviceId: tv.deviceId, nonce, ts, sig: tv.signFor("identify-ack", nonce, ts) })) as Promise<Any>;
}
async function reportTv(db: DB, tv: Tv, info: Row = tv.info, caps: Row = tv.caps) {
  const nonce = await ch(db, tv.deviceId, "report"); const ts = Date.now();
  const payload = JSON.stringify({ device: info, caps });
  return db.tx((c) => tv2.report(c, { owner: o, origin, deviceId: tv.deviceId, payload, nonce, ts, sig: tv.signFor("report", nonce, ts, payload) })) as Promise<Any>;
}
const open = (db: DB, n = 4) => db.tx((c) => tv2.openWindow(c, { owner: o, minutes: 30, maxDevices: n, by: "1" }));
async function correlate(db: DB, tv: Tv) {
  assert.equal((await db.tx((c) => tv2.requestIdentify(c, { owner: o, deviceId: tv.deviceId, by: "1" }))).ok, true);
  assert.equal((await ack(db, tv)).ok, true);
  assert.equal((await db.tx((c) => tv2.confirmMatch(c, { owner: o, deviceId: tv.deviceId, by: "1" }))).ok, true);
}
async function enroll(db: DB, tv: Tv, screen: number, replace = false) {
  await correlate(db, tv);
  return db.tx((c) => tv2.approve(c, { owner: o, deviceId: tv.deviceId, screenId: screen, replace, by: "1" })) as Promise<Any>;
}
const horizonProfile = async (db: DB) => { await tv2.ensureDefaultProfiles(db.c, o); return Number((await db.query(`SELECT id FROM tv_profiles WHERE owner_id=$1 AND match_manufacturer='horizon'`, [o])).rows[0].id); };
/** PASS recorded by user 1 and approved by admin 2, for (capability, mechanism, firmware). */
async function verify(db: DB, pid: number, cap: string, fw = FW_A, mech = MECH[cap]) {
  // privacy_cleanup: only a PASS the TV measured in a supervised trial (the version recorded by the PMS) can certify it
  const pc = cap === "privacy_cleanup";
  const id = Number(((await tv2.recordEvidence(db.c, { evidence: { evidenceRef: "QA: photos + logs of the physical test", appVersion: 23, ...(pc ? { proof: { kind: "cleanup_trial" }, environment: "production" } : {}) }, owner: o, profileId: pid, capability: cap, mechanism: mech, buildFingerprint: fw, result: "PASS", method: "controlled_test", by: "1", measured: pc })) as Any).id);
  assert.equal((await tv2.approveEvidence(db.c, { owner: o, id, by: "2", role: "admin" })).ok, true);
  return id;
}
const verifyAll = async (db: DB, pid: number, fw = FW_A) => { for (const cap of CAPABILITY_NAMES) await verify(db, pid, cap, fw); };
const queue = (db: DB, r: Room, cmd: string) => db.query(`INSERT INTO tv_screen_commands(owner_id,room_id,command,status,created_at,expires_at) VALUES($1,$2,$3,'PENDING',$4,$5) RETURNING id`, [o, r.id, cmd, Date.now(), Date.now() + 600_000]);
const cmdStatus = async (db: DB, r: Room) => (await db.query(`SELECT id,command,status,error FROM tv_screen_commands WHERE room_id=$1 ORDER BY id`, [r.id])).rows;
/** Objects made inside the vm realm have its own prototypes: compare their JSON. */
const plain = (v: unknown) => JSON.parse(JSON.stringify(v));
const tv2Identity = (sess: string, screenId: number) => privacy.tvIdentity(o, screenId, `tv2session:${sess}`, null, 23, null);
/** The TV's 20-second check through the real urgent route. */
async function urgent(r: Room, sess: string | null, qs = "v=23&s=1") {
  const headers: Record<string, string> = sess ? { authorization: `CoraliTV2 ${sess}` } : {};
  const res = await urgentRoute.GET(new Request(`https://booking.example/api/public/tv/${r.token}/urgent?${qs}`, { headers }), { params: Promise.resolve({ token: r.token }) });
  return (await res.json()) as Any;
}
/** Drain every deliverable command of the room (one per check). */
async function drain(r: Room, sess: string) { const out: string[] = []; for (let i = 0; i < 12; i++) { const a = await urgent(r, sess); if (!a.command) break; out.push(a.command.command); } return out; }
async function urgentMessage(db: DB, r: Room, text = "Guest secret: Anna, your taxi is at 10") {
  const m = Number((await db.query(`INSERT INTO tv_messages(owner_id,body_json,urgent,created_at,wake) VALUES($1,$2,1,$3,1) RETURNING id`, [o, JSON.stringify({ en: text }), Date.now()])).rows[0].id);
  await db.query(`INSERT INTO tv_message_rooms(message_id,owner_id,room_id,expires_at) VALUES($1,$2,$3,$4)`, [m, o, r.id, Date.now() + 3_600_000]);
  return m;
}
async function checkout(db: DB, r: Room, ref = "PREV") {
  const now = Date.now();
  const b = Number((await db.query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,$2,'Anna Secret','2026-11-28','2026-12-01','checked_in',$3,1,0,$4,$5) RETURNING id`, [o, ref, r.id, now, now - 30 * 3_600_000])).rows[0].id);
  await db.query(`UPDATE bookings SET status='checked_out',checked_out_at=$2 WHERE id=$1`, [b, now - 60_000]);
  const j = (await db.query(`SELECT id,status FROM tv_privacy_jobs WHERE owner_id=$1 AND booking_id=$2`, [o, b])).rows[0];
  assert.ok(j, "the check-out trigger created a clearing job");
  return Number(j.id);
}
const baselineSeen = (db: DB, r: Room) => db.query(`UPDATE tv_screens SET privacy_baseline_at=$2,privacy_baseline_binding=binding_version WHERE id=$1`, [r.screen, Date.now()]);
const jobRow = async (db: DB, id: number) => (await db.query(`SELECT status,error_code,claim_hash,authorized_at_ms,ready_at_ms,checks FROM tv_privacy_jobs WHERE id=$1`, [id])).rows[0];
const goodReport = (job: number, lease: string, id: Any) => ({
  jobId: job, leaseToken: lease, installId: id.installId, bindingVersion: id.binding, adb: "PASS", baseline: true, baselineState: "VALID",
  baselineBinding: { installId: id.installId, bindingVersion: id.binding, screenId: id.screenId, room: id.roomCode },
  results: APPROVED_PACKAGES.map((p: string) => ({ package: p, status: "CLEARED_LOCAL" })), guestApps: [], guestAppsRead: true, cache: true,
  accounts: 0, profiles: 0, bluetooth: 0, welcome: true,
  protected: { hotelAccount: "PRESENT", hotelAccounts: 1, network: "SAME", lock: "SAME", lockNow: "s3a1h1p3g0e0", lockBase: "s3a1h1p3g0e0", apps: "SAME", protectedGuestApps: 0 },
});

// ═══════════════════════════════ 1. Android key rotation ═══════════════════════════════
test("RT-1 key rotation: reset/reinstall = new key → new PENDING; old ACTIVE keeps its room until replaced; afterwards the old key/session gets nothing; a rotated key inherits nothing without the visual correlation", async () => {
  const db = (cur = await fresh()); const r = await room(db.query, "113"); await open(db, 4);
  const pid = await horizonProfile(db); await verifyAll(db, pid);
  const old = makeTv(); await registerTv(db, old); assert.equal((await enroll(db, old, r.screen)).ok, true);
  const sOld = (await session(db, old)).session as string;
  assert.equal(await tv2.deviceAllows(db.c, o, old.deviceId, "SET_VOLUME"), true, "control: the installed TV is verified");

  // factory reset / reinstall: same physical TV, same model / firmware / caps, NEW keystore key
  const reset = makeTv();
  assert.notEqual(reset.deviceId, old.deviceId);
  assert.deepEqual(await registerTv(db, reset), { ok: true, deviceId: reset.deviceId, status: "PENDING" });
  const pend = await session(db, reset);
  assert.deepEqual([pend.ok, pend.error, pend.session, pend.screenToken, pend.room], [false, "PENDING", undefined, undefined, undefined], "no session, token or room for the new key");
  assert.equal((await tv2.sessionAccess(db.c, { owner: o, session: sOld }))?.roomCode, "113", "old ACTIVE keeps its room");
  assert.equal((await session(db, old)).ok, true, "old one can still open sessions");
  // capabilities are not inherited: same model/firmware/evidence, but PENDING → nothing; a forged tv2 identity → nothing
  for (const what of ["SET_VOLUME", "SCREEN_OFF", "APP_UPDATE", "SHOW_WELCOME", "privacy_cleanup"]) assert.equal(await tv2.deviceAllows(db.c, o, reset.deviceId, what), false, what);
  cur = db;
  const forged = { state: "VERIFIED", code: "", installId: `tv2:${reset.deviceId}`, binding: 1, screenId: r.screen, roomCode: "113" };
  const g = await privacy.tv2CommandGate(o, forged);
  assert.ok(g); for (const cmd of ["SHOW_WELCOME", "SET_VOLUME", "SCREEN_OFF", "SCREEN_ON"]) assert.equal(g(cmd), false, cmd);
  assert.equal(await privacy.tv2Allows(o, forged, "privacy_cleanup"), false);
  // a v207 session cookie never authorises a different device: the old session string does not help the new key
  assert.equal((await tv2.sessionAccess(db.c, { owner: o, session: "0".repeat(64) })), null);

  // no inheritance of the room without the new key's OWN visual correlation
  assert.equal((await db.tx((c) => tv2.approve(c, { owner: o, deviceId: reset.deviceId, screenId: r.screen, replace: true, by: "1" }))).error, "CORRELATION_REQUIRED");
  assert.equal((await db.tx((c) => tv2.confirmMatch(c, { owner: o, deviceId: reset.deviceId, by: "1" }))).error, "NO_IDENTIFY_ACK");
  // the OLD key cannot ack the identify request of the NEW key (and vice versa)
  await db.tx((c) => tv2.requestIdentify(c, { owner: o, deviceId: reset.deviceId, by: "1" }));
  { const nonce = await ch(db, reset.deviceId, "identify-ack"); const ts = Date.now();
    const sig = old.signAs(old.privateKey, reset.deviceId, "identify-ack", nonce, ts);
    assert.equal((await db.tx((c) => tv2.identifyAck(c, { owner: o, origin, deviceId: reset.deviceId, nonce, ts, sig }))).error, "PROOF_FAILED", "old key signing for the new deviceId"); }
  assert.equal((await db.tx((c) => tv2.confirmMatch(c, { owner: o, deviceId: reset.deviceId, by: "1" }))).error, "NO_IDENTIFY_ACK");
  // the 1.21 → 1.22 upgrade path cannot be abused to inherit a 1.22 room (there is no approved 1.21 installation)
  { const nonce = await ch(db, reset.deviceId, "upgrade"); const ts = Date.now(); const installId = randomUUID();
    const payload = JSON.stringify({ installId, spki: reset.spki, device: reset.info, caps: reset.caps });
    assert.equal((await db.tx((c) => tv2.upgrade(c, { owner: o, origin, installId, deviceKey: "a1".repeat(32), payload, nonce, ts, sig: reset.signFor("upgrade", nonce, ts, payload) }))).error, "OLD_IDENTITY_INVALID"); }
  // a stale correlation (> 15 min) does not count either
  assert.equal((await ack(db, reset)).ok, true);
  assert.equal((await db.tx((c) => tv2.confirmMatch(c, { owner: o, deviceId: reset.deviceId, by: "1" }))).ok, true);
  assert.equal((await db.tx((c) => tv2.approve(c, { owner: o, deviceId: reset.deviceId, screenId: r.screen, replace: true, by: "1", now: Date.now() + tv2.CORRELATION_VALID_MS + 1000 }))).error, "CORRELATION_REQUIRED");
  // with a fresh correlation but without an explicit replace: the room keeps its TV
  assert.equal((await db.tx((c) => tv2.approve(c, { owner: o, deviceId: reset.deviceId, screenId: r.screen, by: "1" }))).error, "ROOM_HAS_TV");
  assert.equal((await tv2.sessionAccess(db.c, { owner: o, session: sOld }))?.roomCode, "113");

  // staff replace → the old key and its session get nothing, anywhere
  await queue(db, r, "SET_VOLUME");
  assert.equal((await db.tx((c) => tv2.approve(c, { owner: o, deviceId: reset.deviceId, screenId: r.screen, replace: true, by: "1" }))).ok, true);
  assert.equal(await tv2.sessionAccess(db.c, { owner: o, session: sOld }), null);
  assert.equal((await session(db, old)).error, "DEVICE_CLOSED");
  assert.equal((await reportTv(db, old)).error, "DEVICE_CLOSED");
  assert.equal((await registerTv(db, old)).error, "DEVICE_CLOSED");
  assert.equal((await db.tx((c) => tv2.requestIdentify(c, { owner: o, deviceId: old.deviceId, by: "1" }))).error, "NOT_PENDING");
  assert.equal(await tv2.deviceAllows(db.c, o, old.deviceId, "SET_VOLUME"), false);
  const a = await deviceAccess(db.c, { token: r.token, cookie: `corali_tv2=${sOld}` });
  assert.equal(a?.mode, "guest"); assert.equal(mayActAsTv(a), false);
  assert.equal((await tv2Identity(sOld, r.screen)).state, "MISMATCH");
  const oldCheck = await urgent(r, sOld);
  assert.deepEqual([oldCheck.identity.state, oldCheck.command, oldCheck.urgent, oldCheck.privacy], ["MISMATCH", null, null, null]);
  assert.equal((await cmdStatus(db, r))[0].status, "FAILED", "commands queued for the old TV are not handed to the new one");
  assert.equal((await db.query(`SELECT status FROM tv_devices WHERE device_id=$1`, [old.deviceId])).rows[0].status, "REPLACED");
  // the new key: its own session for 113 only
  const sNew = await session(db, reset);
  assert.deepEqual([sNew.ok, sNew.room], [true, "113"]);
  assert.equal(mayActAsTv(await deviceAccess(db.c, { token: r.token, cookie: `corali_tv2=${sNew.session}` })), true);
});

// ═══════════════════════════════ 2. firmware / model / permission mismatch ═══════════════════════════════
for (const variant of [
  { name: "firmware A → B", info: { ...INFO, buildFingerprint: FW_B }, caps: CAPS, drops: CAPABILITY_NAMES },
  { name: "model change", info: { ...INFO, model: "43HQ9999X" }, caps: CAPS, drops: CAPABILITY_NAMES },
  { name: "manufacturer change", info: { ...INFO, manufacturer: "Xiaomi" }, caps: CAPS, drops: CAPABILITY_NAMES },
  { name: "standby + wake permission lost", info: INFO, caps: { ...CAPS, standby: { mechanisms: ["device_admin", "black_screen"], permission: false }, wake: { mechanisms: [], permission: true } }, drops: ["standby", "wake"] },
]) {
  test(`RT-2 ${variant.name}: affected capabilities drop at once; pending SCREEN_OFF / SET_VOLUME / wake / cleanup / app update are not delivered`, async () => {
    const db = (cur = await fresh()); const r = await room(db.query, "113"); await open(db);
    const pid = await horizonProfile(db); await verifyAll(db, pid);
    const tv = makeTv(); await registerTv(db, tv); await enroll(db, tv, r.screen);
    const s = (await session(db, tv)).session as string;
    await baselineSeen(db, r);
    for (const cap of CAPABILITY_NAMES) assert.equal(s && (await tv2.deviceCapabilities(db.c, o, (await db.query(`SELECT * FROM tv_devices WHERE device_id=$1`, [tv.deviceId])).rows[0]))[cap].state, "SUPPORTED_VERIFIED", `control: ${cap}`);
    // control: before the change, everything is delivered through the real urgent route
    await queue(db, r, "SET_VOLUME");
    assert.equal((await urgent(r, s)).command?.command, "SET_VOLUME");
    // waiting work for the verified TV
    for (const c of ["SCREEN_OFF", "SET_VOLUME", "APP_UPDATE", "SCREEN_ON", "MENU_LOCK"]) await queue(db, r, c);
    await urgentMessage(db, r);
    await db.query(`INSERT INTO tv_sound_policies(owner_id,room_id,default_volume,max_volume,enforce_max,updated_at) VALUES($1,$2,20,40,1,$3)`, [o, r.id, Date.now()]);
    const job = await checkout(db, r);
    // the change
    const rep = await reportTv(db, tv, variant.info, variant.caps);
    assert.equal(rep.changed, true);
    for (const cap of CAPABILITY_NAMES) {
      const st = rep.caps[cap].state;
      if (variant.drops.includes(cap)) { assert.notEqual(st, "SUPPORTED_VERIFIED", cap); if (CAPABILITIES[cap as keyof typeof CAPABILITIES].critical) assert.equal(st, "NEEDS_STAFF", cap); }
    }
    assert.ok((await db.query(`SELECT 1 FROM tv_device_events WHERE device_id=$1 AND kind IN ('device.firmware_changed','device.capabilities_changed')`, [tv.deviceId])).rowCount);
    // queued again after the change (the TV did not check in between)
    for (const c of ["SCREEN_OFF", "SET_VOLUME", "APP_UPDATE"]) await queue(db, r, c);
    const delivered = await drain(r, s);
    // MENU_LOCK is NOT forbidden (server review 2/12/2026): a TV that still has the lock mechanism stays lockable —
    // an OTA / model change must never leave a guest's TV unlocked; locking only restores protection
    const forbidden = variant.drops.includes("volume_control") ? ["SCREEN_OFF", "SCREEN_ON", "SET_VOLUME", "APP_UPDATE"] : ["SCREEN_OFF", "SCREEN_ON"];
    for (const c of forbidden) assert.ok(!delivered.includes(c), `${c} delivered after ${variant.name}: ${delivered}`);
    const rows = await cmdStatus(db, r);
    if (((variant.caps as Any).settings_lock?.mechanisms ?? []).includes("menulock")) for (const x of rows) if (x.command === "MENU_LOCK") assert.ok(!/^CAPABILITY_/.test(String(x.error ?? "")), `the lock is never cancelled for a capability reason after ${variant.name}: ${x.error}`);
    for (const x of rows.slice(1)) if (forbidden.includes(String(x.command))) assert.equal(x.status, "FAILED", `${x.command}`);
    const a = await urgent(r, s);
    assert.equal(a.wake, false, "urgent message does not wake the screen without a verified wake");
    assert.ok(a.urgent, "the message itself is still shown (no capability needed)");
    if (variant.drops.includes("volume_control")) assert.equal(a.policy, null, "no sound policy without verified volume_control");
    if (variant.drops.includes("privacy_cleanup")) {
      assert.equal(a.privacy, null, "no clearing handed out");
      const j = await jobRow(db, job);
      assert.equal(j.status, "NEEDS_STAFF"); assert.ok(["CAPABILITY_CHANGED", "CAPABILITY_NOT_VERIFIED"].includes(String(j.error_code)), String(j.error_code));
    }
  });
}

test("RT-2b evidence for another firmware / model / mechanism / hotel never applies; self-approval and non-admin approval are refused", async () => {
  const db = (cur = await fresh()); const r = await room(db.query, "113"); await open(db);
  const pid = await horizonProfile(db);
  const xiaomi = Number((await db.query(`SELECT id FROM tv_profiles WHERE owner_id=$1 AND match_manufacturer='xiaomi'`, [o])).rows[0].id);
  const tv = makeTv({ ...INFO }, { ...CAPS, standby: { mechanisms: ["device_admin"], permission: true } }); await registerTv(db, tv); await enroll(db, tv, r.screen);
  const dev = async () => (await db.query(`SELECT * FROM tv_devices WHERE device_id=$1`, [tv.deviceId])).rows[0];
  const caps = async () => tv2.deviceCapabilities(db.c, o, await dev()) as Promise<Any>;
  await verify(db, pid, "volume_control", FW_B);                       // other firmware
  await verify(db, xiaomi, "wake", FW_A);                                // other model (same firmware string)
  await verify(db, pid, "standby", FW_A, "black_screen");                // mechanism the TV does not report
  await verify(db, pid, "privacy_cleanup", FW_A, "gateway");             // other mechanism
  // another hotel: its own HORIZON profile with approved PASS for the same firmware, and a row pointing at OUR profile id
  await tv2.ensureDefaultProfiles(db.c, other);
  const opid = Number((await db.query(`SELECT id FROM tv_profiles WHERE owner_id=$1 AND match_manufacturer='horizon'`, [other])).rows[0].id);
  const oid = Number(((await tv2.recordEvidence(db.c, { evidence: { evidenceRef: "QA: photos + logs of the physical test" }, owner: other, profileId: opid, capability: "app_update", mechanism: "package_installer", buildFingerprint: FW_A, result: "PASS", method: "t", by: "1" })) as Any).id);
  assert.equal((await tv2.approveEvidence(db.c, { owner: other, id: oid, by: "2" })).ok, true);
  assert.equal((await tv2.recordEvidence(db.c, { evidence: { evidenceRef: "QA: photos + logs of the physical test" }, owner: other, profileId: pid, capability: "settings_lock", mechanism: "menulock", buildFingerprint: FW_A, result: "PASS", method: "t", by: "1" })).error, "NO_PROFILE", "cross-hotel profile id refused");
  await db.query(`INSERT INTO tv_capability_evidence(owner_id,profile_id,capability,mechanism,build_fingerprint,result,method,at,by_user,approved_at,approved_by) VALUES($1,$2,'settings_lock','menulock',$3,'PASS','t',1,'1',2,'2')`, [other, pid, FW_A]);
  assert.equal((await tv2.approveEvidence(db.c, { owner: o, id: oid, by: "3" })).error, "NOT_APPROVABLE", "another hotel's evidence cannot be approved here");
  const eff = await caps();
  for (const cap of CAPABILITY_NAMES) assert.notEqual(eff[cap].state, "SUPPORTED_VERIFIED", cap);
  assert.match(eff.volume_control.reason, /άλλο firmware/);
  // approval rules: the recorder never; only owner / admin
  const id = Number(((await tv2.recordEvidence(db.c, { evidence: { evidenceRef: "QA: photos + logs of the physical test" }, owner: o, profileId: pid, capability: "settings_lock", mechanism: "menulock", buildFingerprint: FW_A, result: "PASS", method: "t", by: "7" })) as Any).id);
  assert.equal((await tv2.approveEvidence(db.c, { owner: o, id, by: "7", role: "owner" })).error, "SECOND_ADMIN_REQUIRED");
  for (const role of ["reception", "manager", "housekeeping", "staff", "", "Admin"]) assert.equal((await tv2.approveEvidence(db.c, { owner: o, id, by: "8", role })).error, "ADMIN_REQUIRED", role);
  assert.equal((await caps()).settings_lock.state, "NEEDS_STAFF", "unapproved PASS enables nothing");
  // a row self-approved directly in the database still does not count
  await db.query(`UPDATE tv_capability_evidence SET approved_at=1,approved_by=by_user WHERE id=$1`, [id]);
  assert.equal((await caps()).settings_lock.state, "NEEDS_STAFF");
  await db.query(`UPDATE tv_capability_evidence SET approved_at=NULL,approved_by=NULL WHERE id=$1`, [id]);
  assert.equal((await tv2.approveEvidence(db.c, { owner: o, id, by: "8", role: "owner" })).ok, true);
  assert.equal((await caps()).settings_lock.state, "SUPPORTED_VERIFIED", "control: owner approval of another user's PASS works");
  assert.equal((await tv2.approveEvidence(db.c, { owner: o, id, by: "9" })).error, "NOT_APPROVABLE", "no double approval");
});

// ═══════════════════════════════ 3. profile capability enforcement end-to-end ═══════════════════════════════
test("RT-3 unknown model → nothing verified, only harmless commands delivered; SCREEN_OFF follows the room's power_off_mode among verified standby mechanisms; non-tv2 identities unaffected (gate null)", async () => {
  const db = (cur = await fresh()); const r = await room(db.query, "113"), r2 = await room(db.query, "114"); await open(db);
  const pid = await horizonProfile(db); await verifyAll(db, pid);
  // unknown model with every capability claimed, same firmware string as the verified HORIZON evidence
  const acme = makeTv({ ...INFO, manufacturer: "Acme", model: "X1" }); await registerTv(db, acme); await enroll(db, acme, r.screen);
  const sa = (await session(db, acme)) as Any;
  for (const cap of CAPABILITY_NAMES) assert.notEqual(sa.caps[cap].state, "SUPPORTED_VERIFIED", cap);
  assert.match(sa.caps.privacy_cleanup.reason, /άγνωστο μοντέλο/);
  const ida = await tv2Identity(sa.session, r.screen);
  assert.equal(ida.state, "VERIFIED");
  const ga = await privacy.tv2CommandGate(o, ida);
  assert.deepEqual(["SHOW_WELCOME", "NETWORK_DIAGNOSTICS", "SET_VOLUME", "SCREEN_OFF", "SCREEN_ON", "MENU_UNLOCK", "OPEN_FACTORY_MENU", "APP_UPDATE", "FACTORY_RESET", "__proto__", "toString"].map((c) => ga(c)), [true, true, false, false, false, false, false, false, false, false, false]);
  for (const c of ["SET_VOLUME", "SCREEN_OFF", "APP_UPDATE", "MENU_UNLOCK", "SHOW_WELCOME"]) await queue(db, r, c);
  assert.deepEqual(await drain(r, sa.session), ["SHOW_WELCOME"]);
  assert.deepEqual((await cmdStatus(db, r)).filter((x) => x.command !== "SHOW_WELCOME").map((x) => `${x.status}/${x.error}`), Array(4).fill("FAILED/CAPABILITY_NOT_VERIFIED"));

  // HORIZON with standby verified ONLY for device_admin
  const hz = makeTv(); await registerTv(db, hz); await enroll(db, hz, r2.screen);
  const pidRows = await db.query(`SELECT id FROM tv_capability_evidence WHERE profile_id=$1 AND capability='standby'`, [pid]);
  assert.equal(pidRows.rowCount, 1);
  const sh = (await session(db, hz)).session as string;
  const idh = await tv2Identity(sh, r2.screen);
  const offGate = async (mode: string) => { await db.query(`UPDATE tv_screens SET power_off_mode=$2 WHERE id=$1`, [r2.screen, mode]); return (await privacy.tv2CommandGate(o, idh))("SCREEN_OFF"); };
  assert.deepEqual([await offGate("device_admin"), await offGate("black_screen"), await offGate("sleep_key")], [true, false, false]);
  // through the route: sleep_key room → SCREEN_OFF never delivered
  await queue(db, r2, "SCREEN_OFF");
  assert.deepEqual(await drain(r2, sh), []);
  assert.equal((await cmdStatus(db, r2))[0].error, "CAPABILITY_NOT_VERIFIED");
  // black_screen verified as well → black_screen room delivers, sleep_key still not
  await verify(db, pid, "standby", FW_A, "black_screen");
  assert.deepEqual([await offGate("black_screen"), await offGate("sleep_key")], [true, false]);
  await db.query(`UPDATE tv_screens SET power_off_mode='black_screen' WHERE id=$1`, [r2.screen]);
  await queue(db, r2, "SCREEN_OFF");
  assert.deepEqual(await drain(r2, sh), ["SCREEN_OFF"]);

  // non-tv2 identities: the gate is null, the v206 rules apply unchanged
  assert.equal(await privacy.tv2CommandGate(o, null), null);
  assert.equal(await privacy.tv2CommandGate(o, { state: "VERIFIED", code: "", installId: "1b4e28ba-2fa1-4d2a-9f3c-1a2b3c4d5e6f", binding: 1, screenId: r.screen, roomCode: "113" }), null);
  assert.equal(await privacy.tv2Allows(o, { state: "VERIFIED", installId: "1b4e28ba-2fa1-4d2a-9f3c-1a2b3c4d5e6f" }, "privacy_cleanup"), true);
  // a v206 (1.21) room: no tv2 evidence at all, SET_VOLUME / SCREEN_OFF still delivered
  const r3 = await room(db.query, "115"); const iid = "1b4e28ba-2fa1-4d2a-9f3c-1a2b3c4d5e6f", key = "a1".repeat(32);
  await db.query(`UPDATE tv_screens SET install_id=$2,binding_version=1 WHERE id=$1`, [r3.screen, iid]);
  await db.query(`INSERT INTO tv_installations(owner_id,install_id,tv_screen_id,room_id,status,binding_version,first_seen_at,last_seen_at,device_key_hash) VALUES($1,$2,$3,$4,'APPROVED',1,1,1,$5)`, [o, iid, r3.screen, r3.id, createHash("sha256").update(`corali-tv-device:${key}`).digest("hex")]);
  await queue(db, r3, "SET_VOLUME"); await queue(db, r3, "SCREEN_OFF");
  const v206 = async () => (await (await urgentRoute.GET(new Request(`https://booking.example/api/public/tv/${r3.token}/urgent?v=22&s=1&bv=1`, { headers: { "x-corali-install": iid, "x-corali-device-key": key } }), { params: Promise.resolve({ token: r3.token }) })).json()) as Any;
  const a1 = await v206(), a2 = await v206();
  assert.equal(a1.identity.state, "VERIFIED");
  assert.deepEqual([a1.command?.command, a2.command?.command], ["SET_VOLUME", "SCREEN_OFF"]);
});

// ═══════════════════════════════ 4. guest-data cleanup without full evidence ═══════════════════════════════
test("RT-4 cleanup without full evidence → NEEDS_STAFF / CAPABILITY_NOT_VERIFIED, never a lease, never a destructive authorize", async () => {
  const db = (cur = await fresh()); const r = await room(db.query, "113"); await open(db);
  const pid = await horizonProfile(db);
  const tv = makeTv(); await registerTv(db, tv); await enroll(db, tv, r.screen); await baselineSeen(db, r);
  const s = (await session(db, tv)).session as string;
  const id = await tv2Identity(s, r.screen);
  const job = await checkout(db, r);
  const requeue = () => db.query(`UPDATE tv_privacy_jobs SET status='QUEUED',error_code='',next_retry_ms=NULL,claim_hash=NULL,lease_until_ms=NULL WHERE id=$1`, [job]);
  const tryClaim = async (label: string) => {
    await requeue();
    assert.equal(await privacy.agentPrivacyClaim(o, r.id, 23, id), null, `${label}: no clearing`);
    const j = await jobRow(db, job);
    assert.deepEqual([j.status, j.error_code, j.claim_hash], ["NEEDS_STAFF", "CAPABILITY_NOT_VERIFIED", null], label);
    assert.deepEqual(plain(await privacy.agentPrivacyAuthorize(o, r.id, { jobId: job, leaseToken: "f".repeat(64) }, id)), { allowed: false, error: "CAPABILITY_NOT_VERIFIED" }, label);
    // and through the urgent route
    await requeue();
    assert.equal((await urgent(r, s)).privacy, null, `${label}: route`);
    assert.equal((await jobRow(db, job)).status, "NEEDS_STAFF");
  };
  await tryClaim("no evidence");
  // post-certification red team: a TYPED PASS naming the app version, approved by a second admin, never certifies cleanup
  { const t = Number(((await tv2.recordEvidence(db.c, { evidence: { evidenceRef: "QA: photos + logs of the physical test", appVersion: 23, proof: { kind: "cleanup_trial" }, measuredProof: true }, owner: o, profileId: pid, capability: "privacy_cleanup", mechanism: "self_adb", buildFingerprint: FW_A, result: "PASS", method: "controlled_test", by: "1" })) as Any).id);
    assert.equal((await tv2.approveEvidence(db.c, { owner: o, id: t, by: "2", role: "admin" })).ok, true);
    await tryClaim("typed PASS with a version");
    await db.query(`DELETE FROM tv_capability_evidence`); }
  const eid = Number(((await tv2.recordEvidence(db.c, { evidence: { evidenceRef: "QA: photos + logs of the physical test", appVersion: 23, proof: { kind: "cleanup_trial" }, environment: "production" }, owner: o, profileId: pid, capability: "privacy_cleanup", mechanism: "self_adb", buildFingerprint: FW_A, result: "PASS", method: "t", by: "1", measured: true })) as Any).id);
  await tryClaim("PASS not approved");
  await db.query(`UPDATE tv_capability_evidence SET approved_at=1,approved_by='1' WHERE id=$1`, [eid]);
  await tryClaim("PASS self-approved");
  await db.query(`DELETE FROM tv_capability_evidence`);
  await verify(db, pid, "privacy_cleanup", FW_B);
  await tryClaim("PASS for another firmware");
  await verify(db, pid, "privacy_cleanup", FW_A, "gateway");
  await tryClaim("PASS for another mechanism");
  await verify(db, pid, "privacy_cleanup", FW_A);
  await reportTv(db, tv, INFO, { ...CAPS, privacy_cleanup: { mechanisms: ["self_adb"], permission: false } });
  await tryClaim("PASS, but the TV lost the permission");
  await reportTv(db, tv, INFO, CAPS);
  await tv2.recordEvidence(db.c, { evidence: { evidenceRef: "QA: photos + logs of the physical test" }, owner: o, profileId: pid, capability: "privacy_cleanup", mechanism: "self_adb", buildFingerprint: FW_A, result: "FAIL", method: "t", by: "3" });
  await tryClaim("later FAIL");
  await verify(db, pid, "privacy_cleanup", FW_A);
  // control: full evidence → a lease; then a firmware change mid-run → NEEDS_STAFF, authorize refused, no READY
  await requeue();
  const task = await privacy.agentPrivacyClaim(o, r.id, 23, id);
  assert.ok(task?.leaseToken, "control: verified cleanup is handed out");
  { const a = plain(await privacy.agentPrivacyAuthorize(o, r.id, { jobId: job, leaseToken: task.leaseToken }, id)) as { allowed: boolean; removeProfiles?: boolean }; assert.deepEqual([a.allowed, a.removeProfiles], [true, false]); }
  await reportTv(db, tv, { ...INFO, buildFingerprint: "horizon/fw:13/C:user/release-keys" });
  assert.equal((await jobRow(db, job)).status, "NEEDS_STAFF");
  const id2 = await tv2Identity((await session(db, tv)).session, r.screen);
  assert.deepEqual(plain(await privacy.agentPrivacyAuthorize(o, r.id, { jobId: job, leaseToken: task.leaseToken }, id2)), { allowed: false, error: "CAPABILITY_NOT_VERIFIED" });
  const rep = await privacy.agentPrivacyReport(o, r.id, goodReport(job, task.leaseToken, id2), id2);
  assert.notEqual(rep.status, "READY"); assert.equal((await jobRow(db, job)).status, "NEEDS_STAFF");
});

test("RT-4b capability no longer verified between authorize and report (a re-test PASS recorded, not yet approved) must not end READY", async () => {
  const db = (cur = await fresh()); const r = await room(db.query, "113"); await open(db);
  const pid = await horizonProfile(db); await verify(db, pid, "privacy_cleanup");
  const tv = makeTv(); await registerTv(db, tv); await enroll(db, tv, r.screen); await baselineSeen(db, r);
  const id = await tv2Identity((await session(db, tv)).session, r.screen);
  const job = await checkout(db, r);
  const task = await privacy.agentPrivacyClaim(o, r.id, 23, id);
  { const a = plain(await privacy.agentPrivacyAuthorize(o, r.id, { jobId: job, leaseToken: task.leaseToken }, id)) as { allowed: boolean; removeProfiles?: boolean }; assert.deepEqual([a.allowed, a.removeProfiles], [true, false]); }
  // a new (re-test) PASS for the same model/firmware/mechanism, recorded but not approved: the capability is no longer verified
  await tv2.recordEvidence(db.c, { evidence: { evidenceRef: "QA: photos + logs of the physical test", appVersion: 23, proof: { kind: "cleanup_trial" }, environment: "production" }, owner: o, profileId: pid, capability: "privacy_cleanup", mechanism: "self_adb", buildFingerprint: FW_A, result: "PASS", method: "retest", by: "5", measured: true });
  assert.equal(await tv2.deviceAllows(db.c, o, tv.deviceId, "privacy_cleanup"), false);
  const rep = await privacy.agentPrivacyReport(o, r.id, goodReport(job, task.leaseToken, id), id);
  assert.notEqual(rep.status, "READY", "READY accepted while privacy_cleanup is not SUPPORTED_VERIFIED");
});

// ═══════════════════════════════ 5. privacy after replacement / move ═══════════════════════════════
test("RT-5 move / replace: the old device reads nothing of the old room (page, messages, commands, clearing, token); the new device sees only its room", async () => {
  const db = (cur = await fresh()); const r1 = await room(db.query, "113"), r2 = await room(db.query, "114"); await open(db, 4);
  const pid = await horizonProfile(db); await verifyAll(db, pid);
  const a = makeTv(); await registerTv(db, a); await enroll(db, a, r1.screen); await baselineSeen(db, r1);
  const s1 = (await session(db, a)) as Any;
  assert.equal(s1.screenToken, r1.token);
  const job = await checkout(db, r1);
  const id1 = await tv2Identity(s1.session, r1.screen);
  const task = await privacy.agentPrivacyClaim(o, r1.id, 23, id1);
  assert.ok(task?.leaseToken, "A holds the lease of room 113's clearing");
  await urgentMessage(db, r1); await queue(db, r1, "SET_VOLUME");
  // move A to 114
  assert.equal((await db.tx((c) => tv2.move(c, { owner: o, deviceId: a.deviceId, screenId: r2.screen, by: "1" }))).ok, true);
  const s2 = (await session(db, a)) as Any;
  assert.deepEqual([s2.room, s2.screenToken === r1.token, s2.screenToken === r2.token], ["114", false, true], "only the new room's token");
  for (const sess of [s1.session, s2.session]) {
    const acc = await deviceAccess(db.c, { token: r1.token, cookie: `corali_tv2=${sess}` });
    assert.equal(mayActAsTv(acc), false, "no page / messages / requests / assistant of 113");
    const u = await urgent(r1, sess);
    assert.deepEqual([u.identity.state, u.urgent, u.command, u.privacy, u.policy], ["MISMATCH", null, null, null, null]);
  }
  assert.equal((await tv2Identity(s2.session, r1.screen)).code, "WRONG_ROOM");
  assert.equal((await cmdStatus(db, r1))[0].status, "FAILED", "113's commands cancelled on the move");
  // A's lease of 113's clearing: no authorize, no evidence with the moved identity
  const moved = await tv2Identity(s2.session, r1.screen);
  assert.equal((await privacy.agentPrivacyAuthorize(o, r1.id, { jobId: job, leaseToken: task.leaseToken }, moved)).allowed, false);
  assert.notEqual((await privacy.agentPrivacyReport(o, r1.id, goodReport(job, task.leaseToken, id1), moved)).status, "READY");
  assert.equal(mayActAsTv(await deviceAccess(db.c, { token: r2.token, cookie: `corali_tv2=${s2.session}` })), true, "control: A works in 114");
  // a new TV B in 113 sees 113 only
  const b = makeTv(); await registerTv(db, b); assert.equal((await enroll(db, b, r1.screen)).ok, true);
  const sb = (await session(db, b)) as Any;
  assert.equal(sb.screenToken, r1.token);
  assert.equal(mayActAsTv(await deviceAccess(db.c, { token: r1.token, cookie: `corali_tv2=${sb.session}` })), true);
  assert.equal(mayActAsTv(await deviceAccess(db.c, { token: r2.token, cookie: `corali_tv2=${sb.session}` })), false, "B gets nothing of 114");
  assert.equal((await urgent(r2, sb.session)).identity.state, "MISMATCH");
  assert.ok((await urgent(r1, sb.session)).urgent, "B gets 113's message");
});

test("RT-5b v206 actions retire a 1.22 device: release / approve of a 1.21 installation → no session, no commands, no data; a setup-code enrollment alone takes nothing", async () => {
  const db = (cur = await fresh()); const r = await room(db.query, "113"); await open(db, 4);
  const pid = await horizonProfile(db); await verifyAll(db, pid);
  const a = makeTv(); await registerTv(db, a); await enroll(db, a, r.screen);
  const sa = (await session(db, a)).session as string;
  // a 1.21 app with a staff setup code on the 1.22 room: only a PENDING request, the 1.22 device keeps its room
  const iid = "7d444840-9dc0-41e2-b0a1-0123456789ab", key = "b2".repeat(32);
  const en = await db.tx((c) => enrollOnSetup(c as never, { owner: o, screenId: r.screen, installId: iid, version: 22, deviceKey: key }));
  assert.equal((en as Any).state, "PENDING");
  assert.equal((await tv2.sessionAccess(db.c, { owner: o, session: sa }))?.roomCode, "113");
  // staff approve the 1.21 installation → the 1.22 device REPLACED, its session and commands gone
  await queue(db, r, "SET_VOLUME"); await urgentMessage(db, r);
  const inst = Number((await db.query(`SELECT id FROM tv_installations WHERE install_id=$1`, [iid])).rows[0].id);
  assert.equal((await db.tx((c) => approveInstallation(c as never, { owner: o, installationId: inst, staffId: "1" })) as Any).ok, true);
  assert.equal((await db.query(`SELECT status FROM tv_devices WHERE device_id=$1`, [a.deviceId])).rows[0].status, "REPLACED");
  assert.equal(await tv2.sessionAccess(db.c, { owner: o, session: sa }), null);
  const u = await urgent(r, sa);
  assert.deepEqual([u.identity.state, u.urgent, u.command], ["MISMATCH", null, null]);
  assert.equal(mayActAsTv(await deviceAccess(db.c, { token: r.token, cookie: `corali_tv2=${sa}` })), false);
  assert.equal((await session(db, a)).error, "DEVICE_CLOSED");
  assert.equal((await cmdStatus(db, r))[0].status, "PENDING", "(v206 approve leaves the queued command for the 1.21 TV)");
  // release of a 1.22 room → REVOKED
  const r2 = await room(db.query, "114"); const b = makeTv(); await registerTv(db, b); await enroll(db, b, r2.screen);
  const sb = (await session(db, b)).session as string;
  assert.equal((await db.tx((c) => releaseBinding(c as never, { owner: o, screenId: r2.screen, staffId: "1" })) as Any).ok, true);
  assert.equal((await db.query(`SELECT status FROM tv_devices WHERE device_id=$1`, [b.deviceId])).rows[0].status, "REVOKED");
  assert.equal((await urgent(r2, sb)).identity.state, "MISMATCH");
  assert.equal(await tv2.deviceAllows(db.c, o, b.deviceId, "SET_VOLUME"), false);
  assert.equal(await privacy.tv2CommandGate(o, { state: "VERIFIED", installId: `tv2:${b.deviceId}`, screenId: r2.screen }).then((g: Any) => g("SHOW_WELCOME")), false);
});

test("RT-UPD (v207 1.24) the real lib/tv-commands.ts: APP_UPDATE never EXECUTED late or without the target version; unknown target never handed another build; a late report still records the TV's readings", async () => {
  cur = await fresh(); const r = await room(cur.query, "113");
  const now = Date.now(), ACK = 60 * 60_000;
  const ins = async (value: number | null, deliveredAgo: number | null, status = "DELIVERED") => Number((await cur.query(
    `INSERT INTO tv_screen_commands(owner_id,room_id,command,source,status,created_at,expires_at,value,delivered_at) VALUES($1,$2,'APP_UPDATE','manual',$3,$4,$5,$6,$7) RETURNING id`,
    [o, r.id, status, now - (deliveredAgo ?? 0) - 1000, now + 30 * 60_000, value, deliveredAgo === null ? null : now - deliveredAgo])).rows[0].id);
  const st = async (id: number) => (await cur.query(`SELECT status,error FROM tv_screen_commands WHERE id=$1`, [id])).rows[0] as Row;
  // in time, the restarted app reports the target → EXECUTED
  const a = await ins(26, ACK - 60_000);
  assert.equal(await commands.agentReport(o, r.id, a, { status: "EXECUTED", version: 26, detail: "versionCode 26" }), "EXECUTED");
  // in time, but still the old version (refused / power cut / crash) → FAILED, never EXECUTED
  const b = await ins(26, 60_000);
  await commands.agentReport(o, r.id, b, { status: "FAILED", error: "VERSION_NOT_CHANGED", version: 25 });
  assert.deepEqual(await st(b), { status: "FAILED", error: "VERSION_NOT_CHANGED" });
  const b2 = await ins(26, 60_000);
  await commands.agentReport(o, r.id, b2, { status: "EXECUTED", version: 25 });
  assert.equal((await st(b2)).status, "FAILED", "«EXECUTED» with a lower version is FAILED");
  // late (past the ack window, no sweep ran) → UNVERIFIED, never EXECUTED — but the TV's version is recorded
  const c = await ins(26, ACK + 60_000);
  await commands.agentReport(o, r.id, c, { status: "EXECUTED", version: 26, volume: 12 });
  assert.equal((await st(c)).status, "UNVERIFIED");
  const scr = (await cur.query(`SELECT app_version,volume_percent FROM tv_screens WHERE room_id=$1`, [r.id])).rows[0] as Row;
  assert.deepEqual([Number(scr.app_version), Number(scr.volume_percent)], [26, 12], "a late report's readings are kept");
  // an update to a target that is neither the pilot nor exactly TV_APP_LATEST → FAILED at hand-out, no file given
  const d = await ins(29, null, "PENDING"); // 29: neither the pilot (28) nor TV_APP_LATEST (21)
  const ans = await commands.agentCheck(o, r.id, { interactive: true, version: 25, admin: true });
  assert.equal(ans.command, null, "no other build is handed out");
  assert.deepEqual(await st(d), { status: "FAILED", error: "UPDATE_TARGET_UNKNOWN" });
});

test("RT-PILOT (v207 owner 2/12) the physical-test exception: only APP_UPDATE, only with the pilot available, only to a TV reporting self_adb_stream, never after a FAIL — and the capability stays UNVERIFIED", async () => {
  const db = (cur = await fresh()); const r = await room(db.query, "113"); await open(db);
  const pid = await horizonProfile(db);
  const caps = { ...CAPS, app_update: { mechanisms: ["self_adb_stream"], permission: true } };
  const tv = makeTv(INFO, caps); await registerTv(db, tv); await enroll(db, tv, r.screen);
  const s = (await session(db, tv)) as Any;
  const id = await tv2Identity(s.session, r.screen);
  try {
    pilotOn = false;
    assert.equal((await privacy.tv2CommandGate(o, id))("APP_UPDATE"), false, "no pilot (no TEST db / no signed file) → no APP_UPDATE");
    pilotOn = true;
    const g = await privacy.tv2CommandGate(o, id);
    assert.deepEqual(["APP_UPDATE", "SET_VOLUME", "MENU_LOCK", "MENU_UNLOCK", "SCREEN_OFF", "FACTORY_RESET"].map((c) => g(c)), [true, false, true, false, false, false], "only APP_UPDATE is opened (plus MENU_LOCK, which is always allowed to a TV with the lock mechanism); unlock / sound / power stay closed");
    assert.notEqual(s.caps.app_update.state, "SUPPORTED_VERIFIED", "the exception never verifies the capability");
    assert.notEqual(((await session(db, tv)) as Any).caps.app_update.state, "SUPPORTED_VERIFIED");
    // a TV that reports only another mechanism (or none, or no permission) → closed
    await reportTv(db, tv, INFO, { ...caps, app_update: { mechanisms: ["package_installer"], permission: true } });
    assert.equal((await privacy.tv2CommandGate(o, id))("APP_UPDATE"), false, "only self_adb_stream");
    await reportTv(db, tv, INFO, { ...caps, app_update: { mechanisms: ["self_adb_stream"], permission: false } });
    assert.equal((await privacy.tv2CommandGate(o, id))("APP_UPDATE"), false, "permission required");
    await reportTv(db, tv, INFO, caps);
    assert.equal((await privacy.tv2CommandGate(o, id))("APP_UPDATE"), true);
    // a FAIL recorded for self_adb_stream on this firmware → no more pilot updates (staff decide the next step)
    await tv2.recordEvidence(db.c, { evidence: { evidenceRef: "QA: photos + logs of the physical test" }, owner: o, profileId: pid, capability: "app_update", mechanism: "self_adb_stream", buildFingerprint: FW_A, result: "FAIL", method: "physical_test", by: "1" });
    assert.equal((await privacy.tv2CommandGate(o, id))("APP_UPDATE"), false, "after a FAIL the exception is closed");
    // the old path install can never come back through old evidence
    assert.equal(((await tv2.recordEvidence(db.c, { evidence: { evidenceRef: "QA: photos + logs of the physical test" }, owner: o, profileId: pid, capability: "app_update", mechanism: "self_adb", buildFingerprint: FW_A, result: "PASS", method: "t", by: "1" })) as Any).error, "INVALID_CAPABILITY");
    await db.query(`INSERT INTO tv_capability_evidence(owner_id,profile_id,capability,mechanism,build_fingerprint,result,method,at,by_user,approved_at,approved_by) VALUES($1,$2,'app_update','self_adb',$3,'PASS','legacy',1,'1',2,'2')`, [o, pid, FW_A]);
    await reportTv(db, tv, INFO, { ...caps, app_update: { mechanisms: ["self_adb_stream", "self_adb"], permission: true } });
    assert.notEqual(((await session(db, tv)) as Any).caps.app_update.state, "SUPPORTED_VERIFIED", "an old approved self_adb row verifies nothing");
  } finally {
    pilotOn = false;
  }
});

test("1.26 profile security: PROTECTED only with every Android user locked in THIS report AND the TV's own watch recent; SECURITY DEGRADED notified once per episode after 3 min; a silent TV with its screen on is swept to DEGRADED, a TV asleep is not", async () => {
  cur = await fresh(); const r = await room(cur.query, "113");
  notes.length = 0;
  const sec = async () => (await cur.query(`SELECT security_state,error,degraded_reason FROM tv_lock_watch WHERE room_id=$1`, [r.id])).rows[0] as Row;
  // time passes: move the stored episode start / last report back (no clock tricks)
  const ago = (ms: number) => cur.query(`UPDATE tv_lock_watch SET degraded_since=degraded_since-$2, seen_at=seen_at-$2 WHERE room_id=$1`, [r.id, ms]);
  const check = (menuLock: string | null, age: number | null, error: string | null = null, version = 27, interactive = true) =>
    commands.agentCheck(o, r.id, { interactive, version, admin: true, menuLock, lockWatch: { age, error } });
  // an app without the watch (< 1.26): not monitored, never «protected»
  await check("s3a0h0p3g0e0", 10, null, 26);
  assert.equal((await sec()).security_state, "NOT_MONITORED");
  await check("s3a0h0p3g0e0uL", 30);
  assert.equal((await sec()).security_state, "PROTECTED");
  // a 1.26 report WITHOUT the users code is no lock state (never the older state from the database)
  await check("s3a0h0p3g0e0", 30);
  assert.deepEqual([(await sec()).security_state, (await sec()).degraded_reason], ["SECURITY_DEGRADED", "STATE_UNKNOWN"]);
  await check(null, 30);
  assert.equal((await sec()).security_state, "SECURITY_DEGRADED", "no lock reading at all → not confirmed");
  await check("s3a0h0p3g0e0uL", 30);
  assert.equal((await sec()).security_state, "PROTECTED");
  assert.equal(notes.length, 0, "short episodes (a restart, one missing reading) do not notify");
  // a guest added a profile (user open): DEGRADED at once, notified only once it lasted 3 min
  await check("s3a0h0p3g0e0uM", 20);
  assert.equal((await sec()).security_state, "SECURITY_DEGRADED");
  await ago(2 * 60_000); await check("s3a0h0p3g0e0uM", 20);
  assert.equal(notes.length, 0);
  await ago(61_000); await check("s3a0h0p3g0e0uM", 20);
  assert.equal(notes.length, 1); assert.match(notes[0].titleEl, /TV 113: SECURITY DEGRADED — ένας χρήστης \/ προφίλ Android είναι ξεκλείδωτος/); assert.equal(notes[0].link, "/pms/tv#tv-rooms");
  await ago(60_000); await check("s3a0h0p3g0e0u?", 10, "USERS_UNREADABLE");
  assert.equal(notes.length, 1, "one notification per episode");
  assert.equal((await sec()).error, "USERS_UNREADABLE");
  // the TV's own watch locked the new profile → PROTECTED; a new episode notifies again after 3 min
  await check("s3a0h0p3g0e0uL", 5);
  assert.equal((await sec()).security_state, "PROTECTED");
  await check("s3a0h0p3g0e0uL", 600);
  await ago(3 * 60_000 + 1); await check("s3a0h0p3g0e0uL", 600);
  assert.equal(notes.length, 2, "a stale watch is a new episode");
  // all users open WITHOUT an unlock from the PMS → an alarm (UNEXPECTED_UNLOCK), never «unlocked on purpose»
  await check("s1a0h0p1g0e0uU", 5);
  assert.deepEqual([(await sec()).security_state, (await sec()).degraded_reason], ["SECURITY_DEGRADED", "UNEXPECTED_UNLOCK"]);
  // inside the window of an unlock the PMS executed (its relock minutes) → UNLOCKED (not an alarm)
  const t = Date.now();
  await cur.query(`INSERT INTO tv_screen_commands(owner_id,room_id,command,source,status,created_at,expires_at,finished_at,value) VALUES($1,$2,'MENU_UNLOCK','manual','EXECUTED',$3,$4,$3,15)`, [o, r.id, t, t + 60_000]);
  await check("s1a0h0p1g0e0uU", 5);
  assert.equal((await sec()).security_state, "UNLOCKED");
  await cur.query(`UPDATE tv_screen_commands SET finished_at=finished_at-$2 WHERE room_id=$1 AND command='MENU_UNLOCK'`, [r.id, 18 * 60_000]);
  await check("s1a0h0p1g0e0uU", 5);
  assert.equal((await sec()).degraded_reason, "UNEXPECTED_UNLOCK", "after its window (15 min + 2) it is unexpected again");
  // the TV goes silent with its screen OFF (standby, Wi-Fi asleep): never an alarm
  await check("s3a0h0p3g0e0uL", 5, null, 27, false);
  await ago(10 * 60_000);
  assert.equal(await commands.sweepSilentLockWatch(o), 0, "asleep in standby");
  // silent with its screen ON → after 5 min the sweep marks it DEGRADED (TV_OFFLINE) and notifies once
  await check("s3a0h0p3g0e0uL", 5, null, 27, true);
  await ago(2 * 60_000);
  assert.equal(await commands.sweepSilentLockWatch(o), 0, "not yet");
  await ago(4 * 60_000);
  assert.equal(await commands.sweepSilentLockWatch(o), 1);
  assert.equal(await commands.sweepSilentLockWatch(o), 0, "once");
  assert.equal((await sec()).security_state, "SECURITY_DEGRADED");
  assert.match(notes.at(-1)!.titleEl, /η TV δεν επικοινωνεί/);
  // DEGRADED, then silent before its 3 min passed: the sweep still notifies once (never lost)
  await check("s3a0h0p3g0e0uL", 5);
  await check("s3a0h0p3g0e0uM", 5);
  const before = notes.length;
  assert.equal(await commands.sweepSilentLockWatch(o), 0, "not 3 min yet");
  await ago(3 * 60_000 + 1);
  assert.equal(await commands.sweepSilentLockWatch(o), 1);
  assert.equal(notes.length, before + 1); assert.match(notes.at(-1)!.titleEl, /ένας χρήστης \/ προφίλ Android είναι ξεκλείδωτος/);
  assert.equal(await commands.sweepSilentLockWatch(o), 0, "once");
  // a waiting MENU_LOCK is never cancelled by a later command of the room (locking only restores protection)
  const lockCmd = await commands.queueCommand(o, r.id, "MENU_LOCK", "manual", null);
  await commands.queueCommand(o, r.id, "VOLUME_UP", "manual", null);
  assert.equal((await cur.query(`SELECT status FROM tv_screen_commands WHERE id=$1`, [lockCmd.id])).rows[0].status, "PENDING");
  // the route reads lw / le strictly (no free text); the watchdog heartbeat runs the sweep
  const route = readFileSync("app/api/public/tv/[token]/urgent/route.ts", "utf8");
  assert.match(route, /lockWatch: \/\^-\?\\d\{1,7\}\$\/\.test\(q\.get\("lw"\)/);
  assert.match(route, /\/\^\[A-Z0-9_\]\{1,40\}\$\/\.test\(q\.get\("le"\)/);
  assert.match(readFileSync("app/api/monitoring/heartbeat/route.ts", "utf8"), /maybeSweepSilentLockWatch\(process\.env\.PMS_OWNER_ID/);
});

// ═══════════════════ v207 (owner 4/12/2026): the SUPERVISED check-out clearing test ═══════════════════
test("RT-CT supervised cleanup trial: owner-verified, TEST db (production: «RT-CT prod»), empty room, the room's LATEST NEEDS_STAFF job only, 30′; never VERIFIED by itself; a check-in or expiry ends it; no command rides on it", async () => {
  const db = (cur = await fresh()); const r = await room(db.query, "113"); await open(db);
  const pid = await horizonProfile(db);
  const tv = makeTv(); await registerTv(db, tv); await enroll(db, tv, r.screen); await baselineSeen(db, r);
  const id = await tv2Identity((await session(db, tv)).session, r.screen);
  const start = (x: Record<string, unknown> = {}) => db.tx((c) => tv2.startCleanupTrial(c, { owner: o, roomId: r.id, by: "1", role: "owner", ownerVerified: true, ...x })) as Promise<Any>;
  await db.query(`CREATE TABLE corali_test_environment (owner_id TEXT PRIMARY KEY, created_at BIGINT NOT NULL, note TEXT NOT NULL)`);
  await db.query(`INSERT INTO corali_test_environment VALUES($1,1,'test')`, [o]);
  // no check-out yet → nothing to test
  assert.equal((await start()).error, "NO_JOB");
  const older = await checkout(db, r, "OLD");
  const job = await checkout(db, r, "NEW");
  assert.equal(await privacy.agentPrivacyClaim(o, r.id, 23, id), null, "not verified: no clearing");
  for (const j of [older, job]) assert.deepEqual([(await jobRow(db, j)).status, (await jobRow(db, j)).error_code], ["NEEDS_STAFF", "CAPABILITY_NOT_VERIFIED"]);
  // who / where
  assert.equal((await start({ role: "admin" })).error, "OWNER_VERIFICATION_REQUIRED");
  assert.equal((await start({ ownerVerified: false })).error, "OWNER_VERIFICATION_REQUIRED");
  // a guest in the room
  const g = Number((await db.query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,'G','Guest','2026-12-01','2026-12-03','checked_in',$2,1,0,$3,$3) RETURNING id`, [o, r.id, Date.now()])).rows[0].id);
  assert.equal((await start()).error, "ROOM_OCCUPIED");
  await db.query(`DELETE FROM tv_privacy_jobs WHERE booking_id=$1`, [g]); await db.query(`DELETE FROM bookings WHERE id=$1`, [g]);
  // a FAIL on this firmware
  const f = Number(((await tv2.recordEvidence(db.c, { evidence: {}, owner: o, profileId: pid, capability: "privacy_cleanup", mechanism: "self_adb", buildFingerprint: FW_A, result: "FAIL", method: "t", by: "3" })) as Any).id);
  assert.equal((await start()).error, "FAILED_ON_FIRMWARE");
  await db.query(`DELETE FROM tv_capability_evidence WHERE id=$1`, [f]);
  for (const j of [older, job]) await db.query(`UPDATE tv_privacy_jobs SET status='NEEDS_STAFF',error_code='CAPABILITY_NOT_VERIFIED' WHERE id=$1`, [j]);
  // a staff-settled latest job is not reopened
  await db.query(`UPDATE tv_privacy_jobs SET staff_checked_at_ms=1 WHERE id=$1`, [job]);
  assert.equal((await start()).error, "NO_JOB");
  await db.query(`UPDATE tv_privacy_jobs SET staff_checked_at_ms=NULL WHERE id=$1`, [job]);

  // owner 18/12/2026: the trial is no longer limited to the TEST database (see «RT-CT prod» for production)
  const t = await start();
  assert.deepEqual([t.ok, t.jobId, t.mechanism], [true, job, "self_adb"]);
  assert.equal((await start()).error, "TRIAL_RUNNING");
  assert.deepEqual(plain(await tv2.cleanupAllowance(db.c, o, tv.deviceId)), { allowed: true, onlyJobId: job });
  await db.query(`DELETE FROM corali_test_environment`);
  assert.deepEqual(plain(await tv2.cleanupAllowance(db.c, o, tv.deviceId)), { allowed: false, onlyJobId: null }, "marker gone → the running trial stops");
  await db.query(`INSERT INTO corali_test_environment VALUES($1,1,'test')`, [o]);
  // nothing becomes verified, no command rides on it, and the general check stays VERIFIED-only
  assert.notEqual((await tv2.deviceCapabilities(db.c, o, (await db.query(`SELECT * FROM tv_devices WHERE device_id=$1`, [tv.deviceId])).rows[0])).privacy_cleanup.state, "SUPPORTED_VERIFIED");
  for (const cmd of ["SET_VOLUME", "SCREEN_OFF", "MENU_UNLOCK", "APP_UPDATE", "privacy_cleanup"]) assert.equal(await tv2.deviceAllows(db.c, o, tv.deviceId, cmd), false, cmd);
  const dev = async () => (await db.query(`SELECT * FROM tv_devices WHERE device_id=$1`, [tv.deviceId])).rows[0];
  assert.equal(await tv2.activeCleanupTrial(db.c, o, await dev(), Date.now() + tv2.CLEANUP_TRIAL_MS + 1000), null, "expired");
  // a report of the TV (same firmware) does not stop the trial's job
  await reportTv(db, tv);
  assert.equal((await jobRow(db, job)).status, "NEEDS_STAFF", "still waiting for the TV (claimable)");
  // ONLY the trial's job is handed out; the older one stays with staff
  await db.query(`UPDATE tv_privacy_jobs SET status='QUEUED',error_code='' WHERE id=$1`, [older]);
  const task = await privacy.agentPrivacyClaim(o, r.id, 23, id);
  assert.equal(task?.id, job, "the trial's job, not the older one");
  assert.deepEqual([(await jobRow(db, older)).status, (await jobRow(db, older)).error_code], ["NEEDS_STAFF", "CAPABILITY_NOT_VERIFIED"]);
  assert.deepEqual(plain(await privacy.agentPrivacyAuthorize(o, r.id, { jobId: older, leaseToken: task.leaseToken }, id)), { allowed: false, error: "CAPABILITY_NOT_VERIFIED" }, "another job's id");
  assert.equal(plain(await privacy.agentPrivacyAuthorize(o, r.id, { jobId: job, leaseToken: task.leaseToken }, id)).allowed, true);
  await reportTv(db, tv);
  assert.equal((await jobRow(db, job)).status, "RUNNING", "a same-firmware report does not abort the running trial job");
  const rep = await privacy.agentPrivacyReport(o, r.id, goodReport(job, task.leaseToken, id), id);
  assert.equal(rep.ok, true, JSON.stringify(rep));
  // a clean run under a trial is NEVER «clean» (READY / VERIFIED_CLEAN): staff look at the evidence
  assert.notEqual(rep.status, "READY");
  assert.deepEqual([(await jobRow(db, job)).status, (await jobRow(db, job)).error_code, (await jobRow(db, job)).ready_at_ms], ["NEEDS_STAFF", "CLEANUP_TRIAL_RESULT", null]);
  assert.ok((((await jobRow(db, job)).checks as Any).pending as string[]).includes("CLEANUP_TRIAL_RESULT"));
  assert.notEqual((await tv2.deviceCapabilities(db.c, o, await dev())).privacy_cleanup.state, "SUPPORTED_VERIFIED", "the trial verifies nothing");
  // one run only: the trial ends with its job's result, the job is not handed out again, nor re-trialled
  assert.equal(await tv2.activeCleanupTrial(db.c, o, await dev()), null, "ended with the result");
  assert.equal(await privacy.agentPrivacyClaim(o, r.id, 23, id), null);
  assert.equal((await jobRow(db, job)).error_code, "CLEANUP_TRIAL_RESULT");
  assert.equal((await start()).error, "NO_JOB");

  // a check-in after the start ends it for good (not a pause), even once the guest has left
  const job2 = await checkout(db, r, "N2");
  assert.equal(await privacy.agentPrivacyClaim(o, r.id, 23, id), null);
  const t0 = Date.now() + 2000;
  assert.equal((await start({ now: t0 })).ok, true);
  assert.ok(await tv2.activeCleanupTrial(db.c, o, await dev(), t0 + 10));
  const g2 = Number((await db.query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,'G2','Guest','2026-12-01','2026-12-03','checked_in',$2,1,0,$3,$3) RETURNING id`, [o, r.id, t0 + 20])).rows[0].id);
  assert.equal(await tv2.activeCleanupTrial(db.c, o, await dev(), t0 + 30), null, "a guest checked in");
  await db.query(`UPDATE bookings SET status='checked_out',checked_out_at=$2 WHERE id=$1`, [g2, t0 + 40]);
  assert.equal(await tv2.activeCleanupTrial(db.c, o, await dev(), t0 + 50), null, "still ended after the guest left");
  // an unclaimed trial left its job at CLEANUP_TRIAL: a new trial may be started for it (the room's latest job)
  const job3 = (await db.query(`SELECT id FROM tv_privacy_jobs WHERE owner_id=$1 AND booking_id=$2`, [o, g2])).rows[0].id;
  await db.query(`UPDATE tv_privacy_jobs SET status='NEEDS_STAFF',error_code='CLEANUP_TRIAL' WHERE id=$1`, [job3]);
  assert.ok(Number(job3) > job2);
  const t1 = t0 + 5000;
  assert.equal((await start({ now: t1 })).jobId, Number(job3));
  assert.ok(await tv2.activeCleanupTrial(db.c, o, await dev(), t1 + 10));
  // a firmware change after the start ends it for good
  await db.query(`INSERT INTO tv_device_events(owner_id,device_id,kind,detail_json,at) VALUES($1,$2,'device.firmware_changed','{}',$3)`, [o, tv.deviceId, t1 + 20]);
  assert.equal(await tv2.activeCleanupTrial(db.c, o, await dev(), t1 + 30), null, "firmware changed");
});

test("RT-CT2 approving a supervised cleanup trial: only the owner (verified), only the room's clean trial result → privacy_cleanup VERIFIED; then every check-out clears automatically", async () => {
  const db = (cur = await fresh()); const r = await room(db.query, "113"); await open(db);
  await horizonProfile(db);
  const tv = makeTv(); await registerTv(db, tv); await enroll(db, tv, r.screen); await baselineSeen(db, r);
  const id = await tv2Identity((await session(db, tv)).session, r.screen);
  await db.query(`CREATE TABLE corali_test_environment (owner_id TEXT PRIMARY KEY, created_at BIGINT NOT NULL, note TEXT NOT NULL)`);
  await db.query(`INSERT INTO corali_test_environment VALUES($1,1,'test')`, [o]);
  const approve = (x: Record<string, unknown> = {}) => db.tx((c) => tv2.confirmCleanupTrial(c, { owner: o, roomId: r.id, by: "1", role: "owner", ownerVerified: true, ...x })) as Promise<Any>;
  const withNet = (x: Any) => ({ ...x, protected: { ...x.protected, internet: "VALIDATED" } });
  const dev = async () => (await db.query(`SELECT * FROM tv_devices WHERE device_id=$1`, [tv.deviceId])).rows[0];
  const state = async () => (await tv2.deviceCapabilities(db.c, o, await dev())).privacy_cleanup.state;
  const job = await checkout(db, r, "T1");
  assert.equal(await privacy.agentPrivacyClaim(o, r.id, 23, id), null);
  assert.equal((await approve()).error, "NO_TRIAL_RESULT", "no trial ran");
  assert.equal(((await db.tx((c) => tv2.startCleanupTrial(c, { owner: o, roomId: r.id, by: "1", role: "owner", ownerVerified: true }))) as Any).ok, true);
  const task = await privacy.agentPrivacyClaim(o, r.id, 23, id);
  assert.equal(plain(await privacy.agentPrivacyAuthorize(o, r.id, { jobId: job, leaseToken: task.leaseToken }, id)).allowed, true);
  // a partial run (something else pending) is never approvable
  const rep = await privacy.agentPrivacyReport(o, r.id, withNet(goodReport(job, task.leaseToken, id)), id);
  assert.equal(rep.status, "NEEDS_STAFF");
  assert.ok(await tv2.cleanupTrialResult(db.c, o, await dev()));
  // who / where
  assert.equal((await approve({ role: "admin" })).error, "OWNER_VERIFICATION_REQUIRED");
  assert.equal((await approve({ ownerVerified: false })).error, "OWNER_VERIFICATION_REQUIRED");
  // another pending item on the job → not approvable
  const saved = (await db.query(`SELECT checks FROM tv_privacy_jobs WHERE id=$1`, [job])).rows[0].checks;
  await db.query(`UPDATE tv_privacy_jobs SET checks=jsonb_set(checks,'{pending}','["CLEANUP_TRIAL_RESULT","ACCOUNT_OTHER_TYPE"]'::jsonb) WHERE id=$1`, [job]);
  assert.equal((await approve()).error, "NO_TRIAL_RESULT");
  await db.query(`UPDATE tv_privacy_jobs SET checks=$2::jsonb WHERE id=$1`, [job, JSON.stringify(saved)]);
  // a staff-settled result is not approvable either
  await db.query(`UPDATE tv_privacy_jobs SET staff_checked_at_ms=1 WHERE id=$1`, [job]);
  assert.equal((await approve()).error, "NO_TRIAL_RESULT");
  await db.query(`UPDATE tv_privacy_jobs SET staff_checked_at_ms=NULL WHERE id=$1`, [job]);
  assert.notEqual(await state(), "SUPPORTED_VERIFIED");
  // post-certification red team: the app was updated after the trial → its result is not approved for the new version
  await reportTv(db, tv, { ...tv.info, appVersion: 24 }, tv.caps);
  assert.equal(await tv2.cleanupTrialResult(db.c, o, await dev()), null, "the trial ran on another app version");
  assert.equal((await approve()).error, "NO_TRIAL_RESULT");
  await reportTv(db, tv, { ...tv.info, appVersion: 23 }, tv.caps);
  const ok = await approve();
  assert.deepEqual([ok.ok, ok.approved, ok.mode, ok.jobId], [true, true, "owner_verified", job], JSON.stringify(ok));
  assert.equal(await state(), "SUPPORTED_VERIFIED");
  const ev = (await db.query(`SELECT evidence_json,result,method,approved_at FROM tv_capability_evidence WHERE id=$1`, [ok.id])).rows[0];
  assert.equal(JSON.parse(String(ev.evidence_json)).measuredProof, true);
  assert.equal(JSON.parse(String(ev.evidence_json)).proof.kind, "cleanup_trial");
  assert.ok(Number((await db.query(`SELECT staff_checked_at_ms FROM tv_privacy_jobs WHERE id=$1`, [job])).rows[0].staff_checked_at_ms) > 0, "the reviewed trial job is settled");
  assert.equal((await approve()).error, "ALREADY_VERIFIED");
  // from now on: the next check-out clears automatically (no trial), and its clean run is READY
  const job2 = await checkout(db, r, "T2");
  const t2 = await privacy.agentPrivacyClaim(o, r.id, 23, id);
  assert.equal(t2?.id, job2, "automatic after check-out");
  assert.equal(plain(await privacy.agentPrivacyAuthorize(o, r.id, { jobId: job2, leaseToken: t2.leaseToken }, id)).allowed, true);
  assert.equal((await privacy.agentPrivacyReport(o, r.id, withNet(goodReport(job2, t2.leaseToken, id)), id)).status, "READY");
  // post-certification review (item 7): certified for the EXACT Corali TV version of the approved trial
  assert.equal(JSON.parse(String(ev.evidence_json)).appVersion, 23, "the approved trial records the app version");
  await reportTv(db, tv, { ...tv.info, appVersion: 24 }, tv.caps);
  assert.notEqual(await state(), "SUPPORTED_VERIFIED", "another Corali TV version is not certified");
  assert.match(String((await tv2.deviceCapabilities(db.c, o, await dev())).privacy_cleanup.reason), /άλλη έκδοση Corali TV/);
  const job3 = await checkout(db, r, "T3");
  assert.equal(await privacy.agentPrivacyClaim(o, r.id, 24, id), null, "no automatic clearing on an uncertified version");
  assert.equal((await db.query(`SELECT status,error_code FROM tv_privacy_jobs WHERE id=$1`, [job3])).rows[0].error_code, "CAPABILITY_NOT_VERIFIED");
  await reportTv(db, tv, { ...tv.info, appVersion: 23 }, tv.caps);
  assert.equal(await state(), "SUPPORTED_VERIFIED", "back on the certified version: certified again");
});

test("RT-CT prod (owner 18/12/2026: «όλα από το PMS»): the supervised cleanup trial runs in PRODUCTION too — recorded as production, VERIFIED there only; a change of PMS environment pauses the trial and blocks its result", async () => {
  const db = (cur = await fresh()); const r = await room(db.query, "112"); await open(db);
  await horizonProfile(db);
  const tv = makeTv(); await registerTv(db, tv); await enroll(db, tv, r.screen); await baselineSeen(db, r);
  const id = await tv2Identity((await session(db, tv)).session, r.screen);
  // production: no TEST marker table at all
  const start = () => db.tx((c) => tv2.startCleanupTrial(c, { owner: o, roomId: r.id, by: "1", role: "owner", ownerVerified: true })) as Promise<Any>;
  const approve = (x: Record<string, unknown> = {}) => db.tx((c) => tv2.confirmCleanupTrial(c, { owner: o, roomId: r.id, by: "1", role: "owner", ownerVerified: true, ...x })) as Promise<Any>;
  const withNet = (x: Any) => ({ ...x, protected: { ...x.protected, internet: "VALIDATED" } });
  const dev = async () => (await db.query(`SELECT * FROM tv_devices WHERE device_id=$1`, [tv.deviceId])).rows[0];
  const state = async () => (await tv2.deviceCapabilities(db.c, o, await dev())).privacy_cleanup.state;
  // the same safeguards as in test: owner + fresh verification, a check-out waiting, an empty room
  assert.equal((await start()).error, "NO_JOB");
  const job = await checkout(db, r, "P1");
  assert.equal((await db.tx((c) => tv2.startCleanupTrial(c, { owner: o, roomId: r.id, by: "1", role: "admin", ownerVerified: true })) as Any).error, "OWNER_VERIFICATION_REQUIRED");
  assert.equal((await db.tx((c) => tv2.startCleanupTrial(c, { owner: o, roomId: r.id, by: "1", role: "owner", ownerVerified: false })) as Any).error, "OWNER_VERIFICATION_REQUIRED");
  const g = Number((await db.query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,'G','Guest','2026-12-01','2026-12-03','checked_in',$2,1,0,$3,$3) RETURNING id`, [o, r.id, Date.now()])).rows[0].id);
  assert.equal((await start()).error, "ROOM_OCCUPIED");
  await db.query(`DELETE FROM tv_privacy_jobs WHERE booking_id=$1`, [g]); await db.query(`DELETE FROM bookings WHERE id=$1`, [g]);
  await db.query(`UPDATE tv_privacy_jobs SET status='NEEDS_STAFF',error_code='CAPABILITY_NOT_VERIFIED' WHERE id=$1`, [job]);
  const t = await start();
  assert.deepEqual([t.ok, t.jobId], [true, job], JSON.stringify(t));
  const trialEv = (await db.query(`SELECT detail_json FROM tv_device_events WHERE device_id=$1 AND kind='capability.cleanup_trial' ORDER BY id DESC LIMIT 1`, [tv.deviceId])).rows[0];
  assert.equal(JSON.parse(String(trialEv.detail_json)).environment, "production", "the trial records where it runs");
  assert.deepEqual(plain(await tv2.cleanupAllowance(db.c, o, tv.deviceId)), { allowed: true, onlyJobId: job });
  // a switch of PMS environment while it runs (a TEST marker appears) ends it
  await db.query(`CREATE TABLE corali_test_environment (owner_id TEXT PRIMARY KEY, created_at BIGINT NOT NULL, note TEXT NOT NULL)`);
  await db.query(`INSERT INTO corali_test_environment VALUES($1,1,'test')`, [o]);
  assert.deepEqual(plain(await tv2.cleanupAllowance(db.c, o, tv.deviceId)), { allowed: false, onlyJobId: null }, "another environment → the trial stops");
  await db.query(`DROP TABLE corali_test_environment`);
  // the TV runs the one job of the trial; the owner approves its clean result → VERIFIED in production
  const task = await privacy.agentPrivacyClaim(o, r.id, 23, id);
  assert.equal(task?.id, job);
  assert.equal(plain(await privacy.agentPrivacyAuthorize(o, r.id, { jobId: job, leaseToken: task.leaseToken }, id)).allowed, true);
  assert.equal((await privacy.agentPrivacyReport(o, r.id, withNet(goodReport(job, task.leaseToken, id)), id)).status, "NEEDS_STAFF");
  // the result of a production trial is not approvable in another environment
  await db.query(`CREATE TABLE corali_test_environment (owner_id TEXT PRIMARY KEY, created_at BIGINT NOT NULL, note TEXT NOT NULL)`);
  await db.query(`INSERT INTO corali_test_environment VALUES($1,1,'test')`, [o]);
  assert.equal(await tv2.cleanupTrialResult(db.c, o, await dev()), null);
  assert.equal((await approve()).error, "NO_TRIAL_RESULT");
  await db.query(`DROP TABLE corali_test_environment`);
  assert.equal((await approve({ role: "admin" })).error, "OWNER_VERIFICATION_REQUIRED");
  const ok = await approve();
  assert.deepEqual([ok.ok, ok.approved, ok.jobId], [true, true, job], JSON.stringify(ok));
  assert.equal(await state(), "SUPPORTED_VERIFIED");
  const ev = (await db.query(`SELECT evidence_json FROM tv_capability_evidence WHERE id=$1`, [ok.id])).rows[0];
  assert.equal(JSON.parse(String(ev.evidence_json)).environment, "production");
  // next check-out: automatic
  const job2 = await checkout(db, r, "P2");
  assert.equal((await privacy.agentPrivacyClaim(o, r.id, 23, id))?.id, job2, "automatic after check-out in production");
  // a production certification is not one of a test PMS
  await db.query(`CREATE TABLE corali_test_environment (owner_id TEXT PRIMARY KEY, created_at BIGINT NOT NULL, note TEXT NOT NULL)`);
  await db.query(`INSERT INTO corali_test_environment VALUES($1,1,'test')`, [o]);
  assert.notEqual(await state(), "SUPPORTED_VERIFIED");
});

test("RT-CT3 final quality gate: a 1.29 trial records the account-cleanup APK (version + SHA-256) and the test environment; an account removal is approvable only with the account-selection evidence; any change of APK or environment ends the certification", async () => {
  const db = (cur = await fresh()); const r = await room(db.query, "113"); await open(db);
  await horizonProfile(db);
  const SHA = "702b16c5af94389cf6ab1aaf4fbe5ed96760e81fe35ef550c624d54961dfd27c";
  const comp = (sha = SHA) => ({ ...CAPS, privacy_cleanup: { mechanisms: ["self_adb"], permission: true, component: { versionCode: 2, sha256: sha } } });
  const tv = makeTv({ ...INFO, appVersion: 30 }, comp()); await registerTv(db, tv); await enroll(db, tv, r.screen); await baselineSeen(db, r);
  const id = await tv2Identity((await session(db, tv)).session, r.screen);
  await db.query(`CREATE TABLE corali_test_environment (owner_id TEXT PRIMARY KEY, created_at BIGINT NOT NULL, note TEXT NOT NULL)`);
  await db.query(`INSERT INTO corali_test_environment VALUES($1,1,'test')`, [o]);
  const approve = () => db.tx((c) => tv2.confirmCleanupTrial(c, { owner: o, roomId: r.id, by: "1", role: "owner", ownerVerified: true })) as Promise<Any>;
  const dev = async () => (await db.query(`SELECT * FROM tv_devices WHERE device_id=$1`, [tv.deviceId])).rows[0];
  const caps = async () => tv2.deviceCapabilities(db.c, o, await dev());
  const job = await checkout(db, r, "T1");
  assert.equal(await privacy.agentPrivacyClaim(o, r.id, 30, id), null, "not certified yet");
  { const st = (await db.tx((c) => tv2.startCleanupTrial(c, { owner: o, roomId: r.id, by: "1", role: "owner", ownerVerified: true }))) as Any; assert.equal(st.ok, true, JSON.stringify(st)); }
  const task = await privacy.agentPrivacyClaim(o, r.id, 30, id);
  assert.equal(plain(await privacy.agentPrivacyAuthorize(o, r.id, { jobId: job, leaseToken: task.leaseToken }, id)).allowed, true);
  const rep = { ...goodReport(job, task.leaseToken, id), protected: { ...goodReport(job, task.leaseToken, id).protected, internet: "VALIDATED" } };
  assert.equal((await privacy.agentPrivacyReport(o, r.id, rep, id)).status, "NEEDS_STAFF");
  assert.ok(await tv2.cleanupTrialResult(db.c, o, await dev()), "a clean trial result");
  // the run (as stored) removed one guest account, but the component's account-selection evidence is missing
  const ck = (await db.query(`SELECT checks FROM tv_privacy_jobs WHERE id=$1`, [job])).rows[0].checks;
  const base = typeof ck === "string" ? JSON.parse(ck) : ck;
  await db.query(`UPDATE tv_privacy_jobs SET checks=$2::jsonb WHERE id=$1`, [job, JSON.stringify({ ...base, accountsRemoved: 1, accountEvidence: [] })]);
  assert.equal(await tv2.cleanupTrialResult(db.c, o, await dev()), null, "1.29+: an account removal without the selection evidence is not approvable");
  assert.equal((await approve()).error, "NO_TRIAL_RESULT");
  // review 4: the evidence must be consistent — «target was active» without the switch made / without the target released
  for (const bad of ["#1:pack=p;t0.sw=0;act=target;h.sw=1", "#1:pack=p;t0.sw=0;act=target;h.sw=1;switched=1;t1.sw=0", "#1:pack=p;t0.sw=0;act=other"]) {
    await db.query(`UPDATE tv_privacy_jobs SET checks=$2::jsonb WHERE id=$1`, [job, JSON.stringify({ ...base, accountsRemoved: 1, accountEvidence: [bad] })]);
    assert.equal(await tv2.cleanupTrialResult(db.c, o, await dev()), null, bad);
  }
  const evid = "#1:pack=xiaomi-river-34-4.7.URTMIXM-el;t0.sw=0;act=target;h.sw=1;switched=1;t1.sw=1";
  await db.query(`UPDATE tv_privacy_jobs SET checks=$2::jsonb WHERE id=$1`, [job, JSON.stringify({ ...base, accountsRemoved: 1, accountEvidence: [evid] })]);
  // the APK changed after the trial started → not approvable
  await reportTv(db, tv, tv.info, comp("e".repeat(64)));
  assert.equal(await tv2.cleanupTrialResult(db.c, o, await dev()), null, "another APK than the trial's");
  await reportTv(db, tv, tv.info, comp());
  const ok = await approve();
  assert.equal(ok.ok, true, JSON.stringify(ok));
  const ev = JSON.parse(String((await db.query(`SELECT evidence_json FROM tv_capability_evidence WHERE id=$1`, [ok.id])).rows[0].evidence_json));
  assert.deepEqual([ev.appVersion, ev.component, ev.environment, ev.selectorPacks, ev.proof.activeStates], [30, `v2:${SHA}`, "test", ["xiaomi-river-34-4.7.URTMIXM-el"], ["target"]]);
  assert.equal(JSON.stringify(ev).includes("@"), false, "no e-mail / name in the evidence");
  assert.equal((await caps()).privacy_cleanup.state, "SUPPORTED_VERIFIED");
  // any change of scope: another APK SHA-256, the APK removed, the PMS environment → not verified, back → verified
  await reportTv(db, tv, tv.info, comp("e".repeat(64)));
  assert.match(String((await caps()).privacy_cleanup.reason), /άλλο πρόσθετο λογαριασμών/);
  const job2 = await checkout(db, r, "T2");
  assert.equal(await privacy.agentPrivacyClaim(o, r.id, 30, id), null, "no automatic clearing with another APK");
  assert.equal((await db.query(`SELECT error_code FROM tv_privacy_jobs WHERE id=$1`, [job2])).rows[0].error_code, "CAPABILITY_NOT_VERIFIED");
  await reportTv(db, tv, tv.info, comp());
  assert.equal((await caps()).privacy_cleanup.state, "SUPPORTED_VERIFIED");
  await db.query(`DELETE FROM corali_test_environment`);
  assert.match(String((await caps()).privacy_cleanup.reason), /άλλο περιβάλλον PMS/, "a certification of the test PMS is not one of production");
});
