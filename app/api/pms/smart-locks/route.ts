import { z } from "zod";
import { audited } from "@/lib/audit";
import { requireApiUser } from "@/lib/auth";
import { markCodeCleared, refreshLocks, saveLockSettings, setIdentity, setLock, smartLocksView, testCode } from "@/lib/smart-locks";
import { auditBody } from "@/lib/smart-locks-core";
import { assertTrustedOrigin } from "@/lib/security/origin";

const deviceId = z.string().trim().regex(/^[A-Za-z0-9_-]{6,64}$/);
const time = z.string().regex(/^(([01]\d|2[0-3]):[0-5]\d)?$/);
const input = z.discriminatedUnion("action", [
  z.object({ action: z.literal("settings"), settings: z.object({ enabled: z.boolean(), leadDays: z.number().int().min(0).max(60), includeInEmail: z.boolean(), showInPortal: z.boolean(), onlineDigits: z.number().int().min(6).max(10), checkInTime: time, checkOutTime: time, logs: z.boolean() }) }),
  z.object({ action: z.literal("lock"), deviceId, roomId: z.number().int().positive().nullable(), enabled: z.boolean() }),
  z.object({ action: z.literal("refresh") }),
  z.object({ action: z.literal("add"), deviceId }),
  z.object({ action: z.literal("identity"), deviceId, unlockFamily: z.enum(["fingerprint", "card", "code", "face", "app", "key", "other"]), unlockId: z.string().trim().min(1).max(60), label: z.string().trim().max(80), staffUserId: z.number().int().positive().nullable() }),
  z.object({ action: z.literal("test"), deviceId, kind: z.enum(["now", "future"]) }),
  // review 26/12/2026: «Καθαρίστηκε στην κλειδαριά» — an old code that still opened a door was cleared on the lock
  z.object({ action: z.literal("cleared"), id: z.number().int().positive() }),
]);

export async function GET() {
  const u = await requireApiUser("rooms.read");
  if (u instanceof Response) return u;
  return Response.json({ ok: true, ...(await smartLocksView(u.ownerId)) }, { headers: { "Cache-Control": "no-store" } });
}

/**
 * Owner request 26/12/2026: smart locks — set-up, identities and the test code are rooms.write (owner / manager, like
 * the other device set-ups); reading the page is rooms.read. Audited without any code value (allow-listed body).
 */
async function handlePOST(request: Request) {
  const u = await requireApiUser("rooms.write");
  if (u instanceof Response) return u;
  try {
    assertTrustedOrigin(request);
    const x = input.parse(await request.json());
    if (x.action === "test") {
      const r = await testCode(u.ownerId, u.id, x.deviceId, x.kind);
      if (!r.ok) return Response.json({ ok: false, error: r.error ?? "FAILED" }, { status: 502 });
      // the code goes to this person's screen only (never logged, never in the audit record)
      return Response.json({ ok: true, test: { id: r.id, code: r.code, mode: r.mode, from: r.from, to: r.to, note: r.note, kind: x.kind } }, { headers: { "Cache-Control": "no-store" } });
    }
    let error = "";
    if (x.action === "settings") await saveLockSettings(u.ownerId, u.id, x.settings);
    else if (x.action === "lock") error = await setLock(u.ownerId, x.deviceId, x.roomId, x.enabled);
    else if (x.action === "refresh") error = await refreshLocks(u.ownerId);
    else if (x.action === "add") error = await refreshLocks(u.ownerId, x.deviceId);
    else if (x.action === "cleared") error = (await markCodeCleared(u.ownerId, x.id, u.id, null)) ? "" : "NOT_FOUND";
    else await setIdentity(u.ownerId, x);
    return Response.json({ ok: !error, error: error || undefined, ...(await smartLocksView(u.ownerId)) }, { status: error ? 502 : 200 });
  } catch (e) {
    return Response.json({ ok: false, error: e instanceof z.ZodError ? "INVALID_INPUT" : "SAVE_FAILED" }, { status: 400 });
  }
}

export const POST = audited("smart_lock", handlePOST, { redact: auditBody });
