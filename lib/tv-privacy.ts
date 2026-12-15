// Corali TV — guest app data clearing at check-out (v161). Server side of the bridge used by the hotel's on-prem
// gateway (tools/tv-privacy-gateway). Ported from the "Unified Staging" kit (pms/lib/tv-privacy-server.mjs) onto the
// PMS's own database pool, env and permissions; rooms are enabled per TV in PMS → Corali TV (tv_screens.privacy_clear)
// instead of an env list. The gateway authenticates with TV_PRIVACY_BRIDGE_TOKEN (runtime.env, never in the browser).
import { parseTags, protectedIdentities, recordSightings, registerBaseline, staffClassify } from "../scripts/tv-account-registry.mjs";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { PoolClient } from "pg";
import { db, withTransaction } from "@/lib/db";
import { env } from "@/lib/env";
import { APPROVED_PACKAGES, classifyResults, isRemovableGuestPackage, LEASE_MS, MAX_ATTEMPTS, normalizeAppResult, normalizeUninstallResult } from "../scripts/tv-privacy-core.mjs";
import { authorizeAgentJob, blockJob, claimAgentJob, holdsLease, newGuestInRoom, reportAgentJob, stillRegistered, type AgentPrivacyTask } from "../scripts/tv-agent-privacy.mjs";
import { checkIdentity, type TvIdentity } from "../scripts/tv-identity.mjs";
import { deviceAccess, legacyPairingRequest, touchLegacyPairing, type TvAccess } from "../scripts/tv-device-auth.mjs";
import { queueCommand, soundPolicies } from "@/lib/tv-commands";
import { activeTrials, cleanupAllowance, deviceAllows, deviceCapabilities, languageAutoPlan, recordLanguageAuto, relockAllowed, selfCheckCommandIds, selfCheckTick, sessionAccess, trialAllows, SELFCHECK_ACTOR } from "../scripts/tv2.mjs";
import { commandAllowed, parseReportedCaps } from "../scripts/tv2-core.mjs";
import { pilotAvailable } from "@/lib/tv-pilot";

type Job = Record<string, unknown> & { id: string | number; owner_id: string; booking_id: string | number; room_id: string | number; tv_screen_id: string | number; checkout_at_ms: string | number };

const sha = (v: string) => createHash("sha256").update(v).digest("hex");
const positive = (x: unknown) => (Number.isSafeInteger(Number(x)) && Number(x) > 0 ? Number(x) : null);

/** The bridge is on only in the PMS role with a strong token (≥ 32 characters). */
export function bridgeConfig(): { token: string; owner: string } | null {
  const token = process.env.TV_PRIVACY_BRIDGE_TOKEN ?? "";
  if (process.env.APP_ROLE === "booking" || token.length < 32) return null;
  return { token, owner: env().PMS_OWNER_ID };
}

/** Constant-time bearer check. */
export function authorizeToken(header: string | null, expected: string): boolean {
  if (!header?.startsWith("Bearer ")) return false;
  const provided = header.slice(7);
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(provided, "utf8"), Buffer.from(expected, "utf8"));
}

async function allowedRooms(client: PoolClient, owner: string): Promise<number[]> {
  // v162: rooms whose TV clears itself (Corali TV 1.13, «tv_agent») are not the gateway's.
  return (await client.query(`SELECT room_id FROM tv_screens WHERE owner_id=$1 AND active=1 AND privacy_clear=1 AND privacy_executor='gateway'`, [owner])).rows.map((r) => Number(r.room_id));
}

const block = (client: PoolClient, j: Job, code: "NEW_GUEST" | "TV_OR_CHECKOUT_NOT_VALID") => blockJob(client, j, code);

async function claim(client: PoolClient, owner: string) {
  await client.query("BEGIN");
  try {
    const now = Date.now();
    await client.query(
      `UPDATE tv_privacy_jobs SET status='UNVERIFIED',error_code='LEASE_EXHAUSTED',finished_at_ms=$2,claim_hash=NULL,lease_until_ms=NULL
        WHERE owner_id=$1 AND status='RUNNING' AND lease_until_ms<$2 AND attempt_count>=$3`,
      [owner, now, MAX_ATTEMPTS],
    );
    const rooms = await allowedRooms(client, owner);
    const j = (await client.query(
      `SELECT * FROM tv_privacy_jobs WHERE owner_id=$1 AND room_id=ANY($2::bigint[]) AND executor='gateway' AND staff_checked_at_ms IS NULL
         AND (status='QUEUED' OR (status='RUNNING' AND lease_until_ms<$3 AND attempt_count<$4))
       ORDER BY id ASC FOR UPDATE SKIP LOCKED LIMIT 1`,
      [owner, rooms, now, MAX_ATTEMPTS],
    )).rows[0] as Job | undefined;
    if (!j) { await client.query("COMMIT"); return { job: null }; }
    if (await newGuestInRoom(client, j)) { await block(client, j, "NEW_GUEST"); await client.query("COMMIT"); return { job: null }; }
    if (!(await stillRegistered(client, j))) { await block(client, j, "TV_OR_CHECKOUT_NOT_VALID"); await client.query("COMMIT"); return { job: null }; }
    const leaseToken = randomBytes(32).toString("hex");
    await client.query(
      `UPDATE tv_privacy_jobs SET status='RUNNING',attempt_count=attempt_count+1,claim_hash=$3,lease_until_ms=$4,started_at_ms=COALESCE(started_at_ms,$5) WHERE owner_id=$1 AND id=$2`,
      [owner, j.id, sha(leaseToken), now + LEASE_MS, now],
    );
    await client.query("COMMIT");
    return { job: { id: Number(j.id), roomId: Number(j.room_id), screenId: Number(j.tv_screen_id), bookingId: Number(j.booking_id), packages: [...APPROVED_PACKAGES], leaseToken } };
  } catch (e) { await client.query("ROLLBACK"); throw e; }
}

