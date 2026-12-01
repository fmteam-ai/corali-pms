import { issueChallenge } from "../../../../../scripts/tv2.mjs";
import { tv2Json, tv2Limited, tv2Owner, tv2Run } from "@/lib/tv2-http";

/** v207: a single-use, 60-second challenge for one device and one purpose (GET ?device=<deviceId>&purpose=…). */
export async function GET(request: Request) {
  if (await tv2Limited("challenge", request, 120, 60_000)) return tv2Json({ ok: false, error: "TOO_MANY" });
  const q = new URL(request.url).searchParams;
  return tv2Run("challenge", (c) => issueChallenge(c, { owner: tv2Owner(), deviceId: q.get("device"), purpose: String(q.get("purpose") ?? "") }));
}
