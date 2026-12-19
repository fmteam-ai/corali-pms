// Corali TV screen commands (v158): PMS → Corali TV app (≥ 1.8) with delivery and execution reports.
// See scripts/tv-command-core.mjs for the rules (statuses, expiry, what counts as EXECUTED).
import type { PoolClient } from "pg";
import { db } from "@/lib/db";
import { hotelToday } from "@/lib/tape-chart";
import { hotelTime } from "@/lib/tv";
import { loadPowerSettings, POWER_METHOD_SQL } from "@/lib/tv-power";
import { pilotAvailable, pilotRoomTaken } from "@/lib/tv-pilot";
import { EVENT_KEEP_MS, GAP_MS, SETUP_WINDOW_APP, SETUP_WINDOW_CLOSE, SETUP_WINDOW_CLOSE_LOOKBACK_MS, TV_APP_LATEST, TV_APP_PILOT, MENU_LOCK_COMMANDS, menuLockState, menuLockVerdict, parseMenuLockRaw, lockSecurity, LOCK_WATCH_OFFLINE_MS, LOCK_DEGRADED_NOTIFY_MS, UNLOCK_LOCAL_RELOCK_MIN, type StandbyDiag } from "../scripts/tv-command-core.mjs";
import { pushNotification } from "@/lib/pms-notifications";
import { agentState, agentScreenTarget, autoScreenCommand, cleanLocale, COMMAND_TTL_MS, expiredStatus, limitVolumeCommand, normalizeSoundPolicy, parseCapabilities, soundPolicyFromRow, VOLUME_COMMANDS, reportStatus, resetPlan, resetRoomStatus, type ResetAction, type ResetStatus, type SoundPolicy, type TvCommand } from "../scripts/tv-command-core.mjs";
import { desiredPower } from "../scripts/tv-power-core.mjs";
import { activeCleanupTrial, TV2_PREFIX } from "../scripts/tv2.mjs";
import { normalizeModelKey } from "../scripts/tv2-core.mjs";
import { OPEN_TASK_STATUSES, ROOM_READY_SQL } from "../scripts/room-ready-core.mjs";

export type CommandRow = { id: number; room_id: number; command: string; source: string; status: string; error: string; created_at: number; delivered_at: number | null; finished_at: number | null; value: number | null; cap: number | null; result_volume: number | null; result_muted: number | null; not_before: number | null; result_text: string };

const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const toRow = (x: Record<string, unknown>): CommandRow => ({ id: Number(x.id), room_id: Number(x.room_id), command: String(x.command), source: String(x.source), status: String(x.status), error: String(x.error ?? ""), created_at: Number(x.created_at), delivered_at: num(x.delivered_at), finished_at: num(x.finished_at), value: num(x.value), cap: num(x.cap), result_volume: num(x.result_volume), result_muted: num(x.result_muted), not_before: num(x.not_before), result_text: String(x.result_text ?? "") });

/** Close commands whose time ran out (TIMEOUT / UNVERIFIED), for one room or all. */
async function expire(ownerId: string, roomId: number | null, now: number) {
  const rows = (await db().query(`SELECT id,command,status,expires_at,delivered_at FROM tv_screen_commands WHERE owner_id=$1 AND status IN ('PENDING','DELIVERED') ${roomId === null ? "" : "AND room_id=$2"}`, roomId === null ? [ownerId] : [ownerId, roomId])).rows;
  for (const r of rows) {
    const next = expiredStatus({ status: String(r.status), expires_at: Number(r.expires_at), delivered_at: num(r.delivered_at), command: String(r.command) }, now);
    if (next !== r.status) {
      await db().query(`UPDATE tv_screen_commands SET status=$2,error=$3,finished_at=$4 WHERE id=$1 AND status=$5`, [r.id, next, next === "TIMEOUT" ? "NOT_DELIVERED" : "NO_REPORT", now, r.status]);
    }
  }
}

/**
 * Rooms whose TV «should be on» now — the power automation's own rule (scripts/tv-power-core.mjs desiredPower): a
 * guest checked in, or a confirmed stay that covers today (on the arrival day from the switch-on time). A bulk action
 * for «empty rooms» never touches these; nor does a SCREEN_OFF queued for an empty room once the room is in use.
 */
export async function roomsInUse(ownerId: string, roomIds: number[]): Promise<Set<number>> {
  if (!roomIds.length) return new Set();
  const { settings } = await loadPowerSettings(ownerId);
  const today = hotelToday(), time = hotelTime();
  const rows = (await db().query(
    `SELECT room_id,status,check_in,check_out FROM bookings WHERE owner_id=$1 AND room_id = ANY($2::bigint[]) AND (status='checked_in' OR (status='confirmed' AND check_in<=$3 AND check_out>$3))`,
    [ownerId, roomIds, today],
  )).rows;
  const byRoom = new Map<number, { status: string; check_in: string; check_out: string }[]>();
  for (const r of rows) byRoom.set(Number(r.room_id), [...(byRoom.get(Number(r.room_id)) ?? []), { status: String(r.status), check_in: String(r.check_in), check_out: String(r.check_out) }]);
  return new Set([...byRoom].filter(([, stays]) => desiredPower(stays, today, time, settings.onTime)).map(([id]) => id));
}

/** The TV's volume step in % from its model profile (limits.volume.step), or undefined (→ VOLUME_STEP_GUESS). */
async function volumeStep(ownerId: string, roomId: number): Promise<number | undefined> {
  const d = (await db().query(`SELECT d.manufacturer,d.model FROM tv_devices d JOIN tv_screens s ON s.owner_id=d.owner_id AND s.id=d.tv_screen_id WHERE d.owner_id=$1 AND s.room_id=$2 AND d.status='ACTIVE' ORDER BY d.id DESC LIMIT 1`, [ownerId, roomId])).rows[0];
  if (!d) return undefined;
  const p = (await db().query(`SELECT limits_json FROM tv_profiles WHERE owner_id=$1 AND match_manufacturer=$2 AND match_model=$3`, [ownerId, normalizeModelKey(d.manufacturer), normalizeModelKey(d.model)])).rows[0];
  const lim = typeof p?.limits_json === "string" ? JSON.parse(p.limits_json) : p?.limits_json;
  const step = Number(lim?.volume?.step);
  return Number.isFinite(step) && step >= 1 && step <= 50 ? step : undefined;
}

/**
 * Owner 13/12/2026: what a volume command becomes inside the room's enforced limits (scripts/tv-command-core.mjs
 * limitVolumeCommand), with the room's expected volume (expectedVolume) and its TV model's volume step.
 */
export async function volumeLimit(ownerId: string, roomId: number, command: string, value: number | null) {
  const policy = (await soundPolicies(ownerId))[roomId] ?? null;
  return limitVolumeCommand(policy, command, value, await expectedVolume(ownerId, roomId), await volumeStep(ownerId, roomId));
}

/**
 * The volume the room's TV has, or is about to have: the newest SET_VOLUME (waiting, delivered or done) queued after the
 * TV's last report, else the last reported volume. Quick repeated «−» / «+» presses near a limit then step from the
 * previous press (two presses = two steps), not again from the same old report.
 */
