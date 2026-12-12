// Social Manager S3 — when a guest opens a marketing booking link, the booking page asks here whether the link still
// holds: live availability and price from the booking engine, the offer (approved, active, unexpired, applies), and
// alternatives (other rooms, nearby dates) with a clear message when it does not. Read-only; rate-limited per address.
// The booking itself always goes through the normal engine (availability → checkout), which recomputes everything.
import { env } from "@/lib/env";
import { allowAttempt, clientIp } from "@/lib/request-limit";
import { checkBookingLink } from "@/lib/marketing/booking-links";
import { specFromSearch } from "@/lib/marketing/booking-links-core";

export async function GET(request: Request) {
  const headers = { "Cache-Control": "no-store" };
  try {
    if (!(await allowAttempt(`booking-link:ip:${clientIp(request)}`, 30, 10 * 60_000, 10 * 60_000))) return Response.json({ ok: false, error: "TOO_MANY" }, { status: 429, headers });
    const spec = specFromSearch(new URL(request.url).searchParams);
    const r = await checkBookingLink(env().PMS_OWNER_ID, spec, { withAlternatives: true });
    return Response.json({ ok: true, usable: r.check.ok, problems: r.check.problems, message: r.message.guest, priceFromCents: r.check.priceFromCents, roomTypes: r.check.roomTypes, alternatives: r.alternatives }, { headers });
  } catch (e) {
    console.error("Booking link check failed", e);
    return Response.json({ ok: false, error: "CHECK_FAILED" }, { status: 503, headers });
  }
}
