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
 * A money hold: a Stripe card payment row of the booking whose result is `unknown` — whatever its reference: a
 * `pmsop_…` / `autoop_…` operation Stripe could not tell about after 23 hours (the card may or may not have been
 * charged), or a PaymentIntent (`pi_…`) found succeeded but refunded (in part or whole), disputed (dispute still open),
 * in another currency, or captured / paid but not verifiable at Stripe (`unverified`: a capture whose follow-up read
 * failed, a webhook PaymentIntent Stripe refuses to return) — a PMS / automatic charge, a capture, a balance-link
 * payment, a booking deposit: holdIntent / holdProblemOperation. Never counted as paid, never resolved silently — neither
 * «Keep the booking» nor a balance paid to zero touches it.
 * A hold is per stay: a multi-room online booking (one reservation per room, same `booking_session_id`) is held as a
 * whole — a hold on any of its reservations (the deposit row sits on the first) holds every sibling (sameStaySql).
 * While one is unresolved the booking is never charged automatically (its `unknown` collection attempt,
 * balance-collection-core attemptAllowed, and balance-collection-db beginAutoCharge), never gets a new payment request
 * (openPaymentRequest), no balance link and no guest checkout (moneyHeld / unknownChargeHold: the guest's «Pay» on
 * pay-balance, the automatic «balance» reminder, a guest date change — the guest sees a neutral «being checked by
 * reception» message, staff one notice), and is never cancelled automatically (cancelVerdict). A staff «Χρέωση» from
 * the PMS asks for confirmation first (stripe-panel; enforced by the server: lib/pms-card-charge
 * `CONFIRM_UNKNOWN_CHARGE`). It ends only:
 *  - by the hourly run, which looks it up at Stripe again (scripts/balance-collection-db resolveCardOperation): an
 *    operation by list (found → recorded; provably absent, every page read, and older than PMS_ABANDON_AFTER_MS →
 *    closed), a PaymentIntent by retrieve (clean and succeeded → recorded — a dispute the hotel won counts as clean; a
 *    multi-room deposit is left to staff, who record it split per room; canceled / failed → closed; still refunded or
 *    disputed → stays, staff told once per reason);
 *  - by staff in the PMS (lib/unknown-card-charge): «Η χρέωση έγινε — καταχώρηση» (verified at Stripe: succeeded, EUR,
 *    no open dispute, not fully refunded nor a lost dispute — recorded; partly refunded — the net kept recorded after
 *    staff confirm it; a multi-room deposit — split per room as at booking; a row that is a PaymentIntent needs no typed
 *    id), or «Δεν έγινε χρέωση» (when a fresh lookup finds no matching charge, or only a fully refunded one / a lost
 *    dispute; with a typed confirmation when Stripe cannot tell or shows only an open dispute / other-currency charge).
 * Disputes (intentMoneyProblem, with the dispute's status read by withDisputeStatus): open → `disputed` (held, «Η χρέωση
 * έγινε» refused with PI_DISPUTED); won → recordable like a clean payment; lost → like a full refund.
 * A `dispute_hold` collection attempt (a disputed payment of the booking was resolved by staff, or came in through a
 * balance link) also stops automatic charging, payment links, payment requests and automatic cancellation (moneyHeld /
 * unknownChargeHold / cancelVerdict) until staff lift it («Άρση», lib/unknown-card-charge releaseDisputeHold); a staff
 * «Χρέωση» meanwhile asks for confirmation first (`CONFIRM_DISPUTE_HOLD`).
 */
export const UNKNOWN_CHARGE_NOTICE = {
  el: "Άγνωστη χρέωση κάρτας — ελέγξτε το Stripe και επιλέξτε «Η χρέωση έγινε» ή «Δεν έγινε χρέωση»",
  en: "Unknown card charge — check Stripe and choose «Charge made» or «No charge»",
};
/**
 * The reservations of the booking's stay, as a SQL set: the booking itself and, for a multi-room online booking, every
 * reservation made from the same checkout session (bookings.booking_session_id). `owner` and `booking` are placeholders.
 */
export const sameStaySql = (owner, booking) => `(SELECT ${booking}::bigint UNION SELECT s.id FROM bookings me JOIN bookings s ON s.owner_id=me.owner_id AND s.booking_session_id=me.booking_session_id WHERE me.owner_id=${owner} AND me.id=${booking}::bigint AND me.booking_session_id IS NOT NULL)`;
const unknownSql = (owner, booking) => `pt.owner_id=${owner} AND pt.booking_id IN ${sameStaySql(owner, booking)} AND pt.provider='stripe' AND pt.kind='payment' AND pt.status='unknown'`;