export async function expectedVolume(ownerId: string, roomId: number): Promise<number | null> {
  const room = (await db().query(`SELECT volume_percent,screen_seen_at FROM tv_screens WHERE owner_id=$1 AND room_id=$2`, [ownerId, roomId])).rows[0];
  if (!room) return null;
  // review 13/12/2026: a SET_VOLUME still waiting or on its way (PENDING / DELIVERED) is always the expected volume —
  // the check that delivers it refreshes screen_seen_at with the volume from BEFORE it ran; an EXECUTED one counts
  // only when it is newer than the TV's last report (after that, the reported volume — e.g. a guest's remote — wins)
  const pending = (await db().query(
    `SELECT COALESCE(CASE WHEN status='EXECUTED' THEN result_volume END, value) AS v FROM tv_screen_commands
      WHERE owner_id=$1 AND room_id=$2 AND command='SET_VOLUME' AND value IS NOT NULL
        AND (status IN ('PENDING','DELIVERED') OR (status='EXECUTED' AND COALESCE(finished_at, created_at) > COALESCE($3::bigint, 0)))
      ORDER BY created_at DESC, id DESC LIMIT 1`,
    [ownerId, roomId, room.screen_seen_at ?? null],
  )).rows[0];
  if (pending && pending.v !== null) return Number(pending.v);
  return room.volume_percent === null || room.volume_percent === undefined ? null : Number(room.volume_percent);
}

/**
 * 3rd independent review of Corali TV 1.30 (14/12/2026, finding 1b): a check-in closes the TV's set-up window. Queued
 * (SETUP_WINDOW 0, source auto) only when a window was opened for the room recently — a SETUP_WINDOW > 0 queued within
 * SETUP_WINDOW_CLOSE_LOOKBACK_MS (20′, longer than any window) that was not cancelled / failed, with no close queued after
 * it; a waiting open is replaced by the close (queueCommand). Never throws: a failure is logged and the check-in goes on
 * (the caller does not await it into the response). Returns whether a close was queued.
 */
export async function closeSetupWindowAtCheckIn(ownerId: string, roomId: number, now = Date.now()): Promise<boolean> {
  try {
    const last = (await db().query(
      `SELECT c.value FROM tv_screen_commands c JOIN tv_screens s ON s.owner_id=c.owner_id AND s.room_id=c.room_id AND s.active=1
        WHERE c.owner_id=$1 AND c.room_id=$2 AND c.command='SETUP_WINDOW' AND c.created_at>$3 AND c.status NOT IN ('CANCELLED','FAILED') AND s.app_version>=$4
        ORDER BY c.id DESC LIMIT 1`,
      [ownerId, roomId, now - SETUP_WINDOW_CLOSE_LOOKBACK_MS, SETUP_WINDOW_APP],
    )).rows[0];
    if (!last || Number(last.value) === SETUP_WINDOW_CLOSE) return false;
    return Boolean(await queueCommand(ownerId, roomId, "SETUP_WINDOW", "auto", null, SETUP_WINDOW_CLOSE, { ttlMs: SETUP_WINDOW_CLOSE_LOOKBACK_MS }));
  } catch (e) {
    console.error("TV set-up window close at check-in failed", e instanceof Error ? e.message : e);
    return false;
  }
}

/** Queue a command for the room; an older one still waiting is CANCELLED (the newest wins). */
export async function queueCommand(ownerId: string, roomId: number, command: TvCommand, source: "manual" | "auto" | "reset" | "maintenance" | "relock" | "empty_room", userId: number | null, value: number | null = null, opts: { supersede?: boolean; ttlMs?: number; notBefore?: number; client?: Pick<PoolClient, "query"> } = {}): Promise<CommandRow | null> {
  const now = Date.now();
  // independent review 14/12/2026 (finding 4b): a caller's transaction client — the command commits (or rolls back)
  // together with the caller's audit row / notification
  const q = opts.client ?? db();
  const room = (await q.query(`SELECT volume_percent FROM tv_screens WHERE owner_id=$1 AND room_id=$2`, [ownerId, roomId])).rows[0];
  if (!room) return null;
  const policy = (await soundPolicies(ownerId))[roomId];
  // owner 13/12/2026: a volume command stays inside the room's enforced limits [min, max] (SET_VOLUME clamped, a
  // VOLUME_DOWN at the minimum / VOLUME_UP at the maximum is not queued — callers that show a reason check first).
  if ((VOLUME_COMMANDS as string[]).includes(command)) {
    const lim = await volumeLimit(ownerId, roomId, command, value);
    if (lim.skip) return null;
    command = lim.command as TvCommand; value = lim.value ?? null;
  }
  // Only one command waits per room: a newer one replaces it (a quick double press never runs twice). A reset queues
  // its steps together (supersede only before the first), delivered oldest first, one per check.
  // v206: a scheduled re-lock after a maintenance unlock is never replaced by other commands of the room.
  // v207 / 1.26: nor a waiting MENU_LOCK (locking only restores protection — a volume press must not cancel it)
  // 1.29: nor the automatic language of a check-in / check-out (sent once per stay event, never re-queued)
  // 2/12: nor a command scheduled for later (the wake of «Σβήσιμο → άναμμα») — a volume press must not leave the TV off
  // 13/12: nor the steps of an automatic self-check (each runs once, in order, and ends with the lock)
  // 2nd independent review 14/12/2026 (finding 6): a SET-UP WINDOW stands apart — it is not cancelled by a later manual
  // command (a volume press within its TTL), and it cancels nothing else (a waiting maintenance MENU_UNLOCK / APP_UPDATE);
  // only a newer SETUP_WINDOW replaces it (one window waits per room).
  if (opts.supersede !== false) {
    if (command === "SETUP_WINDOW") await q.query(`UPDATE tv_screen_commands SET status='CANCELLED',error='SUPERSEDED',finished_at=$3 WHERE owner_id=$1 AND room_id=$2 AND status='PENDING' AND command='SETUP_WINDOW'`, [ownerId, roomId, now]);
    else await q.query(`UPDATE tv_screen_commands SET status='CANCELLED',error='SUPERSEDED',finished_at=$3 WHERE owner_id=$1 AND room_id=$2 AND status='PENDING' AND source<>'relock' AND command<>'MENU_LOCK' AND COALESCE(not_before,0)<=$3 AND NOT (command='SET_LANGUAGE' AND source='auto') AND source<>'selfcheck' AND source<>'emergency' AND command<>'SETUP_WINDOW'`, [ownerId, roomId, now]);
  }
  const cap = policy?.enforceMax ? policy.maxVolume : null;
  const r = await q.query(
    `INSERT INTO tv_screen_commands(owner_id,room_id,command,source,status,created_by,created_at,expires_at,value,cap,not_before) VALUES($1,$2,$3,$4,'PENDING',$5,$6,$7,$8,$9,$10) RETURNING *`,
    // v164: a scheduled command (standby test) is handed over only from not_before, and expires ttl after it.
    [ownerId, roomId, command, source, userId, now, (opts.notBefore ?? now) + (opts.ttlMs ?? COMMAND_TTL_MS), value, cap, opts.notBefore ?? null],
  );
  return toRow(r.rows[0]);
}

/**
 * The app's check (every ~20 s): records what it measured (screen on/off, version, screen-off permission), applies the
 * automatic arrival / check-out rule for «android_agent» rooms, and hands over the newest waiting command (once).
 */
export type AgentReport = { interactive: boolean | null; version: number | null; admin: boolean | null; locale?: string | null; volume?: number | null; muted?: boolean | null; fixed?: boolean | null; caps?: Record<string, unknown> | null; clamped?: boolean; policyRev?: number | null; menuLock?: string | null; standby?: StandbyDiag | null; lockWatch?: { age: number | null; error: string | null } | null };
export type AgentAnswer = { command: { id: number; command: string; value: number | null; cap: number | null; file?: string; sha256?: string } | null; policy: (SoundPolicy & { rev: number }) | null; standby?: { network: boolean; offMode: string } | null };

