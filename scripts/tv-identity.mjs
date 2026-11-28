// v206 (Phase 1): database side of the Corali TV installation identity (rules: scripts/tv-identity-core.mjs).
// Every function takes a client (pg PoolClient / pool, PGlite in the tests); the ones that change a binding expect
// to run inside the caller's transaction and lock the screen row first. Nothing here deletes or revokes anything on
// its own: a binding changes only with a staff setup code (enrollment) or a staff decision in the PMS.
import { enrollmentAction, identityState, normalizeBinding, normalizeInstallId } from "./tv-identity-core.mjs";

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
    `UPDATE tv_screens SET identity_mismatch_at=$3,identity_mismatch_code=$4,identity_mismatch_count=identity_mismatch_count+1 WHERE owner_id=$1 AND id=$2`,
    [owner, screenId, now, String(code).slice(0, 40)],
  );
}

/** Records (or refreshes) an installation seen with a screen's token; never changes the status of a known one. */
async function seen(client, owner, { iid, screen, version, now, code, via = "heartbeat" }) {
  const known = (await client.query(`SELECT id,status FROM tv_installations WHERE owner_id=$1 AND install_id=$2`, [owner, iid])).rows[0];
  if (known) {
    await client.query(`UPDATE tv_installations SET last_seen_at=$3,app_version=COALESCE($4,app_version) WHERE owner_id=$1 AND id=$2`, [owner, known.id, now, version]);
    return { id: Number(known.id), status: String(known.status) };
  }
  const pending = Number((await client.query(`SELECT count(*)::int AS n FROM tv_installations WHERE owner_id=$1 AND tv_screen_id=$2 AND status='PENDING'`, [owner, screen.id])).rows[0].n);
  if (pending >= MAX_PENDING_PER_SCREEN) return null;
  const r = await client.query(
    `INSERT INTO tv_installations(owner_id,install_id,tv_screen_id,room_id,status,status_code,app_version,enrolled_via,first_seen_at,last_seen_at)
     VALUES($1,$2,$3,$4,'PENDING',$5,$6,$7,$8,$8) ON CONFLICT(owner_id,install_id) DO UPDATE SET last_seen_at=EXCLUDED.last_seen_at RETURNING id,status`,
    [owner, iid, screen.id, screen.room_id, String(code ?? "").slice(0, 40), version, via, now],
  );
  return { id: Number(r.rows[0].id), status: String(r.rows[0].status) };
}

async function bind(client, owner, screen, iid, now) {
  return Number((await client.query(
    `UPDATE tv_screens SET install_id=$3,binding_version=binding_version+1,bound_at=$4,identity_mismatch_at=NULL,identity_mismatch_code='' WHERE owner_id=$1 AND id=$2 RETURNING binding_version`,
    [owner, screen.id, iid, now],
  )).rows[0].binding_version);
}
async function unbind(client, owner, screenId, now) {
  await client.query(`UPDATE tv_screens SET install_id=NULL,binding_version=binding_version+1,bound_at=$3 WHERE owner_id=$1 AND id=$2`, [owner, screenId, now]);
  await client.query(`UPDATE tv_installations SET status='UNBOUND',status_code='REASSIGNED',decided_at=$3 WHERE owner_id=$1 AND tv_screen_id=$2 AND status='APPROVED'`, [owner, screenId, now]);
}

/**
 * The setup-code exchange (inside the caller's transaction, after the code was used up for `screenId`).
 * Returns { state: VERIFIED | PENDING | LEGACY, action, bindingVersion, screenId }.
 */
