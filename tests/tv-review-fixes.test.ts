// Review 13/12/2026 of the simplified Corali TV page (self-check, emergency unlock, gate): one test per finding.
// self-check after a firmware / app change, and the owner's EMERGENCY unlock. Real schema (PGlite), simulated TV key.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { generateKeyPairSync, sign } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import * as tv2 from "../scripts/tv2.mjs";
import { signedMessage, deviceIdOf } from "../scripts/tv2-core.mjs";

const o = "hotel-corali", origin = "https://booking.example";
type Row = Record<string, unknown>;
async function fresh() {
  const db = new PGlite();
  await db.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const query = async (sql: string, params: unknown[] = []) => { const r = await db.query<Row>(sql, params); return { rows: r.rows, rowCount: r.affectedRows || r.rows.length }; };
  let chain: Promise<void> = Promise.resolve();
  const tx = async <T>(fn: (c: { query: typeof query }) => Promise<T>): Promise<T> => {
    let release!: () => void; const prev = chain; chain = new Promise<void>((r) => { release = r; }); await prev;
    try { await query("BEGIN"); const r = await fn({ query }); await query("COMMIT"); return r; } catch (e) { await query("ROLLBACK"); throw e; } finally { release(); }
  };
  return { c: { query }, query, tx };
}
type DB = Awaited<ReturnType<typeof fresh>>;
async function room(q: DB["query"], code: string) {
  const now = Date.now();
  const id = Number((await q(`INSERT INTO rooms(owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,$2,'qa',2,1,10000,'clean') RETURNING id`, [o, code])).rows[0].id);
  const screen = Number((await q(`INSERT INTO tv_screens(owner_id,room_id,token,created_at,active) VALUES($1,$2,$3,$4,1) RETURNING id`, [o, id, `tok-${code}-${now}-abcdefgh`, now])).rows[0].id);
  return { id, screen, code };
}
const FW_A = "horizon/fw:11/RP1A/100:user/release-keys", FW_B = "horizon/fw:11/RP1A/200:user/release-keys";
const INFO = { manufacturer: "HORIZON", model: "43HQ8590U/D", deviceName: "tv", androidRelease: "11", sdkInt: 30, buildFingerprint: FW_A, appVersion: 30, keySecurity: "TEE" };
const CAPS = {
  volume_control: { mechanisms: ["audiomanager"], permission: true }, settings_lock: { mechanisms: ["menulock"], permission: true },
  language: { mechanisms: ["self_adb_locale"], permission: true }, standby: { mechanisms: ["device_admin"], permission: true }, wake: { mechanisms: ["wakelock"], permission: true },
};
function makeTv(caps: Row = CAPS) {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const spki = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const deviceId = deviceIdOf(spki);
  const signFor = (purpose: string, nonce: string, ts: number, body: unknown = null) => sign("sha256", Buffer.from(signedMessage({ owner: o, origin, deviceId, purpose, nonce, ts, body })), { key: privateKey, dsaEncoding: "der" }).toString("base64");
  return { spki, deviceId, caps, signFor };
}
type Tv = ReturnType<typeof makeTv>;
const ch = async (db: DB, tv: Tv, purpose: string) => ((await tv2.issueChallenge(db.c, { owner: o, deviceId: tv.deviceId, purpose })) as unknown as { nonce: string }).nonce;
async function registerTv(db: DB, tv: Tv) {
  const pre = deviceIdOf(Buffer.from(generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ type: "spki", format: "der" })).toString("base64"));
  const nonce = ((await tv2.issueChallenge(db.c, { owner: o, deviceId: pre, purpose: "register" })) as unknown as { nonce: string }).nonce; const ts = Date.now();
  const payload = JSON.stringify({ spki: tv.spki, device: INFO, caps: tv.caps, attestation: null });
  return db.tx((c) => tv2.register(c, { owner: o, origin, payload, challengeId: pre, nonce, ts, sig: tv.signFor("register", nonce, ts, payload), ip: "10.0.0.5" }));
}
async function session(db: DB, tv: Tv) {
  const nonce = await ch(db, tv, "session"); const ts = Date.now();
  return db.tx((c) => tv2.createSession(c, { owner: o, origin, deviceId: tv.deviceId, nonce, ts, sig: tv.signFor("session", nonce, ts) }));
}
async function reportTv(db: DB, tv: Tv, info: Row, caps: Row = tv.caps) {
  const nonce = await ch(db, tv, "report"); const ts = Date.now();
  const payload = JSON.stringify({ device: info, caps });
  return db.tx((c) => tv2.report(c, { owner: o, origin, deviceId: tv.deviceId, payload, nonce, ts, sig: tv.signFor("report", nonce, ts, payload) }));
}
async function enrolled(code = "113", caps: Row = CAPS) {
  const db = await fresh(); const r = await room(db.query, code);
  await db.tx((c) => tv2.openWindow(c, { owner: o, minutes: 30, maxDevices: 2, by: "1" })); await tv2.ensureDefaultProfiles(db.c, o);
  const tv = makeTv(caps); await registerTv(db, tv);
  assert.equal((await db.tx((c) => tv2.requestIdentify(c, { owner: o, deviceId: tv.deviceId, by: "1" }))).ok, true);
  await session(db, tv);
  const nonce = await ch(db, tv, "identify-ack"); const ts = Date.now();
  assert.equal((await db.tx((c) => tv2.identifyAck(c, { owner: o, origin, deviceId: tv.deviceId, nonce, ts, sig: tv.signFor("identify-ack", nonce, ts) }))).ok, true);
  assert.equal((await db.tx((c) => tv2.confirmMatch(c, { owner: o, deviceId: tv.deviceId, by: "1" }))).ok, true);
  assert.equal((await db.tx((c) => tv2.approve(c, { owner: o, deviceId: tv.deviceId, screenId: r.screen, by: "1" }))).ok, true);
  await reportTv(db, tv, INFO);
  await db.query(`UPDATE tv_screens SET volume_percent=40, screen_seen_at=$2 WHERE id=$1`, [r.screen, Date.now()]);
  return { db, r, tv };
}
const dev = async (db: DB, tv: Tv) => (await db.query(`SELECT * FROM tv_devices WHERE device_id=$1`, [tv.deviceId])).rows[0];
const caps = async (db: DB, tv: Tv) => tv2.deviceCapabilities(db.c, o, await dev(db, tv));
/** Verified on firmware A (an owner-verified measured PASS), then the TV updates itself to firmware B → DRIFT. */
async function drifted() {
  const x = await enrolled();
  const p = await tv2.profileFor(x.db.c, o, await dev(x.db, x.tv));
  for (const [capability, mechanism] of [["volume_control", "audiomanager"], ["settings_lock", "menulock"], ["language", "self_adb_locale"]]) {
    const rec = await tv2.recordEvidence(x.db.c, { owner: o, profileId: Number(p!.id), capability, mechanism, buildFingerprint: FW_A, result: "PASS", method: "physical_test", evidence: { proof: { kind: "trial" } }, deviceId: x.tv.deviceId, by: "1", measured: true }) as unknown as { id: number };
    assert.equal((await tv2.approveEvidence(x.db.c, { owner: o, id: rec.id, by: "1", role: "owner", ownerVerified: true })).ok, true);
  }
  assert.equal((await caps(x.db, x.tv)).settings_lock.state, "SUPPORTED_VERIFIED");
  await reportTv(x.db, x.tv, { ...INFO, buildFingerprint: FW_B });
  const c = await caps(x.db, x.tv);
  for (const k of ["volume_control", "settings_lock", "language"]) { assert.notEqual(c[k].state, "SUPPORTED_VERIFIED", k); assert.match(c[k].reason, /^επαληθευμένο μόνο σε άλλο firmware/, k); }
  return x;
}
type Cmd = { id: number; command: string; status: string; source: string; value: number | null; not_before: number | null; error: string };
const cmds = async (db: DB, roomId: number) => (await db.query(`SELECT id,command,status,source,value,not_before,error FROM tv_screen_commands WHERE owner_id=$1 AND room_id=$2 ORDER BY id`, [o, roomId])).rows.map((r) => ({ ...r, id: Number(r.id), value: r.value === null ? null : Number(r.value), not_before: r.not_before === null ? null : Number(r.not_before) })) as unknown as Cmd[];
const L = "s3a0h0p3g0e0", U = "s1a0h0p1g0e0";
/** The TV answering each self-check step with a read-back (good = it really changed). */
async function answer(db: DB, c: Cmd, good = true) {
  const t = Date.now();
  const text = c.command === "MENU_UNLOCK" ? `before=${L} after=${U} adb=` : c.command === "MENU_LOCK" ? `before=${U} after=${L} adb=`
    : c.command === "SET_LANGUAGE" ? (c.value === 2 ? (good ? "before=el-GR after=en-US" : "before=el-GR after=el-GR") : (good ? "before=en-US after=el-GR" : "before=el-GR after=el-GR")) : "";
  const vol = c.command === "SET_VOLUME" ? c.value : null;
  await db.query(`UPDATE tv_screen_commands SET status='EXECUTED',delivered_at=$2,finished_at=$2,result_text=$3,result_volume=$4 WHERE id=$1`, [c.id, t, text, vol]);
}
const tick = (db: DB, tv: Tv, now = Date.now()) => db.tx((c) => tv2.selfCheckTick(c, { owner: o, deviceId: tv.deviceId, now }));
import { roomStatus, controlReason, type SDevice, type SScreen } from "../app/pms/tv/room-status.ts";