export async function agentCheck(ownerId: string, roomId: number, report: AgentReport, gate: ((command: string, source?: string, id?: number) => boolean) | null = null): Promise<AgentAnswer> {
  const now = Date.now();
  const b = (v: boolean | null | undefined) => (v === null || v === undefined ? null : v ? 1 : 0);
  // v164: what the PMS knew before this check — to record silences (TV / Wi-Fi asleep) and screen changes.
  const before = (await db().query(`SELECT screen_seen_at,screen_interactive FROM tv_screens WHERE owner_id=$1 AND room_id=$2`, [ownerId, roomId])).rows[0];
  // owner 15/12/2026: + the TV's Android language as it reports it now (≥ 1.31, $13), shown on the room's card
  const row = (await db().query(
    `UPDATE tv_screens SET screen_seen_at=$3,screen_interactive=$4,app_version=COALESCE($5,app_version),app_admin=COALESCE($6,app_admin),
       volume_percent=COALESCE($7,volume_percent),volume_muted=COALESCE($8,volume_muted),volume_fixed=COALESCE($9,volume_fixed),
       caps_json=COALESCE($10,caps_json),policy_clamped_at=CASE WHEN $11::boolean THEN $3 ELSE policy_clamped_at END,policy_rev_applied=COALESCE($12,policy_rev_applied),
       system_locale=COALESCE($13,system_locale),system_locale_at=CASE WHEN $13::text IS NOT NULL THEN $3 ELSE system_locale_at END
      WHERE owner_id=$1 AND room_id=$2 RETURNING ${POWER_METHOD_SQL} AS method,screen_auto_state,network_standby,power_off_mode`,
    [ownerId, roomId, now, b(report.interactive), report.version, b(report.admin), report.volume ?? null, b(report.muted), b(report.fixed), report.caps ? JSON.stringify(parseCapabilities(report.caps)) : null, report.clamped === true, report.policyRev ?? null, report.locale ?? null],
  )).rows[0];
  if (row && before) {
    const prevSeen = num(before.screen_seen_at), prevOn = num(before.screen_interactive), nowOn = b(report.interactive);
    if (prevSeen !== null && now - prevSeen > GAP_MS) {
      await powerEvent(ownerId, roomId, now, "GAP", JSON.stringify({ from: prevSeen, to: now, seconds: Math.round((now - prevSeen) / 1000), screenBefore: prevOn, screenAfter: nowOn }));
    }
    if (nowOn !== null && prevOn !== null && nowOn !== prevOn) {
      await powerEvent(ownerId, roomId, now, "SCREEN", JSON.stringify({ on: nowOn === 1, standby: report.standby ?? null }));
    }
  }
  if (row && report.standby) await db().query(`UPDATE tv_screens SET standby_diag=$3 WHERE owner_id=$1 AND room_id=$2`, [ownerId, roomId, JSON.stringify(report.standby)]);
  // v163: the menu lock as the TV read it (≥ 1.14); the state is derived here, never taken from the app as text.
  if (row && report.menuLock && parseMenuLockRaw(report.menuLock)) {
    await db().query(`UPDATE tv_screens SET menu_lock_raw=$3,menu_lock_state=$4,menu_lock_seen_at=$5 WHERE owner_id=$1 AND room_id=$2`, [ownerId, roomId, report.menuLock, menuLockState(report.menuLock), now]);
  }
  // 1.26: the TV's own lock watch (every Android user). The protection state is derived here; a change INTO
  // SECURITY_DEGRADED notifies the staff once (with the room and the reason), never on every check.
  if (row && report.lockWatch) await recordLockWatch(ownerId, roomId, report, now);
  // Sound policy for apps that apply it (≥ 1.9), whatever the power method.
  // v207: a 1.22 device applies the sound policy only with volume_control SUPPORTED & VERIFIED.
  const policy = row && report.version !== null && report.version >= 10 && (!gate || gate("SET_VOLUME")) ? (await soundPolicies(ownerId))[roomId] ?? null : null;
  // v164 (≥ 1.15): keep CPU / Wi-Fi awake in standby or not, and how PMS OFF is done in this room.
  const standby = row && report.version !== null && report.version >= 16 ? { network: Number(row.network_standby) !== 0, offMode: String(row.power_off_mode ?? "device_admin") } : null;
  // Only apps that report their state (≥ 1.8) take commands; older apps keep working without remote control.
  if (!row || report.version === null) return { command: null, policy, standby };
  if (row.method !== "android_agent") {
    // Sound commands work in any room with an app ≥ 1.9; screen on / off only with the «android_agent» method.
    await expire(ownerId, roomId, now);
    return { command: await deliver(ownerId, roomId, now, true, gate), policy, standby };
  }
  const { settings } = await loadPowerSettings(ownerId);
  if (settings.enabled) {
    // Owner 19/12/2026: the TV turns on ONCE at the check-in — with the room's presence sensor, on its first motion after
    // the check-in (agentStayWant); never from the arrival day's switch-on time, never again on later motion. After the
    // check-out it wakes for the clearing if it is off, and turns off once the clearing has ended (autoScreenCommand).
    const stays = (await db().query(`SELECT id,status,checked_in_at FROM bookings WHERE owner_id=$1 AND room_id=$2 AND status='checked_in'`, [ownerId, roomId])).rows
      .map((x) => ({ id: Number(x.id), status: String(x.status), checked_in_at: x.checked_in_at === null ? null : Number(x.checked_in_at) }));
    const sensor = stays.length && settings.acEnabled && settings.acPresence ? await roomSensor(ownerId, roomId) : null;
    // 18/12/2026 (owner: «πατάω Δοκιμή καθαρισμού 30′ και κλείνει η τηλεόραση»): the screen stays on while the TV still has a
    // privacy clearing to run (check-out job or a running cleanup trial), also when the next guest is already checked in but
    // the TV is not yet «on» for them (a clearing is never cut off by the new check-in). A guest's «on» is latched to their
    // stay (agentScreenTarget): never switched off by a sensor reading, a settings change or a clearing while they stay.
    const clearing = await agentClearingPending(ownerId, roomId, now);
    const room = stays.length ? await roomPrepared(ownerId, roomId) : null;
    const pick = agentScreenTarget(row.screen_auto_state === null ? null : String(row.screen_auto_state), stays, sensor, now, clearing, room);
    const onRecently = pick.target === "clean" && (await db().query(
      `SELECT 1 FROM tv_screen_commands WHERE owner_id=$1 AND room_id=$2 AND command='SCREEN_ON' AND created_at>$3 LIMIT 1`, [ownerId, roomId, now - CLEAN_WAKE_EVERY_MS])).rows.length > 0;
    const auto = autoScreenCommand(row.screen_auto_state === null ? null : pick.prev, pick.target, settings, report.interactive ?? null, onRecently);
    if (pick.state !== row.screen_auto_state) await db().query(`UPDATE tv_screens SET screen_auto_state=$3 WHERE owner_id=$1 AND room_id=$2`, [ownerId, roomId, pick.state]);
    if (auto.command) await queueCommand(ownerId, roomId, auto.command, "auto", null);
  }
  await expire(ownerId, roomId, now);
  return { command: await deliver(ownerId, roomId, now, false, gate), policy, standby };
}

/**
 * Keep the screen on for the TV's own privacy clearing (agent path only; the plug path keeps its clearingPending rule).
 * Narrower than clearingPending (review 18/12/2026): a running supervised cleanup trial of this room's TV, or a tv_agent
 * job of the last 24 h, not settled by staff, not a trial record (CLEANUP_TRIAL / CLEANUP_TRIAL_RESULT count only while
 * the trial runs) nor stopped by the capability gate or an unbinding (CAPABILITY_* / DEVICE_UNBOUND: it will not run), that is
 *  - running on the TV now (RUNNING with a live lease), whatever its age (2nd review, finding 1);
 *  - re-queued by staff and not yet taken by the TV (next_retry_ms = 0: «Επανάληψη» / an approved app removal; 2nd review,
 *    finding 2), on an ACTIVE enrolled (v207) TV of the room — one that can take it (3rd review);
 *  - or created in the last AGENT_CLEARING_KEEP_ON_MS and still to run (QUEUED / RUNNING / RETRY_PENDING, or back to
 *    staff with a TV retry). Automatic retries later than that do not keep an empty room's screen lit between runs:
 *    each run wakes it (live lease) and the off follows its report.
 * A job nothing will run (old TV, gateway, expired or finished trial, gate-blocked) never keeps the screen lit for long.
 */
