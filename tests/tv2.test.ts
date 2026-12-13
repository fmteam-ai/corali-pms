// v207 (Corali TV 1.22, zero-touch) — acceptance matrix on the real schema (PGlite), with a simulated TV holding a real
// P-256 key (docs/V207-TV-ZERO-TOUCH-DESIGN.md §8).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { generateKeyPairSync, sign, createHash } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import * as tv2 from "../scripts/tv2.mjs";
import { CHALLENGE_TTL_MS, IDENTIFY_MS, effectiveCapabilities, fingerprint, signedMessage, deviceIdOf, commandAllowed, parseSpki } from "../scripts/tv2-core.mjs";
import { deviceAccess, mayActAsTv } from "../scripts/tv-device-auth.mjs";

const o = "hotel-corali", origin = "https://booking.example";
type Row = Record<string, unknown>;
async function fresh() {
  const db = new PGlite();
  await db.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const query = async (sql: string, params: unknown[] = []) => { const r = await db.query<Row>(sql, params); return { rows: r.rows, rowCount: r.affectedRows || r.rows.length }; };
  // serialised transactions (one connection) — what pg row locks give in production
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
  const token = `tok-${code}-${now}-abcdefgh`;
  const screen = Number((await q(`INSERT INTO tv_screens(owner_id,room_id,token,created_at,active) VALUES($1,$2,$3,$4,1) RETURNING id`, [o, id, token, now])).rows[0].id);
  return { id, screen, token, code };
}
const INFO = { manufacturer: "HORIZON", model: "43HQ8590U/D", deviceName: "tv", androidRelease: "11", sdkInt: 30, buildFingerprint: "horizon/fw:11/RP1A/100:user/release-keys", appVersion: 23, keySecurity: "TEE" };
const CAPS = { volume_control: { mechanisms: ["audiomanager"], permission: true }, privacy_cleanup: { mechanisms: ["self_adb"], permission: true }, settings_lock: { mechanisms: ["menulock"], permission: true } };

/** A simulated Corali TV 1.22. */
function makeTv(info = INFO, caps: Row = CAPS) {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const spki = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const deviceId = deviceIdOf(spki);
  const signFor = (purpose: string, nonce: string, ts: number, body: unknown = null) => sign("sha256", Buffer.from(signedMessage({ owner: o, origin, deviceId, purpose, nonce, ts, body })), { key: privateKey, dsaEncoding: "der" }).toString("base64");
  return { spki, deviceId, privateKey, info, caps, signFor };
}
type Tv = ReturnType<typeof makeTv>;
const ch = async (db: DB, tv: Tv, purpose: string) => ((await tv2.issueChallenge(db.c, { owner: o, deviceId: tv.deviceId, purpose })) as unknown as { nonce: string }).nonce;
async function registerTv(db: DB, tv: Tv, extra: Row = {}) {
  const pre = deviceIdOf(Buffer.from(generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ type: "spki", format: "der" })).toString("base64"));
  const nonce = ((await tv2.issueChallenge(db.c, { owner: o, deviceId: pre, purpose: "register" })) as unknown as { nonce: string }).nonce; const ts = Date.now();
  const payload = JSON.stringify({ spki: tv.spki, device: tv.info, caps: tv.caps, attestation: null });
  return db.tx((c) => tv2.register(c, { owner: o, origin, payload, challengeId: pre, nonce, ts, sig: tv.signFor("register", nonce, ts, payload), ip: "10.0.0.5", ...extra }));
}
async function session(db: DB, tv: Tv) {
  const nonce = await ch(db, tv, "session"); const ts = Date.now();
  return db.tx((c) => tv2.createSession(c, { owner: o, origin, deviceId: tv.deviceId, nonce, ts, sig: tv.signFor("session", nonce, ts) }));
}
async function ack(db: DB, tv: Tv) {
  const nonce = await ch(db, tv, "identify-ack"); const ts = Date.now();
  return db.tx((c) => tv2.identifyAck(c, { owner: o, origin, deviceId: tv.deviceId, nonce, ts, sig: tv.signFor("identify-ack", nonce, ts) }));
}
async function reportTv(db: DB, tv: Tv, info = tv.info, caps: Row = tv.caps) {
  const nonce = await ch(db, tv, "report"); const ts = Date.now();
  const payload = JSON.stringify({ device: info, caps });
  return db.tx((c) => tv2.report(c, { owner: o, origin, deviceId: tv.deviceId, payload, nonce, ts, sig: tv.signFor("report", nonce, ts, payload) }));
}
const open = (db: DB, n = 2) => db.tx((c) => tv2.openWindow(c, { owner: o, minutes: 30, maxDevices: n, by: "1" }));
/** The full staff flow: identify → TV ack → «Ταιριάζει» → approve. */
async function enroll(db: DB, tv: Tv, screen: number, replace = false) {
  assert.equal((await db.tx((c) => tv2.requestIdentify(c, { owner: o, deviceId: tv.deviceId, by: "1" }))).ok, true);
  assert.equal((await session(db, tv)).identify, true, "the PENDING TV learns to show its fingerprint");
  assert.equal((await ack(db, tv)).ok, true);
  assert.equal((await db.tx((c) => tv2.confirmMatch(c, { owner: o, deviceId: tv.deviceId, by: "1" }))).ok, true);
  return db.tx((c) => tv2.approve(c, { owner: o, deviceId: tv.deviceId, screenId: screen, replace, by: "1" }));
}

test("T01/T02/T05: register only inside a staff install window; PENDING shows nothing; identify + ack + match + approve → ACTIVE session", async () => {
  const db = await fresh(); const r = await room(db.query, "113"); const tv = makeTv();
  assert.equal((await registerTv(db, tv)).error, "NO_INSTALL_WINDOW", "T05: no window → nothing created");
  assert.equal(Number((await db.query(`SELECT count(*)::int AS n FROM tv_devices`)).rows[0].n), 0);
  await open(db);
  assert.deepEqual(await registerTv(db, tv), { ok: true, deviceId: tv.deviceId, status: "PENDING" });
  const pend = await session(db, tv);
  assert.deepEqual([pend.ok, pend.error, pend.identify], [false, "PENDING", false], "T01: no room data, no session");
  assert.equal((await db.tx((c) => tv2.approve(c, { owner: o, deviceId: tv.deviceId, screenId: r.screen, by: "1" }))).error, "CORRELATION_REQUIRED", "no approval without the visual match");
  const ap = await enroll(db, tv, r.screen);
  assert.equal(ap.ok, true);
  const s = await session(db, tv);
  assert.equal(s.ok, true);
  assert.equal(s.room, "113");
  const acc = await tv2.sessionAccess(db.c, { owner: o, session: s.session });
  assert.deepEqual([acc?.deviceId, acc?.roomCode], [tv.deviceId, "113"]);
  // the room's page and actions accept the v207 session cookie
  const a = await deviceAccess(db.c, { token: r.token, cookie: `corali_tv2=${s.session}` });
  assert.equal(a?.mode, "device"); assert.equal(mayActAsTv(a), true);
  for (const k of ["device.registered", "device.identify_requested", "device.identified", "device.correlated", "device.approved"]) assert.ok((await db.query(`SELECT 1 FROM tv_device_events WHERE kind=$1`, [k])).rowCount, k);
});

test("T04/T06/T23: forged registration, wrong hotel / origin / purpose, replay and concurrent use of one challenge", async () => {
  const db = await fresh(); await open(db, 5); const tv = makeTv(), evil = makeTv();
  const pre = "a".repeat(20);
  const payload = JSON.stringify({ spki: tv.spki, device: tv.info, caps: tv.caps, attestation: null });
  const reg = async (sigBy: Tv, opts: Row = {}) => {
    const nonce = ((await tv2.issueChallenge(db.c, { owner: o, deviceId: pre, purpose: "register" })) as unknown as { nonce: string }).nonce;
    const ts = Number(opts.ts ?? Date.now()), p = String(opts.payload ?? payload), signed = String(opts.signed ?? p);
    return db.tx((c) => tv2.register(c, { owner: o, origin: String(opts.origin ?? origin), payload: p, challengeId: pre, nonce, ts, sig: sigBy.signFor("register", nonce, ts, signed) }));
  };
  assert.equal((await reg(evil)).error, "PROOF_FAILED", "signed by another key for this SPKI");
  assert.equal((await reg(tv, { origin: "https://evil.example" })).error, "PROOF_FAILED", "another origin");
  assert.equal((await reg(tv, { payload: JSON.stringify({ spki: tv.spki, device: { ...tv.info, model: "X" }, caps: tv.caps, attestation: null }), signed: payload })).error, "PROOF_FAILED", "edited after signing");
  assert.equal((await reg(tv, { ts: Date.now() - 10 * 60_000 })).error, "STALE");
  assert.equal((await registerTv(db, tv)).ok, true);
  // replay: the same session proof twice / used for another purpose
  let nonce = await ch(db, tv, "session"); let ts = Date.now();
  const sig = tv.signFor("session", nonce, ts);
  const twice = await Promise.all([0, 1].map(() => db.tx((c) => tv2.createSession(c, { owner: o, origin, deviceId: tv.deviceId, nonce, ts, sig }))));
  assert.equal(twice.filter((x) => x.error === "PENDING").length, 1, "T23: exactly one use of a challenge");
  assert.equal(twice.filter((x) => x.error === "PROOF_FAILED").length, 1);
  nonce = await ch(db, tv, "report"); ts = Date.now();
  assert.equal((await db.tx((c) => tv2.createSession(c, { owner: o, origin, deviceId: tv.deviceId, nonce, ts, sig: tv.signFor("report", nonce, ts) }))).error, "PROOF_FAILED", "a challenge of another purpose");
  // expired challenge
  nonce = await ch(db, tv, "session"); ts = Date.now();
  assert.equal((await db.tx((c) => tv2.createSession(c, { owner: o, origin, deviceId: tv.deviceId, nonce, ts, sig: tv.signFor("session", nonce, ts), now: Date.now() + CHALLENGE_TTL_MS + 1 }))).error, "PROOF_FAILED");
  // a non-P-256 / garbage key
  assert.equal(parseSpki("AAAA"), null);
});