/** The booking's ids of the same stay (sameStaySql), lowest first. */
export async function sameStayBookings(client, owner, bookingId) {
  const r = await client.query(`SELECT x.id FROM ${sameStaySql("$1", "$2")} AS x(id) ORDER BY x.id`, [owner, bookingId]);
  return r.rows.map((x) => Number(x.id));
}

/** The booking's money holds (unresolved `unknown` Stripe payments, any reference, on any reservation of its stay), newest first. */
export async function unknownCardCharges(client, owner, bookingId) {
  const r = await client.query(`SELECT pt.id,pt.booking_id,pt.provider_reference,pt.amount_cents,pt.created_at FROM payment_transactions pt WHERE ${unknownSql("$1", "$2")} ORDER BY pt.id DESC`, [owner, bookingId]);
  return r.rows.map((x) => ({ id: Number(x.id), bookingId: Number(x.booking_id), reference: String(x.provider_reference), amountCents: Number(x.amount_cents), createdAt: Number(x.created_at) }));
}

/** The booking's active `dispute_hold` (newest, on any reservation of its stay), or null. */
export async function disputeHold(client, owner, bookingId) {
  const r = await client.query(`SELECT id,booking_id,amount_cents,provider_reference,created_at FROM balance_collection_attempts WHERE owner_id=$1 AND booking_id IN ${sameStaySql("$1", "$2")} AND status='dispute_hold' ORDER BY id DESC LIMIT 1`, [owner, bookingId]);
  const x = r.rows[0];
  return x ? { id: Number(x.id), bookingId: Number(x.booking_id), amountCents: Number(x.amount_cents), reference: String(x.provider_reference ?? ""), createdAt: Number(x.created_at) } : null;
}

/** No way for the guest to pay (link, checkout, request): an unresolved money hold or an active dispute hold. */
export async function moneyHeld(client, owner, bookingId) {
  return (await unknownCardCharges(client, owner, bookingId)).length > 0 || Boolean(await disputeHold(client, owner, bookingId));
}

/** A row reference that is a Stripe PaymentIntent (looked up by retrieve, not by operation metadata). */
export const isIntentReference = (ref) => /^pi_[A-Za-z0-9_]{1,200}$/.test(String(ref ?? ""));
/** A row reference that is one of our card operations (looked up by list, on metadata.pms_operation). */
export const isOperationReference = (ref) => /^(pmsop|autoop)_/.test(String(ref ?? ""));

/** Dispute statuses that leave the money with the hotel (won, or an inquiry closed without a chargeback). */
export const DISPUTE_WON = ["won", "warning_closed"];
/** Dispute statuses still open (the money is with the card holder's bank until Stripe decides). */
export const DISPUTE_OPEN = ["warning_needs_response", "needs_response", "under_review", "warning_under_review"];

/**
 * A disputed charge's outcome from its dispute (attached by withDisputeStatus): `won` (DISPUTE_WON), `lost`, or `open`
 * (an open status, or the dispute could not be read — never assumed won).
 */
export function disputeOutcome(charge) {
  const d = charge?.dispute && typeof charge.dispute === "object" ? charge.dispute : null;
  const status = String(d?.status ?? "");
  return status === "lost" ? "lost" : DISPUTE_WON.includes(status) ? "won" : "open";
}

/**
 * The PaymentIntent with its disputed charge's newest dispute attached (`latest_charge.dispute = { id, status }`), read
 * with `listDisputes(chargeId, paymentIntentId)` (an array of Stripe disputes; Stripe's charge carries only `disputed`).
 * Unchanged when the charge is not disputed, already carries its dispute, or the disputes cannot be read (it then stays
 * an open dispute for intentMoneyProblem).
 */
export async function withDisputeStatus(intent, listDisputes) {
  const charge = intent?.latest_charge && typeof intent.latest_charge === "object" ? intent.latest_charge : null;
  if (!charge?.disputed || (charge.dispute && typeof charge.dispute === "object") || typeof listDisputes !== "function") return intent;
  const disputes = await Promise.resolve().then(() => listDisputes(String(charge.id ?? ""), String(intent.id ?? ""))).catch(() => null);
  if (!Array.isArray(disputes) || !disputes.length) return intent;
  const newest = [...disputes].sort((a, b) => Number(b?.created ?? 0) - Number(a?.created ?? 0))[0];
  return { ...intent, latest_charge: { ...charge, dispute: { id: String(newest?.id ?? ""), status: String(newest?.status ?? "") } } };
}

