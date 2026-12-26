// Database steps of automatic balance collection (run-balance-collection.mjs); each runs inside the caller's transaction.
import { createHash, randomUUID } from "node:crypto";
import { attemptAllowed, balanceChargeForm, deadlineExpired, deadlineLabel } from "./balance-collection-core.mjs";
import { guestMessaging } from "./automation-core.mjs";
import { queueHotelAlert } from "./hotel-alert-core.mjs";
import { AUTHORIZATION_OPEN_NOTICE, AUTHORIZATION_WHAT, CAPTURE_REREAD_AFTER_MS, authorizationVerdict, clearAuthorizationRef, forbiddenIntent, holdIntent, intentStillPayable, missingIntent, openAuthorization, releaseAuthorizationRow, restoreAuthorization, stripePermissionNotice, stripeReadForbidden } from "./payment-progress-core.mjs";
import { STRIPE_LOOKUP_MAX_PAGES, holdNotice, STRIPE_LOOKUP_SKEW_S, UNKNOWN_CHARGE_NOTICE, closeUnknownAttempt, disputeHold, overpaymentNotice, paymentInProgress, releaseStaleCheckouts, staleCheckouts, intentMoneyProblem, holdProblemOperation, isIntentReference, isOperationReference, sameStayBookings, unknownCardCharges, unknownChargeHold, unknownChargeNotice } from "./payment-progress-core.mjs";
import { folioTotals, revisionNights } from "./ota-modify-core.mjs";

const reasonsEl = { no_card: "δεν υπάρχει αποθηκευμένη κάρτα", card_declined: "η κάρτα απορρίφθηκε", insufficient_funds: "ανεπαρκές υπόλοιπο", expired_card: "η κάρτα έχει λήξει", authentication_required: "η τράπεζα ζήτησε επιβεβαίωση (3D Secure)", requires_action: "η τράπεζα ζήτησε επιβεβαίωση (3D Secure)", do_not_honor: "η τράπεζα αρνήθηκε τη χρέωση", lost_card: "δηλωμένη απώλεια κάρτας", stolen_card: "δηλωμένη κλοπή κάρτας" };
export const reasonEl = (code) => (reasonsEl[code] ? `${reasonsEl[code]} (${code})` : code);
const euro = (cents) => `€${(Number(cents) / 100).toFixed(2)}`;

async function notify(client, owner, bookingId, titleEl, titleEn, now = Date.now()) {
  await client.query(`INSERT INTO pms_notifications(owner_id,kind,title_el,title_en,link,created_at) VALUES($1,'payment',$2,$3,$4,$5)`, [owner, titleEl.slice(0, 300), titleEn.slice(0, 300), `/pms/reservations/${bookingId}`, now]);
}

/** Queue a guest message (email; WhatsApp if opted in) for the automation worker; returns how many channels were queued. */
export async function queueGuest(client, owner, booking, event, payload) {
  if (!guestMessaging(booking.channel)) return 0;
  const channels = [booking.guest_email ? "email" : null, Number(booking.whatsapp_opt_in) === 1 && booking.guest_phone ? "whatsapp" : null].filter(Boolean);
  const now = Date.now();
  for (const channel of channels) await client.query(`INSERT INTO message_deliveries(owner_id,booking_id,event_key,channel,scheduled_at,status,payload_json,created_at,updated_at) VALUES($1,$2,$3,$4,$5,'pending',$6,$5,$5) ON CONFLICT(owner_id,booking_id,event_key,channel) DO UPDATE SET status='pending',attempts=0,last_error=NULL,payload_json=$6,scheduled_at=$5,updated_at=$5`, [owner, booking.id, event, channel, now, JSON.stringify(payload)]);
  return channels.length;
}

/** Revoke every open link (unused or with a Stripe page open) of a booking; returns the Stripe pages to close after commit. */
export async function revokeOpenLinks(client, owner, bookingId, exceptId = 0) {
  const r = await client.query(`UPDATE balance_payment_links SET status='revoked' WHERE owner_id=$1 AND booking_id=$2 AND id<>$3 AND status IN ('active','checkout_pending') RETURNING checkout_session_id`, [owner, bookingId, exceptId]);
  return r.rows.map((x) => x.checkout_session_id).filter((id) => typeof id === "string" && id.length > 0);
}

/**
 * Charge failed or impossible: new payment link valid until `deadline`, alert to the hotel, booking marked with the
 * deadline. Returns null when nothing was done (already has a deadline, paid meanwhile, not confirmed).
 */
export async function openPaymentRequest(client, owner, booking, amount, reason, { tokenHash, tokenSealed, deadline, now = Date.now() }) {
  const locked = (await client.query(`SELECT balance_deadline_at,status,balance_cents FROM bookings WHERE owner_id=$1 AND id=$2 FOR UPDATE`, [owner, booking.id])).rows[0];
  if (!locked || locked.balance_deadline_at !== null || locked.status !== "confirmed" || !(Number(locked.balance_cents) > 0)) return null;
  // a money hold (card charge with an unknown result, a refunded / disputed payment) or a dispute hold: no link, no
  // deadline until it is resolved (hourly re-lookup or staff); staff are told once per hold
  if (await unknownChargeHold(client, owner, booking.id, now)) return null;
  const expire = await revokeOpenLinks(client, owner, booking.id);
  await client.query(`INSERT INTO balance_payment_links(owner_id,booking_id,token_hash,token_encrypted,status,expires_at,created_at) VALUES($1,$2,$3,$4,'active',$5,$6)`, [owner, booking.id, tokenHash, tokenSealed, deadline, now]);
  await client.query(`UPDATE bookings SET balance_deadline_at=$1,version=version+1 WHERE owner_id=$2 AND id=$3`, [deadline, owner, booking.id]);
  await client.query(`INSERT INTO balance_collection_attempts(owner_id,booking_id,amount_cents,status,error,created_at) VALUES($1,$2,$3,'payment_requested',$4,$5)`, [owner, booking.id, amount, reason, now]);
  await notify(client, owner, booking.id,
    `Αποτυχία χρέωσης υπολοίπου ${euro(amount)} · ${booking.reference} (${reasonEl(reason)}) · στάλθηκε σύνδεσμος πληρωμής, αυτόματη ακύρωση αν δεν εξοφληθεί έως ${deadlineLabel(deadline, "el")}`,
    `Balance charge failed ${euro(amount)} · ${booking.reference} (${reason}) · payment link sent, automatic cancellation if unpaid by ${deadlineLabel(deadline, "en")}`, now);
  const queued = await queueGuest(client, owner, booking, "payment_failed", { deadline, amountCents: amount });
  // owner 26/12/2026: the hotel's notification «payment problem» (one per payment request; SAVEPOINT inside)
  await queueHotelAlert(client, owner, { event: "payment_failed", bookingId: Number(booking.id), source: "system", actorLabel: "Αυτόματη χρέωση υπολοίπου", changeKey: `request:${deadline}`, details: { amountCents: amount, reason: `${reasonEl(reason)} · σύνδεσμος πληρωμής 48 ωρών ${queued > 0 ? "στάλθηκε στον επισκέπτη" : "ΔΕΝ στάλθηκε (επικοινωνήστε με τον επισκέπτη)"}` } });
  return { queued, expire };
}

// (one notice per unknown charge for every path: payment-progress-core unknownChargeNotice)
export { unknownChargeNotice };

/**
 * Whether a booking past its payment deadline is cancelled now (call with the transaction open):
 * "cancel"; "cleared" when nothing is owed any more (deadline removed, booking kept); "skip" when not due, or a payment
 * is on its way (payment-progress-core: Stripe page open or completed and awaiting the bank, card payment processing,
 * PMS card charge with an unknown result). A link paid for less than the balance keeps the deadline (lib/balance-webhook).
 * Also "skip" while the booking has any card charge whose result is `unknown` (payment-progress-core
 * UNKNOWN_CHARGE_NOTICE), whenever it was made: the card may in fact have been charged. Such a charge never lingers
 * silently — the hourly run looks it up again and staff resolve it in the PMS («Η χρέωση έγινε» / «Δεν έγινε χρέωση») —
 * so the cancellation simply waits for it. Staff are told once per deadline (cancelBlockedNotice).
 * Also "skip" while the stay has an open card hold (payment-progress-core openAuthorization): reception captures or
 * releases it; staff are told once per deadline too.
 * Also "skip" while the booking's stay has an active dispute hold (payment-progress-core disputeHold): a disputed
 * payment is with the card holder's bank, so the stay is never cancelled automatically for it until staff lift the hold
 * («Άρση»); staff are told once per deadline as well.
 */
export async function cancelVerdict(client, owner, bookingId, now = Date.now()) {
  const locked = (await client.query(`SELECT reference,status,balance_cents,balance_deadline_at FROM bookings WHERE owner_id=$1 AND id=$2 FOR UPDATE`, [owner, bookingId])).rows[0];
  if (!locked || locked.balance_deadline_at === null) return "skip";
  if (!(Number(locked.balance_cents) > 0)) {
    await client.query(`UPDATE bookings SET balance_deadline_at=NULL,version=version+1 WHERE owner_id=$1 AND id=$2`, [owner, bookingId]);
    return "cleared";
  }
  if (!deadlineExpired(locked, now)) return "skip";
  if (await paymentInProgress(client, owner, bookingId, now, { authorization: false })) return "skip";
  // an open card hold of the stay: reception captures or releases it (staff told once per deadline, as below)
  const authorization = await openAuthorization(client, owner, bookingId);
  if (authorization) {
    await cancelBlockedNotice(client, owner, bookingId, locked, authorization.amountCents, now, "authorization");
    return "skip";
  }
  const [unknown] = await unknownCardCharges(client, owner, bookingId);
  if (unknown) {
    await cancelBlockedNotice(client, owner, bookingId, locked, unknown.amountCents, now);
    return "skip";
  }
  const dispute = await disputeHold(client, owner, bookingId);
  if (dispute) {
    await cancelBlockedNotice(client, owner, bookingId, locked, dispute.amountCents, now, dispute.kind === "close_hold" ? "close" : "dispute");
    return "skip";
  }
  return "cancel";
}