test("T20/T21: a stolen bootstrap link holds no secret; a malicious PENDING device inside an open window never gets data or approval", async () => {
  const db = await fresh(); const r = await room(db.query, "113");
  await open(db, 2); const real = makeTv(), evil = makeTv({ ...INFO });
  assert.equal((await registerTv(db, evil)).ok, true, "an attacker may register inside an open window");
  assert.equal((await registerTv(db, real)).ok, true);
  assert.equal((await registerTv(db, makeTv())).error, "INSTALL_WINDOW_FULL", "limited per window");
  // nothing of any room before approval
  assert.equal((await session(db, evil)).error, "PENDING");
  assert.equal((await deviceAccess(db.c, { token: r.token, cookie: null }))?.mode !== "device", true);
  // staff identify the REAL one: only it is told to show its fingerprint; the attacker cannot ack another device's request
  await db.tx((c) => tv2.requestIdentify(c, { owner: o, deviceId: real.deviceId, by: "1" }));
  assert.equal((await session(db, evil)).identify, false);
  assert.equal((await ack(db, evil)).error, "NO_IDENTIFY_REQUEST");
  assert.equal((await db.tx((c) => tv2.confirmMatch(c, { owner: o, deviceId: evil.deviceId, by: "1" }))).error, "NO_IDENTIFY_ACK");
  // identifying the attacker cancels the real one's request (one at a time)
  await db.tx((c) => tv2.requestIdentify(c, { owner: o, deviceId: evil.deviceId, by: "1" }));
  assert.equal((await session(db, real)).identify, false);
  // fingerprints differ (staff compare against the physical TV)
  assert.notDeepEqual(fingerprint(real.spki), fingerprint(evil.spki));
  assert.equal((await db.tx((c) => tv2.reject(c, { owner: o, deviceId: evil.deviceId, by: "1" }))).ok, true);
  assert.equal((await registerTv(db, evil)).error, "DEVICE_CLOSED", "a rejected key stays out");
  // window closed → no more registrations
  await db.tx((c) => tv2.closeWindow(c, { owner: o }));
  assert.equal((await registerTv(db, makeTv())).error, "NO_INSTALL_WINDOW");
  // identify ack too late
  await db.tx((c) => tv2.requestIdentify(c, { owner: o, deviceId: real.deviceId, by: "1", now: Date.now() - IDENTIFY_MS - 1000 }));
  assert.equal((await ack(db, real)).error, "NO_IDENTIFY_REQUEST");
});

test("T24: two TVs approved for the same room at the same time — exactly one wins; a second needs an explicit replace", async () => {
  const db = await fresh(); const r = await room(db.query, "113"); await open(db, 3);
  const a = makeTv(), b = makeTv();
  for (const t of [a, b]) {
    await registerTv(db, t);
    await db.tx((c) => tv2.requestIdentify(c, { owner: o, deviceId: t.deviceId, by: "1" }));
    await ack(db, t);
    await db.tx((c) => tv2.confirmMatch(c, { owner: o, deviceId: t.deviceId, by: "1" }));
  }
  const res = await Promise.all([a, b].map((t) => db.tx((c) => tv2.approve(c, { owner: o, deviceId: t.deviceId, screenId: r.screen, by: "1" }))));
  assert.equal(res.filter((x) => x.ok).length, 1);
  assert.equal(res.filter((x) => x.error === "ROOM_HAS_TV").length, 1);
  assert.equal(Number((await db.query(`SELECT count(*)::int AS n FROM tv_devices WHERE status='ACTIVE' AND tv_screen_id=$1`, [r.screen])).rows[0].n), 1);
});

test("T07/T08/T16/T25: move, replace and revoke — old sessions die at once on every check; no data of the old room", async () => {
  const db = await fresh(); const r1 = await room(db.query, "113"), r2 = await room(db.query, "114"); await open(db, 3);
  const tv = makeTv(); await registerTv(db, tv); await enroll(db, tv, r1.screen);
  const s1 = (await session(db, tv)).session;
  // move → old session invalid, room 113 «guest», new session for 114
  assert.equal((await db.tx((c) => tv2.move(c, { owner: o, deviceId: tv.deviceId, screenId: r2.screen, by: "1" }))).ok, true);
  assert.equal(await tv2.sessionAccess(db.c, { owner: o, session: s1 }), null);
  assert.equal((await deviceAccess(db.c, { token: r1.token, cookie: `corali_tv2=${s1}` }))?.mode, "guest");
  const s2 = (await session(db, tv)).session;
  assert.equal((await tv2.sessionAccess(db.c, { owner: o, session: s2 }))?.roomCode, "114");
  // replace with a new TV → old REPLACED, its session dead
  const nt = makeTv(); await registerTv(db, nt);
  assert.equal((await enroll(db, nt, r2.screen)).error, "ROOM_HAS_TV");
  await db.tx((c) => tv2.requestIdentify(c, { owner: o, deviceId: nt.deviceId, by: "1" })); await ack(db, nt);
  await db.tx((c) => tv2.confirmMatch(c, { owner: o, deviceId: nt.deviceId, by: "1" }));
  assert.equal((await db.tx((c) => tv2.approve(c, { owner: o, deviceId: nt.deviceId, screenId: r2.screen, replace: true, by: "1" }))).ok, true);
  assert.equal(await tv2.sessionAccess(db.c, { owner: o, session: s2 }), null);
  assert.equal((await session(db, tv)).error, "DEVICE_CLOSED");
  assert.equal((await db.query(`SELECT status FROM tv_devices WHERE device_id=$1`, [tv.deviceId])).rows[0].status, "REPLACED");
  // revoke with an active session → immediate 401 everywhere
  const s3 = (await session(db, nt)).session;
  await db.query(`INSERT INTO tv_screen_commands(owner_id,room_id,command,status,created_at,expires_at) VALUES($1,$2,'SET_VOLUME','PENDING',$3,$4)`, [o, r2.id, Date.now(), Date.now() + 60_000]);
  assert.equal((await db.tx((c) => tv2.revoke(c, { owner: o, deviceId: nt.deviceId, by: "1" }))).ok, true);
  assert.equal(await tv2.sessionAccess(db.c, { owner: o, session: s3 }), null);
  assert.equal(mayActAsTv(await deviceAccess(db.c, { token: r2.token, cookie: `corali_tv2=${s3}` })), false);
  assert.equal((await db.query(`SELECT status,error FROM tv_screen_commands WHERE room_id=$1`, [r2.id])).rows[0].status, "FAILED", "pending commands cancelled");
  // a tampered binding (e.g. a v206 release) also kills the session
  const t3 = makeTv(); await registerTv(db, t3); await enroll(db, t3, r1.screen);
  const s4 = (await session(db, t3)).session;
  await db.query(`UPDATE tv_screens SET binding_version=binding_version+1 WHERE id=$1`, [r1.screen]);
  assert.equal(await tv2.sessionAccess(db.c, { owner: o, session: s4 }), null);
  assert.equal((await session(db, t3)).error, "BINDING_CHANGED");
});

