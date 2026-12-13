import { z } from "zod";
import { audited } from "@/lib/audit";
import { requireApiUser } from "@/lib/auth";
import { db, withTransaction } from "@/lib/db";
import { assertTrustedOrigin } from "@/lib/security/origin";
import { tv2Overview } from "@/lib/tv2-admin";
import { tv2CommandGate, tv2SelfCheckWake } from "@/lib/tv-privacy";
import { verifyStepUp } from "@/lib/step-up";
import { ackFirmware, approve, closeWindow, confirmMatch, move, openWindow, reject, requestIdentify, revoke, startSelfCheck } from "../../../../scripts/tv2.mjs";
import { recordAudit } from "@/lib/audit";

const dev = z.string().regex(/^[a-z2-7]{20}$/);
const input = z.discriminatedUnion("action", [
  z.object({ action: z.literal("open_window"), minutes: z.number().int().min(5).max(120), maxDevices: z.number().int().min(1).max(10) }),
  z.object({ action: z.literal("close_window") }),
  z.object({ action: z.literal("identify"), deviceId: dev }),
  z.object({ action: z.literal("confirm_match"), deviceId: dev }),
  z.object({ action: z.literal("approve"), deviceId: dev, screenId: z.number().int().positive(), replace: z.boolean().optional() }),
  z.object({ action: z.literal("reject"), deviceId: dev }),
  z.object({ action: z.literal("move"), deviceId: dev, screenId: z.number().int().positive() }),
  z.object({ action: z.literal("revoke"), deviceId: dev, force: z.boolean().optional() }),
  z.object({ action: z.literal("ack_firmware"), deviceId: dev }),
  // owner 13/12/2026: «Ξανά έλεγχος» — run the automatic self-check again (same gates: empty room, valid binding, no run going on).
  // review 13/12/2026: owner / admin only; a run that unlocks the TV (settings_lock) needs password + 2FA
  z.object({ action: z.literal("selfcheck_rerun"), deviceId: dev, stepUp: z.object({ password: z.string().max(200).optional(), code: z.string().max(20).optional() }).optional() }),
]);
const noStore = { "Cache-Control": "no-store" };

/** v207: PMS → Corali TV → Τηλεοράσεις (1.22 devices). */
export async function GET() {
  const u = await requireApiUser("integrations.read");
  if (u instanceof Response) return u;
  // review 13/12/2026: a read never starts or advances a self-check (that happens on the TV's own checks only)
  const o = await tv2Overview(u.ownerId);
  // 13/12/2026: screen on / off goes out only to rooms run by the app (/api/pms/tv screenCommand: NOT_ANDROID_AGENT)
  const byApp = new Set((await db().query(`SELECT id FROM tv_screens WHERE owner_id=$1 AND power_method='android_agent'`, [u.ownerId])).rows.map((r) => Number(r.id)));
  // review 2/12/2026: the room screen enables a button only when the SAME gate the TV's command delivery uses allows it
  // (verified capability with the room's off mode, a running trial, the relock rule) — never a button the server refuses
  const devices = await Promise.all(o.devices.map(async (d) => {
    if (d.status !== "ACTIVE" || d.screenId === null) return d;
    const gate = await tv2CommandGate(u.ownerId, { state: "VERIFIED", installId: `tv2:${d.deviceId}`, screenId: d.screenId } as Parameters<typeof tv2CommandGate>[1]);
    return gate ? { ...d, allow: Object.fromEntries(GATED.map((cmd) => [cmd, gate(cmd) && (!SCREEN_CMDS.has(cmd) || byApp.has(Number(d.screenId)))])) } : d;
  }));
  return Response.json({ ok: true, ...o, devices }, { headers: noStore });
}
const SCREEN_CMDS = new Set(["SCREEN_ON", "SCREEN_OFF"]);
const GATED = ["SCREEN_ON", "SCREEN_OFF", "VOLUME_UP", "VOLUME_DOWN", "SET_VOLUME", "MUTE", "UNMUTE", "MENU_LOCK", "MENU_UNLOCK", "OPEN_FACTORY_MENU", "SET_LANGUAGE"];

async function handlePOST(request: Request) {
  const u = await requireApiUser("integrations.write");
  if (u instanceof Response) return u;
  try { assertTrustedOrigin(request); } catch { return Response.json({ ok: false, error: "FORBIDDEN" }, { status: 403 }); }
  const parsed = input.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ ok: false, error: "INVALID_INPUT" }, { status: 400 });
  const x = parsed.data, owner = u.ownerId, by = String(u.id);
  let stepUpVerified = false;
  if (x.action === "selfcheck_rerun") {
    if (u.role !== "owner" && u.role !== "admin") return Response.json({ ok: false, error: "OWNER_ADMIN_ONLY" }, { status: 403, headers: noStore });
    if (x.stepUp) {
      const why = await verifyStepUp(owner, u.id, "tv.selfcheck_rerun", x.stepUp, { requireSecondFactor: true });
      if (why) return Response.json({ ok: false, error: why }, { status: 401, headers: noStore });
      stepUpVerified = true;
    }
  }
  const res = await withTransaction((c) => {
    switch (x.action) {
      case "open_window": return openWindow(c, { owner, minutes: x.minutes, maxDevices: x.maxDevices, by });
      case "close_window": return closeWindow(c, { owner });
      case "identify": return requestIdentify(c, { owner, deviceId: x.deviceId, by });
      case "confirm_match": return confirmMatch(c, { owner, deviceId: x.deviceId, by });
      case "approve": return approve(c, { owner, deviceId: x.deviceId, screenId: x.screenId, replace: x.replace === true, by });
      case "reject": return reject(c, { owner, deviceId: x.deviceId, by });
      case "move": return move(c, { owner, deviceId: x.deviceId, screenId: x.screenId, by });
      case "revoke": return revoke(c, { owner, deviceId: x.deviceId, by, force: x.force === true });
      case "ack_firmware": return ackFirmware(c, { owner, deviceId: x.deviceId, by });
      case "selfcheck_rerun": return startSelfCheck(c, { owner, deviceId: x.deviceId, by, manual: true, role: u.role, stepUpVerified }).then(async (t) => {
        if (t.ok) await recordAudit({ ownerId: owner, userId: u.id, action: "tv.selfcheck.started", entity: "tv_device", entityId: x.deviceId, after: { manual: true, stepUp: stepUpVerified, run: (t as { runId?: number }).runId ?? null } }, c);
        return t;
      });
    }
  });
  if (!res.ok) return Response.json(res, { status: res.error === "STEP_UP_REQUIRED" ? 401 : 409, headers: noStore });
  if (x.action === "selfcheck_rerun") tv2SelfCheckWake(owner, x.deviceId);
  return Response.json({ ok: true, ...(await tv2Overview(owner)) }, { headers: noStore });
}
export const POST = audited("tv_device", handlePOST);