/**
 * The automatic cancellation waits for staff (card charge with an unknown result, a dispute hold, or an open card hold of
 * the stay — `why`): one notice per deadline and reason.
 */
async function cancelBlockedNotice(client, owner, bookingId, b, amount, now, why = "unknown") {
  const deadline = Number(b.balance_deadline_at);
  const notice = { authorization: AUTHORIZATION_OPEN_NOTICE, dispute: holdNotice({ kind: "dispute_hold" }), close: holdNotice({ kind: "close_hold" }) }[why] ?? UNKNOWN_CHARGE_NOTICE;
  const titleEl = `${notice.el} · ${euro(amount)} · ${b.reference} · η αυτόματη ακύρωση (προθεσμία ${deadlineLabel(deadline, "el")}) σταμάτησε`;
  const titleEn = `${notice.en} · ${euro(amount)} · ${b.reference} · automatic cancellation (deadline ${deadlineLabel(deadline, "en")}) on hold`;
  // one per deadline: deduplicated on a stable key carried by the link (the fragment does not change the page), not on
  // the wording (another amount or a renamed reference would notify again)
  const link = `/pms/reservations/${bookingId}#cancel-hold-${why === "unknown" ? "" : `${why}-`}${deadline}`;
  const seen = await client.query(`SELECT 1 FROM pms_notifications WHERE owner_id=$1 AND link=$2 LIMIT 1`, [owner, link]);
  if (!seen.rowCount) await client.query(`INSERT INTO pms_notifications(owner_id,kind,title_el,title_en,link,created_at) VALUES($1,'payment',$2,$3,$4,$5)`, [owner, titleEl.slice(0, 300), titleEn.slice(0, 300), link, now]);
}

/** Deadlines of bookings that owe nothing any more (paid by any path) are removed; returns how many. */
export async function clearSettledDeadlines(client, owner) {
  return (await client.query(`UPDATE bookings SET balance_deadline_at=NULL,version=version+1 WHERE owner_id=$1 AND balance_deadline_at IS NOT NULL AND balance_cents<=0`, [owner])).rowCount;
}

// ---------------- Card payments on the ledger ----------------
// Every card payment the run records (automatic charge, PMS charge found pending or processing) is recorded exactly
// as lib/pms-card-charge records it when staff get Stripe's answer: the folio is set up the first time
// (lib/folio-db ensureFolio), the payment line is posted, total and balance are recomputed from the ledger (recalcBooking,
// same arithmetic: ota-modify-core folioTotals) and a payment above the balance owed is flagged for a refund.

const LEDGER_LOCK = `SELECT id,reference,total_cents,balance_cents,check_in,check_out,folio_initialized_at,created_at,status FROM bookings WHERE owner_id=$1 AND id=$2 FOR UPDATE`;

/** lib/folio-db ensureFolio: nightly rates from the booked total and the payment implied at booking, once. */
async function ensureLedger(client, owner, b, now) {
  if (b.folio_initialized_at) return;
  const existing = (await client.query(`SELECT amount_cents FROM folio_entries WHERE owner_id=$1 AND booking_id=$2`, [owner, b.id])).rows;
  const nightly = await client.query(`SELECT 1 FROM booking_nightly_rates WHERE owner_id=$1 AND booking_id=$2 LIMIT 1`, [owner, b.id]);
  if (!nightly.rowCount) {
    for (const night of revisionNights({ totalCents: Number(b.total_cents) }, String(b.check_in), String(b.check_out))) {
      await client.query(`INSERT INTO booking_nightly_rates(owner_id,booking_id,stay_date,amount_cents,original_cents,payer,updated_by,updated_at) VALUES($1,$2,$3,$4,$4,'guest','system',$5) ON CONFLICT DO NOTHING`, [owner, b.id, night.stay_date, night.amount_cents, now]);
    }
    const paid = Math.max(0, Math.trunc(Number(b.total_cents) + existing.reduce((sum, e) => sum + Number(e.amount_cents), 0) - Number(b.balance_cents)));
    if (paid > 0) await client.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,category,description,amount_cents,payer,actor_id,created_at,payment_method) VALUES($1,$2,'payment','other',$3,$4,'guest','system',$5,'prior')`, [owner, b.id, "Πληρωμή κατά την κράτηση / Payment at booking", -paid, Number(b.created_at ?? now)]);
  }
  await client.query(`UPDATE bookings SET folio_initialized_at=$1 WHERE owner_id=$2 AND id=$3`, [now, owner, b.id]);
}

/** lib/folio-db recalcBooking: total and balance from the ledger; a balance at zero ends any payment deadline. */
async function recalcLedger(client, owner, bookingId) {
  const nights = (await client.query(`SELECT amount_cents FROM booking_nightly_rates WHERE owner_id=$1 AND booking_id=$2`, [owner, bookingId])).rows;
  if (!nights.length) return false;
  const entries = (await client.query(`SELECT entry_type,amount_cents FROM folio_entries WHERE owner_id=$1 AND booking_id=$2`, [owner, bookingId])).rows;
  const t = folioTotals(nights, entries);
  await client.query(`UPDATE bookings SET total_cents=$1,balance_cents=GREATEST(0,$2::bigint),balance_deadline_at=CASE WHEN $2::bigint<=0 THEN NULL ELSE balance_deadline_at END,version=version+1 WHERE owner_id=$3 AND id=$4`, [t.charges, t.balance, owner, bookingId]);
  // (a card charge with an `unknown` result is never resolved here: payment-progress-core UNKNOWN_CHARGE_NOTICE)
  return true;
}

/**
 * Post a card payment on the booking's ledger, as lib/pms-card-charge records one (booking row locked by the caller,
 * `b` read under that lock): folio set up the first time, one payment line per PaymentIntent, total and balance
 * recomputed from the ledger (a balance at zero ends any payment deadline), a payment above the balance owed just
 * before flagged for a refund. Returns whether the line was new.
 */
async function postLedgerPayment(client, owner, b, reference, amount, { description, actor, now }) {
  await ensureLedger(client, owner, b, now);
  const f = await client.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,category,description,amount_cents,payer,actor_id,created_at,payment_method,receipt_reference) VALUES($1,$2,'payment','other',$3,$4,'guest',$5,$6,'stripe',$7) ON CONFLICT DO NOTHING RETURNING id`, [owner, b.id, description, -amount, actor, now, reference]);
  // (a stay without nights has no ledger to recompute: the stored balance goes down by the payment)
  if (!(await recalcLedger(client, owner, b.id)) && f.rowCount) {
    await client.query(`UPDATE bookings SET balance_cents=GREATEST(0,balance_cents-$1::bigint),balance_deadline_at=CASE WHEN balance_cents-$1::bigint<=0 THEN NULL ELSE balance_deadline_at END,version=version+1 WHERE owner_id=$2 AND id=$3`, [amount, owner, b.id]);
  }
  // more than was owed just before (also paid by link or in cash meanwhile): reception checks for a refund
  const over = f.rowCount ? overpaymentNotice({ amount, balanceBefore: Number(b.balance_cents), reference: String(b.reference) }) : null;
  if (over) await notify(client, owner, b.id, over.titleEl, over.titleEn, now);
  return f.rowCount > 0;
}

/**
 * A succeeded Stripe card payment (automatic balance charge, or a PMS charge that was processing): payment transaction
 * and the ledger payment (postLedgerPayment: folio line, recomputed total and balance). Idempotent on the
 * PaymentIntent id. An existing row is turned into the payment only from `settling` (default: still on its way —
 * pending / processing): a row settled otherwise (reviewed by staff, failed, released, a money hold) is never overwritten.
 */
export async function recordCardPayment(client, owner, bookingId, intentId, amount, { description, actor, now = Date.now(), settling = ["pending", "processing"] }) {
  const b = (await client.query(LEDGER_LOCK, [owner, bookingId])).rows[0];
  if (!b) return false;
  const t = await client.query(
    `INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,currency,created_at) VALUES($1,$2,'stripe',$3,'payment','succeeded',$4,'EUR',$5)
     ON CONFLICT(provider,provider_reference) DO UPDATE SET status='succeeded',amount_cents=EXCLUDED.amount_cents WHERE payment_transactions.status=ANY($6::text[]) RETURNING id`,
    [owner, bookingId, intentId, amount, now, settling],
  );
  if (!t.rowCount) return false;
  await postLedgerPayment(client, owner, b, intentId, amount, { description, actor, now });
  return true;
}