test("T03/T11/T22/T28/T29: capabilities are fail-closed — unknown model, a TV's claim, other firmware, unapproved or self-approved evidence enable nothing", async () => {
  const db = await fresh(); await tv2.ensureDefaultProfiles(db.c, o);
  const pid = Number((await db.query(`SELECT id FROM tv_profiles WHERE match_manufacturer='horizon'`)).rows[0].id);
  const dev = { caps: CAPS, buildFingerprint: INFO.buildFingerprint };
  const ev = async () => (await db.query(`SELECT * FROM tv_capability_evidence WHERE profile_id=$1`, [pid])).rows;
  // default profiles: no evidence → nothing active (T11 / pilot docs do not count)
  let eff = effectiveCapabilities({ device: dev, profileMatched: true, evidence: await ev() });
  assert.ok(Object.values(eff).every((x) => x.state !== "SUPPORTED_VERIFIED"));
  assert.equal(eff.privacy_cleanup.state, "NEEDS_STAFF");
  // unknown model
  eff = effectiveCapabilities({ device: dev, profileMatched: false, evidence: [] });
  assert.ok(Object.values(eff).every((x) => x.state !== "SUPPORTED_VERIFIED"));
  // PASS recorded but not approved → inactive; approved by the same person → refused
  const id = Number((await tv2.recordEvidence(db.c, { evidence: { evidenceRef: "QA: photos + logs of the physical test" }, owner: o, profileId: pid, capability: "volume_control", mechanism: "audiomanager", buildFingerprint: INFO.buildFingerprint, result: "PASS", method: "controlled_test", by: "1" }) as unknown as { id: number }).id);
  eff = effectiveCapabilities({ device: dev, profileMatched: true, evidence: await ev() });
  assert.equal(eff.volume_control.state, "SUPPORTED_UNVERIFIED");
  assert.equal((await tv2.approveEvidence(db.c, { owner: o, id, by: "1" })).error, "SECOND_ADMIN_REQUIRED", "T29");
  assert.equal((await tv2.approveEvidence(db.c, { owner: o, id, by: "2" })).ok, true);
  eff = effectiveCapabilities({ device: dev, profileMatched: true, evidence: await ev() });
  assert.equal(eff.volume_control.state, "SUPPORTED_VERIFIED");
  assert.equal(commandAllowed("SET_VOLUME", eff), true);
  assert.equal(commandAllowed("MENU_UNLOCK", eff), false);
  assert.equal(commandAllowed("SOMETHING_NEW", eff), false);
  // T28: same model, another firmware → not verified
  eff = effectiveCapabilities({ device: { ...dev, buildFingerprint: "horizon/fw:12/NEW" }, profileMatched: true, evidence: await ev() });
  assert.equal(eff.volume_control.state, "SUPPORTED_UNVERIFIED");
  assert.match(eff.volume_control.reason, /άλλο firmware/);
  // the TV must still report the mechanism and the permission
  eff = effectiveCapabilities({ device: { caps: { volume_control: { mechanisms: ["audiomanager"], permission: false } }, buildFingerprint: INFO.buildFingerprint }, profileMatched: true, evidence: await ev() });
  assert.notEqual(eff.volume_control.state, "SUPPORTED_VERIFIED");
  // a later FAIL / REVOKED switches it off immediately
  await tv2.revokeCapability(db.c, { owner: o, profileId: pid, capability: "volume_control", mechanism: "audiomanager", buildFingerprint: INFO.buildFingerprint, by: "1" });
  eff = effectiveCapabilities({ device: dev, profileMatched: true, evidence: await ev() });
  assert.notEqual(eff.volume_control.state, "SUPPORTED_VERIFIED");
  // T22: a forged model claim gets only that model's (evidence-backed) profile — never more than the evidence allows
  assert.ok(Object.values(effectiveCapabilities({ device: { caps: { privacy_cleanup: { mechanisms: ["self_adb"], permission: true } }, buildFingerprint: "fake" }, profileMatched: true, evidence: await ev() })).every((x) => x.state !== "SUPPORTED_VERIFIED"));
});

