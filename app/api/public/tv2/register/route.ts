import { register } from "../../../../../scripts/tv2.mjs";
import { REGISTER_PER_IP_HOUR } from "../../../../../scripts/tv2-core.mjs";
import { tv2Body, tv2Ip, tv2Json, tv2Limited, tv2Origin, tv2Owner, tv2Run } from "@/lib/tv2-http";

/** v207: a TV registers its public key + model — accepted ONLY inside a staff-opened install window (PENDING, no data). */
export async function POST(request: Request) {
  if (await tv2Limited("register", request, REGISTER_PER_IP_HOUR)) return tv2Json({ ok: false, error: "TOO_MANY" });
  const b = await tv2Body(request);
  if (!b) return tv2Json({ ok: false, error: "INVALID" });
  return tv2Run("register", (c) => register(c, { owner: tv2Owner(), origin: tv2Origin(), spki: b.spki, device: b.device, caps: b.caps, attestation: b.attestation ?? null, nonce: b.nonce, ts: Number(b.ts), sig: b.sig, ip: tv2Ip(request) }));
}
