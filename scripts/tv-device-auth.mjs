// v206 (security decision): TV-device credentials, on top of the existing installation identity — not a second
// authentication system.
//
// • Device key: Corali TV ≥ 1.21 creates a random 256-bit key ONCE in its private storage, next to its installation
//   id. It is sent only in a request header over HTTPS (never in a URL, a page, a log or JavaScript). The PMS keeps
//   only its SHA-256 on the installation's record, fixed at first sight (setup code / first check) and never
//   changed: a copied installation id without the key is a different, unauthenticated client.
// • Device session: the app (native code) exchanges its key for a short-lived session (24 h) bound to the room's
//   screen, the verified installation and the current binding version; it puts the session into its own WebView as
//   an HttpOnly, Secure, SameSite=Strict cookie. The welcome page and its actions (messages read, requests, assistant,
//   «is everything all right», message photos, online status) need that session once the room has a verified TV.
//   A copied room link alone gets nothing of the room. A new binding (reassignment, staff approval / release)
//   invalidates every session of the room at once.
// • A room WITHOUT a verified installation (Corali TV ≤ 1.20, not enrolled yet): the old app sends no credential, so
//   (red team P1) its WebView is paired once by staff instead — a random HttpOnly cookie, a 6-digit code shown on the
//   TV screen and typed by staff in PMS → Corali TV. Only the approved cookie gets the room's data (mode «legacy»);
//   any other request with the link gets nothing of the room (mode «unpaired»). Such rooms never clear or turn READY
//   automatically.
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";

export const DEVICE_SESSION_MS = 24 * 3_600_000;
export const DEVICE_COOKIE = "corali_tv_device";
export const LEGACY_COOKIE = "corali_tv_legacy";
/** A pairing request is offered to staff while its screen keeps asking (the TV page polls every minute). */
export const LEGACY_PENDING_MS = 2 * 3_600_000;
/** At most this many waiting requests per room; the one not seen for the longest goes first. */
export const LEGACY_MAX_PENDING = 6;
/** Browsers keep a cookie at most 400 days; the TV's cookie is renewed on every approved request. */
export const LEGACY_COOKIE_MAX_AGE_S = 400 * 86_400;
const MAX_SESSIONS_PER_SCREEN = 4;
const sha = (v) => createHash("sha256").update(v).digest("hex");

/** A device key as the app sends it: 64 lowercase hex characters (256 bits), or null. */
export function normalizeDeviceKey(v) {
  return typeof v === "string" && /^[0-9a-f]{64}$/.test(v) ? v : null;
}
export const deviceKeyHash = (key) => sha(`corali-tv-device:${key}`);

/** Constant-time comparison of a presented key with the stored hash. */
export function deviceKeyMatches(storedHash, key) {
  if (typeof storedHash !== "string" || storedHash.length !== 64 || !normalizeDeviceKey(key)) return false;
  return timingSafeEqual(Buffer.from(storedHash, "hex"), Buffer.from(deviceKeyHash(key), "hex"));
}

/** The legacy pairing value from a Cookie header, or null. */
export function legacyFromCookie(header) {
  const m = /(?:^|;\s*)corali_tv_legacy=([0-9a-f]{64})(?:;|$)/.exec(String(header ?? ""));
  return m ? m[1] : null;
}

/** The Set-Cookie value for the legacy pairing cookie (Secure on HTTPS only — the local test server is plain HTTP). */
export function legacyCookieHeader(value, secure) {
  return `${LEGACY_COOKIE}=${value}; Path=/; Max-Age=${LEGACY_COOKIE_MAX_AGE_S}; HttpOnly; SameSite=Strict${secure ? "; Secure" : ""}`;
}

/** The device session value from a Cookie header, or null. */
export function sessionFromCookie(header) {
  const m = /(?:^|;\s*)corali_tv_device=([0-9a-f]{64})(?:;|$)/.exec(String(header ?? ""));
  return m ? m[1] : null;
}

/**
 * Exchange the device key for a session. identity: checkIdentity(…) of this request (it verified the key) — only
 * the room's own installation (VERIFIED, or STALE_BINDING: the same installation, binding about to sync).
 * Returns { ok, session?, expiresAt?, error? }.
 */
export async function createDeviceSession(client, { owner, identity, now = Date.now() }) {
  if (!identity || !(identity.state === "VERIFIED" || identity.state === "STALE_BINDING") || !identity.screenId || !identity.installId) return { ok: false, error: "NOT_VERIFIED" };
  const session = randomBytes(32).toString("hex");
  const expiresAt = now + DEVICE_SESSION_MS;
  await client.query(`DELETE FROM tv_device_sessions WHERE owner_id=$1 AND tv_screen_id=$2 AND (expires_at<=$3 OR install_id<>$4 OR binding_version<>$5)`, [owner, identity.screenId, now, identity.installId, identity.binding]);
  await client.query(
    `INSERT INTO tv_device_sessions(id_hash,owner_id,tv_screen_id,install_id,binding_version,created_at,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7)`,
    [sha(session), owner, identity.screenId, identity.installId, identity.binding, now, expiresAt],
  );
  // A few at a time (a refresh before the old one expires); the oldest go first.
  await client.query(
    `DELETE FROM tv_device_sessions WHERE owner_id=$1 AND tv_screen_id=$2 AND id_hash NOT IN (SELECT id_hash FROM tv_device_sessions WHERE owner_id=$1 AND tv_screen_id=$2 ORDER BY created_at DESC LIMIT ${MAX_SESSIONS_PER_SCREEN})`,
    [owner, identity.screenId],
  );
  return { ok: true, session, expiresAt };
}

