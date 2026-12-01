import { report } from "../../../../../scripts/tv2.mjs";
import { tv2Body, tv2Json, tv2Origin, tv2Owner, tv2Run } from "@/lib/tv2-http";

/** v207: signed model / firmware / capability report; a relevant change drops capabilities and cancels forbidden commands at once. */
export async function POST(request: Request) {
  const b = await tv2Body(request);
  if (!b) return tv2Json({ ok: false, error: "INVALID" });
  return tv2Run("report", (c) => report(c, { owner: tv2Owner(), origin: tv2Origin(), deviceId: b.deviceId, payload: b.payload, nonce: b.nonce, ts: Number(b.ts), sig: b.sig }), { request, max: 120 });
}
