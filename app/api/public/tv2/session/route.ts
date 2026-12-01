import { createSession } from "../../../../../scripts/tv2.mjs";
import { tv2Body, tv2Json, tv2Limited, tv2Origin, tv2Owner, tv2Run } from "@/lib/tv2-http";

/**
 * v207: the TV proves its key. PENDING → { error:"PENDING", identify } (show the fingerprint when asked); ACTIVE → a 24 h
 * session (the app puts it into its own WebView as an HttpOnly cookie and sends it as «Authorization: CoraliTV2 …»
 * on its native requests) and the room's screen link. Nothing of a room before approval.
 */
export async function POST(request: Request) {
  if (await tv2Limited("session", request, 600)) return tv2Json({ ok: false, error: "TOO_MANY" });
  const b = await tv2Body(request);
  if (!b) return tv2Json({ ok: false, error: "INVALID" });
  return tv2Run("session", (c) => createSession(c, { owner: tv2Owner(), origin: tv2Origin(), deviceId: b.deviceId, nonce: b.nonce, ts: Number(b.ts), sig: b.sig }));
}
