import { z } from "zod";
import { audited, recordAudit } from "@/lib/audit";
import { requireApiUser } from "@/lib/auth";
import { db, withTransaction } from "@/lib/db";
import { assertTrustedOrigin } from "@/lib/security/origin";
import { listScreens } from "@/lib/tv";
import { latestCommands, recentCommands, maybeSweepSilentLockWatch, pendingRelocks, queueCommand, resetResults, roomsInUse, runReset, saveSoundPolicy, soundPolicies, SOUND_APP, volumeLimit } from "@/lib/tv-commands";
import { allowAttempt } from "@/lib/request-limit";
import { soundPolicyInput, soundPresetInput } from "@/lib/tv-sound-input";
import { appRunsLanguage, LANGUAGE_VALUES, MAINTENANCE_UNLOCK_MS, maintenanceReason, MENU_LOCK_APP, RELOCK_TTL_MS, SETUP_WINDOW_APP, SETUP_WINDOW_CLOSE, SETUP_WINDOW_MAX_MINUTES, SETUP_WINDOW_MINUTES, setupWindowValue, UNLOCK_LOCAL_RELOCK_MIN } from "../../../../../scripts/tv-command-core.mjs";
import { loadPowerSettings, savePowerSettings } from "@/lib/tv-power";
import { emergencyLock, emergencyUnlock, emergencyUnlockPreflight, trialUnlockEndsAt } from "../../../../../scripts/tv2.mjs";
import { verifyStepUp } from "@/lib/step-up";
import { pushNotification } from "@/lib/pms-notifications";

const rooms = z.array(z.number().int().positive()).min(1).max(200);
/** Corali TV 1.14 (versionCode 15): reads the menu lock and opens the Factory Menu. */
const FACTORY_MENU_APP = 15;

const input = z.discriminatedUnion("action", [
  // Reception (reservations.write): volume and mute, one room or several.
  z.object({ action: z.literal("command"), roomIds: rooms, command: z.enum(["SET_VOLUME", "VOLUME_UP", "VOLUME_DOWN", "MUTE", "UNMUTE"]), value: z.number().int().min(0).max(100).optional(),
    // review 13/12/2026 (simple list, «Ένταση όλων»): only rooms not in use — a room with a guest (or a confirmed arrival
    // past the switch-on time, the power automation's rule) is skipped with ROOM_OCCUPIED, checked here on the server
    emptyOnly: z.literal(true).optional() }),
  // Owner / admin (integrations.write): power-on volume and maximum volume per room.
  // owner 13/12/2026: + minVolume (optional, null = none). min ≤ default ≤ max is required — never silently reordered.
  z.object({ action: z.literal("policy"), roomIds: rooms, policy: soundPolicyInput }),
  // v160 resets: selected rooms only; owner / admin, except «restore_sound» (reception too). Idempotent by key.
  z.object({ action: z.literal("reset_policy"), roomIds: rooms, preset: z.enum(["hotel_default", "no_max_enforcement", "hotel_mode"]), idempotencyKey: z.string().regex(/^[A-Za-z0-9-]{16,64}$/) }),
  z.object({ action: z.literal("restore_sound"), roomIds: rooms, idempotencyKey: z.string().regex(/^[A-Za-z0-9-]{16,64}$/) }),
  z.object({ action: z.literal("reset_status"), requestId: z.number().int().positive() }),
  // v163: open the Factory Menu on ONE room's TV for a technician there (owner only, confirmed in the browser).
  z.object({ action: z.literal("factory_menu"), roomId: z.number().int().positive(), confirm: z.literal(true), menu: z.enum(["factory", "design"]).optional() }),
  // v167: «Lock Menu Key» on / off through Corali TV 1.16, one room or several (owner / admin, confirmed in the browser).
  z.object({ action: z.literal("menu_lock"), roomIds: rooms, lock: z.boolean(), confirm: z.literal(true), maintenance: z.boolean().optional(), reason: z.string().max(400).optional() }),
  // owner 13/12/2026: the owner's EMERGENCY unlock of ONE room (password + 2FA, written reason, 3 per room per day) and
  // «Κλείδωμα τώρα» after it
  z.object({ action: z.literal("emergency_unlock"), roomId: z.number().int().positive(), reason: z.string().trim().min(5).max(300), confirmOccupied: z.boolean().optional(), stepUp: z.object({ password: z.string().max(200).optional(), code: z.string().max(20).optional() }).optional() }),
  z.object({ action: z.literal("emergency_lock"), roomId: z.number().int().positive() }),
  // security review 14/12/2026 (Corali TV 1.30): open the TV's own set-up screen for staff for a few minutes (owner
  // only like the emergency unlock, password + 2FA, written reason, audited; a guest in the room must be confirmed)
  z.object({ action: z.literal("setup_window"), roomId: z.number().int().positive(), minutes: z.number().int().min(1).max(SETUP_WINDOW_MAX_MINUTES).optional(), reason: z.string().trim().min(5).max(300), confirmOccupied: z.boolean().optional(), stepUp: z.object({ password: z.string().max(200).optional(), code: z.string().max(20).optional() }).optional() }),
  // 3rd independent review 14/12/2026 (finding 1b): close the TV's set-up window NOW (SETUP_WINDOW 0) — owner only like
  // opening, but no password / 2FA: closing only takes rights away (a stolen session can at most end a technician's
  // window early, which the owner reopens with 2FA). Still audited and rate-limited.
  z.object({ action: z.literal("setup_window_close"), roomId: z.number().int().positive() }),
  // 1.29 (owner 12/12/2026): the TV's whole Android language for ONE room (reception too: it follows the guest)
  z.object({ action: z.literal("language"), roomId: z.number().int().positive(), lang: z.enum(["el", "en", "fr", "de", "it", "es"]) }),
  // The hotel's preset (owner / admin): what «Επαναφορά προεπιλογών ξενοδοχείου» applies.
  z.object({ action: z.literal("preset"), preset: soundPresetInput }),
]);

