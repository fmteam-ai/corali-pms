// Refunds owed on cancelled reservations (next package 26/12/2026): the «Προς επιστροφή» figure of a reservation and the
// list «Ακυρωμένες με οφειλόμενη επιστροφή» (Reliability center, PMS home). Read only.
import type { PoolClient } from "pg";
import { impliedInitialPayment } from "@/lib/folio";
import { daysWaiting, heldByMethod, refundDue, type RefundDue } from "@/lib/refund-due-core";

type Q = Pick<PoolClient, "query">;

/** The hotel day (Europe/Athens) of a moment. */
export const hotelDayOf = (ms: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Athens" }).format(new Date(ms));

type BookingPolicy = { status: string; rate_policy?: string | null; cancellation_days?: number | string | null; refund_percent?: number | string | null; check_in: string; cancelled_at?: number | string | null };
const policyOf = (b: BookingPolicy, now: number) => ({
  status: String(b.status), ratePolicy: b.rate_policy ?? null, cancellationDays: b.cancellation_days === null || b.cancellation_days === undefined ? null : Number(b.cancellation_days),
  refundPercent: b.refund_percent === null || b.refund_percent === undefined || b.refund_percent === "" ? null : Number(b.refund_percent), checkIn: String(b.check_in),
  cancelledOn: hotelDayOf(b.cancelled_at ? Number(b.cancelled_at) : now),
});

export type RefundDueView = RefundDue & { paidCents: number; held: { method: string; cents: number }[]; stripeHeldCents: number };

/** «Προς επιστροφή» of one reservation from its folio view (lib/folio-db folioView): null when nothing applies. */
export function refundDueView(b: BookingPolicy, folio: { summary: { payments: number; refunds: number }; entries: { entry_type: string; amount_cents: number | string; payment_method?: string | null; payer?: string | null; created_at?: number | string }[] }, now = Date.now()): RefundDueView | null {
  if (b.status !== "cancelled" || !(folio.summary.payments > 0)) return null;
  const due = refundDue({ ...policyOf(b, now), paymentsCents: folio.summary.payments, refundsCents: folio.summary.refunds });
  const held = heldByMethod(folio.entries);
  return { ...due, paidCents: folio.summary.payments, held, stripeHeldCents: held.find((h) => h.method === "stripe")?.cents ?? 0 };
}

export type RefundDueRow = { id: number; reference: string; guestName: string; dueCents: number; cancelledAt: number | null; days: number };

/** Cancelled reservations with money still owed back under the policy, longest waiting first. */
export async function refundsDueList(q: Q, ownerId: string, now = Date.now()): Promise<RefundDueRow[]> {
  const r = await q.query(
    `SELECT b.id,b.reference,b.guest_name,b.status,b.check_in,b.rate_policy,b.cancellation_days,b.refund_percent,b.cancelled_at,b.total_cents,b.balance_cents,b.folio_initialized_at,
            COALESCE(f.paid,0)::bigint AS paid,COALESCE(f.refunded,0)::bigint AS refunded,COALESCE(f.signed,0)::bigint AS signed,
            EXISTS(SELECT 1 FROM booking_nightly_rates n WHERE n.owner_id=b.owner_id AND n.booking_id=b.id) AS has_nights
       FROM bookings b
       LEFT JOIN (SELECT booking_id,sum(CASE WHEN entry_type='payment' THEN -amount_cents ELSE 0 END) AS paid,sum(CASE WHEN entry_type='refund' THEN amount_cents ELSE 0 END) AS refunded,sum(amount_cents) AS signed
                    FROM folio_entries WHERE owner_id=$1 GROUP BY booking_id) f ON f.booking_id=b.id
      WHERE b.owner_id=$1 AND b.status='cancelled' AND (COALESCE(f.paid,0)>0 OR (b.folio_initialized_at IS NULL AND b.total_cents>b.balance_cents))
      ORDER BY b.cancelled_at NULLS LAST,b.id LIMIT 300`,
    [ownerId],
  );
  const rows: RefundDueRow[] = [];
  for (const b of r.rows) {
    // a reservation whose folio was never opened: the payment taken at booking, as the folio view shows it
    const implied = !b.folio_initialized_at && !b.has_nights ? impliedInitialPayment(Number(b.total_cents), Number(b.balance_cents), [Number(b.signed)]) : 0;
    const due = refundDue({ ...policyOf(b as BookingPolicy, now), paymentsCents: Number(b.paid) + implied, refundsCents: Number(b.refunded) });
    if (due.dueCents > 0) rows.push({ id: Number(b.id), reference: String(b.reference), guestName: String(b.guest_name ?? ""), dueCents: due.dueCents, cancelledAt: b.cancelled_at ? Number(b.cancelled_at) : null, days: b.cancelled_at ? daysWaiting(Number(b.cancelled_at), now) : 0 });
  }
  return rows.sort((a, b) => b.days - a.days || a.id - b.id);
}
