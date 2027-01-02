import { bookingLanguage } from "@/lib/booking-i18n";
import { db } from "@/lib/db";
import { env } from "@/lib/env";
import { bookingForToken, refuseCancelledStay } from "@/lib/guest-self-service";
import { allowAttempt } from "@/lib/request-limit";
import { portalDoorCode } from "@/lib/smart-locks";
import { doorCodeTitle } from "../../../../scripts/door-code-worker.mjs";

/** Owner request 26/12/2026: «Η κράτησή μου» → the stay's door code (from the day before arrival, while it is valid). */
export async function GET(request: Request) {
  const url = new URL(request.url), token = url.searchParams.get("token") ?? "";
  if (token.length < 32) return Response.json({ ok: false, error: "INVALID_TOKEN" }, { status: 401 });
  const b = await bookingForToken(db(), token);
  if (!b) return Response.json({ ok: false, error: "INVALID_OR_EXPIRED_TOKEN" }, { status: 401 });
  const stop = refuseCancelledStay(b); if (stop) return stop;
  if (!(await allowAttempt(`door-code-portal:${b.id}`, 60, 15 * 60_000, 15 * 60_000))) return Response.json({ ok: false, error: "TOO_MANY" }, { status: 429 });
  const lang = bookingLanguage(url.searchParams.get("lang") ?? "en");
  const line = await portalDoorCode(env().PMS_OWNER_ID, b, lang).catch(() => null);
  return Response.json({ ok: true, door: line ? { title: doorCodeTitle(lang), text: line.text, code: line.code } : null }, { headers: { "Cache-Control": "no-store" } });
}