/** Automatic balance charge succeeded. */
export async function recordAutoCharge(client, owner, booking, intentId, amount, now = Date.now(), settling = undefined) {
  if (!(await recordCardPayment(client, owner, booking.id, intentId, amount, { description: "Αυτόματη χρέωση υπολοίπου / Automatic balance charge", actor: "auto-balance", now, settling }))) return false;
  await client.query(`UPDATE balance_collection_attempts SET status='succeeded' WHERE owner_id=$1 AND booking_id=$2 AND provider_reference=$3 AND status='processing'`, [owner, booking.id, intentId]);
  const done = await client.query(`SELECT 1 FROM balance_collection_attempts WHERE owner_id=$1 AND booking_id=$2 AND provider_reference=$3 AND status='succeeded' LIMIT 1`, [owner, booking.id, intentId]);
  if (!done.rowCount) await client.query(`INSERT INTO balance_collection_attempts(owner_id,booking_id,amount_cents,status,provider_reference,created_at) VALUES($1,$2,$3,'succeeded',$4,$5)`, [owner, booking.id, amount, intentId, now]);
  await notify(client, owner, booking.id, `Εισπράχθηκε αυτόματα το υπόλοιπο ${euro(amount)} · ${booking.reference}`, `Balance ${euro(amount)} collected automatically · ${booking.reference}`, now);
  return true;
}

/**
 * Stripe accepted the charge but the money is still on its way (status `processing`): recorded as processing, no
 * payment link and no deadline; new attempts wait until a later run sees the final result.
 */
