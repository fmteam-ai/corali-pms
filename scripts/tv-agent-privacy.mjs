// v162 → v206: the check-out clearing run by the Corali TV app on its own TV (Self-ADB), database side. Moved here
// from lib/tv-privacy.ts (unchanged rules) so the identity checks can be tested on the real schema. Every function
// takes a client that supports BEGIN / COMMIT (lib/tv-privacy.ts hands in a pooled connection).
//
// v206 (Phase 1+2): a run is handed only to the room's VERIFIED installation holding the current binding version;
// the TV asks again («authorize») immediately before the destructive steps; its evidence is accepted only from the
// same installation and binding, and is judged as evidence v2 (UNKNOWN reads, hotel account, protected settings).
// A mismatch never clears, never turns READY and never deletes evidence: the job waits for the verified TV / staff.
import { createHash, randomBytes } from "node:crypto";
import { AGENT_LEASE_MS, AGENT_MIN_VERSION, agentOutcome, agentRetryDelayMs, APPROVED_PACKAGES, isRemovableGuestPackage, normalizeUninstallResult, STAFF_RECHECK_MS } from "./tv-privacy-core.mjs";
import { baselineState, mayClear } from "./tv-identity-core.mjs";
import { menuLockState } from "./tv-command-core.mjs";
import { classifyForCheckout, identityCount, identityPepper, isGuest, MAX_IDENTS, learnBaselineIdentities, forgetRemovedGuests, markIdentityHotel, parseTags, protectedIdentities, recordSightings, TAG } from "./tv-account-registry.mjs";
import { componentKey, COMPONENT_REPORT_MIN_VERSION, parseReportedCaps } from "./tv2-core.mjs";

/** v207 review: the longest an account step may keep a claimed job's lease alive (counted from the claim). */
export const ACCOUNT_RUN_MAX_MS = 60 * 60_000;

const sha = (v) => createHash("sha256").update(v).digest("hex");

/**
 * v206 review: a clearing report / authorize must carry the lease of a run this room's TV holds — checked BEFORE the
 * identity is evaluated, so someone with a copied room link cannot raise identity alerts or pending installations.
 */
export async function holdsLease(client, { owner, roomId, data, now = Date.now() }) {
  const jobId = Number(data?.jobId), token = typeof data?.leaseToken === "string" ? data.leaseToken : "";
  if (!Number.isSafeInteger(jobId) || jobId <= 0 || token.length < 32 || token.length > 128) return false;
  const r = await client.query(`SELECT 1 FROM tv_privacy_jobs WHERE owner_id=$1 AND room_id=$2 AND id=$3 AND status='RUNNING' AND claim_hash=$4 AND lease_until_ms>=$5`, [owner, roomId, jobId, sha(token), now]);
  return r.rows.length > 0;
}
const positive = (x) => (Number.isSafeInteger(Number(x)) && Number(x) > 0 ? Number(x) : null);
const validLease = (v) => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);

/** Another guest in the room since this check-out: no more clearing for the old job (late checkout / new check-in). */
export async function newGuestInRoom(client, j) {
  const rows = (await client.query(
    `SELECT id,status FROM bookings WHERE owner_id=$1 AND room_id=$2 AND (status='checked_in' OR COALESCE(checked_in_at,0)>$3)`,
    [j.owner_id, j.room_id, j.checkout_at_ms],
  )).rows;
  // (review 15/12/2026: the job's own guest moved back into this room and checked in again — their stay, never wiped)
  return rows.some((r) => Number(r.id) !== Number(j.booking_id) || r.status === "checked_in");
}

/**
 * The TV is still the room's active, enabled screen and the guest has left the room: the booking is checked out of it,
 * or (review 15/12/2026, H1) the checked-in guest was moved out of it — and is not back in it.
 */
export async function stillRegistered(client, j) {
  const tv = (await client.query(`SELECT 1 FROM tv_screens WHERE id=$1 AND owner_id=$2 AND room_id=$3 AND active=1 AND privacy_clear=1`, [j.tv_screen_id, j.owner_id, j.room_id])).rows.length;
  if (!tv) return false;
  const b = (await client.query(`SELECT status,room_id FROM bookings WHERE id=$1 AND owner_id=$2`, [j.booking_id, j.owner_id])).rows[0];
  if (!b) return false;
  const here = Number(b.room_id) === Number(j.room_id);
  if (here) return b.status === "checked_out";
  if (b.status !== "checked_in" && b.status !== "checked_out") return false;
  const moved = await client.query(
    `SELECT 1 FROM reservation_audit a WHERE a.owner_id=$1 AND a.booking_id=$2 AND a.action='move' AND (CASE WHEN a.before_json LIKE '{%}' THEN a.before_json::jsonb->>'status' END)='checked_in'
        AND (CASE WHEN a.before_json LIKE '{%}' THEN a.before_json::jsonb->>'room_id' END)=($3::bigint)::text AND ((CASE WHEN a.after_json LIKE '{%}' THEN a.after_json::jsonb->>'room_id' END)) IS DISTINCT FROM ($3::bigint)::text LIMIT 1`,
    [j.owner_id, j.booking_id, j.room_id],
  );
  return moved.rows.length > 0;
}