/**
 * A PaymentIntent found for a card charge that must NOT be recorded as it stands, and why (`latest_charge` must be
 * expanded; its dispute attached by withDisputeStatus): `{ reason: "disputed" }` (a dispute still open, or not
 * readable); `{ reason: "currency" }` (not the hotel's EUR); `{ reason: "refunded", refundedCents }` (refunded in full,
 * or a dispute the hotel lost: `disputeLost`); `{ reason: "partial_refund", keptCents, refundedCents }` (refunded in
 * part — the hotel kept `keptCents` = amount_received − amount_refunded); `{ reason: "unverified" }` (a marker
 * `{ id, unverified: true }` for a payment Stripe took but that could not be read back); null when it can be recorded as
 * it is (a dispute the hotel won included).
 * Staff (lib/unknown-card-charge) record a partial refund's net kept after confirming it, and refuse a disputed or fully
 * refunded one; every other path never records any of them: the payment becomes a money hold (holdIntent /
 * holdProblemOperation) — staff resolve it.
 */
export function intentMoneyProblem(intent) {
  if (intent?.unverified) return { reason: "unverified" };
  const charge = intent?.latest_charge && typeof intent.latest_charge === "object" ? intent.latest_charge : null;
  if (charge?.disputed) {
    const outcome = disputeOutcome(charge);
    if (outcome === "lost") return { reason: "refunded", refundedCents: Number(intent?.amount_received ?? charge.amount ?? 0), disputeLost: true };
    if (outcome === "open") return { reason: "disputed" };
  }
  if (intent?.currency && String(intent.currency).toLowerCase() !== "eur") return { reason: "currency" };
  const refundedCents = Number(charge?.amount_refunded ?? 0);
  if (charge && (charge.refunded || refundedCents > 0)) {
    const keptCents = Number(intent.amount_received ?? 0) - refundedCents;
    return charge.refunded || keptCents <= 0 ? { reason: "refunded", refundedCents } : { reason: "partial_refund", keptCents, refundedCents };
  }
  return null;
}

/** Why a found PaymentIntent is not recorded (intentMoneyProblem), for a notice to staff (same steps as stp.err.PI_DISPUTED). */
export function moneyProblemText(problem, intent) {
  const cur = String(intent?.currency ?? "").toUpperCase();
  switch (problem?.reason) {
    case "partial_refund": return { el: `βρέθηκε με μερική επιστροφή χρημάτων (κρατήθηκε ${euro(problem.keptCents)}, επιστροφή ${euro(problem.refundedCents)}) — με «Η χρέωση έγινε» καταχωρείται το ποσό που κρατήθηκε`, en: `was found partly refunded (kept ${euro(problem.keptCents)}, refunded ${euro(problem.refundedCents)}) — «Charge made» records the amount kept` };
    case "refunded": return problem.disputeLost
      ? { el: `βρέθηκε με χαμένη αμφισβήτηση (τα χρήματα επέστρεψαν στον κάτοχο της κάρτας) — «Δεν έγινε χρέωση» χωρίς πληκτρολόγηση`, en: `was found with a lost dispute (the money went back to the card holder) — «No charge» without typing` }
      : { el: `βρέθηκε με πλήρη επιστροφή χρημάτων (${euro(problem.refundedCents)}) — «Δεν έγινε χρέωση» χωρίς πληκτρολόγηση`, en: `was found fully refunded (${euro(problem.refundedCents)}) — «No charge» without typing` };
    case "disputed": return { el: "βρέθηκε σε ανοιχτή αμφισβήτηση (dispute) — όταν κλείσει: κερδισμένη → «Η χρέωση έγινε», χαμένη → «Δεν έγινε χρέωση»", en: "was found with an open dispute — once it closes: won → «Charge made», lost → «No charge»" };
    case "unverified": return { el: "έγινε στο Stripe αλλά δεν μπόρεσε να επαληθευτεί (το Stripe δεν απάντησε) — ελέγχεται ξανά σε κάθε ωριαία εκτέλεση", en: "was made at Stripe but could not be verified (Stripe did not answer) — checked again on every hourly run" };
    default: return { el: `βρέθηκε σε άλλο νόμισμα (${cur})`, en: `was found in another currency (${cur})` };
  }
}