/**
 * What a request with a screen token may do:
 *   null            — unknown / inactive link;
 *   mode "legacy"   — the room has no verified installation (≤ 1.20 / not enrolled): as before v206;
 *   mode "device"   — the room's verified TV (a valid device session for its current binding);
 *   mode "guest"    — the room has a verified TV and this request is not it: no room data, no TV actions.
 * Returns { mode, ownerId, roomId, screenId, installId } or null.
 */
export async function deviceAccess(client, { token, cookie, now = Date.now() }) {
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]{20,80}$/.test(token)) return null;
  const s = (await client.query(`SELECT id,owner_id,room_id,install_id,binding_version FROM tv_screens WHERE token=$1 AND active=1`, [token])).rows[0];
  if (!s) return null;
  const base = { ownerId: String(s.owner_id), roomId: Number(s.room_id), screenId: Number(s.id) };
  // Enrolled once and then released / moved away: device-only stays (guest).
  if (!s.install_id && Number(s.binding_version) > 0) return { ...base, mode: "guest", installId: null };
  // Never enrolled (Corali TV ≤ 1.20): only the WebView staff paired gets the room (red team P1).
  if (!s.install_id) {
    const legacy = legacyFromCookie(cookie);
    if (legacy) {
      const ok = (await client.query(
        `SELECT 1 FROM tv_legacy_pairings WHERE id_hash=$1 AND owner_id=$2 AND tv_screen_id=$3 AND status='APPROVED'`,
        [legacyHash(legacy), s.owner_id, s.id],
      )).rowCount;
      if (ok) return { ...base, mode: "legacy", installId: null, legacyPairing: legacy };
    }
    return { ...base, mode: "unpaired", installId: null, legacyPairing: legacy };
  }
  // v207: a Corali TV 1.22 device bound to this room ("tv2:<deviceId>") — its own session cookie, valid only while the
  // device is ACTIVE on this screen with the same binding version (scripts/tv2.mjs sessionAccess).
  if (String(s.install_id).startsWith("tv2:")) {
    const m = /(?:^|;\s*)corali_tv2=([0-9a-f]{64})(?:;|$)/.exec(String(cookie ?? ""));
    if (m) {
      const ok = (await client.query(
        `SELECT 1 FROM tv_device_sessions2 x JOIN tv_devices d ON d.owner_id=x.owner_id AND d.device_id=x.device_id
          WHERE x.id_hash=$1 AND x.owner_id=$2 AND x.tv_screen_id=$3 AND x.binding_version=$4 AND x.expires_at>$5
            AND d.status='ACTIVE' AND d.tv_screen_id=$3 AND d.binding_version=$4 AND 'tv2:' || d.device_id = $6`,
        [sha(`corali-tv2-session:${m[1]}`), s.owner_id, s.id, s.binding_version, now, s.install_id],
      )).rowCount;
      if (ok) return { ...base, mode: "device", installId: String(s.install_id) };
    }
    return { ...base, mode: "guest", installId: null };
  }
  const session = sessionFromCookie(cookie);
  if (session) {
    const ok = (await client.query(
      `SELECT 1 FROM tv_device_sessions WHERE id_hash=$1 AND owner_id=$2 AND tv_screen_id=$3 AND install_id=$4 AND binding_version=$5 AND expires_at>$6`,
      [sha(session), s.owner_id, s.id, s.install_id, s.binding_version, now],
    )).rowCount;
    if (ok) return { ...base, mode: "device", installId: String(s.install_id) };
  }
  return { ...base, mode: "guest", installId: null };
}

/** May this access use the room's TV functions (page data, messages, requests, assistant)? */
export const mayActAsTv = (a) => Boolean(a) && (a.mode === "device" || a.mode === "legacy");