/** A wake for the check-out clearing is re-sent at most this often while the TV still reports its screen off. */
export const CLEAN_WAKE_EVERY_MS = 5 * 60_000;
/**
 * The room's presence sensor (Tuya, read by the A/C automation: scripts/room-ac-worker.mjs) for the check-in «on», or null
 * when the room has none: { motionAt } = last time it SAW someone (never the A/C's «just checked in» assumption),
 * { checkedAt } = last time it answered.
 */
async function roomSensor(ownerId: string, roomId: number): Promise<{ motionAt: number | null; checkedAt: number | null; emptyAt: number | null } | null> {
  const r = (await db().query(`SELECT presence_motion_at,presence_checked_at,presence_empty_at FROM room_ac_devices WHERE owner_id=$1 AND room_id=$2 AND presence_device_id<>''`, [ownerId, roomId])).rows[0];
  if (!r) return null;
  const n = (v: unknown) => (v === null || v === undefined ? null : Number(v));
  return { motionAt: n(r.presence_motion_at), checkedAt: n(r.presence_checked_at), emptyAt: n(r.presence_empty_at) };
}
/**
 * Owner 19/12/2026: is the room ready (housekeeping approved, the PMS's own rule: ROOM_READY_SQL) and since when — the
 * latest finish / approval of a closed housekeeping task. A check-in before the room is ready (the «no check-in until
 * ready» rule switched off) must not turn the TV on for the housekeeper.
 */
async function roomPrepared(ownerId: string, roomId: number): Promise<{ ready: boolean; readySince: number | null } | null> {
  const r = (await db().query(
    `SELECT ${ROOM_READY_SQL} AS ready,
            (SELECT MAX(GREATEST(COALESCE(t.completed_at,0),COALESCE(t.inspected_at,0))) FROM housekeeping_tasks t
              WHERE t.owner_id=r.owner_id AND t.room_id=r.id AND t.status NOT IN (${OPEN_TASK_STATUSES.map((x) => `'${x}'`).join(",")})) AS ready_since,
            (SELECT MAX(m.resolved_at) FROM maintenance_notices m WHERE m.owner_id=r.owner_id AND m.room_id=r.id AND m.status='resolved') AS repaired_at
       FROM rooms r WHERE r.owner_id=$1 AND r.id=$2`, [ownerId, roomId])).rows[0];
  if (!r) return null;
  // a repair resolved without a housekeeping task (review 19/12/2026) also makes the room ready at that moment
  const since = Math.max(r.ready_since === null ? 0 : Number(r.ready_since), r.repaired_at === null ? 0 : Number(r.repaired_at));
  return { ready: r.ready === true || r.ready === 1 || r.ready === "t", readySince: since > 0 ? since : null };
}
export const AGENT_CLEARING_KEEP_ON_MS = 2 * 3600_000;
export async function agentClearingPending(ownerId: string, roomId: number, now = Date.now()): Promise<boolean> {
  const job = await db().query(
    `SELECT 1 FROM tv_privacy_jobs WHERE owner_id=$1 AND room_id=$2 AND executor='tv_agent' AND staff_checked_at_ms IS NULL AND created_at_ms>$4
        AND COALESCE(error_code,'') NOT LIKE 'CLEANUP\\_TRIAL%' AND COALESCE(error_code,'') NOT LIKE 'CAPABILITY\\_%' AND COALESCE(error_code,'')<>'DEVICE_UNBOUND'
        AND ((status='RUNNING' AND COALESCE(lease_until_ms,0)>$5)
          OR (next_retry_ms=0 AND status IN ('RETRY_PENDING','NEEDS_STAFF') AND EXISTS (SELECT 1 FROM tv_screens s JOIN tv_devices d ON d.owner_id=s.owner_id AND d.tv_screen_id=s.id AND s.install_id=$6||d.device_id AND s.binding_version=d.binding_version
                WHERE s.owner_id=$1 AND s.room_id=$2 AND s.active=1 AND d.status='ACTIVE'))
          OR (created_at_ms>$3 AND (status IN ('QUEUED','RUNNING','RETRY_PENDING') OR (status='NEEDS_STAFF' AND next_retry_ms IS NOT NULL)))) LIMIT 1`,
    [ownerId, roomId, now - AGENT_CLEARING_KEEP_ON_MS, now - 24 * 3600_000, now, TV2_PREFIX],
  );
  if (job.rows.length) return true;
  const s = (await db().query(`SELECT install_id FROM tv_screens WHERE owner_id=$1 AND room_id=$2 AND active=1`, [ownerId, roomId])).rows[0];
  const install = String(s?.install_id ?? "");
  if (!install.startsWith(TV2_PREFIX)) return false;
  const d = (await db().query(`SELECT * FROM tv_devices WHERE owner_id=$1 AND device_id=$2`, [ownerId, install.slice(TV2_PREFIX.length)])).rows[0];
  return Boolean(d && (await activeCleanupTrial(db(), ownerId, d, now)));
}

