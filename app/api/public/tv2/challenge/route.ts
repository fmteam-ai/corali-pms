import { issueChallenge } from "../../../../../scripts/tv2.mjs";
import { tv2Json, tv2Limited, tv2Owner, tv2Run } from "@/lib/tv2-http";

/**
 * v207: a single-use, 60-second challenge for one device and one purpose (GET ?device=<deviceId>&purpose=…).
 * All the hotel's TVs share one public address (NAT), so normal traffic is never counted (one guest flooding this
 * endpoint must not cut every TV off): only invalid requests / unknown devices count, per address; and «register» /
 * «upgrade» challenges (any unknown id, so they create rows) are capped per address — TVs only ask for them while waiting
 * for an install window, with back-off.
 */
export async function GET(request: Request) {
  const q = new URL(request.url).searchParams;
  const purpose = String(q.get("purpose") ?? "");
  // register / upgrade accept an id the PMS does not know yet (a random pre-id / the new key): capped per address
  if ((purpose === "register" || purpose === "upgrade") && (await tv2Limited("challenge-new", request, 120, 60_000))) return tv2Json({ ok: false, error: "TOO_MANY" });
  return tv2Run("challenge", (c) => issueChallenge(c, { owner: tv2Owner(), deviceId: q.get("device"), purpose }), { request, max: 600, counted: ["INVALID", "NOT_FOUND"] });
}
