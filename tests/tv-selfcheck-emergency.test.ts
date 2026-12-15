// Owner 13/12/2026 — the simplified Corali TV page: «Έλεγχος τηλεόρασης» batch trials (one verification), the AUTOMATIC
// self-check after a firmware / app change, and the owner's EMERGENCY unlock. Real schema (PGlite), simulated TV key.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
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
const guest = (db: DB, roomId: number) => db.query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,$2,'G','2026-12-01','2026-12-05','checked_in',$3,1,0,$4,$4) RETURNING id`, [o, `G-${roomId}-${Math.random()}`, roomId, Date.now()]);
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
const LANG_EL = 1;
/** a step whose result never came back (the TV did not report) */
const lost = (db: DB, c: Cmd) => db.query(`UPDATE tv_screen_commands SET status='UNVERIFIED',error='NO_REPORT',finished_at=$2 WHERE id=$1`, [c.id, Date.now()]);
/** one drifted automatic run; `lang` answers the language steps, `vol` (optional) the volume steps, the rest answered good */
async function scRun(lang: (db: DB, c: Cmd) => Promise<unknown>, vol?: (db: DB, c: Cmd) => Promise<unknown>) {
  const x = await drifted();
  assert.ok((await tick(x.db, x.tv)).started);
  for (const c of (await cmds(x.db, x.r.id)).filter((c) => c.source === "selfcheck")) {
    if (c.command === "SET_LANGUAGE") await lang(x.db, c);
    else if (c.command === "SET_VOLUME" && vol) await vol(x.db, c);
    else await answer(x.db, c);
  }
  return { x, res: (await tick(x.db, x.tv)).finished! };
}

// ───────────────────────────── batch trials ─────────────────────────────
test("«Έλεγχος τηλεόρασης»: start_trials runs startTrial per capability under one verification — the same refusals as a single trial", async () => {
  const { db, r, tv } = await enrolled();
  const start = (x: Row = {}) => db.tx((c) => tv2.startTrials(c, { owner: o, deviceId: tv.deviceId, capabilities: ["settings_lock", "volume_control"], by: "1", role: "owner", ownerVerified: true, ...x }));
  const trialEvents = async () => Number((await db.query(`SELECT count(*)::int n FROM tv_device_events WHERE kind='capability.trial'`)).rows[0].n);
  assert.equal((await start({ role: "admin" })).error, "OWNER_VERIFICATION_REQUIRED", "non-owner");
  assert.equal((await start({ ownerVerified: false })).error, "OWNER_VERIFICATION_REQUIRED", "unverified step-up");
  const b = await guest(db, r.id);
  assert.equal((await start()).error, "ROOM_OCCUPIED", "occupied room");
  await db.query(`DELETE FROM bookings WHERE id=$1`, [b.rows[0].id]);
  await db.query(`UPDATE tv_screens SET binding_version=binding_version+1 WHERE id=$1`, [r.screen]);
  assert.equal((await start()).error, "BINDING_CHANGED", "binding changed");
  await db.query(`UPDATE tv_screens SET binding_version=binding_version-1 WHERE id=$1`, [r.screen]);
  assert.equal(await trialEvents(), 0, "no refusal starts anything");
  const one = await start({ capabilities: ["privacy_cleanup"] });
  assert.equal(one.error, "TRIAL_NOT_ALLOWED");
  const ok = await start() as unknown as { ok: boolean; started: number; results: { capability: string; ok: boolean }[] };
  assert.deepEqual([ok.ok, ok.started], [true, 2]);
  assert.equal(await trialEvents(), 2);
  // confirm_tests: each one needs its own measured proof (none yet) — nothing is recorded
  const conf = await db.tx((c) => tv2.confirmTests(c, { owner: o, deviceId: tv.deviceId, capabilities: ["settings_lock", "volume_control"], by: "1", role: "owner", ownerVerified: true }));
  assert.deepEqual([conf.ok, conf.error], [false, "NO_EXECUTED_COMMAND"]);
  assert.equal(Number((await db.query(`SELECT count(*)::int n FROM tv_capability_evidence WHERE build_fingerprint=$1`, [FW_A])).rows[0].n), 0);
  // the route: one step-up for the action, one audit row per started trial / approval
  const route = readFileSync("app/api/pms/tv-profiles/route.ts", "utf8");
  assert.match(route, /case "start_trials": return startTrials\(c, \{ owner, deviceId: x\.deviceId, capabilities: x\.capabilities, by, role: u\.role, ownerVerified \}\)[\s\S]{0,400}tv\.capability\.trial_started/);
  assert.match(route, /case "confirm_tests": return confirmTests\([\s\S]{0,500}tv\.evidence\.owner_self_approved/);
});

test("start_trials: an unsupported capability is refused exactly like a single trial", async () => {
  const { tv, db } = await enrolled("114", { settings_lock: CAPS.settings_lock });
  assert.equal((await caps(db, tv)).volume_control.state, "UNSUPPORTED");
  const r = await db.tx((c) => tv2.startTrials(c, { owner: o, deviceId: tv.deviceId, capabilities: ["volume_control"], by: "1", role: "owner", ownerVerified: true }));
  assert.equal(r.error, "UNSUPPORTED");
  const single = await db.tx((c) => tv2.startTrial(c, { owner: o, deviceId: tv.deviceId, capability: "volume_control", by: "1", role: "owner", ownerVerified: true }));
  assert.equal(single.error, r.error);
});

// ───────────────────────────── automatic self-check ─────────────────────────────
test("self-check: starts by itself after a DRIFT, lock last, verifies nothing until a person confirms; once per firmware + app", async () => {
  const { db, r, tv } = await drifted();
  const t = await tick(db, tv);
  assert.ok(t.started, "started automatically");
  const list = await cmds(db, r.id);
  const steps = list.filter((c) => c.source === "selfcheck");
  assert.deepEqual(steps.map((c) => c.command), ["SET_VOLUME", "SET_VOLUME", "SET_LANGUAGE", "SET_LANGUAGE", "MENU_UNLOCK", "MENU_LOCK"]);
  assert.deepEqual(steps.map((c) => c.value), [30, 40, 1, 2, 5, null], "volume v → back, el → en (owner 15/12/2026: the empty room ends in English), unlock relocks on the TV in 5′");
  assert.equal(steps.at(-1)!.command, "MENU_LOCK", "the TV always ends LOCKED");
  const relock = list.find((c) => c.source === "relock")!;
  assert.equal(relock.command, "MENU_LOCK"); assert.ok(relock.not_before! > Date.now(), "the automatic re-lock is queued with the unlock");
  // the delivery gate lets through exactly these steps, only while the run is going on
  const ids = await tv2.selfCheckCommandIds(db.c, o, await dev(db, tv));
  assert.deepEqual([...ids].sort(), steps.map((c) => c.id).sort());
  assert.equal((await tick(db, tv)).finished, undefined, "nothing finishes before the TV answers");
  for (const c of steps) await answer(db, c);
  const done = (await tick(db, tv)).finished!;
  assert.deepEqual([done.status, [...done.passed].sort(), done.failed, done.lockedAtEnd], ["PASSED", ["language", "settings_lock", "volume_control"], [], true]);
  assert.equal((await tv2.selfCheckCommandIds(db.c, o, await dev(db, tv))).size, 0, "no step passes the gate after the run");
  // nothing is verified by the run itself
  for (const k of ["volume_control", "settings_lock", "language"]) assert.notEqual((await caps(db, tv))[k].state, "SUPPORTED_VERIFIED", k);
  // no re-run loop: never again automatically for this firmware + app
  assert.deepEqual(await tick(db, tv), {});
  assert.equal((await db.tx((c) => tv2.startSelfCheck(c, { owner: o, deviceId: tv.deviceId }))).error, "ALREADY_RAN");
  // an admin's confirmation is recorded and waits for a second approver
  const adm = await db.tx((c) => tv2.confirmSelfCheck(c, { owner: o, deviceId: tv.deviceId, by: "2", role: "admin" })) as unknown as { ok: boolean; results: { approved: boolean }[] };
  assert.equal(adm.ok, true); assert.ok(adm.results.every((x) => x.approved === false));
  assert.notEqual((await caps(db, tv)).volume_control.state, "SUPPORTED_VERIFIED");
  assert.equal((await db.tx((c) => tv2.confirmSelfCheck(c, { owner: o, deviceId: tv.deviceId, by: "1", role: "owner", ownerVerified: true }))).error, "ALREADY_CONFIRMED");
  const status = await tv2.selfCheckStatus(db.c, o, await dev(db, tv));
  assert.deepEqual([status!.status, status!.confirmed], ["PASSED", true]);
  // the manual «Ξανά έλεγχος» is possible any time no run is going on
  const again = await db.tx((c) => tv2.startSelfCheck(c, { owner: o, deviceId: tv.deviceId, by: "1", manual: true, role: "owner", stepUpVerified: true }));
  assert.equal(again.ok, true);
  assert.equal((await db.tx((c) => tv2.startSelfCheck(c, { owner: o, deviceId: tv.deviceId, by: "1", manual: true, role: "owner", stepUpVerified: true }))).error, "SELFCHECK_RUNNING");
});

test("owner 13/12/2026: the self-check volume steps stay inside the room's enforced limits [min, max]", async () => {
  const { db, r, tv } = await drifted();
  // the TV is at 40 %; limits 35–45 % → «change» can only go 5 % (to 35 or 45), never 30
  await db.query(`INSERT INTO tv_sound_policies(owner_id,room_id,default_volume,min_volume,max_volume,enforce_max,updated_at) VALUES($1,$2,40,35,45,1,$3)`, [o, r.id, Date.now()]);
  assert.ok((await tick(db, tv)).started);
  const vols = (await cmds(db, r.id)).filter((c) => c.source === "selfcheck" && c.command === "SET_VOLUME").map((c) => c.value);
  assert.deepEqual(vols, [35, 40], "clamped to the minimum, then back");
});

test("self-check: the verified owner's confirmation makes the passed steps VERIFIED (re-proven from the TV's read-back)", async () => {
  const { db, r, tv } = await drifted();
  await tick(db, tv);
  for (const c of (await cmds(db, r.id)).filter((x) => x.source === "selfcheck")) await answer(db, c);
  await tick(db, tv);
  assert.equal((await db.tx((c) => tv2.confirmSelfCheck(c, { owner: o, deviceId: tv.deviceId, by: "1", role: "owner", ownerVerified: false }))).ok, true, "unverified: recorded only");
  const c2 = await caps(db, tv);
  assert.notEqual(c2.settings_lock.state, "SUPPORTED_VERIFIED", "without the verification nothing is approved");
  // a fresh run, confirmed by the verified owner
  await db.tx((c) => tv2.startSelfCheck(c, { owner: o, deviceId: tv.deviceId, by: "1", manual: true, role: "owner", stepUpVerified: true }));
  const run2 = (await cmds(db, r.id)).filter((x) => x.source === "selfcheck" && x.status === "PENDING");
  for (const c of run2) await answer(db, c);
  await tick(db, tv);
  // the first records wait for a second approver; the new run's PASS rows are approved by the verified owner
  const ok = await db.tx((c) => tv2.confirmSelfCheck(c, { owner: o, deviceId: tv.deviceId, by: "1", role: "owner", ownerVerified: true })) as unknown as { ok: boolean; results: { capability: string; approved: boolean }[] };
  assert.equal(ok.ok, true);
  assert.ok(ok.results.every((x) => x.approved));
  const c3 = await caps(db, tv);
  for (const k of ["volume_control", "settings_lock", "language"]) assert.equal(c3[k].state, "SUPPORTED_VERIFIED", k);
  const ev = JSON.parse(String((await db.query(`SELECT evidence_json FROM tv_capability_evidence WHERE capability='settings_lock' AND build_fingerprint=$1 ORDER BY id DESC LIMIT 1`, [FW_B])).rows[0].evidence_json));
  assert.deepEqual([ev.proof.kind, ev.measuredProof], ["selfcheck", true]);
});

test("self-check: skipped while a guest is in the room (and a guest checking in stops it and locks)", async () => {
  const { db, r, tv } = await drifted();
  const b = await guest(db, r.id);
  assert.deepEqual(await tick(db, tv), {}, "occupied: nothing starts");
  assert.equal((await cmds(db, r.id)).length, 0);
  assert.equal((await db.tx((c) => tv2.startSelfCheck(c, { owner: o, deviceId: tv.deviceId, by: "1", manual: true, role: "owner", stepUpVerified: true }))).error, "ROOM_OCCUPIED");
  await db.query(`DELETE FROM bookings WHERE id=$1`, [b.rows[0].id]);
  assert.ok((await tick(db, tv)).started);
  await guest(db, r.id);
  assert.equal((await tv2.selfCheckCommandIds(db.c, o, await dev(db, tv))).size, 0, "a guest closes the gate at once");
  const res = (await tick(db, tv)).finished!;
  assert.deepEqual([res.status, res.reason, res.failed], ["ABORTED", "ROOM_OCCUPIED", []], "not the TV's fault: no «technician» flag");
  const after = await cmds(db, r.id);
  assert.ok(after.filter((c) => c.source === "selfcheck" && c.command !== "MENU_LOCK").every((c) => c.status === "CANCELLED"));
  assert.equal(after.at(-1)!.command, "MENU_LOCK", "locked at once");
});

test("self-check: a read-back that does not match stays unverified (FAILED → «Χρειάζεται τεχνικό»); the TV still ends LOCKED", async () => {
  const { db, r, tv } = await drifted();
  await tick(db, tv);
  const steps = (await cmds(db, r.id)).filter((c) => c.source === "selfcheck");
  for (const c of steps) await answer(db, c, c.command !== "SET_LANGUAGE");
  const res = (await tick(db, tv)).finished!;
  assert.deepEqual([res.status, res.failed, [...res.passed].sort()], ["FAILED", ["language"], ["settings_lock", "volume_control"]]);
  assert.equal(steps.at(-1)!.command, "MENU_LOCK");
  assert.equal(res.lockedAtEnd, true);
  await db.tx((c) => tv2.confirmSelfCheck(c, { owner: o, deviceId: tv.deviceId, by: "1", role: "owner", ownerVerified: true }));
  const c = await caps(db, tv);
  assert.notEqual(c.language.state, "SUPPORTED_VERIFIED", "the failed step is never verified");
  assert.equal(c.volume_control.state, "SUPPORTED_VERIFIED", "a passed step can be confirmed");
});

test("self-check: a step that times out — or a TV that goes silent past the 15′ — cancels the rest and sends MENU_LOCK at once", async () => {
  const { db, r, tv } = await drifted();
  await tick(db, tv);
  let steps = (await cmds(db, r.id)).filter((c) => c.source === "selfcheck");
  await answer(db, steps[0]);
  await db.query(`UPDATE tv_screen_commands SET status='TIMEOUT',error='NOT_DELIVERED',finished_at=$2 WHERE id=$1`, [steps[1].id, Date.now()]);
  const res = (await tick(db, tv)).finished!;
  assert.deepEqual([res.status, res.reason, res.failed], ["ABORTED", "TIMEOUT", []]);
  steps = (await cmds(db, r.id)).filter((c) => c.source === "selfcheck");
  assert.ok(steps.filter((c) => c.status === "PENDING" && c.command !== "MENU_LOCK").length === 0, "nothing else runs");
  const last = (await cmds(db, r.id)).filter((c) => c.status === "PENDING" && (c.not_before ?? 0) <= Date.now()).at(-1)!;
  assert.deepEqual([last.command, last.source, last.id], ["MENU_LOCK", "selfcheck", res.lockId], "an immediate lock");
  // silence: the run's deadline passes with steps still waiting
  const x = await drifted();
  const start = Date.now();
  await tick(x.db, x.tv, start);
  const late = (await tick(x.db, x.tv, start + tv2.SELFCHECK_MS + 1)).finished!;
  assert.deepEqual([late.status, late.reason], ["ABORTED", "TIMEOUT"]);
  assert.equal((await cmds(x.db, x.r.id)).at(-1)!.command, "MENU_LOCK");
  assert.deepEqual(await tick(x.db, x.tv), {}, "and it is not started again automatically for the same firmware + app");
});

// ───────────────────────────── emergency unlock ─────────────────────────────
test("emergency unlock: owner + verification only, any capability state (unverified / DRIFT), re-lock 15′, 3 per room per day, never evidence", async () => {
  const { db, r, tv } = await drifted();
  const now = Date.now();
  const go = (x: Row = {}) => db.tx((c) => tv2.emergencyUnlock(c, { owner: o, roomId: r.id, reason: "guest locked out of HDMI", by: "1", role: "owner", ownerVerified: true, now, ...x }));
  assert.equal((await go({ role: "admin" })).error, "OWNER_VERIFICATION_REQUIRED", "non-owner refused");
  assert.equal((await go({ ownerVerified: false })).error, "OWNER_VERIFICATION_REQUIRED", "no step-up refused");
  assert.equal((await go({ reason: "abc" })).error, "REASON_REQUIRED");
  await db.query(`UPDATE tv_screens SET screen_seen_at=$2 WHERE id=$1`, [r.screen, now - 10 * 60_000]);
  assert.equal((await go()).error, "TV_OFFLINE");
  await db.query(`UPDATE tv_screens SET screen_seen_at=$2 WHERE id=$1`, [r.screen, now]);
  await db.query(`UPDATE tv_screens SET binding_version=binding_version+1 WHERE id=$1`, [r.screen]);
  assert.equal((await go()).error, "BINDING_CHANGED");
  await db.query(`UPDATE tv_screens SET binding_version=binding_version-1 WHERE id=$1`, [r.screen]);
  // works with the lock NOT verified (after a DRIFT) and no trial running
  assert.notEqual((await caps(db, tv)).settings_lock.state, "SUPPORTED_VERIFIED");
  const b = await guest(db, r.id);
  assert.equal((await go()).error, "ROOM_OCCUPIED_CONFIRM", "a guest: a warning to confirm…");
  const e1 = await go({ confirmOccupied: true }) as unknown as { ok: boolean; relockAt: number; unlockId: number; relockId: number; occupied: boolean };
  assert.deepEqual([e1.ok, e1.occupied, e1.relockAt], [true, true, now + tv2.EMERGENCY_UNLOCK_MS], "…not a block");
  await db.query(`DELETE FROM bookings WHERE id=$1`, [b.rows[0].id]);
  const list = await cmds(db, r.id);
  const unlock = list.find((c) => c.id === e1.unlockId)!, relock = list.find((c) => c.id === e1.relockId)!;
  assert.deepEqual([unlock.command, unlock.source, unlock.value], ["MENU_UNLOCK", "emergency", 15], "the TV also relocks by itself in 15′");
  assert.deepEqual([relock.command, relock.source, relock.not_before], ["MENU_LOCK", "relock", now + tv2.EMERGENCY_UNLOCK_MS], "the relock is scheduled");
  // it fires: the hand-out picks a waiting command once not_before has passed, and the gate always lets a relock lock
  const cmdSrc = readFileSync("lib/tv-commands.ts", "utf8");
  assert.match(cmdSrc, /status='PENDING' AND COALESCE\(not_before,0\)<=\$3/);
  assert.match(cmdSrc, /AND command='MENU_UNLOCK' AND source NOT IN \('maintenance','emergency'\)/, "an emergency unlock is handed out with a guest in");
  const gate = readFileSync("lib/tv-privacy.ts", "utf8");
  assert.match(gate, /\|\| \(source === "emergency" && \(command === "MENU_UNLOCK" \|\| command === "MENU_LOCK"\)\)\n\s*\|\| \(source === "relock" && command === "MENU_LOCK"\)\n\s*\|\| \(command === "MENU_LOCK" && relock\);/);
  // rate limit: 3 per room per 24 h
  assert.equal((await go()).ok, true); assert.equal((await go()).ok, true);
  assert.equal((await go()).error, "EMERGENCY_LIMIT");
  await db.query(`UPDATE tv_screens SET screen_seen_at=$2 WHERE id=$1`, [r.screen, now + 86_400_001]);
  assert.equal((await go({ now: now + 86_400_001 })).ok, true, "a day later again");
  // never evidence: an executed emergency unlock + lock during a lock TRIAL proves nothing, and nothing gets verified
  await db.query(`UPDATE tv_screen_commands SET status='EXECUTED',finished_at=$2,result_text=$3 WHERE id=$1`, [e1.unlockId, now + 600, `before=${L} after=${U} adb=`]);
  await db.tx((c) => tv2.startTrial(c, { owner: o, deviceId: tv.deviceId, capability: "settings_lock", by: "1", role: "owner", ownerVerified: true, now: now - 1000 }));
  const lockId = Number((await db.query(`INSERT INTO tv_screen_commands(owner_id,room_id,command,source,status,created_at,expires_at,finished_at,result_text) VALUES($1,$2,'MENU_LOCK','emergency','EXECUTED',$3,$4,$5,$6) RETURNING id`, [o, r.id, now + 700, now + 60_000, now + 800, `before=${U} after=${L} adb=`])).rows[0].id);
  assert.ok(lockId);
  assert.equal((await db.tx((c) => tv2.confirmTest(c, { owner: o, deviceId: tv.deviceId, capability: "settings_lock", by: "1", role: "owner", ownerVerified: true, now: now + 2000 }))).error, "NO_EXECUTED_COMMAND");
  assert.equal(Number((await db.query(`SELECT count(*)::int n FROM tv_capability_evidence WHERE build_fingerprint=$1`, [FW_B])).rows[0].n), 0, "no evidence");
  assert.notEqual((await caps(db, tv)).settings_lock.state, "SUPPORTED_VERIFIED");
  // «Κλείδωμα τώρα»
  const lk = await db.tx((c) => tv2.emergencyLock(c, { owner: o, roomId: r.id, by: "1" })) as unknown as { ok: boolean; id: number };
  assert.equal(lk.ok, true);
  assert.deepEqual([(await cmds(db, r.id)).find((c) => c.id === lk.id)!.command], ["MENU_LOCK"]);
  // the route: owner only, password + 2FA (required), audit «emergency», a notification
  const snd = readFileSync("app/api/pms/tv/sound/route.ts", "utf8");
  // 2nd independent review (finding 2): the only thing between the role check and the step-up is the guest question
  // (answered without consuming the 2FA code)
  assert.match(snd, /if \(x\.action === "emergency_unlock"\) \{\s*if \(u\.role !== "owner"\) return[^\n]*OWNER_ONLY[^\n]*\n(?:\s*\/\/[^\n]*\n)*\s*if \(x\.confirmOccupied !== true && \(await roomOccupied\(u\.ownerId, x\.roomId\)\)\) return occupiedConfirm\(\);(?:\s*\/\/[^\n]*)*\s*const pre = await emergencyUnlockPreflight\(db\(\), \{ owner: u\.ownerId, roomId: x\.roomId \}\);\s*if \(!pre\.ok\) return[^\n]*\n\s*const why = await verifyStepUp\(u\.ownerId, u\.id, "tv\.emergency_unlock", x\.stepUp, \{ requireSecondFactor: true \}\);\s*if \(why\) return/);
  assert.match(snd, /action: "tv\.emergency_unlock"[\s\S]{0,200}emergency: true, actor: u\.id, reason: x\.reason/);
  assert.match(snd, /pushNotification\(c, u\.ownerId, \{ kind: "system", titleEl: `🔓 Έκτακτο ξεκλείδωμα/);
  assert.match(snd, /reason: z\.string\(\)\.trim\(\)\.min\(5\)/);
});