const steps = async (db: DB, roomId: number) => (await cmds(db, roomId)).filter((c) => c.source === "selfcheck");
const owner = { by: "1", manual: true, role: "owner", stepUpVerified: true };

test("#1 the self-check never covers a capability with a FAIL / REVOKED record on the current firmware (nor anything without a profile)", async () => {
  const x = await drifted();
  const p = await tv2.profileFor(x.db.c, o, await dev(x.db, x.tv));
  await x.db.tx((c) => tv2.revokeCapability(c, { owner: o, profileId: Number(p!.id), capability: "settings_lock", mechanism: "menulock", buildFingerprint: FW_B, reason: "lock broken on B", by: "1" }));
  await tv2.recordEvidence(x.db.c, { owner: o, profileId: Number(p!.id), capability: "language", mechanism: "self_adb_locale", buildFingerprint: FW_B, result: "FAIL", method: "physical_test", evidence: {}, deviceId: x.tv.deviceId, by: "1" });
  const t = await tick(x.db, x.tv);
  assert.ok(t.started, "volume still drifted: the run starts");
  const list = await steps(x.db, x.r.id);
  assert.ok(!list.some((c) => c.command === "MENU_UNLOCK"), "a revoked lock is never unlocked by the run");
  assert.ok(!list.some((c) => c.command === "SET_LANGUAGE"), "a FAILED capability on this firmware is not re-run");
  assert.deepEqual(list.map((c) => c.command), ["SET_VOLUME", "SET_VOLUME", "MENU_LOCK"], "only a final lock");
  const ids = await tv2.selfCheckCommandIds(x.db.c, o, await dev(x.db, x.tv));
  assert.ok([...ids].every((id) => list.find((c) => c.id === id)!.command !== "MENU_UNLOCK"));
  // no matched profile: nothing at all
  const y = await enrolled("120");
  await y.db.query(`UPDATE tv_devices SET model='UNKNOWN-MODEL' WHERE device_id=$1`, [y.tv.deviceId]);
  assert.equal((await y.db.tx((c) => tv2.startSelfCheck(c, { owner: o, deviceId: y.tv.deviceId, ...owner }))).error, "NOTHING_TO_CHECK");
  // the never-proven TV: all three (the same «retrial» rule as the room card)
  const z = await enrolled("121");
  assert.equal((await z.db.tx((c) => tv2.startSelfCheck(c, { owner: o, deviceId: z.tv.deviceId, ...owner }))).ok, true);
  assert.deepEqual([...new Set((await steps(z.db, z.r.id)).map((c) => c.command))], ["SET_VOLUME", "SET_LANGUAGE", "MENU_UNLOCK", "MENU_LOCK"]);
});