type LeaseData = { jobId?: unknown; leaseToken?: unknown; results?: unknown; dryRun?: unknown; securityBlocked?: unknown; addedPackages?: unknown; taskId?: unknown; status?: unknown; code?: unknown };

async function withLease(client: PoolClient, op: "authorize" | "report", owner: string, data: LeaseData) {
  const jobId = positive(data.jobId);
  if (!jobId || typeof data.leaseToken !== "string" || !/^[0-9a-f]{64}$/.test(data.leaseToken)) return { allowed: false, error: "INVALID_LEASE" };
  await client.query("BEGIN");
  try {
    const rooms = await allowedRooms(client, owner);
    const j = (await client.query(`SELECT * FROM tv_privacy_jobs WHERE owner_id=$1 AND id=$2 AND room_id=ANY($3::bigint[]) AND executor='gateway' FOR UPDATE`, [owner, jobId, rooms])).rows[0] as Job | undefined;
    if (!j || j.status !== "RUNNING" || j.claim_hash !== sha(data.leaseToken) || Number(j.lease_until_ms) <= Date.now()) { await client.query("COMMIT"); return { allowed: false, error: "NO_VALID_LEASE" }; }
    if (await newGuestInRoom(client, j)) { await block(client, j, "NEW_GUEST"); await client.query("COMMIT"); return { allowed: false, error: "NEW_GUEST" }; }
    if (!(await stillRegistered(client, j))) { await block(client, j, "TV_OR_CHECKOUT_NOT_VALID"); await client.query("COMMIT"); return { allowed: false, error: "UNREGISTERED" }; }
    if (op === "authorize") { await client.query("COMMIT"); return { allowed: true }; }
    const given = Array.isArray(data.results) && data.results.length <= APPROVED_PACKAGES.length ? data.results : [];
    const safe = given.map(normalizeAppResult);
    let status = data.securityBlocked === true ? "BLOCKED_SECURITY" : classifyResults(safe, data.dryRun === true);
    // An ADB "Success" is never proof of an OS account removal or a complete sign-out.
    if (status === "CLEARED_LOCAL_NEEDS_REVIEW" && safe.every((r) => r.status === "NOT_INSTALLED")) status = "UNVERIFIED";
    // Guest-installed apps reported by the gateway: only plain, non-protected package ids are kept (max 30).
    const added = Array.isArray(data.addedPackages) ? [...new Set(data.addedPackages.filter((p) => isRemovableGuestPackage(p)))].slice(0, 30) : [];
    await client.query(
      // v205: a new automatic result replaces any earlier manual staff check (a check made before this clearing
      // proves nothing about it; a later failure must not stay «settled»).
      `UPDATE tv_privacy_jobs SET status=$3,package_results=$4::jsonb,error_code=$5,claim_hash=NULL,lease_until_ms=NULL,finished_at_ms=$6,added_packages=$7::jsonb,staff_checked_at_ms=NULL,staff_checked_by=NULL WHERE owner_id=$1 AND id=$2`,
      [owner, j.id, status, JSON.stringify(safe), status === "CLEARED_LOCAL_NEEDS_REVIEW" ? "ACCOUNT_REVIEW_REQUIRED" : status, Date.now(), JSON.stringify(added)],
    );
    await client.query("COMMIT");
    return { status };
  } catch (e) { await client.query("ROLLBACK"); throw e; }
}

/** Next admin-approved removal of a guest-installed app (one at a time), after the same safety checks as clearing. */
async function claimUninstall(client: PoolClient, owner: string) {
  await client.query("BEGIN");
  try {
    const now = Date.now();
    await client.query(`UPDATE tv_privacy_uninstalls SET status='FAILED',error_code='LEASE_EXHAUSTED',finished_at_ms=$2,claim_hash=NULL,lease_until_ms=NULL WHERE owner_id=$1 AND status='RUNNING' AND lease_until_ms<$2 AND attempt_count>=$3`, [owner, now, MAX_ATTEMPTS]);
    const rooms = await allowedRooms(client, owner);
    const t = (await client.query(
      `SELECT u.*,j.booking_id,j.checkout_at_ms,j.tv_screen_id FROM tv_privacy_uninstalls u JOIN tv_privacy_jobs j ON j.id=u.job_id AND j.owner_id=u.owner_id
        WHERE u.owner_id=$1 AND u.room_id=ANY($2::bigint[]) AND j.executor='gateway' AND (u.status='APPROVED' OR (u.status='RUNNING' AND u.lease_until_ms<$3 AND u.attempt_count<$4))
        ORDER BY u.id ASC FOR UPDATE OF u SKIP LOCKED LIMIT 1`,
      [owner, rooms, now, MAX_ATTEMPTS],
    )).rows[0];
    if (!t) { await client.query("COMMIT"); return { task: null }; }
    const asJob = { ...t, id: t.job_id, owner_id: owner } as Job;
    const finish = async (status: string, code: string) => client.query(`UPDATE tv_privacy_uninstalls SET status=$3,error_code=$4,finished_at_ms=$5,claim_hash=NULL,lease_until_ms=NULL WHERE owner_id=$1 AND id=$2`, [owner, t.id, status, code, now]);
    if (!isRemovableGuestPackage(t.package)) { await finish("BLOCKED_PROTECTED", "PROTECTED_PACKAGE"); await client.query("COMMIT"); return { task: null }; }
    if (await newGuestInRoom(client, asJob)) { await finish("BLOCKED_NEW_GUEST", "NEW_GUEST"); await client.query("COMMIT"); return { task: null }; }
    if (!(await stillRegistered(client, asJob))) { await finish("FAILED", "TV_OR_CHECKOUT_NOT_VALID"); await client.query("COMMIT"); return { task: null }; }
    const leaseToken = randomBytes(32).toString("hex");
    await client.query(`UPDATE tv_privacy_uninstalls SET status='RUNNING',attempt_count=attempt_count+1,claim_hash=$3,lease_until_ms=$4 WHERE owner_id=$1 AND id=$2`, [owner, t.id, sha(leaseToken), now + LEASE_MS]);
    await client.query("COMMIT");
    return { task: { id: Number(t.id), roomId: Number(t.room_id), package: String(t.package), leaseToken } };
  } catch (e) { await client.query("ROLLBACK"); throw e; }
}

