import { LEGACY_PENDING_MS } from "./tv-device-auth.mjs";
// v206 (Phase 1): database side of the Corali TV installation identity (rules: scripts/tv-identity-core.mjs).
// Every function takes a client (pg PoolClient / pool, PGlite in the tests); the ones that change a binding expect
// to run inside the caller's transaction and lock the screen row first. Nothing here deletes or revokes anything on
// its own: a binding changes only with a staff setup code (enrollment) or a staff decision in the PMS.
import { enrollmentAction, IDENTITY_MIN_APP, identityState, normalizeBinding, normalizeInstallId } from "./tv-identity-core.mjs";
import { deviceKeyHash, deviceKeyMatches, normalizeDeviceKey } from "./tv-device-auth.mjs";

const num = (v) => (v === null || v === undefined ? null : Number(v));
/** At most this many unapproved installations are recorded per screen (a token holder cannot flood the table). */
export const MAX_PENDING_PER_SCREEN = 5;

async function screenRow(client, owner, screenId, lock = false) {
  return (await client.query(
    `SELECT s.id,s.room_id,s.install_id,s.binding_version,s.active,r.code AS room_code FROM tv_screens s JOIN rooms r ON r.id=s.room_id AND r.owner_id=s.owner_id
      WHERE s.owner_id=$1 AND s.id=$2${lock ? " FOR UPDATE OF s" : ""}`,
    [owner, screenId],
  )).rows[0] ?? null;
}
const boundScreen = async (client, owner, iid) => (iid ? (await client.query(`SELECT id FROM tv_screens WHERE owner_id=$1 AND install_id=$2`, [owner, iid])).rows[0] ?? null : null);

async function recordMismatch(client, owner, screenId, code, now) {
  await client.query(
    // Counted at most once a minute for the same cause (a client checking every 20 s is one incident, not three a minute).
    // A clearing whose identity changed stays the recorded cause until staff acknowledge it (never replaced silently).
    `UPDATE tv_screens SET identity_mismatch_at=$3,identity_mismatch_code=CASE WHEN identity_mismatch_at IS NOT NULL AND identity_mismatch_code='CLEARING_IDENTITY_CHANGED' THEN identity_mismatch_code ELSE $4 END,identity_mismatch_count=identity_mismatch_count+1 WHERE owner_id=$1 AND id=$2
       AND (identity_mismatch_at IS NULL OR identity_mismatch_code<>$4 OR identity_mismatch_at<$3::bigint-60000)`,
    [owner, screenId, now, String(code).slice(0, 40)],
  );
}

/** Records (or refreshes) an installation seen with a screen's token; never changes the status of a known one. */
async function seen(client, owner, { iid, screen, version, now, code, via = "heartbeat", force = false, key = null }) {
  const known = (await client.query(`SELECT id,status FROM tv_installations WHERE owner_id=$1 AND install_id=$2`, [owner, iid])).rows[0];
  if (known) {
    // At most one write per installation per minute (the TV checks every 20 seconds).
    await client.query(`UPDATE tv_installations SET last_seen_at=$3,app_version=COALESCE($4,app_version) WHERE owner_id=$1 AND id=$2 AND (last_seen_at<$3::bigint-60000 OR app_version IS DISTINCT FROM COALESCE($4,app_version))`, [owner, known.id, now, version]);
    return { id: Number(known.id), status: String(known.status) };
  }
  // Pending or rejected ones seen only in checks count (a rejected one cannot be replaced by a new random id forever).
  const pending = Number((await client.query(`SELECT count(*)::int AS n FROM tv_installations WHERE owner_id=$1 AND tv_screen_id=$2 AND (status='PENDING' OR (status='REJECTED' AND enrolled_via='heartbeat'))`, [owner, screen.id])).rows[0].n);
  // The cap is for installations only seen in checks; one with a staff setup code is always recorded.
  if (pending >= MAX_PENDING_PER_SCREEN && !force) return null;
  const r = await client.query(
    `INSERT INTO tv_installations(owner_id,install_id,tv_screen_id,room_id,status,status_code,app_version,enrolled_via,first_seen_at,last_seen_at,device_key_hash)
     VALUES($1,$2,$3,$4,'PENDING',$5,$6,$7,$8,$8,$9) ON CONFLICT(owner_id,install_id) DO UPDATE SET last_seen_at=EXCLUDED.last_seen_at RETURNING id,status`,
    [owner, iid, screen.id, screen.room_id, String(code ?? "").slice(0, 40), version, via, now, key ? deviceKeyHash(key) : null],
  );
  return { id: Number(r.rows[0].id), status: String(r.rows[0].status) };
}