export async function recordProcessing(client, owner, booking, intentId, amount, now = Date.now()) {
  await client.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,currency,created_at) VALUES($1,$2,'stripe',$3,'payment','processing',$4,'EUR',$5) ON CONFLICT(provider,provider_reference) DO NOTHING`, [owner, booking.id, intentId, amount, now]);
  await client.query(`INSERT INTO balance_collection_attempts(owner_id,booking_id,amount_cents,status,provider_reference,created_at) VALUES($1,$2,$3,'processing',$4,$5)`, [owner, booking.id, amount, intentId, now]);
  await notify(client, owner, booking.id, `Χρέωση υπολοίπου σε επεξεργασία ${euro(amount)} · ${booking.reference}: αναμένεται επιβεβαίωση από την τράπεζα`, `Balance charge processing ${euro(amount)} · ${booking.reference}: waiting for the bank`, now);
}

/** Card payments still processing at Stripe (automatic or PMS charges), to look up again. */
export async function processingPayments(client, owner) {
  return (await client.query(`SELECT t.id,t.booking_id,t.provider_reference,t.amount_cents,b.reference FROM payment_transactions t JOIN bookings b ON b.owner_id=t.owner_id AND b.id=t.booking_id WHERE t.owner_id=$1 AND t.provider='stripe' AND t.status='processing' AND t.provider_reference LIKE 'pi\\_%' ORDER BY t.id`, [owner])).rows;
}

/** Final failure of a processing payment: marked failed and reported; returns whether it was still open. */
export async function recordProcessingFailed(client, owner, row, reason, now = Date.now()) {
  const r = await client.query(`UPDATE payment_transactions SET status='failed' WHERE id=$1 AND status='processing'`, [row.id]);
  if (!r.rowCount) return false;
  await client.query(`UPDATE balance_collection_attempts SET status='failed',error=$4 WHERE owner_id=$1 AND booking_id=$2 AND provider_reference=$3 AND status='processing'`, [owner, row.booking_id, row.provider_reference, String(reason).slice(0, 120)]);
  await notify(client, owner, row.booking_id, `Η χρέωση ${euro(row.amount_cents)} · ${row.reference} δεν ολοκληρώθηκε (${reasonEl(reason)})`, `The charge ${euro(row.amount_cents)} · ${row.reference} did not complete (${reason})`, now);
  return true;
}

/**
 * Stripe's final answer for a payment that was processing (the run's processing loop; `intent` retrieved with
 * `latest_charge` expanded): `succeeded` (recorded: automatic charge, or a PMS charge with a notice), `refunded` (Stripe
 * says succeeded but the charge was refunded, in part or whole, disputed or in another currency: never recorded, held as
 * `unknown` for staff — holdProblemOperation), `failed` (`open`: still open when closed here; `auto`: the caller sends
 * the payment link) or `processing` (no answer yet).
 */
export async function settleProcessingIntent(tx, owner, row, intent, now = Date.now()) {
  if (!intent || intent.status === "processing") return { kind: "processing" };
  const auto = intent.metadata?.kind === "balance_auto", amount = Number(intent.amount_received ?? row.amount_cents);
  if (intent.status === "succeeded") {
    // never recorded unchecked: a succeeded answer without its charge object stays processing (asked again next run)
    if (!(intent.latest_charge && typeof intent.latest_charge === "object")) return { kind: "processing" };
    if (intentMoneyProblem(intent)) return tx((client) => holdProblemOperation(client, owner, row, intent, now));
    await tx(async (client) => {
      if (auto) return recordAutoCharge(client, owner, { id: row.booking_id, reference: row.reference }, intent.id, amount, now);
      if (await recordCardPayment(client, owner, row.booking_id, intent.id, amount, { description: "Stripe card charge (PMS)", actor: "stripe", now })) await notify(client, owner, row.booking_id, `Ολοκληρώθηκε η χρέωση κάρτας ${euro(amount)} · ${row.reference}`, `Card charge completed ${euro(amount)} · ${row.reference}`, now);
    });
    return { kind: "succeeded" };
  }
  const reason = String(intent.last_payment_error?.decline_code ?? intent.last_payment_error?.code ?? intent.status).slice(0, 120);
  const open = await tx((client) => recordProcessingFailed(client, owner, row, reason, now));
  return { kind: "failed", open, auto, reason };
}

/**
 * Automatic charges that failed when the PMS looked them up (lib/pms-card-charge, attempt `request_due`): the run sends
 * the payment link with the deadline, as for a failure it saw itself.
 */
export async function dueRequests(client, owner) {
  return (await client.query(`SELECT a.id AS attempt_id,a.error,b.id,b.reference,b.status,b.check_in,b.check_out,b.guest_name,b.guest_email,b.guest_phone,b.whatsapp_opt_in,b.channel,b.guest_language,b.balance_cents FROM balance_collection_attempts a JOIN bookings b ON b.owner_id=a.owner_id AND b.id=a.booking_id WHERE a.owner_id=$1 AND a.status='request_due' ORDER BY a.id`, [owner])).rows;
}

/** A `request_due` attempt was handled (payment link sent, or nothing owed / deadline already set). */
export async function closeDueRequest(client, owner, attemptId) {
  await client.query(`UPDATE balance_collection_attempts SET status='request_sent' WHERE owner_id=$1 AND id=$2 AND status='request_due'`, [owner, attemptId]);
}

// ---------------- Automatic charge as an operation (autoop_…) ----------------
// Like a PMS card charge (lib/pms-card-charge): (1) under the booking lock, re-read the balance, check that no payment is
// on its way and write a `pending` operation `autoop_<uuid>` that counts as «payment in progress» for every other path
// (PMS charge, folio, guest link, automatic cancellation); (2) call Stripe outside the transaction with a key derived
// from the operation; (3) record the answer. No answer (network error, Stripe down) leaves the operation pending; the
// next run looks it up at Stripe (list by customer, consistent, unlike search) and records it, or after
// AUTO_OPERATION_STALE_MS marks it `unknown` for staff to check. Pending PMS charges (`pmsop_…`) are resolved the same way.

/** Stripe keeps an idempotency key for 24 hours: an older unresolved operation is never retried blindly. */
export const AUTO_OPERATION_STALE_MS = 23 * 3600_000;
/** A create may still be on its way to Stripe for a while: "not found" proves it never arrived only after this. */
export const AUTO_LOOKUP_TRUSTED_AFTER_MS = 10 * 60_000;
/**
 * A PMS charge (`pmsop_…`) provably absent at Stripe is closed by the run only after this. The PMS replays an operation
 * blindly (same Stripe key) only while it is younger than lib/pms-card-charge LOOKUP_TRUSTED_AFTER_MS (10 min); after
 * that it looks it up first and never replays one that is closed. 60 min leaves a wide margin for a replay sent just
 * before the 10-minute mark to reach Stripe (and show in the list) before the run may close the operation.
 */
export const PMS_ABANDON_AFTER_MS = 60 * 60_000;

/**
 * The PaymentIntent of an operation: `{ intent }` found, `{ intent: null }` provably absent (every page read), null when
 * it cannot be told (no customer, Stripe unreachable, more than STRIPE_LOOKUP_MAX_PAGES pages). Listed from
 * STRIPE_LOOKUP_SKEW_S before the operation was written (the match is on metadata, so a wide window costs nothing).
 */
export async function findOperationByList(stripe, customer, operation, createdAt) {
  if (!customer) return null;
  const createdGte = Math.floor(Number(createdAt) / 1000) - STRIPE_LOOKUP_SKEW_S;
  let startingAfter = null;
  for (let pageNo = 0; pageNo < STRIPE_LOOKUP_MAX_PAGES; pageNo++) {
    const page = await stripe.listIntents({ customer: String(customer), createdGte, ...(startingAfter ? { startingAfter } : {}) }).catch(() => null);
    if (!page || !Array.isArray(page.data)) return null;
    const intent = page.data.find((x) => x?.metadata?.pms_operation === operation) ?? null;
    if (intent) return { intent };
    if (!page.has_more) return { intent: null };
    startingAfter = page.data.at(-1)?.id ?? null;
    if (!startingAfter) return null;
  }
  return null;
}

/** An operation the run may still settle from Stripe's answer: `pending`, or `unknown` (looked up again every run). */
const OPEN_OPERATION = ["pending", "unknown"];

const BOOKING_LOCK = `SELECT id,reference,status,check_in,check_out,guest_name,guest_email,guest_phone,whatsapp_opt_in,channel,guest_language,balance_cents,balance_deadline_at,payment_provider,payment_customer_ref,payment_method_ref FROM bookings WHERE owner_id=$1 AND id=$2 FOR UPDATE`;

/**
 * Step 1, in the caller's transaction: what to do for a booking due for collection. `skip` (paid or changed meanwhile,
 * a payment on its way, attempts used up), `no_card` (attempt written; the caller sends the payment link) or `charge`
 * with the pending operation just written.
 */
export async function beginAutoCharge(client, owner, bookingId, { hasKey = true, now = Date.now(), staleAsked = false } = {}) {
  const b = (await client.query(BOOKING_LOCK, [owner, bookingId])).rows[0];
  if (!b || b.status !== "confirmed" || !(Number(b.balance_cents) > 0) || b.balance_deadline_at !== null) return { kind: "skip", reason: "not_due" };
  // a guest's balance page past its expiry: `stale_checkout` — collectBooking asks Stripe after this transaction
  if (!staleAsked) {
    const stale = await staleCheckouts(client, owner, bookingId, now);
    if (stale.length) return { kind: "stale_checkout", stale };
  }
  const amount = Number(b.balance_cents);
  // an open card hold of the stay (authorized, or a capture not yet confirmed): capturing it would charge the guest
  // again — never charged automatically; staff are told once per hold (capture or release it)
  const authorization = await openAuthorization(client, owner, bookingId);
  if (authorization) {
    const link = `/pms/reservations/${bookingId}#authorization-skip-${authorization.reference}`;
    if (!(await client.query(`SELECT 1 FROM pms_notifications WHERE owner_id=$1 AND link=$2 LIMIT 1`, [owner, link])).rowCount) {
      await client.query(`INSERT INTO pms_notifications(owner_id,kind,title_el,title_en,link,created_at) VALUES($1,'payment',$2,$3,$4,$5)`, [owner, `${AUTHORIZATION_OPEN_NOTICE.el} · εγγύηση ${euro(authorization.amountCents)} · ${b.reference} · το υπόλοιπο ${euro(amount)} δεν χρεώθηκε αυτόματα`.slice(0, 300), `${AUTHORIZATION_OPEN_NOTICE.en} · hold ${euro(authorization.amountCents)} · ${b.reference} · the balance ${euro(amount)} was not charged automatically`.slice(0, 300), link, now]);
    }
    return { kind: "skip", reason: "authorization" };
  }
  if (await paymentInProgress(client, owner, bookingId, now)) return { kind: "skip", reason: "in_progress" };
  // a card charge with an unknown result: never charged (nor sent a link) automatically until it is resolved
  if ((await unknownCardCharges(client, owner, bookingId)).length) return { kind: "skip", reason: "unknown" };
  // a disputed payment of the booking (dispute_hold): never charged (nor sent a link) automatically until staff lift it;
  // staff are told once per balance (a new balance tells them again)
  const dispute = await disputeHold(client, owner, bookingId);
  if (dispute) {
    const link = `/pms/reservations/${bookingId}#dispute-skip-${dispute.id}-${amount}`;
    if (!(await client.query(`SELECT 1 FROM pms_notifications WHERE owner_id=$1 AND link=$2 LIMIT 1`, [owner, link])).rowCount) {
      const notice = holdNotice(dispute);
      await client.query(`INSERT INTO pms_notifications(owner_id,kind,title_el,title_en,link,created_at) VALUES($1,'payment',$2,$3,$4,$5)`, [owner, `${notice.el} · ${b.reference} · το υπόλοιπο ${euro(amount)} δεν χρεώθηκε αυτόματα`.slice(0, 300), `${notice.en} · ${b.reference} · the balance ${euro(amount)} was not charged automatically`.slice(0, 300), link, now]);
    }
    return { kind: "skip", reason: "dispute" };
  }
  if (!(b.payment_provider === "stripe" && b.payment_customer_ref && b.payment_method_ref && hasKey)) {
    await client.query(`INSERT INTO balance_collection_attempts(owner_id,booking_id,amount_cents,status,error,created_at) VALUES($1,$2,$3,'no_card',NULL,$4)`, [owner, bookingId, amount, now]);
    return { kind: "no_card", booking: b, amount };
  }
  const attempts = (await client.query(`SELECT status,created_at FROM balance_collection_attempts WHERE owner_id=$1 AND booking_id=$2 ORDER BY created_at DESC`, [owner, bookingId])).rows;
  if (!attemptAllowed(attempts, now)) return { kind: "skip", reason: "attempts" };
  const op = (await client.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,currency,created_at) VALUES($1,$2,'stripe',$3,'payment','pending',$4,'EUR',$5) RETURNING id,provider_reference,amount_cents,created_at`, [owner, bookingId, `autoop_${randomUUID()}`, amount, now])).rows[0];
  return { kind: "charge", booking: b, amount, op: { id: Number(op.id), reference: String(op.provider_reference), amount: Number(op.amount_cents), createdAt: Number(op.created_at) } };
}

/** Stripe's answer to a create: `intent` (with a status), `failed` (no money moved) or `unknown` (leave pending). */
export function classifyCreate(response) {
  if (!response) return { kind: "unknown" };
  const body = response.body ?? {};
  if (response.ok && body && typeof body.status === "string") return { kind: "intent", intent: body };
  const err = body?.error ?? {};
  // declined / authentication needed: Stripe answered, nothing was charged
  if (err.type === "card_error") return { kind: "failed", reason: String(err.decline_code ?? err.code ?? "card_declined").slice(0, 120), reference: err.payment_intent?.id ?? null };
  // a request Stripe refused outright (never an idempotency conflict, which means an earlier request exists)
  if ([400, 401, 403, 404].includes(Number(response.status)) && err.type === "invalid_request_error" && !/idempotenc/i.test(String(err.code ?? ""))) return { kind: "failed", reason: String(err.code ?? response.status).slice(0, 120), reference: null };
  return { kind: "unknown" };
}

/**
 * Step 3, in the caller's transaction: record Stripe's PaymentIntent for an operation. Returns `succeeded`,
 * `processing`, `failed` (with the reason; the caller sends the payment link) or `settled` (someone else recorded it).
 */
export async function settleAutoOperation(client, owner, bookingId, opId, intent, now = Date.now()) {
  const b = (await client.query(BOOKING_LOCK, [owner, bookingId])).rows[0];
  if (!b) return { kind: "settled" };
  const op = (await client.query(`SELECT id,status,amount_cents FROM payment_transactions WHERE id=$1 AND owner_id=$2 FOR UPDATE`, [opId, owner])).rows[0];
  if (!op || !OPEN_OPERATION.includes(op.status)) return { kind: "settled" };
  if (intent.status === "succeeded" || intent.status === "processing") {
    // the operation row becomes the PaymentIntent's row (unless the PaymentIntent was somehow recorded already)
    const taken = await client.query(`SELECT 1 FROM payment_transactions WHERE provider='stripe' AND provider_reference=$1 AND id<>$2`, [intent.id, opId]);
    if (taken.rowCount) await client.query(`UPDATE payment_transactions SET status='replaced' WHERE id=$1`, [opId]);
    else await client.query(`UPDATE payment_transactions SET provider_reference=$1 WHERE id=$2`, [intent.id, opId]);
    if (intent.status === "succeeded") {
      // (the operation row, locked above and just renamed to the PaymentIntent: pending, or an `unknown` one found now)
      await recordAutoCharge(client, owner, b, intent.id, Number(intent.amount_received ?? intent.amount ?? op.amount_cents), now, taken.rowCount ? undefined : ["pending", "processing", String(op.status)]);
      return { kind: "succeeded", booking: b };
    }
    await client.query(`UPDATE payment_transactions SET status='processing' WHERE provider='stripe' AND provider_reference=$1 AND status IN ('pending','unknown')`, [intent.id]);
    await recordProcessing(client, owner, b, intent.id, Number(op.amount_cents), now);
    return { kind: "processing", booking: b };
  }
  const reason = String(intent.last_payment_error?.decline_code ?? intent.last_payment_error?.code ?? intent.status).slice(0, 120);
  return failAutoOperation(client, owner, b, opId, Number(op.amount_cents), reason, intent.id ?? null, now);
}

/** The operation failed at Stripe (declined, authentication needed…): closed, attempt `failed`; the caller sends the link. */
export async function failAutoOperation(client, owner, booking, opId, amount, reason, reference, now = Date.now()) {
  const u = await client.query(`UPDATE payment_transactions SET status='failed' WHERE id=$1 AND status IN ('pending','unknown') RETURNING id`, [opId]);
  if (!u.rowCount) return { kind: "settled" };
  await client.query(`INSERT INTO balance_collection_attempts(owner_id,booking_id,amount_cents,status,provider_reference,error,created_at) VALUES($1,$2,$3,'failed',$4,$5,$6)`, [owner, booking.id, amount, reference, reason, now]);
  return { kind: "failed", booking, amount, reason };
}

/**
 * Card charges whose Stripe answer never arrived: pending automatic charges (`autoop_…`) and pending PMS charges
 * (`pmsop_…`, lib/pms-card-charge: staff pressed «charge», the answer was lost or the save failed, nobody retried), with
 * what is needed to look them up. Each counts as «payment in progress» until resolved here or by the PMS.
 */
export async function pendingCardOperations(client, owner) {
  return (await client.query(`SELECT t.id,t.status,t.booking_id,t.provider_reference,t.amount_cents,t.created_at,b.reference,b.payment_customer_ref FROM payment_transactions t JOIN bookings b ON b.owner_id=t.owner_id AND b.id=t.booking_id WHERE t.owner_id=$1 AND t.provider='stripe' AND t.kind='payment' AND t.status='pending' AND (t.provider_reference LIKE 'autoop\\_%' OR t.provider_reference LIKE 'pmsop\\_%') ORDER BY t.id`, [owner])).rows;
}

/**
 * Every money hold (payment-progress-core UNKNOWN_CHARGE_NOTICE: a Stripe payment row with an `unknown` result,
 * whatever its reference), looked up at Stripe again on every run (resolveCardOperation): a charge Stripe made is
 * recorded, one provably never made (or canceled / failed) is closed, a refunded / disputed one stays for staff.
 */
export async function unknownCardOperations(client, owner) {
  return (await client.query(`SELECT t.id,t.status,t.booking_id,t.provider_reference,t.amount_cents,t.created_at,b.reference,b.payment_customer_ref FROM payment_transactions t JOIN bookings b ON b.owner_id=t.owner_id AND b.id=t.booking_id WHERE t.owner_id=$1 AND t.provider='stripe' AND t.kind='payment' AND t.status='unknown' ORDER BY t.id`, [owner])).rows;
}

/**
 * No result after AUTO_OPERATION_STALE_MS: `unknown`, staff are told to check Stripe, and an `unknown` collection
 * attempt stops automatic retries (a charge that may have gone through is never repeated automatically).
 */
export async function markOperationUnknown(client, owner, row, now = Date.now()) {
  await client.query(`SELECT id FROM bookings WHERE owner_id=$1 AND id=$2 FOR UPDATE`, [owner, row.booking_id]);
  const u = await client.query(`UPDATE payment_transactions SET status='unknown' WHERE id=$1 AND status='pending' RETURNING id`, [row.id]);
  if (!u.rowCount) return false;
  await client.query(`INSERT INTO balance_collection_attempts(owner_id,booking_id,amount_cents,status,provider_reference,created_at) VALUES($1,$2,$3,'unknown',$4,$5)`, [owner, row.booking_id, Number(row.amount_cents), row.provider_reference, now]);
  if (String(row.provider_reference).startsWith("pmsop_")) await notify(client, owner, row.booking_id, `ΕΛΕΓΞΤΕ στο Stripe τη χρέωση κάρτας από το PMS ${euro(row.amount_cents)} · ${row.reference}: άγνωστο αποτέλεσμα · ${UNKNOWN_CHARGE_NOTICE.el}`, `CHECK in Stripe the PMS card charge ${euro(row.amount_cents)} · ${row.reference}: result unknown · ${UNKNOWN_CHARGE_NOTICE.en}`, now);
  else await notify(client, owner, row.booking_id, `ΕΛΕΓΞΤΕ στο Stripe την αυτόματη χρέωση υπολοίπου ${euro(row.amount_cents)} · ${row.reference}: άγνωστο αποτέλεσμα · ${UNKNOWN_CHARGE_NOTICE.el}`, `CHECK in Stripe the automatic balance charge ${euro(row.amount_cents)} · ${row.reference}: result unknown · ${UNKNOWN_CHARGE_NOTICE.en}`, now);
  return true;
}

/**
 * Step 3 for a PMS charge found at Stripe by the run (booking and operation locked): `succeeded` (recorded as the PMS
 * would, staff told), `processing` (the processing loop records it later), `closed` (Stripe did not charge: staff told,
 * no payment link — staff charged by hand) or `settled` (recorded meanwhile).
 */
export async function settlePmsOperation(client, owner, bookingId, opId, intent, now = Date.now()) {
  const b = (await client.query(LEDGER_LOCK, [owner, bookingId])).rows[0];
  if (!b) return { kind: "settled" };
  const op = (await client.query(`SELECT id,status,amount_cents FROM payment_transactions WHERE id=$1 AND owner_id=$2 FOR UPDATE`, [opId, owner])).rows[0];
  if (!op || !OPEN_OPERATION.includes(op.status)) return { kind: "settled" };
  if (intent.status === "succeeded" || intent.status === "processing") {
    const taken = await client.query(`SELECT 1 FROM payment_transactions WHERE provider='stripe' AND provider_reference=$1 AND id<>$2`, [intent.id, opId]);
    if (taken.rowCount) {
      await client.query(`UPDATE payment_transactions SET status='replaced' WHERE id=$1`, [opId]);
      return { kind: "settled" };
    }
    if (intent.status === "processing") {
      await client.query(`UPDATE payment_transactions SET provider_reference=$1,status='processing' WHERE id=$2`, [intent.id, opId]);
      return { kind: "processing", booking: b };
    }
    const amount = Number(intent.amount_received ?? intent.amount ?? op.amount_cents);
    await client.query(`UPDATE payment_transactions SET provider_reference=$1,status='succeeded',amount_cents=$2 WHERE id=$3`, [intent.id, amount, opId]);
    await postLedgerPayment(client, owner, b, intent.id, amount, { description: "Stripe card charge (PMS)", actor: "stripe", now });
    await client.query(`UPDATE balance_collection_attempts SET status='succeeded' WHERE owner_id=$1 AND booking_id=$2 AND provider_reference=$3 AND status='processing'`, [owner, b.id, intent.id]);
    await notify(client, owner, b.id, `Καταγράφηκε η χρέωση κάρτας από το PMS ${euro(amount)} · ${b.reference} (η απάντηση του Stripe είχε χαθεί)`, `PMS card charge ${euro(amount)} · ${b.reference} recorded (Stripe's answer had been lost)`, now);
    return { kind: "succeeded", booking: b };
  }
  const reason = String(intent.last_payment_error?.decline_code ?? intent.last_payment_error?.code ?? intent.status).slice(0, 120);
  await client.query(`UPDATE payment_transactions SET status='failed' WHERE id=$1`, [opId]);
  await notify(client, owner, b.id, `Η χρέωση κάρτας από το PMS ${euro(op.amount_cents)} · ${b.reference} δεν ολοκληρώθηκε (${reasonEl(reason)})`, `The PMS card charge ${euro(op.amount_cents)} · ${b.reference} did not complete (${reason})`, now);
  return { kind: "closed", booking: b, reason };
}