async function reportUninstall(client: PoolClient, owner: string, data: LeaseData) {
  const id = positive(data.taskId);
  if (!id || typeof data.leaseToken !== "string" || !/^[0-9a-f]{64}$/.test(data.leaseToken)) return { ok: false, error: "INVALID_LEASE" };
  const r = normalizeUninstallResult({ status: data.status, code: data.code });
  const u = await client.query(
    `UPDATE tv_privacy_uninstalls SET status=$4,error_code=$5,finished_at_ms=$6,claim_hash=NULL,lease_until_ms=NULL
      WHERE owner_id=$1 AND id=$2 AND status='RUNNING' AND claim_hash=$3 AND lease_until_ms>$6`,
    [owner, id, sha(data.leaseToken), r.status, r.code, Date.now()],
  );
  return u.rowCount ? { ok: true, status: r.status } : { ok: false, error: "NO_VALID_LEASE" };
}

// ---- v162: the TV clears itself (Corali TV ≥ 1.13 through its own ADB). Authenticated by the screen's token, which
// only ever reaches the job of its own room.

export type { AgentPrivacyTask };

/** v206: the identity of a client using a screen token (records the installation as seen, and any mismatch). */
export async function tvIdentity(ownerId: string, screenId: number, installId: unknown, binding: unknown, version: number | null, deviceKey: unknown = null): Promise<TvIdentity> {
  // v207: a Corali TV 1.22 device authenticates every native request with its session (Authorization: CoraliTV2 …).
  // It counts only while the device is ACTIVE on THIS screen with the binding the session was made for.
  if (typeof installId === "string" && installId.startsWith(TV2_SESSION_PREFIX)) {
    const a = await sessionAccess(db(), { owner: ownerId, session: installId.slice(TV2_SESSION_PREFIX.length) });
    if (!a || a.screenId !== screenId) return { state: "MISMATCH", code: a ? "WRONG_ROOM" : "TV2_SESSION_INVALID", installId: null, binding: null, screenId: null, roomCode: null };
    return { state: "VERIFIED", code: "", installId: `tv2:${a.deviceId}`, binding: a.binding, screenId: a.screenId, roomCode: a.roomCode };
  }
  return checkIdentity(db(), { owner: ownerId, screenId, installId, binding, version, deviceKey });
}
const TV2_SESSION_PREFIX = "tv2session:";
const isTv2 = (identity: TvIdentity | null) => Boolean(identity?.installId?.startsWith("tv2:"));
/** v207: may this v207 device run the command / the clearing now (fail-closed per verified capability)? */
export async function tv2Allows(ownerId: string, identity: TvIdentity | null, what: string): Promise<boolean> {
  if (!isTv2(identity)) return true;
  return deviceAllows(db(), ownerId, identity!.installId!.slice(4), what);
}
export const identityIsTv2 = isTv2;
/** v207 (owner 4/12/2026): may this device clear now — and, under a supervised cleanup trial, ONLY which job. */
async function tv2Cleanup(ownerId: string, identity: TvIdentity | null): Promise<{ allowed: boolean; onlyJobId: number | null }> {
  if (!isTv2(identity)) return { allowed: true, onlyJobId: null };
  return cleanupAllowance(db(), ownerId, identity!.installId!.slice(4));
}
/** The job the TV names (its lease) is the one the trial is about (no trial: any). */
const trialJob = (gate: { onlyJobId: number | null }, data: Record<string, unknown>) => gate.onlyJobId === null || Number(data?.jobId) === gate.onlyJobId;
/** v207: for a 1.22 device, the commands it may receive now (null: not a v207 device — v206 rules apply). */
export async function tv2CommandGate(ownerId: string, identity: TvIdentity | null): Promise<((command: string, source?: string, id?: number) => boolean) | null> {
  if (!isTv2(identity)) return null;
  const d = (await db().query(`SELECT * FROM tv_devices WHERE owner_id=$1 AND device_id=$2 AND status='ACTIVE'`, [ownerId, identity!.installId!.slice(4)])).rows[0];
  if (!d) return () => false;
  const eff = await deviceCapabilities(db(), ownerId, d);
  // SCREEN_OFF only with the VERIFIED mechanism the room actually uses (device_admin / black_screen); any other off
  // mode of the room (e.g. sleep_key) is not a verified mechanism → refused.
  const offMode = String((await db().query(`SELECT power_off_mode FROM tv_screens WHERE owner_id=$1 AND id=$2`, [ownerId, identity!.screenId])).rows[0]?.power_off_mode ?? "device_admin");
  // v207 PILOT (owner 2/12/2026): the physical test of app_update / self_adb_stream needs ONE APP_UPDATE before the
  // capability can be VERIFIED. Only the pilot, only where it is available (TEST database, hotel-signed file with the
  // pinned hash, from 1.24), only to a device that REPORTS self_adb_stream with permission, and never after a FAIL
  // recorded for it on this firmware. The capability itself stays unverified (evidence + a second approver after the
  // test); the hand-out re-checks the pilot (version, one room) in lib/tv-commands.ts.
  const pilotUpdate = await pilotUpdateAllowed(ownerId, d);
  // v207 (owner 2/12/2026): a running owner-verified trial of one capability on this TV (see startTrial)
  const trials = await activeTrials(db(), ownerId, d);
  const relock = await relockAllowed(db(), ownerId, d);
  // owner 13/12/2026: the steps of this TV's running automatic self-check — those exact queued commands only (an unlock
  // is never let through outside the run); see scripts/tv2.mjs startSelfCheck
  const selfCheck = await selfCheckCommandIds(db(), ownerId, d);
  // review 13/12/2026: a LOCK always passes, whatever its source or the capability state — locking only restores protection
  return (command: string, source?: string, id?: number) => command === "MENU_LOCK"
    || (commandAllowed(command, eff) && (command !== "SCREEN_OFF" || (eff.standby?.mechanisms ?? []).includes(String(offMode))))
    || (command === "APP_UPDATE" && pilotUpdate)
    || trialAllows(trials, command, offMode)
    || (source === "selfcheck" && id !== undefined && selfCheck.has(Number(id)))
    // owner 13/12/2026: the owner's EMERGENCY unlock (step-up + reason, rate-limited — scripts/tv2.mjs emergencyUnlock)
    // whatever the capability state, and every scheduled / emergency LOCK (locking only restores protection)
    || (source === "emergency" && (command === "MENU_UNLOCK" || command === "MENU_LOCK"))
    || (source === "relock" && command === "MENU_LOCK")
    || (command === "MENU_LOCK" && relock);
}

