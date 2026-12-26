import type { PoolClient } from "pg";
import { assertRoomsFree, lockRooms } from "../scripts/room-hold-core.mjs";
import { recordBookingHistory } from "../scripts/room-hold-core.mjs";
import { postOnlineFolio } from "@/lib/folio-db";
import { pushNotification } from "@/lib/pms-notifications";
import { queueHotelAlert } from "../scripts/hotel-alert-core.mjs";
import { splitCents } from "@/lib/stripe-fulfillment";
import { enqueueAvailability } from "@/lib/channel-sync";

type Queryable = Pick<PoolClient, "query">;

export type BookingSessionRow = {
  id: number; room_allocations: string; total_cents: number; check_in: string; check_out: string;
  guest_first_name: string; guest_last_name: string; guest_email: string; guest_phone: string; country: string; language: string;
  rate_policy: string; guests: number; children: number; special_requests: string; whatsapp_opt_in: number | null; email_marketing_opt_in: number | null;
  coupon_code: string | null; balance_charge_days?: number | null;
  // S3 attribution (sanitised at checkout; copied as is, never used for amounts).
  utm_source?: string | null; utm_medium?: string | null; utm_campaign?: string | null; utm_content?: string | null; utm_term?: string | null;
  cid?: string | null; lead_id?: string | null; landing_at?: number | null; cancellation_days?: number | null; refund_percent?: number | null; room_subtotal_cents: number; extras_cents: number; charge_breakdown: string;
  room_prices_json?: string | null; // each room's own price at checkout (nullable: older sessions)
  booking_reference?: string | null; // the booking number shown on the Stripe page (nullable: older sessions)
  extras_breakdown?: string | null; // v208: each selected extra (id, names, quantity, amount); NULL before v208
};

export type ConfirmedPayment = {
  provider: "stripe" | "viva";
  reference: string;
  amountCents: number;
  customerRef?: string | null;
  paymentMethodRef?: string | null;
  // authorized = held on the card (captured later), card_saved = guarantee only, unknown = paid but refunded / disputed by
  // the time Stripe told us (lib/stripe-booking-webhook): the booking is confirmed with nothing paid, the payment is a
  // money hold for staff (scripts/payment-progress-core holdIntent)
  status?: "succeeded" | "authorized" | "card_saved" | "unknown";
  authorizedCents?: number;
};

/**
 * Split the party of a multi-room booking across its rooms (review finding 3: each room used to get the whole party).
 * Matches what the public quote assumed: it offers rooms that hold ceil(guests / rooms) people each, so every room
 * gets floor or ceil of the even share of people (never more than quoted), adults spread first (one per room when
 * there are enough adults), children fill the remaining places. Extra people go to the first rooms, like splitCents.
 * 2 rooms / 4 adults → 2+2; 3 rooms / 4 adults → 2+1+1; 2 rooms / 3 adults + 1 child → 2+0 and 1+1.
 */
export function splitGuests(adults: number, children: number, rooms: number): { adults: number; children: number }[] {
  const a = Math.max(0, Math.trunc(Number(adults) || 0)), c = Math.max(0, Math.trunc(Number(children) || 0)), n = Math.trunc(Number(rooms));
  if (!Number.isSafeInteger(n) || n < 1) throw new Error("INVALID_ALLOCATION");
  const even = (total: number, i: number) => Math.floor(total / n) + (i < total % n ? 1 : 0);
  // even(a, i) <= even(a + c, i) for every room, so the children's share is never negative and sums to c.
  return Array.from({ length: n }, (_, i) => ({ adults: even(a, i), children: even(a + c, i) - even(a, i) }));
}

/**
 * Split `total` in proportion to `weights` (largest remainder; ties go to the earlier room), summing exactly to `total`.
 * All weights 0 → an even split (splitCents). Never gives a room more than its weight when total ≤ the weights' sum.
 */