// ───────────────────── only the server's own paths create the privileged command sources ─────────────────────
const walk = (dir: string): string[] => readdirSync(dir).flatMap((f) => { const p = join(dir, f); return statSync(p).isDirectory() ? walk(p) : /\.(ts|tsx|mjs)$/.test(f) ? [p] : []; });
test("gate change: no API path can set the command source to 'emergency', 'relock' or 'selfcheck' — every queueCommand call forces its own literal source", () => {
  const files = [...walk("app/api"), ...walk("lib"), ...walk("scripts")];
  const calls: { file: string; source: string; args: string }[] = [];
  for (const f of files) {
    const src = readFileSync(f, "utf8");
    for (const m of src.matchAll(/queueCommand\(([^;]*?)\)/g)) {
      if (/export async function queueCommand/.test(src.slice(Math.max(0, m.index! - 30), m.index! + 20))) continue;
      const args = m[1].split(",").map((x) => x.trim());
      calls.push({ file: f, source: args[3], args: m[1] });
    }
  }
  assert.ok(calls.length >= 10, "every call found");
  for (const c of calls) {
    assert.match(c.source, /^"(manual|auto|reset|maintenance|relock|empty_room)"$/, `${c.file}: a literal source, never from the request (${c.source})`);
    assert.ok(!['"emergency"', '"selfcheck"'].includes(c.source), c.file);
    // the relock is only the sound route's scheduled MENU_LOCK (maintenance / trial unlock), never from the generic route
    if (c.source === '"relock"') { assert.equal(c.file, join("app/api/pms/tv/sound/route.ts"), c.file); assert.match(c.args, /"MENU_LOCK", "relock", u\.id, null, \{ supersede: false, notBefore: /); }
  }
  // the type itself refuses the privileged sources
  assert.match(readFileSync("lib/tv-commands.ts", "utf8"), /source: "manual" \| "auto" \| "reset" \| "maintenance" \| "relock" \| "empty_room", userId/);
  // raw inserts: only queueCommand itself and scripts/tv2.mjs's insertCommand (self-check / emergency), nowhere in a route
  for (const f of files) {
    if (!readFileSync(f, "utf8").includes("INSERT INTO tv_screen_commands")) continue;
    assert.ok(["lib/tv-commands.ts", "scripts/tv2.mjs", "scripts/release-qa.mjs"].includes(f), f);
  }
  const tv2src = readFileSync("scripts/tv2.mjs", "utf8");
  const users = [...tv2src.matchAll(/insertCommand\(c,[^;]*?"(emergency|selfcheck|relock)"/g)].map((m) => m[1]);
  assert.ok(users.includes("emergency") && users.includes("selfcheck") && users.includes("relock"));
  // the request schemas of the TV routes (generic command, sound, standby, tv2 profiles / devices) carry no «source»
  for (const f of ["app/api/pms/tv/route.ts", "app/api/pms/tv/sound/route.ts", "app/api/pms/tv/standby/route.ts", "app/api/pms/tv-profiles/route.ts", "app/api/pms/tv-devices/route.ts"]) {
    const src = readFileSync(f, "utf8");
    assert.doesNotMatch(src, /\bsource: z\./, `${f}: no source in the input`);
    assert.doesNotMatch(src, /x\.source|body\.source/, `${f}: never passes a source from the request`);
  }
});


// Owner 13/12/2026 («παλι λαθος εχει»): the 112 case — volume + lock proven on the OLD firmware, language NEVER proven
// (new in 1.29). The run must cover language too, and the card's status must say what a run left out and why.
test("112 case: a never-proven language is in the run; what a run leaves out is reported (incomplete / uncovered)", async () => {
  const x = await enrolled();
  const p = await tv2.profileFor(x.db.c, o, await dev(x.db, x.tv));
  for (const [capability, mechanism] of [["volume_control", "audiomanager"], ["settings_lock", "menulock"]]) {
    const rec = await tv2.recordEvidence(x.db.c, { owner: o, profileId: Number(p!.id), capability, mechanism, buildFingerprint: FW_A, result: "PASS", method: "physical_test", evidence: { proof: { kind: "trial" } }, deviceId: x.tv.deviceId, by: "1", measured: true }) as unknown as { id: number };
    assert.equal((await tv2.approveEvidence(x.db.c, { owner: o, id: rec.id, by: "1", role: "owner", ownerVerified: true })).ok, true);
  }
  await reportTv(x.db, x.tv, { ...INFO, buildFingerprint: FW_B });
  const c0 = await caps(x.db, x.tv);
  assert.match(c0.language.reason, /^δηλώνεται από την TV/);
  const st = (await tick(x.db, x.tv)).started;
  assert.ok(st, "the drift of volume / lock starts the automatic run");
  const run = await tv2.selfCheckStatus(x.db.c, o, await dev(x.db, x.tv));
  assert.deepEqual([...run!.caps].sort(), ["language", "settings_lock", "volume_control"], "language is covered too");
  // the TV runs volume, then the language step is refused by the hand-out (not the TV's fault), then the lock
  const all = (await cmds(x.db, x.r.id)).filter((c) => c.source === "selfcheck");
  for (const c of all) {
    if (c.command === "SET_LANGUAGE") await x.db.query(`UPDATE tv_screen_commands SET status='FAILED',error='CAPABILITY_NOT_VERIFIED',finished_at=$2 WHERE id=$1`, [c.id, Date.now()]);
    else await answer(x.db, c);
  }
  const res = (await tick(x.db, x.tv)).finished!;
  assert.equal(res.status, "ABORTED"); assert.deepEqual(res.failed, []);
  const s1 = await tv2.selfCheckStatus(x.db.c, o, await dev(x.db, x.tv));
  assert.deepEqual(s1!.incomplete, [{ capability: "language", status: "FAILED", error: "CAPABILITY_NOT_VERIFIED" }]);
  assert.deepEqual(s1!.repeatIncomplete, { language: 1 });
  assert.deepEqual(await tv2.autoCoverage(x.db.c, o, await dev(x.db, x.tv)), []);
  // the run locked after its unlock → its waiting relock is gone: «Ξανά έλεγχος» is not refused (TV_UNLOCKED)
  assert.equal((await cmds(x.db, x.r.id)).filter((c) => c.source === "relock" && c.status === "PENDING").length, 0);
  // a second run that again leaves language out → 2 in a row (the card then asks a technician)
  assert.equal((await x.db.tx((c) => tv2.startSelfCheck(c, { owner: o, deviceId: x.tv.deviceId, by: "1", manual: true, role: "owner", stepUpVerified: true }))).ok, true);
  for (const c of (await cmds(x.db, x.r.id)).filter((c) => c.source === "selfcheck" && c.status === "PENDING")) {
    if (c.command === "SET_LANGUAGE") await x.db.query(`UPDATE tv_screen_commands SET status='UNVERIFIED',error='NO_REPORT',finished_at=$2 WHERE id=$1`, [c.id, Date.now()]);
    else await answer(x.db, c);
  }
  await tick(x.db, x.tv);
  const s2 = await tv2.selfCheckStatus(x.db.c, o, await dev(x.db, x.tv));
  assert.deepEqual(s2!.repeatIncomplete, { language: 2 });
});

test("autoCoverage: what a check cannot cover is named with its reason, whatever the run state (no run needed)", async () => {
  const x = await enrolled("113", { ...CAPS, language: { mechanisms: ["self_adb_locale"], permission: false } });
  assert.equal(await tv2.selfCheckStatus(x.db.c, o, await dev(x.db, x.tv)), null, "no run yet");
  const cov = await tv2.autoCoverage(x.db.c, o, await dev(x.db, x.tv));
  assert.deepEqual(cov.find((u) => u.capability === "language"), { capability: "language", why: "NO_PERMISSION" });
  // no volume reading → the volume cannot be checked automatically (a «Ξανά έλεγχος» would cover nothing)
  await x.db.query(`UPDATE tv_screens SET volume_percent=NULL WHERE id=$1`, [x.r.screen]);
  assert.deepEqual((await tv2.autoCoverage(x.db.c, o, await dev(x.db, x.tv))).find((u) => u.capability === "volume_control"), { capability: "volume_control", why: "NO_VOLUME_READING" });
});

test("re-review 13/12 + owner 15/12: language passes on the LAST (English) step alone (Greek result lost) — never on the first step alone, never when the TV refused", async () => {
  // «Ελληνικά» result lost, English (the empty-room language, last) read back as a real change → passed
  const a = await scRun(async (db, c) => { if (c.value === LANG_EL) await lost(db, c); else await answer(db, c); });
  assert.ok(a.res.passed.includes("language"));
  // «Ελληνικά» proven, English lost → NOT passed (the TV could be left in Greek in an empty room) — incomplete, not failed
  const b2 = await scRun(async (db, c) => { if (c.value === LANG_EL) await answer(db, c); else await lost(db, c); });
  assert.ok(!b2.res.passed.includes("language")); assert.ok(!b2.res.failed.includes("language"));
  // «Ελληνικά» proven, English refused BY THE TV → failed (never «passed» by the first step)
  const c2 = await scRun(async (db, c) => { if (c.value === LANG_EL) await answer(db, c); else await db.query(`UPDATE tv_screen_commands SET status='FAILED',error='LANGUAGE_NOT_APPLIED',finished_at=$2 WHERE id=$1`, [c.id, Date.now()]); });
  assert.ok(c2.res.failed.includes("language")); assert.ok(!c2.res.passed.includes("language"));
  // the lock pair ran after the unlock → no false «check that it locked» notification
  const n = await a.x.db.query(`SELECT count(*)::int AS n FROM pms_notifications WHERE owner_id=$1`, [o]);
  assert.equal(n.rows[0].n, 0);
  // the owner's confirmation accepts that same evidence (never stuck at «επιβεβαίωση»): language becomes VERIFIED
  const conf = await a.x.db.tx((c) => tv2.confirmSelfCheck(c, { owner: o, deviceId: a.x.tv.deviceId, by: "1", role: "owner", ownerVerified: true })) as unknown as { ok: boolean; results: { capability: string; ok: boolean }[] };
  assert.equal(conf.ok, true);
  assert.equal(conf.results.find((r) => r.capability === "language")?.ok, true);
  assert.equal((await caps(a.x.db, a.x.tv)).language.state, "SUPPORTED_VERIFIED");
});

test("review 13/12: CAPABILITY_CHANGED / CAPABILITY_FAILED (another TV) are not this TV failing", async () => {
  for (const err of ["CAPABILITY_CHANGED", "CAPABILITY_FAILED", "CAPABILITY_REVOKED"]) {
    const r = await scRun(async (db, c) => answer(db, c), async (db, c) => { await db.query(`UPDATE tv_screen_commands SET status='FAILED',error=$2,finished_at=$3 WHERE id=$1`, [c.id, err, Date.now()]); });
    assert.deepEqual(r.res.failed, [], err);
  }
});

test("re-review 13/12: repeatIncomplete — guest stops do not count; a passed run resets it", async () => {
  const x = await drifted();
  const lostLang = async () => {
    for (const c of (await cmds(x.db, x.r.id)).filter((c) => c.source === "selfcheck" && c.status === "PENDING")) {
      if (c.command === "SET_LANGUAGE") await lost(x.db, c); else await answer(x.db, c);
    }
    return (await tick(x.db, x.tv)).finished!;
  };
  assert.ok((await tick(x.db, x.tv)).started); await lostLang();
  // a guest stops the next one → not counted
  assert.equal((await x.db.tx((c) => tv2.startSelfCheck(c, { owner: o, deviceId: x.tv.deviceId, by: "1", manual: true, role: "owner", stepUpVerified: true }))).ok, true);
  const b = await guest(x.db, x.r.id);
  assert.equal((await tick(x.db, x.tv)).finished!.reason, "ROOM_OCCUPIED");
  await x.db.query(`DELETE FROM bookings WHERE id=$1`, [b.rows[0].id]);
  const s1 = await tv2.selfCheckStatus(x.db.c, o, await dev(x.db, x.tv));
  assert.equal(s1!.repeatIncomplete.language ?? 0, 1, "the guest stop is not the TV");
  // the reason shown is the counted run's (the TV did not answer), not the guest stop
  assert.deepEqual(s1!.repeatWhy.language, { status: "UNVERIFIED", error: "NO_REPORT" });
  // a full pass resets the chain
  assert.equal((await x.db.tx((c) => tv2.startSelfCheck(c, { owner: o, deviceId: x.tv.deviceId, by: "1", manual: true, role: "owner", stepUpVerified: true }))).ok, true);
  for (const c of (await cmds(x.db, x.r.id)).filter((c) => c.source === "selfcheck" && c.status === "PENDING")) await answer(x.db, c);
  const res = (await tick(x.db, x.tv)).finished!;
  assert.ok(res.passed.includes("language"));
  assert.deepEqual((await tv2.selfCheckStatus(x.db.c, o, await dev(x.db, x.tv)))!.repeatIncomplete, {});
});

test("re-review 13/12: volume limits too narrow are the owner's setting (VOLUME_LIMITS_TOO_NARROW), auto-start unchanged", async () => {
  const x = await drifted();
  await x.db.query(`INSERT INTO tv_sound_policies(owner_id,room_id,default_volume,min_volume,max_volume,enforce_max,updated_at) VALUES($1,$2,40,40,40,1,$3)`, [o, x.r.id, Date.now()]);
  assert.deepEqual((await tv2.autoCoverage(x.db.c, o, await dev(x.db, x.tv))).find((u) => u.capability === "volume_control"), { capability: "volume_control", why: "VOLUME_LIMITS_TOO_NARROW" });
  const st = (await tick(x.db, x.tv)).started;
  assert.ok(st, "the drift still starts the run");
  assert.ok(!(await tv2.selfCheckStatus(x.db.c, o, await dev(x.db, x.tv)))!.caps.includes("volume_control"), "volume left out of the run as before");
});

test("review 13/12: an app update mid-run ends the run (DEVICE_CHANGED) and locks", async () => {
  const x = await drifted();
  assert.ok((await tick(x.db, x.tv)).started);
  await x.db.query(`UPDATE tv_devices SET app_version=31 WHERE device_id=$1`, [x.tv.deviceId]);
  const res = (await tick(x.db, x.tv)).finished!;
  assert.deepEqual([res.status, res.reason], ["ABORTED", "DEVICE_CHANGED"]);
  assert.equal((await cmds(x.db, x.r.id)).at(-1)!.command, "MENU_LOCK");
});


test("re-review 4: a lock check that could never be confirmed (app < 27) is not run — APP_TOO_OLD", async () => {
  const x = await drifted();
  await x.db.query(`UPDATE tv_devices SET app_version=26 WHERE device_id=$1`, [x.tv.deviceId]);
  assert.deepEqual((await tv2.autoCoverage(x.db.c, o, await dev(x.db, x.tv))).find((u) => u.capability === "settings_lock"), { capability: "settings_lock", why: "APP_TOO_OLD" });
  await x.db.tx((c) => tv2.startSelfCheck(c, { owner: o, deviceId: x.tv.deviceId, by: "1", manual: true, role: "owner", stepUpVerified: true }));
  const st = await tv2.selfCheckStatus(x.db.c, o, await dev(x.db, x.tv));
  assert.ok(st && !st.caps.includes("settings_lock"), "no unlock that could never be confirmed");
});
