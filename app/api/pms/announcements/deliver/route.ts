import { createHash, timingSafeEqual } from "node:crypto";
import { documentKey, env } from "@/lib/env";
import { deliverDueAnnouncements } from "@/lib/announcement-delivery";

/**
 * v207.7: the cron (every minute) asks the PMS to send the hotel messages scheduled for now to the guests' phones and
 * the room TVs (Web Push and the TV messages live in the PMS). Signed with the document key and a timestamp (5
 * minutes), so nobody else can start it; it only sends what staff already saved, each message once.
 */
export async function POST(request: Request) {
  const ts = request.headers.get("x-corali-ts") ?? "", sig = request.headers.get("x-corali-sig") ?? "";
  const body = await request.text();
  const want = createHash("sha256").update(`corali-announce-deliver:${documentKey()}:${ts}:${body}`).digest();
  let given: Buffer;
  try { given = Buffer.from(sig, "hex"); } catch { given = Buffer.alloc(0); }
  if (!/^\d{13}$/.test(ts) || Math.abs(Date.now() - Number(ts)) > 5 * 60_000 || given.length !== want.length || !timingSafeEqual(given, want)) {
    return Response.json({ ok: false, error: "UNAUTHORIZED" }, { status: 401 });
  }
  try {
    return Response.json({ ok: true, ...(await deliverDueAnnouncements(env().PMS_OWNER_ID)) });
  } catch (e) {
    console.error("Scheduled hotel messages failed", e);
    return Response.json({ ok: false, error: "DELIVER_FAILED" }, { status: 500 });
  }
}