const legacyHash = (value) => sha(`corali-tv-legacy:${value}`);
const clip = (v, n) => String(v ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").slice(0, n);

/**
 * An unpaired TV page (mode «unpaired») asks to be paired: its pairing request (created on first sight with a new
 * random cookie value) and the code to show on the screen. A request that is not approved within LEGACY_PENDING_MS
 * without being seen again expires; at most LEGACY_MAX_PENDING per room. Returns { cookie, code, isNew }.
 */
export async function legacyPairingRequest(client, { access, userAgent = "", ip = "", now = Date.now(), allowNew = null }) {
  if (!access || access.mode !== "unpaired") return null;
  const owner = access.ownerId, screen = access.screenId;
  await client.query(`DELETE FROM tv_legacy_pairings WHERE owner_id=$1 AND tv_screen_id=$2 AND status='PENDING' AND last_seen_at<$3`, [owner, screen, now - LEGACY_PENDING_MS]);
  if (access.legacyPairing) {
    const row = (await client.query(
      `UPDATE tv_legacy_pairings SET last_seen_at=$4 WHERE id_hash=$1 AND owner_id=$2 AND tv_screen_id=$3 AND status='PENDING' RETURNING code`,
      [legacyHash(access.legacyPairing), owner, screen, now],
    )).rows[0];
    if (row?.code) return { cookie: access.legacyPairing, code: String(row.code), isNew: false };
  }
  // A NEW request (no cookie, or a cookie that is not a waiting request of this room — e.g. made up): rate-limited
  // by the caller, so a flood cannot push the TV's own request out of the room's few slots.
  if (allowNew && !(await allowNew())) return { limited: true, cookie: "", code: "", isNew: false };
  const used = new Set((await client.query(`SELECT code FROM tv_legacy_pairings WHERE owner_id=$1 AND tv_screen_id=$2 AND status='PENDING'`, [owner, screen])).rows.map((r) => String(r.code)));
  let code;
  do code = String(randomInt(0, 1_000_000)).padStart(6, "0"); while (used.has(code));
  const cookie = randomBytes(32).toString("hex");
  await client.query(
    `INSERT INTO tv_legacy_pairings(id_hash,owner_id,tv_screen_id,status,code,user_agent,client_ip,created_at,last_seen_at) VALUES($1,$2,$3,'PENDING',$4,$5,$6,$7,$7)`,
    [legacyHash(cookie), owner, screen, code, clip(userAgent, 200), clip(ip, 64), now],
  );
  await client.query(
    `DELETE FROM tv_legacy_pairings WHERE owner_id=$1 AND tv_screen_id=$2 AND status='PENDING' AND id_hash NOT IN
       (SELECT id_hash FROM tv_legacy_pairings WHERE owner_id=$1 AND tv_screen_id=$2 AND status='PENDING' ORDER BY last_seen_at DESC, created_at DESC LIMIT ${LEGACY_MAX_PENDING})`,
    [owner, screen],
  );
  return { cookie, code, isNew: true };
}

/**
 * Staff (admin) typed the code shown on the room's TV: that request becomes the room's paired TV page; any earlier
 * pairing and every other waiting request of the room are removed. Only for a room without a verified installation.
 */
export async function approveLegacyPairing(client, { owner, screenId, code, staffId, now = Date.now() }) {
  if (!/^[0-9]{6}$/.test(String(code ?? ""))) return { ok: false, error: "PAIRING_CODE_INVALID" };
  const s = (await client.query(`SELECT install_id,binding_version FROM tv_screens WHERE owner_id=$1 AND id=$2 AND active=1 FOR UPDATE`, [owner, screenId])).rows[0];
  if (!s) return { ok: false, error: "NOT_FOUND" };
  if (s.install_id || Number(s.binding_version) > 0) return { ok: false, error: "ROOM_HAS_VERIFIED_TV" };
  const row = (await client.query(
    `SELECT id_hash FROM tv_legacy_pairings WHERE owner_id=$1 AND tv_screen_id=$2 AND status='PENDING' AND code=$3 AND last_seen_at>=$4`,
    [owner, screenId, String(code), now - LEGACY_PENDING_MS],
  )).rows[0];
  if (!row) return { ok: false, error: "PAIRING_CODE_INVALID" };
  await client.query(`DELETE FROM tv_legacy_pairings WHERE owner_id=$1 AND tv_screen_id=$2 AND id_hash<>$3`, [owner, screenId, row.id_hash]);
  const done = await client.query(`UPDATE tv_legacy_pairings SET status='APPROVED',code=NULL,approved_at=$2,approved_by=$3,last_seen_at=$2 WHERE id_hash=$1 AND status='PENDING'`, [row.id_hash, now, String(staffId)]);
  // The request was pushed out between the lookup and the approval: nothing approved, say so.
  if (!done.rowCount) return { ok: false, error: "PAIRING_CODE_INVALID" };
  return { ok: true };
}

/** Staff: the room's old TV page is paired no more (TV replaced, cookie suspected copied). Nothing else changes. */
export async function unpairLegacy(client, { owner, screenId }) {
  const r = await client.query(`DELETE FROM tv_legacy_pairings WHERE owner_id=$1 AND tv_screen_id=$2`, [owner, screenId]);
  return r.rowCount ? { ok: true } : { ok: false, error: "NOT_PAIRED" };
}

/** Last time the approved TV page of a paired room asked (renewed at most every 10 minutes). */
export async function touchLegacyPairing(client, { access, now = Date.now() }) {
  if (!access || access.mode !== "legacy" || !access.legacyPairing) return;
  await client.query(`UPDATE tv_legacy_pairings SET last_seen_at=$2 WHERE id_hash=$1 AND status='APPROVED' AND last_seen_at<$3`, [legacyHash(access.legacyPairing), now, now - 600_000]);
}