/** The money hold's `unknown` collection attempt (one per reference) and the staff notice, once per reason. */
async function holdTail(client, owner, x) {
  const open = await client.query(`SELECT 1 FROM balance_collection_attempts WHERE owner_id=$1 AND booking_id=$2 AND status='unknown' AND provider_reference=$3 LIMIT 1`, [owner, x.bookingId, x.reference]);
  if (!open.rowCount) await client.query(`INSERT INTO balance_collection_attempts(owner_id,booking_id,amount_cents,status,provider_reference,created_at) VALUES($1,$2,$3,'unknown',$4,$5)`, [owner, x.bookingId, Number(x.amountCents), x.reference, x.now]);
  const problem = intentMoneyProblem(x.intent);
  const link = `/pms/reservations/${x.bookingId}#refunded-charge-${x.rowId}-${problem?.reason ?? "other"}`;
  const seen = await client.query(`SELECT 1 FROM pms_notifications WHERE owner_id=$1 AND link=$2 LIMIT 1`, [owner, link]);
  if (seen.rowCount) return;
  const why = moneyProblemText(problem, x.intent);
  const what = x.what ?? { el: "η χρέωση κάρτας", en: "the card charge" };
  await client.query(`INSERT INTO pms_notifications(owner_id,kind,title_el,title_en,link,created_at) VALUES($1,'payment',$2,$3,$4,$5)`, [owner,
    `ΕΛΕΓΞΤΕ στο Stripe: ${what.el} ${euro(x.amountCents)} · ${x.bookingReference} (${x.intent?.id ?? ""}) ${why.el} — δεν καταχωρήθηκε αυτόματα · ${UNKNOWN_CHARGE_NOTICE.el}`.slice(0, 300),
    `CHECK in Stripe: ${what.en} ${euro(x.amountCents)} · ${x.bookingReference} (${x.intent?.id ?? ""}) ${why.en} — not recorded automatically · ${UNKNOWN_CHARGE_NOTICE.en}`.slice(0, 300), link, x.now]);
}

const HOLDABLE = ["authorized", "pending", "processing", "unknown"];
/**
 * A succeeded PaymentIntent that must not be recorded (intentMoneyProblem) and has no open operation row of ours (a
 * capture, a balance-link payment, a booking deposit, a replayed charge): it becomes a money hold — its row (by the
 * PaymentIntent id, made here if missing, or an `authorized` / pending / processing one) `unknown` with the PaymentIntent's
 * amount, an `unknown` collection attempt, staff told once per reason. A row already settled (succeeded, reviewed…) is
 * left alone (`settled`). Call it in a transaction; `x`: { bookingId, bookingReference, intent, amountCents?, now?,
 * what? } (`what`: the payment named in the notice).
 */