export function splitProportional(total: number, weights: number[]): number[] {
  const t = Math.trunc(Number(total));
  if (!Number.isSafeInteger(t) || t < 0 || weights.length < 1) throw new Error("INVALID_ALLOCATION");
  const w = weights.map((x) => Math.max(0, Math.trunc(Number(x) || 0)));
  const sum = w.reduce((a, b) => a + b, 0);
  if (sum <= 0) return splitCents(t, w.length);
  // BigInt: total × weight can exceed 2^53.
  const parts = w.map((x, index) => { const n = BigInt(t) * BigInt(x); return { index, cents: Number(n / BigInt(sum)), rest: Number(n % BigInt(sum)) }; });
  let left = t - parts.reduce((a, p) => a + p.cents, 0);
  for (const p of [...parts].sort((a, b) => b.rest - a.rest || a.index - b.index)) { if (left <= 0) break; p.cents += 1; left -= 1; }
  return parts.map((p) => p.cents);
}

export type RoomCharge = { name: string; category: string; amountCents: number };
/** One room's share of an online booking: its folio amounts per charge type, and its part of the total / payment. */
/** One extra of a room's folio (v208): its name (Greek / English, × quantity for one room) and this room's amount. */
/** `free`: the extra itself costs nothing (price 0) — still a staff order to prepare, never a folio line. */
export type RoomExtraItem = { extraId: number | null; name: string; guestName: string; quantity: number; amountCents: number; free?: boolean };
export type RoomAllocation = { totalCents: number; paidCents: number; roomCents: number; extrasCents: number; charges: RoomCharge[]; extraItems?: RoomExtraItem[] };

/** Folio label of an extra: «Beach kit» (one language) or «Σετ παραλίας / Beach kit», «× 2» when more than one. */
export function extraFolioLabel(nameEl: string, nameEn: string, quantity: number): string {
  const el = String(nameEl ?? "").trim(), en = String(nameEn ?? "").trim();
  const name = el && en && el !== en ? `${el} / ${en}` : el || en || "Πρόσθετες υπηρεσίες / Extras";
  return quantity > 1 ? `${name} × ${quantity}` : name;
}
type AllocationSource = Pick<BookingSessionRow, "total_cents" | "room_subtotal_cents" | "extras_cents" | "charge_breakdown" | "room_prices_json" | "check_in" | "check_out"> & { extras_breakdown?: string | null };

/**
 * Money of an online booking per room (one reservation per room). The folio is the fiscal record, so every line of a
 * room is the real amount of that charge type for that room, and per type the rooms sum to what the guest was quoted:
 * - room nights: the quoted room subtotal (promo codes, offers and rate-plan discounts already in it, exactly as for one
 *   room) in proportion to each room's own one-room price (booking_sessions.room_prices_json; older sessions: evenly);
 *   rounding cents land on the nights (largest remainder, earlier room on ties), never on a discount line;
 * - per-person charges: each room its own guests; per room / per room-night (climate fee): one room's worth each;
 *   per booking / per night charges and the card processing fee: split evenly (review 3: they used to be put in full on
 *   every room and cancelled by a «Booking discount» that myDATA counted as accommodation);
 * - extras: evenly.
 * The parts add up to the session total but for a card-payment discount (see below). The payment is split in proportion
 * to the room totals. One room: everything in full, as before multi-room pricing (45c2002).
 */
