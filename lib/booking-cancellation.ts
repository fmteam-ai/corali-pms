// Owner 02/01/2027: what «Η κράτησή μου» shows for a cancelled / no-show booking — the cancellation (date, who / where),
// what was paid, each refund (amount, date, completed / processing), a refund still owed, the card processing fee kept
// (owner rule: never refunded), any cancellation charge, and the final balance (0). Read only; from the real folio
// (payments / refunds), the Stripe refunds' own status and the history row the cancel path wrote.
import type { PoolClient } from "pg";
import { folioView } from "@/lib/folio-db";
import { refundDueView } from "@/lib/refund-due";
import { otaName } from "@/lib/booking-history-core";
import { cardFeeOf } from "../scripts/automation-core.mjs";
import { CANCEL_ACTIONS, bookingActive, cancellationSource, summarizeCancellation, type CancellationSummary } from "../scripts/booking-cancellation-core.mjs";

type Q = Pick<PoolClient, "query">;

/** The cancellation summary of a booking, or null while it is on (or not found). */
export async function cancellationView(q: Q, ownerId: string, bookingId: number): Promise<CancellationSummary | null> {
  const b = (await q.query(
    `SELECT id,status,cancelled_at,channel,external_channel,total_cents,balance_cents,check_in,check_out,folio_initialized_at,created_at,rate_policy,cancellation_days,refund_percent
       FROM bookings WHERE owner_id=$1 AND id=$2`, [ownerId, bookingId])).rows[0];
  if (!b || bookingActive(b.status)) return null;
  const [folio, refunds, audit] = await Promise.all([
    folioView(q, ownerId, { id: Number(b.id), total_cents: Number(b.total_cents), balance_cents: Number(b.balance_cents), check_in: String(b.check_in), check_out: String(b.check_out), folio_initialized_at: b.folio_initialized_at === null ? null : Number(b.folio_initialized_at), created_at: Number(b.created_at) }),
    q.query(`SELECT folio_entry_id,status FROM stripe_refunds WHERE owner_id=$1 AND booking_id=$2 AND folio_entry_id IS NOT NULL`, [ownerId, bookingId]),
    q.query(`SELECT action,after_json,created_at FROM reservation_audit WHERE owner_id=$1 AND booking_id=$2 AND action=ANY($3::text[]) ORDER BY created_at DESC,id DESC LIMIT 1`, [ownerId, bookingId, [...CANCEL_ACTIONS]]),
  ]);
  const status = new Map(refunds.rows.map((r) => [Number(r.folio_entry_id), String(r.status)]));
  const last = audit.rows[0];
  const source = last ? cancellationSource(last.action, last.after_json) : null;
  const due = b.status === "cancelled" ? refundDueView({ ...b, status: String(b.status), check_in: String(b.check_in) }, folio)?.dueCents ?? 0 : 0;
  return summarizeCancellation({
    status: b.status,
    cancelledAt: b.cancelled_at ?? last?.created_at ?? null,
    source,
    channel: source === "ota" ? otaName(b.external_channel || b.channel) : null,
    entries: folio.entries.map((e) => ({ entry_type: e.entry_type, amount_cents: e.amount_cents, created_at: e.created_at, refund_status: status.get(Number(e.id)) ?? null })),
    dueCents: due,
    cardFeeCents: cardFeeOf(folio.entries),
  });
}