/** Drops an installation's open move request and the «needs approval» notice it raised on the requested room. */
async function clearRequest(client, owner, installationId) {
  const r = (await client.query(`SELECT requested_screen_id FROM tv_installations WHERE owner_id=$1 AND id=$2`, [owner, installationId])).rows[0];
  if (!r || r.requested_screen_id === null || r.requested_screen_id === undefined) return;
  await client.query(`UPDATE tv_installations SET requested_screen_id=NULL WHERE owner_id=$1 AND id=$2`, [owner, installationId]);
  await client.query(`UPDATE tv_screens SET identity_mismatch_at=NULL,identity_mismatch_code='' WHERE owner_id=$1 AND id=$2 AND identity_mismatch_code='ENROLLMENT_NEEDS_APPROVAL'`, [owner, r.requested_screen_id]);
}

/**
 * The installation's device key: «ok» when it matches the stored hash (or is recorded now, at first sight),
 * otherwise «missing» / «invalid». A copied installation id without its key is never this installation.
 */
async function keyCheck(client, owner, iid, key, allowFirstKey = false) {
  const k = normalizeDeviceKey(key);
  const row = (await client.query(`SELECT id,device_key_hash FROM tv_installations WHERE owner_id=$1 AND install_id=$2`, [owner, iid])).rows[0];
  if (!k) return "missing";
  if (!row) return "ok"; // a new installation: its key is recorded with the new row
  if (!row.device_key_hash) {
    // A record without a key (made by a pre-release 1.21 build): its key is accepted only with a staff setup code.
    if (!allowFirstKey) return "missing";
    const u = await client.query(`UPDATE tv_installations SET device_key_hash=$3 WHERE owner_id=$1 AND id=$2 AND device_key_hash IS NULL`, [owner, row.id, deviceKeyHash(k)]);
    if (u.rowCount) return "ok";
    const again = (await client.query(`SELECT device_key_hash FROM tv_installations WHERE owner_id=$1 AND id=$2`, [owner, row.id])).rows[0];
    return again && deviceKeyMatches(String(again.device_key_hash), k) ? "ok" : "invalid";
  }
  return deviceKeyMatches(String(row.device_key_hash), k) ? "ok" : "invalid";
}

/**
 * v207: a v206 action (approve a 1.21 installation / release) on a room whose TV is a Corali TV 1.22 device retires
 * that device in the same transaction — no ACTIVE device may be left pointing at a room it no longer has.
 */
async function retireTv2(client, owner, installId, status, staffId, now) {
  const cur = String(installId ?? "");
  if (!cur.startsWith("tv2:")) return;
  const id = cur.slice(4);
  const r = await client.query(`UPDATE tv_devices SET status=$3,decided_at=$4,decided_by=$5 WHERE owner_id=$1 AND device_id=$2 AND status='ACTIVE' RETURNING 1`, [owner, id, status, now, String(staffId ?? "staff")]);
  await client.query(`DELETE FROM tv_device_sessions2 WHERE owner_id=$1 AND device_id=$2`, [owner, id]);
  if (r.rowCount) await client.query(`INSERT INTO tv_device_events(owner_id,device_id,kind,detail_json,at,by_user) VALUES($1,$2,$3,'{}',$4,$5)`, [owner, id, status === "REPLACED" ? "device.replaced" : "device.revoked", now, staffId ? String(staffId) : null]);
}