/**
 * Owner 13/12/2026: advance (or start, when due) the automatic self-check of a v207 TV after a firmware / app change —
 * on the TV's own checks only (never from a staff read). Audited with the actor «system:selfcheck» (nobody is asked
 * for a password: the run verifies nothing by itself; a person confirms its passed steps).
 */
// review 13/12/2026: the TV checks every few seconds — with no run going on, look for a due automatic start at most once
// per device per 30 s (a running run advances on every check: its steps and its abort-lock must not wait)
const SELFCHECK_IDLE_MS = 30_000;
const selfCheckIdle = new Map<string, number>();
/** a run was started from elsewhere (staff «Ξανά έλεγχος»): follow it on the next TV check */
export function tv2SelfCheckWake(ownerId: string, deviceId: string): void { selfCheckIdle.delete(`${ownerId}:${deviceId}`); }
export async function tv2SelfCheckTick(ownerId: string, deviceId: string, now = Date.now()): Promise<void> {
  const key = `${ownerId}:${deviceId}`;
  const idle = selfCheckIdle.get(key);
  if (idle !== undefined && now - idle < SELFCHECK_IDLE_MS) return;
  await withTransaction(async (c) => {
    const t = await selfCheckTick(c, { owner: ownerId, deviceId });
    if (t.started || t.running) selfCheckIdle.delete(key); else selfCheckIdle.set(key, now);
    if (selfCheckIdle.size > 5000) selfCheckIdle.clear();
    // a system row (no user, no request): the same audit_logs table, in the same transaction as the run's change
    const audit = (action: string, after: Record<string, unknown>) => c.query(
      `INSERT INTO audit_logs(owner_id,user_id,action,entity_name,entity_id,payload_before,payload_after,ip_address,user_agent,created_at) VALUES($1,NULL,$2,'tv_device',$3,NULL,$4::jsonb,'',$5,$6)`,
      [ownerId, action, deviceId, JSON.stringify({ actor: SELFCHECK_ACTOR, ...after }), SELFCHECK_ACTOR, Date.now()]);
    if (t.started) await audit("tv.selfcheck.started", { run: t.started });
    if (t.finished) await audit("tv.selfcheck.finished", { ...t.finished });
  });
}
export async function tv2SelfCheckForIdentity(ownerId: string, identity: TvIdentity | null): Promise<void> {
  if (!isTv2(identity)) return;
  try { await tv2SelfCheckTick(ownerId, identity!.installId!.slice(4)); } catch (e) { console.error("TV self-check failed", e); }
}

/**
 * Corali TV 1.29 (owner 12/12/2026): the TV's language follows the stay — check-in → the guest's language, check-out →
 * English (also the room a guest was moved out of) — ONLY for a v207 device whose «language» capability is VERIFIED
 * (never on a trial, never on a v206 TV). Staff changes are never undone (scripts/tv2.mjs languageAutoPlan).
 */
export async function tvAutoLanguage(ownerId: string, identity: TvIdentity | null): Promise<void> {
  if (!isTv2(identity)) return;
  const deviceId = identity!.installId!.slice(4);
  const plan = await languageAutoPlan(db(), ownerId, deviceId);
  if (!plan) return;
  const cmd = await queueCommand(ownerId, plan.roomId, "SET_LANGUAGE", "auto", null, plan.value, { ttlMs: 60 * 60_000, supersede: false });
  await recordLanguageAuto(db(), ownerId, deviceId, plan, cmd?.id ?? null);
}

/**
 * «Σβήσιμο → άναμμα μετά από…» (standby test): the scheduled SCREEN_ON is handed out minutes to hours later, so both
 * SCREEN_OFF and SCREEN_ON must be VERIFIED for this TV itself — a running 15′ trial is not enough (it would expire
 * before the wake and leave the TV off). null = no v207 device on the screen (legacy rules apply).
 */
export async function timedPowerAllowed(ownerId: string, screenId: number): Promise<boolean | null> {
  const d = (await db().query(`SELECT * FROM tv_devices WHERE owner_id=$1 AND tv_screen_id=$2 AND status='ACTIVE' LIMIT 1`, [ownerId, screenId])).rows[0];
  if (!d) return null;
  const eff = await deviceCapabilities(db(), ownerId, d);
  const offMode = String((await db().query(`SELECT power_off_mode FROM tv_screens WHERE owner_id=$1 AND id=$2`, [ownerId, screenId])).rows[0]?.power_off_mode ?? "device_admin");
  return commandAllowed("SCREEN_ON", eff) && commandAllowed("SCREEN_OFF", eff) && (eff.standby?.mechanisms ?? []).includes(offMode);
}

