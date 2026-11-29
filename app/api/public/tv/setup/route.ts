import { z } from "zod";
import { allowAttempt, clientIp } from "@/lib/request-limit";
import { redeemSetupCode } from "@/lib/tv";

// v206: Corali TV ≥ 1.21 also sends its installation id and versionCode (optional: older apps send the code only).
const input = z.object({ code: z.string().trim().regex(/^\d{6}$/), installId: z.string().max(64).optional(), version: z.number().int().positive().max(100000).optional() });
const noStore = { "Cache-Control": "no-store", "X-Robots-Tag": "noindex" };

/** Corali TV app: exchange the 6-digit code from PMS → Corali TV for the room's screen link (one use). */
export async function POST(request: Request) {
  // 10 tries per 15 minutes per address, then 30 minutes blocked: guessing a 6-digit code is not practical. The
  // address can be forged, so there is also a hotel-wide ceiling (a few TVs are set up at a time, never hundreds).
  if (!(await allowAttempt(`tv-setup:${clientIp(request)}`, 10, 15 * 60_000, 30 * 60_000)) || !(await allowAttempt("tv-setup:all", 60, 15 * 60_000, 15 * 60_000))) {
    return Response.json({ ok: false, error: "TOO_MANY_ATTEMPTS" }, { status: 429, headers: noStore });
  }
  const parsed = input.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ ok: false, error: "INVALID_CODE" }, { status: 400, headers: noStore });
  try {
    const screen = await redeemSetupCode(parsed.data.code, parsed.data.installId ?? null, parsed.data.version ?? null, request.headers.get("x-corali-device-key"));
    if (!screen) return Response.json({ ok: false, error: "INVALID_CODE" }, { status: 404, headers: noStore });
    // v206: an installation id without its device key (or with another key) gets no link.
    if (screen.identity.state === "MISMATCH") return Response.json({ ok: false, error: "DEVICE_KEY_INVALID" }, { status: 409, headers: noStore });
    return Response.json({ ok: true, ...screen }, { headers: noStore });
  } catch (e) {
    console.error("TV app setup failed", e);
    return Response.json({ ok: false, error: "UNAVAILABLE" }, { status: 503, headers: noStore });
  }
}