/** Hand over the newest waiting command once (atomic). soundOnly: rooms not run by the app keep screen commands back. */
async function deliver(ownerId: string, roomId: number, now: number, soundOnly: boolean, gate: ((command: string, source?: string, id?: number) => boolean) | null = null) {
  // v207: a 1.22 device never receives a command whose capability is not SUPPORTED & VERIFIED for its model + firmware
  // (unknown commands included) — such commands end FAILED · CAPABILITY_NOT_VERIFIED instead of waiting.
  if (gate) {
    const waiting = (await db().query(`SELECT id,command,source FROM tv_screen_commands WHERE owner_id=$1 AND room_id=$2 AND status='PENDING'`, [ownerId, roomId])).rows;
    for (const w of waiting) if (!gate(String(w.command), String(w.source), Number(w.id))) await db().query(`UPDATE tv_screen_commands SET status='FAILED',error='CAPABILITY_NOT_VERIFIED',finished_at=$3 WHERE owner_id=$1 AND id=$2 AND status='PENDING'`, [ownerId, w.id, now]);
  }
  // v206 (Phase 2): an unlock queued before a guest checked in is not handed out any more (settings stay locked
  // while the room is occupied) — it ends FAILED · ROOM_OCCUPIED instead. A MAINTENANCE unlock (owner / admin, with a
  // reason and a scheduled re-lock) is meant for an occupied room and is handed out.
  await db().query(
    `UPDATE tv_screen_commands SET status='FAILED',error='ROOM_OCCUPIED',finished_at=$3 WHERE owner_id=$1 AND room_id=$2 AND status='PENDING' AND command='MENU_UNLOCK' AND source NOT IN ('maintenance','emergency')
       AND EXISTS (SELECT 1 FROM bookings b WHERE b.owner_id=$1 AND b.room_id=$2 AND b.status='checked_in')`,
    [ownerId, roomId, now],
  );
  // security review 14/12/2026 (Corali TV 1.30): a set-up window only to an app that knows it (≥ 1.30) — an older app
  // would answer UNKNOWN_COMMAND — and a plain one (no guest confirmed when it was sent) not once a guest checked in.
  // 3rd independent review (finding 1b): a CLOSE (value 0) is always handed out — it only takes rights away.
  const setup = (await db().query(`SELECT c.id,c.source,c.value,s.app_version FROM tv_screen_commands c LEFT JOIN tv_screens s ON s.owner_id=c.owner_id AND s.room_id=c.room_id WHERE c.owner_id=$1 AND c.room_id=$2 AND c.status='PENDING' AND c.command='SETUP_WINDOW'`, [ownerId, roomId])).rows;
  if (setup.length) {
    const occupiedNow = Boolean((await db().query(`SELECT 1 FROM bookings WHERE owner_id=$1 AND room_id=$2 AND status='checked_in' LIMIT 1`, [ownerId, roomId])).rowCount);
    for (const w of setup) {
      const closing = w.value !== null && w.value !== undefined && Number(w.value) === SETUP_WINDOW_CLOSE;
      const why = w.app_version === null || w.app_version === undefined || Number(w.app_version) < SETUP_WINDOW_APP ? "APP_TOO_OLD" : occupiedNow && !closing && String(w.source) !== "maintenance" ? "ROOM_OCCUPIED" : null;
      if (why) await db().query(`UPDATE tv_screen_commands SET status='FAILED',error=$3,finished_at=$4 WHERE owner_id=$1 AND id=$2 AND status='PENDING'`, [ownerId, w.id, why, now]);
    }
  }
  // review 13/12/2026: a SCREEN_OFF queued for an EMPTY room (bulk «Σβήσιμο οθόνης όλων τα άδεια δωμάτια») is not
  // handed out once the room is in use (a guest checked in, or a confirmed arrival past the switch-on time).
  const emptyOff = (await db().query(`SELECT id FROM tv_screen_commands WHERE owner_id=$1 AND room_id=$2 AND status='PENDING' AND command='SCREEN_OFF' AND source='empty_room'`, [ownerId, roomId])).rows;
  if (emptyOff.length && (await roomsInUse(ownerId, [roomId])).has(roomId)) {
    await db().query(`UPDATE tv_screen_commands SET status='FAILED',error='ROOM_OCCUPIED',finished_at=$3 WHERE owner_id=$1 AND id = ANY($2::bigint[]) AND status='PENDING'`, [ownerId, emptyOff.map((r) => Number(r.id)), now]);
  }
  const next = (await db().query(
    `UPDATE tv_screen_commands SET status='DELIVERED',delivered_at=$3 WHERE id=(SELECT id FROM tv_screen_commands WHERE owner_id=$1 AND room_id=$2 AND status='PENDING' AND COALESCE(not_before,0)<=$3 ${soundOnly ? "AND command NOT IN ('SCREEN_ON','SCREEN_OFF')" : ""} ORDER BY id ASC LIMIT 1) AND status='PENDING' RETURNING id,command,value,cap,source`,
    [ownerId, roomId, now],
  )).rows[0];
  if (!next) return null;
  // v207: queued between the scan above and this hand-out → checked again, never delivered ungated. Never handed to the TV
  // → delivered_at cleared again (review 15/12/2026: «received by the TV» must mean exactly that).
  if (gate && !gate(String(next.command), String(next.source), Number(next.id))) {
    await db().query(`UPDATE tv_screen_commands SET status='FAILED',error='CAPABILITY_NOT_VERIFIED',finished_at=$3,delivered_at=NULL WHERE owner_id=$1 AND id=$2`, [ownerId, next.id, now]);
    return null;
  }
  const cmd = { id: Number(next.id), command: String(next.command), value: num(next.value), cap: num(next.cap) };
  // v172: the app downloads this file from its own server and installs it only if the SHA-256 matches.
  if (cmd.command !== "APP_UPDATE") return cmd;
  // v207 PILOT: the pilot build (TV_APP_PILOT) only for a command queued for it AND only while the pilot is available (test DB, file)
  if (cmd.value === TV_APP_PILOT.versionCode) {
    const app = (await db().query(`SELECT app_version FROM tv_screens WHERE owner_id=$1 AND room_id=$2`, [ownerId, roomId])).rows[0]?.app_version;
    if (!(await pilotAvailable(ownerId)) || app === null || app === undefined || Number(app) !== TV_APP_PILOT.fromVersion || (await pilotRoomTaken(ownerId, roomId, false))) {
      await db().query(`UPDATE tv_screen_commands SET status='FAILED',error='PILOT_NOT_AVAILABLE',finished_at=$3,delivered_at=NULL WHERE owner_id=$1 AND id=$2`, [ownerId, cmd.id, now]);
      return null;
    }
    return { ...cmd, file: TV_APP_PILOT.file, sha256: TV_APP_PILOT.sha256 };
  }
  // v207 review: only an update to exactly TV_APP_LATEST gets its file; any other target (an old pilot value after a
  // bump) ends FAILED instead of being handed another build.
  if (cmd.value !== TV_APP_LATEST.versionCode) {
    await db().query(`UPDATE tv_screen_commands SET status='FAILED',error='UPDATE_TARGET_UNKNOWN',finished_at=$3,delivered_at=NULL WHERE owner_id=$1 AND id=$2`, [ownerId, cmd.id, now]);
    return null;
  }
  return { ...cmd, file: TV_APP_LATEST.file, sha256: TV_APP_LATEST.sha256 };
}

/** Sound policies of all rooms (desired state set in PMS → Corali TV → Ήχος). */
export async function soundPolicies(ownerId: string): Promise<Record<number, SoundPolicy & { rev: number }>> {
  const rows = (await db().query(`SELECT room_id,default_volume,min_volume,max_volume,enforce_max,updated_at FROM tv_sound_policies WHERE owner_id=$1`, [ownerId])).rows;
  // minVolume is in the policy JSON the TV gets: the app ≤ 1.29 ignores it (the PMS keeps its own commands above it); 1.30 can enforce it
  return Object.fromEntries(rows.map((r) => [Number(r.room_id), { ...(soundPolicyFromRow(r) as SoundPolicy), rev: Number(r.updated_at) }]));
}

/** Save one policy for several rooms (bulk); returns the rooms saved. The TVs pick it up on their next check. */
export async function saveSoundPolicy(ownerId: string, roomIds: number[], raw: unknown, userId: number): Promise<number[]> {
  const p = normalizeSoundPolicy(raw);
  const now = Date.now();
  const saved: number[] = [];
  for (const roomId of roomIds) {
    const r = await db().query(
      `INSERT INTO tv_sound_policies(owner_id,room_id,default_volume,max_volume,enforce_max,updated_by,updated_at,min_volume)
         SELECT $1,$2,$3,$4,$5,$6,$7,$8 WHERE EXISTS (SELECT 1 FROM tv_screens WHERE owner_id=$1 AND room_id=$2)
       ON CONFLICT(owner_id,room_id) DO UPDATE SET default_volume=$3,max_volume=$4,enforce_max=$5,updated_by=$6,updated_at=$7,min_volume=$8`,
      [ownerId, roomId, p.defaultVolume, p.maxVolume, p.enforceMax ? 1 : 0, userId, now, p.minVolume],
    );
    if (r.rowCount) saved.push(roomId);
  }
  return saved;
}