export function allocateOnlineRooms(source: AllocationSource, roomIds: number[], party: { adults: number; children: number }[], paidCents: number): RoomAllocation[] {
  const n = roomIds.length;
  if (n < 1 || party.length !== n) throw new Error("INVALID_ALLOCATION");
  const cents = (v: unknown) => Math.max(0, Math.trunc(Number(v) || 0));
  let stored: { roomId?: unknown; cents?: unknown }[] = [];
  try { const parsed = JSON.parse(source.room_prices_json || "[]"); if (Array.isArray(parsed)) stored = parsed; } catch { stored = []; }
  const own = roomIds.map((id) => stored.find((r) => Number(r?.roomId) === id)?.cents);
  const usable = own.every((c) => Number.isSafeInteger(Number(c)) && Number(c) >= 0) && own.some((c) => Number(c) > 0);
  const roomSubtotal = cents(source.room_subtotal_cents);
  const rooms = usable ? splitProportional(roomSubtotal, own.map((c) => Number(c))) : splitCents(roomSubtotal, n);
  const extras = splitCents(cents(source.extras_cents), n);
  // v208: the extras one by one (checkout's extras_breakdown), each room's extras share split over them by amount; used only
  // when the items add up to the stored extras amount (else the one generic line, as before).
  let items: { id?: unknown; name?: unknown; nameEl?: unknown; nameEn?: unknown; quantity?: unknown; totalCents?: unknown }[] = [];
  try { const parsed = JSON.parse(source.extras_breakdown || "[]"); if (Array.isArray(parsed)) items = parsed.filter((x) => x && typeof x === "object"); } catch { items = []; }
  const itemTotals = items.map((x) => cents(x.totalCents));
  const itemsUsable = items.length > 0 && itemTotals.reduce((a, b) => a + b, 0) === cents(source.extras_cents);
  const extraItemsOf = (index: number): RoomExtraItem[] => {
    if (!itemsUsable) return [];
    const amounts = splitProportional(extras[index], itemTotals);
    return items.map((x, k) => { const quantity = Math.max(1, Math.trunc(Number(x.quantity) || 1)); return { extraId: Number(x.id) > 0 ? Number(x.id) : null, name: extraFolioLabel(String(x.nameEl ?? x.name ?? ""), String(x.nameEn ?? x.name ?? ""), n === 1 ? quantity : 1), guestName: String(x.name ?? x.nameEn ?? ""), quantity: n === 1 ? quantity : 1, amountCents: amounts[k], ...(itemTotals[k] === 0 ? { free: true } : {}) }; });
  };
  let breakdown: { name?: unknown; category?: unknown; calculation_mode?: unknown; total_cents?: unknown }[] = [];
  try { const parsed = JSON.parse(source.charge_breakdown || "[]"); if (Array.isArray(parsed)) breakdown = parsed; } catch { breakdown = []; }
  const people = party.map((p) => cents(p.adults) + cents(p.children));
  const charges = breakdown.map((item) => {
    const total = cents(item.total_cents);
    // per_person: unit × the room's own guests (the quote's total is unit × all guests); per_room / per_room_night are
    // the same for every room, per_booking / per_night / card fee / unknown modes are shared: an even split is exact.
    const amounts = String(item.calculation_mode ?? "") === "per_person" ? splitProportional(total, people) : splitCents(total, n);
    // Climate resilience fee = tax; every other mandatory charge and the card processing fee = fee (pass-through).
    return { name: String(item.name ?? "Χρέωση / Charge"), category: /climate/.test(String(item.category ?? "")) ? "tax" : "fee", amounts };
  });
  const parts = roomIds.map((_, index) => rooms[index] + extras[index] + charges.reduce((a, c) => a + c.amounts[index], 0));
  // Checkout stores total = room subtotal + extras + charges + card fee, where a card fee set up as a discount for paying
  // by card (negative) is not in the breakdown: that real discount is the only gap. It is spread in proportion to the
  // rooms' amounts (it is a percentage of the total) and postOnlineFolio posts it as the «Booking discount» line, exactly
  // as for one room. A positive gap (a hand-edited row) keeps the stored total and becomes a «Pricing adjustment» charge (category
  // other) in postOnlineFolio, as before multi-room pricing.
  const difference = cents(source.total_cents) - parts.reduce((a, b) => a + b, 0);
  const gap = splitProportional(Math.abs(difference), parts).map((x) => Math.sign(difference) * x);
  const totals = parts.map((p, index) => Math.max(0, p + gap[index]));
  const paid = splitProportional(cents(paidCents), totals);
  return roomIds.map((_, index) => ({ totalCents: totals[index], paidCents: paid[index], roomCents: rooms[index], extrasCents: extras[index], charges: charges.map((c) => ({ name: c.name, category: c.category, amountCents: c.amounts[index] })), ...(itemsUsable ? { extraItems: extraItemsOf(index) } : {}) }));
}

/**
 * Turn a locked, verified booking session into confirmed reservations (one per room) with an itemised folio.
 * Payment-provider neutral: the caller verifies the provider's payment and holds the session row lock.
 */