/**
 * One booking due for collection, end to end (step 1 → Stripe → step 3). `stripe` is { createIntent(form, key),
 * listIntents({ customer, createdGte, startingAfter? }) }; createIntent resolves to { ok, status, body } and throws on a network error.
 * Returns the outcome for the run: charged / processing / failed (send the link) / no_card (send the link) / pending /
 * skip.
 */
export async function collectBooking(tx, stripe, owner, bookingId, { hasKey = true, now = Date.now() } = {}) {
  let step = await tx((client) => beginAutoCharge(client, owner, bookingId, { hasKey, now }));
  // a guest's balance page past its expiry: asked at Stripe after the lock (still «in progress» unless Stripe says it
  // expired — payment-progress-core releaseStaleCheckouts), then the booking is checked again
  if (step.kind === "stale_checkout") {
    await releaseStaleCheckouts(tx, owner, bookingId, now, stripe?.checkoutSessions ?? null, step.stale);
    // (staleAsked: a page Stripe did not release is now «in progress» there — skip, reason in_progress)
    step = await tx((client) => beginAutoCharge(client, owner, bookingId, { hasKey, now, staleAsked: true }));
  }
  if (step.kind !== "charge") return step;
  const form = balanceChargeForm(step.booking, step.op.amount);
  form.set("metadata[pms_operation]", step.op.reference);
  // the charge comes back with the answer (refunds, dispute): a succeeded answer is never recorded without it
  form.append("expand[]", "latest_charge");
  const answer = classifyCreate(await stripe.createIntent(form, `corali-${step.op.reference}`).catch(() => null));
  if (answer.kind === "unknown") return { kind: "pending", booking: step.booking, amount: step.op.amount };
  if (answer.kind === "failed") return tx((client) => failAutoOperation(client, owner, step.booking, step.op.id, step.op.amount, answer.reason, answer.reference, now));
  let intent = answer.intent;
  // a succeeded answer is recorded only with its charge (refunds, dispute): re-read with it when Stripe's answer lacks it;
  // not readable now → the operation stays pending (the next run finds it by list, charge expanded)
  if (intent.status === "succeeded" && !(intent.latest_charge && typeof intent.latest_charge === "object")) {
    const again = stripe.retrieveIntent ? await stripe.retrieveIntent(String(intent.id)).catch(() => null) : null;
    if (!again || again.id !== intent.id || !(again.latest_charge && typeof again.latest_charge === "object")) return { kind: "pending", booking: step.booking, amount: step.op.amount };
    intent = again;
  }
  if (intent.status === "succeeded" && intentMoneyProblem(intent)) {
    const row = { id: step.op.id, booking_id: bookingId, amount_cents: step.op.amount, provider_reference: step.op.reference, reference: step.booking.reference };
    await tx((client) => holdProblemOperation(client, owner, row, intent, now));
    return { kind: "skip", reason: "unknown" };
  }
  return tx((client) => settleAutoOperation(client, owner, bookingId, step.op.id, intent, now));
}