export async function enrollOnSetup(client, { owner, screenId, installId, version = null, now = Date.now() }) {
  const s = await screenRow(client, owner, screenId, true);
  if (!s) return { state: "LEGACY", action: "LEGACY", bindingVersion: null, screenId: null };
  const iid = normalizeInstallId(installId);
  const other = await boundScreen(client, owner, iid);
  const a = enrollmentAction({ screen: { id: Number(s.id), installId: s.install_id }, installId: iid, boundScreenId: other ? Number(other.id) : null });
  if (a.action === "LEGACY") return { state: "LEGACY", action: a.action, bindingVersion: null, screenId: Number(s.id) };
  if (a.action === "PENDING") {
    const row = await seen(client, owner, { iid, screen: s, version, now, code: a.code, via: "setup_code" });
    // A new staff code entered on this installation is a request for THIS room (also by a known installation — one
    // verified for another room keeps that binding until staff approve the move): staff decide.
    if (row) await client.query(`UPDATE tv_installations SET status='PENDING',status_code=$3,tv_screen_id=$4,room_id=$5 WHERE owner_id=$1 AND id=$2`, [owner, row.id, other ? "MOVE_REQUESTED" : a.code, s.id, s.room_id]);
    await recordMismatch(client, owner, s.id, "ENROLLMENT_NEEDS_APPROVAL", now);
    return { state: "PENDING", action: a.action, bindingVersion: null, screenId: Number(s.id) };
  }
  if (a.action === "CONFIRM") {
    await seen(client, owner, { iid, screen: s, version, now, code: "", via: "setup_code" });
    return { state: "VERIFIED", action: a.action, bindingVersion: Number(s.binding_version), screenId: Number(s.id) };
  }
  if (a.action === "REASSIGN") await unbind(client, owner, Number(other.id), now);
  const binding = await bind(client, owner, s, iid, now);
  await client.query(
    `INSERT INTO tv_installations(owner_id,install_id,tv_screen_id,room_id,status,status_code,binding_version,app_version,enrolled_via,first_seen_at,last_seen_at,decided_at,decided_by)
     VALUES($1,$2,$3,$4,'APPROVED',$5,$6,$7,'setup_code',$8,$8,$8,'setup_code')
     ON CONFLICT(owner_id,install_id) DO UPDATE SET tv_screen_id=EXCLUDED.tv_screen_id,room_id=EXCLUDED.room_id,status='APPROVED',status_code=EXCLUDED.status_code,
       binding_version=EXCLUDED.binding_version,app_version=COALESCE(EXCLUDED.app_version,tv_installations.app_version),enrolled_via='setup_code',last_seen_at=EXCLUDED.last_seen_at,decided_at=EXCLUDED.decided_at,decided_by='setup_code'`,
    [owner, iid, s.id, s.room_id, a.code, binding, version, now],
  );
  return { state: "VERIFIED", action: a.action, bindingVersion: binding, screenId: Number(s.id) };
}

/**
 * The identity of a client using the token of `screenId` (20-second check, claim, authorize, report).
 * Records the installation as seen, and a mismatch on the screen. Returns
 * { state, code, installId, binding (the screen's current binding version), screenId, roomCode }.
 */
export async function checkIdentity(client, { owner, screenId, installId, binding, version = null, now = Date.now(), record = true }) {
  const s = await screenRow(client, owner, screenId);
  if (!s) return { state: "MISMATCH", code: "NO_SCREEN", installId: null, binding: null, screenId: null, roomCode: null };
  const iid = normalizeInstallId(installId);
  const other = await boundScreen(client, owner, iid);
  const st = identityState({ screen: { installId: s.install_id, binding: Number(s.binding_version) }, installId: iid, binding: normalizeBinding(binding), version, boundElsewhere: Boolean(other && Number(other.id) !== Number(s.id)) });
  if (record) {
    if (iid) await seen(client, owner, { iid, screen: s, version, now, code: st.code });
    if (st.state === "MISMATCH") await recordMismatch(client, owner, s.id, st.code, now);
  }
  return { ...st, installId: iid, binding: Number(s.binding_version), screenId: Number(s.id), roomCode: String(s.room_code) };
}

