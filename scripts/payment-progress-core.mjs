// One definition of "a payment for this booking is on its way", shared by the PMS card charge, the folio, the guest's
// balance link, automatic collection and automatic cancellation; plus the overpayment check for card payments.
//
// In progress:
//  - a balance link with a Stripe page (`checkout_pending`) until its `checkout_expires_at` + CHECKOUT_GRACE_MS. A page
//    that Stripe reports completed but still unpaid (bank debit on its way) has `checkout_expires_at` pushed out by
//    ASYNC_CHECKOUT_MS (lib/balance-webhook holdBalanceCheckout); a page past that and never paid is released, so a
//    missed `checkout.session.expired` webhook never blocks charging or cancellation for longer;
//  - a Stripe card payment still `processing` at the bank (PMS charge or automatic charge);
//  - a PMS card charge whose result is unknown (`pending` operation `pmsop_…`) younger than PENDING_OPERATION_MS.

export const CHECKOUT_GRACE_MS = 2 * 3600_000;
export const ASYNC_CHECKOUT_MS = 15 * 86_400_000;
export const PENDING_OPERATION_MS = 24 * 3600_000;

/** SQL boolean expression; `owner`, `booking` and `now` are SQL expressions (placeholders or columns). */
export function paymentInProgressSql({ owner, booking, now, checkout = true, card = true }) {
  const parts = [];
  if (checkout) parts.push(`EXISTS (SELECT 1 FROM balance_payment_links pl WHERE pl.owner_id=${owner} AND pl.booking_id=${booking} AND pl.status='checkout_pending' AND pl.checkout_expires_at IS NOT NULL AND pl.checkout_expires_at>${now}::bigint-${CHECKOUT_GRACE_MS})`);
  if (card) parts.push(`EXISTS (SELECT 1 FROM payment_transactions pt WHERE pt.owner_id=${owner} AND pt.booking_id=${booking} AND pt.provider='stripe' AND pt.kind='payment' AND (pt.status='processing' OR (pt.status='pending' AND pt.provider_reference LIKE 'pmsop\\_%' AND pt.created_at>${now}::bigint-${PENDING_OPERATION_MS})))`);
  return parts.length ? `(${parts.join(" OR ")})` : "false";
}

/** Whether a payment for the booking is on its way (see above). */
export async function paymentInProgress(client, owner, bookingId, now = Date.now(), options = {}) {
  const r = await client.query(`SELECT ${paymentInProgressSql({ owner: "$1", booking: "$2", now: "$3", ...options })} AS busy`, [owner, bookingId, now]);
  return Boolean(r.rows[0]?.busy);
}

/** Stripe pages past their expiry + grace and never paid: the link is usable again (null bookingId = every booking). */
export async function releaseStaleCheckouts(client, owner, bookingId = null, now = Date.now()) {
  const r = await client.query(
    `UPDATE balance_payment_links SET status='active',checkout_url=NULL,checkout_expires_at=NULL WHERE owner_id=$1 AND ($2::bigint IS NULL OR booking_id=$2::bigint) AND status='checkout_pending' AND (checkout_expires_at IS NULL OR checkout_expires_at<=$3::bigint-${CHECKOUT_GRACE_MS}) RETURNING id`,
    [owner, bookingId, now],
  );
  return r.rowCount ?? 0;
}

const euro = (cents) => `€${(Number(cents) / 100).toFixed(2)}`;

/** Card payment larger than the balance owed just before it: the «ΕΛΕΓΞΤΕ … πιθανή επιστροφή» notification, else null. */
export function overpaymentNotice({ amount, balanceBefore, reference }) {
  const over = Number(amount) - Math.max(0, Number(balanceBefore));
  if (!(over > 0)) return null;
  return {
    titleEl: `ΕΛΕΓΞΤΕ: χρέωση κάρτας ${euro(amount)} · ${reference} — μεγαλύτερη από το υπόλοιπο · υπερπληρωμή ${euro(over)} · πιθανή επιστροφή`,
    titleEn: `CHECK: card charge ${euro(amount)} · ${reference} — more than the balance · overpaid ${euro(over)} · possible refund`,
  };
}