/**
 * The departed guest's stay IN THIS JOB'S ROOM (3rd/4th review 15/12/2026): it ends when they left the room — checked out
 * of it (the booking's check-out time; unknown → nothing is classified the guest's, red team 7b) or moved out of it (the
 * job's time: the booking has no check-out, or a later one from another room) — and starts at the check-in, or at the
 * last move INTO this room before that end (a guest who reached the room by a move — also A→B→C for B). { from, to };
 * { 0, 0 } when unknown or inconsistent (the TV then removes nothing).
 */
export async function stayWindow(client, owner, j) {
  const b = (await client.query(`SELECT checked_in_at,checked_out_at,room_id,room_assigned_at FROM bookings WHERE owner_id=$1 AND id=$2`, [owner, j.booking_id])).rows[0];
  if (!b) return { from: 0, to: 0 };
  const here = Number(b.room_id) === Number(j.room_id);
  const to = here ? Number(b.checked_out_at ?? 0) : Number(j.checkout_at_ms ?? 0);
  const checkedIn = Number(b.checked_in_at ?? 0);
  if (!(to > 0) || !(checkedIn > 0) || to < checkedIn) return { from: 0, to: 0 };
  const m = (await client.query(
    // (review 16/12/2026 LOW: a row whose before_json is not JSON is not taken as a move into the room — it would narrow the window)
    `SELECT max(a.created_at) AS t FROM reservation_audit a WHERE a.owner_id=$1 AND a.booking_id=$2 AND a.action='move' AND a.before_json LIKE '{%}'
        AND (CASE WHEN a.after_json LIKE '{%}' THEN a.after_json::jsonb->>'room_id' END)=($3::bigint)::text AND ((CASE WHEN a.before_json LIKE '{%}' THEN a.before_json::jsonb->>'room_id' END)) IS DISTINCT FROM ($3::bigint)::text
        AND a.created_at<=$4`,
    [owner, j.booking_id, j.room_id, to],
  )).rows[0];
  // (5th review LOW-1: a room given to an already checked-in guest without a move record — e.g. upgraded from «no
  //  room» — starts at that assignment; an assignment after the end is inconsistent → nothing)
  const assigned = here ? Number(b.room_assigned_at ?? 0) : 0;
  if (assigned > to) return { from: 0, to: 0 };
  const from = Math.max(checkedIn, Number(m?.t ?? 0), assigned);
  return from <= to ? { from, to } : { from: 0, to: 0 };
}

export async function blockJob(client, j, code) {
  await client.query(
    `UPDATE tv_privacy_jobs SET status=$3,error_code=$4,claim_hash=NULL,lease_until_ms=NULL,finished_at_ms=$5 WHERE owner_id=$1 AND id=$2`,
    [j.owner_id, j.id, code === "NEW_GUEST" ? "BLOCKED_NEW_GUEST" : "BLOCKED_UNREGISTERED", code, Date.now()],
  );
  await dropAccountRuns(client, j);
}

/** v207 review: the job's account-run rows go when the job ends (the next claim starts from none). */
async function dropAccountRuns(client, j) {
  await client.query(`DELETE FROM tv_privacy_account_runs WHERE owner_id=$1 AND job_id=$2`, [j.owner_id, j.id]);
}

/** The run's installation / binding is no longer the room's verified one: back to staff, nothing cleared or deleted. */
async function identityHold(client, j, now, code = "DEVICE_IDENTITY_MISMATCH", pending = "IDENTITY") {
  await client.query(
    `UPDATE tv_privacy_jobs SET status='NEEDS_STAFF',error_code=$4,claim_hash=NULL,lease_until_ms=NULL,next_retry_ms=$3,
            checks=jsonb_set(COALESCE(checks,'{}'::jsonb),'{pending}',$5::jsonb) WHERE owner_id=$1 AND id=$2`,
    [j.owner_id, j.id, now + STAFF_RECHECK_MS, code, JSON.stringify([pending])],
  );
  await dropAccountRuns(client, j);
  // A run handed out before v206 (no installation recorded: an old app) is no identity incident — only a hold.
  if (code === "DEVICE_IDENTITY_MISMATCH" && j.install_id) await client.query(`UPDATE tv_screens SET identity_mismatch_at=$3,identity_mismatch_code='CLEARING_IDENTITY_CHANGED',identity_mismatch_count=identity_mismatch_count+1 WHERE owner_id=$1 AND id=$2`, [j.owner_id, j.tv_screen_id, now]);
}
const holdFor = (j) => (j.install_id ? ["DEVICE_IDENTITY_MISMATCH", "IDENTITY"] : ["LEGACY_RUN", "IDENTITY"]);

