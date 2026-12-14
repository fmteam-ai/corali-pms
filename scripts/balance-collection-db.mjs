// Database steps of automatic balance collection (run-balance-collection.mjs); each runs inside the caller's transaction.
import { deadlineExpired, deadlineLabel } from "./balance-collection-core.mjs";
import { guestMessaging } from "./automation-core.mjs";
import { overpaymentNotice, paymentInProgress } from "./payment-progress-core.mjs";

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
  const expire = await revokeOpenLinks(client, owner, booking.id);
  await client.query(`INSERT INTO balance_payment_links(owner_id,booking_id,token_hash,token_encrypted,status,expires_at,created_at) VALUES($1,$2,$3,$4,'active',$5,$6)`, [owner, booking.id, tokenHash, tokenSealed, deadline, now]);
  await client.query(`UPDATE bookings SET balance_deadline_at=$1,version=version+1 WHERE owner_id=$2 AND id=$3`, [deadline, owner, booking.id]);
  await client.query(`INSERT INTO balance_collection_attempts(owner_id,booking_id,amount_cents,status,error,created_at) VALUES($1,$2,$3,'payment_requested',$4,$5)`, [owner, booking.id, amount, reason, now]);
  await notify(client, owner, booking.id,
    `Αποτυχία χρέωσης υπολοίπου ${euro(amount)} · ${booking.reference} (${reasonEl(reason)}) · στάλθηκε σύνδεσμος πληρωμής, αυτόματη ακύρωση αν δεν εξοφληθεί έως ${deadlineLabel(deadline, "el")}`,
    `Balance charge failed ${euro(amount)} · ${booking.reference} (${reason}) · payment link sent, automatic cancellation if unpaid by ${deadlineLabel(deadline, "en")}`, now);
  const queued = await queueGuest(client, owner, booking, "payment_failed", { deadline, amountCents: amount });
  return { queued, expire };
}

/**
 * Whether a booking past its payment deadline is cancelled now (call with the transaction open):
 * "cancel"; "cleared" when nothing is owed any more (deadline removed, booking kept); "skip" when not due, or a payment
 * is on its way (payment-progress-core: Stripe page open or completed and awaiting the bank, card payment processing,
 * PMS card charge with an unknown result). A link paid for less than the balance keeps the deadline (lib/balance-webhook).
 */
export async function cancelVerdict(client, owner, bookingId, now = Date.now()) {
  const locked = (await client.query(`SELECT status,balance_cents,balance_deadline_at FROM bookings WHERE owner_id=$1 AND id=$2 FOR UPDATE`, [owner, bookingId])).rows[0];
  if (!locked || locked.balance_deadline_at === null) return "skip";
  if (!(Number(locked.balance_cents) > 0)) {
    await client.query(`UPDATE bookings SET balance_deadline_at=NULL,version=version+1 WHERE owner_id=$1 AND id=$2`, [owner, bookingId]);
    return "cleared";
  }
  if (!deadlineExpired(locked, now)) return "skip";
  return (await paymentInProgress(client, owner, bookingId, now)) ? "skip" : "cancel";
}

/** Deadlines of bookings that owe nothing any more (paid by any path) are removed; returns how many. */
export async function clearSettledDeadlines(client, owner) {
  return (await client.query(`UPDATE bookings SET balance_deadline_at=NULL,version=version+1 WHERE owner_id=$1 AND balance_deadline_at IS NOT NULL AND balance_cents<=0`, [owner])).rowCount;
}

/**
 * A succeeded Stripe card payment (automatic balance charge, or a PMS charge that was processing): payment transaction,
 * folio line, balance; a balance at zero ends any payment deadline. Idempotent on the PaymentIntent id.
 */
export async function recordCardPayment(client, owner, bookingId, intentId, amount, { description, actor, now = Date.now() }) {
  const before = (await client.query(`SELECT reference,balance_cents FROM bookings WHERE owner_id=$1 AND id=$2 FOR UPDATE`, [owner, bookingId])).rows[0];
  const t = await client.query(
    `INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,currency,created_at) VALUES($1,$2,'stripe',$3,'payment','succeeded',$4,'EUR',$5)
     ON CONFLICT(provider,provider_reference) DO UPDATE SET status='succeeded',amount_cents=EXCLUDED.amount_cents WHERE payment_transactions.status<>'succeeded' RETURNING id`,
    [owner, bookingId, intentId, amount, now],
  );
  if (!t.rowCount) return false;
  const f = await client.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,category,description,amount_cents,payer,actor_id,created_at,payment_method,receipt_reference) VALUES($1,$2,'payment','other',$3,$4,'guest',$5,$6,'stripe',$7) ON CONFLICT DO NOTHING RETURNING id`, [owner, bookingId, description, -amount, actor, now, intentId]);
  if (f.rowCount) {
    await client.query(`UPDATE bookings SET balance_cents=GREATEST(0,balance_cents-$1::bigint),balance_deadline_at=CASE WHEN balance_cents-$1::bigint<=0 THEN NULL ELSE balance_deadline_at END,version=version+1 WHERE owner_id=$2 AND id=$3`, [amount, owner, bookingId]);
    // more than was owed just before (also paid by link or in cash meanwhile): reception checks for a refund
    const over = before ? overpaymentNotice({ amount, balanceBefore: Number(before.balance_cents), reference: String(before.reference) }) : null;
    if (over) await notify(client, owner, bookingId, over.titleEl, over.titleEn, now);
  }
  return true;
}

/** Automatic balance charge succeeded. */
export async function recordAutoCharge(client, owner, booking, intentId, amount, now = Date.now()) {
  if (!(await recordCardPayment(client, owner, booking.id, intentId, amount, { description: "Αυτόματη χρέωση υπολοίπου / Automatic balance charge", actor: "auto-balance", now }))) return false;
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