async function pilotUpdateAllowed(ownerId: string, d: Record<string, unknown>): Promise<boolean> {
  let caps: unknown = null;
  try { caps = typeof d.caps_json === "string" ? JSON.parse(d.caps_json) : d.caps_json; } catch { caps = null; }
  const r = parseReportedCaps(caps).app_update;
  if (!r || r.permission !== true || !r.mechanisms.includes("self_adb_stream")) return false;
  const failed = (await db().query(
    `SELECT 1 FROM tv_capability_evidence e JOIN tv_profiles p ON p.id=e.profile_id AND p.owner_id=e.owner_id
      WHERE e.owner_id=$1 AND e.capability='app_update' AND e.mechanism='self_adb_stream' AND e.build_fingerprint=$2 AND e.result<>'PASS' LIMIT 1`,
    [ownerId, String(d.build_fingerprint ?? "")],
  )).rowCount;
  if (failed) return false;
  return pilotAvailable(ownerId);
}

/** v206: the installation id and device key the app sends in request headers (never in a URL). v207: or a session. */
export function deviceHeaders(request: Request): { installId: string | null; deviceKey: string | null } {
  const auth = /^CoraliTV2 ([0-9a-f]{64})$/.exec(request.headers.get("authorization") ?? "");
  if (auth) return { installId: `${TV2_SESSION_PREFIX}${auth[1]}`, deviceKey: null };
  return { installId: request.headers.get("x-corali-install"), deviceKey: request.headers.get("x-corali-device-key") };
}

/** v206: what a request with a screen token may do (legacy room / the room's verified TV / anybody else). */
export async function tvAccess(token: string, request: Request): Promise<TvAccess | null> {
  return deviceAccess(db(), { token, cookie: request.headers.get("cookie") });
}

/** Red team P1: an unpaired old TV page — its pairing request and the code to show (see scripts/tv-device-auth.mjs). */
export async function tvLegacyPairing(access: TvAccess, request: Request, ip: string, allowNew: () => Promise<boolean>) {
  return legacyPairingRequest(db(), { access, userAgent: request.headers.get("user-agent") ?? "", ip, allowNew });
}
export async function tvLegacySeen(access: TvAccess) {
  await touchLegacyPairing(db(), { access });
}

/** Called from the TV's 20-second check: the room's pending clearing (once per lease), or null — VERIFIED installations only. */
export async function agentPrivacyClaim(ownerId: string, roomId: number, version: number | null, identity: TvIdentity | null = null): Promise<AgentPrivacyTask | null> {
  // v207: a 1.22 device clears only with privacy_cleanup SUPPORTED & VERIFIED for its model + firmware (else NEEDS STAFF).
  const gate = await tv2Cleanup(ownerId, identity);
  if (!gate.allowed || gate.onlyJobId !== null) {
    // not «the TV has not started» — staff must check this TV by hand (NEEDS STAFF), never READY
    // (under a supervised trial: every job of the room but the trial's one)
    await db().query(
      `UPDATE tv_privacy_jobs SET status='NEEDS_STAFF',error_code='CAPABILITY_NOT_VERIFIED',claim_hash=NULL,lease_until_ms=NULL
        WHERE owner_id=$1 AND room_id=$2 AND executor='tv_agent' AND status IN ('QUEUED','RETRY_PENDING') AND id<>$3`,
      [ownerId, roomId, gate.onlyJobId ?? 0],
    );
    if (!gate.allowed) return null;
  }
  const client = await db().connect();
  try { return await claimAgentJob(client, { owner: ownerId, roomId, version, identity, onlyJobId: gate.onlyJobId }); } finally { client.release(); }
}

/** v206: the TV asks once more immediately before it clears anything (lease, booking, room, installation, binding). */
/** The request carries the lease of a running clearing of this room (checked before identity — see holdsLease). */
export async function agentPrivacyLeaseHeld(ownerId: string, roomId: number, data: Record<string, unknown>): Promise<boolean> {
  return holdsLease(db(), { owner: ownerId, roomId, data });
}

export async function agentPrivacyAuthorize(ownerId: string, roomId: number, data: Record<string, unknown>, identity: TvIdentity): Promise<{ allowed: boolean; error?: string; removeProfiles?: boolean; removeAccounts?: boolean; guestStayMs?: number; checkoutAgoMs?: number; guestAccounts?: string[]; hotelAccounts?: string[] }> {
  const gate = await tv2Cleanup(ownerId, identity);
  if (!gate.allowed || !trialJob(gate, data)) return { allowed: false, error: "CAPABILITY_NOT_VERIFIED" };
  const client = await db().connect();
  try { return await authorizeAgentJob(client, { owner: ownerId, roomId, data, identity }); } finally { client.release(); }
}

/** Is the room's sound policy the one the TV applied? NONE: the room has no policy. */
async function policyState(ownerId: string, roomId: number): Promise<"SAME" | "CHANGED" | "NONE"> {
  const policy = (await soundPolicies(ownerId))[roomId] as { rev?: number } | undefined;
  if (!policy || !policy.rev) return "NONE";
  const applied = (await db().query(`SELECT policy_rev_applied FROM tv_screens WHERE owner_id=$1 AND room_id=$2`, [ownerId, roomId])).rows[0]?.policy_rev_applied;
  return applied !== null && applied !== undefined && Number(applied) === Number(policy.rev) ? "SAME" : "CHANGED";
}