async function bind(client, owner, screen, iid, now) {
  return Number((await client.query(
    `UPDATE tv_screens SET install_id=$3,binding_version=binding_version+1,bound_at=$4,identity_mismatch_at=NULL,identity_mismatch_code='' WHERE owner_id=$1 AND id=$2 RETURNING binding_version`,
    [owner, screen.id, iid, now],
  )).rows[0].binding_version);
}
async function unbind(client, owner, screenId, now, iid, code = "REASSIGNED", staffId = null) {
  await client.query(`UPDATE tv_screens SET install_id=NULL,binding_version=binding_version+1,bound_at=$3 WHERE owner_id=$1 AND id=$2`, [owner, screenId, now]);
  // The installation's record says it is no longer this room's TV (unless it is being moved: the caller re-binds it).
  await client.query(`UPDATE tv_installations SET status='UNBOUND',status_code=$4,decided_at=$3,decided_by=COALESCE($5,decided_by),requested_screen_id=NULL WHERE owner_id=$1 AND install_id=$2 AND status='APPROVED'`, [owner, iid, now, code, staffId]);
  // v207 final (privacy review): the installation's hotel-account registry ends with its binding (released, replaced,
  // moved): no tags kept for a TV that is not this room's any more; a re-bound TV starts UNKNOWN (protected) again
  // (only where the v207 tables exist: the same code must run on a v206-era schema during a rollback)
  if (iid && (await client.query(`SELECT to_regclass('tv_account_registry') IS NOT NULL AND to_regclass('tv_account_sight') IS NOT NULL AS ok`)).rows[0]?.ok) {
    await client.query(`DELETE FROM tv_account_registry WHERE owner_id=$1 AND install_id=$2`, [owner, iid]);
    await client.query(`DELETE FROM tv_account_sight WHERE owner_id=$1 AND install_id=$2`, [owner, iid]);
  }
}

/**
 * The setup-code exchange (inside the caller's transaction, after the code was used up for `screenId`).
 * Returns { state: VERIFIED | PENDING | LEGACY, action, bindingVersion, screenId }.
 */