test("#2 a TV is never moved mid-run or while unlocked; the abort lock goes to the room the TV is in NOW", async () => {
  const x = await drifted();
  const r2 = await room(x.db.query, "200");
  await tick(x.db, x.tv);
  for (const c of await steps(x.db, x.r.id)) { await answer(x.db, c); if (c.command === "MENU_UNLOCK") break; }
  const mv = await x.db.tx((c) => tv2.move(c, { owner: o, deviceId: x.tv.deviceId, screenId: r2.screen, by: "1" }));
  assert.equal(mv.error, "SELFCHECK_RUNNING");
  // re-bound some other way (e.g. replaced by hand): the abort lock follows the TV
  const d = await dev(x.db, x.tv);
  await x.db.query(`UPDATE tv_screens SET install_id=NULL WHERE id=$1`, [x.r.screen]);
  await x.db.query(`UPDATE tv_screens SET install_id=$2, binding_version=$3 WHERE id=$1`, [r2.screen, `tv2:${x.tv.deviceId}`, Number(d.binding_version)]);
  await x.db.query(`UPDATE tv_devices SET tv_screen_id=$2 WHERE device_id=$1`, [x.tv.deviceId, r2.screen]);
  const res = (await tick(x.db, x.tv)).finished!;
  assert.deepEqual([res.status, res.reason], ["ABORTED", "DEVICE_CHANGED"]);
  const lock = (await cmds(x.db, r2.id)).find((c) => c.id === res.lockId)!;
  assert.deepEqual([lock.command, lock.status], ["MENU_LOCK", "PENDING"], "the lock is queued in the NEW room");
  // unlocked (emergency): no move until it is locked
  const y = await enrolled("130");
  const r3 = await room(y.db.query, "131");
  await y.db.tx((c) => tv2.emergencyUnlock(c, { owner: o, roomId: y.r.id, reason: "help guest", by: "1", role: "owner", ownerVerified: true }));
  assert.equal((await y.db.tx((c) => tv2.move(c, { owner: o, deviceId: y.tv.deviceId, screenId: r3.screen, by: "1" }))).error, "TV_UNLOCKED");
  await y.db.query(`UPDATE tv_screen_commands SET status='EXECUTED' WHERE room_id=$1`, [y.r.id]);
  await y.db.query(`UPDATE tv_screens SET menu_lock_state='UNLOCKED' WHERE id=$1`, [y.r.screen]);
  assert.equal((await y.db.tx((c) => tv2.move(c, { owner: o, deviceId: y.tv.deviceId, screenId: r3.screen, by: "1" }))).error, "TV_UNLOCKED");
  await y.db.query(`UPDATE tv_screens SET menu_lock_state='LOCKED' WHERE id=$1`, [y.r.screen]);
  assert.equal((await y.db.tx((c) => tv2.move(c, { owner: o, deviceId: y.tv.deviceId, screenId: r3.screen, by: "1" }))).ok, true);
  assert.match(readFileSync("scripts/tv2.mjs", "utf8"), /const SC_NOT_TV = \[[^\]]*"DEVICE_UNBOUND"\]/);
});