test("T10/T26/T12: a firmware or permission change drops capabilities at once, cancels now-forbidden commands, and stops unverified clearing", async () => {
  const db = await fresh(); const r = await room(db.query, "113"); await open(db); await tv2.ensureDefaultProfiles(db.c, o);
  const tv = makeTv(); await registerTv(db, tv); await enroll(db, tv, r.screen);
  const pid = Number((await db.query(`SELECT id FROM tv_profiles WHERE match_manufacturer='horizon'`)).rows[0].id);
  for (const [cap, mech] of [["volume_control", "audiomanager"], ["privacy_cleanup", "self_adb"]]) {
    const pc = cap === "privacy_cleanup"; // only a TV-measured supervised-trial PASS certifies the cleanup
    const id = Number((await tv2.recordEvidence(db.c, { evidence: { evidenceRef: "QA: photos + logs of the physical test", appVersion: 23, ...(pc ? { proof: { kind: "cleanup_trial" }, environment: "production" } : {}) }, owner: o, profileId: pid, capability: cap, mechanism: mech, buildFingerprint: INFO.buildFingerprint, result: "PASS", method: "controlled_test", by: "1", measured: pc }) as unknown as { id: number }).id);
    await tv2.approveEvidence(db.c, { owner: o, id, by: "2" });
  }
  assert.equal(await tv2.deviceAllows(db.c, o, tv.deviceId, "SET_VOLUME"), true);
  assert.equal(await tv2.deviceAllows(db.c, o, tv.deviceId, "privacy_cleanup"), true);
  const now = Date.now();
  await db.query(`INSERT INTO tv_screen_commands(owner_id,room_id,command,status,created_at,expires_at) VALUES($1,$2,'SET_VOLUME','PENDING',$3,$4),($1,$2,'SHOW_WELCOME','PENDING',$3,$4)`, [o, r.id, now, now + 60_000]);
  const b = Number((await db.query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at) VALUES($1,'Q','QA','2026-07-01','2026-07-03','checked_out',$2,1,0,$3) RETURNING id`, [o, r.id, now])).rows[0].id);
  await db.query(`INSERT INTO tv_privacy_jobs(owner_id,booking_id,room_id,tv_screen_id,checkout_at_ms,created_at_ms,status,executor) VALUES($1,$2,$3,$4,$5,$5,'RUNNING','tv_agent')`, [o, b, r.id, r.screen, now]);
  // 1.28 final review: the room's «remove guest profiles» switch was ON for the old firmware
  await db.query(`UPDATE tv_devices SET privacy_remove_profiles=1 WHERE device_id=$1`, [tv.deviceId]);
  const unchanged = await reportTv(db, tv, INFO);
  assert.equal(unchanged.changed, false);
  assert.equal(Number((await db.query(`SELECT privacy_remove_profiles AS rp FROM tv_devices WHERE device_id=$1`, [tv.deviceId])).rows[0].rp), 1, "the same firmware keeps the switch");
  // firmware update reported (T26)
  const rep = await reportTv(db, tv, { ...INFO, buildFingerprint: "horizon/fw:12/OTA" });
  assert.equal(rep.changed, true);
  assert.equal(Number((await db.query(`SELECT privacy_remove_profiles AS rp FROM tv_devices WHERE device_id=$1`, [tv.deviceId])).rows[0].rp), 0, "1.28 final review: a firmware change turns guest-profile removal OFF until an admin turns it on again");
  assert.equal(await tv2.deviceAllows(db.c, o, tv.deviceId, "SET_VOLUME"), false);
  assert.equal(await tv2.deviceAllows(db.c, o, tv.deviceId, "privacy_cleanup"), false);
  const cmds = Object.fromEntries((await db.query(`SELECT command,status FROM tv_screen_commands WHERE room_id=$1`, [r.id])).rows.map((x) => [x.command, x.status]));
  assert.deepEqual(cmds, { SET_VOLUME: "FAILED", SHOW_WELCOME: "PENDING" });
  assert.equal((await db.query(`SELECT status FROM tv_privacy_jobs WHERE tv_screen_id=$1`, [r.screen])).rows[0].status, "NEEDS_STAFF", "T12: never READY without verified cleanup");
  assert.ok((await db.query(`SELECT 1 FROM tv_device_events WHERE kind='device.firmware_changed'`)).rowCount);
  // permission withdrawn on the same firmware → also a change
  await reportTv(db, tv, INFO);
  const rep2 = await reportTv(db, tv, INFO, { ...CAPS, volume_control: { mechanisms: ["audiomanager"], permission: false } });
  assert.equal(rep2.changed, true);
  assert.equal(await tv2.deviceAllows(db.c, o, tv.deviceId, "SET_VOLUME"), false);
});

test("T13b (1.24): an app update with the SAME key keeps the device, its room and its session — no new registration, no firmware alert", async () => {
  const db = await fresh(); const r = await room(db.query, "113"); const tv = makeTv();
  await open(db);
  assert.equal((await registerTv(db, tv)).ok, true);
  assert.equal((await enroll(db, tv, r.screen)).ok, true);
  const before = await session(db, tv);
  assert.equal(before.room, "113");
  const devBefore = (await db.query(`SELECT device_id,status,public_key_spki,created_at FROM tv_devices WHERE device_id=$1`, [tv.deviceId])).rows[0];
  // the restarted 1.25 app (versionCode 26) reports with the same Keystore key
  const rep = await reportTv(db, tv, { ...INFO, appVersion: 26 }, { ...CAPS, app_update: { mechanisms: ["self_adb_stream"], permission: true } });
  assert.equal(rep.ok, true);
  const dev = (await db.query(`SELECT device_id,status,public_key_spki,created_at,app_version FROM tv_devices WHERE device_id=$1`, [tv.deviceId])).rows[0];
  assert.deepEqual({ ...dev, app_version: undefined }, { ...devBefore, app_version: undefined }, "same device id, key, status ACTIVE, created_at");
  assert.equal(Number(dev.app_version), 26, "the real version is recorded");
  assert.equal(Number((await db.query(`SELECT count(*)::int AS n FROM tv_devices`)).rows[0].n), 1, "no second (PENDING) device");
  assert.equal((await db.query(`SELECT 1 FROM tv_device_events WHERE kind='device.firmware_changed'`)).rowCount, 0, "an app update is not a firmware change");
  assert.equal((await session(db, tv)).room, "113", "the session still opens for room 113 (no re-enrolment)");
});

test("T13: 1.21 → 1.22 upgrade keeps the room only with proof of the APPROVED 1.21 identity and of the new key; the old key is dead afterwards", async () => {
  const db = await fresh(); const r = await room(db.query, "113");
  const iid = "1b4e28ba-2fa1-4d2a-9f3c-1a2b3c4d5e6f", key = "a1".repeat(32);
  const hash = createHash("sha256").update(`corali-tv-device:${key}`).digest("hex");
  await db.query(`UPDATE tv_screens SET install_id=$2,binding_version=1 WHERE id=$1`, [r.screen, iid]);
  await db.query(`INSERT INTO tv_installations(owner_id,install_id,tv_screen_id,room_id,status,binding_version,first_seen_at,last_seen_at,device_key_hash) VALUES($1,$2,$3,$4,'APPROVED',1,1,1,$5)`, [o, iid, r.screen, r.id, hash]);
  const tv = makeTv();
  const up = async (k: string, installId = iid) => {
    const nonce = await ch(db, tv, "upgrade"); const ts = Date.now();
    const payload = JSON.stringify({ installId, spki: tv.spki, device: tv.info, caps: tv.caps });
    return db.tx((c) => tv2.upgrade(c, { owner: o, origin, installId, deviceKey: k, payload, nonce, ts, sig: tv.signFor("upgrade", nonce, ts, payload) }));
  };
  assert.equal((await up("b2".repeat(32))).error, "OLD_IDENTITY_INVALID", "wrong 1.21 key");
  assert.equal((await up(key, "7d444840-9dc0-41e2-b0a1-0123456789ab")).error, "OLD_IDENTITY_INVALID");
  // the pilot app update that brought it here (DELIVERED, its report lost) and an unrelated waiting command
  // v207 fix: plus a waiting update to a HIGHER version than the one upgrading (23) — never marked EXECUTED by it
  // review: and two that were NOT proven by this TV — one never handed out (PENDING), one delivered 6 h ago
  await db.query(`INSERT INTO tv_screen_commands(owner_id,room_id,command,source,status,created_at,expires_at,value,delivered_at) VALUES($1,$2,'APP_UPDATE','manual','DELIVERED',$3,$4,23,$3),($1,$2,'SCREEN_OFF','manual','PENDING',$3,$4,NULL,NULL),($1,$2,'APP_UPDATE','manual','PENDING',$3,$4,26,NULL),($1,$2,'APP_UPDATE','manual','PENDING',$3,$4,22,NULL),($1,$2,'APP_UPDATE','manual','DELIVERED',$5,$4,21,$5)`, [o, r.id, Date.now(), Date.now() + 600_000, Date.now() - 6 * 3_600_000]);
  const ok = await up(key, iid.toUpperCase());
  assert.equal(ok.ok, true, "installation id compared case-insensitively");
  const cmds = Object.fromEntries((await db.query(`SELECT command,value,status FROM tv_screen_commands WHERE room_id=$1`, [r.id])).rows.map((x) => [`${x.command}${x.value ?? ""}`, x.status]));
  assert.equal(cmds.APP_UPDATE23, "EXECUTED", "the upgrade (app version 23) proves the update to 23");
  assert.notEqual(cmds.APP_UPDATE26, "EXECUTED", "…but never an update to 26: no false EXECUTED");
  assert.notEqual(cmds.APP_UPDATE22, "EXECUTED", "a PENDING update was never handed out: not proven by this TV");
  assert.notEqual(cmds.APP_UPDATE21, "EXECUTED", "a delivery 6 h old is past its ack window: not proven by this request");
  assert.equal(cmds.SCREEN_OFF, "FAILED", "other commands are cancelled with the new binding");
  assert.equal((await db.query(`SELECT status FROM tv_installations WHERE install_id=$1`, [iid])).rows[0].status, "SUPERSEDED");
  assert.equal((await session(db, tv)).room, "113");
  assert.equal((await up(key)).error, "OLD_IDENTITY_INVALID", "the 1.21 identity cannot be used twice");
});

test("T09: reinstall / factory reset = a new key → new PENDING (only in a window); the installed TV keeps its room until staff replace it", async () => {
  const db = await fresh(); const r = await room(db.query, "113"); await open(db, 2);
  const tv = makeTv(); await registerTv(db, tv); await enroll(db, tv, r.screen);
  const again = makeTv(); // same TV after a reset: new keystore key
  assert.equal((await registerTv(db, again)).status, "PENDING");
  assert.equal((await session(db, tv)).ok, true, "old one still ACTIVE");
  assert.equal((await session(db, again)).error, "PENDING");
});

test("red team round 1: v206 actions on a 1.22 room retire the device; challenges cannot be exhausted or issued for unknown devices; evidence approval needs an owner/admin", async () => {
  const db = await fresh(); const r = await room(db.query, "113"); await open(db, 3);
  const { releaseBinding, approveInstallation } = await import("../scripts/tv-identity.mjs");
  const tv = makeTv(); await registerTv(db, tv); await enroll(db, tv, r.screen);
  const s = (await session(db, tv)).session;
  // v206 «Release» on a 1.22 room → device REVOKED, session gone, the room can take a new 1.22 TV
  assert.equal((await db.tx((c) => releaseBinding(c as never, { owner: o, screenId: r.screen, staffId: "1" }))).ok, true);
  assert.equal((await db.query(`SELECT status FROM tv_devices WHERE device_id=$1`, [tv.deviceId])).rows[0].status, "REVOKED");
  assert.equal(await tv2.sessionAccess(db.c, { owner: o, session: s }), null);
  const t2 = makeTv(); await registerTv(db, t2);
  assert.equal((await enroll(db, t2, r.screen)).ok, true, "no orphan ACTIVE device blocks the room");
  // v206 approval of a 1.21 installation into the 1.22 room → the 1.22 device REPLACED
  const iid = "1b4e28ba-2fa1-4d2a-9f3c-1a2b3c4d5e6f";
  const instId = Number((await db.query(`INSERT INTO tv_installations(owner_id,install_id,tv_screen_id,room_id,status,binding_version,first_seen_at,last_seen_at) VALUES($1,$2,$3,$4,'PENDING',0,1,1) RETURNING id`, [o, iid, r.screen, r.id])).rows[0].id);
  assert.equal((await db.tx((c) => approveInstallation(c as never, { owner: o, installationId: instId, staffId: "1" }))).ok, true);
  assert.equal((await db.query(`SELECT status FROM tv_devices WHERE device_id=$1`, [t2.deviceId])).rows[0].status, "REPLACED");
  // challenges: unknown device → none for session/report; a flood of one purpose never blocks another, nor itself
  assert.equal((await tv2.issueChallenge(db.c, { owner: o, deviceId: "b".repeat(20), purpose: "session" })).error, "NOT_FOUND");
  const t3 = makeTv(); await registerTv(db, t3);
  for (let i = 0; i < 12; i++) assert.equal((await tv2.issueChallenge(db.c, { owner: o, deviceId: t3.deviceId, purpose: "report" })).ok, true);
  assert.equal((await session(db, t3)).error, "PENDING", "the TV still gets its session challenge");
  // evidence: approval only by an owner / admin
  await tv2.ensureDefaultProfiles(db.c, o);
  const pid = Number((await db.query(`SELECT id FROM tv_profiles LIMIT 1`)).rows[0].id);
  const id = Number(((await tv2.recordEvidence(db.c, { evidence: { evidenceRef: "QA: photos + logs of the physical test" }, owner: o, profileId: pid, capability: "volume_control", mechanism: "audiomanager", buildFingerprint: "x", result: "PASS", method: "test", by: "1" })) as unknown as { id: number }).id);
  assert.equal((await tv2.approveEvidence(db.c, { owner: o, id, by: "2", role: "reception" })).error, "ADMIN_REQUIRED");
  assert.equal((await tv2.revokeCapability(db.c, { owner: o, profileId: pid, capability: "volume_control", mechanism: "ir", buildFingerprint: "x", by: "1" })).error, "INVALID_CAPABILITY");
  // the fingerprint depends on the identify request's nonce (not precomputable)
  assert.notDeepEqual(fingerprint(tv.spki, "a"), fingerprint(tv.spki, "b"));
  assert.equal(fingerprint(tv.spki, "a").length, 6);
});

test("red team round 2: every verified standby mechanism is listed (SCREEN_OFF follows the room's mode among them); only approved PASS counts", () => {
  const fp = "xiaomi/fw/1";
  const pass = (mechanism: string, id: number) => ({ id, capability: "standby", mechanism, build_fingerprint: fp, result: "PASS", at: 1, by_user: "1", approved_by: "2", approved_at: 2 });
  const device = { caps: { standby: { mechanisms: ["device_admin", "black_screen"], permission: true } }, buildFingerprint: fp };
  let eff = effectiveCapabilities({ device, profileMatched: true, evidence: [pass("device_admin", 1), pass("black_screen", 2)] });
  assert.equal(eff.standby.state, "SUPPORTED_VERIFIED");
  assert.deepEqual(eff.standby.mechanisms, ["device_admin", "black_screen"]);
  // one mechanism without approval → only the other is verified
  eff = effectiveCapabilities({ device, profileMatched: true, evidence: [pass("device_admin", 1), { ...pass("black_screen", 2), approved_by: null, approved_at: null }] });
  assert.deepEqual(eff.standby.mechanisms, ["device_admin"]);
  // unknown model → nothing verified
  eff = effectiveCapabilities({ device, profileMatched: false, evidence: [pass("device_admin", 1)] });
  assert.deepEqual(eff.standby.mechanisms, []);
});

test("firmware change alert: a firmware / model change of an ACTIVE 1.22 TV is listed (room, from → to) until staff mark it «Ελέγχθηκε»; a permission-only change is not", async () => {
  const db = await fresh(); const r = await room(db.query, "211");
  await open(db);
  const tv = makeTv();
  assert.equal((await registerTv(db, tv)).ok, true);
  assert.equal((await enroll(db, tv, r.screen)).ok, true);
  assert.deepEqual(await tv2.firmwareChanges(db.c, o), []);
  // permission withdrawn only → capabilities event, no firmware alert
  await reportTv(db, tv, INFO, { ...CAPS, volume_control: { mechanisms: ["audiomanager"], permission: false } });
  assert.deepEqual(await tv2.firmwareChanges(db.c, o), []);
  // automatic OTA → alert
  await reportTv(db, tv, { ...INFO, buildFingerprint: "horizon/fw:12/OTA" });
  const fw = await tv2.firmwareChanges(db.c, o);
  assert.equal(fw.length, 1);
  assert.deepEqual([fw[0].deviceId, fw[0].roomCode, fw[0].from, fw[0].to], [tv.deviceId, "211", INFO.buildFingerprint, "horizon/fw:12/OTA"]);
  // staff «Ελέγχθηκε» → closed; a second ack has nothing to close
  assert.equal((await db.tx((c) => tv2.ackFirmware(c, { owner: o, deviceId: tv.deviceId, by: "1" }))).ok, true);
  assert.deepEqual(await tv2.firmwareChanges(db.c, o), []);
  assert.equal((await db.tx((c) => tv2.ackFirmware(c, { owner: o, deviceId: tv.deviceId, by: "1" }))).error, "NOTHING_TO_ACK");
  // a later update opens a new alert; older than 14 days → no longer listed
  await reportTv(db, tv, { ...INFO, buildFingerprint: "horizon/fw:13/OTA" });
  assert.equal((await tv2.firmwareChanges(db.c, o)).length, 1);
  assert.equal((await tv2.firmwareChanges(db.c, o, Date.now() + tv2.FIRMWARE_ALERT_MS + 1000)).length, 0);
  // a revoked TV is not listed
  await db.tx((c) => tv2.revoke(c, { owner: o, deviceId: tv.deviceId, by: "1" }));
  assert.deepEqual(await tv2.firmwareChanges(db.c, o), []);
});

test("app_update: the 1.22/1.23 path install (self_adb) is no longer a mechanism — even an approved PASS never verifies it (failed on the Xiaomi 113)", () => {
  const fp = "xiaomi/fw/1";
  const pass = { id: 1, capability: "app_update", mechanism: "self_adb", build_fingerprint: fp, result: "PASS", at: 1, by_user: "1", approved_by: "2", approved_at: 2 };
  for (const mechanisms of [["self_adb"], ["self_adb_stream", "self_adb"]]) {
    const device = { caps: { app_update: { mechanisms, permission: true } }, buildFingerprint: fp };
    assert.notEqual(effectiveCapabilities({ device, profileMatched: true, evidence: [pass] }).app_update.state, "SUPPORTED_VERIFIED", mechanisms.join("+"));
    assert.equal(commandAllowed("APP_UPDATE", effectiveCapabilities({ device, profileMatched: true, evidence: [pass] })), false);
  }
});

test("app_update 1.24: the streamed install (self_adb_stream) is a NEW mechanism — evidence for the failed path install never carries over", () => {
  const fp = "xiaomi/fw/1";
  const device = { caps: { app_update: { mechanisms: ["self_adb_stream"], permission: true } }, buildFingerprint: fp };
  const oldPass = { id: 1, capability: "app_update", mechanism: "self_adb", build_fingerprint: fp, result: "PASS", at: 1, by_user: "1", approved_by: "2", approved_at: 2 };
  assert.notEqual(effectiveCapabilities({ device, profileMatched: true, evidence: [oldPass] }).app_update.state, "SUPPORTED_VERIFIED", "a 1.2x «self_adb» PASS does not verify the stream");
  assert.equal(commandAllowed("APP_UPDATE", effectiveCapabilities({ device, profileMatched: true, evidence: [oldPass] })), false);
  const streamPass = { ...oldPass, id: 2, mechanism: "self_adb_stream" };
  assert.equal(effectiveCapabilities({ device, profileMatched: true, evidence: [streamPass] }).app_update.state, "SUPPORTED_VERIFIED", "verified only by its own evidence, per firmware, two people");
  assert.equal(effectiveCapabilities({ device, profileMatched: true, evidence: [{ ...streamPass, approved_by: null, approved_at: null }] }).app_update.state === "SUPPORTED_VERIFIED", false, "one person is not enough");
});

test("owner decision 2/12/2026: the central administrator may approve their OWN evidence only after a verified step-up — stored as owner_verified; admins and unverified owners still need a second person", async () => {
  const db = await fresh(); await tv2.ensureDefaultProfiles(db.c, o);
  const pid = Number((await db.query(`SELECT id FROM tv_profiles WHERE match_manufacturer='horizon'`)).rows[0].id);
  const dev = { caps: { ...CAPS, app_update: { mechanisms: ["self_adb_stream"], permission: true } }, buildFingerprint: INFO.buildFingerprint };
  const ev = async () => (await db.query(`SELECT * FROM tv_capability_evidence WHERE profile_id=$1`, [pid])).rows;
  // a TYPED PASS (no measurement by the TV) can never be self-approved, not even by the verified owner (decision confirmed 2/12/2026)
  const typed = Number((await tv2.recordEvidence(db.c, { owner: o, profileId: pid, capability: "app_update", mechanism: "self_adb_stream", buildFingerprint: INFO.buildFingerprint, result: "PASS", method: "physical_test", evidence: { measuredProof: true, evidenceRef: "QA: photos + logs of the physical test" }, by: "1" }) as unknown as { id: number }).id);
  assert.equal((await tv2.approveEvidence(db.c, { owner: o, id: typed, by: "1", role: "owner", ownerVerified: true })).error, "SECOND_ADMIN_REQUIRED", "typed «measuredProof» is stripped");
  await db.query(`DELETE FROM tv_capability_evidence WHERE id=$1`, [typed]);
  const id = Number((await tv2.recordEvidence(db.c, { evidence: { evidenceRef: "QA: photos + logs of the physical test" }, owner: o, profileId: pid, capability: "app_update", mechanism: "self_adb_stream", buildFingerprint: INFO.buildFingerprint, result: "PASS", method: "physical_test", by: "1", measured: true }) as unknown as { id: number }).id);
  assert.equal((await tv2.approveEvidence(db.c, { owner: o, id, by: "1", role: "owner" })).error, "SECOND_ADMIN_REQUIRED", "owner without verification");
  assert.equal((await tv2.approveEvidence(db.c, { owner: o, id, by: "1", role: "admin", ownerVerified: true })).error, "SECOND_ADMIN_REQUIRED", "an admin cannot use the owner path");
  assert.notEqual(effectiveCapabilities({ device: dev, profileMatched: true, evidence: await ev() }).app_update.state, "SUPPORTED_VERIFIED");
  const r = await tv2.approveEvidence(db.c, { owner: o, id, by: "1", role: "owner", ownerVerified: true }) as unknown as { ok: boolean; mode: string };
  assert.deepEqual([r.ok, r.mode], [true, "owner_verified"]);
  assert.equal((await db.query(`SELECT approval_mode FROM tv_capability_evidence WHERE id=$1`, [id])).rows[0].approval_mode, "owner_verified");
  assert.equal(effectiveCapabilities({ device: dev, profileMatched: true, evidence: await ev() }).app_update.state, "SUPPORTED_VERIFIED", "verified only for this model + firmware + mechanism");
  // a TYPED device id of a registered TV proves nothing (only a measured PASS counts as «real TV»)
  const tvX = makeTv(); await registerTv(db, tvX);
  const typedDev = Number((await tv2.recordEvidence(db.c, { owner: o, profileId: pid, capability: "volume_control", mechanism: "audiomanager", buildFingerprint: INFO.buildFingerprint, result: "PASS", method: "typed", deviceId: tvX.deviceId, by: "1" }) as unknown as { id: number }).id);
  assert.equal((await tv2.approveEvidence(db.c, { owner: o, id: typedDev, by: "2", role: "admin" })).error, "PHYSICAL_EVIDENCE_REQUIRED");
  await db.query(`DELETE FROM tv_capability_evidence WHERE id=$1`, [typedDev]);
  // never VERIFIED from an emulator or a bare statement: no registered TV and no physical evidence reference → refused,
  // whoever approves; the review record keeps who / how / when / what was checked
  const bare = Number((await tv2.recordEvidence(db.c, { owner: o, profileId: pid, capability: "volume_control", mechanism: "audiomanager", buildFingerprint: INFO.buildFingerprint, result: "PASS", method: "emulator", by: "1" }) as unknown as { id: number }).id);
  assert.equal((await tv2.approveEvidence(db.c, { owner: o, id: bare, by: "2", role: "admin" })).error, "PHYSICAL_EVIDENCE_REQUIRED");
  await db.query(`DELETE FROM tv_capability_evidence WHERE id=$1`, [bare]);
  const review = JSON.parse(String((await db.query(`SELECT review_json FROM tv_capability_evidence WHERE id=$1`, [id])).rows[0].review_json));
  assert.deepEqual([review.by, review.mode, review.checks.measuredByTv, review.checks.evidenceRef], ["1", "owner_verified", true, "QA: photos + logs of the physical test"]);
  // a self-approved row written straight into the database (no owner_verified mode) still verifies nothing
  const id2 = Number((await tv2.recordEvidence(db.c, { evidence: { evidenceRef: "QA: photos + logs of the physical test" }, owner: o, profileId: pid, capability: "volume_control", mechanism: "audiomanager", buildFingerprint: INFO.buildFingerprint, result: "PASS", method: "t", by: "1", measured: true }) as unknown as { id: number }).id);
  await db.query(`UPDATE tv_capability_evidence SET approved_at=1,approved_by='1' WHERE id=$1`, [id2]);
  assert.notEqual(effectiveCapabilities({ device: dev, profileMatched: true, evidence: await ev() }).volume_control.state, "SUPPORTED_VERIFIED");
  // the route: every action of the owner is verified (password + 2FA) and logged
  const route = readFileSync("app/api/pms/tv-profiles/route.ts", "utf8");
  assert.match(route, /if \(u\.role === "owner"\) \{\s*const why = await verifyStepUp\(owner, u\.id, `tv_profiles\.\$\{x\.action\}`, x\.stepUp(, \{ requireSecondFactor: OWNER_VERIFIED_ACTIONS\.has\(x\.action\) \})?\);\s*if \(why\) return/);
  assert.match(route, /tv\.evidence\.owner_self_approved/);
  const step = readFileSync("lib/step-up.ts", "utf8");
  assert.match(step, /security\.step_up_failed/); assert.match(step, /STEP_UP_LOCKED/); assert.match(step, /totp_confirmed_at/);
});

test("owner request 2/12/2026: «tested on this TV and it worked» in one step — profile, firmware and mechanism from the TV itself; approved only for the verified owner", async () => {
  const db = await fresh(); const r = await room(db.query, "113"); await open(db); await tv2.ensureDefaultProfiles(db.c, o);
  const tv = makeTv(); await registerTv(db, tv); await enroll(db, tv, r.screen);
  await reportTv(db, tv, INFO, { ...CAPS, app_update: { mechanisms: ["self_adb_stream"], permission: true } });
  const caps = async () => (await session(db, tv)).caps as Record<string, { state: string }>;
  assert.equal((await tv2.confirmTest(db.c, { owner: o, deviceId: tv.deviceId, capability: "standby", by: "1", role: "owner", ownerVerified: true })).error, "NOT_REPORTED", "only what the TV reports");
  // app_update: only after an APP_UPDATE the TV reported EXECUTED in its room, and the TV runs at least that version
  assert.equal((await tv2.confirmTest(db.c, { owner: o, deviceId: tv.deviceId, capability: "app_update", by: "1", role: "owner", ownerVerified: true })).error, "NO_EXECUTED_COMMAND");
  const upd = Date.now();
  await db.query(`INSERT INTO tv_screen_commands(owner_id,room_id,command,status,value,created_at,expires_at,finished_at) VALUES($1,$2,'APP_UPDATE','EXECUTED',$3,$4,$5,$4)`, [o, r.id, INFO.appVersion + 1, upd, upd + 60_000]);
  assert.equal((await tv2.confirmTest(db.c, { owner: o, deviceId: tv.deviceId, capability: "app_update", by: "1", role: "owner", ownerVerified: true })).error, "NO_EXECUTED_COMMAND", "the TV must run that version now");
  await db.query(`UPDATE tv_screen_commands SET value=$2 WHERE room_id=$1 AND command='APP_UPDATE'`, [r.id, INFO.appVersion]);
  // an admin (or an unverified owner): recorded, waits for a second person
  const a = await tv2.confirmTest(db.c, { owner: o, deviceId: tv.deviceId, capability: "app_update", by: "2", role: "admin" }) as unknown as { ok: boolean; approved: boolean; mechanism: string };
  assert.deepEqual([a.ok, a.approved, a.mechanism], [true, false, "self_adb_stream"]);
  assert.notEqual((await caps()).app_update.state, "SUPPORTED_VERIFIED");
  const row = (await db.query(`SELECT build_fingerprint,mechanism,method,result FROM tv_capability_evidence WHERE by_user='2'`)).rows[0];
  assert.deepEqual(row, { build_fingerprint: INFO.buildFingerprint, mechanism: "self_adb_stream", method: "physical_test", result: "PASS" }, "firmware and mechanism taken from the TV");
  // the verified owner: recorded AND approved in one step (owner_verified)
  const b = await tv2.confirmTest(db.c, { owner: o, deviceId: tv.deviceId, capability: "app_update", by: "1", role: "owner", ownerVerified: true }) as unknown as { ok: boolean; approved: boolean; mode: string };
  assert.deepEqual([b.ok, b.approved, b.mode], [true, true, "owner_verified"]);
  assert.equal((await caps()).app_update.state, "SUPPORTED_VERIFIED");
  assert.match(readFileSync("app/api/pms/tv-profiles/route.ts", "utf8"), /case "confirm_test": return confirmTest\(c, \{ owner, deviceId: x\.deviceId, capability: x\.capability, note: x\.note \?\? "", by, role: u\.role, ownerVerified \}\)\.then\(async \(t\) => \{\s*if \(t\.ok && \(t as \{ mode\?: string \}\)\.mode === "owner_verified"\) await recordAudit\([\s\S]*?tv\.evidence\.owner_self_approved[\s\S]*?\}, c\);/);
});

test("owner request 2/12/2026 + red team: a 15-minute owner-verified TRIAL lets ONE TV run the commands of ONE unverified capability; «✓ δούλεψε» needs a REAL change the TV measured", async () => {
  const db = await fresh(); const r = await room(db.query, "113"); const r2 = await room(db.query, "114"); await open(db); await tv2.ensureDefaultProfiles(db.c, o);
  const tv = makeTv(); await registerTv(db, tv); await enroll(db, tv, r.screen);
  await reportTv(db, tv, INFO, { ...CAPS, standby: { mechanisms: ["device_admin", "black_screen"], permission: true }, wake: { mechanisms: ["wakelock"], permission: true }, app_update: { mechanisms: ["self_adb_stream"], permission: true } });
  const d = async () => (await db.query(`SELECT * FROM tv_devices WHERE device_id=$1`, [tv.deviceId])).rows[0];
  const start = (capability: string, x: Record<string, unknown> = {}) => tv2.startTrial(db.c, { owner: o, deviceId: tv.deviceId, capability, by: "1", role: "owner", ownerVerified: true, ...x });
  const confirm = (capability: string, now: number) => tv2.confirmTest(db.c, { owner: o, deviceId: tv.deviceId, capability, by: "1", role: "owner", ownerVerified: true, now });
  const now = Date.now();
  assert.equal(await tv2.deviceAllows(db.c, o, tv.deviceId, "MENU_UNLOCK"), false, "nothing runs without a trial");
  // only the verified central administrator; never cleanup / app update / wake / standby; only what the TV reports
  assert.equal((await start("settings_lock", { by: "2", role: "admin" })).error, "OWNER_VERIFICATION_REQUIRED");
  assert.equal((await start("settings_lock", { ownerVerified: false })).error, "OWNER_VERIFICATION_REQUIRED");
  for (const c of ["privacy_cleanup", "app_update"]) assert.equal((await start(c)).error, "TRIAL_NOT_ALLOWED", c);
  // standby: only with the device-admin off (a black screen keeps the TV «interactive»: no measurable change)
  await db.query(`UPDATE tv_screens SET power_off_mode='black_screen' WHERE id=$1`, [r.screen]);
  assert.equal((await start("standby")).error, "TRIAL_NOT_ALLOWED", "black screen");
  await db.query(`UPDATE tv_screens SET power_off_mode='device_admin' WHERE id=$1`, [r.screen]);
  // never while a guest is in the room
  const b = Number((await db.query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,'TRIAL-1','G','2026-12-01','2026-12-05','checked_in',$2,1,0,$3,$3) RETURNING id`, [o, r.id, now])).rows[0].id);
  assert.equal((await start("settings_lock")).error, "ROOM_OCCUPIED");
  await db.query(`DELETE FROM bookings WHERE id=$1`, [b]);
  assert.equal((await confirm("settings_lock", now)).error, "NO_TRIAL", "«✓ δούλεψε» without a trial");
  const t = await start("settings_lock", { now }) as unknown as { ok: boolean; until: number; mechanism: string };
  assert.deepEqual([t.ok, t.mechanism, t.until], [true, "menulock", now + tv2.TRIAL_MS]);
  const trials = await tv2.activeTrials(db.c, o, await d(), now + 1000);
  assert.equal(tv2.trialAllows(trials, "MENU_UNLOCK"), true); assert.equal(tv2.trialAllows(trials, "MENU_LOCK"), true);
  assert.equal(tv2.trialAllows(trials, "OPEN_FACTORY_MENU"), false, "the Factory Menu is not part of the test");
  assert.equal(tv2.trialAllows(trials, "SET_VOLUME"), false, "only the capability under test"); assert.equal(tv2.trialAllows(trials, "APP_UPDATE"), false);
  assert.equal(tv2.trialAllows(trials, "NOT_A_COMMAND"), false);
  assert.equal(await tv2.deviceAllows(db.c, o, tv.deviceId, "MENU_UNLOCK"), true, "the gate opens for this TV during the trial");
  // an unlock during the trial gets an automatic re-lock at the trial's end (route: app/api/pms/tv/sound/route.ts)
  assert.equal(await tv2.trialUnlockEndsAt(db.c, o, r.id, now + 1000), now + tv2.TRIAL_MS);
  assert.equal(await tv2.trialUnlockEndsAt(db.c, o, r2.id, now + 1000), null, "another room");
  assert.equal(await tv2.trialUnlockEndsAt(db.c, o, r.id, now + tv2.TRIAL_MS + 1), null, "after the trial");
  const snd = readFileSync("app/api/pms/tv/sound/route.ts", "utf8");
  assert.match(snd, /const trialEnd = !x\.lock \? await trialUnlockEndsAt\(db\(\), u\.ownerId, roomId\) : null;/);
  assert.match(snd, /if \(trialEnd && cmd\) \{[\s\S]*?queueCommand\(u\.ownerId, roomId, "MENU_LOCK", "relock", u\.id, null, \{ supersede: false, notBefore: trialEnd, ttlMs: RELOCK_TTL_MS \}\);/);
  // 1.26: every unlock tells the TV itself when to lock again (the test's end, else 60 min) — PMS online or not
  assert.match(snd, /const relockMin = x\.lock \? null : trialEnd \? Math\.max\(1, Math\.ceil\(\(trialEnd - Date\.now\(\)\) \/ 60_000\)\) : UNLOCK_LOCAL_RELOCK_MIN;/);
  assert.match(snd, /"MENU_UNLOCK", "maintenance", u\.id, Math\.round\(MAINTENANCE_UNLOCK_MS \/ 60_000\)/);
  // the trial ends by itself; another firmware, room or binding ends it too
  assert.deepEqual(await tv2.activeTrials(db.c, o, await d(), now + tv2.TRIAL_MS + 1), {});
  assert.deepEqual(await tv2.activeTrials(db.c, o, { ...(await d()), build_fingerprint: "other/fw" }, now + 1000), {});
  assert.deepEqual(await tv2.activeTrials(db.c, o, { ...(await d()), tv_screen_id: r2.screen }, now + 1000), {});
  assert.deepEqual(await tv2.activeTrials(db.c, o, { ...(await d()), binding_version: Number((await d()).binding_version) + 1 }, now + 1000), {}, "re-paired TV");
  // after a lock trial the TV stays LOCKABLE (only MENU_LOCK), whatever happens next
  assert.equal(await tv2.relockAllowed(db.c, o, await d(), now + 30 * 86_400_000), true);
  assert.equal(await tv2.relockAllowed(db.c, o, { ...(await d()), build_fingerprint: "other/fw" }, now + 1000), true);
  assert.match(readFileSync("lib/tv-privacy.ts", "utf8"), /\|\| \(command === "MENU_LOCK" && relock\);/);
  // wake / standby / cleanup cannot be «confirmed» at all (no proof path), even when the TV reports them
  assert.equal((await confirm("privacy_cleanup", now + 1000)).error, "TRIAL_NOT_ALLOWED", "cleanup can never be confirmed here");
  for (const c of ["wake", "standby"]) assert.equal((await confirm(c, now + 1000)).error, "NO_TRIAL", c);
  // «✓ δούλεψε»: a real UNLOCK (LOCKED → UNLOCKED) AND a real LOCK (UNLOCKED → LOCKED), measured by the TV, here, now
  const L = "s3a0h0p3g0e0", U = "s1a0h0p1g0e0";
  const cmd = (roomId: number, command: string, status: string, at: number, text: string | null = null, vol: number | null = null) =>
    db.query(`INSERT INTO tv_screen_commands(owner_id,room_id,command,status,created_at,expires_at,finished_at,result_text,result_volume) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [o, roomId, command, status, at, at + 60_000, at + 500, text, vol]);
  await cmd(r.id, "MENU_UNLOCK", "EXECUTED", now - 60_000, `before=${L} after=${U} adb=`);   // before the trial
  await cmd(r.id, "MENU_UNLOCK", "FAILED", now + 500, `before=${L} after=${L} adb=`);        // failed
  await cmd(r2.id, "MENU_UNLOCK", "EXECUTED", now + 500, `before=${L} after=${U} adb=`);     // another room
  await cmd(r.id, "MENU_UNLOCK", "EXECUTED", now + 550, `already unlocked · ${U}`);           // nothing changed
  assert.equal((await confirm("settings_lock", now + 2000)).error, "NO_EXECUTED_COMMAND");
  await cmd(r.id, "MENU_UNLOCK", "EXECUTED", now + 600, `before=${L} after=${U} adb=PASS | `);
  assert.equal((await confirm("settings_lock", now + 2000)).error, "NO_EXECUTED_COMMAND", "the lock direction must be proven too");
  await cmd(r.id, "MENU_LOCK", "EXECUTED", now + 700, `before=${U} after=${L} adb=PASS | `);
  // up to 1.25 the app locks / checks Android user 0 only → the lock can be tried but NOT verified
  assert.equal((await confirm("settings_lock", now + 2000)).error, "ALL_USERS_CHECK_REQUIRED");
  await db.query(`UPDATE tv_devices SET app_version=$2 WHERE device_id=$1`, [tv.deviceId, tv2.SETTINGS_LOCK_ALL_USERS_MIN_VERSION]);
  const ok = await confirm("settings_lock", now + 2000) as unknown as { ok: boolean; approved: boolean; mechanism: string };
  assert.deepEqual([ok.ok, ok.approved, ok.mechanism], [true, true, "menulock"]);
  // the measured proof is stored with the evidence (which commands, what the TV read) and the review record with it
  const evRow = (await db.query(`SELECT evidence_json,review_json FROM tv_capability_evidence WHERE capability='settings_lock' ORDER BY id DESC LIMIT 1`)).rows[0];
  const proof = JSON.parse(String(evRow.evidence_json)).proof;
  assert.deepEqual([proof.kind, proof.room, proof.commands.map((x: { command: string }) => x.command)], ["trial", "113", ["MENU_UNLOCK", "MENU_UNLOCK", "MENU_LOCK"]]);
  assert.equal(JSON.parse(String(evRow.review_json)).checks.realDevice, true);
  assert.equal(((await session(db, tv)).caps as Record<string, { state: string }>).settings_lock.state, "SUPPORTED_VERIFIED");
  assert.equal((await start("settings_lock")).error, "ALREADY_VERIFIED");
  // 1.26: with every Android user in the read-back, a lock that leaves another user open is no proof
  assert.equal(tv2.trialProof("settings_lock", [{ command: "MENU_UNLOCK", result_text: `before=${L}uL after=${U}uU adb=` }, { command: "MENU_LOCK", result_text: `before=${U}uU after=${L}uM adb=` }]), false);
  assert.equal(tv2.trialProof("settings_lock", [{ command: "MENU_UNLOCK", result_text: `before=${L}uL after=${U}uU adb=` }, { command: "MENU_LOCK", result_text: `before=${U}uU after=${L}uL adb=` }]), true);
  // physical test 2/12/2026: EXACTLY what the 1.26 TV sent (logcat) — «before=»'s digits are read after the change; the
  // «u» code and users_before= carry the real before-state
  const realUnlock = "before=s1a0h0p1g0e0uL after=s1a0h0p1g0e0uU users_before=0:sdpd,10:sdpd users_after=0:sepe,10:sepe changed=4";
  const realLock = "before=s3a0h0p3g0e0uU after=s3a0h0p3g0e0uL users_before=0:sepe,10:sepe users_after=0:sdpd,10:sdpd changed=4";
  assert.equal(tv2.trialProof("settings_lock", [{ command: "MENU_UNLOCK", result_text: realUnlock }, { command: "MENU_LOCK", result_text: realLock }]), true, "the real 1.26 reports prove the trial");
  assert.equal(tv2.trialProof("settings_lock", [{ command: "MENU_UNLOCK", result_text: realUnlock.replace("users_before=0:sdpd,10:sdpd", "users_before=0:sdpd,10:sepe") }, { command: "MENU_LOCK", result_text: realLock }]), false, "a user that was not locked before is no proof");
  assert.equal(tv2.trialProof("settings_lock", [{ command: "MENU_UNLOCK", result_text: realUnlock }, { command: "MENU_LOCK", result_text: realLock.replace("users_after=0:sdpd,10:sdpd", "users_after=0:sdpd,10:sepe") }]), false, "a user left open after the lock is no proof");
  // standby / wake: «EXECUTED» is not enough — the screen event tied to THAT command (a real on → off change) is the proof
  const st = await start("standby", { now }) as unknown as { ok: boolean; mechanism: string };
  assert.deepEqual([st.ok, st.mechanism], [true, "device_admin"]);
  const trialsNow = await tv2.activeTrials(db.c, o, await d(), now + 1000);
  assert.equal(tv2.trialAllows(trialsNow, "SCREEN_OFF", "device_admin"), true); assert.equal(tv2.trialAllows(trialsNow, "SCREEN_OFF", "black_screen"), false);
  assert.equal(tv2.trialAllows(trialsNow, "SCREEN_ON"), false, "standby's trial is not wake's");
  const off1 = Number((await db.query(`INSERT INTO tv_screen_commands(owner_id,room_id,command,status,created_at,expires_at,finished_at) VALUES($1,$2,'SCREEN_OFF','EXECUTED',$3,$4,$5) RETURNING id`, [o, r.id, now + 800, now + 60_800, now + 1300])).rows[0].id);
  assert.equal((await confirm("standby", now + 2000)).error, "NO_EXECUTED_COMMAND", "screen already off: no change recorded → no proof");
  await db.query(`INSERT INTO tv_power_events(owner_id,room_id,at,kind,detail) VALUES($1,$2,$3,'SCREEN',$4::jsonb)`, [o, r.id, now + 1300, JSON.stringify({ on: false, command: "SCREEN_OFF", commandId: off1 })]);
  const sOk = await confirm("standby", now + 2000) as unknown as { ok: boolean; mechanism: string };
  assert.deepEqual([sOk.ok, sOk.mechanism], [true, "device_admin"]);
  assert.equal(tv2.trialProof("wake", [{ command: "SCREEN_ON", changed: false }]), false); assert.equal(tv2.trialProof("wake", [{ command: "SCREEN_ON", changed: true }]), true);
  // volume: two different measured volumes
  assert.equal(tv2.trialProof("volume_control", [{ command: "SET_VOLUME", result_volume: 10 }, { command: "SET_VOLUME", result_volume: 10 }]), false);
  assert.equal(tv2.trialProof("volume_control", [{ command: "SET_VOLUME", result_volume: 10 }, { command: "VOLUME_UP", result_volume: 12 }]), true);
  // wiring: the TV gate and the route (audit in the same transaction)
  assert.match(readFileSync("lib/tv-privacy.ts", "utf8"), /\|\| trialAllows\(trials, command, offMode\)\n/);
  const route = readFileSync("app/api/pms/tv-profiles/route.ts", "utf8");
  assert.match(route, /case "start_trial": return startTrial\(c, \{ owner, deviceId: x\.deviceId, capability: x\.capability, by, role: u\.role, ownerVerified \}\)\.then\(async \(t\) => \{\s*if \(t\.ok\) await recordAudit\(\{[^}]*tv\.capability\.trial_started[\s\S]*?\}, c\);/);
});

test("P6 (owner 2/12/2026): one card per room — commands only where the TV's capability is verified or under test, failures with cause and next step", () => {
  const src = readFileSync("app/pms/tv/room-tv-cards.tsx", "utf8");
  // review 2/12/2026: the button follows the server's own delivery gate per command (d.allow from GET /api/pms/tv-devices)
  assert.match(src, /const allowed = \(cap: string\) => !d \|\| \(d\.allow \? Boolean\(d\.allow\[CMD_OF\[cap\] \?\? cap\]\)/);
  assert.match(readFileSync("app/api/pms/tv-devices/route.ts", "utf8"), /const gate = await tv2CommandGate\(u\.ownerId/);
  assert.match(src, /disabled=\{busy \|\| !canLock \|\| !online \|\| !lockAllowed\}/, "Lock only where the server lets MENU_LOCK through");
  assert.match(src, /startsWith\("δηλώνεται από την TV"\)/, "tests only for capabilities the TV reports");
  // owner 2/12/2026: the result appears where the button was pressed (section / test row), not only at the top
  assert.match(src, /const inline = \(area: string\) =>/); assert.match(src, /where\[s\.room_id\] === `trial:\$\{cap\}` && msg\[s\.room_id\]/);
  assert.match(src, /err !== "ROOM_OCCUPIED"[\s\S]{0,400}maintenance: true, reason/, "guest in the room → maintenance unlock with a reason");
  assert.match(src, /disabled=\{busy \|\| !need \|\| !online \|\| !allowed\(cap\)\}/);
  for (const code of ["CAPABILITY_NOT_VERIFIED", "ROOM_OCCUPIED", "SELF_ADB_PORT_CLOSED", "STATE_PARTIAL", "USERS_UNREADABLE", "FACTORY_MENU_NOT_SUPPORTED"]) assert.match(src, new RegExp(`${code}: ".*Επόμενο|${code}: "`), code);
  // owner 2/12/2026: one room per line with an arrow (details / summary); everything for its TV inside, in sections
  assert.match(src, /<details key=\{s\.room_id\} className=\{`rtvRoom/, "one collapsible line per room");
  assert.match(readFileSync("app/styles.css", "utf8"), /\.rtvRoom\{/, "styled (not a draft)");
  for (const sec of ['"📺", "Τηλεόραση"', '"🔊", "Ήχος"', '"🔒", "Κλείδωμα μενού"', '"🧹", "Καθαρισμός στο check-out"']) assert.ok(src.includes(sec), sec);
  // owner 2/12/2026: each room's TV screen also holds every per-room system (link / Wi-Fi / power, sound policy, device +
  // evidence, check-out cleanup, IR) — the same components, limited to that room
  for (const c of ["<TvManager {...embed.tv} room={s.room_id} />", "<SoundManager {...embed.sound} room={s.room_id} allowSet={online && allowed(\"volume_control\")} />", "<TvDevicesManager {...embed.devices} roomCode={s.room_code} />", "<PrivacyManager {...embed.privacy} roomId={s.room_id} />", "rooms={[{ id: s.room_id, code: s.room_code }]} bare"]) assert.ok(src.includes(c), c);
  // 1.27 (owner 2/12/2026): Factory / Design Menu on the room screen — owner only, only where the server allows OPEN_FACTORY_MENU
  assert.match(src, /isOwner && d && fm && btn\("factory_menu", "🛠", "Factory Menu"/);
  assert.match(src, /isOwner && d && fm === "mediatek_factory" && btn\("factory_menu", "🧩", "Design Menu"/);
  assert.match(readFileSync("app/api/pms/tv-devices/route.ts", "utf8"), /"OPEN_FACTORY_MENU", "SET_LANGUAGE"\];/);
  assert.match(readFileSync("app/pms/tv/page.tsx", "utf8"), /<RoomTvCards canSound=/);
  // owner 2/12/2026: EVERYTHING for a TV on the one card — lock / unlock, sound + mute, on / off, the tests and the record
  for (const label of ["Κλείδωμα", "Ξεκλείδωμα", '"+", "Ένταση"', '"−", "Ένταση"', "Σίγαση", "Άναμμα", "Σβήσιμο", "▶ Δοκιμή 15′", "✓ Δοκιμάστηκε και δούλεψε", "Αναφορές εντολών και επιβεβαιώσεις", "έφτασε στην TV", "Μέτρηση TV", "Αναφορά TV"]) assert.ok(src.includes(label), label);
  assert.match(src, /action, deviceId: d\.deviceId, capability/, "start_trial / confirm_test sent from the card");
  assert.match(src, /isOwner && d && /, "tests only for the central administrator");
  assert.match(readFileSync("app/pms/tv/page.tsx", "utf8"), /<RoomTvCards [^>]*isOwner=\{u\.role === "owner"\}/);
  assert.match(readFileSync("app/api/pms/tv/sound/route.ts", "utf8"), /history: await recentCommands\(u\.ownerId\)/);
});

test("1.27 (owner 2/12/2026): the Factory / Design Menu is its own capability — exact MediaTek commands, a test proves it (the menu came to the front), Design only on MediaTek", () => {
  const core = readFileSync("scripts/tv2-core.mjs", "utf8");
  assert.match(core, /factory_menu: \{ critical: true, mechanisms: \["realtek_factory", "mediatek_factory"\] \}/);
  assert.ok(tv2.TRIAL_CAPABILITIES.includes("factory_menu"));
  assert.equal(tv2.trialProof("factory_menu", [{ command: "OPEN_FACTORY_MENU" }]), true, "an EXECUTED open (the TV saw the menu in front)");
  assert.equal(tv2.trialProof("factory_menu", []), false);
  assert.equal(tv2.trialAllows({ factory_menu: { start: Date.now(), until: Date.now() + 60_000, mechanism: "mediatek_factory" } }, "OPEN_FACTORY_MENU"), true);
  assert.equal(tv2.trialAllows({ factory_menu: { start: Date.now(), until: Date.now() + 60_000, mechanism: "mediatek_factory" } }, "MENU_UNLOCK"), false, "a factory-menu test opens nothing else");
  const java = readFileSync("android-tv/src/gr/hotelcorali/tv/SelfAdbProbe.java", "utf8");
  assert.match(java, /MTK_FACTORY_MENU = "shell:am start -n mediatek\.factorymenu\.ui\/mediatek\.tvsetting\.factory\.ui\.factorymenu\.FactoryMenuActivity";/);
  assert.match(java, /MTK_DESIGN_MENU = "shell:am start -n mediatek\.factorymenu\.ui\/mediatek\.tvsetting\.factory\.ui\.designmenu\.DesignMenuActivity";/);
  const ws = readFileSync("android-tv/src/gr/hotelcorali/tv/WakeService.java", "utf8");
  assert.match(ws, /design && !"mediatek_factory"\.equals\(kind\)\)\) \{ report\(id, false, pm\.isInteractive\(\), "FACTORY_MENU_NOT_SUPPORTED"\)/);
  assert.match(readFileSync("app/api/pms/tv/sound/route.ts", "utf8"), /x\.menu === "design" \? 1 : null/);
});

test("v207: the HORIZON «112» identity measured by ADB (Expressluck / HORIZON 4K TV) matches a default profile with no evidence", async () => {
  const db = await fresh(); await tv2.ensureDefaultProfiles(db.c, o);
  const p = await tv2.profileFor(db.c, o, { manufacturer: "Expressluck", model: "HORIZON 4K TV" });
  assert.ok(p, "measured identity must match a profile");
  assert.equal(p.label, "HORIZON 4K TV (Expressluck, Android 14)");
  assert.equal((await db.query(`SELECT count(*)::int n FROM tv_capability_evidence WHERE profile_id=$1`, [p.id])).rows[0].n, 0);
  await tv2.ensureDefaultProfiles(db.c, o); // idempotent
  assert.equal((await db.query(`SELECT count(*)::int n FROM tv_profiles WHERE owner_id=$1`, [o])).rows[0].n, tv2.DEFAULT_PROFILES.length);
});
