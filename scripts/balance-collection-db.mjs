// Database steps of automatic balance collection (run-balance-collection.mjs); each runs inside the caller's transaction.
import { randomUUID } from "node:crypto";
import { attemptAllowed, balanceChargeForm, deadlineExpired, deadlineLabel } from "./balance-collection-core.mjs";
import { guestMessaging } from "./automation-core.mjs";
import { overpaymentNotice, paymentInProgress, releaseStaleCheckouts } from "./payment-progress-core.mjs";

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

// ---------------- Automatic charge as an operation (autoop_…) ----------------
// Like a PMS card charge (lib/pms-card-charge): (1) under the booking lock, re-read the balance, check that no payment is
// on its way and write a `pending` operation `autoop_<uuid>` that counts as «payment in progress» for every other path
// (PMS charge, folio, guest link, automatic cancellation); (2) call Stripe outside the transaction with a key derived
// from the operation; (3) record the answer. No answer (network error, Stripe down) leaves the operation pending; the
// next run looks it up at Stripe (list by customer, consistent, unlike search) and records it, or after
// AUTO_OPERATION_STALE_MS marks it `unknown` for staff to check.

/** Stripe keeps an idempotency key for 24 hours: an older unresolved operation is never retried blindly. */
export const AUTO_OPERATION_STALE_MS = 23 * 3600_000;
/** A create may still be on its way to Stripe for a while: "not found" proves it never arrived only after this. */
export const AUTO_LOOKUP_TRUSTED_AFTER_MS = 10 * 60_000;

/** The PaymentIntent of an operation: `{ intent }` found, `{ intent: null }` provably absent, null when it cannot be told. */
export async function findOperationByList(stripe, customer, operation, createdAt) {
  if (!customer) return null;
  const page = await stripe.listIntents({ customer: String(customer), createdGte: Math.floor(Number(createdAt) / 1000) - 60 }).catch(() => null);
  if (!page || !Array.isArray(page.data)) return null;
  const intent = page.data.find((x) => x?.metadata?.pms_operation === operation) ?? null;
  return intent || !page.has_more ? { intent } : null;
}

const BOOKING_LOCK = `SELECT id,reference,status,check_in,check_out,guest_name,guest_email,guest_phone,whatsapp_opt_in,channel,guest_language,balance_cents,balance_deadline_at,payment_provider,payment_customer_ref,payment_method_ref FROM bookings WHERE owner_id=$1 AND id=$2 FOR UPDATE`;

/**
 * Step 1, in the caller's transaction: what to do for a booking due for collection. `skip` (paid or changed meanwhile,
 * a payment on its way, attempts used up), `no_card` (attempt written; the caller sends the payment link) or `charge`
 * with the pending operation just written.
 */
export async function beginAutoCharge(client, owner, bookingId, { hasKey = true, now = Date.now() } = {}) {
  const b = (await client.query(BOOKING_LOCK, [owner, bookingId])).rows[0];
  if (!b || b.status !== "confirmed" || !(Number(b.balance_cents) > 0) || b.balance_deadline_at !== null) return { kind: "skip", reason: "not_due" };
  await releaseStaleCheckouts(client, owner, bookingId, now);
  if (await paymentInProgress(client, owner, bookingId, now)) return { kind: "skip", reason: "in_progress" };
  const amount = Number(b.balance_cents);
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
  if (!op || op.status !== "pending") return { kind: "settled" };
  if (intent.status === "succeeded" || intent.status === "processing") {
    // the operation row becomes the PaymentIntent's row (unless the PaymentIntent was somehow recorded already)
    const taken = await client.query(`SELECT 1 FROM payment_transactions WHERE provider='stripe' AND provider_reference=$1 AND id<>$2`, [intent.id, opId]);
    if (taken.rowCount) await client.query(`UPDATE payment_transactions SET status='replaced' WHERE id=$1`, [opId]);
    else await client.query(`UPDATE payment_transactions SET provider_reference=$1 WHERE id=$2`, [intent.id, opId]);
    if (intent.status === "succeeded") {
      await recordAutoCharge(client, owner, b, intent.id, Number(intent.amount_received ?? intent.amount ?? op.amount_cents), now);
      return { kind: "succeeded", booking: b };
    }
    await client.query(`UPDATE payment_transactions SET status='processing' WHERE provider='stripe' AND provider_reference=$1 AND status='pending'`, [intent.id]);
    await recordProcessing(client, owner, b, intent.id, Number(op.amount_cents), now);
    return { kind: "processing", booking: b };
  }
  const reason = String(intent.last_payment_error?.decline_code ?? intent.last_payment_error?.code ?? intent.status).slice(0, 120);
  return failAutoOperation(client, owner, b, opId, Number(op.amount_cents), reason, intent.id ?? null, now);
}