/**
 * The run is still this installation's and the installation is still the room's verified one (same binding) — the
 * screen row is read again inside the transaction (FOR SHARE), so a binding changed meanwhile is seen.
 */
async function sameRun(client, j, identity) {
  if (!(mayClear(identity) && j.install_id && j.install_id === identity.installId
    && Number(j.binding_version) === Number(identity.binding) && Number(j.tv_screen_id) === Number(identity.screenId))) return false;
  const s = (await client.query(`SELECT install_id,binding_version FROM tv_screens WHERE owner_id=$1 AND id=$2 FOR SHARE`, [j.owner_id, j.tv_screen_id])).rows[0];
  return Boolean(s) && s.install_id === identity.installId && Number(s.binding_version) === Number(identity.binding);
}

/** The settings lock compared as its derived state (LOCKED / PARTIAL / UNLOCKED) at the baseline and now. */
export function lockComparison(p) {
  const now = typeof p?.lockNow === "string" ? menuLockState(p.lockNow) : "UNKNOWN";
  const was = typeof p?.lockBase === "string" ? menuLockState(p.lockBase) : "UNKNOWN";
  if (now === "UNKNOWN" || was === "UNKNOWN") return "UNKNOWN";
  return now === was ? "SAME" : "CHANGED";
}

/**
 * From the TV's 20-second check: the room's pending clearing (once per lease), or null.
 * identity: checkIdentity(…) of this request — only a VERIFIED installation gets a run.
 */
/** How long a job with guest-account removal waits for the automatic language command to reach the TV. */
export const LANGUAGE_WAIT_MS = 15 * 60_000;
/** An automatic SET_LANGUAGE for this room still waiting or delivered (not reported), queued less than LANGUAGE_WAIT_MS ago. */
export async function autoLanguagePending(c, owner, roomId, now = Date.now()) {
  return (await c.query(
    `SELECT 1 FROM tv_screen_commands WHERE owner_id=$1 AND room_id=$2 AND command='SET_LANGUAGE' AND source='auto'
      AND status IN ('PENDING','DELIVERED') AND created_at>$3 AND expires_at>$4 LIMIT 1`,
    [owner, roomId, now - LANGUAGE_WAIT_MS, now])).rows.length > 0;
}