/**
 * A pending operation (automatic charge of an earlier run, or a PMS charge nobody finished): found at Stripe →
 * recorded (settleAutoOperation / settlePmsOperation); provably never made (every page of the list read) and old enough
 * → `abandoned` (no longer «payment in progress»: the booking is due again); Stripe could not tell and older than
 * AUTO_OPERATION_STALE_MS → `unknown` (staff check); otherwise left pending.
 * Old enough: AUTO_LOOKUP_TRUSTED_AFTER_MS for an automatic charge (only this run sends it), PMS_ABANDON_AFTER_MS for a
 * PMS charge (`pmsop_…`): the PMS replays it with the same Stripe key while recent, and Stripe's answer to a replay is
 * recorded even over `abandoned` while this run, seeing no payment in progress, would charge the card as well — so the
 * run waits far beyond the PMS's blind-replay window.
 * An `unknown` operation (unknownCardOperations) is looked up the same way on every run (a list by customer from the
 * operation's time has no age limit, unlike Stripe's search): found → recorded as above and its `unknown` attempt
 * closed; provably absent and older than PMS_ABANDON_AFTER_MS → `abandoned`, attempt closed, staff told; Stripe still
 * cannot tell (unreachable, no saved customer, too many pages) → stays `unknown` (staff resolve it in the PMS).
 * A match whose charge was refunded (in part or whole) or disputed, or in another currency (payment-progress-core
 * intentMoneyProblem; the list carries `latest_charge` expanded), is never recorded by the run: the operation stays — or
 * becomes — `unknown` (blocking automatic charges, links and cancellation) and staff are told once, with the amount kept
 * on a partial refund (holdProblemOperation). Staff then record the net kept with «Η χρέωση έγινε» (one confirmed
 * click, lib/unknown-card-charge) — the single place that records a partly refunded charge, never automatically.
 */
export async function resolveCardOperation(tx, stripe, owner, row, now = Date.now()) {
  const age = now - Number(row.created_at);
  const pms = String(row.provider_reference).startsWith("pmsop_");
  const unknown = row.status === "unknown";
  // a money hold that is a PaymentIntent (a held charge, capture, balance-link payment or deposit): retrieved by its id
  if (unknown && isIntentReference(row.provider_reference)) return resolveHeldIntent(tx, stripe, owner, row, now);
  // any other reference cannot be matched at Stripe by our metadata: never «provably absent» — staff resolve it
  if (unknown && !isOperationReference(row.provider_reference)) return { kind: "unknown" };
  const found = await findOperationByList(stripe, row.payment_customer_ref, String(row.provider_reference), Number(row.created_at));
  if (found?.intent && found.intent.status === "succeeded" && intentMoneyProblem(found.intent)) return tx((client) => holdProblemOperation(client, owner, row, found.intent, now));
  if (found?.intent) {
    return tx(async (client) => {
      const r = await (pms ? settlePmsOperation : settleAutoOperation)(client, owner, Number(row.booking_id), Number(row.id), found.intent, now);
      // resolved (recorded, failed, processing, or the PaymentIntent already recorded elsewhere): its attempt is closed
      const still = (await client.query(`SELECT 1 FROM payment_transactions WHERE id=$1 AND status='unknown'`, [row.id])).rowCount;
      if (unknown && !still) await closeUnknownAttempt(client, owner, Number(row.booking_id), String(row.provider_reference));
      return r;
    });
  }
  if (unknown) {
    if (!found || age <= PMS_ABANDON_AFTER_MS) return { kind: "unknown" };
    return tx(async (client) => {
      await client.query(`SELECT id FROM bookings WHERE owner_id=$1 AND id=$2 FOR UPDATE`, [owner, row.booking_id]);
      const u = await client.query(`UPDATE payment_transactions SET status='abandoned' WHERE id=$1 AND status='unknown'`, [row.id]);
      if (!u.rowCount) return { kind: "settled" };
      await closeUnknownAttempt(client, owner, Number(row.booking_id), String(row.provider_reference));
      await notify(client, owner, row.booking_id, `Η χρέωση κάρτας ${euro(row.amount_cents)} · ${row.reference} με άγνωστο αποτέλεσμα δεν έγινε (δεν υπάρχει στο Stripe) · έκλεισε`, `The card charge ${euro(row.amount_cents)} · ${row.reference} with an unknown result was not made (not at Stripe) · closed`, now);
      return { kind: "abandoned" };
    });
  }
  if (found && age > (pms ? PMS_ABANDON_AFTER_MS : AUTO_LOOKUP_TRUSTED_AFTER_MS)) {
    const u = await tx((client) => client.query(`UPDATE payment_transactions SET status='abandoned' WHERE id=$1 AND status='pending'`, [row.id]));
    return { kind: u.rowCount ? "abandoned" : "settled" };
  }
  if (!found && age > AUTO_OPERATION_STALE_MS) return (await tx((client) => markOperationUnknown(client, owner, row, now))) ? { kind: "unknown" } : { kind: "settled" };
  return { kind: "pending" };
}

/**
 * A clean multi-room payment the run does not record itself (resolveHeldIntent / resolveAuthorization): staff told once.
 * Named for what it is: a captured card hold (manual-capture PaymentIntent) is «η εγγύηση», a paid deposit «η προκαταβολή».
 */
async function sessionDepositNotice(client, owner, row, now, intent = null) {
  const link = `/pms/reservations/${row.booking_id}#session-deposit-${row.id}`;
  if ((await client.query(`SELECT 1 FROM pms_notifications WHERE owner_id=$1 AND link=$2 LIMIT 1`, [owner, link])).rowCount) return;
  const hold = intent?.capture_method === "manual";
  const what = hold ? { el: "Η εγγύηση (δέσμευση κάρτας)", en: "The card hold" } : { el: "Η προκαταβολή", en: "The deposit" };
  const done = hold ? { el: "εισπράχθηκε πλέον στο Stripe", en: "is now captured at Stripe" } : { el: "εμφανίζεται πλέον ολοκληρωμένη στο Stripe", en: "now shows completed at Stripe" };
  await client.query(`INSERT INTO pms_notifications(owner_id,kind,title_el,title_en,link,created_at) VALUES($1,'payment',$2,$3,$4,$5)`, [owner,
    `${what.el} ${euro(row.amount_cents)} · ${row.reference} (${row.provider_reference}) ${done.el} — πατήστε «Η χρέωση έγινε» για καταχώρηση ανά δωμάτιο`.slice(0, 300),
    `${what.en} ${euro(row.amount_cents)} · ${row.reference} (${row.provider_reference}) ${done.en} — press «Charge made» to record it per room`.slice(0, 300), link, now]);
}

/**
 * The hourly re-lookup of a money hold whose row is a PaymentIntent (resolveCardOperation), retrieved with its charge:
 * succeeded and clean (no refund, no dispute) → recorded as the run records a charge it finds (ledger payment, attempt
 * closed; an automatic charge gets its `succeeded` attempt), staff told; still refunded / disputed / another currency →
 * stays `unknown`, staff told once per reason (holdProblemOperation); canceled → closed (no money moved); awaiting a
 * payment method → stays `unknown` while the guest may still pay it (payment-progress-core intentStillPayable, as
 * closeVerdict), then closed as failed; held on the card → an open hold again (or, when the reservation offers another
 * hold, stays `unknown`, staff told once); Stripe cannot be asked, or anything else (processing) → stays `unknown`.
 */