/** POST /api/public/tv/<token>/privacy: the TV's evidence for one run. Returns the job's new status. */
export async function agentPrivacyReport(ownerId: string, roomId: number, data: Record<string, unknown>, identity: TvIdentity): Promise<{ ok: boolean; status?: string; error?: string }> {
  // v207: the capability must STILL be verified when the result arrives (evidence may have changed since authorize,
  // e.g. a newer unapproved re-test): otherwise the run is never READY — staff check the room (NEEDS STAFF).
  const gate = await tv2Cleanup(ownerId, identity);
  if (!gate.allowed || !trialJob(gate, data)) {
    await db().query(
      `UPDATE tv_privacy_jobs SET status='NEEDS_STAFF',error_code='CAPABILITY_NOT_VERIFIED',claim_hash=NULL,lease_until_ms=NULL
        WHERE owner_id=$1 AND room_id=$2 AND executor='tv_agent' AND status IN ('QUEUED','RETRY_PENDING','RUNNING') AND id<>$3`,
      [ownerId, roomId, gate.allowed ? gate.onlyJobId ?? 0 : 0],
    );
    return { ok: false, status: "NEEDS_STAFF", error: "CAPABILITY_NOT_VERIFIED" };
  }
  const policy = await policyState(ownerId, roomId);
  const client = await db().connect();
  try { return await reportAgentJob(client, { owner: ownerId, roomId, data, identity, policy, trial: gate.onlyJobId !== null }); } finally { client.release(); }
}

/**
 * v207 final: the TV's user-0 account list (salted tags, ≥ 1.29) — recorded in the hotel-account registry of the room's
 * VERIFIED installation only; with its baseline («bh», sent with bl): those accounts are the hotel's.
 */
export async function agentAccountsSeen(ownerId: string, identity: TvIdentity | null, seen: string | null, baseline: string | null, ageSec: number = 0, ctx: { bl?: number; bb?: number | null; locked?: boolean } = {}): Promise<{ bh: boolean }> {
  if (!identity || identity.state !== "VERIFIED" || !identity.installId) return { bh: false };
  const tags = seen === null ? null : parseTags(seen);
  let bh = baseline === null ? null : parseTags(baseline);
  if (!tags && !bh) return { bh: false };
  // review: the sighting is dated when the TV READ it (its age, at most 120 s), not when it arrived
  const age = Number.isInteger(ageSec) && ageSec >= 0 && ageSec <= 120 ? ageSec : null;
  const client = await db().connect();
  try {
    await client.query("BEGIN");
    if (bh) {
      // review: the baseline's accounts become HOTEL only for a baseline of THIS binding, saved while the room was EMPTY
      // (a baseline saved during a stay would make the guest's account «the hotel's» — then nothing is registered)
      const bl = Number(ctx.bl);
      const sc = (await client.query(`SELECT room_id,binding_version FROM tv_screens WHERE owner_id=$1 AND id=$2`, [ownerId, identity.screenId])).rows[0];
      const okBinding = !!sc && Number.isFinite(bl) && bl > 0 && bl <= Date.now() + 60_000 && ctx.bb !== null && ctx.bb !== undefined && Number(ctx.bb) === Number(sc.binding_version);
      const occupied = okBinding ? (await client.query(
        // 7th review 15/12/2026 (MED-1): a guest MOVED OUT of the room after bl (their booking now names another room)
        // was in it at bl too — fail-safe: any move out of this room after bl by a guest checked in by then counts
        `SELECT 1 FROM bookings WHERE owner_id=$1 AND room_id=$2 AND checked_in_at IS NOT NULL AND checked_in_at<=$3 AND (checked_out_at IS NULL OR checked_out_at>$3)
         UNION ALL
         SELECT 1 FROM reservation_audit a JOIN bookings b ON b.owner_id=a.owner_id AND b.id=a.booking_id
          WHERE a.owner_id=$1 AND a.action='move' AND a.created_at>$3 AND a.before_json::jsonb->>'status'='checked_in'
            AND a.before_json::jsonb->>'room_id'=($2::bigint)::text AND (a.after_json::jsonb->>'room_id') IS DISTINCT FROM ($2::bigint)::text
            AND b.checked_in_at IS NOT NULL AND b.checked_in_at<=$3
         LIMIT 1`,
        [ownerId, sc.room_id, bl])).rows[0] : undefined;
      if (!okBinding || occupied) bh = null;
      else await registerBaseline(client, { owner: ownerId, installId: identity.installId, tags: bh });
    }
    if (tags && age !== null) await recordSightings(client, { owner: ownerId, installId: identity.installId, tags, now: Date.now() - age * 1000, locked: ctx.locked === true });
    await client.query("COMMIT");
    return { bh: !!bh };
  } catch (e) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally { client.release(); }
}

/** The TV saved its guest-free reference state (apps, accounts, profiles, Bluetooth) on its set-up screen. */
export async function agentBaselineSeen(ownerId: string, roomId: number, at: number, binding: number | null = null) {
  // v206: with the binding it was made for (1.21+, only from the room's own installation; null for older apps).
  await db().query(`UPDATE tv_screens SET privacy_baseline_at=$3,privacy_baseline_binding=$4 WHERE owner_id=$1 AND room_id=$2 AND (COALESCE(privacy_baseline_at,0)<>$3 OR privacy_baseline_binding IS DISTINCT FROM $4::bigint)`, [ownerId, roomId, at, binding]);
}

const noStore = { "Cache-Control": "no-store" };