export async function claimAgentJob(client, { owner, roomId, version, identity, onlyJobId = null, now = Date.now() }) {
  if (version === null || version === undefined || version < AGENT_MIN_VERSION || !mayClear(identity)) return null;
  await client.query("BEGIN");
  try {
    const j = (await client.query(
      `SELECT j.*,COALESCE(d.privacy_remove_profiles,0) AS remove_profiles,COALESCE(d.privacy_remove_accounts,0) AS remove_accounts FROM tv_privacy_jobs j JOIN tv_screens s ON s.id=j.tv_screen_id AND s.owner_id=j.owner_id
        LEFT JOIN tv_devices d ON d.owner_id=s.owner_id AND d.tv_screen_id=s.id AND d.status='ACTIVE' AND s.install_id='tv2:'||d.device_id
        WHERE j.owner_id=$1 AND j.room_id=$2 AND j.executor='tv_agent' AND s.active=1 AND s.privacy_clear=1 AND s.privacy_executor='tv_agent'
          AND s.id=$4 AND s.install_id=$5 AND s.binding_version=$6
          AND (j.status='QUEUED' OR (j.status IN ('RETRY_PENDING','NEEDS_STAFF') AND COALESCE(j.next_retry_ms,0)<=$3) OR (j.status='RUNNING' AND j.lease_until_ms<$3))
          -- v206 review: a clearing reception settled by hand («Ελέγχθηκε») is not run again (its re-run would wipe the
          -- staff check and block the room again); «Επανάληψη» clears the staff check and re-queues it.
          AND j.staff_checked_at_ms IS NULL
          -- v207 supervised cleanup trial: only the ONE job the central administrator opened it for
          AND ($7::bigint IS NULL OR j.id=$7::bigint)
        ORDER BY j.id ASC FOR UPDATE OF j SKIP LOCKED LIMIT 1`,
      [owner, roomId, now, identity.screenId, identity.installId, identity.binding, onlyJobId],
    )).rows[0];
    if (!j) { await client.query("COMMIT"); return null; }
    if (await newGuestInRoom(client, j)) { await blockJob(client, j, "NEW_GUEST"); await client.query("COMMIT"); return null; }
    if (!(await stillRegistered(client, j))) { await blockJob(client, j, "TV_OR_CHECKOUT_NOT_VALID"); await client.query("COMMIT"); return null; }
    // 16/12/2026 review (MEDIUM-2): the account screens are read in English. With guest-account removal on, the job waits
    // (at most LANGUAGE_WAIT_MS) while the automatic check-out language (SET_LANGUAGE → English) is still on its way to the TV
    // (after the NEW_GUEST / validity blocks, so those are shown at once; any final status of the command, or the cap, releases it).
    if (Number(j.remove_accounts) === 1 && await autoLanguagePending(client, owner, roomId, now)) { await client.query("COMMIT"); return null; }
    const leaseToken = randomBytes(32).toString("hex");
    await client.query(
      `UPDATE tv_privacy_jobs SET status='RUNNING',attempt_count=attempt_count+1,claim_hash=$3,lease_until_ms=$4,started_at_ms=COALESCE(started_at_ms,$5),install_id=$6,binding_version=$7,authorized_at_ms=NULL WHERE owner_id=$1 AND id=$2`,
      [owner, j.id, sha(leaseToken), now + AGENT_LEASE_MS, now, identity.installId, identity.binding],
    );
    await client.query(`DELETE FROM tv_privacy_account_runs WHERE owner_id=$1 AND job_id=$2`, [owner, j.id]);
    await client.query(`INSERT INTO tv_privacy_account_runs(owner_id,job_id,run,state,updated_at_ms) VALUES($1,$2,'claim','L',$3)`, [owner, j.id, now]);
    // Guest-installed apps an admin approved for removal (one by one in the PMS), carried out in the same run.
    const un = (await client.query(
      `UPDATE tv_privacy_uninstalls SET status='RUNNING',attempt_count=attempt_count+1 WHERE owner_id=$1 AND job_id=$2 AND status IN ('APPROVED','RUNNING') RETURNING id,package`,
      [owner, j.id],
    )).rows.filter((u) => isRemovableGuestPackage(u.package)).map((u) => ({ id: Number(u.id), package: String(u.package) }));
    // certification gates: the hotel's EXPLICIT PROTECTED IDENTITIES (+ the secret to compute them) — the TV never
    // removes an account whose identity is listed, whatever its class. The secret goes with every job (so every TV's
    // baseline identities are learned, also with the switch off); the list only when the account switch is on.
    // review 15/12/2026 (MED-1): an app is removed only if it was INSTALLED DURING THIS STAY (check-in → check-out, the
    // TV compares each app's own install time) — an app the hotel adds later, or a firmware app, is only cleared
    const { from: stayFrom, to: stayTo } = await stayWindow(client, owner, j);
    // (4th review NIT: an end in the future — a skewed time — never widens the window)
    const guestAppsWindow = stayFrom > 0 && stayTo >= stayFrom && stayTo <= now ? { removeGuestApps: true, guestAppsFrom: stayFrom, guestAppsTo: stayTo } : { removeGuestApps: false };
    const ids = { idPepper: await identityPepper(client, owner), ...(Number(j.remove_accounts) === 1 ? { protectedIds: (await protectedIdentities(client, owner)).map((x) => x.ident) } : {}) };
    await client.query("COMMIT");
    // The TV checks these against its own installation / binding / room before it changes anything.
    // 1.28: the room's «remove guest profiles» switch (off by default) — older apps ignore it
    return { id: Number(j.id), leaseToken, packages: [...APPROVED_PACKAGES], uninstall: un, ...guestAppsWindow, installId: identity.installId, bindingVersion: identity.binding, screenId: identity.screenId, roomCode: identity.roomCode, removeProfiles: Number(j.remove_profiles) === 1, removeAccounts: Number(j.remove_accounts) === 1, ...ids };
  } catch (e) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw e;
  }
}

async function leasedJob(client, owner, roomId, data, now) {
  const jobId = positive(data?.jobId);
  if (!jobId || !validLease(data?.leaseToken)) return { error: "INVALID_LEASE" };
  const j = (await client.query(`SELECT * FROM tv_privacy_jobs WHERE owner_id=$1 AND id=$2 AND room_id=$3 AND executor='tv_agent' FOR UPDATE`, [owner, jobId, roomId])).rows[0];
  if (!j || j.status !== "RUNNING" || j.claim_hash !== sha(data.leaseToken) || Number(j.lease_until_ms) <= now) return { error: "NO_VALID_LEASE" };
  return { j };
}

/**
 * v206: POST /privacy {op:"authorize"} — immediately before the TV clears anything: the lease, the booking, the room
 * (no new guest) and the installation / binding are all still valid. { allowed, error? }.
 */