async function resolveHeldIntent(tx, stripe, owner, row, now) {
  const ref = String(row.provider_reference);
  // (Stripe's 404 / 403 told apart: the key may not read it → staff told once a day, the hold stays; missing → stays too)
  const intent = stripe.retrieveIntent ? await stripe.retrieveIntent(ref, { reportMissing: true }).catch((e) => (stripeReadForbidden(e) ? forbiddenIntent(ref) : null)) : null;
  if (intent?.forbidden) await tx((client) => stripePermissionNotice(client, owner, now));
  if (!intent || intent.id !== ref || intent.missing || intent.forbidden) return { kind: "unknown" };
  if (intent.status === "succeeded") {
    if (!(intent.latest_charge && typeof intent.latest_charge === "object")) return { kind: "unknown" };
    if (intentMoneyProblem(intent)) return tx((client) => holdProblemOperation(client, owner, row, intent, now));
    // a multi-room deposit is recorded split per room as at booking (lib/booking-fulfillment, «Η χρέωση έγινε»): left to
    // staff, told once
    if (intent.metadata?.booking_session_id && (await tx((c) => sameStayBookings(c, owner, Number(row.booking_id)))).length > 1) {
      await tx((client) => sessionDepositNotice(client, owner, row, now, intent));
      return { kind: "unknown" };
    }
    return tx(async (client) => {
      const b = (await client.query(LEDGER_LOCK, [owner, row.booking_id])).rows[0];
      if (!b) return { kind: "settled" };
      const amount = Number(intent.amount_received ?? intent.amount ?? row.amount_cents);
      const u = await client.query(`UPDATE payment_transactions SET status='succeeded',amount_cents=$2 WHERE id=$1 AND status='unknown' RETURNING id`, [row.id, amount]);
      if (!u.rowCount) return { kind: "settled" };
      const auto = intent.metadata?.kind === "balance_auto";
      const description = auto ? "Αυτόματη χρέωση υπολοίπου / Automatic balance charge" : intent.metadata?.kind === "pms_charge" ? "Stripe card charge (PMS)" : "Πληρωμή Stripe / Stripe payment";
      await postLedgerPayment(client, owner, b, ref, amount, { description, actor: "stripe", now });
      await closeUnknownAttempt(client, owner, b.id, ref);
      if (auto && !(await client.query(`SELECT 1 FROM balance_collection_attempts WHERE owner_id=$1 AND booking_id=$2 AND provider_reference=$3 AND status='succeeded' LIMIT 1`, [owner, b.id, ref])).rowCount) {
        await client.query(`INSERT INTO balance_collection_attempts(owner_id,booking_id,amount_cents,status,provider_reference,created_at) VALUES($1,$2,$3,'succeeded',$4,$5)`, [owner, b.id, amount, ref, now]);
      }
      await notify(client, owner, b.id, `Καταγράφηκε η πληρωμή κάρτας ${euro(amount)} · ${b.reference} (${ref}) που ήταν σε έλεγχο — το Stripe τη δείχνει ολοκληρωμένη`, `Card payment ${euro(amount)} · ${b.reference} (${ref}) that was being checked recorded — Stripe shows it completed`, now);
      return { kind: "succeeded", booking: b };
    });
  }
  // still held on the card (a manual-capture PaymentIntent: a card hold whose capture was refused, or held while Stripe
  // could not find it): nothing was captured — handed back as an open hold (`authorized`, offered again for capture /
  // release on its reservation), the money hold closed. The reservation already offers another hold: it stays a money
  // hold (an `authorized` row the reservation does not offer would block the stay with no action), staff told once to
  // release it at Stripe and then use «Κλείσιμο ελέγχου» (the run also closes it once Stripe shows it canceled)
  // (capture_sent_at kept: a staff capture whose answer was lost may still land — as rereadCapture / resolveAuthorization
  // restore with keepCaptureSent; a hold never captured has none)
  if (intent.status === "requires_capture") {
    return tx(async (client) => {
      const b = (await client.query(`SELECT id,reference,stripe_authorization_ref FROM bookings WHERE owner_id=$1 AND id=$2 FOR UPDATE`, [owner, row.booking_id])).rows[0];
      if (!b) return { kind: "settled" };
      const held = Number(intent.amount_capturable ?? intent.amount ?? row.amount_cents);
      if (b.stripe_authorization_ref && String(b.stripe_authorization_ref) !== ref) {
        const link = `/pms/reservations/${b.id}#second-authorization-${row.id}`;
        if (!(await client.query(`SELECT 1 FROM pms_notifications WHERE owner_id=$1 AND link=$2 LIMIT 1`, [owner, link])).rowCount) {
          await client.query(`INSERT INTO pms_notifications(owner_id,kind,title_el,title_en,link,created_at) VALUES($1,'payment',$2,$3,$4,$5)`, [owner,
            `Υπάρχει δεύτερη εγγύηση κάρτας ${ref} (${euro(held)}) · ${b.reference} — αποδεσμεύστε την στο Stripe και μετά επιλέξτε «Κλείσιμο ελέγχου»`.slice(0, 300),
            `There is a second card hold ${ref} (${euro(held)}) · ${b.reference} — release it in Stripe, then choose «Close check»`.slice(0, 300), link, now]);
        }
        return { kind: "unknown" };
      }
      const u = await client.query(`UPDATE payment_transactions SET status='authorized',amount_cents=$2 WHERE id=$1 AND status='unknown' RETURNING id`, [row.id, held]);
      if (!u.rowCount) return { kind: "settled" };
      await closeUnknownAttempt(client, owner, b.id, ref);
      if (!b.stripe_authorization_ref) await client.query(`UPDATE bookings SET stripe_authorization_ref=$3,stripe_authorized_cents=$4,stripe_authorized_at=$5 WHERE owner_id=$1 AND id=$2`, [owner, b.id, ref, held, Number(intent.created) > 0 ? Number(intent.created) * 1000 : Number(row.created_at)]);
      await notify(client, owner, b.id, `Η εγγύηση κάρτας ${euro(held)} · ${b.reference} (${ref}) που ήταν σε έλεγχο είναι ακόμη δεσμευμένη στο Stripe — δεν εισπράχθηκε· μπορείτε να την εισπράξετε ή να την αποδεσμεύσετε`, `The card hold ${euro(held)} · ${b.reference} (${ref}) that was being checked is still held at Stripe — not captured; it can be captured or released`, now);
      return { kind: "authorized" };
    });
  }
  // waiting for the guest: still payable for INTENT_OPEN_MS (as «Κλείσιμο ελέγχου» judges it — closeVerdict), then over
  if (intent.status === "requires_payment_method" && intentStillPayable(intent, now)) return { kind: "unknown" };
  if (intent.status === "canceled" || intent.status === "requires_payment_method") {
    return tx(async (client) => {
      const b = (await client.query(LEDGER_LOCK, [owner, row.booking_id])).rows[0];
      if (!b) return { kind: "settled" };
      const u = await client.query(`UPDATE payment_transactions SET status='failed' WHERE id=$1 AND status='unknown' RETURNING id`, [row.id]);
      if (!u.rowCount) return { kind: "settled" };
      await closeUnknownAttempt(client, owner, b.id, ref);
      await notify(client, owner, b.id, `Η πληρωμή κάρτας ${euro(row.amount_cents)} · ${b.reference} (${ref}) που ήταν σε έλεγχο δεν έγινε (${intent.status} στο Stripe) · έκλεισε`, `Card payment ${euro(row.amount_cents)} · ${b.reference} (${ref}) that was being checked was not made (${intent.status} at Stripe) · closed`, now);
      return { kind: "closed", booking: b, reason: String(intent.status) };
    });
  }
  return { kind: "unknown" };
}

// ---------------- Card holds (authorizations) ----------------

/** A card hold older than this (and on a stay already over) is not re-read automatically: staff are told once instead. */
export const AUTHORIZATION_REREAD_DAYS = 30;
// Every open hold of the owner: rows `authorized` / `capturing` (by PaymentIntent id), and a reservation carrying a
// `stripe_authorization_ref` with no such row (a hold recorded before rows existed, or a settled row whose reference was
// left: `id` NULL — resolveAuthorization). `recent`: made (or its capture sent) within AUTHORIZATION_REREAD_DAYS, or on a
// stay not over (not checked out, check-out today or later).
const OPEN_AUTHORIZATIONS = `SELECT * FROM (
    SELECT t.id,t.status,t.booking_id,t.provider_reference,t.amount_cents,t.created_at,t.capture_sent_at,b.reference,b.status AS booking_status,b.check_out FROM payment_transactions t JOIN bookings b ON b.owner_id=t.owner_id AND b.id=t.booking_id
      WHERE t.owner_id=$1 AND t.provider='stripe' AND t.status IN ('authorized','capturing') AND t.provider_reference LIKE 'pi\\_%'
    UNION ALL SELECT NULL,'authorized',b.id,b.stripe_authorization_ref,COALESCE(b.stripe_authorized_cents,0),COALESCE(b.stripe_authorized_at,b.created_at),NULL,b.reference,b.status,b.check_out FROM bookings b
      WHERE b.owner_id=$1 AND b.stripe_authorization_ref LIKE 'pi\\_%' AND NOT EXISTS (SELECT 1 FROM payment_transactions t WHERE t.provider='stripe' AND t.provider_reference=b.stripe_authorization_ref AND t.status IN ('authorized','capturing'))
  ) x WHERE (COALESCE(x.capture_sent_at,x.created_at)>=$2::bigint OR (x.booking_status<>'checked_out' AND x.check_out>=$3)) = $4 ORDER BY x.booking_id,x.id NULLS LAST`;
const rereadSince = (now) => [now - AUTHORIZATION_REREAD_DAYS * 86_400_000, new Date(now).toISOString().slice(0, 10)];

/**
 * Open card holds to check at Stripe on every run (OPEN_AUTHORIZATIONS, recent ones only): rows `capturing` (a staff
 * capture whose answer never arrived), `authorized` (a hold that may have expired or been captured / released outside the
 * PMS) and a reference alone on a reservation (re-read by that reference) — each blocks automatic charges, payment links
 * and guest checkout of its stay until resolved (payment-progress-core openAuthorization). Older holds on stays already
 * over are never resolved automatically (no payment posted to a past stay by a first run after an upgrade):
 * staleAuthorizationNotice lists them for staff.
 */
export async function openAuthorizationRows(client, owner, now = Date.now()) {
  return (await client.query(OPEN_AUTHORIZATIONS, [owner, ...rereadSince(now), true])).rows;
}

/**
 * The open card holds left out of the run's re-read (older than AUTHORIZATION_REREAD_DAYS, stay over): one staff notice
 * listing them (again only when the list changes). Returns how many there are.
 */
export async function staleAuthorizationNotice(client, owner, now = Date.now()) {
  const rows = (await client.query(OPEN_AUTHORIZATIONS, [owner, ...rereadSince(now), false])).rows;
  if (!rows.length) return 0;
  const refs = rows.map((r) => String(r.provider_reference)).sort();
  // again only when the list changes: keyed on a hash of every reference (a hold swapped for another of the same count
  // and the same last reference is a new list)
  const link = `/pms/reservations/${rows[0].booking_id}#stale-authorizations-${rows.length}-${createHash("sha256").update(refs.join(",")).digest("hex").slice(0, 16)}`;
  if ((await client.query(`SELECT 1 FROM pms_notifications WHERE owner_id=$1 AND link=$2 LIMIT 1`, [owner, link])).rowCount) return rows.length;
  const list = rows.map((r) => `${r.reference} ${euro(r.amount_cents)} (${r.provider_reference})`).join(", ");
  await client.query(`INSERT INTO pms_notifications(owner_id,kind,title_el,title_en,link,created_at) VALUES($1,'payment',$2,$3,$4,$5)`, [owner,
    `ΕΛΕΓΞΤΕ στο Stripe ${rows.length} παλιές εγγυήσεις κάρτας (πάνω από ${AUTHORIZATION_REREAD_DAYS} ημέρες, η διαμονή έληξε) — δεν ελέγχονται αυτόματα: ${list}`.slice(0, 300),
    `CHECK in Stripe ${rows.length} old card holds (over ${AUTHORIZATION_REREAD_DAYS} days, stay over) — not checked automatically: ${list}`.slice(0, 300), link, now]);
  return rows.length;
}