/** The app's report for a delivered command; applied once. */
export async function agentReport(ownerId: string, roomId: number, id: number, report: { status?: string; interactive?: boolean; error?: string; volume?: number; muted?: boolean; fixed?: boolean; opened?: boolean; detail?: string; menuLock?: string; version?: number; locale?: string }): Promise<string | null> {
  // v207 review: a report that arrives after the ack window is judged after expiry (UNVERIFIED / TIMEOUT), never EXECUTED
  await expire(ownerId, roomId, Date.now());
  const r = (await db().query(`SELECT id,command,status,value,cap,created_at FROM tv_screen_commands WHERE id=$1 AND owner_id=$2 AND room_id=$3`, [id, ownerId, roomId])).rows[0];
  if (!r) return null;
  let next = reportStatus({ status: String(r.status), command: String(r.command), value: num(r.value), cap: num(r.cap) }, report);
  if (!next) {
    // v207 review: a late (or repeated) report does not change the command, but the TV's readings are still current
    const t = Date.now();
    if (Number.isInteger(report.version)) await db().query(`UPDATE tv_screens SET app_version=$3 WHERE owner_id=$1 AND room_id=$2`, [ownerId, roomId, report.version]);
    if (Number.isInteger(report.volume) || typeof report.muted === "boolean") {
      await db().query(`UPDATE tv_screens SET volume_percent=COALESCE($3,volume_percent),volume_muted=COALESCE($4,volume_muted) WHERE owner_id=$1 AND room_id=$2`, [ownerId, roomId, Number.isInteger(report.volume) ? report.volume : null, typeof report.muted === "boolean" ? (report.muted ? 1 : 0) : null]);
    }
    if (report.menuLock && parseMenuLockRaw(report.menuLock)) {
      await db().query(`UPDATE tv_screens SET menu_lock_raw=$3,menu_lock_state=$4,menu_lock_seen_at=$5 WHERE owner_id=$1 AND room_id=$2`, [ownerId, roomId, report.menuLock, menuLockState(report.menuLock), t]);
    }
    return String(r.status);
  }
  let byOther = false;
  if (next === "EXECUTED" && String(r.command) === "SCREEN_ON") {
    // v166: the screen came on by the remote (or Cast) while the command waited for an unreachable TV — the TV then
    // takes the command and finds the screen on. That is not a PMS wake-up: never shown as success.
    byOther = Boolean((await db().query(
      `SELECT 1 FROM tv_power_events WHERE owner_id=$1 AND room_id=$2 AND kind='SCREEN' AND (detail->>'on')::boolean AND NOT detail ? 'command' AND at>=$3 LIMIT 1`,
      [ownerId, roomId, Number(r.created_at)],
    )).rowCount);
    if (byOther) next = "FAILED";
  }
  // v167: Lock / Unlock — the server's own verdict from the reported state (the TV's code when it refused).
  const lockVerdict = MENU_LOCK_COMMANDS.includes(String(r.command) as never) ? menuLockVerdict(String(r.command), report) : null;
  const updateError = String(r.command) === "APP_UPDATE" && next === "FAILED" && !report.error ? "VERSION_NOT_CHANGED" : "";
  const error = (byOther ? "TURNED_ON_BY_REMOTE" : next === "EXECUTED" ? "" : String(lockVerdict?.error || report.error || updateError || (next === "UNVERIFIED" ? "NO_STATE" : "STATE_DID_NOT_CHANGE"))).replace(/[^A-Za-z0-9_ .:-]/g, "").slice(0, 120);
  const now = Date.now();
  if (report.menuLock && parseMenuLockRaw(report.menuLock)) {
    await db().query(`UPDATE tv_screens SET menu_lock_raw=$3,menu_lock_state=$4,menu_lock_seen_at=$5 WHERE owner_id=$1 AND room_id=$2`, [ownerId, roomId, report.menuLock, menuLockState(report.menuLock), now]);
  }
  const error2 = next === "FAILED" && report.fixed === true && !report.error ? "FIXED_VOLUME" : error;
  // v164: the TV's own text (wake method used, diagnostics), printable characters only, at most 4000.
  const detail = typeof report.detail === "string" ? report.detail.replace(/[^\x20-\x7E\n\u0370-\u03FF]/g, "").slice(0, 4000) : null;
  await db().query(`UPDATE tv_screen_commands SET status=$2,error=$3,finished_at=$4,result_volume=$5,result_muted=$6,result_text=COALESCE($7,result_text) WHERE id=$1 AND status='DELIVERED'`, [id, next, error2, now, Number.isInteger(report.volume) ? report.volume : null, typeof report.muted === "boolean" ? (report.muted ? 1 : 0) : null, detail]);
  if (Number.isInteger(report.version)) await db().query(`UPDATE tv_screens SET app_version=$3 WHERE owner_id=$1 AND room_id=$2`, [ownerId, roomId, report.version]);
  // 9th review 15/12/2026: a language change the TV confirmed is its language now (the card never shows an older one)
  const loc = next === "EXECUTED" && String(r.command) === "SET_LANGUAGE" ? cleanLocale(report.locale) : null;
  if (loc) await db().query(`UPDATE tv_screens SET system_locale=$3,system_locale_at=$4 WHERE owner_id=$1 AND room_id=$2`, [ownerId, roomId, loc, now]);
  if (Number.isInteger(report.volume) || typeof report.muted === "boolean") {
    await db().query(`UPDATE tv_screens SET volume_percent=COALESCE($3,volume_percent),volume_muted=COALESCE($4,volume_muted) WHERE owner_id=$1 AND room_id=$2`, [ownerId, roomId, Number.isInteger(report.volume) ? report.volume : null, typeof report.muted === "boolean" ? (report.muted ? 1 : 0) : null]);
  }
  if (typeof report.interactive === "boolean") {
    // v164: a screen change reported with a command is recorded as an event too (with the command that caused it).
    const prev = (await db().query(`SELECT screen_interactive FROM tv_screens WHERE owner_id=$1 AND room_id=$2`, [ownerId, roomId])).rows[0];
    if (prev && prev.screen_interactive !== null && Number(prev.screen_interactive) !== (report.interactive ? 1 : 0)) {
      await powerEvent(ownerId, roomId, now, "SCREEN", JSON.stringify({ on: report.interactive, command: String(r.command), commandId: id }));
    }
    await db().query(`UPDATE tv_screens SET screen_interactive=$3,screen_seen_at=$4 WHERE owner_id=$1 AND room_id=$2`, [ownerId, roomId, report.interactive ? 1 : 0, now]);
  }
  return next;
}

/** The newest command per room, after expiry, for the PMS screen. */
export async function latestCommands(ownerId: string): Promise<Record<number, CommandRow>> {
  await expire(ownerId, null, Date.now());
  // A command scheduled for later (the re-lock after a maintenance unlock) is not «the last command» yet.
  const rows = (await db().query(`SELECT DISTINCT ON (room_id) * FROM tv_screen_commands WHERE owner_id=$1 AND NOT (status='PENDING' AND COALESCE(not_before,0)>$2) ORDER BY room_id, id DESC`, [ownerId, Date.now()])).rows;
  return Object.fromEntries(rows.map((x) => [Number(x.room_id), toRow(x)]));
}

/** v207 (owner 2/12/2026: everything for a TV on ONE card): the last commands of every room, newest first. */
export async function recentCommands(ownerId: string, perRoom = 20): Promise<Record<number, (CommandRow & { by: string | null })[]>> {
  // with who sent it: the report of every command (sent → delivered → the TV's measured result) on the room's own screen
  const rows = (await db().query(
    `SELECT x.*, u.display_name AS by_name FROM (SELECT c.*, row_number() OVER (PARTITION BY room_id ORDER BY id DESC) AS rn FROM tv_screen_commands c WHERE owner_id=$1 AND created_at > $3) x
       LEFT JOIN pms_staff_users u ON u.owner_id=x.owner_id AND u.id::text = x.created_by::text
      WHERE x.rn <= $2 ORDER BY x.room_id, x.id DESC`,
    [ownerId, perRoom, Date.now() - 30 * 24 * 60 * 60_000],
  )).rows;
  const out: Record<number, (CommandRow & { by: string | null })[]> = {};
  for (const x of rows) (out[Number(x.room_id)] ??= []).push({ ...toRow(x), by: x.by_name ? String(x.by_name) : null });
  return out;
}