export async function authorizeAgentJob(client, { owner, roomId, data, identity, now = Date.now() }) {
  // v207 account cleanup: the TV names the step it is about to take ("accounts", then "account-first" / "account-confirm"
  // right before each destructive confirmation). Anything else is refused before the lease is even looked at.
  // red team: exactly these three; the two account steps carry the run (a hash of the TV's run nonce, 32 hex).
  if (data?.step !== undefined && !(typeof data.step === "string" && /^(accounts|account-first|account-confirm)$/.test(data.step))) return { allowed: false, error: "INVALID_STEP" };
  const accountStep = data?.step === "account-first" || data?.step === "account-confirm";
  if (accountStep && !(typeof data.run === "string" && /^[0-9a-f]{32}$/.test(data.run))) return { allowed: false, error: "INVALID_RUN" };
  await client.query("BEGIN");
  try {
    const { j, error } = await leasedJob(client, owner, roomId, data, now);
    if (!j) { await client.query("COMMIT"); return { allowed: false, error }; }
    if (!(await sameRun(client, j, identity))) { await identityHold(client, j, now, ...holdFor(j)); await client.query("COMMIT"); return { allowed: false, error: "DEVICE_IDENTITY_MISMATCH" }; }
    if (await newGuestInRoom(client, j)) { await blockJob(client, j, "NEW_GUEST"); await client.query("COMMIT"); return { allowed: false, error: "NEW_GUEST" }; }
    if (!(await stillRegistered(client, j))) { await blockJob(client, j, "TV_OR_CHECKOUT_NOT_VALID"); await client.query("COMMIT"); return { allowed: false, error: "UNREGISTERED" }; }
    // The server's own baseline check before anything is cleared: the TV's saved baseline must be of this binding.
    const sb = (await client.query(`SELECT privacy_baseline_binding,binding_version FROM tv_screens WHERE owner_id=$1 AND id=$2`, [owner, j.tv_screen_id])).rows[0];
    if (!sb || sb.privacy_baseline_binding === null || Number(sb.privacy_baseline_binding) !== Number(sb.binding_version)) {
      await identityHold(client, j, now, "BASELINE_OUTDATED", "BASELINE_BINDING");
      await client.query("COMMIT");
      return { allowed: false, error: "BASELINE_OUTDATED" };
    }
    // 1.28: the room's «remove guest profiles» switch NOW (the TV asks again right before removing a profile, so an
    // admin turning it off during the run is obeyed), and how long the departed guest's stay lasted: a profile counts
    // as the guest's only if Android created it within the stay (-1: unknown → no profile is removed).
    const x = (await client.query(
      `SELECT COALESCE(d.privacy_remove_profiles,0) AS rp,COALESCE(d.privacy_remove_accounts,0) AS ra,d.app_version AS av,d.caps_json AS caps,b.checked_in_at,b.checked_out_at FROM tv_screens s
         LEFT JOIN tv_devices d ON d.owner_id=s.owner_id AND d.tv_screen_id=s.id AND d.status='ACTIVE' AND s.install_id='tv2:'||d.device_id
         LEFT JOIN bookings b ON b.owner_id=s.owner_id AND b.id=$3
        WHERE s.owner_id=$1 AND s.id=$2`,
      [owner, j.tv_screen_id, j.booking_id],
    )).rows[0];
    const ra = Number(x?.ra ?? 0) === 1;
    // final quality gate (review 2): from 1.29 every account step names the account-cleanup APK installed NOW; it must be
    // the one the TV last reported (the certified scope is judged on that report) — a replaced APK stops the run here
    if ((accountStep || data?.step === "accounts") && Number(x?.av) >= COMPONENT_REPORT_MIN_VERSION) {
      const now0 = componentKey(data?.component);
      let rep; try { rep = parseReportedCaps(JSON.parse(String(x?.caps || "{}"))).privacy_cleanup?.component; } catch { rep = undefined; }
      if (now0 === undefined || rep === undefined || now0 !== rep) { await client.query("COMMIT"); return { allowed: false, error: "COMPONENT_CHANGED", removeAccounts: ra }; }
    }
    // review: a destructive account step with the switch OFF is refused here too (not only by the TV reading removeAccounts)
    if (accountStep && !ra) { await client.query("COMMIT"); return { allowed: false, error: "ACCOUNTS_DISABLED", removeAccounts: false }; }
    // certification review: more protected identities than the TV is sent → the identity override is incomplete → no account step
    if ((accountStep || data?.step === "accounts") && ra && (await identityCount(client, owner)) > MAX_IDENTS) { await client.query("COMMIT"); return { allowed: false, error: "IDENTITIES_OVER_CAP", removeAccounts: ra }; }
    // (v207 final: the earlier blanket «BASELINE_BEFORE_UNLOCK» refusal is replaced by the registry's per-account check —
    // an account that appeared while Settings was unlocked is never classified GUEST; re-saving the baseline after every
    // maintenance unlock is no longer needed, and must not be: a baseline saved during a stay would make the guest's
    // account «the hotel's».)
    // v207 final: the account to remove must be classified GUEST in the hotel-account registry of this installation
    // (proven to have appeared during the departed guest's stay, or staff said so) — never «not in the baseline» alone
    // review: «account-confirm» names the account again — it must be the run's own (bound at «first») and STILL GUEST (staff
    // marking it HOTEL between the two steps is obeyed)
    if (accountStep && !(typeof data.target === "string" && TAG.test(data.target) && (await isGuest(client, { owner, installId: j.install_id, tag: data.target, screenId: j.tv_screen_id, now })))) {
      await client.query("COMMIT"); return { allowed: false, error: "TARGET_NOT_GUEST", removeAccounts: ra };
    }
    // v207 account cleanup: «account-confirm» only for the current run that got «account-first», once; a confirmed
    // run is never reused (review: no replay of an older run after a newer one was confirmed)
    if (accountStep) {
      const rs = (await client.query(`SELECT state,target FROM tv_privacy_account_runs WHERE owner_id=$1 AND job_id=$2 AND run=$3`, [owner, j.id, data.run])).rows[0];
      const state = rs ? String(rs.state) : "";
      if (state === "C") { await client.query("COMMIT"); return { allowed: false, error: "RUN_ALREADY_CONFIRMED" }; }
      if (data.step === "account-confirm" && state !== "F") { await client.query("COMMIT"); return { allowed: false, error: "RUN_NOT_FIRST" }; }
      if (data.step === "account-confirm" && String(rs.target ?? "") !== data.target) { await client.query("COMMIT"); return { allowed: false, error: "TARGET_NOT_GUEST", removeAccounts: ra }; }
      if (data.step === "account-first") {
        await client.query(`UPDATE tv_privacy_account_runs SET state='X',updated_at_ms=$4 WHERE owner_id=$1 AND job_id=$2 AND state='F' AND run<>$3`, [owner, j.id, data.run, now]);
        await client.query(
          `INSERT INTO tv_privacy_account_runs(owner_id,job_id,run,state,updated_at_ms,target) VALUES($1,$2,$3,'F',$4,$5) ON CONFLICT (owner_id,job_id,run) DO UPDATE SET state='F',updated_at_ms=EXCLUDED.updated_at_ms,target=EXCLUDED.target`,
          [owner, j.id, data.run, now, data.target]);
      } else await client.query(`UPDATE tv_privacy_account_runs SET state='C',updated_at_ms=$4 WHERE owner_id=$1 AND job_id=$2 AND run=$3`, [owner, j.id, data.run, now]);
    }
    // Recorded: a READY is accepted only for a lease whose run asked here before changing anything. Red team: the
    // account step can take several minutes per account — an authorize that names a step extends the lease (never
    // shortens it), review: never beyond ACCOUNT_RUN_MAX_MS after the claim (a looping TV cannot hold the job forever).
    const cl = data?.step !== undefined ? (await client.query(`SELECT updated_at_ms AS t FROM tv_privacy_account_runs WHERE owner_id=$1 AND job_id=$2 AND run='claim'`, [owner, j.id])).rows[0] : undefined;
    if (cl) await client.query(
      `UPDATE tv_privacy_jobs SET authorized_at_ms=$3,lease_until_ms=GREATEST(lease_until_ms,LEAST($4::bigint,$5::bigint)) WHERE owner_id=$1 AND id=$2`,
      [owner, j.id, now, now + AGENT_LEASE_MS, Number(cl.t) + ACCOUNT_RUN_MAX_MS]);
    else await client.query(`UPDATE tv_privacy_jobs SET authorized_at_ms=$3 WHERE owner_id=$1 AND id=$2`, [owner, j.id, now]);
    // (3rd review MED-1: the stay in THIS room — a guest moved out of it has no check-out time yet)
    const { from: ci, to: co } = await stayWindow(client, owner, j);
    // v207 final: the «accounts» step carries the TV's account list as read now (salted tags): recorded, then every
    // account is classified against the departed guest's stay. Only GUEST tags may be removed; HOTEL ones are protected.
    let registry = null;
    if (data?.step === "accounts" && ra) {
      const seen = parseTags(data.seen);
      if (seen) await recordSightings(client, { owner, installId: j.install_id, tags: seen, now });
      // certification gates: accounts the TV found to carry a protected identity are HOTEL (explicit identity wins)
      const pt = parseTags(data.protectedTags);
      if (seen && pt) await markIdentityHotel(client, { owner, installId: j.install_id, tags: pt.filter((t) => seen.includes(t)), now });
      registry = await classifyForCheckout(client, { owner, installId: j.install_id, screenId: j.tv_screen_id, jobId: j.id, ci, co, now });
      // post-certification red team: on Google TV the component switches to the hotel account before removing an
      // ACTIVE guest account. If no account the TV sees now is classified HOTEL, the account it would switch to could be
      // an unclassified one → nothing is removed this run (every guest account stays, reported as unclassified → staff).
      if (registry.guest.length > 0 && !(seen ?? []).some((t) => registry.hotel.includes(t))) {
        registry = { guest: [], hotel: registry.hotel, unknown: [...registry.unknown, ...registry.guest], hotelNotSeen: true };
      }
    }
    await client.query("COMMIT");
    // final review (red team): the window ends at the CHECK-OUT — a profile created after it (staff, the next guest) is
    // not the departed guest's; the TV keeps it. Unknown / inconsistent times → -1 → nothing removed.
    const valid = ci > 0 && co >= ci && co <= now;
    return { allowed: true, removeProfiles: Number(x?.rp ?? 0) === 1, removeAccounts: ra, guestStayMs: valid ? now - ci : -1, checkoutAgoMs: valid ? now - co : -1, ...(registry ? { guestAccounts: registry.guest, hotelAccounts: registry.hotel } : {}) };
  } catch (e) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw e;
  }
}

