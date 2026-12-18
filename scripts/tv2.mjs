// v207 (Corali TV 1.22, zero-touch) — database side (rules: scripts/tv2-core.mjs; design: docs/V207-TV-ZERO-TOUCH-DESIGN.md).
// Every function takes a client (pg PoolClient / pool; PGlite in the tests). Functions that change a binding lock the
// room's screen row first and must run inside the caller's transaction. Nothing here deletes a device, an event or
// evidence: devices change status (REPLACED / REVOKED / REJECTED / EXPIRED) and stay in the history.
//
// A v207 device bound to a room is stored on the room's screen as install_id = "tv2:<deviceId>", so every existing
// v206 rule that compares a screen's installation and binding version (clearing claim / authorize / report, device
// sessions, «guest» mode after release) applies unchanged.
import { createHash } from "node:crypto";
import {
  CHALLENGE_TTL_MS, IDENTIFY_MS, MAX_PENDING_TOTAL, PENDING_TTL_MS, PURPOSES, SESSION_MS, WINDOW_DEFAULT_MINUTES, WINDOW_MAX_DEVICES, WINDOW_MAX_MINUTES,
  capabilityRelevantChange, commandAllowed, deviceIdOf, effectiveCapabilities, newNonce, newSession, nonceHash, normalizeDeviceId, normalizeModelKey,
  normalizeNonce, parseDeviceInfo, parsePayload, parseReportedCaps, parseSpki, sessionHash, signedMessage, tsValid, verifySignature, COMMAND_CAPABILITY, CAPABILITY_NAMES, CAPABILITIES, COMPONENT_REPORT_MIN_VERSION,
} from "./tv2-core.mjs";
import { verifyAttestation } from "./tv2-attestation.mjs";
import { APP_UPDATE_ACK_MS, autoLanguageDecision, HOTEL_TV_LANGUAGE, languageForApp, languageOfValue, LANGUAGE_VALUES, menuLockState, RELOCK_TTL_MS, selfCheckVolumes, soundPolicyFromRow } from "./tv-command-core.mjs";
import { deviceKeyMatches, normalizeDeviceKey } from "./tv-device-auth.mjs";

export const TV2_PREFIX = "tv2:";
export const boundId = (deviceId) => `${TV2_PREFIX}${deviceId}`;
/** Correlation must be fresh when the device is approved. */
export const CORRELATION_VALID_MS = 15 * 60_000;
const MAX_SESSIONS_PER_DEVICE = 4;
const ok = (x = {}) => ({ ok: true, ...x });
const fail = (error, x = {}) => ({ ok: false, error, ...x });
const num = (v) => (v === null || v === undefined ? null : Number(v));

async function event(c, owner, deviceId, kind, detail = {}, by = null, now = Date.now()) {
  await c.query(`INSERT INTO tv_device_events(owner_id,device_id,kind,detail_json,at,by_user) VALUES($1,$2,$3,$4,$5,$6)`, [owner, deviceId, kind, JSON.stringify(detail), now, by]);
}
const deviceRow = async (c, owner, deviceId, lock = false) =>
  (await c.query(`SELECT * FROM tv_devices WHERE owner_id=$1 AND device_id=$2${lock ? " FOR UPDATE" : ""}`, [owner, deviceId])).rows[0] ?? null;
const screenRow = async (c, owner, screenId, lock = false) =>
  (await c.query(`SELECT s.*,r.code AS room_code FROM tv_screens s JOIN rooms r ON r.id=s.room_id AND r.owner_id=s.owner_id WHERE s.owner_id=$1 AND s.id=$2${lock ? " FOR UPDATE OF s" : ""}`, [owner, screenId])).rows[0] ?? null;

// ───────────────────────────── install windows ─────────────────────────────
export async function openWindow(c, { owner, minutes = WINDOW_DEFAULT_MINUTES, maxDevices = 2, by, now = Date.now() }) {
  const m = Math.min(Math.max(Math.round(Number(minutes) || WINDOW_DEFAULT_MINUTES), 5), WINDOW_MAX_MINUTES);
  const n = Math.min(Math.max(Math.round(Number(maxDevices) || 1), 1), WINDOW_MAX_DEVICES);
  await c.query(`UPDATE tv_install_windows SET closed_at=$2 WHERE owner_id=$1 AND closed_at IS NULL`, [owner, now]);
  const id = Number((await c.query(`INSERT INTO tv_install_windows(owner_id,opened_at,expires_at,max_devices,opened_by) VALUES($1,$2,$3,$4,$5) RETURNING id`, [owner, now, now + m * 60_000, n, String(by)])).rows[0].id);
  return ok({ id, expiresAt: now + m * 60_000, maxDevices: n });
}
export async function closeWindow(c, { owner, now = Date.now() }) {
  const r = await c.query(`UPDATE tv_install_windows SET closed_at=$2 WHERE owner_id=$1 AND closed_at IS NULL`, [owner, now]);
  return r.rowCount ? ok() : fail("NO_INSTALL_WINDOW");
}
export async function currentWindow(c, owner, now = Date.now()) {
  const w = (await c.query(`SELECT * FROM tv_install_windows WHERE owner_id=$1 AND closed_at IS NULL AND expires_at>$2 ORDER BY id DESC LIMIT 1`, [owner, now])).rows[0];
  return w ? { id: Number(w.id), openedAt: Number(w.opened_at), expiresAt: Number(w.expires_at), maxDevices: Number(w.max_devices), registered: Number(w.registered) } : null;
}

// ───────────────────────────── challenges ─────────────────────────────
export async function issueChallenge(c, { owner, deviceId, purpose, now = Date.now() }) {
  const id = normalizeDeviceId(deviceId);
  if (!id || !PURPOSES.includes(purpose)) return fail("INVALID");
  await c.query(`DELETE FROM tv_device_challenges WHERE owner_id=$1 AND expires_at<=$2`, [owner, now]);
  // session / report / identify-ack only for a known device (register: a random pre-id; upgrade: the new key's id)
  if (!["register", "upgrade"].includes(purpose) && !(await c.query(`SELECT 1 FROM tv_devices WHERE owner_id=$1 AND device_id=$2`, [owner, id])).rowCount) return fail("NOT_FOUND");
  // a few live challenges per device AND purpose: exhausting one purpose cannot block another
  const live = Number((await c.query(`SELECT count(*)::int AS n FROM tv_device_challenges WHERE owner_id=$1 AND device_id=$2 AND purpose=$3`, [owner, id, purpose])).rows[0].n);
  if (live >= 3) await c.query(`DELETE FROM tv_device_challenges WHERE nonce_hash IN (SELECT nonce_hash FROM tv_device_challenges WHERE owner_id=$1 AND device_id=$2 AND purpose=$3 ORDER BY expires_at ASC LIMIT $4)`, [owner, id, purpose, live - 2]);
  const nonce = newNonce();
  await c.query(`INSERT INTO tv_device_challenges(nonce_hash,owner_id,device_id,purpose,expires_at) VALUES($1,$2,$3,$4,$5)`, [nonceHash(nonce), owner, id, purpose, now + CHALLENGE_TTL_MS]);
  // the hotel id is part of every signed message (not a secret)
  return ok({ nonce, expiresAt: now + CHALLENGE_TTL_MS, owner });
}
/** Use a challenge up — atomically: of two concurrent uses exactly one succeeds. */
async function consumeChallenge(c, { owner, deviceId, purpose, nonce, now }) {
  const n = normalizeNonce(nonce);
  if (!n) return false;
  return Boolean((await c.query(`DELETE FROM tv_device_challenges WHERE nonce_hash=$1 AND owner_id=$2 AND device_id=$3 AND purpose=$4 AND expires_at>$5 RETURNING 1`, [nonceHash(n), owner, deviceId, purpose, now])).rowCount);
}
/** Common proof: timestamp, single-use challenge, signature by `key` over the bound message. */
async function proof(c, { owner, origin, deviceId, purpose, nonce, ts, sig, key, body = null, now, challengeFor = deviceId }) {
  if (!tsValid(Number(ts), now)) return "STALE";
  if (!(await consumeChallenge(c, { owner, deviceId: challengeFor, purpose, nonce, now }))) return "CHALLENGE";
  if (!verifySignature(key, signedMessage({ owner, origin, deviceId, purpose, nonce, ts: Number(ts), body }), sig)) return "SIGNATURE";
  return null;
}

// ───────────────────────────── registration ─────────────────────────────
/** Expire PENDING devices not seen for PENDING_TTL_MS (status change only — nothing is deleted). */
async function expirePending(c, owner, now) {
  const r = await c.query(`UPDATE tv_devices SET status='EXPIRED',decided_at=$2 WHERE owner_id=$1 AND status='PENDING' AND COALESCE(expires_at,0)<=$2 RETURNING device_id`, [owner, now]);
  for (const x of r.rows) await event(c, owner, String(x.device_id), "device.expired", {}, null, now);
}

export async function register(c, { owner, origin, payload, challengeId, nonce, ts, sig, ip = "", now = Date.now() }) {
  // payload: the exact JSON text the TV signed — { spki, device, caps, attestation }.
  const p = parsePayload(payload);
  if (!p) return fail("INVALID");
  const { spki, device, caps = null, attestation = null } = p;
  const key = parseSpki(spki);
  if (!key) return fail("INVALID_KEY");
  const deviceId = deviceIdOf(spki);
  const info = parseDeviceInfo(device);
  if (!info) return fail("INVALID_DEVICE");
  // The register challenge is issued for a random pre-id (the key is created with this challenge for attestation).
  const pre = normalizeDeviceId(challengeId);
  if (!pre) return fail("INVALID");
  const bad = await proof(c, { owner, origin, deviceId, purpose: "register", nonce, ts, sig, key, body: payload, now, challengeFor: pre });
  if (bad) return fail(bad === "STALE" ? "STALE" : "PROOF_FAILED");
  const att = verifyAttestation({ chain: attestation, spkiB64: spki, challenge: nonce, now });
  if (att.result === "INVALID") return fail("ATTESTATION_INVALID", { detail: att.detail });
  const existing = await deviceRow(c, owner, deviceId, true);
  if (existing) {
    if (existing.status === "PENDING" || existing.status === "ACTIVE") {
      await c.query(`UPDATE tv_devices SET last_seen_at=$3,last_ip=$4 WHERE owner_id=$1 AND device_id=$2`, [owner, deviceId, now, ip]);
      return ok({ deviceId, status: existing.status });
    }
    return fail("DEVICE_CLOSED", { status: existing.status });
  }
  // Only inside a staff-opened install window, within its device count.
  const w = (await c.query(`SELECT * FROM tv_install_windows WHERE owner_id=$1 AND closed_at IS NULL AND expires_at>$2 ORDER BY id DESC LIMIT 1 FOR UPDATE`, [owner, now])).rows[0];
  if (!w) return fail("NO_INSTALL_WINDOW");
  if (Number(w.registered) >= Number(w.max_devices)) return fail("INSTALL_WINDOW_FULL");
  await expirePending(c, owner, now);
  const pending = Number((await c.query(`SELECT count(*)::int AS n FROM tv_devices WHERE owner_id=$1 AND status='PENDING'`, [owner])).rows[0].n);
  if (pending >= MAX_PENDING_TOTAL) return fail("TOO_MANY_PENDING");
  const ins = await c.query(
    `INSERT INTO tv_devices(owner_id,device_id,public_key_spki,status,manufacturer,model,device_name,android_release,sdk_int,build_fingerprint,app_version,caps_json,attestation,key_security,install_window_id,first_ip,last_ip,created_at,last_seen_at,expires_at)
     VALUES($1,$2,$3,'PENDING',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$15,$16,$16,$17) ON CONFLICT(owner_id,device_id) DO NOTHING RETURNING id`,
    [owner, deviceId, spki, info.manufacturer, info.model, info.deviceName, info.androidRelease, info.sdkInt, info.buildFingerprint, info.appVersion, JSON.stringify(parseReportedCaps(caps)), att.result, info.keySecurity, w.id, ip, now, now + PENDING_TTL_MS],
  );
  // the same key registered concurrently: one row, one window slot
  if (!ins.rowCount) return ok({ deviceId, status: "PENDING" });
  await c.query(`UPDATE tv_install_windows SET registered=registered+1 WHERE id=$1`, [w.id]);
  await event(c, owner, deviceId, "device.registered", { model: `${info.manufacturer} ${info.model}`, firmware: info.buildFingerprint, attestation: att.result, ip, window: Number(w.id) }, null, now);
  return ok({ deviceId, status: "PENDING" });
}

// ───────────────────────────── visual correlation ─────────────────────────────
/** Staff: show the fingerprint on this PENDING TV (only one device at a time). */
export async function requestIdentify(c, { owner, deviceId, by, now = Date.now() }) {
  const d = await deviceRow(c, owner, deviceId, true);
  if (!d || d.status !== "PENDING" || (d.expires_at && Number(d.expires_at) <= now)) return fail("NOT_PENDING");
  await c.query(`UPDATE tv_devices SET identify_requested_at=NULL,identify_requested_by=NULL WHERE owner_id=$1 AND status='PENDING' AND device_id<>$2`, [owner, deviceId]);
  // a fresh server nonce per request: the fingerprint shown (TV) and compared (PMS) cannot be precomputed or reused
  await c.query(`UPDATE tv_devices SET identify_requested_at=$3,identify_requested_by=$4,identify_nonce=$5,identify_ack_at=NULL,correlation=NULL,correlated_by=NULL,correlated_at=NULL WHERE owner_id=$1 AND device_id=$2`, [owner, deviceId, now, String(by), newNonce()]);
  await event(c, owner, deviceId, "device.identify_requested", {}, String(by), now);
  return ok();
}
/** The TV: «I am showing my fingerprint» — signed, only while the request is live. */
export async function identifyAck(c, { owner, origin, deviceId, nonce, ts, sig, now = Date.now() }) {
  const id = normalizeDeviceId(deviceId);
  const d = id ? await deviceRow(c, owner, id, true) : null;
  if (!d) return fail("NOT_FOUND");
  const bad = await proof(c, { owner, origin, deviceId: id, purpose: "identify-ack", nonce, ts, sig, key: parseSpki(d.public_key_spki), now });
  if (bad) return fail("PROOF_FAILED");
  if (d.status !== "PENDING" || !d.identify_requested_at || now - Number(d.identify_requested_at) > IDENTIFY_MS) return fail("NO_IDENTIFY_REQUEST");
  await c.query(`UPDATE tv_devices SET identify_ack_at=$3 WHERE owner_id=$1 AND device_id=$2`, [owner, id, now]);
  await event(c, owner, id, "device.identified", {}, null, now);
  return ok();
}
/** Staff: «the fingerprint on the physical TV matches the PMS» — only after the TV's own signed ack. */
export async function confirmMatch(c, { owner, deviceId, by, now = Date.now() }) {
  const d = await deviceRow(c, owner, deviceId, true);
  if (!d || d.status !== "PENDING" || (d.expires_at && Number(d.expires_at) <= now)) return fail("NOT_PENDING");
  const req = num(d.identify_requested_at), ack = num(d.identify_ack_at);
  if (!req || !ack || ack < req || now - req > IDENTIFY_MS + 5 * 60_000) return fail("NO_IDENTIFY_ACK");
  await c.query(`UPDATE tv_devices SET correlation='VISUAL_MATCH',correlated_by=$3,correlated_at=$4 WHERE owner_id=$1 AND device_id=$2`, [owner, deviceId, String(by), now]);
  await event(c, owner, deviceId, "device.correlated", { method: "VISUAL_MATCH" }, String(by), now);
  return ok();
}

