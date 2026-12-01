import { identifyAck } from "../../../../../scripts/tv2.mjs";
import { tv2Body, tv2Json, tv2Limited, tv2Origin, tv2Owner, tv2Run } from "@/lib/tv2-http";

/** v207: the PENDING TV confirms (signed) that it is showing its fingerprint — required before staff may confirm a match. */
export async function POST(request: Request) {
  if (await tv2Limited("identify", request, 120)) return tv2Json({ ok: false, error: "TOO_MANY" });
  const b = await tv2Body(request);
  if (!b) return tv2Json({ ok: false, error: "INVALID" });
  return tv2Run("identify-ack", (c) => identifyAck(c, { owner: tv2Owner(), origin: tv2Origin(), deviceId: b.deviceId, nonce: b.nonce, ts: Number(b.ts), sig: b.sig }));
}