export async function fulfillBookingSession(client: Queryable, ownerId: string, source: BookingSessionRow, payment: ConfirmedPayment): Promise<number> {
  const roomIds = JSON.parse(source.room_allocations) as number[];
  // Directive §3: the shared lock + definition (scripts/room-hold-core.mjs), incl. confirmed late check-outs.
  await lockRooms(client, roomIds);
  const party = splitGuests(Number(source.guests), Number(source.children ?? 0), roomIds.length);
  // Per room and per charge type, the real amount of that charge for that room; the rooms sum to what the guest paid for.
  const money = allocateOnlineRooms(source, roomIds, party, payment.status === "unknown" ? 0 : payment.amountCents);
  const charges = money.map((m) => m.totalCents), payments = money.map((m) => m.paidCents);
  let firstBooking: number | undefined;
  const created: number[] = [];
  for (const [index, roomId] of roomIds.entries()) {
    // Another guest's active hold also blocks: a payment that arrives after its own hold ended must not take a room
    // that is being paid for by someone else (no overbooking on late confirmation).
    await assertRoomsFree(client, ownerId, [roomId], String(source.check_in), String(source.check_out), { now: Date.now(), exceptSessionId: Number(source.id) });
    // the first room keeps the number the Stripe page already showed (booking_sessions.booking_reference, set by the
    // checkout route), unless another booking has it; the other rooms get their own
    const reserved = index === 0 && /^CR-\d{4}-[A-Z0-9]{8}$/.test(String(source.booking_reference ?? "")) ? String(source.booking_reference) : null;
    const reference = reserved && !(await client.query(`SELECT 1 FROM bookings WHERE owner_id=$1 AND reference=$2`, [ownerId, reserved])).rowCount ? reserved : `CR-${new Date().getUTCFullYear()}-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
    const b = await client.query(
      `INSERT INTO bookings(owner_id,reference,guest_name,guest_email,guest_phone,guest_country,guest_language,room_id,check_in,check_out,channel,status,total_cents,balance_cents,rate_policy,cancellation_days,adults,children,special_requests,created_at,whatsapp_opt_in,email_marketing_opt_in,payment_provider,payment_customer_ref,payment_method_ref,balance_charge_days,refund_percent,utm_source,utm_medium,utm_campaign,utm_content,utm_term,cid,lead_id,landing_at,booking_session_id)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'direct','confirmed',$11,$12,$13,$24,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34) RETURNING id`,
      [ownerId, reference, `${source.guest_first_name} ${source.guest_last_name}`, source.guest_email, source.guest_phone, source.country, source.language, roomId, source.check_in, source.check_out, charges[index], Math.max(0, charges[index] - payments[index]), source.rate_policy, party[index].adults, party[index].children, source.special_requests, Date.now(), source.whatsapp_opt_in ?? 0, source.email_marketing_opt_in ?? 0, payment.provider, payment.customerRef ?? null, payment.paymentMethodRef ?? null, source.balance_charge_days ?? null, Number(source.cancellation_days ?? 7), source.refund_percent ?? null, source.utm_source ?? null, source.utm_medium ?? null, source.utm_campaign ?? null, source.utm_content ?? null, source.utm_term ?? null, source.cid ?? null, source.lead_id ?? null, source.landing_at ?? null, Number(source.id) || null],
    );
    const bookingId = Number(b.rows[0].id);
    firstBooking ??= bookingId;
    created.push(bookingId);
    await postOnlineFolio(client, ownerId, bookingId, source, money[index], `${payment.reference}#${index + 1}`);
    // booking history: made online by the guest (Stripe-confirmed); same transaction, under a savepoint
    await recordBookingHistory(client, { ownerId, bookingId, actor: "online", action: "created", after: (await client.query(`SELECT * FROM bookings WHERE owner_id=$1 AND id=$2`, [ownerId, bookingId])).rows[0], extra: { payment_provider: payment.provider, payment_status: payment.status ?? "succeeded" } });
  }
  await client.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,status,amount_cents,currency,created_at) VALUES($1,$2,$3,$4,$5,$6,'EUR',$7) ON CONFLICT(provider,provider_reference) DO NOTHING`, [ownerId, firstBooking, payment.provider, payment.reference, payment.status ?? "succeeded", payment.status === "authorized" ? payment.authorizedCents ?? 0 : payment.amountCents, Date.now()]);
  await pushNotification(client, ownerId, { kind: "direct_booking", titleEl: `Νέα απευθείας κράτηση: ${source.guest_first_name} ${source.guest_last_name} · ${source.check_in} → ${source.check_out}`, titleEn: `New direct booking: ${source.guest_first_name} ${source.guest_last_name} · ${source.check_in} → ${source.check_out}`, link: `/pms/reservations/${firstBooking}` });
  // Owner 26/12/2026: the hotel's notification of each new room booking, written with the booking (sent after commit by the cron).
  // (never throws; inside a SAVEPOINT, so a failure here never undoes the booking)
  for (const id of created) await queueHotelAlert(client, ownerId, { event: "new_booking", bookingId: id, source: "online", actorLabel: `${source.guest_first_name} ${source.guest_last_name}`.trim() });
  if (source.coupon_code) await client.query(`UPDATE coupons SET usage_count=usage_count+1 WHERE owner_id=$1 AND upper(code)=upper($2)`, [ownerId, source.coupon_code]);
  await enqueueAvailability(client, ownerId, source.check_in, source.check_out, "direct_booking");
  await client.query(`UPDATE booking_sessions SET status='completed',fulfilled_booking_id=$3,updated_at=$1 WHERE id=$2`, [Date.now(), source.id, firstBooking]);
  return firstBooking!;
}

/**
 * A deposit of a multi-room online booking recorded after the fact (a money hold resolved by staff with «Η χρέωση έγινε»:
 * lib/unknown-card-charge): `amountCents` (the money the hotel kept) split over the stay's reservations exactly as online
 * fulfilment splits a paid deposit (allocateOnlineRooms on the checkout session, rooms in booking order), each with the
 * folio reference online fulfilment gives that room (`<payment>#<n>`). null when the booking is not one of several rooms
 * of a checkout session (recorded on the booking itself, as before). A session row that no longer matches its
 * reservations (room count changed) is split in proportion to the reservations' totals. Cancelled reservations of the
 * session get nothing (the rest is split in proportion to the totals of the rooms still booked; each keeps its own `#n`);
 * when every one is cancelled, null (recorded on the booking itself).
 */