export async function enrollOnSetup(client, { owner, screenId, installId, deviceKey = null, version = null, now = Date.now() }) {
  const s = await screenRow(client, owner, screenId, true);
  if (!s) return { state: "LEGACY", action: "LEGACY", bindingVersion: null, screenId: null };
  const iid = normalizeInstallId(installId);
  if (iid) {
    const kc = await keyCheck(client, owner, iid, deviceKey, true);
    if (kc !== "ok") {
      await recordMismatch(client, owner, s.id, kc === "invalid" ? "DEVICE_KEY_INVALID" : "DEVICE_KEY_MISSING", now);
      return { state: "MISMATCH", action: kc === "invalid" ? "DEVICE_KEY_INVALID" : "DEVICE_KEY_MISSING", bindingVersion: null, screenId: Number(s.id) };
    }
  }
  const other = await boundScreen(client, owner, iid);
  const a = enrollmentAction({ screen: { id: Number(s.id), installId: s.install_id }, installId: iid, boundScreenId: other ? Number(other.id) : null });
  if (a.action === "LEGACY") {
    // An app that should have an id (≥ 1.21) but sent none, or an old app on an enrolled room: staff see it at once.
    if ((version !== null && version >= IDENTITY_MIN_APP) || s.install_id) await recordMismatch(client, owner, s.id, version !== null && version >= IDENTITY_MIN_APP ? "INSTALL_ID_MISSING" : "LEGACY_CLIENT_ON_ENROLLED_TV", now);
    return { state: "LEGACY", action: a.action, bindingVersion: null, screenId: Number(s.id) };
  }
  if (a.action === "PENDING") {
    const row = await seen(client, owner, { iid, screen: s, version, now, code: a.code, via: "setup_code", force: true, key: deviceKey });
    if (row && other) {
      // Verified for another room: that binding and record stay as they are; the move is a request for staff.
      await client.query(`UPDATE tv_installations SET requested_screen_id=$3,status_code='MOVE_REQUESTED' WHERE owner_id=$1 AND id=$2`, [owner, row.id, s.id]);
    } else if (row) {
      // A new staff code entered on this installation is a request for THIS room: staff decide.
      await client.query(`UPDATE tv_installations SET status='PENDING',status_code=$3,tv_screen_id=$4,room_id=$5,requested_screen_id=NULL WHERE owner_id=$1 AND id=$2`, [owner, row.id, a.code, s.id, s.room_id]);
    }
    await recordMismatch(client, owner, s.id, "ENROLLMENT_NEEDS_APPROVAL", now);
    return { state: "PENDING", action: a.action, bindingVersion: null, screenId: Number(s.id) };
  }
  if (a.action === "CONFIRM") {
    const row = await seen(client, owner, { iid, screen: s, version, now, code: "", via: "setup_code", force: true, key: deviceKey });
    // Back in its own room: its record is this room's verified installation again (any earlier request is dropped,
    // with the «needs approval» notice it raised on the requested room).
    if (row) await clearRequest(client, owner, row.id);
    if (row) await client.query(`UPDATE tv_installations SET status='APPROVED',status_code='',tv_screen_id=$3,room_id=$4,requested_screen_id=NULL WHERE owner_id=$1 AND id=$2`, [owner, row.id, s.id, s.room_id]);
    return { state: "VERIFIED", action: a.action, bindingVersion: Number(s.binding_version), screenId: Number(s.id) };
  }
  if (a.action === "REASSIGN") {
    // The source room has a guest or a clearing waiting: never left without its TV by a code alone — staff decide.
    const busy = (await client.query(
      `SELECT 1 FROM tv_screens s WHERE s.owner_id=$1 AND s.id=$2 AND (EXISTS (SELECT 1 FROM bookings b WHERE b.owner_id=s.owner_id AND b.room_id=s.room_id AND b.status='checked_in')
         OR EXISTS (SELECT 1 FROM tv_privacy_jobs j WHERE j.owner_id=s.owner_id AND j.tv_screen_id=s.id AND j.status IN ('QUEUED','RUNNING','RETRY_PENDING','NEEDS_STAFF') AND j.staff_checked_at_ms IS NULL))`,
      [owner, other.id],
    )).rowCount;
    if (busy) {
      const row = await seen(client, owner, { iid, screen: s, version, now, code: "MOVE_REQUESTED", via: "setup_code", force: true, key: deviceKey });
      if (row) await client.query(`UPDATE tv_installations SET requested_screen_id=$3,status_code='MOVE_REQUESTED' WHERE owner_id=$1 AND id=$2`, [owner, row.id, s.id]);
      await recordMismatch(client, owner, s.id, "ENROLLMENT_NEEDS_APPROVAL", now);
      return { state: "PENDING", action: "PENDING", bindingVersion: null, screenId: Number(s.id) };
    }
    await unbind(client, owner, Number(other.id), now, iid);
  }
  const binding = await bind(client, owner, s, iid, now);
  await client.query(
    `INSERT INTO tv_installations(owner_id,install_id,tv_screen_id,room_id,status,status_code,binding_version,app_version,enrolled_via,first_seen_at,last_seen_at,decided_at,decided_by,device_key_hash)
     VALUES($1,$2,$3,$4,'APPROVED',$5,$6,$7,'setup_code',$8,$8,$8,'setup_code',$9)
     ON CONFLICT(owner_id,install_id) DO UPDATE SET tv_screen_id=EXCLUDED.tv_screen_id,room_id=EXCLUDED.room_id,status='APPROVED',status_code=EXCLUDED.status_code,
       binding_version=EXCLUDED.binding_version,app_version=COALESCE(EXCLUDED.app_version,tv_installations.app_version),enrolled_via='setup_code',last_seen_at=EXCLUDED.last_seen_at,decided_at=EXCLUDED.decided_at,decided_by='setup_code',requested_screen_id=NULL,
       device_key_hash=COALESCE(tv_installations.device_key_hash,EXCLUDED.device_key_hash)`,
    [owner, iid, s.id, s.room_id, a.code, binding, version, now, deviceKeyHash(normalizeDeviceKey(deviceKey))],
  );
  return { state: "VERIFIED", action: a.action, bindingVersion: binding, screenId: Number(s.id) };
}

/**
 * The identity of a client using the token of `screenId` (20-second check, claim, authorize, report).
 * Records the installation as seen, and a mismatch on the screen. Returns
 * { state, code, installId, binding (the screen's current binding version), screenId, roomCode }.
 */