// ───────────────────────────── binding ─────────────────────────────
async function cancelRoomCommands(c, owner, roomId, now, reason, keep = () => false) {
  const rows = (await c.query(`SELECT id,command FROM tv_screen_commands WHERE owner_id=$1 AND room_id=$2 AND status IN ('PENDING','DELIVERED')`, [owner, roomId])).rows;
  for (const r of rows) if (!keep(String(r.command))) await c.query(`UPDATE tv_screen_commands SET status='FAILED',error=$3,finished_at=$4 WHERE owner_id=$1 AND id=$2 AND status IN ('PENDING','DELIVERED')`, [owner, r.id, reason, now]);
}
/** Unbind a screen (room keeps no verified TV; «guest» mode for its link). */
async function unbindScreen(c, owner, screen, now) {
  await c.query(`UPDATE tv_screens SET install_id=NULL,binding_version=binding_version+1,bound_at=$3 WHERE owner_id=$1 AND id=$2`, [owner, screen.id, now]);
  await c.query(`DELETE FROM tv_device_sessions WHERE owner_id=$1 AND tv_screen_id=$2`, [owner, screen.id]);
  await c.query(`DELETE FROM tv_device_sessions2 WHERE owner_id=$1 AND tv_screen_id=$2`, [owner, screen.id]);
  await cancelRoomCommands(c, owner, screen.room_id, now, "DEVICE_UNBOUND");
}
/** Retire whatever TV the screen has now (a v207 device → REPLACED; a v206 installation → SUPERSEDED). */
async function retireCurrent(c, owner, screen, newDeviceId, by, now) {
  const cur = String(screen.install_id ?? "");
  if (cur.startsWith(TV2_PREFIX)) {
    const old = cur.slice(TV2_PREFIX.length);
    await c.query(`UPDATE tv_devices SET status='REPLACED',privacy_remove_profiles=0,privacy_remove_accounts=0,replaced_by=(SELECT id FROM tv_devices WHERE owner_id=$1 AND device_id=$3),decided_at=$4,decided_by=$5 WHERE owner_id=$1 AND device_id=$2 AND status='ACTIVE'`, [owner, old, newDeviceId, now, String(by)]);
    await c.query(`DELETE FROM tv_device_sessions2 WHERE owner_id=$1 AND device_id=$2`, [owner, old]);
    await event(c, owner, old, "device.replaced", { by: newDeviceId, screenId: Number(screen.id) }, String(by), now);
  } else if (cur) {
    await c.query(`UPDATE tv_installations SET status='SUPERSEDED',status_code='V207_DEVICE',decided_at=$3,decided_by=$4 WHERE owner_id=$1 AND install_id=$2 AND status='APPROVED'`, [owner, cur, now, String(by)]);
  }
}
async function bindDevice(c, owner, screen, deviceId, by, now) {
  // A device can still be ACTIVE on this screen although the screen no longer names it (a v206 action after a
  // rollback — release / approve of a 1.21 installation — never touches tv_devices). It has no access anyway
  // (sessionAccess requires the screen to name it); retire it so the new binding is possible (one ACTIVE per screen).
  const orphans = (await c.query(`UPDATE tv_devices SET status='REPLACED',privacy_remove_profiles=0,privacy_remove_accounts=0,decided_at=$4,decided_by=$5 WHERE owner_id=$1 AND tv_screen_id=$2 AND status='ACTIVE' AND device_id<>$3 RETURNING device_id`, [owner, screen.id, deviceId, now, String(by)])).rows;
  for (const o of orphans) {
    await c.query(`DELETE FROM tv_device_sessions2 WHERE owner_id=$1 AND device_id=$2`, [owner, o.device_id]);
    await event(c, owner, String(o.device_id), "device.replaced", { by: deviceId, screenId: Number(screen.id), orphan: true }, String(by), now);
  }
  const binding = Number((await c.query(`UPDATE tv_screens SET install_id=$3,binding_version=binding_version+1,bound_at=$4,identity_mismatch_at=NULL,identity_mismatch_code='' WHERE owner_id=$1 AND id=$2 RETURNING binding_version`, [owner, screen.id, boundId(deviceId), now])).rows[0].binding_version);
  await c.query(`DELETE FROM tv_device_sessions WHERE owner_id=$1 AND tv_screen_id=$2`, [owner, screen.id]);
  await c.query(`DELETE FROM tv_device_sessions2 WHERE owner_id=$1 AND tv_screen_id=$2`, [owner, screen.id]);
  await c.query(`DELETE FROM tv_legacy_pairings WHERE owner_id=$1 AND tv_screen_id=$2`, [owner, screen.id]);
  await c.query(`UPDATE tv_devices SET status='ACTIVE',privacy_remove_profiles=0,privacy_remove_accounts=0,tv_screen_id=$3,binding_version=$4,decided_at=$5,decided_by=$6,expires_at=NULL,identify_requested_at=NULL WHERE owner_id=$1 AND device_id=$2`, [owner, deviceId, screen.id, binding, now, String(by)]);
  await cancelRoomCommands(c, owner, screen.room_id, now, "DEVICE_CHANGED");
  return binding;
}

/**
 * Staff approve a PENDING device to a room — only with a fresh, server-recorded VISUAL_MATCH. A room that already
 * has a TV needs `replace: true` (the old one is retired in the same transaction). Two concurrent approvals for one
 * room are serialised by the screen-row lock: the second sees ROOM_HAS_TV.
 */
export async function approve(c, { owner, deviceId, screenId, replace = false, by, now = Date.now() }) {
  const screen = await screenRow(c, owner, screenId, true);
  if (!screen || Number(screen.active) !== 1) return fail("NO_SCREEN");
  const d = await deviceRow(c, owner, deviceId, true);
  if (!d || d.status !== "PENDING" || (d.expires_at && Number(d.expires_at) <= now)) return fail("NOT_PENDING");
  if (d.correlation !== "VISUAL_MATCH" || !d.correlated_at || now - Number(d.correlated_at) > CORRELATION_VALID_MS) return fail("CORRELATION_REQUIRED");
  if (d.attestation === "INVALID") return fail("ATTESTATION_INVALID");
  if (screen.install_id && !replace) return fail("ROOM_HAS_TV");
  // review 13/12/2026: the TV being replaced must not be left unlocked without the PMS (same rule as move / revoke)
  if (screen.install_id && String(screen.install_id).startsWith(TV2_PREFIX)) {
    const oldId = String(screen.install_id).slice(TV2_PREFIX.length);
    if (await runningSelfCheck(c, owner, oldId)) return fail("SELFCHECK_RUNNING");
    if (await unlockWindow(c, owner, screen.room_id, screen)) return fail("TV_UNLOCKED");
  }
  if (screen.install_id) await retireCurrent(c, owner, screen, deviceId, by, now);
  const binding = await bindDevice(c, owner, screen, deviceId, by, now);
  await event(c, owner, deviceId, "device.approved", { screenId: Number(screen.id), room: String(screen.room_code), binding, replaced: Boolean(screen.install_id) }, String(by), now);
  return ok({ binding, room: String(screen.room_code) });
}
export async function reject(c, { owner, deviceId, by, now = Date.now() }) {
  const r = await c.query(`UPDATE tv_devices SET status='REJECTED',decided_at=$3,decided_by=$4,identify_requested_at=NULL WHERE owner_id=$1 AND device_id=$2 AND status='PENDING' RETURNING 1`, [owner, deviceId, now, String(by)]);
  if (!r.rowCount) return fail("NOT_PENDING");
  await event(c, owner, deviceId, "device.rejected", {}, String(by), now);
  return ok();
}
/** Staff move an ACTIVE device to another room (old room unbound, new binding, every session invalid). */
export async function move(c, { owner, deviceId, screenId, by, now = Date.now() }) {
  const d0 = await deviceRow(c, owner, deviceId);
  if (!d0 || d0.status !== "ACTIVE") return fail("NOT_ACTIVE");
  // lock both screens in id order (no deadlock between two moves)
  const ids = [Number(d0.tv_screen_id), Number(screenId)].sort((a, b) => a - b);
  for (const id of ids) await screenRow(c, owner, id, true);
  const d = await deviceRow(c, owner, deviceId, true);
  if (!d || d.status !== "ACTIVE" || Number(d.tv_screen_id) !== Number(d0.tv_screen_id)) return fail("CHANGED");
  if (Number(d.tv_screen_id) === Number(screenId)) return fail("SAME_ROOM");
  const target = await screenRow(c, owner, screenId);
  if (!target || Number(target.active) !== 1) return fail("NO_SCREEN");
  if (target.install_id) return fail("ROOM_HAS_TV");
  const from = await screenRow(c, owner, d.tv_screen_id);
  // review 13/12/2026: never move a TV that is in the middle of its automatic self-check or whose settings are open
  // (emergency / maintenance unlock): its lock would be lost with the old room — lock it first, then move it
  if (await runningSelfCheck(c, owner, deviceId)) return fail("SELFCHECK_RUNNING");
  if (from && await unlockWindow(c, owner, from.room_id, from)) return fail("TV_UNLOCKED");
  if (from && from.install_id === boundId(deviceId)) await unbindScreen(c, owner, from, now);
  const binding = await bindDevice(c, owner, target, deviceId, by, now);
  await event(c, owner, deviceId, "device.moved", { from: from ? String(from.room_code) : null, to: String(target.room_code), binding }, String(by), now);
  return ok({ binding, room: String(target.room_code) });
}
/** Staff revoke a device: status REVOKED, its room unbound, every session gone at once, pending commands cancelled. */
export async function revoke(c, { owner, deviceId, by, force = false, now = Date.now() }) {
  const d0 = await deviceRow(c, owner, deviceId);
  if (!d0 || !["ACTIVE", "PENDING"].includes(d0.status)) return fail("NOT_ACTIVE");
  // review 13/12/2026: an unbound TV can no longer receive its lock — refuse while it is (or may be) unlocked,
  // unless staff force it (e.g. a stolen / compromised TV); the TV's own timer still relocks it
  if (!force && d0.status === "ACTIVE" && d0.tv_screen_id) {
    if (await runningSelfCheck(c, owner, deviceId)) return fail("SELFCHECK_RUNNING");
    const s0 = await screenRow(c, owner, d0.tv_screen_id);
    if (s0 && await unlockWindow(c, owner, s0.room_id, s0)) return fail("TV_UNLOCKED");
  }
  if (d0.tv_screen_id) await screenRow(c, owner, d0.tv_screen_id, true);
  const d = await deviceRow(c, owner, deviceId, true);
  if (!d || !["ACTIVE", "PENDING"].includes(d.status)) return fail("NOT_ACTIVE");
  await c.query(`UPDATE tv_devices SET status='REVOKED',privacy_remove_profiles=0,privacy_remove_accounts=0,decided_at=$3,decided_by=$4,identify_requested_at=NULL WHERE owner_id=$1 AND device_id=$2`, [owner, deviceId, now, String(by)]);
  await c.query(`DELETE FROM tv_device_sessions2 WHERE owner_id=$1 AND device_id=$2`, [owner, deviceId]);
  if (d.status === "ACTIVE" && d.tv_screen_id) {
    const s = await screenRow(c, owner, d.tv_screen_id);
    if (s && s.install_id === boundId(deviceId)) await unbindScreen(c, owner, s, now);
  }
  await event(c, owner, deviceId, "device.revoked", {}, String(by), now);
  return ok();
}

// ───────────────────────────── sessions ─────────────────────────────
/** The TV proves its key → PENDING (with «show your fingerprint» when requested) or a 24 h session for its room. */
export async function createSession(c, { owner, origin, deviceId, nonce, ts, sig, now = Date.now() }) {
  const id = normalizeDeviceId(deviceId);
  const d = id ? await deviceRow(c, owner, id) : null;
  if (!d) return fail("NOT_FOUND");
  const bad = await proof(c, { owner, origin, deviceId: id, purpose: "session", nonce, ts, sig, key: parseSpki(d.public_key_spki), now });
  if (bad) return fail("PROOF_FAILED");
  await c.query(`UPDATE tv_devices SET last_seen_at=$3 WHERE owner_id=$1 AND device_id=$2`, [owner, id, now]);
  if (d.status === "PENDING") {
    if (num(d.expires_at) !== null && Number(d.expires_at) <= now) return fail("EXPIRED");
    const identify = Boolean(d.identify_requested_at) && now - Number(d.identify_requested_at) <= IDENTIFY_MS;
    return fail("PENDING", identify ? { identify, identifyNonce: String(d.identify_nonce ?? "") } : { identify });
  }
  if (d.status !== "ACTIVE") return fail("DEVICE_CLOSED", { status: d.status });
  const s = await screenRow(c, owner, d.tv_screen_id);
  if (!s || Number(s.active) !== 1 || s.install_id !== boundId(id) || Number(s.binding_version) !== Number(d.binding_version)) return fail("BINDING_CHANGED");
  const session = newSession();
  await c.query(`DELETE FROM tv_device_sessions2 WHERE owner_id=$1 AND device_id=$2 AND (expires_at<=$3 OR binding_version<>$4)`, [owner, id, now, d.binding_version]);
  await c.query(`INSERT INTO tv_device_sessions2(id_hash,owner_id,device_id,tv_screen_id,binding_version,created_at,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7)`, [sessionHash(session), owner, id, s.id, d.binding_version, now, now + SESSION_MS]);
  await c.query(`DELETE FROM tv_device_sessions2 WHERE owner_id=$1 AND device_id=$2 AND id_hash NOT IN (SELECT id_hash FROM tv_device_sessions2 WHERE owner_id=$1 AND device_id=$2 ORDER BY created_at DESC LIMIT ${MAX_SESSIONS_PER_DEVICE})`, [owner, id]);
  return ok({ session, expiresAt: now + SESSION_MS, screenToken: String(s.token), screenId: Number(s.id), room: String(s.room_code), bindingVersion: Number(d.binding_version), caps: await deviceCapabilities(c, owner, d) });
}

/**
 * Every protected request: the session is valid only while the device is ACTIVE, still bound to the SAME screen with
 * the SAME binding version as when the session was made, and the screen still names this device. Returns
 * { deviceId, screenId, roomId, roomCode, binding, device } or null.
 */
export async function sessionAccess(c, { owner, session, now = Date.now() }) {
  if (typeof session !== "string" || !/^[0-9a-f]{64}$/.test(session)) return null;
  const r = (await c.query(
    `SELECT x.device_id,x.tv_screen_id,x.binding_version AS sb,d.status,d.tv_screen_id AS dscreen,d.binding_version AS db,s.install_id,s.binding_version AS scb,s.active,s.room_id,rm.code AS room_code
       FROM tv_device_sessions2 x JOIN tv_devices d ON d.owner_id=x.owner_id AND d.device_id=x.device_id
       JOIN tv_screens s ON s.owner_id=x.owner_id AND s.id=x.tv_screen_id JOIN rooms rm ON rm.id=s.room_id AND rm.owner_id=s.owner_id
      WHERE x.id_hash=$1 AND x.owner_id=$2 AND x.expires_at>$3`,
    [sessionHash(session), owner, now],
  )).rows[0];
  if (!r) return null;
  const same = r.status === "ACTIVE" && Number(r.dscreen) === Number(r.tv_screen_id) && Number(r.db) === Number(r.sb) && Number(r.scb) === Number(r.sb)
    && r.install_id === boundId(String(r.device_id)) && Number(r.active) === 1;
  if (!same) return null;
  return { deviceId: String(r.device_id), screenId: Number(r.tv_screen_id), roomId: Number(r.room_id), roomCode: String(r.room_code), binding: Number(r.sb) };
}

// ───────────────────────────── reports, capabilities ─────────────────────────────
export async function profileFor(c, owner, d) {
  return (await c.query(`SELECT * FROM tv_profiles WHERE owner_id=$1 AND match_manufacturer=$2 AND match_model=$3`, [owner, normalizeModelKey(d.manufacturer), normalizeModelKey(d.model)])).rows[0] ?? null;
}
/** The device's effective capabilities from its profile's evidence (fail-closed). */
export async function deviceCapabilities(c, owner, d) {
  const p = await profileFor(c, owner, d);
  const evidence = p ? (await c.query(`SELECT * FROM tv_capability_evidence WHERE owner_id=$1 AND profile_id=$2`, [owner, p.id])).rows : [];
  const environment = (await testEnvironmentAt(c, owner)) ? "test" : "production";
  return effectiveCapabilities({ device: { caps: d.caps_json, buildFingerprint: d.build_fingerprint, appVersion: d.app_version, environment }, profileMatched: Boolean(p), evidence });
}

/** Cancel a room's waiting commands that its device may no longer run, and stop clearing that is not verified. */
async function enforceCapabilities(c, owner, d, now, reason) {
  if (d.status !== "ACTIVE" || !d.tv_screen_id) return;
  const s = await screenRow(c, owner, d.tv_screen_id);
  if (!s) return;
  const eff = await deviceCapabilities(c, owner, d);
  // a waiting MENU_LOCK (e.g. the automatic re-lock) is never cancelled here: locking only restores protection
  await cancelRoomCommands(c, owner, s.room_id, now, reason, (cmd) => commandAllowed(cmd, eff) || cmd === "MENU_LOCK");
  if (eff.privacy_cleanup.state !== "SUPPORTED_VERIFIED") {
    // a running supervised cleanup trial keeps ITS one job (every other job of the room still goes to staff)
    const ct = await activeCleanupTrial(c, owner, d, now);
    await c.query(
      `UPDATE tv_privacy_jobs SET status='NEEDS_STAFF',error_code=$3,claim_hash=NULL,lease_until_ms=NULL WHERE owner_id=$1 AND tv_screen_id=$2 AND executor='tv_agent' AND status IN ('QUEUED','RUNNING','RETRY_PENDING') AND id<>$4`,
      [owner, s.id, reason, ct ? ct.jobId : 0],
    );
  }
}