/** v206: rooms with a re-lock waiting after a maintenance unlock → when it is due (for the PMS screen). */
export async function pendingRelocks(ownerId: string): Promise<Record<number, number>> {
  const rows = (await db().query(`SELECT room_id,min(not_before) AS due FROM tv_screen_commands WHERE owner_id=$1 AND source='relock' AND status='PENDING' GROUP BY room_id`, [ownerId])).rows;
  return Object.fromEntries(rows.map((x) => [Number(x.room_id), Number(x.due)]));
}

/** Corali TV app versions: sound commands (1.9) and the applied-policy report (1.10). */
export const SOUND_APP = 10;
export const POLICY_ACK_APP = 11;
const RESET_TTL_MS = 30 * 60_000;

export type ResetRoomResult = { roomId: number; roomCode: string; policySaved: boolean; commandIds: number[]; status: ResetStatus };

/**
 * v160 reset for the selected rooms (never all implicitly). Idempotent by key: a repeat returns the first request.
 * Saves the policy (desired state) and queues the sound steps; per room the status then follows the TV's reports.
 * Never touches the room token, Wi-Fi, power method, welcome screen, bookings or any factory / vendor setting.
 */
export async function runReset(ownerId: string, userId: number, action: ResetAction | "restore_sound", roomIds: number[], key: string, preset: unknown): Promise<{ requestId: number; repeated: boolean }> {
  const existing = (await db().query(`SELECT id FROM tv_reset_requests WHERE owner_id=$1 AND idempotency_key=$2`, [ownerId, key])).rows[0];
  if (existing) return { requestId: Number(existing.id), repeated: true };
  const now = Date.now();
  const screens = new Map((await db().query(`SELECT room_id,app_version FROM tv_screens WHERE owner_id=$1 AND active=1`, [ownerId])).rows.map((r) => [Number(r.room_id), r.app_version === null ? null : Number(r.app_version)]));
  const before = await soundPolicies(ownerId);
  const after: Record<number, unknown> = {}, commands: Record<number, number[]> = {};
  const ins = await db().query(
    `INSERT INTO tv_reset_requests(owner_id,idempotency_key,action,room_ids,actor_id,created_at) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(owner_id,idempotency_key) DO NOTHING RETURNING id`,
    [ownerId, key, action, JSON.stringify(roomIds), userId, now],
  );
  if (!ins.rowCount) return { requestId: Number((await db().query(`SELECT id FROM tv_reset_requests WHERE owner_id=$1 AND idempotency_key=$2`, [ownerId, key])).rows[0].id), repeated: true };
  for (const roomId of roomIds) {
    if (!screens.has(roomId)) continue;
    const plan = resetPlan(action, before[roomId] ?? null, preset);
    if (plan.policy) { await saveSoundPolicy(ownerId, [roomId], plan.policy, userId); after[roomId] = plan.policy; }
    const version = screens.get(roomId) ?? null;
    if (version === null || version < SOUND_APP) continue; // APP_TOO_OLD: the policy waits for the app update
    const ids: number[] = [];
    for (const [i, step] of plan.commands.entries()) {
      const c = await queueCommand(ownerId, roomId, step.command, "reset", userId, step.value, { supersede: i === 0, ttlMs: RESET_TTL_MS });
      if (c) ids.push(c.id);
    }
    commands[roomId] = ids;
  }
  await db().query(`UPDATE tv_reset_requests SET before_json=$2,after_json=$3,commands_json=$4 WHERE id=$1`, [ins.rows[0].id, JSON.stringify(Object.fromEntries(roomIds.map((r) => [r, before[r] ?? null]))), JSON.stringify(after), JSON.stringify(commands)]);
  return { requestId: Number(ins.rows[0].id), repeated: false };
}

/** Status of a reset request per room, from the TVs' own reports (commands + applied policy). */
export async function resetResults(ownerId: string, requestId: number): Promise<{ action: string; results: ResetRoomResult[] } | null> {
  const req = (await db().query(`SELECT * FROM tv_reset_requests WHERE owner_id=$1 AND id=$2`, [ownerId, requestId])).rows[0];
  if (!req) return null;
  const now = Date.now();
  await expire(ownerId, null, now);
  const roomIds = JSON.parse(String(req.room_ids)) as number[];
  const after = JSON.parse(String(req.after_json)) as Record<string, unknown>;
  const cmdIds = JSON.parse(String(req.commands_json)) as Record<string, number[]>;
  const all = Object.values(cmdIds).flat();
  const cmds = new Map(all.length ? (await db().query(`SELECT id,status FROM tv_screen_commands WHERE owner_id=$1 AND id = ANY($2::bigint[])`, [ownerId, all])).rows.map((r) => [Number(r.id), String(r.status)]) : []);
  const policies = await soundPolicies(ownerId);
  const screens = new Map((await db().query(`SELECT s.room_id,r.code,s.app_version,s.screen_seen_at,s.screen_interactive,s.policy_rev_applied FROM tv_screens s JOIN rooms r ON r.id=s.room_id AND r.owner_id=s.owner_id WHERE s.owner_id=$1`, [ownerId])).rows.map((r) => [Number(r.room_id), r]));
  const results = roomIds.map((roomId): ResetRoomResult => {
    const s = screens.get(roomId);
    const ids = cmdIds[String(roomId)] ?? [];
    const online = s ? !["offline", "unknown"].includes(agentState(num(s.screen_seen_at), num(s.screen_interactive), now)) : false;
    return {
      roomId, roomCode: s ? String(s.code) : String(roomId), policySaved: String(roomId) in after, commandIds: ids,
      status: resetRoomStatus({ appVersion: s ? num(s.app_version) : null, online, commands: ids.map((id) => ({ status: cmds.get(id) ?? "PENDING" })), policyRev: String(roomId) in after ? policies[roomId]?.rev ?? null : null, appliedRev: s ? num(s.policy_rev_applied) : null, needsPolicyAck: String(roomId) in after }),
    };
  });
  return { action: String(req.action), results };
}

/** Record a power event and drop this room's events older than 24 hours (only the last day is kept). */
async function powerEvent(ownerId: string, roomId: number, now: number, kind: "GAP" | "SCREEN", detail: string): Promise<void> {
  await db().query(`INSERT INTO tv_power_events(owner_id,room_id,at,kind,detail) VALUES($1,$2,$3,$4,$5::jsonb)`, [ownerId, roomId, now, kind, detail]);
  await db().query(`DELETE FROM tv_power_events WHERE owner_id=$1 AND room_id=$2 AND at<$3`, [ownerId, roomId, now - EVENT_KEEP_MS]);
}

/**
 * 1.26: the TV's own lock watch (every Android user). The protection state is derived HERE from THIS report only: a
 * 1.26 report without the users code («u») is not a lock state at all (UNKNOWN) — never an older state from the database.
 * SECURITY_DEGRADED is notified once per episode and only after it lasted LOCK_DEGRADED_NOTIFY_MS (a restart or one
 * ADB timeout is not an alarm); back to PROTECTED / UNLOCKED ends the episode.
 */