test("#3 «Ξανά έλεγχος»: owner / admin only, only drifted / never-proven capabilities, password + 2FA when it unlocks", async () => {
  const x = await drifted();
  await tick(x.db, x.tv);
  for (const c of await steps(x.db, x.r.id)) await answer(x.db, c);
  await tick(x.db, x.tv);
  const go = (y: Row) => x.db.tx((c) => tv2.startSelfCheck(c, { owner: o, deviceId: x.tv.deviceId, by: "5", manual: true, ...y }));
  assert.equal((await go({ role: "reception", stepUpVerified: true })).error, "OWNER_ADMIN_ONLY");
  assert.equal((await go({ role: null })).error, "OWNER_ADMIN_ONLY");
  const noStep = await go({ role: "admin" }) as unknown as { error: string; needsStepUp: boolean };
  assert.deepEqual([noStep.error, noStep.needsStepUp], ["STEP_UP_REQUIRED", true], "the run would unlock: password + 2FA first");
  assert.equal(Number((await x.db.query(`SELECT count(*)::int n FROM tv_device_events WHERE kind='selfcheck.run'`)).rows[0].n), 1, "nothing started");
  // everything verified: nothing to (re)check — a manual run cannot unlock a verified TV
  await x.db.tx((c) => tv2.confirmSelfCheck(c, { owner: o, deviceId: x.tv.deviceId, by: "1", role: "owner", ownerVerified: true }));
  assert.equal((await go({ role: "owner", stepUpVerified: true })).error, "NOTHING_TO_CHECK");
  const route = readFileSync("app/api/pms/tv-devices/route.ts", "utf8");
  assert.match(route, /if \(x\.action === "selfcheck_rerun"\) \{\s*if \(u\.role !== "owner" && u\.role !== "admin"\) return[^\n]*OWNER_ADMIN_ONLY/);
  assert.match(route, /verifyStepUp\(owner, u\.id, "tv\.selfcheck_rerun", x\.stepUp, \{ requireSecondFactor: true \}\)/);
  assert.match(route, /startSelfCheck\(c, \{ owner, deviceId: x\.deviceId, by, manual: true, role: u\.role, stepUpVerified \}\)/);
});

test("#4 every tv-profiles action that can end in an owner_verified approval needs the account's 2FA", () => {
  const route = readFileSync("app/api/pms/tv-profiles/route.ts", "utf8");
  const set = /const OWNER_VERIFIED_ACTIONS = new Set\(\[([^\]]+)\]\)/.exec(route)![1];
  for (const a of ["confirm_selfcheck", "start_trials", "confirm_tests", "confirm_test", "start_trial", "approve_evidence", "confirm_cleanup_trial"]) assert.ok(set.includes(`"${a}"`), a);
  assert.match(route, /verifyStepUp\(owner, u\.id, `tv_profiles\.\$\{x\.action\}`, x\.stepUp, \{ requireSecondFactor: OWNER_VERIFIED_ACTIONS\.has\(x\.action\) \}\)/);
});

