// A real Corali TV 1.22 device in a real schema (PGlite), for the route contract tests: enrolled with a simulated TV key,
// approved into a room, verified on firmware A, then updated by itself to firmware B (DRIFT) — the states the simple TV
// page shows. Same flow as tests/tv-selfcheck-emergency.test.ts. Not a test file itself.
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import * as tv2 from "../../scripts/tv2.mjs";
import { signedMessage, deviceIdOf } from "../../scripts/tv2-core.mjs";
import { OWNER as o, type DB, type Q } from "./route-harness.ts";

type Row = Record<string, unknown>;
const origin = "https://booking.example";
export const FW_A = "horizon/fw:11/RP1A/100:user/release-keys", FW_B = "horizon/fw:11/RP1A/200:user/release-keys";
export const INFO = { manufacturer: "HORIZON", model: "43HQ8590U/D", deviceName: "tv", androidRelease: "11", sdkInt: 30, buildFingerprint: FW_A, appVersion: 30, keySecurity: "TEE" };
export const CAPS: Row = {
  volume_control: { mechanisms: ["audiomanager"], permission: true }, settings_lock: { mechanisms: ["menulock"], permission: true },
  language: { mechanisms: ["self_adb_locale"], permission: true }, standby: { mechanisms: ["device_admin"], permission: true }, wake: { mechanisms: ["wakelock"], permission: true },
};