export async function holdIntent(client, owner, x) {
  const now = x.now ?? Date.now(), intent = x.intent, ref = String(intent?.id ?? "");
  const amount = Number(x.amountCents ?? intent?.amount_received ?? intent?.amount ?? 0);
  await client.query(`SELECT id FROM bookings WHERE owner_id=$1 AND id=$2 FOR UPDATE`, [owner, x.bookingId]);
  let row = (await client.query(`SELECT id,status,booking_id FROM payment_transactions WHERE provider='stripe' AND provider_reference=$1 FOR UPDATE`, [ref])).rows[0];
  if (row && (!HOLDABLE.includes(String(row.status)) || Number(row.booking_id) !== Number(x.bookingId))) return { kind: "settled", inserted: false };
  const inserted = !row;
  if (!row) row = (await client.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,currency,created_at) VALUES($1,$2,'stripe',$3,'payment','unknown',$4,'EUR',$5) RETURNING id`, [owner, x.bookingId, ref, amount, now])).rows[0];
  else if (row.status !== "unknown") await client.query(`UPDATE payment_transactions SET status='unknown',amount_cents=$2 WHERE id=$1`, [row.id, amount]);
  await holdTail(client, owner, { bookingId: x.bookingId, bookingReference: x.bookingReference, rowId: Number(row.id), reference: ref, amountCents: amount, intent, now, what: x.what });
  return { kind: "held", inserted, id: Number(row.id) };
}

const OPEN_OPERATION = ["pending", "unknown", "processing"];
/**
 * A found PaymentIntent that must not be recorded (intentMoneyProblem) for one of our open card rows (`row`: id,
 * booking_id, amount_cents, provider_reference, reference = the booking's): the row becomes — or stays — a money hold
 * (`unknown`), under the PaymentIntent's id (so staff resolution and the run's re-lookup retrieve that PaymentIntent,
 * whatever later happens to the booking's Stripe customer; the operation reference stays when the id is taken), with an
 * `unknown` collection attempt (a `processing` attempt of an automatic charge is superseded), staff told once per reason
 * (told again when the reason changes, e.g. refunded in part → disputed).
 * Shared by the run (balance-collection-db resolveCardOperation / settleProcessingIntent) and a staff press
 * (lib/pms-card-charge).
 */
export async function holdProblemOperation(client, owner, row, intent, now = Date.now()) {
  await client.query(`SELECT id FROM bookings WHERE owner_id=$1 AND id=$2 FOR UPDATE`, [owner, row.booking_id]);
  const op = (await client.query(`SELECT status,provider_reference FROM payment_transactions WHERE id=$1 AND owner_id=$2 FOR UPDATE`, [row.id, owner])).rows[0];
  if (!op || !OPEN_OPERATION.includes(op.status)) return { kind: "settled" };
  const before = String(op.provider_reference);
  const pi = String(intent?.id ?? "");
  let reference = before;
  if (isIntentReference(pi) && pi !== before && !(await client.query(`SELECT 1 FROM payment_transactions WHERE provider='stripe' AND provider_reference=$1 AND id<>$2`, [pi, row.id])).rowCount) reference = pi;
  if (op.status === "processing") await client.query(`UPDATE balance_collection_attempts SET status='reviewed' WHERE owner_id=$1 AND booking_id=$2 AND provider_reference=$3 AND status='processing'`, [owner, row.booking_id, before]);
  // an `unknown` operation's attempt follows it to the PaymentIntent's id (closed with it later)
  if (reference !== before) await client.query(`UPDATE balance_collection_attempts SET provider_reference=$4 WHERE owner_id=$1 AND booking_id=$2 AND provider_reference=$3 AND status='unknown'`, [owner, row.booking_id, before, reference]);
  await client.query(`UPDATE payment_transactions SET status='unknown',provider_reference=$2 WHERE id=$1`, [row.id, reference]);
  await holdTail(client, owner, { bookingId: Number(row.booking_id), bookingReference: row.reference, rowId: Number(row.id), reference, amountCents: Number(row.amount_cents), intent, now });
  return { kind: "refunded" };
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
 * «balance» reminder, a guest date change, a payment request): the booking's newest money hold (unresolved `unknown`
 * payment), else its active dispute hold (`dispute: true`), after telling staff once per hold — the caller then offers
 * no way to pay; null = go on. Call it in the transaction that would make the link (the notice is written there).
 */
export async function unknownChargeHold(client, owner, bookingId, now = Date.now()) {
  const [op] = await unknownCardCharges(client, owner, bookingId);
  const dispute = op ? null : await disputeHold(client, owner, bookingId);
  if (!op && !dispute) return null;
  const b = (await client.query(`SELECT reference FROM bookings WHERE owner_id=$1 AND id=$2`, [owner, bookingId])).rows[0];
  const reference = String(b?.reference ?? "");
  if (op) {
    await unknownChargeNotice(client, owner, bookingId, reference, op, now);
    return op;
  }
  const link = `/pms/reservations/${bookingId}#dispute-hold-link-${dispute.id}`;
  if (!(await client.query(`SELECT 1 FROM pms_notifications WHERE owner_id=$1 AND link=$2 LIMIT 1`, [owner, link])).rowCount) {
    await client.query(`INSERT INTO pms_notifications(owner_id,kind,title_el,title_en,link,created_at) VALUES($1,'payment',$2,$3,$4,$5)`, [owner, `${DISPUTE_HOLD_NOTICE.el} · ${reference} · δεν στάλθηκε σύνδεσμος πληρωμής`.slice(0, 300), `${DISPUTE_HOLD_NOTICE.en} · ${reference} · no payment link sent`.slice(0, 300), link, now]);
  }
  return { id: 0, reference: dispute.reference, amountCents: dispute.amountCents, createdAt: dispute.createdAt, dispute: true };
}

/** A disputed payment of the booking: automatic collection and payment links stop until staff press «Άρση». */
export const DISPUTE_HOLD_NOTICE = {
  el: "Αμφισβήτηση πληρωμής — η αυτόματη είσπραξη είναι σταματημένη (PMS → κράτηση → «Άρση» όταν τακτοποιηθεί)",
  en: "Payment dispute — automatic collection is stopped (PMS → booking → «Lift» once settled)",
};

/**
 * A money hold was resolved (found and recorded, provably absent, or decided by staff): its `unknown` collection
 * attempt becomes `reviewed` (no longer holds automatic collection). `reference` is the row's reference (the attempt
 * carries it).
 */
export async function closeUnknownAttempt(client, owner, bookingId, reference) {
  await client.query(`UPDATE balance_collection_attempts SET status='reviewed' WHERE owner_id=$1 AND booking_id=$2 AND status='unknown' AND provider_reference=$3`, [owner, bookingId, reference]);
}