/** The operation failed at Stripe (declined, authentication needed…): closed, attempt `failed`; the caller sends the link. */
export async function failAutoOperation(client, owner, booking, opId, amount, reason, reference, now = Date.now()) {
  const u = await client.query(`UPDATE payment_transactions SET status='failed' WHERE id=$1 AND status='pending' RETURNING id`, [opId]);
  if (!u.rowCount) return { kind: "settled" };
  await client.query(`INSERT INTO balance_collection_attempts(owner_id,booking_id,amount_cents,status,provider_reference,error,created_at) VALUES($1,$2,$3,'failed',$4,$5,$6)`, [owner, booking.id, amount, reference, reason, now]);
  return { kind: "failed", booking, amount, reason };
}

/** Automatic charges whose Stripe answer never arrived (pending `autoop_…`), with what is needed to look them up. */
export async function pendingAutoOperations(client, owner) {
  return (await client.query(`SELECT t.id,t.booking_id,t.provider_reference,t.amount_cents,t.created_at,b.reference,b.payment_customer_ref FROM payment_transactions t JOIN bookings b ON b.owner_id=t.owner_id AND b.id=t.booking_id WHERE t.owner_id=$1 AND t.provider='stripe' AND t.kind='payment' AND t.status='pending' AND t.provider_reference LIKE 'autoop\\_%' ORDER BY t.id`, [owner])).rows;
}

/** No result after AUTO_OPERATION_STALE_MS: `unknown`, staff are told to check Stripe, no further automatic attempt. */
export async function markAutoOperationUnknown(client, owner, row, now = Date.now()) {
  await client.query(`SELECT id FROM bookings WHERE owner_id=$1 AND id=$2 FOR UPDATE`, [owner, row.booking_id]);
  const u = await client.query(`UPDATE payment_transactions SET status='unknown' WHERE id=$1 AND status='pending' RETURNING id`, [row.id]);
  if (!u.rowCount) return false;
  await client.query(`INSERT INTO balance_collection_attempts(owner_id,booking_id,amount_cents,status,provider_reference,created_at) VALUES($1,$2,$3,'unknown',$4,$5)`, [owner, row.booking_id, Number(row.amount_cents), row.provider_reference, now]);
  await notify(client, owner, row.booking_id, `ΕΛΕΓΞΤΕ στο Stripe την αυτόματη χρέωση υπολοίπου ${euro(row.amount_cents)} · ${row.reference}: άγνωστο αποτέλεσμα · αν δεν χρεώθηκε, χρεώστε ή στείλτε σύνδεσμο από το PMS`, `CHECK in Stripe the automatic balance charge ${euro(row.amount_cents)} · ${row.reference}: result unknown · if not charged, charge or send a link from the PMS`, now);
  return true;
}

/**
 * One booking due for collection, end to end (step 1 → Stripe → step 3). `stripe` is { createIntent(form, key),
 * listIntents({ customer, createdGte }) }; createIntent resolves to { ok, status, body } and throws on a network error.
 * Returns the outcome for the run: charged / processing / failed (send the link) / no_card (send the link) / pending /
 * skip.
 */
export async function collectBooking(tx, stripe, owner, bookingId, { hasKey = true, now = Date.now() } = {}) {
  const step = await tx((client) => beginAutoCharge(client, owner, bookingId, { hasKey, now }));
  if (step.kind !== "charge") return step;
  const form = balanceChargeForm(step.booking, step.op.amount);
  form.set("metadata[pms_operation]", step.op.reference);
  const answer = classifyCreate(await stripe.createIntent(form, `corali-${step.op.reference}`).catch(() => null));
  if (answer.kind === "unknown") return { kind: "pending", booking: step.booking, amount: step.op.amount };
  if (answer.kind === "failed") return tx((client) => failAutoOperation(client, owner, step.booking, step.op.id, step.op.amount, answer.reason, answer.reference, now));
  return tx((client) => settleAutoOperation(client, owner, bookingId, step.op.id, answer.intent, now));
}

/**
 * A pending operation from an earlier run: found at Stripe → recorded; provably never made (and old enough) →
 * `abandoned` (the booking is due again); older than AUTO_OPERATION_STALE_MS → `unknown`; otherwise left pending.
 */
export async function resolveAutoOperation(tx, stripe, owner, row, now = Date.now()) {
  const age = now - Number(row.created_at);
  const found = await findOperationByList(stripe, row.payment_customer_ref, String(row.provider_reference), Number(row.created_at));
  if (found?.intent) return tx((client) => settleAutoOperation(client, owner, Number(row.booking_id), Number(row.id), found.intent, now));
  if (age > AUTO_OPERATION_STALE_MS) return (await tx((client) => markAutoOperationUnknown(client, owner, row, now))) ? { kind: "unknown" } : { kind: "settled" };
  if (found && age > AUTO_LOOKUP_TRUSTED_AFTER_MS) {
    const u = await tx((client) => client.query(`UPDATE payment_transactions SET status='abandoned' WHERE id=$1 AND status='pending'`, [row.id]));
    return { kind: u.rowCount ? "abandoned" : "settled" };
  }
  return { kind: "pending" };
}
