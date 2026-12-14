// One definition of "a payment for this booking is on its way", shared by the PMS card charge, the folio, the guest's
// balance link, automatic collection and automatic cancellation; plus the overpayment check for card payments.
//
// In progress:
//  - a balance link with a Stripe page (`checkout_pending`) until its `checkout_expires_at` + CHECKOUT_GRACE_MS. A page
//    that Stripe reports completed but still unpaid (bank debit on its way) has `checkout_expires_at` pushed out by
//    ASYNC_CHECKOUT_MS (lib/balance-webhook holdBalanceCheckout); a page past that and never paid is released, so a
//    missed `checkout.session.expired` webhook never blocks charging or cancellation for longer;
//  - a Stripe card payment still `processing` at the bank (PMS charge or automatic charge);
//  - a card charge whose result is unknown: a `pending` operation, either a PMS charge (`pmsop_…`, lib/pms-card-charge)
//    or an automatic balance charge (`autoop_…`, scripts/balance-collection-db), until it is resolved (succeeded,
//    processing, failed, abandoned or unknown) — never for a fixed time, so a charge Stripe made but whose answer was lost
//    can never be repeated by another path. It always ends: the hourly run looks every pending operation up at Stripe
//    and records it, abandons it when provably never made, or marks it `unknown` after 23 hours (notice to staff and an
//    `unknown` collection attempt that stops automatic retries; staff can still charge or send a link).

export const CHECKOUT_GRACE_MS = 2 * 3600_000;
export const ASYNC_CHECKOUT_MS = 15 * 86_400_000;
// Looking an operation up at Stripe (list by customer, matched on metadata.pms_operation): from an hour before the
// operation was written (server and Stripe clocks may differ), at most this many pages of 100; "provably never made"
// only when every page was read.
export const STRIPE_LOOKUP_SKEW_S = 3600;
export const STRIPE_LOOKUP_MAX_PAGES = 5;

const checkoutSql = (owner, booking, now) => `pl.owner_id=${owner} AND pl.booking_id=${booking} AND pl.status='checkout_pending' AND pl.checkout_expires_at IS NOT NULL AND pl.checkout_expires_at>${now}::bigint-${CHECKOUT_GRACE_MS}`;
const cardSql = (owner, booking) => `pt.owner_id=${owner} AND pt.booking_id=${booking} AND pt.provider='stripe' AND pt.kind='payment' AND (pt.status='processing' OR (pt.status='pending' AND (pt.provider_reference LIKE 'pmsop\\_%' OR pt.provider_reference LIKE 'autoop\\_%')))`;

/** SQL boolean expression; `owner`, `booking` and `now` are SQL expressions (placeholders or columns). */
export function paymentInProgressSql({ owner, booking, now, checkout = true, card = true }) {
  const parts = [];
  if (checkout) parts.push(`EXISTS (SELECT 1 FROM balance_payment_links pl WHERE ${checkoutSql(owner, booking, now)})`);
  if (card) parts.push(`EXISTS (SELECT 1 FROM payment_transactions pt WHERE ${cardSql(owner, booking)})`);
  return parts.length ? `(${parts.join(" OR ")})` : "false";
}

/**
 * The payments on their way, for a warning to staff: `link` (balance page open or awaiting the bank) and `card` (card
 * charge processing or with an unknown result), each with its amount in cents.
 */
export async function paymentsInProgress(client, owner, bookingId, now = Date.now()) {
  const r = await client.query(
    `SELECT 'link' AS kind,COALESCE(pl.amount_cents,0) AS amount_cents FROM balance_payment_links pl WHERE ${checkoutSql("$1", "$2", "$3")}
     UNION ALL SELECT 'card' AS kind,pt.amount_cents FROM payment_transactions pt WHERE ${cardSql("$1", "$2")}`,
    [owner, bookingId, now],
  );
  return r.rows.map((x) => ({ kind: String(x.kind), amountCents: Number(x.amount_cents) }));
}

/** Whether a payment for the booking is on its way (see above). */
export async function paymentInProgress(client, owner, bookingId, now = Date.now(), options = {}) {
  // (a card charge on its way does not depend on the time: `now` is only bound when open pages are checked)
  const params = options.checkout === false ? [owner, bookingId] : [owner, bookingId, now];
  const r = await client.query(`SELECT ${paymentInProgressSql({ owner: "$1", booking: "$2", now: "$3", ...options })} AS busy`, params);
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

/**
 * Staff resolved a card charge whose result was `unknown` (checked Stripe): its operation (`pmsop_…` / `autoop_…`) and
 * its `unknown` collection attempt become `reviewed`, a terminal state that no longer holds the automatic collection
 * (balance-collection-core attemptAllowed) or the automatic cancellation (balance-collection-db cancelVerdict). Done when
 * staff press «Keep the booking» (clear_deadline) and when the balance is paid to zero (lib/folio-db recalcBooking and
 * its mirror in balance-collection-db: same statements). Returns how many operations were marked.
 */
export const REVIEW_UNKNOWN_OPERATIONS_SQL = [
  `UPDATE payment_transactions SET status='reviewed' WHERE owner_id=$1 AND booking_id=$2 AND provider='stripe' AND kind='payment' AND status='unknown' AND (provider_reference LIKE 'pmsop\\_%' OR provider_reference LIKE 'autoop\\_%')`,
  `UPDATE balance_collection_attempts SET status='reviewed' WHERE owner_id=$1 AND booking_id=$2 AND status='unknown'`,
];
export async function reviewUnknownOperations(client, owner, bookingId) {
  const r = await client.query(REVIEW_UNKNOWN_OPERATIONS_SQL[0], [owner, bookingId]);
  await client.query(REVIEW_UNKNOWN_OPERATIONS_SQL[1], [owner, bookingId]);
  return r.rowCount ?? 0;
}