export async function checkIdentity(client, { owner, screenId, installId, binding, deviceKey = null, version = null, now = Date.now(), record = true }) {
  const s = await screenRow(client, owner, screenId);
  if (!s) return { state: "MISMATCH", code: "NO_SCREEN", installId: null, binding: null, screenId: null, roomCode: null };
  const iid = normalizeInstallId(installId);
  if (iid) {
    // The installation id is only a claim: the device key proves it (a copied id is a different client).
    const kc = await keyCheck(client, owner, iid, deviceKey);
    if (kc !== "ok") {
      const code = kc === "invalid" ? "DEVICE_KEY_INVALID" : "DEVICE_KEY_MISSING";
      if (record) await recordMismatch(client, owner, s.id, code, now);
      return { state: "MISMATCH", code, installId: null, binding: Number(s.binding_version), screenId: Number(s.id), roomCode: String(s.room_code) };
    }
  }
  const other = await boundScreen(client, owner, iid);
  const status = iid ? (await client.query(`SELECT status FROM tv_installations WHERE owner_id=$1 AND install_id=$2`, [owner, iid])).rows[0]?.status : null;
  const st = identityState({ screen: { installId: s.install_id, binding: Number(s.binding_version) }, installId: iid, binding: normalizeBinding(binding), version, boundElsewhere: Boolean(other && Number(other.id) !== Number(s.id)), revoked: ["UNBOUND", "SUPERSEDED", "REJECTED"].includes(String(status)) });
  if (record) {
    // (An installation using ANOTHER room's token is not «seen» in its own room: only the mismatch there is recorded.)
    if (iid && st.code !== "WRONG_ROOM") await seen(client, owner, { iid, screen: s, version, now, code: st.code, key: deviceKey });
    if (st.state === "MISMATCH") await recordMismatch(client, owner, s.id, st.code, now);
  }
  return { ...st, installId: iid, binding: Number(s.binding_version), screenId: Number(s.id), roomCode: String(s.room_code) };
}

/**
 * Staff approve a PENDING installation as the room's TV, or a verified installation's request to move to another
 * room (the previous TV of that room, if any, is superseded — never deleted).
 */
export async function approveInstallation(client, { owner, installationId, staffId, now = Date.now() }) {
  const row = (await client.query(`SELECT * FROM tv_installations WHERE owner_id=$1 AND id=$2 FOR UPDATE`, [owner, installationId])).rows[0];
  const move = row && row.status === "APPROVED" && row.requested_screen_id !== null && row.requested_screen_id !== undefined;
  if (!row || (row.status !== "PENDING" && !move)) return { ok: false, error: "NOT_PENDING" };
  const target = Number(move ? row.requested_screen_id : row.tv_screen_id);
  const s = await screenRow(client, owner, target, true);
  if (!s || Number(s.active) !== 1) return { ok: false, error: "NO_SCREEN" };
  if (s.install_id && s.install_id !== row.install_id) await retireTv2(client, owner, s.install_id, "REPLACED", staffId, now);
  if (s.install_id && s.install_id !== row.install_id) {
    const prev = (await client.query(`SELECT id FROM tv_installations WHERE owner_id=$1 AND install_id=$2 AND status='APPROVED'`, [owner, s.install_id])).rows[0];
    if (prev) await clearRequest(client, owner, prev.id);
    await client.query(`UPDATE tv_installations SET status='SUPERSEDED',status_code='STAFF_APPROVED_OTHER',decided_at=$3,decided_by=$4 WHERE owner_id=$1 AND install_id=$2 AND status='APPROVED'`, [owner, s.install_id, now, staffId]);
  }
  const other = await boundScreen(client, owner, row.install_id);
  if (other && Number(other.id) !== Number(s.id)) await unbind(client, owner, Number(other.id), now, row.install_id);
  const binding = s.install_id === row.install_id ? Number(s.binding_version) : await bind(client, owner, s, row.install_id, now);
  await client.query(`UPDATE tv_screens SET identity_mismatch_at=NULL,identity_mismatch_code='' WHERE owner_id=$1 AND id=$2 AND identity_mismatch_code IN ('ENROLLMENT_NEEDS_APPROVAL','OTHER_INSTALLATION','WRONG_ROOM','LEGACY_CLIENT_ON_ENROLLED_TV','INSTALL_ID_MISSING')`, [owner, s.id]);
  await client.query(`UPDATE tv_installations SET status='APPROVED',status_code='',tv_screen_id=$6,room_id=$7,requested_screen_id=NULL,binding_version=$3,enrolled_via='staff_approval',decided_at=$4,decided_by=$5 WHERE owner_id=$1 AND id=$2`, [owner, row.id, binding, now, staffId, s.id, s.room_id]);
  return { ok: true, bindingVersion: binding, screenId: Number(s.id) };
}