async function recordLockWatch(ownerId: string, roomId: number, report: AgentReport, now: number): Promise<void> {
  const lw = report.lockWatch!;
  const parsed = report.menuLock ? parseMenuLockRaw(report.menuLock) : null;
  const lockState = parsed && parsed.users ? menuLockState(report.menuLock) : "UNKNOWN";
  let sec = lockSecurity({ appVersion: report.version ?? null, lockState, watchAge: lw.age, watchError: lw.error, watchSeenAt: now, now });
  if (sec.state === "UNLOCKED") {
    // «unlocked on purpose» only inside the window of an unlock the PMS really executed (its relock minutes, + 2 min);
    // any other open state (the TV's watch failed, something re-enabled Settings) is an alarm
    const ok = (await db().query(
      `SELECT 1 FROM tv_screen_commands WHERE owner_id=$1 AND room_id=$2 AND command='MENU_UNLOCK' AND status='EXECUTED'
         AND finished_at >= $3::bigint - (LEAST(COALESCE(value, $4::int), 1440)::bigint * 60000 + 120000) LIMIT 1`, [ownerId, roomId, now, UNLOCK_LOCAL_RELOCK_MIN])).rowCount;
    if (!ok) sec = { state: "SECURITY_DEGRADED", reason: "UNEXPECTED_UNLOCK" };
  }
  await upsertLockWatch(ownerId, roomId, now, sec.state, sec.reason, { age: lw.age, error: lw.error });
}
async function upsertLockWatch(ownerId: string, roomId: number, now: number, state: string, reason: string, seen: { age: number | null; error: string | null } | null): Promise<void> {
  const prev = (await db().query(`SELECT security_state,degraded_since,notified_at FROM tv_lock_watch WHERE owner_id=$1 AND room_id=$2`, [ownerId, roomId])).rows[0];
  const degraded = state === "SECURITY_DEGRADED";
  const since = degraded ? (prev?.security_state === "SECURITY_DEGRADED" && prev.degraded_since ? Number(prev.degraded_since) : now) : null;
  let notified = degraded && prev?.security_state === "SECURITY_DEGRADED" ? num(prev.notified_at) : null;
  if (degraded && notified === null && since !== null && now - since >= LOCK_DEGRADED_NOTIFY_MS) {
    await notifyDegraded(ownerId, roomId, reason);
    notified = now;
  }
  if (seen) {
    await db().query(
      `INSERT INTO tv_lock_watch(owner_id,room_id,age,error,seen_at,security_state,degraded_since,degraded_reason,notified_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (owner_id,room_id) DO UPDATE SET age=EXCLUDED.age,error=EXCLUDED.error,seen_at=EXCLUDED.seen_at,security_state=EXCLUDED.security_state,
         degraded_since=EXCLUDED.degraded_since,degraded_reason=EXCLUDED.degraded_reason,notified_at=EXCLUDED.notified_at`,
      [ownerId, roomId, seen.age, seen.error, now, state, since, degraded ? reason : null, notified]);
  } else {
    await db().query(`UPDATE tv_lock_watch SET security_state=$3,degraded_since=$4,degraded_reason=$5,notified_at=$6 WHERE owner_id=$1 AND room_id=$2`, [ownerId, roomId, state, since, degraded ? reason : null, notified]);
  }
}

const DEGRADED_TEXT: Record<string, [string, string]> = {
  TV_OFFLINE: ["η TV δεν επικοινωνεί — η προστασία δεν επιβεβαιώνεται (η TV την κρατά τοπικά)", "the TV is not reporting — protection cannot be confirmed (the TV keeps it locally)"],
  WATCH_STALE: ["ο τοπικός έλεγχος της TV δεν έχει τρέξει πρόσφατα", "the TV's own lock check has not run recently"],
  USER_UNLOCKED: ["ένας χρήστης / προφίλ Android είναι ξεκλείδωτος", "an Android user / profile is unlocked"],
  STATE_UNKNOWN: ["η κατάσταση κλειδώματος είναι άγνωστη", "the lock state is unknown"],
  UNEXPECTED_UNLOCK: ["η TV είναι ξεκλείδωτη χωρίς εντολή ξεκλειδώματος από το PMS", "the TV is unlocked without an unlock from the PMS"],
  USERS_UNREADABLE: ["δεν διαβάζονται οι χρήστες Android (ADB)", "the Android users cannot be read (ADB)"],
};
/** One staff notification when a room's TV protection becomes SECURITY DEGRADED. */
async function notifyDegraded(ownerId: string, roomId: number, reason: string): Promise<void> {
  const code = String((await db().query(`SELECT code FROM rooms WHERE owner_id=$1 AND id=$2`, [ownerId, roomId])).rows[0]?.code ?? roomId);
  const [el, en] = DEGRADED_TEXT[reason] ?? (reason.startsWith("SELF_ADB_") ? ["το ADB της TV δεν απαντά", "the TV's ADB is not answering"] : [`αιτία: ${reason}`, `reason: ${reason}`]);
  await pushNotification(db(), ownerId, { kind: "system", titleEl: `🔐 TV ${code}: SECURITY DEGRADED — ${el}`, titleEn: `🔐 TV ${code}: SECURITY DEGRADED — ${en}`, link: "/pms/tv#tv-rooms" });
}

const lastSweep = new Map<string, number>();
/** At most once a minute per owner (called from frequent requests and from the watchdog heartbeat). */
export function maybeSweepSilentLockWatch(ownerId: string, now = Date.now()): void {
  if (now - (lastSweep.get(ownerId) ?? 0) < 60_000) return;
  lastSweep.set(ownerId, now);
  void sweepSilentLockWatch(ownerId, now).catch(() => { /* next time */ });
}
/**
 * 1.26: TVs whose protection can no longer be confirmed because they went SILENT (no report for 5 min) while their
 * screen was ON at the last report — a TV asleep in standby (screen off, Wi-Fi asleep) is not an alarm. Runs from
 * frequent requests (a TV's check, the PMS TV page) and from the external watchdog's heartbeat (scheduled).
 */
export async function sweepSilentLockWatch(ownerId: string, now = Date.now()): Promise<number> {
  let n = 0;
  // (a) silent for 5 min with the screen ON at its last report (a TV asleep in standby is not an alarm); the UPDATE is
  //     guarded so a report that arrived in between wins, and only the request that changed the row notifies
  const silent = (await db().query(
    `SELECT w.room_id FROM tv_lock_watch w JOIN tv_screens s ON s.owner_id=w.owner_id AND s.room_id=w.room_id JOIN rooms r ON r.owner_id=s.owner_id AND r.id=s.room_id
      WHERE w.owner_id=$1 AND s.active=1 AND r.active=1 AND w.seen_at < $2 AND COALESCE(s.screen_interactive,0)=1 AND COALESCE(w.security_state,'') <> 'SECURITY_DEGRADED'`,
    [ownerId, now - LOCK_WATCH_OFFLINE_MS])).rows;
  for (const r of silent) {
    const upd = await db().query(
      `UPDATE tv_lock_watch SET security_state='SECURITY_DEGRADED',degraded_since=seen_at,degraded_reason='TV_OFFLINE',notified_at=$3
        WHERE owner_id=$1 AND room_id=$2 AND seen_at < $4 AND security_state IS DISTINCT FROM 'SECURITY_DEGRADED'`, [ownerId, Number(r.room_id), now, now - LOCK_WATCH_OFFLINE_MS]);
    if (upd.rowCount) { await notifyDegraded(ownerId, Number(r.room_id), "TV_OFFLINE"); n++; }
  }
  // (b) already DEGRADED, never notified, lasting 3 min, and no report since (the TV went silent right after): notify now
  const pending = (await db().query(
    `UPDATE tv_lock_watch SET notified_at=$2 WHERE owner_id=$1 AND security_state='SECURITY_DEGRADED' AND notified_at IS NULL AND degraded_since <= $3
       RETURNING room_id,degraded_reason`, [ownerId, now, now - LOCK_DEGRADED_NOTIFY_MS])).rows;
  for (const r of pending) { await notifyDegraded(ownerId, Number(r.room_id), String(r.degraded_reason ?? "STATE_UNKNOWN")); n++; }
  return n;
}