/** Staff approve a PENDING installation as the room's TV (the previous one, if any, is superseded — never deleted). */
export async function approveInstallation(client, { owner, installationId, staffId, now = Date.now() }) {
  const row = (await client.query(`SELECT * FROM tv_installations WHERE owner_id=$1 AND id=$2 FOR UPDATE`, [owner, installationId])).rows[0];
  if (!row || row.status !== "PENDING") return { ok: false, error: "NOT_PENDING" };
  const s = await screenRow(client, owner, Number(row.tv_screen_id), true);
  if (!s || Number(s.active) !== 1) return { ok: false, error: "NO_SCREEN" };
  if (s.install_id && s.install_id !== row.install_id) {
    await client.query(`UPDATE tv_installations SET status='SUPERSEDED',status_code='STAFF_APPROVED_OTHER',decided_at=$3,decided_by=$4 WHERE owner_id=$1 AND install_id=$2 AND status='APPROVED'`, [owner, s.install_id, now, staffId]);
  }
  const other = await boundScreen(client, owner, row.install_id);
  if (other && Number(other.id) !== Number(s.id)) await unbind(client, owner, Number(other.id), now);
  const binding = s.install_id === row.install_id ? Number(s.binding_version) : await bind(client, owner, s, row.install_id, now);
  await client.query(`UPDATE tv_screens SET identity_mismatch_at=NULL,identity_mismatch_code='' WHERE owner_id=$1 AND id=$2`, [owner, s.id]);
  await client.query(`UPDATE tv_installations SET status='APPROVED',status_code='',binding_version=$3,enrolled_via='staff_approval',decided_at=$4,decided_by=$5 WHERE owner_id=$1 AND id=$2`, [owner, row.id, binding, now, staffId]);
  return { ok: true, bindingVersion: binding, screenId: Number(s.id) };
}

/** Staff reject a PENDING installation (it stays recorded; it never becomes the room's TV without a new decision). */
export async function rejectInstallation(client, { owner, installationId, staffId, now = Date.now() }) {
  const r = await client.query(`UPDATE tv_installations SET status='REJECTED',decided_at=$3,decided_by=$4 WHERE owner_id=$1 AND id=$2 AND status='PENDING' RETURNING tv_screen_id`, [owner, installationId, now, staffId]);
  if (!r.rows[0]) return { ok: false, error: "NOT_PENDING" };
  await client.query(`UPDATE tv_screens SET identity_mismatch_at=NULL,identity_mismatch_code='' WHERE owner_id=$1 AND id=$2`, [owner, r.rows[0].tv_screen_id]);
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
  }));
  const installations = (await client.query(
    `SELECT i.id,i.install_id,i.tv_screen_id,r.code AS room_code,i.status,i.status_code,i.binding_version,i.app_version,i.enrolled_via,i.first_seen_at,i.last_seen_at,i.decided_at,u.display_name AS decided_by
       FROM tv_installations i JOIN rooms r ON r.id=i.room_id AND r.owner_id=i.owner_id
       LEFT JOIN pms_staff_users u ON u.owner_id=i.owner_id AND u.id::text=i.decided_by
      WHERE i.owner_id=$1 ORDER BY (i.status='PENDING') DESC, i.last_seen_at DESC LIMIT 60`,
    [owner],
  )).rows.map((x) => ({
    id: Number(x.id), installShort: String(x.install_id).slice(0, 8), screenId: Number(x.tv_screen_id), roomCode: String(x.room_code), status: String(x.status), code: String(x.status_code ?? ""),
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
      WHERE s.owner_id=$1 AND s.active=1 AND s.identity_mismatch_at IS NOT NULL ORDER BY r.code`,
    [owner],
  )).rows.map((x) => ({ screenId: Number(x.id), roomCode: String(x.code), at: Number(x.identity_mismatch_at), code: String(x.identity_mismatch_code), count: Number(x.identity_mismatch_count) }));
  const pending = (await pool.query(
    `SELECT DISTINCT r.code FROM tv_installations i JOIN tv_screens s ON s.id=i.tv_screen_id AND s.owner_id=i.owner_id AND s.active=1 JOIN rooms r ON r.id=s.room_id AND r.owner_id=s.owner_id
      WHERE i.owner_id=$1 AND i.status='PENDING' AND s.identity_mismatch_at IS NULL ORDER BY r.code`,
    [owner],
  )).rows.map((x) => String(x.code));
  return { mismatch, pending };
}