/**
 * Staff reject a PENDING installation (it stays recorded; it never becomes the room's TV without a new decision),
 * or a verified installation's move request (its own binding stays).
 */
export async function rejectInstallation(client, { owner, installationId, staffId, now = Date.now() }) {
  const row = (await client.query(`SELECT status,tv_screen_id,requested_screen_id FROM tv_installations WHERE owner_id=$1 AND id=$2 FOR UPDATE`, [owner, installationId])).rows[0];
  const move = row && row.status === "APPROVED" && row.requested_screen_id !== null && row.requested_screen_id !== undefined;
  if (move) await client.query(`UPDATE tv_installations SET requested_screen_id=NULL,status_code='MOVE_REJECTED',decided_at=$3,decided_by=$4 WHERE owner_id=$1 AND id=$2`, [owner, installationId, now, staffId]);
  else if (row && row.status === "PENDING") await client.query(`UPDATE tv_installations SET status='REJECTED',decided_at=$3,decided_by=$4 WHERE owner_id=$1 AND id=$2`, [owner, installationId, now, staffId]);
  const r = { rows: move ? [{ tv_screen_id: row.requested_screen_id }] : row && row.status === "PENDING" ? [{ tv_screen_id: row.tv_screen_id }] : [] };
  if (!r.rows[0]) return { ok: false, error: "NOT_PENDING" };
  await client.query(`UPDATE tv_screens SET identity_mismatch_at=NULL,identity_mismatch_code='' WHERE owner_id=$1 AND id=$2 AND identity_mismatch_code IN ('ENROLLMENT_NEEDS_APPROVAL','OTHER_INSTALLATION','WRONG_ROOM','LEGACY_CLIENT_ON_ENROLLED_TV','INSTALL_ID_MISSING')`, [owner, r.rows[0].tv_screen_id]);
  return { ok: true };
}

/**
 * Staff release a room's binding (e.g. the TV was replaced by one that cannot be enrolled, or must be set up again):
 * the room has no verified TV any more (binding version + 1, old baselines invalid); the installation stays recorded.
 */
export async function releaseBinding(client, { owner, screenId, staffId, now = Date.now() }) {
  const s = await screenRow(client, owner, screenId, true);
  if (!s || !s.install_id) return { ok: false, error: "NOT_BOUND" };
  await retireTv2(client, owner, s.install_id, "REVOKED", staffId, now);
  await unbind(client, owner, Number(s.id), now, s.install_id, "STAFF_RELEASED", staffId);
  await client.query(`UPDATE tv_screens SET identity_mismatch_at=NULL,identity_mismatch_code='' WHERE owner_id=$1 AND id=$2`, [owner, s.id]);
  return { ok: true };
}

/** Staff checked the room's TV after a DEVICE_IDENTITY_MISMATCH: the alert closes (it returns on the next mismatch). */
export async function acknowledgeMismatch(client, { owner, screenId }) {
  const r = await client.query(`UPDATE tv_screens SET identity_mismatch_at=NULL,identity_mismatch_code='' WHERE owner_id=$1 AND id=$2 AND identity_mismatch_at IS NOT NULL`, [owner, screenId]);
  return { ok: Boolean(r.rowCount) };
}