export async function sessionDepositShares(client: Queryable, ownerId: string, bookingId: number, amountCents: number): Promise<{ bookingId: number; cents: number; index: number }[] | null> {
  const me = (await client.query(`SELECT booking_session_id FROM bookings WHERE owner_id=$1 AND id=$2`, [ownerId, bookingId])).rows[0];
  if (!me?.booking_session_id) return null;
  const all = (await client.query(`SELECT id,total_cents,status FROM bookings WHERE owner_id=$1 AND booking_session_id=$2 ORDER BY id`, [ownerId, me.booking_session_id])).rows.map((r, index) => ({ id: Number(r.id), total: Number(r.total_cents), cancelled: r.status === "cancelled", index }));
  if (all.length < 2) return null;
  // a cancelled room gets nothing (it owes nothing): the money goes to the rooms still booked, in proportion to their
  // totals; every room cancelled → recorded on the booking itself (the first, where the deposit row sits)
  const rooms = all.filter((r) => !r.cancelled);
  if (!rooms.length) return null;
  if (rooms.length < all.length) {
    const split = splitProportional(amountCents, rooms.map((r) => r.total));
    return rooms.map((r, i) => ({ bookingId: r.id, cents: split[i], index: r.index }));
  }
  const source = (await client.query(`SELECT * FROM booking_sessions WHERE owner_id=$1 AND id=$2`, [ownerId, me.booking_session_id])).rows[0] as BookingSessionRow | undefined;
  let paid: number[] | null = null;
  try {
    const roomIds = source ? (JSON.parse(source.room_allocations) as number[]) : [];
    if (source && Array.isArray(roomIds) && roomIds.length === rooms.length) paid = allocateOnlineRooms(source, roomIds.map(Number), splitGuests(Number(source.guests), Number(source.children ?? 0), roomIds.length), amountCents).map((m) => m.paidCents);
  } catch { paid = null; }
  paid ??= splitProportional(amountCents, rooms.map((r) => r.total));
  return rooms.map((r, index) => ({ bookingId: r.id, cents: paid![index], index }));
}