/** The TV reports its model / firmware / capabilities (signed). A relevant change drops capabilities at once. */
export async function report(c, { owner, origin, deviceId, payload, nonce, ts, sig, now = Date.now() }) {
  const id = normalizeDeviceId(deviceId);
  const d = id ? await deviceRow(c, owner, id, true) : null;
  if (!d) return fail("NOT_FOUND");
  const bad = await proof(c, { owner, origin, deviceId: id, purpose: "report", nonce, ts, sig, key: parseSpki(d.public_key_spki), body: payload, now });
  if (bad) return fail("PROOF_FAILED");
  const p = parsePayload(payload);
  if (!p) return fail("INVALID");
  const { device, caps = null } = p;
  if (!["ACTIVE", "PENDING"].includes(d.status)) return fail("DEVICE_CLOSED");
  const info = parseDeviceInfo(device);
  if (!info) return fail("INVALID_DEVICE");
  const nextCaps = parseReportedCaps(caps);
  const changed = capabilityRelevantChange(
    { buildFingerprint: d.build_fingerprint, model: d.model, manufacturer: d.manufacturer, caps: JSON.parse(String(d.caps_json || "{}")) },
    { buildFingerprint: info.buildFingerprint, model: info.model, manufacturer: info.manufacturer, caps: nextCaps },
  );
  await c.query(
    `UPDATE tv_devices SET manufacturer=$3,model=$4,device_name=$5,android_release=$6,sdk_int=$7,build_fingerprint=$8,app_version=$9,caps_json=$10,last_seen_at=$11 WHERE owner_id=$1 AND device_id=$2`,
    [owner, id, info.manufacturer, info.model, info.deviceName, info.androidRelease, info.sdkInt, info.buildFingerprint, info.appVersion, JSON.stringify(nextCaps), now],
  );
  const fresh = await deviceRow(c, owner, id);
  if (changed) {
    // firmware / model change → its own event (the PMS alerts staff); a permission / mechanism change only → capabilities
    const fw = String(d.build_fingerprint ?? "") !== info.buildFingerprint || String(d.model ?? "") !== info.model || String(d.manufacturer ?? "") !== info.manufacturer;
    await event(c, owner, id, fw ? "device.firmware_changed" : "device.capabilities_changed", { from: d.build_fingerprint, to: info.buildFingerprint, model: `${info.manufacturer} ${info.model}`, fromModel: `${d.manufacturer} ${d.model}` }, null, now);
    await enforceCapabilities(c, owner, fresh, now, "CAPABILITY_CHANGED");
    // 1.28 final review: guest-profile removal was enabled for the firmware / capabilities staff saw — after a change it
    // is OFF until an admin turns it on again (a new firmware may change user types, flags or the dumpsys format).
    await c.query(`UPDATE tv_devices SET privacy_remove_profiles=0,privacy_remove_accounts=0 WHERE owner_id=$1 AND device_id=$2`, [owner, id]);
  }
  return ok({ changed, caps: await deviceCapabilities(c, owner, fresh) });
}

// ───────────────────────────── 1.21 → 1.22 upgrade ─────────────────────────────
/**
 * A VERIFIED 1.21 installation moves to a 1.22 key without new approval: it proves the old identity (installation id
 * + its device key, exactly as every 1.21 request already does — the server keeps only the key's hash) AND the new
 * key (signature over the challenge, bound to the installation id). The old installation is SUPERSEDED in the same
 * transaction, so the 1.21 key is useless afterwards. Same room, new binding (old sessions / baselines invalid).
 */
export async function upgrade(c, { owner, origin, installId, deviceKey, payload, nonce, ts, sig, now = Date.now() }) {
  const p = parsePayload(payload);
  if (!p) return fail("INVALID");
  const { spki, device, caps = null } = p;
  const key = parseSpki(spki);
  if (!key) return fail("INVALID_KEY");
  const deviceId = deviceIdOf(spki);
  const info = parseDeviceInfo(device);
  if (!info) return fail("INVALID_DEVICE");
  // the new key signs the payload AND the 1.21 installation id it replaces
  if (String(p.installId ?? "").toLowerCase() !== String(installId ?? "").toLowerCase()) return fail("OLD_IDENTITY_INVALID");
  const bad = await proof(c, { owner, origin, deviceId, purpose: "upgrade", nonce, ts, sig, key, body: payload, now });
  if (bad) return fail("PROOF_FAILED");
  const inst = (await c.query(`SELECT * FROM tv_installations WHERE owner_id=$1 AND install_id=$2 FOR UPDATE`, [owner, String(installId ?? "").toLowerCase()])).rows[0];
  if (!inst || inst.status !== "APPROVED" || !deviceKeyMatches(inst.device_key_hash, normalizeDeviceKey(deviceKey))) return fail("OLD_IDENTITY_INVALID");
  const screen = await screenRow(c, owner, inst.tv_screen_id, true);
  if (!screen || Number(screen.active) !== 1 || screen.install_id !== inst.install_id || Number(screen.binding_version) !== Number(inst.binding_version)) return fail("OLD_IDENTITY_INVALID");
  if (await deviceRow(c, owner, deviceId)) return fail("DEVICE_EXISTS");
  await c.query(
    `INSERT INTO tv_devices(owner_id,device_id,public_key_spki,status,manufacturer,model,device_name,android_release,sdk_int,build_fingerprint,app_version,caps_json,attestation,key_security,correlation,correlated_by,correlated_at,legacy_install_id,created_at,last_seen_at)
     VALUES($1,$2,$3,'PENDING',$4,$5,$6,$7,$8,$9,$10,$11,'NONE',$12,'UPGRADE_1_21',$13,$14,$13,$14,$14)`,
    [owner, deviceId, spki, info.manufacturer, info.model, info.deviceName, info.androidRelease, info.sdkInt, info.buildFingerprint, info.appVersion, JSON.stringify(parseReportedCaps(caps)), info.keySecurity, inst.install_id, now],
  );
  await c.query(`UPDATE tv_installations SET status='SUPERSEDED',status_code='UPGRADED_1_22',decided_at=$3,decided_by='upgrade' WHERE owner_id=$1 AND id=$2`, [owner, inst.id, now]);
  // The app update that brought this TV to 1.22 (e.g. the PMS pilot) is proven by this very request: EXECUTED, not
  // cancelled with the room's other commands (its own result report may not have reached the PMS after the restart).
  // Only a DELIVERED update (handed to this TV, within its ack window) whose target this request's REAL version reaches (v207 fix: a 1.23 TV upgrading must not mark a
  // pending 1.24 update EXECUTED); without a reported version nothing is marked.
  if (Number.isInteger(info.appVersion)) {
    await c.query(`UPDATE tv_screen_commands SET status='EXECUTED',error='',finished_at=$3 WHERE owner_id=$1 AND room_id=$2 AND command='APP_UPDATE' AND status='DELIVERED' AND delivered_at>=$5 AND value IS NOT NULL AND value>=23 AND value<=$4`, [owner, screen.room_id, now, info.appVersion, now - APP_UPDATE_ACK_MS]);
    // reached, but after its ack window: UNVERIFIED (not proven in time), never cancelled as FAILED with the others
    await c.query(`UPDATE tv_screen_commands SET status='UNVERIFIED',error='NO_REPORT',finished_at=$3 WHERE owner_id=$1 AND room_id=$2 AND command='APP_UPDATE' AND status='DELIVERED' AND delivered_at<$5 AND value IS NOT NULL AND value>=23 AND value<=$4`, [owner, screen.room_id, now, info.appVersion, now - APP_UPDATE_ACK_MS]);
  }
  const binding = await bindDevice(c, owner, screen, deviceId, "upgrade", now);
  await event(c, owner, deviceId, "device.upgraded", { from: String(inst.install_id).slice(0, 8), room: String(screen.room_code), binding }, "upgrade", now);
  return ok({ deviceId, status: "ACTIVE", binding });
}

