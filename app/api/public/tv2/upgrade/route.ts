import { upgrade } from "../../../../../scripts/tv2.mjs";
import { tv2Body, tv2Json, tv2Limited, tv2Origin, tv2Owner, tv2Run } from "@/lib/tv2-http";

/**
 * v207: an APPROVED Corali TV 1.21 installation moves to its 1.22 key — proof of the old identity (installation id and
 * its device key in headers, as every 1.21 request sends them; the server keeps only the key's hash) AND of the new key.
 */
export async function POST(request: Request) {
  if (await tv2Limited("upgrade", request, 20)) return tv2Json({ ok: false, error: "TOO_MANY" });
  const b = await tv2Body(request);
  if (!b) return tv2Json({ ok: false, error: "INVALID" });
  return tv2Run("upgrade", (c) => upgrade(c, {
    owner: tv2Owner(), origin: tv2Origin(), installId: request.headers.get("x-corali-install"), deviceKey: request.headers.get("x-corali-device-key"),
    spki: b.spki, device: b.device, caps: b.caps, nonce: b.nonce, ts: Number(b.ts), sig: b.sig,
  }));
}
