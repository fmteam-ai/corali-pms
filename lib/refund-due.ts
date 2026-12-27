// Refunds owed on cancelled reservations (next package 26/12/2026): the «Προς επιστροφή» figure of a reservation and the
// list «Ακυρωμένες με οφειλόμενη επιστροφή» (Reliability center, PMS home). Read only.
import type { PoolClient } from "pg";
import { impliedInitialPayment } from "@/lib/folio";
import { OTA_WORD_PG, otaBooking } from "@/lib/ota-booking";
import { daysWaiting, heldByMethod, refundDue, type RefundDue } from "@/lib/refund-due-core";
import { cardFeeLineSql, cardFeeOf } from "../scripts/automation-core.mjs";

type Q = Pick<PoolClient, "query">;

/** The hotel day (Europe/Athens) of a moment. */
export const hotelDayOf = (ms: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Athens" }).format(new Date(ms));

/** An OTA booking: money the channel collected («prior» at import, «ota» after a modification) was never in the hotel's hands. */
const otaHeld = (method: unknown) => ["prior", "ota"].includes(String(method ?? ""));

type BookingPolicy = { status: string; channel?: string | null; external_channel?: string | null; rate_policy?: string | null; cancellation_days?: number | string | null; refund_percent?: number | string | null; check_in: string; cancelled_at?: number | string | null; total_cents?: number | string | null };
const policyOf = (b: BookingPolicy, now: number) => ({
  status: String(b.status), ratePolicy: b.rate_policy ?? null, cancellationDays: b.cancellation_days === null || b.cancellation_days === undefined ? null : Number(b.cancellation_days),
  refundPercent: b.refund_percent === null || b.refund_percent === undefined || b.refund_percent === "" ? null : Number(b.refund_percent), checkIn: String(b.check_in),
  cancelledOn: hotelDayOf(b.cancelled_at ? Number(b.cancelled_at) : now),
  totalCents: b.total_cents === null || b.total_cents === undefined || b.total_cents === "" ? null : Number(b.total_cents),
});

export type RefundDueView = RefundDue & { paidCents: number; held: { method: string; cents: number }[]; stripeHeldCents: number };

/** «Προς επιστροφή» of one reservation from its folio view (lib/folio-db folioView): null when nothing applies. */
export function refundDueView(b: BookingPolicy, folio: { summary: { payments: number; refunds: number }; entries: { entry_type: string; amount_cents: number | string; payment_method?: string | null; payer?: string | null; created_at?: number | string; description?: string | null }[] }, now = Date.now()): RefundDueView | null {
  const ota = otaBooking(b);
  const entries = ota ? folio.entries.filter((e) => !otaHeld(e.payment_method)) : folio.entries;
  const sum = (type: string) => entries.filter((e) => e.entry_type === type).reduce((a, e) => a + Math.abs(Number(e.amount_cents)), 0);
  const payments = ota ? sum("payment") : folio.summary.payments, refunds = ota ? sum("refund") : folio.summary.refunds;
  if (b.status !== "cancelled" || !(payments > 0)) return null;
  // owner decision «Α» 27/12/2026: the card processing fee charged on a direct booking is not refunded
  const due = refundDue({ ...policyOf(b, now), paymentsCents: payments, refundsCents: refunds, cardFeeCents: ota ? 0 : cardFeeOf(folio.entries) });
  const held = heldByMethod(entries);
  return { ...due, paidCents: payments, held, stripeHeldCents: held.find((h) => h.method === "stripe")?.cents ?? 0 };
}

export type RefundDueRow = { id: number; reference: string; guestName: string; dueCents: number; cancelledAt: number | null; days: number; cardFeeCents: number };

/**
 * Cancelled reservations with money still owed back under the policy, longest waiting first. The policy's due is
 * filtered in SQL BEFORE the limit (what was paid — the folio's payments, or the payment taken at booking on a folio
 * never opened — times the refundable share, cancelled within the free-cancellation days, more than what was refunded),
 * so every reservation owed money is listed however many settled ones there are; the newest first if more than the
 * limit. refundDue (lib/refund-due-core) then decides exactly, as on the reservation page.
 */
export async function refundsDueList(q: Q, ownerId: string, now = Date.now()): Promise<RefundDueRow[]> {
  const r = await q.query(
    `SELECT * FROM (
       SELECT b.id,b.reference,b.guest_name,b.status,b.check_in,b.rate_policy,b.cancellation_days,b.refund_percent,b.cancelled_at,b.total_cents,b.balance_cents,b.folio_initialized_at,
              (COALESCE(b.external_channel,'')<>'' OR (COALESCE(b.channel,'') ~* $3 AND btrim(COALESCE(b.channel,'')) !~* '^direct$')) AS ota,
              (COALESCE(f.paid,0)-CASE WHEN (COALESCE(b.external_channel,'')<>'' OR (COALESCE(b.channel,'') ~* $3 AND btrim(COALESCE(b.channel,'')) !~* '^direct$')) THEN COALESCE(f.ota_paid,0) ELSE 0 END)::bigint AS paid,(COALESCE(f.refunded,0)-CASE WHEN (COALESCE(b.external_channel,'')<>'' OR (COALESCE(b.channel,'') ~* $3 AND btrim(COALESCE(b.channel,'')) !~* '^direct$')) THEN COALESCE(f.ota_refunded,0) ELSE 0 END)::bigint AS refunded,COALESCE(f.signed,0)::bigint AS signed,GREATEST(0,COALESCE(f.card_fee,0))::bigint AS card_fee,
              EXISTS(SELECT 1 FROM booking_nightly_rates n WHERE n.owner_id=b.owner_id AND n.booking_id=b.id) AS has_nights
         FROM bookings b
         LEFT JOIN (SELECT booking_id,sum(CASE WHEN entry_type='payment' THEN -amount_cents ELSE 0 END) AS paid,sum(CASE WHEN entry_type='refund' THEN amount_cents ELSE 0 END) AS refunded,sum(amount_cents) AS signed,
                             sum(CASE WHEN entry_type='payment' AND payment_method IN ('prior','ota') THEN -amount_cents ELSE 0 END) AS ota_paid,sum(${cardFeeLineSql("fe")}) AS card_fee,sum(CASE WHEN entry_type='refund' AND payment_method IN ('prior','ota') THEN amount_cents ELSE 0 END) AS ota_refunded
                      FROM folio_entries fe WHERE owner_id=$1 GROUP BY booking_id) f ON f.booking_id=b.id
        WHERE b.owner_id=$1 AND b.status='cancelled' AND COALESCE(b.rate_policy,'')<>'non_refundable' AND COALESCE(b.refund_percent,100)>0
          -- check_in is TEXT: compared as text (YYYY-MM-DD sorts as a date), never cast — one malformed or impossible
          -- value must not fail the whole list; only a plain YYYY-MM-DD reaches refundDue below (an impossible day such as
          -- 02-30 is caught there, row by row)
          AND b.check_in ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$'
          AND to_char((to_timestamp(COALESCE(NULLIF(b.cancelled_at,0),$2)/1000.0) AT TIME ZONE 'Europe/Athens')::date+GREATEST(0,COALESCE(b.cancellation_days,0))::int,'YYYY-MM-DD') <= left(b.check_in,10)
     ) x
     WHERE round((x.paid+CASE WHEN NOT x.ota AND x.folio_initialized_at IS NULL AND NOT x.has_nights THEN GREATEST(0,x.total_cents+x.signed-x.balance_cents) ELSE 0 END)*LEAST(100,COALESCE(x.refund_percent,100))/100.0)>x.refunded
     ORDER BY x.cancelled_at DESC NULLS FIRST,x.id DESC LIMIT 300`,
    [ownerId, now, OTA_WORD_PG],
  );
  const rows: RefundDueRow[] = [];
  for (const b of r.rows) {
    // a reservation whose folio was never opened: the payment taken at booking, as the folio view shows it
    const implied = !b.ota && !b.folio_initialized_at && !b.has_nights ? impliedInitialPayment(Number(b.total_cents), Number(b.balance_cents), [Number(b.signed)]) : 0;
    // one reservation whose dates cannot be worked out (an impossible day) is left out, never the whole list
    let due: ReturnType<typeof refundDue>;
    try { due = refundDue({ ...policyOf(b as BookingPolicy, now), paymentsCents: Number(b.paid) + implied, refundsCents: Number(b.refunded), cardFeeCents: b.ota ? 0 : Number(b.card_fee) }); } catch { continue; }
    if (due.dueCents > 0) rows.push({ id: Number(b.id), reference: String(b.reference), guestName: String(b.guest_name ?? ""), dueCents: due.dueCents, cancelledAt: b.cancelled_at ? Number(b.cancelled_at) : null, days: b.cancelled_at ? daysWaiting(Number(b.cancelled_at), now) : 0, cardFeeCents: due.cardFeeCents });
  }
  return rows.sort((a, b) => b.days - a.days || a.id - b.id);
}