test("#5 the emergency limit counts only unlocks that were not cancelled; a newer command never supersedes an emergency / relock", async () => {
  const x = await enrolled();
  for (let i = 0; i < 3; i++) {
    assert.equal((await x.db.tx((c) => tv2.emergencyUnlock(c, { owner: o, roomId: x.r.id, reason: "help guest", by: "1", role: "owner", ownerVerified: true }))).ok, true);
    await x.db.query(`UPDATE tv_screen_commands SET status='CANCELLED',error='SUPERSEDED' WHERE source='emergency'`);
  }
  assert.equal((await x.db.tx((c) => tv2.emergencyUnlock(c, { owner: o, roomId: x.r.id, reason: "help guest", by: "1", role: "owner", ownerVerified: true }))).ok, true, "cancelled unlocks do not count");
  const sql = /UPDATE tv_screen_commands SET status='CANCELLED',error='SUPERSEDED'[^`]*`/.exec(readFileSync("lib/tv-commands.ts", "utf8"))![0];
  assert.match(sql, /source<>'relock'/); assert.match(sql, /source<>'emergency'/); assert.match(sql, /source<>'selfcheck'/);
});

test("#6 a staff read never starts / advances a self-check; the TV's own check looks for a due start at most every 30 s; closed technician section mounts nothing", () => {
  const get = readFileSync("app/api/pms/tv-devices/route.ts", "utf8");
  assert.doesNotMatch(get, /tv2SelfCheckTick/);
  const lib = readFileSync("lib/tv-privacy.ts", "utf8");
  assert.match(lib, /const SELFCHECK_IDLE_MS = 30_000;/);
  assert.match(lib, /if \(idle !== undefined && now - idle < SELFCHECK_IDLE_MS\) return;/);
  assert.match(readFileSync("app/api/public/tv/[token]/urgent/route.ts", "utf8"), /tv2SelfCheckForIdentity/);
  const src = readFileSync("scripts/tv2.mjs", "utf8");
  const start = src.slice(src.indexOf("export async function startSelfCheck"));
  assert.ok(start.indexOf('"ALREADY_RAN"') < start.indexOf("selfCheckCaps(c, owner, d, eff)"), "the once-per-firmware check before the capability scan");
  assert.ok(start.indexOf('"ALREADY_RAN"') < start.indexOf("deviceRow(c, owner, deviceId, true)"), "…and before any row lock");
  assert.match(readFileSync("app/pms/tv/tech-section.tsx", "utf8"), /\{opened \? children : null\}/);
});

test("#7 the delivery gate lets every MENU_LOCK through, whatever its source or the capability state", () => {
  const gate = readFileSync("lib/tv-privacy.ts", "utf8");
  assert.match(gate, /return \(command: string, source\?: string, id\?: number\) => command === "MENU_LOCK"\n\s*\|\| \(commandAllowed/);
});

test("#8 the owner is told when a run that unlocked the TV ends without a confirmed lock", async () => {
  const x = await drifted();
  await tick(x.db, x.tv);
  const list = await steps(x.db, x.r.id);
  for (const c of list) { if (c.command === "MENU_LOCK") break; await answer(x.db, c); }
  await x.db.query(`UPDATE tv_screen_commands SET status='TIMEOUT',error='NOT_DELIVERED' WHERE id=$1`, [list.at(-1)!.id]);
  const res = (await tick(x.db, x.tv)).finished!;
  assert.deepEqual([res.unlocked, res.lockedAtEnd], [true, false]);
  const n = (await x.db.query(`SELECT kind,title_el FROM pms_notifications WHERE owner_id=$1`, [o])).rows;
  assert.equal(n.length, 1); assert.match(String(n[0].title_el), /113/);
  // a run that locked as planned: no notification
  const y = await drifted();
  await tick(y.db, y.tv);
  for (const c of await steps(y.db, y.r.id)) await answer(y.db, c);
  assert.equal((await tick(y.db, y.tv)).finished!.lockedAtEnd, true);
  assert.equal(Number((await y.db.query(`SELECT count(*)::int n FROM pms_notifications`)).rows[0].n), 0);
});

test("#9 no automatic start during an emergency / maintenance unlock (re-lock waiting, or the TV reports UNLOCKED)", async () => {
  const x = await drifted();
  await x.db.tx((c) => tv2.emergencyUnlock(c, { owner: o, roomId: x.r.id, reason: "help guest", by: "1", role: "owner", ownerVerified: true }));
  assert.deepEqual(await tick(x.db, x.tv), {});
  assert.equal((await x.db.tx((c) => tv2.startSelfCheck(c, { owner: o, deviceId: x.tv.deviceId }))).error, "TV_UNLOCKED");
  await x.db.query(`UPDATE tv_screen_commands SET status='EXECUTED' WHERE room_id=$1`, [x.r.id]);
  await x.db.query(`UPDATE tv_screens SET menu_lock_state='UNLOCKED' WHERE id=$1`, [x.r.screen]);
  assert.equal((await x.db.tx((c) => tv2.startSelfCheck(c, { owner: o, deviceId: x.tv.deviceId }))).error, "TV_UNLOCKED");
  await x.db.query(`UPDATE tv_screens SET menu_lock_state='LOCKED' WHERE id=$1`, [x.r.screen]);
  assert.ok((await tick(x.db, x.tv)).started, "once locked again it runs");
});

test("#10 the re-lock of an emergency unlock or of a self-check is never proof for confirm_test (an unrelated re-lock still is)", async () => {
  for (const linked of [true, false]) {
    const x = await drifted();
    const now = Date.now();
    assert.equal((await x.db.tx((c) => tv2.startTrial(c, { owner: o, deviceId: x.tv.deviceId, capability: "settings_lock", by: "1", role: "owner", ownerVerified: true, now: now - 5000 }))).ok, true);
    const ins = (command: string, source: string, text: string, at: number) => x.db.query(`INSERT INTO tv_screen_commands(owner_id,room_id,command,source,status,created_at,expires_at,finished_at,result_text) VALUES($1,$2,$3,$4,'EXECUTED',$5,$6,$7,$8) RETURNING id`, [o, x.r.id, command, source, at, at + 60_000, at + 100, text]);
    await ins("MENU_UNLOCK", "manual", `before=${L} after=${U} adb=`, now - 4000);
    const relock = Number((await ins("MENU_LOCK", "relock", `before=${U} after=${L} adb=`, now - 3000)).rows[0].id);
    if (linked) await x.db.query(`INSERT INTO tv_device_events(owner_id,device_id,kind,detail_json,at,by_user) VALUES($1,$2,'emergency.unlock',$3,$4,'1')`, [o, x.tv.deviceId, JSON.stringify({ relockId: relock }), now - 4000]);
    const r = await x.db.tx((c) => tv2.confirmTest(c, { owner: o, deviceId: x.tv.deviceId, capability: "settings_lock", by: "1", role: "owner", ownerVerified: true, now }));
    if (linked) assert.equal(r.error, "NO_EXECUTED_COMMAND", "emergency re-lock is not proof");
    else assert.equal(r.ok, true, "an ordinary re-lock (e.g. of a maintenance unlock) still counts");
  }
  assert.match(readFileSync("scripts/tv2.mjs", "utf8"), /e\.kind='selfcheck\.run' AND \(e\.detail_json::jsonb->>'relock'\)=k\.id::text/);
});

test("#11 the room card: open settings show before «automatic check running», and Lock stays usable during a run", () => {
  const now = 1_800_000_000_000;
  const s: SScreen = { room_id: 1, room_code: "113", active: 1, screen_seen_at: now - 1000, screen_interactive: 1, app_version: 30, volume_percent: 20, volume_muted: 0, menu_lock_state: "UNLOCKED", lock_security_state: "PROTECTED" } as SScreen;
  const d = { deviceId: "a".repeat(20), room: "113", model: "M", firmware: "f", app: 30, caps: [{ name: "settings_lock", state: "SUPPORTED_UNVERIFIED", reason: "επαληθευμένο μόνο σε άλλο firmware", reported: ["menulock"] }], allow: { MENU_LOCK: false }, firmwareChange: null,
    selfCheck: { runId: 1, status: "RUNNING", caps: ["settings_lock"], passed: [], failed: [], reason: null, confirmed: false, stale: false, finishedAt: null } } as unknown as SDevice;
  const st = roomStatus({ s, d, now, isOwner: true, canAdmin: true, canLock: true, relockAt: now + 60_000 });
  assert.match(st.text, /^🔓 Ξεκλείδωτη/); assert.equal(st.action?.kind, "lock_now");
  assert.equal(roomStatus({ s: { ...s, menu_lock_state: "LOCKED" }, d, now, isOwner: true, canAdmin: true, canLock: true }).text, "⏳ Γίνεται αυτόματος έλεγχος…");
  assert.equal(controlReason({ key: "lock", s, d, now, permitted: true }), null, "Lock is never blocked by the capability state");
  assert.notEqual(controlReason({ key: "unlock", s, d, now, permitted: true }), null);
  // «Ξανά έλεγχος» is offered to owner / admin only
  const failed = { ...d, selfCheck: { ...d.selfCheck!, status: "FAILED", failed: ["settings_lock"] } } as SDevice;
  assert.equal(roomStatus({ s: { ...s, menu_lock_state: "LOCKED" }, d: failed, now, isOwner: false, canAdmin: true, canLock: false }).action, null);
});

test("residual 1: revoke refuses while a run is active or the TV is unlocked (force allowed); replace refuses too", async () => {
  const x = await drifted();
  await tick(x.db, x.tv);
  for (const c of await steps(x.db, x.r.id)) { await answer(x.db, c); if (c.command === "MENU_UNLOCK") break; }
  assert.equal((await x.db.tx((c) => tv2.revoke(c, { owner: o, deviceId: x.tv.deviceId, by: "1" }))).error, "SELFCHECK_RUNNING");
  const y = await enrolled("140");
  await y.db.tx((c) => tv2.emergencyUnlock(c, { owner: o, roomId: y.r.id, reason: "help guest", by: "1", role: "owner", ownerVerified: true }));
  assert.equal((await y.db.tx((c) => tv2.revoke(c, { owner: o, deviceId: y.tv.deviceId, by: "1" }))).error, "TV_UNLOCKED");
  assert.match(readFileSync("scripts/tv2.mjs", "utf8"), /if \(screen\.install_id && String\(screen\.install_id\)\.startsWith\(TV2_PREFIX\)\) \{\s*const oldId[\s\S]{0,400}TV_UNLOCKED/);
  assert.equal((await y.db.tx((c) => tv2.revoke(c, { owner: o, deviceId: y.tv.deviceId, by: "1", force: true }))).ok, true, "force (stolen TV) still works");
});

test("residual 2: a run aborted before anything was unlocked cancels its own re-lock (no 15′ «TV_UNLOCKED» block)", async () => {
  const x = await drifted();
  await tick(x.db, x.tv);
  const first = (await steps(x.db, x.r.id))[0];
  assert.notEqual(first.command, "MENU_UNLOCK");
  await x.db.query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,'G-R2','G','2026-12-01','2026-12-05','checked_in',$2,1,0,$3,$3)`, [o, x.r.id, Date.now()]);
  const res = (await tick(x.db, x.tv)).finished!;
  assert.equal(res.status, "ABORTED");
  assert.equal(res.unlocked, false);
  const relocks = (await cmds(x.db, x.r.id)).filter((c) => c.source === "relock" && c.status === "PENDING");
  assert.equal(relocks.length, 0, "its own relock is cancelled");
  assert.ok((await cmds(x.db, x.r.id)).some((c) => c.command === "MENU_LOCK" && c.status === "PENDING"), "the abort lock is still sent");
});