/** POST /api/gateway/tv-privacy — {op: claim | authorize | report}, bearer token only. */
export async function handleBridgeRequest(req: Request): Promise<Response> {
  const config = bridgeConfig();
  if (!config) return Response.json({ error: "NOT_AVAILABLE" }, { status: 503, headers: noStore });
  if (!authorizeToken(req.headers.get("authorization"), config.token)) return Response.json({ error: "UNAUTHORIZED" }, { status: 401, headers: noStore });
  if (Number(req.headers.get("content-length") || 0) > 8192) return Response.json({ error: "TOO_LARGE" }, { status: 413, headers: noStore });
  const data = (await req.json().catch(() => null)) as (LeaseData & { op?: unknown }) | null;
  if (!data || !["claim", "authorize", "report", "claim_uninstall", "report_uninstall"].includes(String(data.op))) return Response.json({ error: "BAD_REQUEST" }, { status: 400, headers: noStore });
  const client = await db().connect();
  try {
    // The gateway's last contact, shown in the PMS (never its token or the TV's details).
    await client.query(
      `INSERT INTO tv_privacy_gateway(owner_id,last_seen_at,dry_run) VALUES($1,$2,$3) ON CONFLICT(owner_id) DO UPDATE SET last_seen_at=$2,dry_run=COALESCE($3,tv_privacy_gateway.dry_run)`,
      [config.owner, Date.now(), typeof data.dryRun === "boolean" ? (data.dryRun ? 1 : 0) : null],
    );
    const answer = data.op === "claim" ? await claim(client, config.owner)
      : data.op === "claim_uninstall" ? await claimUninstall(client, config.owner)
      : data.op === "report_uninstall" ? await reportUninstall(client, config.owner, data)
      : await withLease(client, data.op as "authorize" | "report", config.owner, data);
    return Response.json(answer, { headers: noStore });
  } catch (e) {
    console.error("TV_PRIVACY_BRIDGE", String((e as Error)?.message ?? e).slice(0, 120));
    return Response.json({ error: "BRIDGE_FAILED" }, { status: 500, headers: noStore });
  } finally {
    client.release();
  }
}

export type Uninstall = { id: number; job_id: number; package: string; status: string; error_code: string; approved_at_ms: number; finished_at_ms: number | null };
export type PrivacyJob = { added_packages: string[]; uninstalls: Uninstall[]; id: number; room_id: number; room_code: string; booking_id: number; booking_ref: string; checkout_at_ms: number; status: string; attempt_count: number; error_code: string; package_results: { package: string; status: string; code: string }[]; created_at_ms: number; finished_at_ms: number | null; staff_checked_at_ms: number | null; staff_checked_by: string | null; executor: string; checks: Record<string, unknown>; next_retry_ms: number | null; ready_at_ms: number | null };