/** PMS → Corali TV: each room's binding and the recorded installations (installation ids shortened for display). */
export async function identityOverview(client, owner) {
  const screens = (await client.query(
    `SELECT s.id,s.room_id,r.code AS room_code,s.install_id,s.binding_version,s.bound_at,s.app_version,s.identity_mismatch_at,s.identity_mismatch_code,s.identity_mismatch_count,s.privacy_baseline_at,s.privacy_baseline_binding
       FROM tv_screens s JOIN rooms r ON r.id=s.room_id AND r.owner_id=s.owner_id WHERE s.owner_id=$1 AND s.active=1 AND r.active=1 ORDER BY r.code`,
    [owner],
  )).rows.map((x) => ({
    screenId: Number(x.id), roomId: Number(x.room_id), roomCode: String(x.room_code), installShort: x.install_id ? String(x.install_id).slice(0, 8) : null,
    bindingVersion: Number(x.binding_version), boundAt: num(x.bound_at), appVersion: num(x.app_version),
    mismatchAt: num(x.identity_mismatch_at), mismatchCode: String(x.identity_mismatch_code ?? ""), mismatchCount: Number(x.identity_mismatch_count ?? 0),
    baselineAt: num(x.privacy_baseline_at), baselineBinding: num(x.privacy_baseline_binding),
    baselineValid: x.install_id !== null && num(x.privacy_baseline_binding) === Number(x.binding_version),
    legacy: { pairedAt: null, pairedBy: null, seenAt: null, pending: [] },
  }));
  // Red team P1: the old TV page paired by staff (rooms without a verified installation) and the waiting requests
  // (the code itself is never listed — staff read it on the TV in the room).
  const pairings = (await client.query(
    `SELECT p.tv_screen_id,p.status,p.user_agent,p.client_ip,p.last_seen_at,p.approved_at,u.display_name AS approved_by
       FROM tv_legacy_pairings p LEFT JOIN pms_staff_users u ON u.owner_id=p.owner_id AND u.id::text=p.approved_by
      WHERE p.owner_id=$1 AND (p.status='APPROVED' OR p.last_seen_at>=$2) ORDER BY p.last_seen_at DESC`,
    [owner, Date.now() - LEGACY_PENDING_MS],
  )).rows;
  for (const p of pairings) {
    const sc = screens.find((x) => x.screenId === Number(p.tv_screen_id));
    if (!sc) continue;
    if (p.status === "APPROVED") Object.assign(sc.legacy, { pairedAt: num(p.approved_at), pairedBy: p.approved_by ? String(p.approved_by) : null, seenAt: num(p.last_seen_at) });
    else sc.legacy.pending.push({ seenAt: Number(p.last_seen_at), userAgent: String(p.user_agent ?? ""), ip: String(p.client_ip ?? "") });
  }
  const installations = (await client.query(
    `SELECT i.id,i.install_id,i.tv_screen_id,r.code AS room_code,rq.code AS requested_room,i.status,i.status_code,i.binding_version,i.app_version,i.enrolled_via,i.first_seen_at,i.last_seen_at,i.decided_at,u.display_name AS decided_by
       FROM tv_installations i JOIN rooms r ON r.id=i.room_id AND r.owner_id=i.owner_id
       LEFT JOIN tv_screens rs ON rs.id=i.requested_screen_id AND rs.owner_id=i.owner_id LEFT JOIN rooms rq ON rq.id=rs.room_id AND rq.owner_id=i.owner_id
       LEFT JOIN pms_staff_users u ON u.owner_id=i.owner_id AND u.id::text=i.decided_by
      WHERE i.owner_id=$1 ORDER BY (i.status='PENDING' OR i.requested_screen_id IS NOT NULL) DESC, i.last_seen_at DESC LIMIT 60`,
    [owner],
  )).rows.map((x) => ({
    id: Number(x.id), installShort: String(x.install_id).slice(0, 8), screenId: Number(x.tv_screen_id), roomCode: String(x.room_code), requestedRoom: x.requested_room ? String(x.requested_room) : null, status: String(x.status), code: String(x.status_code ?? ""),
    bindingVersion: Number(x.binding_version), appVersion: num(x.app_version), via: String(x.enrolled_via ?? ""), firstSeenAt: Number(x.first_seen_at), lastSeenAt: Number(x.last_seen_at),
    decidedAt: num(x.decided_at), decidedBy: x.decided_by ? String(x.decided_by) : null,
  }));
  return { screens, installations };
}