// ───────────────────────────── profiles and evidence ─────────────────────────────
export const DEFAULT_PROFILES = [
  { manufacturer: "Xiaomi", model: "TV A Pro 43", label: "Xiaomi TV A Pro 43\"", limits: { volume: { min: 5, max: 60, defaultOn: 20 } } },
  // v207 (physical test 2/12/2026): the Xiaomi test TV «113» reports ro.product.model «MiTV-MZTU0» (Android 14)
  { manufacturer: "Xiaomi", model: "MiTV-MZTU0", label: "Xiaomi MiTV-MZTU0 (Android 14)", limits: { volume: { min: 5, max: 60, defaultOn: 20 } } },
  { manufacturer: "HORIZON", model: "43HQ8590U/D", label: "HORIZON 43HQ8590U/D", limits: { volume: { min: 5, max: 60, defaultOn: 20 } } },
  // v207 (ADB read-only, 12/12/2026): the HORIZON test TV «112» reports ro.product.manufacturer «Expressluck»,
  // ro.product.model «HORIZON 4K TV» (brand HORIZON, Android 14) — the sticker model above never reaches the PMS
  { manufacturer: "Expressluck", model: "HORIZON 4K TV", label: "HORIZON 4K TV (Expressluck, Android 14)", limits: { volume: { min: 5, max: 60, defaultOn: 20 } } },
];
/** The known models — match and limits only; NO evidence (every capability starts inactive). */
export async function ensureDefaultProfiles(c, owner, now = Date.now()) {
  for (const p of DEFAULT_PROFILES) {
    await c.query(`INSERT INTO tv_profiles(owner_id,match_manufacturer,match_model,label,limits_json,created_at,created_by) VALUES($1,$2,$3,$4,$5,$6,'system') ON CONFLICT(owner_id,match_manufacturer,match_model) DO NOTHING`,
      [owner, normalizeModelKey(p.manufacturer), normalizeModelKey(p.model), p.label, JSON.stringify(p.limits), now]);
  }
}
export async function createProfile(c, { owner, manufacturer, model, label, limits = {}, by, now = Date.now() }) {
  const m = normalizeModelKey(manufacturer), mo = normalizeModelKey(model);
  if (!m || !mo) return fail("INVALID");
  const r = await c.query(`INSERT INTO tv_profiles(owner_id,match_manufacturer,match_model,label,limits_json,created_at,created_by) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING RETURNING id`,
    [owner, m, mo, String(label || `${manufacturer} ${model}`).slice(0, 120), JSON.stringify(limits), now, String(by)]);
  return r.rowCount ? ok({ id: Number(r.rows[0].id) }) : fail("EXISTS");
}
/** Record one controlled test result for (profile, capability, mechanism, firmware). PASS counts only once approved. */
export async function recordEvidence(c, { owner, profileId, capability, mechanism, buildFingerprint, result, method, evidence = {}, deviceId = null, by, now = Date.now(), measured = false }) {
  if (!CAPABILITY_NAMES.includes(capability) || !CAPABILITIES[capability].mechanisms.includes(mechanism)) return fail("INVALID_CAPABILITY");
  // «measuredProof» marks a PASS backed by what the TV itself measured (confirmTest) — never accepted from typed input
  evidence = { ...(evidence && typeof evidence === "object" ? evidence : {}) };
  delete evidence.measuredProof;
  if (measured === true) evidence.measuredProof = true;
  if (!["PASS", "FAIL"].includes(result) || typeof buildFingerprint !== "string" || !buildFingerprint || buildFingerprint.length > 200) return fail("INVALID");
  if (!(await c.query(`SELECT 1 FROM tv_profiles WHERE owner_id=$1 AND id=$2`, [owner, profileId])).rowCount) return fail("NO_PROFILE");
  const id = Number((await c.query(
    `INSERT INTO tv_capability_evidence(owner_id,profile_id,capability,mechanism,build_fingerprint,result,method,evidence_json,device_id,at,by_user) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
    [owner, profileId, capability, mechanism, buildFingerprint, result, String(method).slice(0, 80), JSON.stringify(evidence).slice(0, 8000), deviceId, now, String(by)],
  )).rows[0].id);
  // A FAIL takes effect at once (it is now the latest row): stop what it covered.
  if (result === "FAIL") await enforceProfile(c, owner, profileId, now, "CAPABILITY_FAILED");
  return ok({ id });
}
/** A second admin approves a PASS (never the person who recorded it). */
export async function approveEvidence(c, { owner, id, by, role = "admin", ownerVerified = false, note = "", now = Date.now() }) {
  // the approver is an owner / admin — and never the person who recorded the result, except (owner decision
  // 2/12/2026) the central administrator «owner» after a fresh verification for THIS action (lib/step-up.ts), which
  // is stored as approval_mode «owner_verified» and audit-logged.
  if (!["owner", "admin"].includes(String(role))) return fail("ADMIN_REQUIRED");
  const e = (await c.query(`SELECT * FROM tv_capability_evidence WHERE owner_id=$1 AND id=$2 FOR UPDATE`, [owner, id])).rows[0];
  if (!e || e.result !== "PASS" || e.approved_at) return fail("NOT_APPROVABLE");
  // never VERIFIED from an emulator or a bare statement (owner review 2/12/2026): the PASS names a real TV of this hotel
  // (a registered device — the measured path), or it carries the reference of the physical evidence the approver
  // reviewed (photos / logs of the test on the real TV); anything else cannot be approved
  const evj = safeJsonParse(e.evidence_json);
  // «real TV» only for a PASS the TV itself measured (confirmTest) on a registered TV of the same model + firmware —
  // a typed device id proves nothing (security review 2/12/2026)
  const prof = (await c.query(`SELECT match_manufacturer,match_model FROM tv_profiles WHERE owner_id=$1 AND id=$2`, [owner, e.profile_id])).rows[0];
  const dev = e.device_id ? (await c.query(`SELECT manufacturer,model,build_fingerprint FROM tv_devices WHERE owner_id=$1 AND device_id=$2`, [owner, e.device_id])).rows[0] : null;
  const realDevice = evj.measuredProof === true && Boolean(dev) && Boolean(prof)
    && normalizeModelKey(dev.manufacturer) === prof.match_manufacturer && normalizeModelKey(dev.model) === prof.match_model && String(dev.build_fingerprint) === String(e.build_fingerprint);
  if (!realDevice && !(typeof evj.evidenceRef === "string" && evj.evidenceRef.trim().length >= 10)) return fail("PHYSICAL_EVIDENCE_REQUIRED");
  const self = String(e.by_user) === String(by);
  if (self && !(String(role) === "owner" && ownerVerified === true)) return fail("SECOND_ADMIN_REQUIRED");
  // owner decision (confirmed 2/12/2026): self-approval ONLY for a result the TV itself measured — a typed PASS always
  // needs a second person
  if (self && safeJsonParse(e.evidence_json).measuredProof !== true) return fail("SECOND_ADMIN_REQUIRED");
  // the review record (owner review 2/12/2026): who approved, how, when, what they confirmed and what the proof was
  const ev = safeJsonParse(e.evidence_json);
  const review = {
    by: String(by), role: String(role), at: now, mode: self ? "owner_verified" : "two_person",
    checks: { measuredByTv: ev.measuredProof === true, physicalTest: String(e.method) === "physical_test", realDevice, evidenceRef: typeof ev.evidenceRef === "string" ? ev.evidenceRef.slice(0, 300) : null },
    proofCommands: ev.measuredProof === true && Array.isArray(ev.proof?.commands) ? ev.proof.commands.filter((x) => x && Number.isInteger(Number(x.id))).map((x) => Number(x.id)) : [],
    note: String(note ?? "").slice(0, 500),
  };
  await c.query(`UPDATE tv_capability_evidence SET approved_at=$3,approved_by=$4,approval_mode=$5,review_json=$6 WHERE owner_id=$1 AND id=$2`, [owner, id, now, String(by), review.mode, JSON.stringify(review)]);
  return ok({ mode: review.mode });
}
/**
 * v207 (owner request 2/12/2026: «much simpler»): «tested on THIS TV and it worked» in one step from the device's
 * own card — the model profile, firmware and mechanism come from what the TV reports (nothing typed). Records a
 * PASS; the central administrator after a verified step-up also approves it in the same transaction
 * (approval_mode owner_verified), anyone else leaves it for a second admin.
 */
// ───────────── v207 (owner 2/12/2026): a short, owner-verified TEST of one capability on one TV ─────────────
// While a trial runs, the PMS may send THIS TV the commands of THIS capability although it is not verified yet, so the
// owner can try them for real; «✓ δούλεψε» then needs a command of it that the TV reported EXECUTED during the trial.
// Never for privacy_cleanup (it deletes data on the TV) nor app_update (the pinned pilot handles that one).
export const TRIAL_MS = 15 * 60_000;
// v207 (owner review 2/12/2026): standby / wake join the trials, with a proof of a REAL state change — the PMS records
// a screen event tied to the command only when the screen state it reports differs from the one before
// (lib/tv-commands.ts agentReport → tv_power_events {commandId, on}); «the screen IS off» alone proves nothing.
export const TRIAL_CAPABILITIES = ["volume_control", "settings_lock", "standby", "wake", "factory_menu", "language"];
/** Commands a trial lets through (the Factory Menu is NOT part of a settings-lock test). */
const TRIAL_COMMANDS = { volume_control: ["SET_VOLUME", "VOLUME_UP", "VOLUME_DOWN", "MUTE", "UNMUTE"], settings_lock: ["MENU_LOCK", "MENU_UNLOCK"], standby: ["SCREEN_OFF"], wake: ["SCREEN_ON"], factory_menu: ["OPEN_FACTORY_MENU"], language: ["SET_LANGUAGE"] };
const reportedOf = (d, capability) => parseReportedCaps(typeof d.caps_json === "string" ? safeJsonParse(d.caps_json) : d.caps_json)[capability];
/** The mechanism a test of `capability` on this TV is about (standby: the off mode the room really uses). */
async function testedMechanism(c, owner, d, capability) {
  const r = reportedOf(d, capability);
  if (!r || r.permission !== true) return null;
  const known = r.mechanisms.filter((m) => CAPABILITIES[capability].mechanisms.includes(m));
  if (capability !== "standby") return known[0] ?? null;
  const s = d.tv_screen_id ? await screenRow(c, owner, d.tv_screen_id) : null;
  const mode = String(s?.power_off_mode ?? "device_admin");
  return known.includes(mode) ? mode : null;
}
/** Start (or restart) a 15-minute trial — the central administrator only, after a fresh verification. */
export async function startTrial(c, { owner, deviceId, capability, by, role = "admin", ownerVerified = false, now = Date.now() }) {
  if (!TRIAL_CAPABILITIES.includes(capability)) return fail("TRIAL_NOT_ALLOWED");
  if (String(role) !== "owner" || ownerVerified !== true) return fail("OWNER_VERIFICATION_REQUIRED");
  const d = await deviceRow(c, owner, deviceId, true);
  if (!d || d.status !== "ACTIVE" || !d.tv_screen_id) return fail("NOT_ACTIVE");
  const state = (await deviceCapabilities(c, owner, d))[capability]?.state;
  if (state === "SUPPORTED_VERIFIED") return fail("ALREADY_VERIFIED");
  if (state === "UNSUPPORTED") return fail("UNSUPPORTED");
  const mechanism = await testedMechanism(c, owner, d, capability);
  if (!mechanism) return fail("NOT_REPORTED");
  // a black screen keeps the TV «interactive»: no measurable on → off change, so it cannot be proven this way
  if (capability === "standby" && mechanism !== "device_admin") return fail("TRIAL_NOT_ALLOWED");
  const s = await screenRow(c, owner, d.tv_screen_id);
  if (!s || s.install_id !== boundId(deviceId) || Number(s.binding_version) !== Number(d.binding_version)) return fail("BINDING_CHANGED");
  // never while a guest is in the room
  if ((await c.query(`SELECT 1 FROM bookings WHERE owner_id=$1 AND room_id=$2 AND status='checked_in' LIMIT 1`, [owner, s.room_id])).rowCount) return fail("ROOM_OCCUPIED");
  const until = now + TRIAL_MS;
  await event(c, owner, deviceId, "capability.trial", { capability, mechanism, until, firmware: String(d.build_fingerprint), screenId: Number(d.tv_screen_id), binding: Number(d.binding_version) }, String(by), now);
  return ok({ capability, mechanism, until });
}
/** The device's running trials: capability → { start, until, mechanism } (same firmware and room only). */
export async function activeTrials(c, owner, d, now = Date.now()) {
  const out = {};
  if (!d || d.status !== "ACTIVE") return out;
  const rows = (await c.query(`SELECT detail_json,at FROM tv_device_events WHERE owner_id=$1 AND device_id=$2 AND kind='capability.trial' AND at>$3 AND at<=$4 ORDER BY at`, [owner, d.device_id, now - TRIAL_MS, now])).rows;
  if (!rows.length) return out;
  // a guest who checks in during a trial ends it at once
  if ((await c.query(`SELECT 1 FROM tv_screens s JOIN bookings b ON b.owner_id=s.owner_id AND b.room_id=s.room_id AND b.status='checked_in' WHERE s.owner_id=$1 AND s.id=$2 LIMIT 1`, [owner, d.tv_screen_id])).rowCount) return out;
  for (const r of rows) {
    const x = safeJsonParse(r.detail_json);
    if (!TRIAL_CAPABILITIES.includes(x.capability) || !(Number(x.until) > now) || String(x.firmware) !== String(d.build_fingerprint)
      || Number(x.screenId) !== Number(d.tv_screen_id) || Number(x.binding) !== Number(d.binding_version)) continue;
    out[x.capability] = { start: Number(r.at), until: Number(x.until), mechanism: String(x.mechanism) };
  }
  return out;
}
/**
 * After a settings_lock trial the TV must always be LOCKABLE again (the automatic re-lock comes 15′ after an unlock,
 * when the trial may have ended): MENU_LOCK — and only MENU_LOCK — stays allowed for this TV from then on. Locking only
 * restores the protection; it never opens anything.
 */
export async function relockAllowed(c, owner, d, now = Date.now()) {
  // red team 2/12/2026: no time limit and no firmware / room condition — a TV that was ever unlocked in a test must
  // stay lockable (a firmware change or a move right after an unlock must not leave it open)
  if (!d || d.status !== "ACTIVE") return false;
  // server review 2/12/2026: a TV that HAS the lock mechanism can always be locked again (an OTA, a lost permission, a
  // FAIL or a revoke must never leave a guest's TV unlocked); MENU_LOCK only restores protection
  if ((reportedOf(d, "settings_lock")?.mechanisms ?? []).includes("menulock")) return true;
  const rows = (await c.query(`SELECT detail_json FROM tv_device_events WHERE owner_id=$1 AND device_id=$2 AND kind='capability.trial' AND at<=$3`, [owner, d.device_id, now])).rows;
  return rows.some((r) => safeJsonParse(r.detail_json).capability === "settings_lock");
}
/**
 * The room's TV can be unlocked ONLY because of a running settings_lock trial (the lock is not verified): the end of
 * that trial, so the caller schedules the automatic re-lock then — a test never leaves a TV unlocked (owner priority 1,
 * 2/12/2026). null: no such trial (a verified lock follows the normal rules).
 */
export async function trialUnlockEndsAt(c, owner, roomId, now = Date.now()) {
  const s = (await c.query(`SELECT id,install_id FROM tv_screens WHERE owner_id=$1 AND room_id=$2 AND active=1 ORDER BY id LIMIT 1`, [owner, roomId])).rows[0];
  if (!s || !String(s.install_id ?? "").startsWith(TV2_PREFIX)) return null;
  const d = await deviceRow(c, owner, String(s.install_id).slice(TV2_PREFIX.length));
  if (!d || d.status !== "ACTIVE" || Number(d.tv_screen_id) !== Number(s.id)) return null;
  if ((await deviceCapabilities(c, owner, d)).settings_lock?.state === "SUPPORTED_VERIFIED") return null;
  return (await activeTrials(c, owner, d, now)).settings_lock?.until ?? null;
}
/** May the device run `command` now because of a running trial (and, for SCREEN_OFF, with the trial's off mode)? */
export function trialAllows(trials, command, offMode = null) {
  const cap = Object.prototype.hasOwnProperty.call(COMMAND_CAPABILITY, command) ? COMMAND_CAPABILITY[command] : null;
  if (!(cap && trials?.[cap] && (TRIAL_COMMANDS[cap] ?? []).includes(command))) return false;
  // SCREEN_OFF only with the off mode the trial is about (the room's mode may have changed since)
  return command !== "SCREEN_OFF" || String(offMode ?? "device_admin") === trials[cap].mechanism;
}

/** Did the TV's own read-backs show a real change (see confirmTest)? rows: EXECUTED commands of the trial, in order. */
export function trialProof(capability, rows) {
  if (capability === "settings_lock") {
    // physical test 2/12/2026 (Xiaomi 113, 1.26): the app reads «before=»'s Settings digits AFTER the change — only its
    // «u» code (every Android user, read before) and users_before= are the real before-state. With a «u» code the
    // before-state comes from them; the after-state is read after the change as before.
    const userState = (list, st) => list.split(",").every((u) => (st === "LOCKED" ? /^\d+:s[dx]p[dx]$/ : /^\d+:s[ex]p[ex]$/).test(u));
    const beforeState = (raw, usersBefore) => {
      const u = /u([LUM?])$/.exec(raw)?.[1];
      if (!u) return menuLockState(raw);
      const st = u === "L" ? "LOCKED" : u === "U" ? "UNLOCKED" : u === "M" ? "PARTIAL" : "UNKNOWN";
      return usersBefore === undefined || userState(usersBefore, st) ? st : "UNKNOWN";
    };
    const changed = (cmd, from, to) => rows.some((r) => {
      if (r.command !== cmd) return false;
      const t = String(r.result_text ?? "");
      const m = /^before=(\S+) after=(\S+)/.exec(t);
      if (!m) return false;
      const ub = / users_before=(\S+)/.exec(t)?.[1], ua = / users_after=(\S+)/.exec(t)?.[1];
      return beforeState(m[1], ub) === from && menuLockState(m[2]) === to && (ua === undefined || userState(ua, to));
    });
    return changed("MENU_UNLOCK", "LOCKED", "UNLOCKED") && changed("MENU_LOCK", "UNLOCKED", "LOCKED");
  }
  if (capability === "volume_control") return new Set(rows.map((r) => r.result_volume).filter((v) => v !== null && v !== undefined).map(Number)).size >= 2;
  // a screen event tied to the command shows the state really changed (rows carry `changed` from tv_power_events)
  if (capability === "standby") return rows.some((r) => r.command === "SCREEN_OFF" && r.changed === true);
  if (capability === "wake") return rows.some((r) => r.command === "SCREEN_ON" && r.changed === true);
  // an OPEN_FACTORY_MENU is EXECUTED only when the TV saw the menu come to the front (reportStatus: opened === true)
  if (capability === "factory_menu") return rows.some((r) => r.command === "OPEN_FACTORY_MENU");
  // 1.29: the TV read the language back and it CHANGED (before ≠ after, after = the requested one)
  if (capability === "language") return rows.some((r) => {
    if (r.command !== "SET_LANGUAGE") return false;
    const m = /^before=(\S+) after=(\S+)/.exec(String(r.result_text ?? ""));
    const want = languageOfValue(r.value);
    return Boolean(m && want && m[2].toLowerCase().startsWith(want) && m[1].slice(0, 2).toLowerCase() !== m[2].slice(0, 2).toLowerCase());
  });
  return false;
}

// ───────────── v207 (owner 4/12/2026): a SUPERVISED test of the check-out clearing on ONE TV ─────────────
// privacy_cleanup has no command to try (it deletes guest data), so it could never get its physical test: a TV only
// clears with the capability VERIFIED. This opens ONE window, for ONE already-created check-out job, in which that TV
// may run that job: the central administrator after a fresh verification, an empty room, the same firmware / room /
// binding, nothing recorded as FAIL on this firmware. (Owner 18/12/2026: «όλα θα γίνονται από το PMS» — the trial is no
// longer limited to the TEST database; the environment it ran in is recorded with the trial and its evidence.) It verifies NOTHING by itself: the result
// is the job's own evidence (what the TV measured), and VERIFIED still needs an approved physical-test record.
export const CLEANUP_TRIAL_MS = 30 * 60_000;
const CLEANUP_TRIAL_EVENT = "capability.cleanup_trial";
/** TEST database marker (same rule as lib/tv-pilot isTestEnvironment): only labels where a trial ran (test / production). */
async function testEnvironmentAt(c, owner) {
  try {
    if (!(await c.query(`SELECT to_regclass('public.corali_test_environment') AS t`)).rows[0]?.t) return false;
    return Boolean((await c.query(`SELECT 1 FROM public.corali_test_environment WHERE owner_id=$1`, [owner])).rowCount);
  } catch { return false; }
}
export async function startCleanupTrial(c, { owner, roomId, by, role = "admin", ownerVerified = false, now = Date.now() }) {
  if (String(role) !== "owner" || ownerVerified !== true) return fail("OWNER_VERIFICATION_REQUIRED");
  const environment = (await testEnvironmentAt(c, owner)) ? "test" : "production";
  const s = (await c.query(`SELECT * FROM tv_screens WHERE owner_id=$1 AND room_id=$2 AND active=1 FOR UPDATE`, [owner, roomId])).rows[0];
  if (!s || !String(s.install_id ?? "").startsWith(TV2_PREFIX)) return fail("NOT_ACTIVE");
  const d = await deviceRow(c, owner, String(s.install_id).slice(TV2_PREFIX.length), true);
  if (!d || d.status !== "ACTIVE" || Number(d.tv_screen_id) !== Number(s.id)) return fail("NOT_ACTIVE");
  if (Number(s.binding_version) !== Number(d.binding_version)) return fail("BINDING_CHANGED");
  const eff = await deviceCapabilities(c, owner, d);
  if (eff.privacy_cleanup.state === "SUPPORTED_VERIFIED") return fail("ALREADY_VERIFIED");
  const p = await profileFor(c, owner, d);
  if (!p) return fail("NO_PROFILE");
  // the latest record for THIS firmware must not be a FAIL / revocation
  const last = (await c.query(`SELECT result FROM tv_capability_evidence WHERE owner_id=$1 AND profile_id=$2 AND capability='privacy_cleanup' AND build_fingerprint=$3 ORDER BY at DESC, id DESC LIMIT 1`, [owner, p.id, String(d.build_fingerprint)])).rows[0];
  if (last && last.result !== "PASS") return fail("FAILED_ON_FIRMWARE");
  const mechanism = await testedMechanism(c, owner, d, "privacy_cleanup");
  if (!mechanism) return fail("NOT_REPORTED");
  // final quality gate (review 1): from 1.29 the account-cleanup APK must be identified (hash or «none») to be trialled
  if (Number(d.app_version) >= COMPONENT_REPORT_MIN_VERSION && reportedComponent(d) === undefined) return fail("COMPONENT_NOT_REPORTED");
  if ((await c.query(`SELECT 1 FROM bookings WHERE owner_id=$1 AND room_id=$2 AND status='checked_in' LIMIT 1`, [owner, roomId])).rowCount) return fail("ROOM_OCCUPIED");
  if (await activeCleanupTrial(c, owner, d, now)) return fail("TRIAL_RUNNING");
  // the room's LATEST clearing, stopped only because the capability is not verified, not settled by staff
  const j = (await c.query(`SELECT * FROM tv_privacy_jobs WHERE owner_id=$1 AND room_id=$2 AND executor='tv_agent' ORDER BY id DESC LIMIT 1 FOR UPDATE`, [owner, roomId])).rows[0];
  // (an earlier trial that ran out unclaimed left it at CLEANUP_TRIAL: it may be tried again)
  if (!j || Number(j.tv_screen_id) !== Number(s.id) || j.status !== "NEEDS_STAFF" || !["CAPABILITY_NOT_VERIFIED", "CLEANUP_TRIAL"].includes(String(j.error_code)) || j.staff_checked_at_ms !== null) return fail("NO_JOB");
  const until = now + CLEANUP_TRIAL_MS;
  await event(c, owner, d.device_id, CLEANUP_TRIAL_EVENT, { capability: "privacy_cleanup", mechanism, until, firmware: String(d.build_fingerprint), screenId: Number(s.id), binding: Number(d.binding_version), jobId: Number(j.id), appVersion: Number(d.app_version), component: reportedComponent(d) ?? null, environment }, String(by), now);
  await c.query(`UPDATE tv_privacy_jobs SET error_code='CLEANUP_TRIAL',next_retry_ms=0,claim_hash=NULL,lease_until_ms=NULL WHERE owner_id=$1 AND id=$2`, [owner, j.id]);
  return ok({ capability: "privacy_cleanup", mechanism, until, jobId: Number(j.id) });
}
/** The device's running supervised cleanup trial { jobId, until, mechanism } or null (same firmware, room, binding; empty room). */
export async function activeCleanupTrial(c, owner, d, now = Date.now()) {
  if (!d || d.status !== "ACTIVE" || !d.tv_screen_id) return null;
  const rows = (await c.query(`SELECT detail_json,at FROM tv_device_events WHERE owner_id=$1 AND device_id=$2 AND kind=$5 AND at>$3 AND at<=$4 ORDER BY at DESC, id DESC LIMIT 1`, [owner, d.device_id, now - CLEANUP_TRIAL_MS, now, CLEANUP_TRIAL_EVENT])).rows;
  const r = rows[0];
  if (!r) return null;
  const x = safeJsonParse(r.detail_json);
  const at = Number(r.at), jobId = Number(x.jobId);
  if (x.capability !== "privacy_cleanup" || !(Number(x.until) > now) || !Number.isInteger(jobId) || jobId <= 0 || String(x.firmware) !== String(d.build_fingerprint)
    || Number(x.screenId) !== Number(d.tv_screen_id) || Number(x.binding) !== Number(d.binding_version)
    // post-certification red team: the trial is for the Corali TV version it was started with — an app update ends it
    || !(Number(x.appVersion) > 0) || Number(x.appVersion) !== Number(d.app_version)
    // final quality gate: … and for the account-cleanup APK (version + SHA-256) it was started with
    || (x.component ?? null) !== (reportedComponent(d) ?? null)) return null;
  // ended for good (not paused): a check-in since the start (or a guest in the room now), a firmware change since the start
  if ((await c.query(`SELECT 1 FROM tv_screens s JOIN bookings b ON b.owner_id=s.owner_id AND b.room_id=s.room_id
        WHERE s.owner_id=$1 AND s.id=$2 AND (b.status='checked_in' OR b.checked_in_at>=$3) LIMIT 1`, [owner, d.tv_screen_id, at])).rowCount) return null;
  if ((await c.query(`SELECT 1 FROM tv_device_events WHERE owner_id=$1 AND device_id=$2 AND kind='device.firmware_changed' AND at>=$3 LIMIT 1`, [owner, d.device_id, at])).rowCount) return null;
  // ends with its job's result (any result) or a staff check: one run only
  const j = (await c.query(`SELECT status,error_code,staff_checked_at_ms,tv_screen_id FROM tv_privacy_jobs WHERE owner_id=$1 AND id=$2 AND executor='tv_agent'`, [owner, jobId])).rows[0];
  if (!j || Number(j.tv_screen_id) !== Number(d.tv_screen_id) || j.staff_checked_at_ms !== null) return null;
  if (!(j.status === "RUNNING" || j.status === "RETRY_PENDING" || j.status === "QUEUED" || (j.status === "NEEDS_STAFF" && String(j.error_code) === "CLEANUP_TRIAL"))) return null;
  // owner 18/12/2026: the trial runs in the PMS environment it was started in (test / production) — while the environment differs it is paused (no claim, no approval)
  if ((x.environment ?? "test") !== ((await testEnvironmentAt(c, owner)) ? "test" : "production")) return null;
  return { jobId, until: Number(x.until), mechanism: String(x.mechanism) };
}
/**
 * The result of this TV's supervised cleanup trial, waiting for the central administrator's approval: the room's LATEST
 * clearing, run under a trial of THIS device (same firmware / screen / binding), finished in the last 24 h, not settled by
 * staff, and clean in every respect but «it was a trial» (adb PASS, nothing else pending). Else null.
 */
export async function cleanupTrialResult(c, owner, d, now = Date.now()) {
  if (!d || d.status !== "ACTIVE" || !d.tv_screen_id) return null;
  const j = (await c.query(`SELECT j.* FROM tv_privacy_jobs j JOIN tv_screens s ON s.owner_id=j.owner_id AND s.room_id=j.room_id AND s.id=$2
     WHERE j.owner_id=$1 AND j.executor='tv_agent' ORDER BY j.id DESC LIMIT 1`, [owner, d.tv_screen_id])).rows[0];
  if (!j || Number(j.tv_screen_id) !== Number(d.tv_screen_id) || j.status !== "NEEDS_STAFF" || String(j.error_code) !== "CLEANUP_TRIAL_RESULT" || j.staff_checked_at_ms !== null) return null;
  if (!(Number(j.finished_at_ms) > now - 24 * 3_600_000)) return null;
  const ch = typeof j.checks === "string" ? safeJsonParse(j.checks) : (j.checks ?? {});
  const pending = Array.isArray(ch.pending) ? ch.pending.map(String) : [];
  if (ch.adb !== "PASS" || pending.length !== 1 || pending[0] !== "CLEANUP_TRIAL_RESULT") return null;
  // (READY would have needed these too — checked again here, explicitly: hotel account kept, internet, settings locked)
  const pr = ch.protected && typeof ch.protected === "object" ? ch.protected : {};
  if (pr.hotelAccount !== "PRESENT" || pr.internet !== "VALIDATED" || pr.lockState !== "LOCKED") return null;
  // the run was handed out under a trial of this device for this job — same firmware / screen / binding as now
  const ev = (await c.query(`SELECT detail_json,at FROM tv_device_events WHERE owner_id=$1 AND device_id=$2 AND kind=$3 AND at<=$4 ORDER BY at DESC, id DESC`, [owner, d.device_id, CLEANUP_TRIAL_EVENT, Number(j.finished_at_ms)])).rows
    .map((r) => ({ x: safeJsonParse(r.detail_json), at: Number(r.at) })).find((r) => Number(r.x.jobId) === Number(j.id));
  if (!ev || String(ev.x.firmware) !== String(d.build_fingerprint) || Number(ev.x.screenId) !== Number(d.tv_screen_id) || Number(ev.x.binding) !== Number(d.binding_version)) return null;
  // post-certification red team: the approval records the app version of the TRIAL — the app must not have changed since
  if (!(Number(ev.x.appVersion) > 0) || Number(ev.x.appVersion) !== Number(d.app_version)) return null;
  if ((ev.x.component ?? null) !== (reportedComponent(d) ?? null)) return null;
  // … and in the same PMS environment (test / production) as now
  if ((ev.x.environment ?? "test") !== ((await testEnvironmentAt(c, owner)) ? "test" : "production")) return null;
  // final quality gate (item 3): from Corali TV 1.29 on, a trial that removed a Google TV account must carry the
  // component's name-free evidence of the account-selection state seen BEFORE any switch (act=target|other)
  // (review 4: one CONSISTENT entry per removed account — act=other, or act=target with the switch made and the target no
  //  longer active afterwards)
  if (Number(d.app_version) >= ACTIVE_EVIDENCE_MIN_VERSION && activeStates(ch).length < num(ch.accountsRemoved)) return null;
  if ((await c.query(`SELECT 1 FROM tv_device_events WHERE owner_id=$1 AND device_id=$2 AND kind='device.firmware_changed' AND at>=$3 LIMIT 1`, [owner, d.device_id, ev.at])).rowCount) return null;
  return { jobId: Number(j.id), finishedAt: Number(j.finished_at_ms), mechanism: String(ev.x.mechanism), checks: ch };
}
/**
 * The central administrator (fresh password + 2FA) approves the supervised trial's result: a PASS MEASURED by the TV
 * (its own check-out evidence), recorded and approved for this model + firmware + mechanism → privacy_cleanup VERIFIED, and
 * from then on every check-out of a TV of this model / firmware clears automatically. The trial's job is marked checked
 * by the administrator (they reviewed it). A partial / failed / non-trial run can never be approved here.
 */
export async function confirmCleanupTrial(c, { owner, roomId, by, role = "admin", ownerVerified = false, now = Date.now() }) {
  if (String(role) !== "owner" || ownerVerified !== true) return fail("OWNER_VERIFICATION_REQUIRED");
  const environment = (await testEnvironmentAt(c, owner)) ? "test" : "production";
  const s = (await c.query(`SELECT * FROM tv_screens WHERE owner_id=$1 AND room_id=$2 AND active=1 FOR UPDATE`, [owner, roomId])).rows[0];
  if (!s || !String(s.install_id ?? "").startsWith(TV2_PREFIX)) return fail("NOT_ACTIVE");
  const d = await deviceRow(c, owner, String(s.install_id).slice(TV2_PREFIX.length), true);
  if (!d || d.status !== "ACTIVE" || Number(d.tv_screen_id) !== Number(s.id)) return fail("NOT_ACTIVE");
  if (Number(s.binding_version) !== Number(d.binding_version)) return fail("BINDING_CHANGED");
  if ((await deviceCapabilities(c, owner, d)).privacy_cleanup.state === "SUPPORTED_VERIFIED") return fail("ALREADY_VERIFIED");
  const p = await profileFor(c, owner, d);
  if (!p) return fail("NO_PROFILE");
  const r = await cleanupTrialResult(c, owner, d, now);
  if (!r) return fail("NO_TRIAL_RESULT");
  const mechanism = await testedMechanism(c, owner, d, "privacy_cleanup");
  if (!mechanism || mechanism !== r.mechanism) return fail("NOT_REPORTED");
  const last = (await c.query(`SELECT result FROM tv_capability_evidence WHERE owner_id=$1 AND profile_id=$2 AND capability='privacy_cleanup' AND build_fingerprint=$3 ORDER BY at DESC, id DESC LIMIT 1`, [owner, p.id, String(d.build_fingerprint)])).rows[0];
  if (last && last.result !== "PASS") return fail("FAILED_ON_FIRMWARE");
  const ch = r.checks, prot = ch.protected && typeof ch.protected === "object" ? ch.protected : {};
  const proof = {
    kind: "cleanup_trial", jobId: r.jobId, room: String((await c.query(`SELECT code FROM rooms WHERE owner_id=$1 AND id=$2`, [owner, roomId])).rows[0]?.code ?? ""), finishedAt: r.finishedAt,
    accountRemoval: ch.accountRemoval ?? null, accountsRemoved: num(ch.accountsRemoved), guestAccounts: num(ch.accounts), guestProfiles: num(ch.profiles),
    hotelAccount: prot.hotelAccount ?? null, ambient: prot.ambient ?? null, internet: prot.internet ?? null, lockState: prot.lockState ?? null, network: prot.network ?? null, cache: ch.cache ?? null, commands: [],
    // final quality gate: what the component saw (name-free) — the selector pack and the account-selection state
    accountEvidence: Array.isArray(ch.accountEvidence) ? ch.accountEvidence : [], activeStates: activeStates(ch), packs: packsOf(ch),
  };
  const rec = await recordEvidence(c, { owner, profileId: Number(p.id), capability: "privacy_cleanup", mechanism, buildFingerprint: String(d.build_fingerprint), result: "PASS", method: "physical_test",
    evidence: { deviceId: d.device_id, appVersion: d.app_version, component: reportedComponent(d) ?? null, environment, selectorPacks: proof.packs, proof }, deviceId: d.device_id, by: String(by), now, measured: true });
  if (!rec.ok) return rec;
  const ap = await approveEvidence(c, { owner, id: rec.id, by, role, ownerVerified: true, note: `supervised cleanup trial, job ${r.jobId}`, now });
  if (!ap.ok) return ap;
  await c.query(`UPDATE tv_privacy_jobs SET staff_checked_at_ms=$3,staff_checked_by=$4 WHERE owner_id=$1 AND id=$2`, [owner, r.jobId, now, String(by)]);
  return ok({ id: rec.id, jobId: r.jobId, mechanism, approved: true, mode: "owner_verified" });
}
/** The account-cleanup APK the device reports ("none" | "v<vc>:<sha256>"), undefined for apps older than 1.29. */
function reportedComponent(d) { return parseReportedCaps(safeJsonParse(d?.caps_json || "{}")).privacy_cleanup?.component; }
/** Corali TV versionCode from which the component's account-selection evidence is required (1.29). */
export const ACTIVE_EVIDENCE_MIN_VERSION = 30;
const evKey = (e, k) => (new RegExp(`(?:^|;|:)${k.replace(".", "\\.")}=([A-Za-z0-9_.-]{1,80})(?:;|$)`).exec(String(e)) ?? [])[1];
const activeStates = (ch) => (Array.isArray(ch.accountEvidence) ? ch.accountEvidence : []).map((e) => {
  const act = evKey(e, "act");
  if (act === "other" && evKey(e, "t0.sw") === "1") return "other";
  if (act === "target" && evKey(e, "t0.sw") === "0" && evKey(e, "h.sw") === "1" && evKey(e, "switched") === "1" && evKey(e, "t1.sw") === "1") return "target";
  return null;
}).filter(Boolean);
const packsOf = (ch) => [...new Set((Array.isArray(ch.accountEvidence) ? ch.accountEvidence : []).map((e) => (/(?:^|;|:)pack=([A-Za-z0-9_.:-]{1,80})(?:;|$)/.exec(String(e)) ?? [])[1]).filter(Boolean))];
/** For the TV routes: may this device clear now, and (under a supervised trial) which ONE job only. */
export async function cleanupAllowance(c, owner, deviceId) {
  const d = await deviceRow(c, owner, deviceId);
  if (!d || d.status !== "ACTIVE") return { allowed: false, onlyJobId: null };
  if ((await deviceCapabilities(c, owner, d)).privacy_cleanup.state === "SUPPORTED_VERIFIED") return { allowed: true, onlyJobId: null };
  const t = await activeCleanupTrial(c, owner, d);
  return t ? { allowed: true, onlyJobId: t.jobId } : { allowed: false, onlyJobId: null };
}

/**
 * The settings lock may be VERIFIED only by an app that locks and checks EVERY Android user of the TV (review 2/12/2026:
 * on the Xiaomi 113 user 10 keeps Settings enabled while user 0 is locked). Up to 1.25 the app handles user 0 only, so
 * a trial can lock / unlock it but cannot verify it.
 */
export const SETTINGS_LOCK_ALL_USERS_MIN_VERSION = 27;
export async function confirmTest(c, { owner, deviceId, capability, note = "", by, role = "admin", ownerVerified = false, now = Date.now() }) {
  if (!CAPABILITY_NAMES.includes(capability)) return fail("INVALID_CAPABILITY");
  // only what has a proof path: app_update (the pinned pilot) or a trial capability (a measured change). Wake / standby /
  // privacy_cleanup cannot be «confirmed» from here at all.
  if (capability !== "app_update" && !TRIAL_CAPABILITIES.includes(capability)) return fail("TRIAL_NOT_ALLOWED");
  const d = await deviceRow(c, owner, deviceId);
  if (!d || d.status !== "ACTIVE") return fail("NOT_ACTIVE");
  const p = await profileFor(c, owner, d);
  if (!p) return fail("NO_PROFILE");
  const mechanism = await testedMechanism(c, owner, d, capability);
  if (!mechanism) return fail("NOT_REPORTED");
  // the measured proof is kept with the evidence (which commands, what the TV read before / after) — reviewable later
  let proof = null;
  if (TRIAL_CAPABILITIES.includes(capability)) {
    // «it worked» only with proof of a REAL change measured by the TV, in this room, during the trial (red team
    // 2/12/2026: an EXECUTED that only confirms the state it already had proves nothing):
    //  · settings_lock: an UNLOCK whose read-back went LOCKED → UNLOCKED AND a LOCK that went UNLOCKED → LOCKED;
    //  · volume_control: two EXECUTED volume commands that left the TV at two different measured volumes.
    const t = (await activeTrials(c, owner, d, now))[capability];
    if (!t || t.mechanism !== mechanism) return fail("NO_TRIAL");
    const s = await screenRow(c, owner, d.tv_screen_id);
    const rows = s ? (await c.query(
      `SELECT k.id,k.command,k.value,k.result_text,k.result_volume,k.finished_at,
              EXISTS (SELECT 1 FROM tv_power_events e WHERE e.owner_id=k.owner_id AND e.room_id=k.room_id AND e.kind='SCREEN'
                       AND (e.detail->>'commandId')=k.id::text AND (e.detail->>'on')::boolean = (k.command='SCREEN_ON')) AS changed
         FROM tv_screen_commands k WHERE k.owner_id=$1 AND k.room_id=$2 AND k.command = ANY($3::text[]) AND k.status='EXECUTED' AND k.source NOT IN ('emergency','selfcheck')
          AND NOT EXISTS (SELECT 1 FROM tv_device_events e WHERE e.owner_id=k.owner_id AND ((e.kind='emergency.unlock' AND (e.detail_json::jsonb->>'relockId')=k.id::text) OR (e.kind='selfcheck.run' AND (e.detail_json::jsonb->>'relock')=k.id::text)))
          AND k.created_at>=$4 AND k.finished_at<=$5 ORDER BY k.id`,
      [owner, s.room_id, TRIAL_COMMANDS[capability], t.start, now])).rows : [];
    if (!trialProof(capability, rows)) return fail("NO_EXECUTED_COMMAND");
    proof = { kind: "trial", trialStart: t.start, room: s?.room_code ?? null, commands: rows.map((r) => ({ id: Number(r.id), command: String(r.command), finishedAt: num(r.finished_at), result: String(r.result_text ?? "").slice(0, 300), volume: num(r.result_volume), changed: r.changed === true })) };
    if (capability === "settings_lock" && !(Number(d.app_version) >= SETTINGS_LOCK_ALL_USERS_MIN_VERSION)) return fail("ALL_USERS_CHECK_REQUIRED");
  } else {
    // app_update: an APP_UPDATE the TV reported EXECUTED in its room, and the TV now runs at least that version
    const s = await screenRow(c, owner, d.tv_screen_id);
    const u = s ? (await c.query(`SELECT id,value,finished_at FROM tv_screen_commands WHERE owner_id=$1 AND room_id=$2 AND command='APP_UPDATE' AND status='EXECUTED' AND value IS NOT NULL ORDER BY id DESC LIMIT 1`, [owner, s.room_id])).rows[0] : null;
    if (!u || !(Number(d.app_version) >= Number(u.value))) return fail("NO_EXECUTED_COMMAND");
    proof = { kind: "app_update", room: s?.room_code ?? null, commands: [{ id: Number(u.id), command: "APP_UPDATE", finishedAt: num(u.finished_at), result: `versionCode ${u.value}`, volume: null }] };
  }
  const rec = await recordEvidence(c, { owner, profileId: Number(p.id), capability, mechanism, buildFingerprint: String(d.build_fingerprint), result: "PASS", method: "physical_test", evidence: { deviceId, note: String(note).slice(0, 300), appVersion: d.app_version, firmware: String(d.build_fingerprint), model: `${d.manufacturer} ${d.model}`, proof }, deviceId, by, now, measured: true });
  if (!rec.ok) return rec;
  if (String(role) === "owner" && ownerVerified === true) {
    const ap = await approveEvidence(c, { owner, id: rec.id, by, role, ownerVerified: true, now });
    if (!ap.ok) return ap;
    return ok({ id: rec.id, mechanism, approved: true, mode: "owner_verified" });
  }
  return ok({ id: rec.id, mechanism, approved: false });
}
const safeJsonParse = (s) => { try { return JSON.parse(String(s)); } catch { return {}; } };
/** Revoke a capability (mechanism, firmware) — immediate, no second approval needed to switch something OFF. */
export async function revokeCapability(c, { owner, profileId, capability, mechanism, buildFingerprint, reason = "", by, now = Date.now() }) {
  if (!CAPABILITY_NAMES.includes(capability) || !CAPABILITIES[capability].mechanisms.includes(mechanism)) return fail("INVALID_CAPABILITY");
  await c.query(`INSERT INTO tv_capability_evidence(owner_id,profile_id,capability,mechanism,build_fingerprint,result,method,evidence_json,at,by_user,approved_at,approved_by) VALUES($1,$2,$3,$4,$5,'REVOKED','staff',$6,$7,$8,$7,$8)`,
    [owner, profileId, capability, mechanism, buildFingerprint, JSON.stringify({ reason: String(reason).slice(0, 500) }), now, String(by)]);
  await enforceProfile(c, owner, profileId, now, "CAPABILITY_REVOKED");
  return ok();
}
async function enforceProfile(c, owner, profileId, now, reason) {
  const p = (await c.query(`SELECT * FROM tv_profiles WHERE owner_id=$1 AND id=$2`, [owner, profileId])).rows[0];
  if (!p) return;
  const devs = (await c.query(`SELECT * FROM tv_devices WHERE owner_id=$1 AND status='ACTIVE'`, [owner])).rows
    .filter((d) => normalizeModelKey(d.manufacturer) === p.match_manufacturer && normalizeModelKey(d.model) === p.match_model);
  for (const d of devs) await enforceCapabilities(c, owner, d, now, reason);
}

/** For the TV routes: may this v207 device run the command / the clearing now? */
export async function deviceAllows(c, owner, deviceId, what) {
  const d = await deviceRow(c, owner, deviceId);
  if (!d || d.status !== "ACTIVE") return false;
  const eff = await deviceCapabilities(c, owner, d);
  // VERIFIED only: a supervised trial is handled by cleanupAllowance (one job), never by this general check
  if (what === "privacy_cleanup") return eff.privacy_cleanup.state === "SUPPORTED_VERIFIED";
  return commandAllowed(what, eff) || (what !== "SCREEN_OFF" && trialAllows(await activeTrials(c, owner, d), what))
    || (what === "MENU_LOCK" && await relockAllowed(c, owner, d));
}
// ───────────── Corali TV 1.29 (owner 12/12/2026): the TV's language follows the stay — ONLY once VERIFIED ─────────────
const LANGUAGE_AUTO_EVENT = "language.auto";
/**
 * What the PMS should send this device now, by itself: on a check-in the language of the guest's country (one of the six
 * PMS languages; without a country the booking's), on a check-out English. A language the room's app cannot run yet
 * (fr / de / it / es before 1.31) is sent as English. A guest moved to another room: the room they left goes back to
 * English (and their language again if they are moved back). Never the same language twice in a row for a stay event:
 * the guest's language still goes out when the app is updated during the stay, or when the booking's country is
 * corrected (the welcome screen already shows it) — but NEVER after staff changed the TV's language by hand since the
 * last automatic one of this stay (reviews 15/12/2026: staff always win). null: nothing (language not VERIFIED for this TV — a trial is NOT enough —, no stay
 * event, already done, or a staff choice stands). Pure decision: autoLanguageDecision.
 */
export async function languageAutoPlan(c, owner, deviceId) {
  const d = await deviceRow(c, owner, deviceId);
  if (!d || d.status !== "ACTIVE" || !d.tv_screen_id) return null;
  if ((await deviceCapabilities(c, owner, d)).language?.state !== "SUPPORTED_VERIFIED") return null;
  const s = await screenRow(c, owner, d.tv_screen_id);
  if (!s) return null;
  const stay = (await c.query(`SELECT id,guest_language,guest_country,room_assigned_at,GREATEST(COALESCE(checked_in_at,created_at),room_assigned_at,(SELECT MAX(p.checked_out_at) FROM bookings p WHERE p.owner_id=$1 AND p.room_id=$2 AND p.id<>bookings.id AND p.status='checked_out' AND p.checked_out_at IS NOT NULL)) AS stay_from FROM bookings WHERE owner_id=$1 AND room_id=$2 AND status='checked_in' ORDER BY COALESCE(checked_in_at,0) DESC, id DESC LIMIT 1`, [owner, s.room_id])).rows[0];
  const out = stay ? null : (await c.query(`SELECT id,checked_out_at FROM bookings WHERE owner_id=$1 AND room_id=$2 AND status='checked_out' ORDER BY COALESCE(checked_out_at,0) DESC, id DESC LIMIT 1`, [owner, s.room_id])).rows[0];
  const events = (await c.query(`SELECT at,detail_json FROM tv_device_events WHERE owner_id=$1 AND device_id=$2 AND kind=$3 ORDER BY at DESC, id DESC LIMIT 50`, [owner, deviceId, LANGUAGE_AUTO_EVENT])).rows
    .map((r) => ({ at: Number(r.at), key: String(safeJsonParse(r.detail_json).key ?? "") }));
  let pick = autoLanguageDecision(stay ? { id: Number(stay.id), guestLanguage: stay.guest_language ?? null, guestCountry: stay.guest_country ?? null } : null, out ? { id: Number(out.id) } : null);
  // the guest was moved to another room (no check-out here): the room they left goes back to English once
  const lastIn = !stay ? /^in:(\d+)(@|$)/.exec(events[0]?.key ?? "") : null;
  const moved = lastIn && Number(lastIn[1]) !== Number(out?.id ?? -1) ? Number(lastIn[1]) : null;
  if (moved !== null) pick = { key: `left:${moved}`, lang: HOTEL_TV_LANGUAGE };
  if (!pick) return null;
  // a check-out older than the TV's latest automatic language for ANOTHER booking (a guest moved in and out since) is
  // stale: that newer event already decided the TV's language
  // (a key without a language, from before 15/12/2026, never decides this)
  const decided = events.find((e) => e.key.includes("@"));
  if (pick.key.startsWith("out:") && decided && decided.at > Number(out?.checked_out_at ?? 0) && !new RegExp(`^[a-z]+:${Number(out?.id)}@`).test(decided.key)) return null;
  // the app version the room's TV reports in every check (≈ 20 s), else the one its device identity last reported
  const version = s.app_version ?? d.app_version ?? null;
  const lang = languageForApp(pick.lang, version);
  const key = `${pick.key}@${lang}`;
  // Only the LATEST automatic language of this stay event counts: a country corrected back (ES → FR → ES) is sent again.
  // For a stay, the guest leaving the room for another one (left:<id>) is part of it: moved back → their language again.
  // A check-in key without a language (before 15/12/2026) already covered its stay; a check-out one sent Ελληνικά, so
  // that room goes to English once. A move-out is always new (the latest event is that guest's check-in).
  // The reference is the booking's latest automatic event of ANY kind (a check-out undone → the guest's language again).
  const id = pick.key.slice(pick.key.indexOf(":") + 1);
  const last = moved !== null ? null : events.find((e) => new RegExp(`^(in|left|out):${id}(@|$)`).test(e.key));
  // the guest got this room AFTER that event (moved out and back while the TV was off): a new stay event
  const reassigned = stay && last && Number(stay.room_assigned_at) > last.at;
  if (last && !reassigned && (last.key === key || (pick.key.startsWith("in:") && last.key === pick.key))) return null;
  // staff changed the language by hand since the last automatic one of this stay event — or since the event itself
  // (check-in / check-out time) when none went out yet (the TV was off, or «language» was verified later) → their
  // choice stands. A command still waiting, or one the TV received (even if its report was lost), counts; one that never
  // reached the TV (cancelled, expired before delivery, refused by the gate), or one the TV could not run at all
  // (LANGUAGE_NOT_SUPPORTED: Android's language did not change), does not. Without a check-in time (older or imported
  // rows) the stay counts from its booking; never from before the room's previous check-out (a guest moved into this
  // room keeps the check-in time of their first room).
  // A room the guest was moved out of: English goes out once (like a check-out, staff choices made for that guest
  // during the stay do not block it; one made after the move does), then staff win as usual.
  // A stay never counts from before the guest got this room (room_assigned_at): a staff choice for the guest who was
  // moved out, or made in the empty room before a guest was moved back, never blocks.
  const movedAt = moved !== null ? Number((await c.query(`SELECT room_assigned_at FROM bookings WHERE owner_id=$1 AND id=$2`, [owner, moved])).rows[0]?.room_assigned_at) : NaN;
  // (a move without a recorded time — before 15/12/2026 — or a check-out the TV never saw: counted from that guest's last
  // check-in event here, so a staff choice made after it stands)
  const eventAt = moved !== null ? (Number.isFinite(movedAt) && movedAt > 0 ? movedAt : events[0].at) : Number(stay ? stay.stay_from : out?.checked_out_at);
  const base = Number.isFinite(eventAt) && eventAt > 0 ? eventAt : null;
  const sameEvent = last && !reassigned && last.key.startsWith(`${pick.key.slice(0, pick.key.indexOf(":"))}:`);
  const since = sameEvent ? Math.max(last.at, base ?? 0) : base;
  if (since !== null) {
    const manual = await c.query(`SELECT 1 FROM tv_screen_commands WHERE owner_id=$1 AND room_id=$2 AND command='SET_LANGUAGE' AND source='manual' AND (status='PENDING' OR delivered_at IS NOT NULL) AND COALESCE(error,'')<>'LANGUAGE_NOT_SUPPORTED' AND created_at>$3 LIMIT 1`, [owner, s.room_id, since]);
    if (manual.rows.length) return null;
  }
  return { key, lang, roomId: Number(s.room_id), value: LANGUAGE_VALUES[lang] };
}
/** Record that the automatic language of this stay event was queued (so it is never sent twice, nor undone later). */
export async function recordLanguageAuto(c, owner, deviceId, plan, commandId, now = Date.now()) {
  await event(c, owner, deviceId, LANGUAGE_AUTO_EVENT, { key: plan.key, lang: plan.lang, commandId: commandId ?? null }, null, now);
}
export { COMMAND_CAPABILITY };
export const fingerprintHash = (s) => createHash("sha256").update(String(s)).digest("hex").slice(0, 12);

// ───────────────────────────── firmware change alert ─────────────────────────────
export const FIRMWARE_ALERT_MS = 14 * 86_400_000;
/**
 * ACTIVE 1.22 TVs whose firmware (or model) changed in the last 14 days and staff have not marked «Ελέγχθηκε»:
 * [{ deviceId, roomCode, from, to, model, at }]. A firmware change already switched every verified capability off
 * (evidence is per firmware); the alert tells staff that it happened (usually an automatic update of the TV).
 */
export async function firmwareChanges(c, owner, now = Date.now()) {
  const rows = (await c.query(
    `SELECT DISTINCT ON (e.device_id) e.device_id,e.detail_json,e.at,r.code AS room_code
       FROM tv_device_events e
       JOIN tv_devices d ON d.owner_id=e.owner_id AND d.device_id=e.device_id AND d.status='ACTIVE'
       LEFT JOIN tv_screens s ON s.owner_id=d.owner_id AND s.id=d.tv_screen_id
       LEFT JOIN rooms r ON r.owner_id=s.owner_id AND r.id=s.room_id
      WHERE e.owner_id=$1 AND e.kind='device.firmware_changed' AND e.at>$2
      ORDER BY e.device_id, e.at DESC`,
    [owner, now - FIRMWARE_ALERT_MS],
  )).rows;
  const out = [];
  for (const r of rows) {
    const acked = (await c.query(`SELECT 1 FROM tv_device_events WHERE owner_id=$1 AND device_id=$2 AND kind='device.firmware_ack' AND at>=$3 LIMIT 1`, [owner, r.device_id, r.at])).rowCount;
    if (acked) continue;
    let x = {}; try { x = JSON.parse(String(r.detail_json)); } catch { /* shown without details */ }
    out.push({ deviceId: String(r.device_id), roomCode: r.room_code ? String(r.room_code) : "—", from: String(x.from ?? ""), to: String(x.to ?? ""), model: String(x.model ?? ""), at: Number(r.at) });
  }
  return out;
}
/** Staff: «Ελέγχθηκε» for the latest firmware change of this TV (closes the alert; capabilities stay as they are). */
export async function ackFirmware(c, { owner, deviceId, by, now = Date.now() }) {
  const id = normalizeDeviceId(deviceId);
  if (!id || !(await firmwareChanges(c, owner, now)).some((x) => x.deviceId === id)) return fail("NOTHING_TO_ACK");
  await event(c, owner, id, "device.firmware_ack", {}, String(by), now);
  return ok();
}

// ───────────── owner 13/12/2026: «Έλεγχος τηλεόρασης» — several trials / confirmations under ONE verification ─────────────
// The route verifies the central administrator once (password + 2FA) and these loop the SAME single-capability functions:
// every gate of startTrial / confirmTest applies to each capability unchanged. A device-wide refusal (not the verified
// owner, TV not active, binding changed, guest in the room) refuses the whole batch.
const DEVICE_WIDE = ["OWNER_VERIFICATION_REQUIRED", "NOT_ACTIVE", "BINDING_CHANGED", "ROOM_OCCUPIED"];
export async function startTrials(c, { owner, deviceId, capabilities = null, by, role = "admin", ownerVerified = false, now = Date.now() }) {
  if (String(role) !== "owner" || ownerVerified !== true) return fail("OWNER_VERIFICATION_REQUIRED");
  const list = capabilities === null ? TRIAL_CAPABILITIES : [...new Set(capabilities.map(String))];
  if (!list.length || list.length > 12) return fail("INVALID_INPUT");
  const results = [];
  for (const capability of list) {
    const r = await startTrial(c, { owner, deviceId, capability, by, role, ownerVerified, now });
    if (!r.ok && DEVICE_WIDE.includes(r.error)) {
      // the same device-wide check comes before any success of startTrial, so nothing can have started yet
      if (results.some((x) => x.ok)) throw new Error("tv2.startTrials: device-wide refusal after a started trial");
      return fail(r.error);
    }
    results.push(r.ok ? { capability, ok: true, mechanism: r.mechanism, until: r.until } : { capability, ok: false, error: r.error });
  }
  const started = results.filter((x) => x.ok).length;
  return started ? ok({ results, started }) : fail(results[0]?.error ?? "INVALID_INPUT", { results });
}
export async function confirmTests(c, { owner, deviceId, capabilities, note = "", by, role = "admin", ownerVerified = false, now = Date.now() }) {
  const list = [...new Set((capabilities ?? []).map(String))];
  if (!list.length || list.length > 12) return fail("INVALID_INPUT");
  const results = [];
  for (const capability of list) {
    const r = await confirmTest(c, { owner, deviceId, capability, note, by, role, ownerVerified, now });
    results.push(r.ok ? { capability, ok: true, id: r.id, approved: r.approved === true, mode: r.mode ?? null } : { capability, ok: false, error: r.error });
  }
  const confirmed = results.filter((x) => x.ok).length;
  return confirmed ? ok({ results, confirmed }) : fail(results[0]?.error ?? "INVALID_INPUT", { results });
}

// ───────────── owner 13/12/2026: AUTOMATIC SELF-CHECK after a firmware / app change ─────────────
// After an OTA or app update the verified capabilities of a TV switch off (evidence is per firmware / app version). The
// server then runs, by itself and at most ONCE per (firmware, app) pair, the read-back checks that need no human eye:
// volume (SET_VOLUME v → back), language (en → el) and the settings lock (MENU_UNLOCK → MENU_LOCK). Only in an EMPTY
// room with a valid binding; the lock is always the LAST step, an automatic re-lock is queued with the unlock, and any
// failure / timeout / guest check-in cancels what is left and locks at once. A passed step is NOT verified by itself:
// it becomes PASS evidence (the same trialProof read-back rules as confirm_test) only when a person confirms it —
// the central administrator after a verification (confirmSelfCheck) or an admin + a second approver. Screen off / on
// (a person must look) and the check-out clearing are never part of it.
export const SELFCHECK_ACTOR = "system:selfcheck";
export const SELFCHECK_CAPS = ["volume_control", "language", "settings_lock"];
export const SELFCHECK_MS = 15 * 60_000;
/** a passed self-check may be confirmed for 24 h (same firmware, app and binding) */
export const SELFCHECK_CONFIRM_MS = 24 * 60 * 60_000;
const SELFCHECK_UNLOCK_RELOCK_MIN = 5;
const SC_BAD = ["FAILED", "TIMEOUT", "UNVERIFIED", "CANCELLED"];
/** step errors that are not the TV failing the check (guest, newer command, the run stopping, the delivery gate) */
// review 13/12/2026: + CAPABILITY_CHANGED (a report changed a permission mid-run: enforceCapabilities ends the steps)
// + CAPABILITY_FAILED / CAPABILITY_REVOKED (a record about ANOTHER TV of the same model ended the steps: enforceProfile)
const SC_NOT_TV = ["ROOM_OCCUPIED", "SUPERSEDED", "SELFCHECK_ABORTED", "CAPABILITY_NOT_VERIFIED", "NOT_DELIVERED", "NO_REPORT", "DEVICE_UNBOUND", "CAPABILITY_CHANGED", "CAPABILITY_FAILED", "CAPABILITY_REVOKED"];
/** review 13/12/2026: the SAME rule as the room card's «retrial» (app/pms/tv/room-status.ts): only a capability the TV
 *  reports that was never proven here, or proven only on another firmware / app version, is (re)checked */
const SC_RETRIAL = /^(δηλώνεται από την TV|επαληθευμένο μόνο σε άλλο firmware|επαληθευμένο με )/;
const SC_DRIFT = /^επαληθευμένο (μόνο σε άλλο firmware|με )/;
const occupied = async (c, owner, roomId) => Boolean((await c.query(`SELECT 1 FROM bookings WHERE owner_id=$1 AND room_id=$2 AND status='checked_in' LIMIT 1`, [owner, roomId])).rowCount);

/**
 * What a self-check of this TV would cover: reported with permission, never proven here or proven only on another
 * firmware / app version (DRIFT). Never a capability with a FAIL / REVOKED record on the CURRENT firmware (e.g. a lock
 * known to be broken — the run would unlock it) and nothing at all without a matched model profile.
 */
async function selfCheckCaps(c, owner, d, eff = null) {
  // (startSelfCheck drops volume itself when it has no reading — unchanged behaviour)
  const out = [];
  for (const x of await selfCheckCoverage(c, owner, d, eff)) {
    if (x.ok) out.push({ capability: x.capability, mechanism: x.mechanism, drift: x.drift });
    else if (x.why === "NO_VOLUME_READING" || x.why === "VOLUME_LIMITS_TOO_NARROW") { const mechanism = await testedMechanism(c, owner, d, x.capability); if (mechanism) out.push({ capability: x.capability, mechanism, drift: SC_DRIFT.test(String((eff ?? await deviceCapabilities(c, owner, d))[x.capability]?.reason ?? "")) }); }
  }
  return out;
}
/**
 * Owner 13/12/2026 («παλι λαθος εχει»): for EVERY self-check capability still to prove, can a run cover it — and if not,
 * why (so the room card never reads «Όλα εντάξει» while one is silently left out).
 * why: NO_PROFILE · FAILED_ON_FIRMWARE · NO_PERMISSION · NOT_RETRIAL (the TV's state is not one a run may re-check) · NOT_REPORTED
 * (the TV does not report it with permission / a known mechanism).
 */
export async function autoCoverage(c, owner, d, eff = null) {
  return (await selfCheckCoverage(c, owner, d, eff)).filter((x) => !x.ok).map(({ capability, why }) => ({ capability, why }));
}
async function selfCheckCoverage(c, owner, d, eff = null) {
  const p = await profileFor(c, owner, d);
  const e = eff ?? await deviceCapabilities(c, owner, d);
  const bad = p ? new Set((await c.query(`SELECT DISTINCT capability FROM tv_capability_evidence WHERE owner_id=$1 AND profile_id=$2 AND build_fingerprint=$3 AND result IN ('FAIL','REVOKED')`,
    [owner, p.id, String(d.build_fingerprint ?? "")])).rows.map((r) => String(r.capability))) : new Set();
  const out = [];
  for (const capability of SELFCHECK_CAPS) {
    const st = e[capability];
    if (!st || st.state === "SUPPORTED_VERIFIED" || st.state === "UNSUPPORTED") continue;
    if (!p) { out.push({ capability, ok: false, why: "NO_PROFILE" }); continue; }
    if (bad.has(capability)) { out.push({ capability, ok: false, why: "FAILED_ON_FIRMWARE" }); continue; }
    if (!SC_RETRIAL.test(String(st.reason ?? ""))) { out.push({ capability, ok: false, why: String(st.reason ?? "").startsWith("λείπει άδεια") ? "NO_PERMISSION" : "NOT_RETRIAL" }); continue; }
    const mechanism = await testedMechanism(c, owner, d, capability);
    if (!mechanism) { out.push({ capability, ok: false, why: "NOT_REPORTED" }); continue; }
    // re-review 13/12/2026: a lock check that would pass but could never be confirmed (confirmSelfCheck demands the
    // all-users read-back of app ≥ 27) — never run it: «χρειάζεται νεότερη εφαρμογή»
    if (capability === "settings_lock" && !(Number(d.app_version) >= SETTINGS_LOCK_ALL_USERS_MIN_VERSION)) { out.push({ capability, ok: false, why: "APP_TOO_OLD" }); continue; }
    // the volume steps need the volume the TV reported and room limits that leave room to change (startSelfCheck)
    if (capability === "volume_control") {
      const s = d.tv_screen_id ? await screenRow(c, owner, d.tv_screen_id) : null;
      const v0 = s?.volume_percent === null || s?.volume_percent === undefined ? null : Number(s.volume_percent);
      const policy = s ? soundPolicyFromRow((await c.query(`SELECT to_jsonb(p) AS j FROM tv_sound_policies p WHERE owner_id=$1 AND room_id=$2`, [owner, s.room_id])).rows[0]?.j) : null;
      if (v0 === null) { out.push({ capability, ok: false, why: "NO_VOLUME_READING" }); continue; }
      // the room's own limits (owner setting) leave no change to test — the owner widens them, not a technician
      if (selfCheckVolumes(v0, policy) === null) { out.push({ capability, ok: false, why: "VOLUME_LIMITS_TOO_NARROW" }); continue; }
    }
    out.push({ capability, ok: true, mechanism, drift: SC_DRIFT.test(String(st.reason ?? "")) });
  }
  return out;
}
/** an unlock window is open in the room (the TV reports UNLOCKED, or a re-lock is still waiting) */
async function unlockWindow(c, owner, roomId, s = null) {
  if (s && String(s.menu_lock_state ?? "") === "UNLOCKED") return true;
  return Boolean((await c.query(`SELECT 1 FROM tv_screen_commands WHERE owner_id=$1 AND room_id=$2 AND source='relock' AND status='PENDING' LIMIT 1`, [owner, roomId])).rowCount);
}
async function selfCheckRuns(c, owner, deviceId, limit = 1) {
  return (await c.query(`SELECT id,detail_json,at,by_user FROM tv_device_events WHERE owner_id=$1 AND device_id=$2 AND kind='selfcheck.run' ORDER BY id DESC LIMIT $3`, [owner, deviceId, limit])).rows
    .map((r) => ({ id: Number(r.id), at: Number(r.at), by: r.by_user ? String(r.by_user) : null, ...safeJsonParse(r.detail_json) }));
}
async function selfCheckResult(c, owner, deviceId, runId) {
  const r = (await c.query(`SELECT detail_json,at FROM tv_device_events WHERE owner_id=$1 AND device_id=$2 AND kind='selfcheck.result' AND (detail_json::jsonb->>'run')=$3 ORDER BY id DESC LIMIT 1`, [owner, deviceId, String(runId)])).rows[0];
  return r ? { at: Number(r.at), ...safeJsonParse(r.detail_json) } : null;
}
async function selfCheckConfirmed(c, owner, deviceId, runId) {
  return Boolean((await c.query(`SELECT 1 FROM tv_device_events WHERE owner_id=$1 AND device_id=$2 AND kind='selfcheck.confirmed' AND (detail_json::jsonb->>'run')=$3 LIMIT 1`, [owner, deviceId, String(runId)])).rowCount);
}
/** The running self-check of this TV (no result yet), or null. */
async function runningSelfCheck(c, owner, deviceId) {
  const run = (await selfCheckRuns(c, owner, deviceId))[0];
  if (!run || (await selfCheckResult(c, owner, deviceId, run.id))) return null;
  return run;
}
async function insertCommand(c, owner, roomId, command, value, now, source = "selfcheck", notBefore = null, ttl = SELFCHECK_MS) {
  return Number((await c.query(
    `INSERT INTO tv_screen_commands(owner_id,room_id,command,source,status,created_by,created_at,expires_at,value,not_before) VALUES($1,$2,$3,$4,'PENDING',NULL,$5,$6,$7,$8) RETURNING id`,
    [owner, roomId, command, source, now, (notBefore ?? now) + ttl, value, notBefore])).rows[0].id);
}

/**
 * Start a self-check of ONE TV. auto (default): only after a DRIFT and never twice for the same firmware + app.
 * manual («Ξανά έλεγχος», staff with integrations.write): any time no run is going on. Both: an active TV in an EMPTY
 * room with a valid binding, and only the capabilities above.
 */
export async function startSelfCheck(c, { owner, deviceId, by = SELFCHECK_ACTOR, manual = false, role = null, stepUpVerified = false, now = Date.now() }) {
  // review 13/12/2026: a manual run only by the owner / an admin (the route checks the role too)
  if (manual && !["owner", "admin"].includes(String(role))) return fail("OWNER_ADMIN_ONLY");
  // the cheap checks first, without a row lock (this runs on every TV check): no re-run loop — at most ONCE per
  // (firmware, app) pair automatically
  const d0 = await deviceRow(c, owner, deviceId);
  if (!d0 || d0.status !== "ACTIVE" || !d0.tv_screen_id) return fail("NOT_ACTIVE");
  if (!manual) {
    const ran = (await c.query(`SELECT 1 FROM tv_device_events WHERE owner_id=$1 AND device_id=$2 AND kind='selfcheck.run' AND (detail_json::jsonb->>'firmware')=$3 AND (detail_json::jsonb->>'app')=$4 LIMIT 1`,
      [owner, deviceId, String(d0.build_fingerprint), String(d0.app_version ?? "")])).rowCount;
    if (ran) return fail("ALREADY_RAN");
  }
  const d = await deviceRow(c, owner, deviceId, true);
  if (!d || d.status !== "ACTIVE" || !d.tv_screen_id) return fail("NOT_ACTIVE");
  if (String(d.build_fingerprint) !== String(d0.build_fingerprint) || String(d.app_version ?? "") !== String(d0.app_version ?? "")) return fail("CHANGED");
  const s = await screenRow(c, owner, d.tv_screen_id);
  if (!s || s.install_id !== boundId(deviceId) || Number(s.binding_version) !== Number(d.binding_version)) return fail("BINDING_CHANGED");
  if (await occupied(c, owner, s.room_id)) return fail("ROOM_OCCUPIED");
  if (await runningSelfCheck(c, owner, deviceId)) return fail("SELFCHECK_RUNNING");
  // never during an emergency / maintenance unlock (its re-lock would be cut short or the run would end it)
  if (await unlockWindow(c, owner, s.room_id, s)) return fail("TV_UNLOCKED");
  const eff = await deviceCapabilities(c, owner, d);
  if (!manual && !SELFCHECK_CAPS.some((k) => eff[k] && eff[k].state !== "SUPPORTED_VERIFIED" && SC_DRIFT.test(String(eff[k].reason ?? "")))) return fail("NOT_NEEDED");
  let caps = await selfCheckCaps(c, owner, d, eff);
  if (!manual && !caps.some((x) => x.drift)) return fail("NOT_NEEDED");
  const v0 = s.volume_percent === null || s.volume_percent === undefined ? null : Number(s.volume_percent);
  // owner 13/12/2026: both volume steps stay inside the room's enforced limits [min, max] (row read whole: works
  // before and after the min_volume column exists); limits that leave no change → the volume is not checked
  const policy = soundPolicyFromRow((await c.query(`SELECT to_jsonb(p) AS j FROM tv_sound_policies p WHERE owner_id=$1 AND room_id=$2`, [owner, s.room_id])).rows[0]?.j);
  const volSteps = v0 === null ? null : selfCheckVolumes(v0, policy);
  if (volSteps === null) caps = caps.filter((x) => x.capability !== "volume_control");   // «back» needs the volume it had
  if (!caps.length) return fail("NOTHING_TO_CHECK");
  // a manual run that unlocks the TV (settings_lock) needs a fresh password + 2FA of the person starting it
  if (manual && caps.some((x) => x.capability === "settings_lock") && stepUpVerified !== true) return fail("STEP_UP_REQUIRED", { needsStepUp: true });
  // order: volume, language, then the lock pair LAST — the TV always ends LOCKED
  const plan = [];
  const has = (k) => caps.some((x) => x.capability === k);
  if (has("volume_control") && volSteps) plan.push(["volume_control", "SET_VOLUME", volSteps[0]], ["volume_control", "SET_VOLUME", volSteps[1]]);
  // owner 15/12/2026: an empty room's TV is in English → Ελληνικά first, English LAST (the TV ends as an empty room)
  if (has("language")) plan.push(["language", "SET_LANGUAGE", LANGUAGE_VALUES.el], ["language", "SET_LANGUAGE", LANGUAGE_VALUES[HOTEL_TV_LANGUAGE]]);
  if (has("settings_lock")) plan.push(["settings_lock", "MENU_UNLOCK", SELFCHECK_UNLOCK_RELOCK_MIN], ["settings_lock", "MENU_LOCK", null]);
  else if ((reportedOf(d, "settings_lock")?.mechanisms ?? []).includes("menulock")) plan.push([null, "MENU_LOCK", null]);
  const steps = [];
  for (const [capability, command, value] of plan) steps.push({ capability, command, value, id: await insertCommand(c, owner, s.room_id, command, value, now) });
  // the existing automatic re-lock, queued with the unlock: whatever happens, the TV locks again at the run's end
  const relock = has("settings_lock") ? await insertCommand(c, owner, s.room_id, "MENU_LOCK", null, now, "relock", now + SELFCHECK_MS, RELOCK_TTL_MS) : null;
  const detail = { firmware: String(d.build_fingerprint), app: String(d.app_version ?? ""), screenId: Number(d.tv_screen_id), binding: Number(d.binding_version), roomId: Number(s.room_id), caps: caps.map(({ capability, mechanism }) => ({ capability, mechanism })), steps, relock, start: now, deadline: now + SELFCHECK_MS, manual: manual === true };
  await event(c, owner, deviceId, "selfcheck.run", detail, String(by), now);
  const run = (await selfCheckRuns(c, owner, deviceId))[0];
  return ok({ runId: run.id, steps: steps.length, caps: detail.caps.map((x) => x.capability) });
}

/** The command ids the delivery gate lets through for this TV now: the steps of its running self-check (same room, binding, firmware; empty room). */
export async function selfCheckCommandIds(c, owner, d, now = Date.now()) {
  if (!d || d.status !== "ACTIVE") return new Set();
  const run = await runningSelfCheck(c, owner, String(d.device_id));
  if (!run || !(Number(run.deadline) > now) || String(run.firmware) !== String(d.build_fingerprint) || Number(run.screenId) !== Number(d.tv_screen_id) || Number(run.binding) !== Number(d.binding_version)) return new Set();
  if (await occupied(c, owner, run.roomId)) return new Set();
  return new Set((run.steps ?? []).map((x) => Number(x.id)));
}

/**
 * Advance this TV's self-check (called on every TV check and when staff load the page). A run ends PASSED (every step's
 * read-back matched), FAILED (a read-back did not match) or ABORTED (a step failed / timed out / was cancelled, a guest
 * checked in, the TV changed firmware / room / binding, or the 15′ ran out) — on any ABORT whatever is left is cancelled
 * and a MENU_LOCK is queued at once. With no run going on it starts the automatic one when it is due.
 * → { started?: runId, finished?: { run, status, passed, failed, reason } } (for the audit, actor system:selfcheck)
 */
export async function selfCheckTick(c, { owner, deviceId, now = Date.now() }) {
  if (!(await runningSelfCheck(c, owner, deviceId))) {
    // nothing running: the automatic start does its cheap checks before it locks anything
    const st = await startSelfCheck(c, { owner, deviceId, now });
    return st.ok ? { started: st.runId } : {};
  }
  const d = await deviceRow(c, owner, deviceId, true);
  const run = await runningSelfCheck(c, owner, deviceId);
  if (!run) return {};
  const ids = (run.steps ?? []).map((x) => Number(x.id));
  const rows = (await c.query(`SELECT id,command,status,value,result_text,result_volume,finished_at,error FROM tv_screen_commands WHERE owner_id=$1 AND id = ANY($2::bigint[]) ORDER BY id`, [owner, ids])).rows;
  const byId = new Map(rows.map((r) => [Number(r.id), r]));
  const stepRows = (run.steps ?? []).map((x) => ({ ...x, row: byId.get(Number(x.id)) ?? null }));
  let reason = null;
  if (!d || d.status !== "ACTIVE" || String(d.build_fingerprint) !== String(run.firmware) || String(d.app_version ?? "") !== String(run.app ?? "") || Number(d.tv_screen_id) !== Number(run.screenId) || Number(d.binding_version) !== Number(run.binding)) reason = "DEVICE_CHANGED";
  else if (await occupied(c, owner, run.roomId)) reason = "ROOM_OCCUPIED";
  else if (stepRows.some((x) => !x.row || SC_BAD.includes(String(x.row.status)))) reason = stepRows.some((x) => x.row && ["TIMEOUT", "UNVERIFIED"].includes(String(x.row.status))) ? "TIMEOUT" : "STEP_FAILED";
  else if (!(Number(run.deadline) > now) && stepRows.some((x) => ["PENDING", "DELIVERED"].includes(String(x.row.status)))) reason = "TIMEOUT";
  const done = !reason && stepRows.every((x) => String(x.row.status) === "EXECUTED");
  if (!reason && !done) return { running: run.id };
  // per capability: the same read-back rules as confirm_test (trialProof), on EXECUTED steps of this run only
  const passed = [], failed = [];
  for (const { capability } of run.caps ?? []) {
    const mine = stepRows.filter((x) => x.capability === capability);
    const executed = mine.filter((x) => x.row && String(x.row.status) === "EXECUTED").map((x) => x.row);
    const complete = executed.length === mine.length;
    // the TV itself refused a step (not a guest / the gate / the run stopping) → a real failure, checked FIRST
    const tvFailed = mine.some((x) => x.row && String(x.row.status) === "FAILED" && !SC_NOT_TV.includes(String(x.row.error ?? "")));
    // review 13/12/2026 (112, re-review): the language pair may prove itself with its LAST step alone — the empty-room
    // language (English since 15/12/2026) read back as a real change — when the result of the first step was lost. Never
    // the first step alone: the TV could be left in it. Never when the TV refused a step.
    const lastRows = executed.filter((r) => String(r.command) === "SET_LANGUAGE" && Number(r.value) === LANGUAGE_VALUES[HOTEL_TV_LANGUAGE]);
    const elOnly = capability === "language" && !tvFailed && lastRows.length > 0 && trialProof(capability, lastRows);
    if (!tvFailed && ((complete && trialProof(capability, executed)) || elOnly)) passed.push(capability);
    // a read-back that did not match (or the TV itself refused the step) → «Χρειάζεται τεχνικό»; a step that never ran
    // (cancelled, timed out, refused because of a guest / the gate) is not a failure of the TV, only an incomplete run
    else if (complete || tvFailed) failed.push(capability);
  }
  let lockId = null;
  if (reason) {
    // stop at once: cancel what has not run yet (a lock is never cancelled) and lock
    await c.query(`UPDATE tv_screen_commands SET status='CANCELLED',error='SELFCHECK_ABORTED',finished_at=$3 WHERE owner_id=$1 AND id = ANY($2::bigint[]) AND status='PENDING' AND command<>'MENU_LOCK'`, [owner, ids, now]);
    // review 13/12/2026: the lock goes to the room the TV is in NOW (a TV moved / re-bound mid-run is locked there)
    const here = d && d.status === "ACTIVE" && d.tv_screen_id ? await screenRow(c, owner, d.tv_screen_id) : null;
    if (here && here.install_id === boundId(deviceId)) lockId = await insertCommand(c, owner, here.room_id, "MENU_LOCK", null, now, "selfcheck", null, RELOCK_TTL_MS);
  }
  const lastLock = [...stepRows].reverse().find((x) => x.command === "MENU_LOCK");
  const status = failed.length ? "FAILED" : reason ? "ABORTED" : "PASSED";
  const unlocked = stepRows.some((x) => x.command === "MENU_UNLOCK" && String(x.row?.status) === "EXECUTED");
  const result = { run: run.id, status, passed, failed, reason, lockId, unlocked, lockedAtEnd: !reason && Boolean(lastLock && String(lastLock.row?.status) === "EXECUTED") };
  // locked as planned: its own waiting re-lock is not needed any more (it would block the next run for 15′)
  // review 13/12/2026: also when the run stopped before anything was unlocked (its relock would block «Ξανά έλεγχος» / move for 15′)
  const unlockInFlight = stepRows.some((x) => x.command === "MENU_UNLOCK" && ["EXECUTED", "DELIVERED"].includes(String(x.row?.status)));
  // review 13/12/2026 (112): the run's own lock step ran AFTER its unlock — the TV is locked even if the run stopped later
  // on another step (language); a waiting relock would refuse «Ξανά έλεγχος» (TV_UNLOCKED) for 15′ for nothing
  const unlockStep = stepRows.find((x) => x.command === "MENU_UNLOCK");
  const lockedAfterUnlock = Boolean(unlockStep && lastLock && String(lastLock.row?.status) === "EXECUTED" && Number(lastLock.id) > Number(unlockStep.id));
  if ((result.lockedAtEnd || lockedAfterUnlock || (reason && !unlockInFlight)) && run.relock) await c.query(`UPDATE tv_screen_commands SET status='CANCELLED',error='SUPERSEDED',finished_at=$3 WHERE owner_id=$1 AND id=$2 AND status='PENDING'`, [owner, Number(run.relock), now]);
  await event(c, owner, deviceId, "selfcheck.result", result, SELFCHECK_ACTOR, now);
  // the TV was unlocked by the run and its last lock was not confirmed → the owner is told at once
  // (re-review: not when the run's own lock step ran after its unlock — the TV is verifiably locked)
  if (unlocked && result.lockedAtEnd !== true && !lockedAfterUnlock) {
    const code = String((await c.query(`SELECT code FROM rooms WHERE owner_id=$1 AND id=$2`, [owner, Number(run.roomId)])).rows[0]?.code ?? "");
    await c.query(`INSERT INTO pms_notifications(owner_id,kind,title_el,title_en,link,created_at) VALUES($1,'system',$2,$3,'/pms/tv',$4)`,
      [owner, `⚠ Τηλεόραση ${code}: ο αυτόματος έλεγχος σταμάτησε μετά το ξεκλείδωμα — στάλθηκε κλείδωμα, ελέγξτε ότι κλείδωσε`, `⚠ TV ${code}: the automatic check stopped after unlocking — a lock was sent, check that it locked`, now]);
  }
  return { finished: result };
}

/** What the room card shows: the latest self-check of this TV. */
export async function selfCheckStatus(c, owner, d, now = Date.now()) {
  if (!d) return null;
  const run = (await selfCheckRuns(c, owner, String(d.device_id)))[0];
  if (!run) return null;
  const res = await selfCheckResult(c, owner, String(d.device_id), run.id);
  const confirmed = res ? await selfCheckConfirmed(c, owner, String(d.device_id), run.id) : false;
  const stale = String(run.firmware) !== String(d.build_fingerprint) || String(run.app) !== String(d.app_version ?? "") || Number(run.binding) !== Number(d.binding_version) || now - Number(res?.at ?? run.at) > SELFCHECK_CONFIRM_MS;
  // owner 13/12/2026: what a finished run left out, and why — a step that never ran / was refused (incomplete), and a
  // capability the run could not cover at all (uncovered) — the card says it instead of «Όλα εντάξει»
  const caps = (run.caps ?? []).map((x) => x.capability);
  const incomplete = [];
  if (res) {
    const left = caps.filter((k) => !(res.passed ?? []).includes(k) && !(res.failed ?? []).includes(k));
    const ids = (run.steps ?? []).filter((x) => left.includes(x.capability)).map((x) => Number(x.id));
    const rows = ids.length ? new Map((await c.query(`SELECT id,status,error FROM tv_screen_commands WHERE owner_id=$1 AND id = ANY($2::bigint[])`, [owner, ids])).rows.map((r) => [Number(r.id), r])) : new Map();
    for (const k of left) {
      const step = (run.steps ?? []).filter((x) => x.capability === k).map((x) => rows.get(Number(x.id))).find((r) => !r || String(r.status) !== "EXECUTED");
      incomplete.push({ capability: k, status: step ? String(step.status) : "MISSING", error: step?.error ? String(step.error) : null });
    }
  }
  // a capability left incomplete by the last runs in a row (same firmware + app) → after 2 the card asks a technician
  const repeatIncomplete = {};
  // …and the reason of the latest COUNTED run (a later guest stop is not the reason the TV did not finish)
  const repeatWhy = {};
  if (res && incomplete.length) {
    const runs = await selfCheckRuns(c, owner, String(d.device_id), 5);
    for (const { capability } of incomplete) {
      let n = 0;
      for (const r of runs) {
        if (String(r.firmware) !== String(run.firmware) || String(r.app) !== String(run.app) || !(r.caps ?? []).some((x) => x.capability === capability)) break;
        const rr = await selfCheckResult(c, owner, String(d.device_id), r.id);
        if (!rr || (rr.passed ?? []).includes(capability) || (rr.failed ?? []).includes(capability)) break;
        // a guest checking in stopped it — not the TV: neither counted nor breaking the chain
        if (rr.reason === "ROOM_OCCUPIED") continue;
        n++;
        if (n === 1) {
          const sid = (r.steps ?? []).filter((x) => x.capability === capability).map((x) => Number(x.id));
          const srows = sid.length ? (await c.query(`SELECT id,status,error FROM tv_screen_commands WHERE owner_id=$1 AND id = ANY($2::bigint[]) ORDER BY id`, [owner, sid])).rows : [];
          const step = srows.find((x) => String(x.status) !== "EXECUTED");
          repeatWhy[capability] = { status: step ? String(step.status) : "MISSING", error: step?.error ? String(step.error) : null };
        }
      }
      repeatIncomplete[capability] = n;
    }
  }
  return { runId: run.id, at: run.at, manual: run.manual === true, caps, status: res ? res.status : "RUNNING", passed: res?.passed ?? [], failed: res?.failed ?? [], reason: res?.reason ?? null, finishedAt: res?.at ?? null, confirmed, stale, incomplete, repeatIncomplete, repeatWhy };
}

/**
 * A person confirms the passed steps of the latest self-check: each one is re-proven from the TV's own read-back
 * (trialProof on that run's EXECUTED commands) and recorded as a measured PASS. Approved at once only for the central
 * administrator after a verification (owner_verified, as confirm_test); anyone else's record waits for a second admin.
 */
export async function confirmSelfCheck(c, { owner, deviceId, by, role = "admin", ownerVerified = false, now = Date.now() }) {
  const d = await deviceRow(c, owner, deviceId, true);
  if (!d || d.status !== "ACTIVE" || !d.tv_screen_id) return fail("NOT_ACTIVE");
  const run = (await selfCheckRuns(c, owner, deviceId))[0];
  const res = run ? await selfCheckResult(c, owner, deviceId, run.id) : null;
  if (!run || !res || !(res.passed ?? []).length) return fail("NO_SELFCHECK_RESULT");
  if (await selfCheckConfirmed(c, owner, deviceId, run.id)) return fail("ALREADY_CONFIRMED");
  if (String(run.firmware) !== String(d.build_fingerprint) || String(run.app) !== String(d.app_version ?? "") || Number(run.screenId) !== Number(d.tv_screen_id) || Number(run.binding) !== Number(d.binding_version) || now - Number(res.at) > SELFCHECK_CONFIRM_MS) return fail("SELFCHECK_STALE");
  const s = await screenRow(c, owner, d.tv_screen_id);
  if (!s || s.install_id !== boundId(deviceId) || Number(s.binding_version) !== Number(d.binding_version)) return fail("BINDING_CHANGED");
  const p = await profileFor(c, owner, d);
  if (!p) return fail("NO_PROFILE");
  const ids = (run.steps ?? []).map((x) => Number(x.id));
  const rows = (await c.query(`SELECT id,command,status,value,result_text,result_volume,finished_at FROM tv_screen_commands WHERE owner_id=$1 AND id = ANY($2::bigint[]) AND status='EXECUTED' ORDER BY id`, [owner, ids])).rows;
  const results = [];
  for (const capability of res.passed) {
    const was = (run.caps ?? []).find((x) => x.capability === capability);
    const mechanism = await testedMechanism(c, owner, d, capability);
    if (!was || !mechanism || mechanism !== was.mechanism) { results.push({ capability, ok: false, error: "NOT_REPORTED" }); continue; }
    if ((await deviceCapabilities(c, owner, d))[capability]?.state === "SUPPORTED_VERIFIED") { results.push({ capability, ok: false, error: "ALREADY_VERIFIED" }); continue; }
    const mineIds = new Set((run.steps ?? []).filter((x) => x.capability === capability).map((x) => Number(x.id)));
    const mine = rows.filter((r) => mineIds.has(Number(r.id)) && TRIAL_COMMANDS[capability].includes(String(r.command)));
    if (!trialProof(capability, mine)) { results.push({ capability, ok: false, error: "NO_EXECUTED_COMMAND" }); continue; }
    if (capability === "settings_lock" && !(Number(d.app_version) >= SETTINGS_LOCK_ALL_USERS_MIN_VERSION)) { results.push({ capability, ok: false, error: "ALL_USERS_CHECK_REQUIRED" }); continue; }
    const proof = { kind: "selfcheck", run: run.id, trialStart: Number(run.start), room: s.room_code ?? null, commands: mine.map((r) => ({ id: Number(r.id), command: String(r.command), finishedAt: num(r.finished_at), result: String(r.result_text ?? "").slice(0, 300), volume: num(r.result_volume) })) };
    const rec = await recordEvidence(c, { owner, profileId: Number(p.id), capability, mechanism, buildFingerprint: String(d.build_fingerprint), result: "PASS", method: "physical_test", evidence: { deviceId, note: `automatic self-check #${run.id}`, appVersion: d.app_version, firmware: String(d.build_fingerprint), model: `${d.manufacturer} ${d.model}`, proof }, deviceId, by, now, measured: true });
    if (!rec.ok) { results.push({ capability, ok: false, error: rec.error }); continue; }
    if (String(role) === "owner" && ownerVerified === true) {
      const ap = await approveEvidence(c, { owner, id: rec.id, by, role, ownerVerified: true, now });
      results.push(ap.ok ? { capability, ok: true, id: rec.id, approved: true, mode: "owner_verified" } : { capability, ok: false, error: ap.error });
    } else results.push({ capability, ok: true, id: rec.id, approved: false, mode: null });
  }
  const confirmed = results.filter((x) => x.ok).length;
  if (!confirmed) return fail(results[0]?.error ?? "NO_SELFCHECK_RESULT", { results });
  await event(c, owner, deviceId, "selfcheck.confirmed", { run: run.id, results }, String(by), now);
  return ok({ results, confirmed, run: run.id });
}

// ───────────── owner 13/12/2026: EMERGENCY UNLOCK — always possible for the owner, never evidence ─────────────
// The central administrator only, after password + 2FA (the route), with a written reason; 3 per room per 24 h. It does
// not depend on any capability state (unverified, DRIFT, no trial, any firmware): only a valid binding of the room's
// v207 TV and the TV online. A guest in the room is a warning the owner confirms, not a block. MENU_UNLOCK (the TV
// also relocks by itself after 15′) + the usual scheduled re-lock 15′ later. It never verifies anything and is never
// counted as test evidence (confirmTest ignores source 'emergency'; a self-check counts only its own steps).
export const EMERGENCY_UNLOCK_MS = 15 * 60_000;
export const EMERGENCY_PER_DAY = 3;
export const EMERGENCY_ONLINE_MS = 90_000;
/**
 * The checks of an emergency unlock that need neither the owner's step-up nor a lock (no TV with a tv2 identity, binding
 * changed, TV offline, the daily limit) — the route runs them BEFORE verifyStepUp (3rd independent review 14/12/2026,
 * finding 7: a refusal after the step-up burned the one-time 2FA code). Read-only; emergencyUnlock runs them again,
 * locked, inside its transaction. ok({ screen, device }) or fail(code).
 */
async function emergencyChecks(c, { owner, roomId, now = Date.now(), lock = false }) {
  const s = (await c.query(`SELECT s.*,r.code AS room_code FROM tv_screens s JOIN rooms r ON r.id=s.room_id AND r.owner_id=s.owner_id WHERE s.owner_id=$1 AND s.room_id=$2 AND s.active=1 ORDER BY s.id LIMIT 1${lock ? " FOR UPDATE OF s" : ""}`, [owner, roomId])).rows[0];
  if (!s || !String(s.install_id ?? "").startsWith(TV2_PREFIX)) return fail("NO_SCREEN");
  const d = await deviceRow(c, owner, String(s.install_id).slice(TV2_PREFIX.length));
  if (!d || d.status !== "ACTIVE" || Number(d.tv_screen_id) !== Number(s.id) || Number(s.binding_version) !== Number(d.binding_version)) return fail("BINDING_CHANGED");
  if (!(s.screen_seen_at !== null && now - Number(s.screen_seen_at) <= EMERGENCY_ONLINE_MS)) return fail("TV_OFFLINE");
  const used = Number((await c.query(`SELECT count(*)::int AS n FROM tv_screen_commands WHERE owner_id=$1 AND room_id=$2 AND source='emergency' AND command='MENU_UNLOCK' AND status<>'CANCELLED' AND created_at>$3`, [owner, roomId, now - 86_400_000])).rows[0]?.n ?? 0);
  if (used >= EMERGENCY_PER_DAY) return fail("EMERGENCY_LIMIT");
  return ok({ screen: s, device: d });
}
/** The route's pre-check before the step-up (see emergencyChecks). */
export async function emergencyUnlockPreflight(c, { owner, roomId, now = Date.now() }) {
  const r = await emergencyChecks(c, { owner, roomId, now });
  return r.ok ? ok({}) : r;
}
export async function emergencyUnlock(c, { owner, roomId, reason, by, role = "admin", ownerVerified = false, confirmOccupied = false, now = Date.now() }) {
  if (String(role) !== "owner" || ownerVerified !== true) return fail("OWNER_VERIFICATION_REQUIRED");
  const why = String(reason ?? "").trim();
  if (why.length < 5) return fail("REASON_REQUIRED");
  const chk = await emergencyChecks(c, { owner, roomId, now, lock: true });
  if (!chk.ok) return chk;
  const s = chk.screen, d = chk.device;
  const guest = await occupied(c, owner, roomId);
  if (guest && confirmOccupied !== true) return fail("ROOM_OCCUPIED_CONFIRM", { occupied: true });
  // a newer unlock replaces any scheduled re-lock; the new one comes 15′ from now
  await c.query(`UPDATE tv_screen_commands SET status='CANCELLED',error='SUPERSEDED',finished_at=$3 WHERE owner_id=$1 AND room_id=$2 AND status='PENDING' AND source='relock'`, [owner, roomId, now]);
  const unlockId = await insertCommand(c, owner, roomId, "MENU_UNLOCK", Math.round(EMERGENCY_UNLOCK_MS / 60_000), now, "emergency", null, 5 * 60_000);
  const relockAt = now + EMERGENCY_UNLOCK_MS;
  const relockId = await insertCommand(c, owner, roomId, "MENU_LOCK", null, now, "relock", relockAt, RELOCK_TTL_MS);
  await c.query(`UPDATE tv_screen_commands SET created_by=$2 WHERE id = ANY($1::bigint[])`, [[unlockId, relockId], Number(by) || null]);
  await event(c, owner, String(d.device_id), "emergency.unlock", { reason: why.slice(0, 300), roomId: Number(roomId), occupied: guest, unlockId, relockId, relockAt }, String(by), now);
  return ok({ unlockId, relockId, relockAt, occupied: guest, room: String(s.room_code ?? "") });
}
/** «Κλείδωμα τώρα» after an emergency unlock: an immediate MENU_LOCK (locking only restores protection). */
export async function emergencyLock(c, { owner, roomId, by, now = Date.now() }) {
  const s = (await c.query(`SELECT id FROM tv_screens WHERE owner_id=$1 AND room_id=$2 AND active=1 LIMIT 1`, [owner, roomId])).rows[0];
  if (!s) return fail("NO_SCREEN");
  const id = await insertCommand(c, owner, roomId, "MENU_LOCK", null, now, "emergency", null, RELOCK_TTL_MS);
  await c.query(`UPDATE tv_screen_commands SET created_by=$2 WHERE id=$1`, [id, Number(by) || null]);
  return ok({ id });
}