/** A guest checked in to the room (the emergency unlock / set-up window ask for a confirmation first). */
async function roomOccupied(ownerId: string, roomId: number): Promise<boolean> {
  return Boolean((await db().query(`SELECT 1 FROM bookings WHERE owner_id=$1 AND room_id=$2 AND status='checked_in' LIMIT 1`, [ownerId, roomId])).rowCount);
}
/** «A guest is in the room — confirm first»: answered BEFORE the step-up, so the 2FA code stays unused for the confirmed send. */
const occupiedConfirm = () => Response.json({ ok: false, error: "ROOM_OCCUPIED_CONFIRM", occupied: true }, { status: 409, headers: { "Cache-Control": "no-store" } });

/** PMS → Corali TV → Ήχος: per room the reported sound state, capabilities, policy and last command. */
export async function GET() {
  const u = await requireApiUser("reservations.read");
  if (u instanceof Response) return u;
  maybeSweepSilentLockWatch(u.ownerId);
  const { settings } = await loadPowerSettings(u.ownerId);
  // security review 2/12/2026: reception (reservations.read) gets no TV links / tokens, Wi-Fi passwords or plug ids
  const screens = (await listScreens(u.ownerId)).map((x) => { const y: Partial<typeof x> = { ...x }; delete y.token; delete y.url; delete y.wifi_ssid; delete y.wifi_password; delete y.power_device_id; return y; });
  return Response.json({ ok: true, screens, policies: await soundPolicies(u.ownerId), commands: await latestCommands(u.ownerId), history: await recentCommands(u.ownerId), soundApp: SOUND_APP, preset: settings.soundPreset, factoryMenuApp: FACTORY_MENU_APP, menuLockApp: MENU_LOCK_APP, relocks: await pendingRelocks(u.ownerId), maintenanceMinutes: MAINTENANCE_UNLOCK_MS / 60_000, isOwner: u.role === "owner", canMenuLock: u.role === "owner" || u.role === "admin" }, { headers: { "Cache-Control": "no-store" } });
}