/** PMS → Corali TV: recent jobs, enabled rooms and the gateway's last contact. No guest data beyond the booking ref. */
export async function privacyOverview(ownerId: string) {
  const jobs = (await db().query(
    `SELECT j.id,j.room_id,r.code AS room_code,j.booking_id,COALESCE(b.reference,b.id::text) AS booking_ref,j.checkout_at_ms,j.status,j.attempt_count,j.error_code,j.package_results,
            j.created_at_ms,j.finished_at_ms,j.staff_checked_at_ms,u.display_name AS staff_checked_by,j.added_packages,j.executor,j.checks,j.next_retry_ms,j.ready_at_ms
       FROM tv_privacy_jobs j JOIN rooms r ON r.id=j.room_id AND r.owner_id=j.owner_id
       LEFT JOIN bookings b ON b.id=j.booking_id AND b.owner_id=j.owner_id
       LEFT JOIN pms_staff_users u ON u.id=j.staff_checked_by AND u.owner_id=j.owner_id
      WHERE j.owner_id=$1 ORDER BY j.id DESC LIMIT 60`,
    [ownerId],
  )).rows.map((x): PrivacyJob => ({
    added_packages: Array.isArray(x.added_packages) ? x.added_packages.map(String) : [], uninstalls: [],
    id: Number(x.id), room_id: Number(x.room_id), room_code: String(x.room_code), booking_id: Number(x.booking_id), booking_ref: String(x.booking_ref ?? x.booking_id),
    checkout_at_ms: Number(x.checkout_at_ms), status: String(x.status), attempt_count: Number(x.attempt_count), error_code: String(x.error_code ?? ""),
    package_results: Array.isArray(x.package_results) ? x.package_results : [], created_at_ms: Number(x.created_at_ms),
    finished_at_ms: x.finished_at_ms === null ? null : Number(x.finished_at_ms), staff_checked_at_ms: x.staff_checked_at_ms === null ? null : Number(x.staff_checked_at_ms), staff_checked_by: x.staff_checked_by ? String(x.staff_checked_by) : null,
    executor: String(x.executor ?? "gateway"), checks: x.checks && typeof x.checks === "object" ? x.checks : {},
    next_retry_ms: x.next_retry_ms === null || x.next_retry_ms === undefined ? null : Number(x.next_retry_ms), ready_at_ms: x.ready_at_ms === null || x.ready_at_ms === undefined ? null : Number(x.ready_at_ms),
  }));
  const uninstalls = jobs.length ? (await db().query(`SELECT id,job_id,package,status,error_code,approved_at_ms,finished_at_ms FROM tv_privacy_uninstalls WHERE owner_id=$1 AND job_id = ANY($2::bigint[]) ORDER BY id`, [ownerId, jobs.map((j) => j.id)])).rows : [];
  for (const x of uninstalls) jobs.find((j) => j.id === Number(x.job_id))?.uninstalls.push({ id: Number(x.id), job_id: Number(x.job_id), package: String(x.package), status: String(x.status), error_code: String(x.error_code ?? ""), approved_at_ms: Number(x.approved_at_ms), finished_at_ms: x.finished_at_ms === null ? null : Number(x.finished_at_ms) });
  const rooms = (await db().query(`SELECT s.room_id,r.code,s.privacy_clear,s.privacy_executor,s.privacy_baseline_at,s.app_version,COALESCE(d.privacy_remove_profiles,0) AS privacy_remove_profiles,COALESCE(d.privacy_remove_accounts,0) AS privacy_remove_accounts FROM tv_screens s JOIN rooms r ON r.id=s.room_id AND r.owner_id=s.owner_id LEFT JOIN tv_devices d ON d.owner_id=s.owner_id AND d.tv_screen_id=s.id AND d.status='ACTIVE' AND s.install_id='tv2:'||d.device_id WHERE s.owner_id=$1 AND s.active=1 AND r.active=1 ORDER BY r.code`, [ownerId])).rows
    .map((x) => ({ room_id: Number(x.room_id), room_code: String(x.code), enabled: Number(x.privacy_clear) === 1, executor: String(x.privacy_executor ?? "gateway"),
      baseline_at: x.privacy_baseline_at === null ? null : Number(x.privacy_baseline_at), app_version: x.app_version === null ? null : Number(x.app_version),
      remove_profiles: Number(x.privacy_remove_profiles ?? 0) === 1, remove_accounts: Number(x.privacy_remove_accounts ?? 0) === 1 }));
  // v207 final: each room's hotel-account registry (the current installation's; tags only — no names exist server-side)
  // (certification gates: at most 20 per ROOM — no hotel-wide cut that could hide a room's accounts)
  const reg = (await db().query(
    `SELECT room_id,acct,class,first_seen_ms,classified_by FROM (
       SELECT s.room_id,a.acct,a.class,a.first_seen_ms,a.classified_by,ROW_NUMBER() OVER (PARTITION BY s.room_id ORDER BY a.first_seen_ms DESC) AS n
         FROM tv_screens s JOIN tv_account_registry a ON a.owner_id=s.owner_id AND a.install_id=s.install_id
        WHERE s.owner_id=$1 AND s.active=1 AND a.gone_at_ms IS NULL) x WHERE n<=20 ORDER BY first_seen_ms DESC`, [ownerId])).rows;
  for (const room of rooms as (typeof rooms[number] & { accounts?: { tag: string; cls: string; first_seen: number; by: string | null }[] })[])
    room.accounts = reg.filter((a) => Number(a.room_id) === room.room_id).slice(0, 20).map((a) => ({ tag: String(a.acct), cls: String(a.class), first_seen: Number(a.first_seen_ms), by: a.classified_by ? String(a.classified_by) : null }));
  const gw = (await db().query(`SELECT last_seen_at,dry_run FROM tv_privacy_gateway WHERE owner_id=$1`, [ownerId])).rows[0];
  // v205: each active TV room's LAST departure that has no clearing job at all (clearing switched on later, or off):
  // reception can check that TV by hand («Ελέγχθηκε» → a STAFF_CHECK record).
  const uncovered = (await db().query(
    // review 15/12/2026 (HIGH-2): a checked-in guest moved OUT of the room is a departure of it as well
    `SELECT d.id AS booking_id,COALESCE(d.reference,d.id::text) AS booking_ref,r.code AS room_code,d.out_at AS checkout_at_ms,s.privacy_clear,s.room_id
       FROM tv_screens s JOIN rooms r ON r.id=s.room_id AND r.owner_id=s.owner_id
       JOIN LATERAL (SELECT x.id,x.reference,x.out_at FROM (
                      SELECT b.id,b.reference,COALESCE(b.checked_out_at,0) AS out_at FROM bookings b WHERE b.owner_id=s.owner_id AND b.room_id=s.room_id AND b.status='checked_out'
                      UNION ALL
                      SELECT b.id,b.reference,a.created_at FROM reservation_audit a JOIN bookings b ON b.owner_id=a.owner_id AND b.id=a.booking_id
                       WHERE a.owner_id=s.owner_id AND a.action='move' AND a.before_json::jsonb->>'status'='checked_in'
                         AND a.before_json::jsonb->>'room_id'=s.room_id::text AND (a.after_json::jsonb->>'room_id') IS DISTINCT FROM s.room_id::text) x
                      ORDER BY x.out_at DESC, x.id DESC LIMIT 1) d ON true
      WHERE s.owner_id=$1 AND s.active=1 AND r.active=1
        AND NOT EXISTS (SELECT 1 FROM tv_privacy_jobs j WHERE j.owner_id=s.owner_id AND j.booking_id=d.id AND j.room_id=s.room_id)
      ORDER BY r.code`,
    [ownerId],
  )).rows.map((x) => ({ booking_id: Number(x.booking_id), booking_ref: String(x.booking_ref), room_code: String(x.room_code), room_id: Number(x.room_id), checkout_at_ms: Number(x.checkout_at_ms), protected: Number(x.privacy_clear) === 1 }));
  // certification gates: the hotel's protected identities (labels + where they came from; never an address)
  const protectedIds = (await protectedIdentities(db(), ownerId)).map((x) => ({ ident: x.ident, label: x.label, source: x.source, created_at: x.createdAt }));
  return { uncovered, jobs, rooms, protectedIds, gateway: gw ? { lastSeenAt: Number(gw.last_seen_at), dryRun: gw.dry_run === null ? null : Number(gw.dry_run) === 1 } : null, bridgeConfigured: Boolean(bridgeConfig()) };
}

/** v207 final, PMS: staff classify one account of the room's current TV installation (HOTEL / GUEST). */
export async function classifyRoomAccount(ownerId: string, roomId: number, tag: string, cls: "HOTEL" | "GUEST", by: number): Promise<number> {
  const s = (await db().query(`SELECT install_id FROM tv_screens WHERE owner_id=$1 AND room_id=$2 AND active=1`, [ownerId, roomId])).rows[0];
  if (!s?.install_id) return 0;
  return staffClassify(db(), { owner: ownerId, installId: String(s.install_id), tag, cls, by });
}
