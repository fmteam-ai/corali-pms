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
// • A room WITHOUT a verified installation (Corali TV ≤ 1.20, not enrolled yet) keeps the v205 behaviour (LEGACY):
//   the PMS warns about such rooms, and they never clear or turn READY automatically.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export const DEVICE_SESSION_MS = 24 * 3_600_000;
export const DEVICE_COOKIE = "corali_tv_device";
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
  // Never enrolled: as before v206. Enrolled once and then released / moved away: device-only stays (guest).
  if (!s.install_id) return { ...base, mode: Number(s.binding_version) > 0 ? "guest" : "legacy", installId: null };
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