async function handlePOST(request: Request) {
  const body = await request.json().catch(() => null);
  const parsed = input.safeParse(body);
  if (!parsed.success) return Response.json({ ok: false, error: "INVALID_INPUT" }, { status: 400 });
  const x = parsed.data;
  const u = await requireApiUser(x.action === "command" || x.action === "restore_sound" || x.action === "reset_status" || x.action === "language" ? "reservations.write" : "integrations.write");
  if (u instanceof Response) return u;
  try { assertTrustedOrigin(request); } catch { return Response.json({ ok: false, error: "FORBIDDEN" }, { status: 403 }); }
  if (x.action === "emergency_unlock") {
    if (u.role !== "owner") return Response.json({ ok: false, error: "OWNER_ONLY" }, { status: 403 });
    // 2nd independent review 14/12/2026 (finding 2): the guest question BEFORE the password + 2FA — verifying first
    // consumed the one-time code, and the confirmed resend of the same code then failed with TOTP_REPLAYED
    if (x.confirmOccupied !== true && (await roomOccupied(u.ownerId, x.roomId))) return occupiedConfirm();
    // 3rd independent review 14/12/2026 (finding 7): every refusal known WITHOUT the step-up (no TV, binding changed, TV
    // offline, the daily limit) is answered before it — verifyStepUp consumes the one-time 2FA code (emergencyUnlock
    // checks them all again inside its transaction)
    const pre = await emergencyUnlockPreflight(db(), { owner: u.ownerId, roomId: x.roomId });
    if (!pre.ok) return Response.json(pre, { status: pre.error === "EMERGENCY_LIMIT" ? 429 : 409, headers: { "Cache-Control": "no-store" } });
    const why = await verifyStepUp(u.ownerId, u.id, "tv.emergency_unlock", x.stepUp, { requireSecondFactor: true });
    if (why) return Response.json({ ok: false, error: why }, { status: 401, headers: { "Cache-Control": "no-store" } });
    const res = await withTransaction(async (c) => {
      const t = await emergencyUnlock(c, { owner: u.ownerId, roomId: x.roomId, reason: x.reason, by: String(u.id), role: u.role, ownerVerified: true, confirmOccupied: x.confirmOccupied === true });
      if (t.ok) {
        const r = t as unknown as { unlockId: number; relockAt: number; occupied: boolean; room: string };
        await recordAudit({ ownerId: u.ownerId, userId: u.id, action: "tv.emergency_unlock", entity: "tv_screen_command", entityId: r.unlockId, after: { emergency: true, actor: u.id, reason: x.reason, roomId: x.roomId, occupied: r.occupied, relockAt: r.relockAt } }, c);
        await pushNotification(c, u.ownerId, { kind: "system", titleEl: `🔓 Έκτακτο ξεκλείδωμα TV στο δωμάτιο ${r.room}: «${x.reason.slice(0, 80)}» — κλειδώνει αυτόματα σε 15′`, titleEn: `🔓 Emergency TV unlock in room ${r.room}: "${x.reason.slice(0, 80)}" — locks again in 15′`, link: "/pms/tv" });
      }
      return t;
    });
    if (!res.ok) return Response.json(res, { status: res.error === "EMERGENCY_LIMIT" ? 429 : 409, headers: { "Cache-Control": "no-store" } });
    return Response.json({ ...res, commands: await latestCommands(u.ownerId), relocks: await pendingRelocks(u.ownerId) }, { headers: { "Cache-Control": "no-store" } });
  }
  if (x.action === "emergency_lock") {
    if (u.role !== "owner" && u.role !== "admin") return Response.json({ ok: false, error: "OWNER_ADMIN_ONLY" }, { status: 403 });
    const res = await withTransaction(async (c) => {
      const t = await emergencyLock(c, { owner: u.ownerId, roomId: x.roomId, by: String(u.id) });
      if (t.ok) await recordAudit({ ownerId: u.ownerId, userId: u.id, action: "tv.emergency_lock", entity: "tv_screen_command", entityId: (t as { id?: number }).id ?? null, after: { roomId: x.roomId } }, c);
      return t;
    });
    if (!res.ok) return Response.json(res, { status: 409 });
    return Response.json({ ...res, commands: await latestCommands(u.ownerId) });
  }
  if (x.action === "setup_window") {
    // The set-up screen can connect the TV to a room (hotel servers only — fixed list in the app), restore its previous
    // link and save the baseline of the check-out clearing: the same rules as the emergency unlock (independent review
    // 14/12, finding 4) — owner only, password + 2FA (step-up), a written reason, rate-limited, audited, notified.
    if (u.role !== "owner") return Response.json({ ok: false, error: "OWNER_ONLY" }, { status: 403 });
    // 2nd independent review 14/12/2026 (finding 2): everything that can refuse WITHOUT the step-up is checked before it
    // — above all the guest question: verifyStepUp consumes the one-time 2FA code, so asking «a guest is in the room —
    // confirm?» after it made the confirmed resend of the same code fail (TOTP_REPLAYED). Now the card's first send gets
    // ROOM_OCCUPIED_CONFIRM with the code untouched, and the one confirmed send is verified once.
    const app = (await db().query(`SELECT s.app_version,r.code FROM tv_screens s JOIN rooms r ON r.owner_id=s.owner_id AND r.id=s.room_id WHERE s.owner_id=$1 AND s.room_id=$2 AND s.active=1`, [u.ownerId, x.roomId])).rows[0];
    if (!app) return Response.json({ ok: false, error: "NO_SCREEN" }, { status: 404 });
    // an older app (< 1.30) does not know the command — never queued for it
    if (app.app_version === null || Number(app.app_version) < SETUP_WINDOW_APP) return Response.json({ ok: false, error: "APP_TOO_OLD" }, { status: 409 });
    const occupied = await roomOccupied(u.ownerId, x.roomId);
    if (occupied && x.confirmOccupied !== true) return occupiedConfirm();
    // 3rd independent review 14/12/2026 (finding 7): the rate limit BEFORE the step-up — a 429 after it burned a valid
    // one-time 2FA code (every attempt that reaches the password check counts, a wrong password included)
    if (!(await allowAttempt(`tv-setup-window:${u.ownerId}:${u.id}`, 10, 60 * 60_000, 60 * 60_000))) return Response.json({ ok: false, error: "TOO_MANY_ATTEMPTS" }, { status: 429 });
    const why = await verifyStepUp(u.ownerId, u.id, "tv.setup_window", x.stepUp, { requireSecondFactor: true });
    if (why) return Response.json({ ok: false, error: why }, { status: 401, headers: { "Cache-Control": "no-store" } });
    const minutes = x.minutes ?? SETUP_WINDOW_MINUTES;
    // 3rd independent review (finding 1c): a window for an OCCUPIED room is a MAINTENANCE window on the wire (100 +
    // minutes) — the TV allows only a new code on its own server, basic info, the ADB check and the wake setting (5th review LOW 2)
    const value = setupWindowValue(minutes, { maintenance: occupied }) as number;
    // «maintenance»: sent with a guest in the room on purpose (confirmed); a plain one is not handed out once a guest checks in
    // a literal source per call (never from the request): «maintenance» = sent knowingly to an occupied room
    // independent review 14/12 (finding 4b): queued in the SAME transaction as its audit row and notification (as the
    // emergency unlock) — a failed audit / notification leaves no command behind
    const cmd = await withTransaction(async (c) => {
      const queued = occupied
        ? await queueCommand(u.ownerId, x.roomId, "SETUP_WINDOW", "maintenance", u.id, value, { ttlMs: 5 * 60_000, client: c })
        : await queueCommand(u.ownerId, x.roomId, "SETUP_WINDOW", "manual", u.id, value, { ttlMs: 5 * 60_000, client: c });
      if (queued) {
        await recordAudit({ ownerId: u.ownerId, userId: u.id, action: "tv.setup_window", entity: "tv_screen_command", entityId: queued.id, after: { actor: u.id, reason: x.reason, roomId: x.roomId, minutes, occupied, maintenance: occupied } }, c);
        await pushNotification(c, u.ownerId, { kind: "system", titleEl: `⚙ Άνοιγμα ρύθμισης TV στο δωμάτιο ${app.code} για ${minutes}′: «${x.reason.slice(0, 80)}»`, titleEn: `⚙ TV setup opened in room ${app.code} for ${minutes}′: "${x.reason.slice(0, 80)}"`, link: "/pms/tv" });
      }
      return queued;
    });
    if (!cmd) return Response.json({ ok: false, error: "NO_SCREEN" }, { status: 404 });
    return Response.json({ ok: true, id: cmd.id, minutes, maintenance: occupied, commands: await latestCommands(u.ownerId) }, { headers: { "Cache-Control": "no-store" } });
  }
  if (x.action === "setup_window_close") {
    // 3rd independent review 14/12/2026 (finding 1b): end the TV's set-up window now (SETUP_WINDOW 0 → the TV runs
    // endSetupWindow and reports «SETUP_WINDOW:0»). Owner only like opening it; no step-up — closing only reduces rights
    // (decision documented above at the input); audited in the same transaction; it replaces a waiting open
    // (queueCommand: one SETUP_WINDOW waits per room) and is handed out also to an occupied room (lib/tv-commands.ts).
    if (u.role !== "owner") return Response.json({ ok: false, error: "OWNER_ONLY" }, { status: 403 });
    const app = (await db().query(`SELECT s.app_version FROM tv_screens s WHERE s.owner_id=$1 AND s.room_id=$2 AND s.active=1`, [u.ownerId, x.roomId])).rows[0];
    if (!app) return Response.json({ ok: false, error: "NO_SCREEN" }, { status: 404 });
    if (app.app_version === null || Number(app.app_version) < SETUP_WINDOW_APP) return Response.json({ ok: false, error: "APP_TOO_OLD" }, { status: 409 });
    if (!(await allowAttempt(`tv-setup-window-close:${u.ownerId}:${u.id}`, 30, 15 * 60_000, 15 * 60_000))) return Response.json({ ok: false, error: "TOO_MANY_ATTEMPTS" }, { status: 429 });
    const cmd = await withTransaction(async (c) => {
      const queued = await queueCommand(u.ownerId, x.roomId, "SETUP_WINDOW", "manual", u.id, SETUP_WINDOW_CLOSE, { ttlMs: 20 * 60_000, client: c });
      if (queued) await recordAudit({ ownerId: u.ownerId, userId: u.id, action: "tv.setup_window_close", entity: "tv_screen_command", entityId: queued.id, after: { actor: u.id, roomId: x.roomId } }, c);
      return queued;
    });
    if (!cmd) return Response.json({ ok: false, error: "NO_SCREEN" }, { status: 404 });
    return Response.json({ ok: true, id: cmd.id, commands: await latestCommands(u.ownerId) }, { headers: { "Cache-Control": "no-store" } });
  }
  if (x.action === "language") {
    // Queued is not success: EXECUTED only when the TV read the new language back. The TV gets it only where its
    // «language» capability is verified (or under its 15′ test) — the delivery gate in lib/tv-privacy.ts.
    const app = (await db().query(`SELECT app_version FROM tv_screens WHERE owner_id=$1 AND room_id=$2 AND active=1`, [u.ownerId, x.roomId])).rows[0];
    if (!app) return Response.json({ ok: false, error: "NO_SCREEN" }, { status: 404 });
    if (!appRunsLanguage(app.app_version, x.lang)) return Response.json({ ok: false, error: "APP_TOO_OLD" }, { status: 409 });
    const cmd = await queueCommand(u.ownerId, x.roomId, "SET_LANGUAGE", "manual", u.id, LANGUAGE_VALUES[x.lang], { ttlMs: 5 * 60_000 });
    return Response.json({ ok: Boolean(cmd), id: cmd?.id, commands: await latestCommands(u.ownerId) });
  }
  if (x.action === "factory_menu") {
    // Owner only. The command opens the TV maker's menu and changes nothing by itself; the technician sets
    // Engineer Mode Option → Lock Menu Key there. Never Hotel Status / other factory settings from the PMS.
    if (u.role !== "owner") return Response.json({ ok: false, error: "OWNER_ONLY" }, { status: 403 });
    const app = (await db().query(`SELECT app_version FROM tv_screens WHERE owner_id=$1 AND room_id=$2 AND active=1`, [u.ownerId, x.roomId])).rows[0];
    if (!app) return Response.json({ ok: false, error: "NO_SCREEN" }, { status: 404 });
    if (app.app_version === null || Number(app.app_version) < FACTORY_MENU_APP) return Response.json({ ok: false, error: "APP_TOO_OLD" }, { status: 409 });
    // 1.27: value 1 = the Design Menu (Xiaomi / MediaTek only); 0 / none = the Factory Menu of the TV's own maker
    const cmd = await queueCommand(u.ownerId, x.roomId, "OPEN_FACTORY_MENU", "manual", u.id, x.menu === "design" ? 1 : null, { ttlMs: 2 * 60_000 });
    return Response.json({ ok: Boolean(cmd), id: cmd?.id, commands: await latestCommands(u.ownerId) });
  }
  if (x.action === "menu_lock") {
    // Owner / admin only. The TV changes ONLY Engineer Mode Option → Lock Menu Key (never Hotel Status / other factory
    // settings) and reports the state Android shows afterwards; queued is not success (see menuLockVerdict).
    if (u.role !== "owner" && u.role !== "admin") return Response.json({ ok: false, error: "OWNER_ADMIN_ONLY" }, { status: 403 });
    if (!(await allowAttempt(`tv-menu-lock:${u.ownerId}:${u.id}`, 30, 15 * 60_000, 15 * 60_000))) return Response.json({ ok: false, error: "TOO_MANY_ATTEMPTS" }, { status: 429 });
    const apps = new Map((await db().query(`SELECT room_id,app_version FROM tv_screens WHERE owner_id=$1 AND active=1`, [u.ownerId])).rows.map((r) => [Number(r.room_id), r.app_version === null ? null : Number(r.app_version)]));
    const results: Record<number, { queued: boolean; id?: number; error?: string; relockAt?: number }> = {};
    const occupied = new Set(x.lock ? [] : (await db().query(`SELECT DISTINCT room_id FROM bookings WHERE owner_id=$1 AND status='checked_in' AND room_id = ANY($2::bigint[])`, [u.ownerId, x.roomIds])).rows.map((r) => Number(r.room_id)));
    for (const roomId of x.roomIds) {
      const version = apps.get(roomId);
      if (version === undefined) { results[roomId] = { queued: false, error: "NO_SCREEN" }; continue; }
      if (version === null || version < MENU_LOCK_APP) { results[roomId] = { queued: false, error: "LOCK_APP_TOO_OLD" }; continue; }
      // v206 (Phase 2): the settings lock stays on while a guest is in the room. Locking is always allowed. With a
      // guest in, only a MAINTENANCE unlock (owner decision 29/11/2026): owner / admin, one room, a written reason
      // (kept in the audit history with the request), and an automatic re-lock MAINTENANCE_UNLOCK_MS later.
      if (!x.lock && occupied.has(roomId)) {
        if (!x.maintenance) { results[roomId] = { queued: false, error: "ROOM_OCCUPIED" }; continue; }
        if (x.roomIds.length !== 1) { results[roomId] = { queued: false, error: "ONE_ROOM_ONLY" }; continue; }
        if (!maintenanceReason(x.reason)) { results[roomId] = { queued: false, error: "REASON_REQUIRED" }; continue; }
        const now = Date.now();
        await db().query(`UPDATE tv_screen_commands SET status='CANCELLED',error='SUPERSEDED',finished_at=$3 WHERE owner_id=$1 AND room_id=$2 AND status='PENDING' AND source='relock'`, [u.ownerId, roomId, now]);
        // 1.26: the unlock carries its relock time in minutes — the TV locks again by itself then, PMS online or not
        const cmd = await queueCommand(u.ownerId, roomId, "MENU_UNLOCK", "maintenance", u.id, Math.round(MAINTENANCE_UNLOCK_MS / 60_000), { ttlMs: 5 * 60_000 });
        if (!cmd) { results[roomId] = { queued: false, error: "NO_SCREEN" }; continue; }
        const relock = await queueCommand(u.ownerId, roomId, "MENU_LOCK", "relock", u.id, null, { supersede: false, notBefore: now + MAINTENANCE_UNLOCK_MS, ttlMs: RELOCK_TTL_MS });
        results[roomId] = { queued: true, id: cmd.id, relockAt: relock ? now + MAINTENANCE_UNLOCK_MS : undefined };
        continue;
      }
      // v207: an unlock that passes only because of a settings_lock TEST (not verified) is always followed by an automatic
      // re-lock when the test ends — delivered whenever the TV is back (24 h TTL), never cancelled for a capability reason.
      // 1.26: every unlock also tells the TV itself when to lock again (minutes: the test's end, else 60), so the TV
      // relocks even if the PMS is offline.
      const trialEnd = !x.lock ? await trialUnlockEndsAt(db(), u.ownerId, roomId) : null;
      const relockMin = x.lock ? null : trialEnd ? Math.max(1, Math.ceil((trialEnd - Date.now()) / 60_000)) : UNLOCK_LOCAL_RELOCK_MIN;
      const cmd = await queueCommand(u.ownerId, roomId, x.lock ? "MENU_LOCK" : "MENU_UNLOCK", "manual", u.id, relockMin, { ttlMs: 5 * 60_000 });
      if (trialEnd && cmd) {
        await db().query(`UPDATE tv_screen_commands SET status='CANCELLED',error='SUPERSEDED',finished_at=$3 WHERE owner_id=$1 AND room_id=$2 AND status='PENDING' AND source='relock'`, [u.ownerId, roomId, Date.now()]);
        await queueCommand(u.ownerId, roomId, "MENU_LOCK", "relock", u.id, null, { supersede: false, notBefore: trialEnd, ttlMs: RELOCK_TTL_MS });
      }
      results[roomId] = cmd ? { queued: true, id: cmd.id, relockAt: trialEnd ?? undefined } : { queued: false, error: "NO_SCREEN" };
    }
    return Response.json({ ok: true, results, commands: await latestCommands(u.ownerId), relocks: await pendingRelocks(u.ownerId) });
  }
  if (x.action === "reset_status") {
    const r = await resetResults(u.ownerId, x.requestId);
    return r ? Response.json({ ok: true, requestId: x.requestId, ...r }) : Response.json({ ok: false, error: "NOT_FOUND" }, { status: 404 });
  }
  if (x.action === "preset") {
    const { settings } = await loadPowerSettings(u.ownerId);
    const saved = await savePowerSettings(u.ownerId, u.id, { ...settings, soundPreset: x.preset }, "");
    return Response.json({ ok: true, preset: saved.settings.soundPreset });
  }
  if (x.action === "reset_policy" || x.action === "restore_sound") {
    // A handful of resets per quarter hour per person: enough for real use, no reset loops.
    if (!(await allowAttempt(`tv-reset:${u.ownerId}:${u.id}`, 20, 15 * 60_000, 15 * 60_000))) return Response.json({ ok: false, error: "TOO_MANY_ATTEMPTS" }, { status: 429 });
    const { settings } = await loadPowerSettings(u.ownerId);
    const action = x.action === "restore_sound" ? "restore_sound" : x.preset;
    const { requestId, repeated } = await runReset(u.ownerId, u.id, action, x.roomIds, x.idempotencyKey, settings.soundPreset);
    // HTTP 200 = accepted and saved, not executed: per room status follows the TVs' reports (reset_status).
    return Response.json({ ok: true, requestId, repeated, ...(await resetResults(u.ownerId, requestId)) });
  }
  if (x.action === "policy") {
    const saved = await saveSoundPolicy(u.ownerId, x.roomIds, x.policy, u.id);
    return Response.json({ ok: true, saved, policies: await soundPolicies(u.ownerId) });
  }
  if (x.command === "SET_VOLUME" && x.value === undefined) return Response.json({ ok: false, error: "VALUE_REQUIRED" }, { status: 400 });
  // owner 13/12/2026: inside the room's limits — a press past the minimum / maximum is not sent (AT_MIN / AT_MAX)
  // Per room: queued, or why not (no app, or an app too old for sound). Queued is not success: the PMS shows the
  // TV's report (EXECUTED only with the volume / mute read back).
  const apps = new Map((await db().query(`SELECT room_id,app_version FROM tv_screens WHERE owner_id=$1 AND active=1`, [u.ownerId])).rows.map((r) => [Number(r.room_id), r.app_version === null ? null : Number(r.app_version)]));
  const inUse = x.emptyOnly ? await roomsInUse(u.ownerId, x.roomIds) : new Set<number>();
  const results: Record<number, { queued: boolean; id?: number; error?: string; command?: string; value?: number | null }> = {};
  for (const roomId of x.roomIds) {
    const version = apps.get(roomId);
    if (version === undefined) { results[roomId] = { queued: false, error: "NO_SCREEN" }; continue; }
    if (inUse.has(roomId)) { results[roomId] = { queued: false, error: "ROOM_OCCUPIED" }; continue; }
    if (version === null || version < SOUND_APP) { results[roomId] = { queued: false, error: "APP_TOO_OLD" }; continue; }
    const lim = await volumeLimit(u.ownerId, roomId, x.command, x.command === "SET_VOLUME" ? x.value ?? null : null);
    if (lim.skip) { results[roomId] = { queued: false, error: lim.skip }; continue; }
    const cmd = await queueCommand(u.ownerId, roomId, lim.command as typeof x.command, "manual", u.id, lim.value ?? null);
    results[roomId] = cmd ? { queued: true, id: cmd.id, command: lim.command, value: lim.value } : { queued: false, error: "NO_SCREEN" };
  }
  return Response.json({ ok: true, results, commands: await latestCommands(u.ownerId) });
}

export const POST = audited("tv_sound", handlePOST);
