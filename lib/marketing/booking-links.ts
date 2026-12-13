// Social Manager S3 — booking links against the live booking engine. Read-only: availability and price come from the
// engine's own publicAvailability (the same function the booking page and checkout use) and its D-21 gate.
import { env } from "@/lib/env";
import { publicAvailability } from "@/lib/public-rate";
import { gateForStay, loadBookingGate } from "@/lib/booking-gate-core";
import { hotelToday } from "@/lib/tape-chart";
import { marketingQuery } from "@/lib/marketing/pms-adapter";
import { offerStateFor } from "@/lib/marketing/offers-core";
import { buildBookingLink, checkLink, freshCheck, linkMessage, rankAlternatives, shiftedStays, validateLinkSpec, type LinkSpec, type LiveAvailability } from "@/lib/marketing/booking-links-core";

/** One live engine answer for a stay (never throws for «no rooms»; invalid dates → no rooms). */
export async function liveAvailability(ownerId: string, s: Pick<LinkSpec, "checkIn" | "checkOut" | "adults" | "children" | "rooms" | "lang" | "offerCode">): Promise<LiveAvailability> {
  const checkedAt = Date.now();
  const gate = gateForStay(await loadBookingGate(marketingQuery, ownerId, env().PUBLIC_BOOKING_MODE), s.checkOut, hotelToday());
  try {
    const a = await publicAvailability({ ownerId, checkIn: s.checkIn, checkOut: s.checkOut, adults: s.adults, children: s.children, rooms: s.rooms, lang: s.lang, couponCode: s.offerCode ?? null });
    return {
      checkedAt, bookingOpen: gate.open,
      rooms: a.rooms.map((r) => ({ roomType: r.roomType, name: r.name, availableCount: r.availableCount, plans: r.plans.map((p) => ({ key: p.key, totalCents: p.totalCents, couponCents: p.couponCents })) })),
      coupon: a.coupon ? { code: a.coupon.code, problem: a.coupon.problem, applied: a.coupon.applied } : null,
    };
  } catch (e) {
    if (e instanceof Error && e.message === "INVALID_DATES") return { checkedAt, bookingOpen: gate.open, rooms: [], coupon: null };
    throw e;
  }
}

/** Live check of a link (before use, and when a guest opens it), with alternatives when it cannot be used as is. */
export async function checkBookingLink(ownerId: string, s: LinkSpec, opts: { withAlternatives?: boolean } = {}) {
  const today = hotelToday();
  const shape = validateLinkSpec(s, today).filter((p) => p !== "INVALID_CID" && p !== "INVALID_UTM");
  if (shape.length) return { check: { ok: false, problems: shape, checkedAt: Date.now(), priceFromCents: null, roomTypes: [] }, usable: false, message: { el: linkMessage(shape, "el"), en: linkMessage(shape, "en"), guest: linkMessage(shape, s.lang) }, alternatives: [] };
  const [live, offer] = await Promise.all([liveAvailability(ownerId, s), s.offerCode ? offerStateFor(marketingQuery, ownerId, s.offerCode) : Promise.resolve(null)]);
  // Freshness folded into the check itself (route contract audit): a stale check answered 409 with no problem to show.
  const check = freshCheck(checkLink(s, live, { today, offer }));
  const usable = { usable: check.ok };
  let alternatives: ReturnType<typeof rankAlternatives> = [];
  if (!check.ok && opts.withAlternatives && (check.problems.includes("SOLD_OUT") || check.problems.includes("ROOM_TYPE_UNAVAILABLE"))) {
    // At most 4 extra engine queries (±1, ±2 days), sequential: a public request must stay cheap.
    const probes: { checkIn: string; checkOut: string; live: LiveAvailability }[] = [];
    for (const d of shiftedStays(s, today, 2)) probes.push({ ...d, live: await liveAvailability(ownerId, { ...s, ...d, offerCode: null }) });
    alternatives = rankAlternatives(s, live, probes);
  }
  return { check, usable: usable.usable, message: { el: linkMessage(check.problems, "el"), en: linkMessage(check.problems, "en"), guest: linkMessage(check.problems, s.lang) }, alternatives };
}

/** Build a link only when the live check passes right now (sold-out dates, expired / unapproved offers never get one). */
export async function buildCheckedLink(ownerId: string, s: LinkSpec) {
  const result = await checkBookingLink(ownerId, s);
  if (!result.usable) return { ok: false as const, ...result };
  return { ok: true as const, url: buildBookingLink(env().BOOKING_ORIGIN, s, hotelToday()), ...result };
}