/**
 * The hourly re-read of an open card hold by its PaymentIntent id (`stripe.retrieveIntent`, charge expanded), with the
 * same resolution as a staff re-read (lib/pms-card-charge rereadCapture): captured and clean → recorded (row `succeeded`,
 * ledger payment, hold no longer offered; a multi-room booking's capture is left to staff — its row a money hold, told
 * once, «Η χρέωση έγινε» records it split per room); captured but refunded / disputed → money hold (holdIntent); still held
 * on the card → a `capturing` row is `authorized` again; canceled (released or expired) → `released`; not at Stripe for
 * this key (404 / permission: the account may have changed) → money hold with PAYMENT_MISSING_NOTICE (staff close it with
 * «Κλείσιμο ελέγχου» or record it); no answer → stays.
 * A `capturing` row whose capture was sent less than CAPTURE_REREAD_AFTER_MS ago (capture_sent_at) is left alone (the
 * staff capture may still be on its way). A reference alone on a reservation (`id` NULL): a settled row of that
 * reference → the reference is cleared; otherwise, once Stripe has an answer to act on, it gets its `authorized` row first.
 */
export async function resolveAuthorization(tx, stripe, owner, row, now = Date.now()) {
  const ref = String(row.provider_reference);
  if (row.status === "capturing" && now - Number(row.capture_sent_at ?? row.created_at) < CAPTURE_REREAD_AFTER_MS) return { kind: "pending" };
  if (row.id === null || row.id === undefined) {
    const settled = await tx(async (client) => {
      await client.query(`SELECT id FROM bookings WHERE owner_id=$1 AND id=$2 FOR UPDATE`, [owner, row.booking_id]);
      const t = (await client.query(`SELECT status FROM payment_transactions WHERE provider='stripe' AND provider_reference=$1`, [ref])).rows[0];
      if (!t || ["authorized", "capturing"].includes(String(t.status))) return false;
      await clearAuthorizationRef(client, owner, ref);
      return true;
    });
    if (settled) return { kind: "settled" };
  }
  const intent = stripe.retrieveIntent ? await stripe.retrieveIntent(ref, { reportMissing: true }).catch(() => null) : null;
  // the key may not read it (401 / 403): nothing is known about the hold — it waits, staff told once a day
  if (intent?.forbidden) await tx((client) => stripePermissionNotice(client, owner, now));
  const verdict = authorizationVerdict(intent, ref);
  if (verdict === "wait") return { kind: row.status === "capturing" ? "pending" : "authorized" };
  if (verdict === "authorized" && row.status !== "capturing") return { kind: "authorized" };
  if (row.id === null || row.id === undefined) {
    const id = await tx(async (client) => {
      await client.query(`SELECT id FROM bookings WHERE owner_id=$1 AND id=$2 FOR UPDATE`, [owner, row.booking_id]);
      if (!(await client.query(`SELECT 1 FROM bookings WHERE owner_id=$1 AND id=$2 AND stripe_authorization_ref=$3`, [owner, row.booking_id, ref])).rowCount) return null;
      await client.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,currency,created_at) VALUES($1,$2,'stripe',$3,'payment','authorized',$4,'EUR',$5) ON CONFLICT DO NOTHING`, [owner, row.booking_id, ref, Number(row.amount_cents), Number(row.created_at) || now]);
      const t = (await client.query(`SELECT id,status FROM payment_transactions WHERE provider='stripe' AND provider_reference=$1`, [ref])).rows[0];
      return t && t.status === "authorized" ? Number(t.id) : null;
    });
    if (id === null) return { kind: "settled" };
    row = { ...row, id };
  }
  if (verdict === "authorized") {
    return tx(async (client) => {
      await client.query(`SELECT id FROM bookings WHERE owner_id=$1 AND id=$2 FOR UPDATE`, [owner, row.booking_id]);
      if (!(await restoreAuthorization(client, owner, ref, { keepCaptureSent: true }))) return { kind: "settled" };
      await notify(client, owner, row.booking_id, `Η είσπραξη της εγγύησης ${euro(row.amount_cents)} · ${row.reference} (${ref}) δεν έγινε στο Stripe — η εγγύηση παραμένει, μπορείτε να την εισπράξετε ξανά`, `The capture of the card hold ${euro(row.amount_cents)} · ${row.reference} (${ref}) was not made at Stripe — the hold stays, it can be captured again`, now);
      return { kind: "authorized" };
    });
  }
  if (verdict === "released") {
    return tx(async (client) => {
      await client.query(`SELECT id FROM bookings WHERE owner_id=$1 AND id=$2 FOR UPDATE`, [owner, row.booking_id]);
      if (!(await releaseAuthorizationRow(client, owner, ref, [String(row.status)]))) return { kind: "settled" };
      await notify(client, owner, row.booking_id, `Η εγγύηση κάρτας ${euro(row.amount_cents)} · ${row.reference} (${ref}) δεν ισχύει πλέον (ακυρώθηκε ή έληξε στο Stripe) — η είσπραξη του υπολοίπου συνεχίζεται κανονικά`, `The card hold ${euro(row.amount_cents)} · ${row.reference} (${ref}) is no longer valid (canceled or expired at Stripe) — balance collection goes on as usual`, now);
      return { kind: "released" };
    });
  }
  if (verdict === "missing") {
    // not at Stripe for this key: the money may be under another account — a money hold, never released or recorded
    // (an `authorized` hold the PMS never sent a capture for: `uncaptured` — the PMS cannot have captured it)
    const uncaptured = row.status === "authorized" && (row.capture_sent_at === null || row.capture_sent_at === undefined);
    return tx(async (client) => {
      const held = await holdIntent(client, owner, { bookingId: Number(row.booking_id), bookingReference: String(row.reference), intent: missingIntent(ref), amountCents: Number(row.amount_cents), now, what: AUTHORIZATION_WHAT, uncaptured });
      if (held.kind === "held") await clearAuthorizationRef(client, owner, ref);
      return { kind: held.kind === "held" ? "unknown" : "settled" };
    });
  }
  const amount = Number(intent.amount_received ?? intent.amount ?? row.amount_cents);
  if (verdict === "hold") {
    return tx(async (client) => {
      const held = await holdIntent(client, owner, { bookingId: Number(row.booking_id), bookingReference: String(row.reference), intent, amountCents: amount, now, what: AUTHORIZATION_WHAT });
      if (held.kind === "held") await clearAuthorizationRef(client, owner, ref);
      return { kind: held.kind === "held" ? "unknown" : "settled" };
    });
  }
  // captured and clean
  if ((await tx((c) => sameStayBookings(c, owner, Number(row.booking_id)))).length > 1) {
    return tx(async (client) => {
      await client.query(`SELECT id FROM bookings WHERE owner_id=$1 AND id=$2 FOR UPDATE`, [owner, row.booking_id]);
      const u = await client.query(`UPDATE payment_transactions SET status='unknown',amount_cents=$2 WHERE id=$1 AND status IN ('authorized','capturing') RETURNING id`, [row.id, amount]);
      if (!u.rowCount) return { kind: "settled" };
      if (!(await client.query(`SELECT 1 FROM balance_collection_attempts WHERE owner_id=$1 AND booking_id=$2 AND status='unknown' AND provider_reference=$3 LIMIT 1`, [owner, row.booking_id, ref])).rowCount) {
        await client.query(`INSERT INTO balance_collection_attempts(owner_id,booking_id,amount_cents,status,provider_reference,created_at) VALUES($1,$2,$3,'unknown',$4,$5)`, [owner, row.booking_id, amount, ref, now]);
      }
      await clearAuthorizationRef(client, owner, ref);
      await sessionDepositNotice(client, owner, { ...row, amount_cents: amount }, now, { capture_method: "manual", ...intent });
      return { kind: "unknown" };
    });
  }
  return tx(async (client) => {
    const b = (await client.query(LEDGER_LOCK, [owner, row.booking_id])).rows[0];
    if (!b) return { kind: "settled" };
    const u = await client.query(`UPDATE payment_transactions SET status='succeeded',amount_cents=$2 WHERE id=$1 AND status IN ('authorized','capturing') RETURNING id`, [row.id, amount]);
    if (!u.rowCount) return { kind: "settled" };
    await postLedgerPayment(client, owner, b, ref, amount, { description: "Stripe capture", actor: "stripe", now });
    await clearAuthorizationRef(client, owner, ref);
    await notify(client, owner, b.id, `Καταγράφηκε η είσπραξη της εγγύησης ${euro(amount)} · ${b.reference} (${ref}) — το Stripe τη δείχνει ολοκληρωμένη`, `Card hold capture ${euro(amount)} · ${b.reference} (${ref}) recorded — Stripe shows it completed`, now);
    return { kind: "succeeded", booking: b };
  });
}
