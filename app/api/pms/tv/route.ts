import { randomInt } from "node:crypto";
import { z } from "zod";
import { beachDistances, locateHotel } from "@/lib/beach-distances";
import { nearbyPlaces, placesUsage } from "@/lib/nearby-places";
import { hideList } from "@/lib/tv-nearby-core";
import { validCoord } from "@/lib/beach-distance-core";
import { normalizeBeaches } from "@/lib/tv-beaches";
import { audited } from "@/lib/audit";
import { requireApiUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { assertTrustedOrigin } from "@/lib/security/origin";
import { newOpaqueToken } from "@/lib/security/tokens";
import { listScreens, loadTvSettings, setupCodeHash, SETUP_CODE_MS } from "@/lib/tv";
import { normalizeTvSettings } from "@/lib/tv-core";
import { loadPowerSettings, roomPowerStates, savePowerSettings, setRoomPower, syncRoomPower } from "@/lib/tv-power";
import { validDeviceId } from "../../../../scripts/tv-power-core.mjs";
import { APP_UPDATE_APP, TV_APP_LATEST, validPowerMethod } from "../../../../scripts/tv-command-core.mjs";
import { latestCommands, queueCommand, roomsInUse } from "@/lib/tv-commands";
import { pilotAvailable, pilotRoomTaken, TV_APP_PILOT } from "@/lib/tv-pilot";

const input = z.discriminatedUnion("action", [
  z.object({ action: z.literal("settings"), settings: z.record(z.string(), z.unknown()) }),
  z.object({ action: z.literal("screen"), roomId: z.number().int().positive(), wifiSsid: z.string().trim().max(64).default(""), wifiPassword: z.string().trim().max(64).default(""), active: z.boolean() }),
  z.object({ action: z.literal("regenerate"), roomId: z.number().int().positive() }),
  z.object({ action: z.literal("setupCode"), roomId: z.number().int().positive() }),
  z.object({ action: z.literal("powerSettings"), settings: z.record(z.string(), z.unknown()), authKey: z.string().trim().max(400).default("") }),
  z.object({ action: z.literal("powerDevice"), roomId: z.number().int().positive(), deviceId: z.string().trim().max(64).refine((v) => v === "" || validDeviceId(v)), channel: z.number().int().min(0).max(3).default(0) }),
  z.object({ action: z.literal("power"), roomId: z.number().int().positive(), on: z.boolean() }),
  z.object({ action: z.literal("screenCommand"), roomId: z.number().int().positive(), command: z.enum(["SCREEN_ON", "SCREEN_OFF", "SHOW_WELCOME"]) }),
  // owner 13/12/2026 (simple list, bulk): «Σβήσιμο οθόνης σε όλα τα άδεια δωμάτια» — never a room with a guest checked in
  z.object({ action: z.literal("screenOffEmpty"), roomIds: z.array(z.number().int().positive()).min(1).max(200), confirm: z.literal(true) }),
  z.object({ action: z.literal("appUpdate"), roomId: z.number().int().positive() }),
  z.object({ action: z.literal("appUpdatePilot"), roomId: z.number().int().positive() }),
  z.object({ action: z.literal("powerMethod"), roomId: z.number().int().positive(), method: z.string().refine(validPowerMethod) }),
  z.object({ action: z.literal("screenStatus") }),
  z.object({ action: z.literal("powerStatus") }),
  z.object({ action: z.literal("nearbyPreview"), refresh: z.boolean().default(false) }),
  z.object({ action: z.literal("locateHotel"), query: z.string().trim().max(150).default("") }),
  z.object({ action: z.literal("beachDistances"), beaches: z.array(z.record(z.string(), z.unknown())).max(60), hotelLat: z.number(), hotelLon: z.number() }),
]);

export async function GET() {
  const u = await requireApiUser("integrations.read");
  if (u instanceof Response) return u;
  return Response.json({ ok: true, settings: await loadTvSettings(u.ownerId), screens: await listScreens(u.ownerId), power: await loadPowerSettings(u.ownerId), pilot: (await pilotAvailable(u.ownerId)) ? { name: TV_APP_PILOT.name, fromVersion: TV_APP_PILOT.fromVersion } : null });
}

async function handlePOST(request: Request) {
  const u = await requireApiUser("integrations.write");
  if (u instanceof Response) return u;
  try {
    assertTrustedOrigin(request);
    const x = input.parse(await request.json());
    if (x.action === "settings") {
      const settings = normalizeTvSettings(x.settings);
      await db().query(`INSERT INTO tv_settings(owner_id,settings_json,updated_by,updated_at) VALUES($1,$2,$3,$4) ON CONFLICT(owner_id) DO UPDATE SET settings_json=$2,updated_by=$3,updated_at=$4`, [u.ownerId, JSON.stringify(settings), u.id, Date.now()]);
      return Response.json({ ok: true, settings });
    }
    if (x.action === "nearbyPreview") {
      const t = await loadTvSettings(u.ownerId);
      const n = await nearbyPlaces(u.ownerId, t.nearbyRadiusKm, hideList(t.nearbyHide), { lat: t.hotelLat, lon: t.hotelLon }, x.refresh);
      return Response.json({ ok: true, ...n, places: n.places.map(({ week: _w, ...p }) => p), usage: await placesUsage(u.ownerId) });
    }
    if (x.action === "locateHotel") {
      try { return Response.json({ ok: true, hotel: await locateHotel(u.ownerId, x.query) }); } catch (e) { return Response.json({ ok: false, error: e instanceof Error ? e.message : "FAILED" }); }
    }
    if (x.action === "beachDistances") {
      if (!validCoord(x.hotelLat, x.hotelLon)) return Response.json({ ok: false, error: "NO_HOTEL" });
      try { return Response.json({ ok: true, ...(await beachDistances(u.ownerId, normalizeBeaches(x.beaches), { lat: x.hotelLat, lon: x.hotelLon })) }); } catch (e) { return Response.json({ ok: false, error: e instanceof Error ? e.message : "FAILED" }); }
    }
    if (x.action === "powerSettings") {
      const power = await savePowerSettings(u.ownerId, u.id, x.settings, x.authKey);
      return Response.json({ ok: true, power });
    }
    if (x.action === "powerDevice") {
      const r = await db().query(`UPDATE tv_screens SET power_device_id=$1,power_channel=$2,power_auto_state=NULL,power_error='' WHERE owner_id=$3 AND room_id=$4`, [x.deviceId, x.channel, u.ownerId, x.roomId]);
      if (!r.rowCount) return Response.json({ ok: false, error: "NOT_FOUND" }, { status: 404 });
      if (x.deviceId) await syncRoomPower(u.ownerId, x.roomId);
      return Response.json({ ok: true, screens: await listScreens(u.ownerId) });
    }
    if (x.action === "power") {
      const error = await setRoomPower(u.ownerId, x.roomId, x.on);
      return Response.json({ ok: !error, error: error || undefined, screens: await listScreens(u.ownerId) }, { status: error ? 502 : 200 });
    }
    if (x.action === "screenCommand") {
      // 12/12/2026 (TV 112): screen on / off is handed out only in rooms run by the app («android_agent», lib/tv-commands.ts
      // agentCheck) — refuse now with the reason instead of queueing a command that would end TIMEOUT · NOT_DELIVERED.
      if (x.command !== "SHOW_WELCOME") {
        const m = (await db().query(`SELECT power_method FROM tv_screens WHERE owner_id=$1 AND room_id=$2`, [u.ownerId, x.roomId])).rows[0];
        if (!m) return Response.json({ ok: false, error: "NOT_FOUND" }, { status: 404 });
        if (String(m.power_method) !== "android_agent") return Response.json({ ok: false, error: "NOT_ANDROID_AGENT" }, { status: 409 });
      }
      // Queued only: the PMS shows PENDING → DELIVERED → EXECUTED / FAILED / TIMEOUT as the room's app reports back.
      const cmd = await queueCommand(u.ownerId, x.roomId, x.command, "manual", u.id);
      return Response.json({ ok: Boolean(cmd), command: cmd, error: cmd ? undefined : "NOT_FOUND" }, { status: cmd ? 200 : 404 });
    }
    if (x.action === "screenOffEmpty") {
      // Per room the same rule as «screenCommand» (only rooms run by the app) and never an occupied room: the guest's
      // TV is not switched off from a bulk action. The TV's own delivery gate still applies when it collects it.
      const rows = new Map((await db().query(`SELECT room_id,power_method FROM tv_screens WHERE owner_id=$1 AND active=1 AND room_id = ANY($2::bigint[])`, [u.ownerId, x.roomIds])).rows.map((r) => [Number(r.room_id), String(r.power_method)]));
      // review 13/12/2026: «occupied» = the power automation's «should be on» (lib/tv-commands.ts roomsInUse): a guest
      // checked in, or a confirmed stay that covers today (from the switch-on time on the arrival day)
      const occupied = await roomsInUse(u.ownerId, x.roomIds);
      const results: Record<number, { queued: boolean; id?: number; error?: string }> = {};
      for (const roomId of x.roomIds) {
        if (!rows.has(roomId)) { results[roomId] = { queued: false, error: "NOT_FOUND" }; continue; }
        if (occupied.has(roomId)) { results[roomId] = { queued: false, error: "ROOM_OCCUPIED" }; continue; }
        if (rows.get(roomId) !== "android_agent") { results[roomId] = { queued: false, error: "NOT_ANDROID_AGENT" }; continue; }
        // source «empty_room»: if the room is in use by the time the TV collects it, it is not handed out (deliver)
        const cmd = await queueCommand(u.ownerId, roomId, "SCREEN_OFF", "empty_room", u.id);
        results[roomId] = cmd ? { queued: true, id: cmd.id } : { queued: false, error: "NOT_FOUND" };
      }
      return Response.json({ ok: true, results, commands: await latestCommands(u.ownerId) });
    }
    if (x.action === "appUpdate") {
      // v172: only an app that can update itself (≥ 1.20) and is older than the build in public/downloads.
      const v = (await db().query(`SELECT app_version FROM tv_screens WHERE owner_id=$1 AND room_id=$2`, [u.ownerId, x.roomId])).rows[0];
      if (!v) return Response.json({ ok: false, error: "NOT_FOUND" }, { status: 404 });
      const version = v.app_version === null ? null : Number(v.app_version);
      if (version === null || version < APP_UPDATE_APP) return Response.json({ ok: false, error: "APP_TOO_OLD" }, { status: 409 });
      if (version >= TV_APP_LATEST.versionCode) return Response.json({ ok: false, error: "ALREADY_LATEST" }, { status: 409 });
      const cmd = await queueCommand(u.ownerId, x.roomId, "APP_UPDATE", "manual", u.id, TV_APP_LATEST.versionCode, { ttlMs: 30 * 60_000 });
      return Response.json({ ok: Boolean(cmd), command: cmd, error: cmd ? undefined : "NOT_FOUND" }, { status: cmd ? 200 : 404 });
    }
    if (x.action === "appUpdatePilot") {
      // v207 PILOT: 1.21 → 1.23 for ONE room — owner / admin only, test environment only, signed file present.
      if (u.role !== "owner" && u.role !== "admin") return Response.json({ ok: false, error: "FORBIDDEN" }, { status: 403 });
      if (!(await pilotAvailable(u.ownerId))) return Response.json({ ok: false, error: "PILOT_NOT_AVAILABLE" }, { status: 409 });
      const v = (await db().query(`SELECT app_version FROM tv_screens WHERE owner_id=$1 AND room_id=$2`, [u.ownerId, x.roomId])).rows[0];
      if (!v) return Response.json({ ok: false, error: "NOT_FOUND" }, { status: 404 });
      if (v.app_version === null || Number(v.app_version) !== TV_APP_PILOT.fromVersion) return Response.json({ ok: false, error: "PILOT_ONLY_FROM_1_21" }, { status: 409 });
      const taken = await pilotRoomTaken(u.ownerId, x.roomId);
      if (taken) return Response.json({ ok: false, error: `PILOT_ALREADY_IN_${taken}` }, { status: 409 });
      const cmd = await queueCommand(u.ownerId, x.roomId, "APP_UPDATE", "manual", u.id, TV_APP_PILOT.versionCode, { ttlMs: 30 * 60_000 });
      return Response.json({ ok: Boolean(cmd), command: cmd, error: cmd ? undefined : "NOT_FOUND" }, { status: cmd ? 200 : 404 });
    }
    if (x.action === "screenStatus") return Response.json({ ok: true, screens: await listScreens(u.ownerId), commands: await latestCommands(u.ownerId) });
    if (x.action === "powerMethod") {
      // A new method starts clean: the automatic state is recorded again on the app's next check, without acting.
      const r = await db().query(`UPDATE tv_screens SET power_method=$1,screen_auto_state=NULL,power_auto_state=NULL WHERE owner_id=$2 AND room_id=$3`, [x.method, u.ownerId, x.roomId]);
      if (!r.rowCount) return Response.json({ ok: false, error: "NOT_FOUND" }, { status: 404 });
      if (x.method === "shelly") await syncRoomPower(u.ownerId, x.roomId);
      return Response.json({ ok: true, screens: await listScreens(u.ownerId) });
    }
    if (x.action === "powerStatus") return Response.json({ ok: true, states: await roomPowerStates(u.ownerId) });
    if (x.action === "setupCode") {
      // One code per room at a time; a new one replaces the previous. Codes still active in other rooms are avoided.
      for (let i = 0; i < 20; i++) {
        const code = String(randomInt(0, 1_000_000)).padStart(6, "0"), expiresAt = Date.now() + SETUP_CODE_MS;
        const r = await db().query(
          `UPDATE tv_screens SET setup_code_hash=$1,setup_expires_at=$2 WHERE owner_id=$3 AND room_id=$4
           AND NOT EXISTS (SELECT 1 FROM tv_screens o WHERE o.setup_code_hash=$1 AND o.setup_expires_at>$5)`,
          [setupCodeHash(code), expiresAt, u.ownerId, x.roomId, Date.now()],
        );
        if (r.rowCount) return Response.json({ ok: true, code, expiresAt });
        if (!(await db().query(`SELECT 1 FROM tv_screens WHERE owner_id=$1 AND room_id=$2`, [u.ownerId, x.roomId])).rowCount) break;
      }
      return Response.json({ ok: false, error: "NOT_FOUND" }, { status: 404 });
    }
    const r = x.action === "screen"
      ? await db().query(`UPDATE tv_screens SET wifi_ssid=$1,wifi_password=$2,active=$3 WHERE owner_id=$4 AND room_id=$5`, [x.wifiSsid, x.wifiSsid ? x.wifiPassword : "", x.active ? 1 : 0, u.ownerId, x.roomId])
      // A new link stops the old one at once (e.g. a QR card was taken away or a stick is moved to another room).
      : await db().query(`UPDATE tv_screens SET token=$1,last_seen_at=NULL WHERE owner_id=$2 AND room_id=$3`, [newOpaqueToken(), u.ownerId, x.roomId]);
    if (!r.rowCount) return Response.json({ ok: false, error: "NOT_FOUND" }, { status: 404 });
    return Response.json({ ok: true, screens: await listScreens(u.ownerId) });
  } catch (e) {
    if (!(e instanceof z.ZodError)) console.error("Corali TV settings failed", e);
    return Response.json({ ok: false, error: e instanceof z.ZodError ? "INVALID_INPUT" : "SAVE_FAILED" }, { status: 400 });
  }
}

export const POST = audited("tv_screens", handlePOST);
