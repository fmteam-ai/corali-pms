import type { PoolClient } from "pg";
import { fulfillBookingSession, type BookingSessionRow, type ConfirmedPayment } from "@/lib/booking-fulfillment";
import { assertStripeCheckoutMatches, type PaidCheckout } from "@/lib/stripe-fulfillment";
import { extendHoldForAsyncPayment, recordPaidWithoutRoom, releaseHold, roomsStillFree } from "@/lib/booking-session-lifecycle";
import { holdIntent } from "../scripts/payment-progress-core.mjs";

type Queryable = Pick<PoolClient, "query">;
type Tx = <T>(fn: (client: Queryable) => Promise<T>) => Promise<T>;

/** What a Stripe Checkout event means for a booking hold, decided by the route from the verified event. */
export type BookingCheckoutEvent =
  | { kind: "expired" | "failed"; sessionId: number }
  | { kind: "processing"; sessionId: number }
  // moneyProblem: the paid PaymentIntent (`intent`, latest charge expanded) was refunded / disputed by now
  // (payment-progress-core intentMoneyProblem): the booking is confirmed, the deposit is a money hold, never paid
  | { kind: "secured"; sessionId: number; session: PaidCheckout; secured: "paid" | "authorized" | "card_saved"; payment: ConfirmedPayment; authorization?: { ref: string; cents: number } | null; moneyProblem?: { reason: string } | null; intent?: unknown };

export type WebhookResult = { status: number; body: Record<string, unknown> };

/** States in which the hold ended without a booking; a secured payment for them is a late confirmation. */
const released = new Set(["payment_cancelled", "expired", "payment_failed", "payment_creation_failed"]);

/**
 * Apply one Stripe Checkout event to its booking hold. Every branch is idempotent (Stripe delivers events at least
 * once and out of order) and none can create a second booking or take a room held or booked by someone else.
 */
export async function applyBookingCheckoutEvent(tx: Tx, ownerId: string, event: BookingCheckoutEvent, now = Date.now()): Promise<WebhookResult> {
  if (event.kind === "expired" || event.kind === "failed") {
    const done = await tx((c) => releaseHold(c, ownerId, event.sessionId, event.kind === "expired" ? "expired" : "payment_failed", now));
    return { status: 200, body: { ok: true, released: done } };
  }
  if (event.kind === "processing") {
    const extended = await tx((c) => extendHoldForAsyncPayment(c, ownerId, event.sessionId, now));
    return { status: 200, body: { ok: true, pending: true, holdExtended: extended } };
  }
  if (event.kind !== "secured") return { status: 400, body: { ok: false, error: "UNKNOWN_EVENT" } };
  const ev = event;
  try {
    const outcome = await tx(async (client) => {
      const locked = await client.query(`SELECT * FROM booking_sessions WHERE id=$1 AND owner_id=$2 FOR UPDATE`, [ev.sessionId, ownerId]);
      const source = locked.rows[0] as (BookingSessionRow & { status: string; owner_id: string; token: string; payment_gateway: string; payable_cents: number | null }) | undefined;
      if (!source) throw new Error("NOT_FOUND");
      if (source.status === "completed" || source.status === "paid_no_room") return "duplicate" as const;
      if (released.has(source.status)) {
        // Late confirmation: honour it only when every room is still free, otherwise keep the money visible for a refund.
        if (!(await roomsStillFree(client, ownerId, source, now))) return "no_room" as const;
        await client.query(`UPDATE booking_sessions SET status='payment_pending',updated_at=$1 WHERE id=$2`, [now, source.id]);
        source.status = "payment_pending";
      }
      assertStripeCheckoutMatches(ev.session, { ...source, id: Number(source.id), payable_cents: source.payable_cents === null ? null : Number(source.payable_cents) }, ev.secured);
      const held = ev.secured === "paid" && Boolean(ev.moneyProblem);
      const first = await fulfillBookingSession(client, ownerId, source, held ? { ...ev.payment, status: "unknown" } : ev.payment);
      if (held) {
        const reference = String((await client.query(`SELECT reference FROM bookings WHERE owner_id=$1 AND id=$2`, [ownerId, first])).rows[0]?.reference ?? "");
        await holdIntent(client, ownerId, { bookingId: first, bookingReference: reference, intent: { ...(ev.intent as object), id: ev.payment.reference } as { id: string }, amountCents: ev.payment.amountCents, now, what: { el: "η προκαταβολή της κράτησης", en: "the booking deposit" } });
      }
      if (ev.authorization) await client.query(`UPDATE bookings SET stripe_authorization_ref=$1,stripe_authorized_cents=$2,stripe_authorized_at=$3 WHERE owner_id=$4 AND id=$5`, [ev.authorization.ref, ev.authorization.cents, now, ownerId, first]);
      return "booked" as const;
    });
    if (outcome === "no_room") return paidWithoutRoom(tx, ownerId, ev, now);
    return { status: 200, body: { ok: true, ...(outcome === "duplicate" ? { duplicate: true } : {}) } };
  } catch (e) {
    // A room taken by a booking or another hold since checkout: the transaction rolled back, no booking exists.
    if (e instanceof Error && e.message === "ROOM_UNAVAILABLE") return paidWithoutRoom(tx, ownerId, ev, now);
    console.error("stripe fulfillment failed", e);
    return { status: 409, body: { ok: false, error: "FULFILLMENT_FAILED" } };
  }
}

async function paidWithoutRoom(tx: Tx, ownerId: string, event: Extract<BookingCheckoutEvent, { kind: "secured" }>, now: number): Promise<WebhookResult> {
  const amount = event.secured === "authorized" ? event.authorization?.cents ?? 0 : event.payment.amountCents;
  await tx((c) => recordPaidWithoutRoom(c, ownerId, event.sessionId, { provider: event.payment.provider, reference: event.payment.reference, amountCents: amount }, now));
  // 200: the event is recorded and staff are alerted; a retry by Stripe must not change anything.
  return { status: 200, body: { ok: true, paidWithoutRoom: true } };
}