export async function room(q: Q, code: string) {
  const now = Date.now();
  const id = Number((await q(`INSERT INTO rooms(owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,$2,'qa',2,1,10000,'clean') RETURNING id`, [o, code])).rows[0].id);
  const screen = Number((await q(`INSERT INTO tv_screens(owner_id,room_id,token,created_at,active) VALUES($1,$2,$3,$4,1) RETURNING id`, [o, id, `tok-${code}-${now}-abcdefgh`, now])).rows[0].id);
  return { id, screen, code };
}
export function makeTv(caps: Row = CAPS) {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const spki = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const deviceId = deviceIdOf(spki);
  const signFor = (purpose: string, nonce: string, ts: number, body: unknown = null) => sign("sha256", Buffer.from(signedMessage({ owner: o, origin, deviceId, purpose, nonce, ts, body })), { key: privateKey, dsaEncoding: "der" }).toString("base64");
  return { spki, deviceId, caps, signFor };
}
export type Tv = ReturnType<typeof makeTv>;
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
export async function reportTv(db: DB, tv: Tv, info: Row, caps: Row = tv.caps) {
  const nonce = await ch(db, tv, "report"); const ts = Date.now();
  const payload = JSON.stringify({ device: info, caps });
  return db.tx((c) => tv2.report(c, { owner: o, origin, deviceId: tv.deviceId, payload, nonce, ts, sig: tv.signFor("report", nonce, ts, payload) }));
}
/** An ACTIVE TV approved into room `code`, online, app 30, settings LOCKED. */
export async function enrolled(db: DB, code = "113", caps: Row = CAPS) {
  const r = await room(db.query, code);
  await db.tx((c) => tv2.openWindow(c, { owner: o, minutes: 30, maxDevices: 5, by: "1" })); await tv2.ensureDefaultProfiles(db.c, o);
  const tv = makeTv(caps); await registerTv(db, tv);
  assert.equal((await db.tx((c) => tv2.requestIdentify(c, { owner: o, deviceId: tv.deviceId, by: "1" }))).ok, true);
  await session(db, tv);
  const nonce = await ch(db, tv, "identify-ack"); const ts = Date.now();
  assert.equal((await db.tx((c) => tv2.identifyAck(c, { owner: o, origin, deviceId: tv.deviceId, nonce, ts, sig: tv.signFor("identify-ack", nonce, ts) }))).ok, true);
  assert.equal((await db.tx((c) => tv2.confirmMatch(c, { owner: o, deviceId: tv.deviceId, by: "1" }))).ok, true);
  assert.equal((await db.tx((c) => tv2.approve(c, { owner: o, deviceId: tv.deviceId, screenId: r.screen, by: "1" }))).ok, true);
  await reportTv(db, tv, INFO);
  await db.query(`UPDATE tv_screens SET volume_percent=40, volume_muted=0, app_version=30, screen_interactive=1, menu_lock_state='LOCKED', screen_seen_at=$2 WHERE id=$1`, [r.screen, Date.now()]);
  return { r, tv };
}
export const dev = async (db: DB, tv: Tv) => (await db.query(`SELECT * FROM tv_devices WHERE device_id=$1`, [tv.deviceId])).rows[0];
/** Verified on firmware A (owner-verified measured PASS), then the TV updates itself to firmware B → DRIFT + firmware notice. */
export async function drifted(db: DB, code = "113", drift = true) {
  const x = await enrolled(db, code);
  const p = await tv2.profileFor(db.c, o, await dev(db, x.tv));
  for (const [capability, mechanism] of [["volume_control", "audiomanager"], ["settings_lock", "menulock"], ["language", "self_adb_locale"], ["standby", "device_admin"], ["wake", "wakelock"]]) {
    const rec = await tv2.recordEvidence(db.c, { owner: o, profileId: Number(p!.id), capability, mechanism, buildFingerprint: FW_A, result: "PASS", method: "physical_test", evidence: { proof: { kind: "trial" } }, deviceId: x.tv.deviceId, by: "1", measured: true }) as unknown as { id: number };
    assert.equal((await tv2.approveEvidence(db.c, { owner: o, id: rec.id, by: "1", role: "owner", ownerVerified: true })).ok, true);
  }
  if (drift) await reportTv(db, x.tv, { ...INFO, buildFingerprint: FW_B });
  await db.query(`UPDATE tv_screens SET screen_seen_at=$2 WHERE id=$1`, [x.r.screen, Date.now()]);
  return x;
}
/** Every capability verified on the TV's current firmware (no drift). */
export const verifiedTv = (db: DB, code = "113") => drifted(db, code, false);
/** A finished check-out cleaning that waits for staff (the card's «Ελέγχθηκε»). */
export async function checkoutJob(db: DB, roomId: number, screenId: number) {
  const t = Date.now();
  const booking = Number((await db.query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_out_at) VALUES($1,$2,'G','2026-12-01','2026-12-05','checked_out',$3,1,0,$4,$4) RETURNING id`, [o, `OUT-${roomId}-${t}`, roomId, t])).rows[0].id);
  await db.query(`UPDATE tv_screens SET privacy_clear=1, privacy_executor='tv_agent' WHERE id=$1`, [screenId]);
  return Number((await db.query(`INSERT INTO tv_privacy_jobs(owner_id,booking_id,room_id,tv_screen_id,checkout_at_ms,created_at_ms,status,executor,checks,ready_at_ms,staff_checked_at_ms) VALUES($1,$2,$3,$4,$5,$5,'CLEARED_LOCAL_NEEDS_REVIEW','tv_agent','{}'::jsonb,$5,NULL) RETURNING id`, [o, booking, roomId, screenId, t])).rows[0].id);
}
type Cmd = { id: number; command: string; status: string; source: string; value: number | null };
export const cmds = async (db: DB, roomId: number) => (await db.query(`SELECT id,command,status,source,value FROM tv_screen_commands WHERE owner_id=$1 AND room_id=$2 ORDER BY id`, [o, roomId])).rows.map((r) => ({ ...r, id: Number(r.id), value: r.value === null ? null : Number(r.value) })) as unknown as Cmd[];
const L = "s3a0h0p3g0e0", U = "s1a0h0p1g0e0";
/** The TV answering a command with a read-back that shows a real change. */
export async function answer(db: DB, c: Cmd) {
  const t = Date.now();
  const text = c.command === "MENU_UNLOCK" ? `before=${L} after=${U} adb=` : c.command === "MENU_LOCK" ? `before=${U} after=${L} adb=`
    : c.command === "SET_LANGUAGE" ? (c.value === 2 ? "before=el-GR after=en-US" : "before=en-US after=el-GR") : "";
  const vol = c.command === "SET_VOLUME" ? c.value : null;
  await db.query(`UPDATE tv_screen_commands SET status='EXECUTED',delivered_at=$2,finished_at=$2,result_text=$3,result_volume=$4 WHERE id=$1`, [c.id, t, text, vol]);
}
/** The automatic self-check run to its end with every step passing (volume, language, lock): PASSED, not yet confirmed. */
export async function selfCheckPassed(db: DB, x: { r: { id: number }; tv: Tv }) {
  const tick = () => db.tx((c) => tv2.selfCheckTick(c, { owner: o, deviceId: x.tv.deviceId, now: Date.now() }));
  assert.ok((await tick()).started, "self-check started");
  for (const c of (await cmds(db, x.r.id)).filter((k) => k.source === "selfcheck")) await answer(db, c);
  const done = (await tick()).finished!;
  assert.equal(done.status, "PASSED");
  return done;
}
/** A SCREEN_OFF / SCREEN_ON the TV executed during a trial, with the screen event that proves the change. */
export async function screenExecuted(db: DB, roomId: number, command: "SCREEN_OFF" | "SCREEN_ON") {
  const t = Date.now();
  const id = Number((await db.query(`INSERT INTO tv_screen_commands(owner_id,room_id,command,source,status,created_at,expires_at,delivered_at,finished_at) VALUES($1,$2,$3,'manual','EXECUTED',$4,$5,$4,$4) RETURNING id`, [o, roomId, command, t, t + 60_000])).rows[0].id);
  await db.query(`INSERT INTO tv_power_events(owner_id,room_id,at,kind,detail) VALUES($1,$2,$3,'SCREEN',$4)`, [o, roomId, t, JSON.stringify({ commandId: id, on: command === "SCREEN_ON" })]);
  return id;
}
