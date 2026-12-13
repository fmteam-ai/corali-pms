import type { PoolClient } from "pg";
import { assertRoomsFree, lockRooms } from "../scripts/room-hold-core.mjs";
import { postOnlineFolio } from "@/lib/folio-db";
import { pushNotification } from "@/lib/pms-notifications";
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
};

export type ConfirmedPayment = {
  provider: "stripe" | "viva";
  reference: string;
  amountCents: number;
  customerRef?: string | null;
  paymentMethodRef?: string | null;
  status?: "succeeded" | "authorized" | "card_saved"; // authorized = held on the card (captured later), card_saved = guarantee only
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
 * Turn a locked, verified booking session into confirmed reservations (one per room) with an itemised folio.
 * Payment-provider neutral: the caller verifies the provider's payment and holds the session row lock.
 */
export async function fulfillBookingSession(client: Queryable, ownerId: string, source: BookingSessionRow, payment: ConfirmedPayment): Promise<number> {
  const roomIds = JSON.parse(source.room_allocations) as number[];
  // Directive §3: the shared lock + definition (scripts/room-hold-core.mjs), incl. confirmed late check-outs.
  await lockRooms(client, roomIds);
  const charges = splitCents(Number(source.total_cents), roomIds.length);
  const payments = splitCents(payment.amountCents, roomIds.length);
  const party = splitGuests(Number(source.guests), Number(source.children ?? 0), roomIds.length);
  let firstBooking: number | undefined;
  for (const [index, roomId] of roomIds.entries()) {
    // Another guest's active hold also blocks: a payment that arrives after its own hold ended must not take a room
    // that is being paid for by someone else (no overbooking on late confirmation).
    await assertRoomsFree(client, ownerId, [roomId], String(source.check_in), String(source.check_out), { now: Date.now(), exceptSessionId: Number(source.id) });
    const reference = `CR-${new Date().getUTCFullYear()}-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
    const b = await client.query(
      `INSERT INTO bookings(owner_id,reference,guest_name,guest_email,guest_phone,guest_country,guest_language,room_id,check_in,check_out,channel,status,total_cents,balance_cents,rate_policy,cancellation_days,adults,children,special_requests,created_at,whatsapp_opt_in,email_marketing_opt_in,payment_provider,payment_customer_ref,payment_method_ref,balance_charge_days,refund_percent,utm_source,utm_medium,utm_campaign,utm_content,utm_term,cid,lead_id,landing_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'direct','confirmed',$11,$12,$13,$24,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$25,$26,$27,$28,$29,$30,$31,$32,$33) RETURNING id`,
      [ownerId, reference, `${source.guest_first_name} ${source.guest_last_name}`, source.guest_email, source.guest_phone, source.country, source.language, roomId, source.check_in, source.check_out, charges[index], Math.max(0, charges[index] - payments[index]), source.rate_policy, party[index].adults, party[index].children, source.special_requests, Date.now(), source.whatsapp_opt_in ?? 0, source.email_marketing_opt_in ?? 0, payment.provider, payment.customerRef ?? null, payment.paymentMethodRef ?? null, source.balance_charge_days ?? null, Number(source.cancellation_days ?? 7), source.refund_percent ?? null, source.utm_source ?? null, source.utm_medium ?? null, source.utm_campaign ?? null, source.utm_content ?? null, source.utm_term ?? null, source.cid ?? null, source.lead_id ?? null, source.landing_at ?? null],
    );
    const bookingId = Number(b.rows[0].id);
    firstBooking ??= bookingId;
    await postOnlineFolio(client, ownerId, bookingId, source, index, roomIds.length, charges[index], payments[index], `${payment.reference}#${index + 1}`);
  }
  await client.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,status,amount_cents,currency,created_at) VALUES($1,$2,$3,$4,$5,$6,'EUR',$7) ON CONFLICT(provider,provider_reference) DO NOTHING`, [ownerId, firstBooking, payment.provider, payment.reference, payment.status ?? "succeeded", payment.status === "authorized" ? payment.authorizedCents ?? 0 : payment.amountCents, Date.now()]);
  await pushNotification(client, ownerId, { kind: "direct_booking", titleEl: `Νέα απευθείας κράτηση: ${source.guest_first_name} ${source.guest_last_name} · ${source.check_in} → ${source.check_out}`, titleEn: `New direct booking: ${source.guest_first_name} ${source.guest_last_name} · ${source.check_in} → ${source.check_out}`, link: `/pms/reservations/${firstBooking}` });
  if (source.coupon_code) await client.query(`UPDATE coupons SET usage_count=usage_count+1 WHERE owner_id=$1 AND upper(code)=upper($2)`, [ownerId, source.coupon_code]);
  await enqueueAvailability(client, ownerId, source.check_in, source.check_out, "direct_booking");
  await client.query(`UPDATE booking_sessions SET status='completed',fulfilled_booking_id=$3,updated_at=$1 WHERE id=$2`, [Date.now(), source.id, firstBooking]);
  return firstBooking!;
}
