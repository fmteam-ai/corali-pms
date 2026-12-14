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
//    `unknown` collection attempt). An `unknown` charge is not «in progress» but blocks every automatic step of its
//    booking until resolved (UNKNOWN_CHARGE_NOTICE below).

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
 * Card charges whose result is `unknown` (a `pmsop_…` / `autoop_…` operation Stripe could not tell about after 23 hours:
 * the card may or may not have been charged). Never resolved silently — neither «Keep the booking» nor a balance paid to
 * zero touches them. While one is unresolved the booking is never charged automatically (its `unknown` collection
 * attempt, balance-collection-core attemptAllowed, and balance-collection-db beginAutoCharge), never gets a new payment
 * request (openPaymentRequest), no balance link and no guest checkout (unknownChargeHold / unknownCardCharges: the
 * guest's «Pay» on pay-balance, the automatic «balance» reminder, a guest date change — the guest sees a neutral «being
 * checked by reception» message, staff one notice), and is never cancelled automatically (cancelVerdict). A staff
 * «Χρέωση» from the PMS asks for confirmation first (stripe-panel). It ends only:
 *  - by the hourly run, which looks it up at Stripe again (scripts/balance-collection-db resolveCardOperation): found →
 *    recorded; provably absent (every page read) and older than PMS_ABANDON_AFTER_MS → closed;
 *  - by staff in the PMS (lib/unknown-card-charge): «Η χρέωση έγινε — καταχώρηση» with the Stripe payment id (verified at
 *    Stripe: succeeded, EUR, not refunded or disputed — recorded), or «Δεν έγινε χρέωση» (only when a fresh lookup finds
 *    no matching charge, or with a typed confirmation when Stripe cannot tell or shows only a refunded charge).
 */
export const UNKNOWN_CHARGE_NOTICE = {
  el: "Άγνωστη χρέωση κάρτας — ελέγξτε το Stripe και επιλέξτε «Η χρέωση έγινε» ή «Δεν έγινε χρέωση»",
  en: "Unknown card charge — check Stripe and choose «Charge made» or «No charge»",
};
const unknownSql = (owner, booking) => `pt.owner_id=${owner} AND pt.booking_id=${booking} AND pt.provider='stripe' AND pt.kind='payment' AND pt.status='unknown' AND (pt.provider_reference LIKE 'pmsop\\_%' OR pt.provider_reference LIKE 'autoop\\_%')`;

/** The booking's unresolved `unknown` card charges, newest first. */
export async function unknownCardCharges(client, owner, bookingId) {
  const r = await client.query(`SELECT pt.id,pt.provider_reference,pt.amount_cents,pt.created_at FROM payment_transactions pt WHERE ${unknownSql("$1", "$2")} ORDER BY pt.id DESC`, [owner, bookingId]);
  return r.rows.map((x) => ({ id: Number(x.id), reference: String(x.provider_reference), amountCents: Number(x.amount_cents), createdAt: Number(x.created_at) }));
}

/**
 * A PaymentIntent found for a card charge that must NOT be recorded as a payment: "refunded" (its charge refunded in part
 * or in full, or disputed — needs `latest_charge` expanded), "currency" (not the hotel's EUR); null when it can be.
 * Used by staff confirmation (lib/unknown-card-charge) and by the run (balance-collection-db resolveCardOperation).
 */
export function intentMoneyProblem(intent) {
  const charge = intent?.latest_charge;
  if (charge && typeof charge === "object" && (charge.refunded || Number(charge.amount_refunded ?? 0) > 0 || charge.disputed)) return "refunded";
  if (intent?.currency && String(intent.currency).toLowerCase() !== "eur") return "currency";
  return null;
}

/** «Άγνωστη χρέωση κάρτας — ελέγξτε το Stripe…»: once per unknown charge, whichever path asks (stable key in the link's fragment). */
export async function unknownChargeNotice(client, owner, bookingId, reference, op, now = Date.now()) {
  const link = `/pms/reservations/${bookingId}#unknown-charge-${op.id}`;
  const seen = await client.query(`SELECT 1 FROM pms_notifications WHERE owner_id=$1 AND link=$2 LIMIT 1`, [owner, link]);
  if (seen.rowCount) return false;
  await client.query(`INSERT INTO pms_notifications(owner_id,kind,title_el,title_en,link,created_at) VALUES($1,'payment',$2,$3,$4,$5)`, [owner, `${UNKNOWN_CHARGE_NOTICE.el} · ${euro(op.amountCents)} · ${reference} · δεν στάλθηκε σύνδεσμος πληρωμής`.slice(0, 300), `${UNKNOWN_CHARGE_NOTICE.en} · ${euro(op.amountCents)} · ${reference} · no payment link sent`.slice(0, 300), link, now]);
  return true;
}

/**
 * Before a balance payment link or a Stripe page for the balance is made or offered (guest's «Pay», the automatic
 * «balance» reminder, a guest date change, a payment request): the booking's newest unresolved `unknown` card charge,
 * after telling staff once per charge (unknownChargeNotice) — the caller then offers no way to pay; null = go on.
 * Call it in the transaction that would make the link (the notice is written there).
 */
export async function unknownChargeHold(client, owner, bookingId, now = Date.now()) {
  const [op] = await unknownCardCharges(client, owner, bookingId);
  if (!op) return null;
  const b = (await client.query(`SELECT reference FROM bookings WHERE owner_id=$1 AND id=$2`, [owner, bookingId])).rows[0];
  await unknownChargeNotice(client, owner, bookingId, String(b?.reference ?? ""), op, now);
  return op;
}

/**
 * An `unknown` card charge was resolved (found and recorded, provably absent, or decided by staff): its `unknown`
 * collection attempt becomes `reviewed` (no longer holds automatic collection). `reference` is the operation's
 * `pmsop_…` / `autoop_…` reference (the attempt carries it).
 */
export async function closeUnknownAttempt(client, owner, bookingId, reference) {
  await client.query(`UPDATE balance_collection_attempts SET status='reviewed' WHERE owner_id=$1 AND booking_id=$2 AND status='unknown' AND provider_reference=$3`, [owner, bookingId, reference]);
}
