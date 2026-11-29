import { db } from "@/lib/db";
import { allowAttempt, clientIp } from "@/lib/request-limit";
import { screenRoom } from "@/lib/tv-messages";
import { deviceHeaders, tvIdentity } from "@/lib/tv-privacy";
import { createDeviceSession, DEVICE_SESSION_MS } from "../../../../../../scripts/tv-device-auth.mjs";

const noStore = { "Cache-Control": "no-store", "X-Robots-Tag": "noindex" };

/**
 * v206 (security decision): Corali TV ≥ 1.21 (native code, not the page) exchanges its device key — headers
 * X-Corali-Install / X-Corali-Device-Key — for a 24-hour device session of its room, which it puts into its own
 * WebView as an HttpOnly cookie. Only the room's verified installation gets one; nothing is ever put in a URL.
 */
export async function POST(request: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const room = await screenRoom(token);
  if (!room) return Response.json({ ok: false, error: "NOT_FOUND" }, { status: 404, headers: noStore });
  try {
    const dh = deviceHeaders(request);
    // Without an installation id and key there is nothing to check (and nothing to record): refused at once.
    if (!dh.installId || !dh.deviceKey) return Response.json({ ok: false, error: "NOT_VERIFIED" }, { status: 403, headers: noStore });
    const body = (await request.json().catch(() => ({}))) as { bindingVersion?: unknown };
    const identity = await tvIdentity(room.ownerId, room.screenId, dh.installId, body?.bindingVersion ?? null, null, dh.deviceKey);
    const r = await createDeviceSession(db(), { owner: room.ownerId, identity });
    if (!r.ok) {
      // Only FAILED attempts are limited (per room and address): a link holder cannot lock the real TV out.
      if (!(await allowAttempt(`tv-device-session-fail:${room.screenId}:${clientIp(request)}`, 20, 15 * 60_000, 15 * 60_000))) return Response.json({ ok: false, error: "TOO_MANY" }, { status: 429, headers: noStore });
      return Response.json({ ok: false, error: r.error, state: identity.state }, { status: 403, headers: noStore });
    }
    return Response.json({ ok: true, session: r.session, expiresAt: r.expiresAt, maxAgeSeconds: Math.floor(DEVICE_SESSION_MS / 1000) }, { headers: noStore });
  } catch (e) {
    console.error("TV device session failed", String((e as Error)?.message ?? e).slice(0, 120));
    return Response.json({ ok: false, error: "UNAVAILABLE" }, { status: 503, headers: noStore });
  }
}