/**
 * For the reliability check: each active TV room with a recorded identity mismatch (high: DEVICE_IDENTITY_MISMATCH)
 * and the rooms with an installation waiting for enrollment approval (a grouped warning).
 */
export async function identityRisks(pool, owner) {
  const mismatch = (await pool.query(
    `SELECT s.id,r.code,s.identity_mismatch_at,s.identity_mismatch_code,s.identity_mismatch_count FROM tv_screens s JOIN rooms r ON r.id=s.room_id AND r.owner_id=s.owner_id
      WHERE s.owner_id=$1 AND s.active=1 AND s.identity_mismatch_at IS NOT NULL AND s.identity_mismatch_code<>'ENROLLMENT_NEEDS_APPROVAL' ORDER BY r.code`,
    [owner],
  )).rows.map((x) => ({ screenId: Number(x.id), roomCode: String(x.code), at: Number(x.identity_mismatch_at), code: String(x.identity_mismatch_code), count: Number(x.identity_mismatch_count) }));
  const pending = (await pool.query(
    `SELECT DISTINCT r.code FROM tv_installations i JOIN tv_screens s ON s.id=COALESCE(i.requested_screen_id,i.tv_screen_id) AND s.owner_id=i.owner_id AND s.active=1 JOIN rooms r ON r.id=s.room_id AND r.owner_id=s.owner_id
      WHERE i.owner_id=$1 AND (i.status='PENDING' OR (i.status_code='MOVE_REQUESTED' AND i.requested_screen_id IS NOT NULL))
        AND (s.identity_mismatch_at IS NULL OR s.identity_mismatch_code='ENROLLMENT_NEEDS_APPROVAL') ORDER BY r.code`,
    [owner],
  )).rows.map((x) => String(x.code));
  // v206 review: rooms whose TV clears itself but has no verified installation, with a clearing waiting — it cannot
  // run (a TV on ≤ 1.20, not enrolled yet, or moved away): staff enroll the TV or check it by hand.
  const unbound = (await pool.query(
    `SELECT DISTINCT r.code FROM tv_screens s JOIN rooms r ON r.id=s.room_id AND r.owner_id=s.owner_id
       JOIN tv_privacy_jobs j ON j.owner_id=s.owner_id AND j.tv_screen_id=s.id AND j.executor='tv_agent' AND j.status IN ('QUEUED','RETRY_PENDING','NEEDS_STAFF') AND j.staff_checked_at_ms IS NULL
      WHERE s.owner_id=$1 AND s.active=1 AND s.privacy_clear=1 AND s.privacy_executor='tv_agent' AND s.install_id IS NULL ORDER BY r.code`,
    [owner],
  )).rows.map((x) => String(x.code));
  // Rollout: every room whose TV should clear itself but has no verified installation (Corali TV ≤ 1.20 or not
  // enrolled) — automatic clearing is not available there until 1.21 is installed and enrolled (rooms already in
  // «unbound» are not repeated).
  const notEnrolled = (await pool.query(
    `SELECT r.code FROM tv_screens s JOIN rooms r ON r.id=s.room_id AND r.owner_id=s.owner_id
      WHERE s.owner_id=$1 AND s.active=1 AND r.active=1 AND s.privacy_clear=1 AND s.privacy_executor='tv_agent' AND s.install_id IS NULL ORDER BY r.code`,
    [owner],
  )).rows.map((x) => String(x.code)).filter((c) => !unbound.includes(c));
  // Red team P1: rooms whose TV link is used by an app but that have neither a verified installation nor a paired old
  // TV page: the screen shows only the logo and a pairing code (no guest data) until staff pair it.
  const openLinks = (await pool.query(
    `SELECT r.code FROM tv_screens s JOIN rooms r ON r.id=s.room_id AND r.owner_id=s.owner_id
      WHERE s.owner_id=$1 AND s.active=1 AND r.active=1 AND s.install_id IS NULL AND s.binding_version=0 AND s.app_version IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM tv_legacy_pairings p WHERE p.owner_id=s.owner_id AND p.tv_screen_id=s.id AND p.status='APPROVED') ORDER BY r.code`,
    [owner],
  )).rows.map((x) => String(x.code));
  return { mismatch, pending, unbound, notEnrolled, openLinks };
}