/**
 * POST /privacy: the TV's evidence for one run. identity: checkIdentity(…) of this request; policy: SAME | CHANGED |
 * NONE (the room's sound policy is the one the TV applied). Returns { ok, status?, error? }.
 */
export async function reportAgentJob(client, { owner, roomId, data, identity, policy = "NONE", trial = false, now = Date.now() }) {
  await client.query("BEGIN");
  try {
    const { j, error } = await leasedJob(client, owner, roomId, data, now);
    if (!j) { await client.query("COMMIT"); return { ok: false, error }; }
    if (await newGuestInRoom(client, j)) { await blockJob(client, j, "NEW_GUEST"); await client.query("COMMIT"); return { ok: true, status: "BLOCKED_NEW_GUEST" }; }
    // Evidence only from the installation / binding the run was handed to, and still the room's verified TV.
    if (!(await sameRun(client, j, identity))) { await identityHold(client, j, now, ...holdFor(j)); await client.query("COMMIT"); return { ok: false, error: "DEVICE_IDENTITY_MISMATCH", status: "NEEDS_STAFF" }; }
    // v206 review: clearing switched off / screen deactivated / departure undone between authorize and report → no READY.
    if (!(await stillRegistered(client, j))) { await blockJob(client, j, "TV_OR_CHECKOUT_NOT_VALID"); await client.query("COMMIT"); return { ok: true, status: "BLOCKED_UNREGISTERED" }; }
    const screen = (await client.query(`SELECT s.id,s.install_id,s.binding_version,s.privacy_baseline_binding,r.code AS room_code FROM tv_screens s JOIN rooms r ON r.id=s.room_id AND r.owner_id=s.owner_id WHERE s.owner_id=$1 AND s.id=$2`, [owner, j.tv_screen_id])).rows[0];
    // The baseline must be this room's, this installation's and this binding's — computed here, never taken from the TV.
    // The TV's own baseline description is also cross-checked with the binding it reported in its checks (bb=).
    let bs = data.baseline === true
      ? baselineState({ screen: { id: Number(screen.id), installId: screen.install_id, binding: Number(screen.binding_version), roomCode: String(screen.room_code) }, baseline: data.baselineBinding })
      : (["OUTDATED", "WRONG_ROOM", "WRONG_INSTALLATION"].includes(String(data.baselineState)) ? String(data.baselineState) : "MISSING");
    if (bs === "VALID" && Number(screen.privacy_baseline_binding ?? -1) !== Number(screen.binding_version)) bs = "OUTDATED";
    const prot = data.protected && typeof data.protected === "object" ? data.protected : {};
    const lockState = typeof prot.lockNow === "string" ? menuLockState(prot.lockNow) : "UNKNOWN";
    let out = agentOutcome({ ...data, baselineState: bs, protected: { ...prot, lock: lockComparison(prot) } }, { v2: true, identity: "VERIFIED", policy, lockState });
    if (out.status === "READY" && !(Number(j.authorized_at_ms) > 0)) out = { ...out, status: "NEEDS_STAFF", code: "NOT_AUTHORIZED", pending: ["AUTHORIZE"] };
    // supervised cleanup trial: the capability is NOT verified, so the room is never shown clean from it — staff
    // look at the evidence (NEEDS STAFF), whatever the TV measured
    if (trial === true && out.status === "READY") out = { ...out, status: "NEEDS_STAFF", code: "CLEANUP_TRIAL_RESULT", pending: [...(out.pending ?? []).filter((x) => x !== "CLEANUP_TRIAL_RESULT"), "CLEANUP_TRIAL_RESULT"] };
    // v207 review: an account removal the PMS never confirmed (no «account-confirm» per removed account) is reported to
    // staff, whatever the TV says — the evidence must match what this server authorized.
    if (Number(out.checks.accountsRemoved ?? 0) > 0 || out.checks.accountRemoval === "REMOVED_VERIFIED") {
      const confirmed = Number((await client.query(`SELECT count(DISTINCT target)::int AS n FROM tv_privacy_account_runs WHERE owner_id=$1 AND job_id=$2 AND state='C'`, [owner, j.id])).rows[0].n);
      if (confirmed < Math.max(1, Number(out.checks.accountsRemoved ?? 0))) out = { ...out, status: "NEEDS_STAFF", code: "ACCOUNT_REMOVAL_UNAUTHORIZED", pending: [...(out.pending ?? []).filter((x) => x !== "ACCOUNT_REMOVAL_UNAUTHORIZED"), "ACCOUNT_REMOVAL_UNAUTHORIZED"] };
    }
    // owner 16/12/2026: guest accounts removed and verified gone are forgotten — a returning guest is judged afresh
    // (a supervised trial's result counts too: REMOVED_VERIFIED is the TV's own fresh read of every user, and the
    // owner reviews that result before the capability is certified)
    if (out.checks.accountRemoval === "REMOVED_VERIFIED" && out.code !== "ACCOUNT_REMOVAL_UNAUTHORIZED" && j.install_id) {
      const gone = (await client.query(`SELECT DISTINCT target FROM tv_privacy_account_runs WHERE owner_id=$1 AND job_id=$2 AND state='C' AND target IS NOT NULL`, [owner, j.id])).rows.map((r) => String(r.target));
      await forgetRemovedGuests(client, { owner, installId: String(j.install_id), tags: gone, jobId: Number(j.id), now });
    }
    const attempts = Number(j.attempt_count) || 1;
    const next = out.status === "RETRY_PENDING" ? now + agentRetryDelayMs(attempts) : out.status === "NEEDS_STAFF" ? now + STAFF_RECHECK_MS : null;
    const adbOk = out.checks.adb === "PASS";
    await client.query(
      `UPDATE tv_privacy_jobs SET status=$3::text,error_code=$4,checks=$5::jsonb,package_results=CASE WHEN $10::boolean THEN $6::jsonb ELSE package_results END,added_packages=CASE WHEN $10::boolean THEN $7::jsonb ELSE added_packages END,next_retry_ms=$8::bigint,
              ready_at_ms=CASE WHEN $3::text='READY' THEN $9::bigint ELSE NULL END,finished_at_ms=$9::bigint,claim_hash=NULL,lease_until_ms=NULL,
              staff_checked_at_ms=CASE WHEN $10::boolean AND $3::text<>'READY' THEN NULL ELSE staff_checked_at_ms END,
              staff_checked_by=CASE WHEN $10::boolean AND $3::text<>'READY' THEN NULL ELSE staff_checked_by END WHERE owner_id=$1 AND id=$2`,
      [owner, j.id, out.status, out.code, JSON.stringify({ ...out.checks, pending: out.pending }),
       JSON.stringify(out.checks.apps.filter((a) => a.status !== "MISSING").map((a) => ({ package: a.package, status: a.status, code: "" }))),
       JSON.stringify(out.checks.guestApps.map((g) => g.package)), next, now, adbOk],
    );
    await dropAccountRuns(client, j);
    // certification gates: the identities of the TV's guest-free baseline accounts → protected hotel-wide (only for a
    // valid baseline of this binding, saved with the room empty)
    if (bs === "VALID" && Array.isArray(data.baselineIds)) await learnBaselineIdentities(client, { owner, screenId: Number(j.tv_screen_id), idents: data.baselineIds, now });
    const un = Array.isArray(data.uninstall) ? data.uninstall.slice(0, 30) : [];
    for (const u of un) {
      const id = positive(u?.id);
      if (!id) continue;
      const r = normalizeUninstallResult({ status: u.status, code: u.code });
      await client.query(`UPDATE tv_privacy_uninstalls SET status=$4,error_code=$5,finished_at_ms=$6 WHERE owner_id=$1 AND job_id=$2 AND id=$3 AND status='RUNNING'`, [owner, j.id, id, r.status, r.code, now]);
    }
    await client.query(`UPDATE tv_privacy_uninstalls SET status='APPROVED' WHERE owner_id=$1 AND job_id=$2 AND status='RUNNING'`, [owner, j.id]);
    await client.query("COMMIT");
    return { ok: true, status: out.status };
  } catch (e) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw e;
  }
}
