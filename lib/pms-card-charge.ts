import { randomUUID } from "node:crypto";
import { statementSuffix } from "./payment-wait-i18n.ts";
import type { PoolClient } from "pg";
import type Stripe from "stripe";
import { ensureFolio, recalcAfterPayment } from "@/lib/folio-db";
import { sessionDepositShares } from "@/lib/booking-fulfillment";
import { pushNotification } from "@/lib/pms-notifications";
import { AUTHORIZATION_WHAT, CAPTURE_REREAD_AFTER_MS, STRIPE_LOOKUP_MAX_PAGES, STRIPE_LOOKUP_SKEW_S, UNKNOWN_CHARGE_NOTICE, authorizationVerdict, clearAuthorizationRef, disputeHold, holdIntent, holdProblemOperation, intentMoneyProblem, missingIntent, openAuthorization, overpaymentNotice, paymentInProgress, paymentsInProgress, releaseAuthorizationRow, releaseStaleCheckouts, restoreAuthorization, sameStaySql, staleCheckouts, stripeReadForbidden, stripeReadMissing, forbiddenIntent, unknownCardCharges } from "../scripts/payment-progress-core.mjs";

// Stripe "virtual terminal" money moves, each in three steps so a card is never charged inside a database transaction:
// (1) under the booking lock, check and write a pending operation; (2) call Stripe with a key that stays the same for that
// operation (a retry after a timeout or a failed save replays the same charge instead of charging again); (3) record.

type Q = Pick<PoolClient, "query">;
type Tx = <T>(fn: (c: Q) => Promise<T>) => Promise<T>;
/**
 * `CONFIRM_DISPUTE_HOLD:<cents>` for a dispute hold, `CONFIRM_DISPUTE_HOLD:<cents>:close` for a close hold (a capture
 * Stripe no longer finds was closed — payment-progress-core disputeHold `kind`): the panel words its prompt by the kind.
 */
const disputeHoldConfirmation = (hold: { amountCents: number; kind: string }) => `CONFIRM_DISPUTE_HOLD:${hold.amountCents}${hold.kind === "close_hold" ? ":close" : ""}`;
export type PaymentIntentsApi = Pick<Stripe["paymentIntents"], "create" | "retrieve" | "capture" | "cancel" | "list">;
type Intent = { id: string; status: string; amount?: number | null; amount_received?: number | null; currency?: string; latest_charge?: unknown; metadata?: Record<string, string> | null; last_payment_error?: { code?: string | null; decline_code?: string | null } | null };
/**
 * `confirmInProgress`: staff saw the «payment in progress» warning (guest's balance page) and charge anyway;
 * `confirmUnknown`: staff saw the «unknown card charge» warning (the card may already have been charged) and charge anyway;
 * `confirmDisputeHold`: staff saw the «payment dispute» warning (a disputed payment of the stay is with the bank) and charge anyway;
 * `confirmAuthorizationOpen`: staff saw the «open card hold» warning (a hold on the card of the stay, not yet captured or
 * released: capturing it later would charge the guest again) and charge anyway.
 */
type Charge = { ownerId: string; actor: string; bookingId: number; amountCents: number; companyName: string; metadata: Record<string, string>; now?: number; confirmInProgress?: boolean; confirmUnknown?: boolean; confirmDisputeHold?: boolean; confirmAuthorizationOpen?: boolean; checkoutSessions?: StaleCheckoutSessions | null };
/**
 * Stripe Checkout Sessions, to ask about a guest's balance page past its expiry before it stops counting as a payment on
 * its way (payment-progress-core releaseStaleCheckouts); missing = such a page stays «in progress».
 */
export type StaleCheckoutSessions = Pick<Stripe["checkout"]["sessions"], "retrieve" | "expire">;

/** Stripe keeps an idempotency key for 24 hours: an older unfinished operation is never replayed blindly. */
export const STALE_OPERATION_MS = 23 * 3600_000;
/** A charge may still be on its way to Stripe for a while: "not found" proves an operation never reached Stripe only after this. */
export const LOOKUP_TRUSTED_AFTER_MS = 10 * 60_000;
const euro = (c: number) => `€${(c / 100).toFixed(2)}`;
const BOOKING = `SELECT id,reference,total_cents,balance_cents,check_in,check_out,folio_initialized_at,created_at,status,stripe_authorization_ref,stripe_authorized_cents,payment_customer_ref,payment_method_ref FROM bookings WHERE owner_id=$1 AND id=$2 FOR UPDATE`;

/** Card error from Stripe that means no money moved (declined, authentication needed): the operation is closed. */
function definitiveDecline(e: unknown) {
  const err = e as { type?: string; code?: string };
  return err?.type === "StripeCardError" || err?.code === "authentication_required";
}

/** A Stripe card payment on the ledger (booking locked here): folio set up once, one line per PaymentIntent, total and balance recomputed, overpayment flagged. Returns whether the line was new. */
export async function recordPayment(c: Q, ownerId: string, bookingId: number, reference: string, amount: number, description: string, actor: string) {
  const b = (await c.query(BOOKING, [ownerId, bookingId])).rows[0];
  if (!b) throw Error("NOT_FOUND");
  await ensureFolio(c, ownerId, b);
  const f = await c.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,category,description,amount_cents,payer,actor_id,created_at,payment_method,receipt_reference) VALUES($1,$2,'payment','other',$3,$4,'guest',$5,$6,'stripe',$7) ON CONFLICT DO NOTHING RETURNING id`, [ownerId, bookingId, description, -amount, actor, Date.now(), reference]);
  await recalcAfterPayment(c, ownerId, bookingId, amount, Boolean(f.rowCount));
  // more than was owed just before (e.g. the guest also paid by link or in cash): reception checks for a refund
  const over = f.rowCount ? overpaymentNotice({ amount, balanceBefore: Number(b.balance_cents), reference: String(b.reference) }) : null;
  if (over) await pushNotification(c, ownerId, { kind: "payment", ...over, link: `/pms/reservations/${bookingId}` });
  return Boolean(f.rowCount);
}

/**
 * Stripe answered for an operation: record it as paid, processing or failed. The same row may be an automatic balance
 * charge (scripts/run-balance-collection): its collection attempt is closed too, and a failed one leaves a
 * `request_due` attempt so the next run sends the guest the payment link with the 48-hour deadline.
 */
async function settle(tx: Tx, o: Charge, opId: number, intent: Intent) {
  if (intent.status === "succeeded") {
    const amount = Number(intent.amount_received ?? intent.amount ?? o.amountCents);
    await tx(async (c) => {
      await c.query(`SELECT id FROM bookings WHERE owner_id=$1 AND id=$2 FOR UPDATE`, [o.ownerId, o.bookingId]);
      // `abandoned`: the hourly run found no charge while this replay was on its way to Stripe; Stripe's answer wins
      const u = await c.query(`UPDATE payment_transactions SET provider_reference=$1,status='succeeded',amount_cents=$2 WHERE id=$3 AND status IN ('pending','processing','abandoned') RETURNING id`, [intent.id, amount, opId]);
      if (!u.rowCount) return;
      await recordPayment(c, o.ownerId, o.bookingId, intent.id, amount, "Stripe card charge (PMS)", o.actor);
      await c.query(`UPDATE balance_collection_attempts SET status='succeeded' WHERE owner_id=$1 AND booking_id=$2 AND provider_reference=$3 AND status='processing'`, [o.ownerId, o.bookingId, intent.id]);
    });
    return { status: "succeeded" as const, reference: intent.id };
  }
  if (intent.status === "processing") {
    await tx((c) => c.query(`UPDATE payment_transactions SET provider_reference=$1,status='processing' WHERE id=$2 AND status IN ('pending','abandoned')`, [intent.id, opId]));
    return { status: "processing" as const, reference: intent.id };
  }
  const reason = String(intent.last_payment_error?.decline_code ?? intent.last_payment_error?.code ?? intent.status).slice(0, 120);
  await tx(async (c) => {
    await c.query(`SELECT id FROM bookings WHERE owner_id=$1 AND id=$2 FOR UPDATE`, [o.ownerId, o.bookingId]);
    const u = await c.query(`UPDATE payment_transactions SET status='failed' WHERE id=$1 AND status IN ('pending','processing') RETURNING id`, [opId]);
    const a = await c.query(`UPDATE balance_collection_attempts SET status='failed',error=$4 WHERE owner_id=$1 AND booking_id=$2 AND provider_reference=$3 AND status='processing' RETURNING amount_cents`, [o.ownerId, o.bookingId, intent.id, reason]);
    if (u.rowCount && a.rowCount && intent.metadata?.kind === "balance_auto") {
      await c.query(`INSERT INTO balance_collection_attempts(owner_id,booking_id,amount_cents,status,provider_reference,error,created_at) VALUES($1,$2,$3,'request_due',$4,$5,$6)`, [o.ownerId, o.bookingId, Number(a.rows[0].amount_cents), intent.id, reason, Date.now()]);
      await pushNotification(c, o.ownerId, { kind: "payment", titleEl: `Η αυτόματη χρέωση υπολοίπου ${euro(Number(a.rows[0].amount_cents))} δεν ολοκληρώθηκε (${reason}) · ο σύνδεσμος πληρωμής στέλνεται στην επόμενη εκτέλεση`, titleEn: `The automatic balance charge ${euro(Number(a.rows[0].amount_cents))} did not complete (${reason}) · the payment link is sent on the next run`, link: `/pms/reservations/${o.bookingId}` });
    }
  });
  throw Error(intent.status === "requires_action" ? "AUTHENTICATION_REQUIRED" : "CHARGE_FAILED");
}

const closedByStripe = (e: unknown) => e instanceof Error && ["CHARGE_FAILED", "AUTHENTICATION_REQUIRED"].includes(e.message);

/**
 * The PaymentIntent Stripe made for an operation: `{ intent }` found, `{ intent: null }` provably never made (every page
 * read), null when it cannot be told (no saved customer, Stripe unreachable, more than STRIPE_LOOKUP_MAX_PAGES pages).
 * Listed by the booking's Stripe customer from STRIPE_LOOKUP_SKEW_S before the operation (our clock and Stripe's may
 * differ) and matched on its metadata: a list is read-after-write consistent, a search is not (and may be unavailable).
 * `latest_charge` is expanded: a refunded / disputed match is held, never recorded (settleFound).
 */
async function findOperationIntent(intents: PaymentIntentsApi, operation: string, customer: unknown, createdAt: number): Promise<{ intent: Intent | null } | null> {
  if (!customer) return null;
  let startingAfter: string | undefined;
  for (let pageNo = 0; pageNo < STRIPE_LOOKUP_MAX_PAGES; pageNo++) {
    const page = await intents.list({ customer: String(customer), created: { gte: Math.floor(createdAt / 1000) - STRIPE_LOOKUP_SKEW_S }, limit: 100, expand: ["data.latest_charge"], ...(startingAfter ? { starting_after: startingAfter } : {}) }).catch(() => null);
    if (!page) return null;
    const data = page.data as Intent[];
    const intent = data.find((x) => x.metadata?.pms_operation === operation) ?? null;
    if (intent) return { intent };
    if (!page.has_more) return { intent: null };
    startingAfter = data.at(-1)?.id;
    if (!startingAfter) return null;
  }
  return null;
}

/**
 * Stripe's answer for an earlier operation (found by lookup): recorded; then the press is retried or explained. A match
 * refunded (in part or whole), disputed or in another currency is never recorded here: the operation is held as
 * `unknown`, staff told once (payment-progress-core holdProblemOperation, as the run does) — staff resolve it.
 */
async function settleFound(tx: Tx, intents: PaymentIntentsApi, o: Charge, op: { id: number; amount: number; reference: string; bookingReference: string }, intent: Intent, retried: boolean) {
  const opId = op.id, opAmount = op.amount;
  // never recorded unchecked: a succeeded match without its charge object is not settled now (stays pending / unknown)
  if (intent.status === "succeeded" && !(intent.latest_charge && typeof intent.latest_charge === "object")) throw Error("STRIPE_UNREACHABLE");
  if (intent.status === "succeeded" && intentMoneyProblem(intent)) {
    await tx((c) => holdProblemOperation(c, o.ownerId, { id: opId, booking_id: o.bookingId, amount_cents: opAmount, provider_reference: op.reference, reference: op.bookingReference }, intent, Date.now()));
    throw Error("PAYMENT_UNKNOWN");
  }
  const done = await settle(tx, { ...o, amountCents: opAmount }, opId, intent).catch((e) => {
    if (closedByStripe(e)) return null;
    throw e;
  });
  if (done?.status === "processing") throw Error("PAYMENT_PROCESSING");
  // the earlier charge went through: staff look at the new balance before charging again
  if (done || retried) throw Error("PREVIOUS_PAYMENT_SETTLED");
  return chargeSavedCard(tx, intents, o, true);
}

/**
 * Charge the card saved at booking. A retry of an unfinished charge (same amount, still owed) reuses its operation and
 * Stripe key; a charge still processing at the bank blocks new ones until Stripe gives its final result. An unfinished
 * operation that is not replayed (other amount, or more than the balance now owed) is looked up at Stripe first: found,
 * it is recorded; provably never made, it is closed as abandoned.
 */
export async function chargeSavedCard(tx: Tx, intents: PaymentIntentsApi, o: Charge, retried = false, staleAsked = false): Promise<{ status: "succeeded" | "processing"; reference: string }> {
  const now = o.now ?? Date.now();
  const step = await tx(async (c) => {
    const b = (await c.query(BOOKING, [o.ownerId, o.bookingId])).rows[0];
    if (!b) throw Error("NOT_FOUND");
    if (!b.payment_customer_ref || !b.payment_method_ref) throw Error("NO_SAVED_CARD");
    const open = (await c.query(`SELECT id,status,amount_cents,provider_reference,created_at FROM payment_transactions WHERE owner_id=$1 AND booking_id=$2 AND provider='stripe' AND kind='payment' AND status IN ('pending','processing') ORDER BY id DESC LIMIT 1`, [o.ownerId, o.bookingId])).rows[0];
    if (open?.status === "processing") return { kind: "resolve" as const, op: open, card: b };
    // older than Stripe's key window: never replayed; looked up first (below), unknown only when Stripe cannot tell
    if (open && now - Number(open.created_at) > STALE_OPERATION_MS) return { kind: "stale" as const, op: open, card: b };
    // an automatic balance charge (scripts/balance-collection-db) whose Stripe answer is not in yet: never replayed here
    if (open && String(open.provider_reference).startsWith("autoop_")) throw Error("STRIPE_PAYMENT_IN_PROGRESS");
    // a same-amount operation is replayed blindly (same Stripe key) only while recent: an older one is looked up first,
    // so a replay never meets an operation the hourly run already closed (Stripe's answer would be recorded over it
    // while the run, seeing no payment in progress, charged the card too)
    if (open && (Number(open.amount_cents) !== o.amountCents || o.amountCents > Number(b.balance_cents) || now - Number(open.created_at) >= LOOKUP_TRUSTED_AFTER_MS)) return { kind: "lookup" as const, op: open, card: b, sameAmount: Number(open.amount_cents) === o.amountCents };
    if (open) return { kind: "charge" as const, op: open, card: b };
    // a guest's balance page past its expiry: asked at Stripe after this transaction (still «in progress» unless Stripe
    // says it expired — payment-progress-core releaseStaleCheckouts), then the press is checked again
    if (!staleAsked) {
      const stale = await staleCheckouts(c, o.ownerId, o.bookingId, now);
      if (stale.length) return { kind: "stale_checkout" as const, stale };
    }
    // a card charge on its way (no person in the loop to notice a double charge): always refused (an open card hold is
    // asked below instead)
    if (await paymentInProgress(c, o.ownerId, o.bookingId, now, { checkout: false, authorization: false })) throw Error("STRIPE_PAYMENT_IN_PROGRESS");
    if (o.amountCents > Number(b.balance_cents)) throw Error("AMOUNT_EXCEEDS_BALANCE");
    // the guest's balance page is open or awaiting the bank (e.g. SEPA, up to 15 days): staff confirm, a late payment is
    // then flagged as an overpayment («ΕΛΕΓΞΤΕ … πιθανή επιστροφή»)
    if (!o.confirmInProgress) {
      const link = (await paymentsInProgress(c, o.ownerId, o.bookingId, now, { stay: true })).find((p) => p.kind === "link");
      if (link) throw Error(`CONFIRM_PAYMENT_IN_PROGRESS:${link.amountCents}`);
    }
    // a card charge with an unknown result (the card may already have been charged): staff confirm, as for the above
    if (!o.confirmUnknown) {
      const unknown = await unknownCardCharges(c, o.ownerId, o.bookingId);
      if (unknown.length) throw Error(`CONFIRM_UNKNOWN_CHARGE:${unknown.map((x) => x.amountCents).join(",")}`);
    }
    // a disputed payment of the stay (dispute hold): staff confirm, the guest's bank may take this charge back too
    if (!o.confirmDisputeHold) {
      const dispute = await disputeHold(c, o.ownerId, o.bookingId);
      if (dispute) throw Error(disputeHoldConfirmation(dispute));
    }
    // an open card hold of the stay: a capture sent but not confirmed is never charged over (its result comes first);
    // one still held on the card: staff confirm (capture or release it first is the normal way)
    const authorization = await openAuthorization(c, o.ownerId, o.bookingId);
    if (authorization?.status === "capturing") throw Error("CAPTURE_PENDING");
    if (authorization && !o.confirmAuthorizationOpen) throw Error(`CONFIRM_AUTHORIZATION_OPEN:${authorization.amountCents}`);
    const op = (await c.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,currency,created_at) VALUES($1,$2,'stripe',$3,'payment','pending',$4,'EUR',$5) RETURNING id,status,amount_cents,provider_reference,created_at`, [o.ownerId, o.bookingId, `pmsop_${randomUUID()}`, o.amountCents, now])).rows[0];
    return { kind: "charge" as const, op, card: b };
  });
  if (step.kind === "stale_checkout") {
    await releaseStaleCheckouts(tx, o.ownerId, o.bookingId, now, o.checkoutSessions ?? null, step.stale);
    return chargeSavedCard(tx, intents, o, retried, true);
  }
  const opId = Number(step.op.id), opAmount = Number(step.op.amount_cents);
  if (step.kind === "stale") {
    const found = await findOperationIntent(intents, String(step.op.provider_reference), step.card.payment_customer_ref, Number(step.op.created_at));
    if (found?.intent) return settleFound(tx, intents, o, { id: opId, amount: opAmount, reference: String(step.op.provider_reference), bookingReference: String(step.card.reference) }, found.intent, retried);
    if (found && !retried) {
      // provably never made at Stripe (and too old to still arrive): closed, the press goes on with a new operation
      await tx((c) => c.query(`UPDATE payment_transactions SET status='abandoned' WHERE id=$1 AND status='pending'`, [opId]));
      return chargeSavedCard(tx, intents, o, true);
    }
    await tx(async (c) => {
      await c.query(`SELECT id FROM bookings WHERE owner_id=$1 AND id=$2 FOR UPDATE`, [o.ownerId, o.bookingId]);
      const u = await c.query(`UPDATE payment_transactions SET status='unknown' WHERE id=$1 AND status='pending' RETURNING id`, [opId]);
      if (!u.rowCount) return;
      // its automatic collection stops too (no automatic retry of a charge that may have gone through)
      await c.query(`INSERT INTO balance_collection_attempts(owner_id,booking_id,amount_cents,status,provider_reference,created_at) VALUES($1,$2,$3,'unknown',$4,$5)`, [o.ownerId, o.bookingId, opAmount, step.op.provider_reference, now]);
      await pushNotification(c, o.ownerId, { kind: "payment", titleEl: `ΕΛΕΓΞΤΕ στο Stripe τη χρέωση ${euro(opAmount)} · ${step.card.reference}: άγνωστο αποτέλεσμα · ${UNKNOWN_CHARGE_NOTICE.el}`, titleEn: `CHECK in Stripe the charge ${euro(opAmount)} · ${step.card.reference}: result unknown · ${UNKNOWN_CHARGE_NOTICE.en}`, link: `/pms/reservations/${o.bookingId}` });
    });
    throw Error("PAYMENT_UNKNOWN");
  }
  if (step.kind === "resolve") {
    // the charge expanded: one that succeeded at the bank but was refunded / disputed meanwhile is held, never recorded
    const intent = (await intents.retrieve(String(step.op.provider_reference), { expand: ["latest_charge"] })) as Intent;
    if (intent.status === "processing") throw Error("PAYMENT_PROCESSING");
    // never recorded unchecked: a succeeded answer without its charge is asked again later
    if (intent.status === "succeeded" && !(intent.latest_charge && typeof intent.latest_charge === "object")) throw Error("STRIPE_UNREACHABLE");
    if (intent.status === "succeeded" && intentMoneyProblem(intent)) {
      await tx((c) => holdProblemOperation(c, o.ownerId, { id: opId, booking_id: o.bookingId, amount_cents: opAmount, provider_reference: String(step.op.provider_reference), reference: String(step.card.reference) }, intent, Date.now()));
      throw Error("PAYMENT_UNKNOWN");
    }
    const done = await settle(tx, { ...o, amountCents: opAmount }, opId, intent).catch((e) => {
      if (closedByStripe(e)) return null;
      throw e;
    });
    // the earlier charge went through: staff look at the new balance before charging again
    if (done || retried) throw Error("PREVIOUS_PAYMENT_SETTLED");
    return chargeSavedCard(tx, intents, o, true);
  }
  if (step.kind === "lookup") {
    const found = await findOperationIntent(intents, String(step.op.provider_reference), step.card.payment_customer_ref, Number(step.op.created_at));
    if (found?.intent) return settleFound(tx, intents, o, { id: opId, amount: opAmount, reference: String(step.op.provider_reference), bookingReference: String(step.card.reference) }, found.intent, retried);
    // not (yet) visible at Stripe, or Stripe could not tell: a recent operation may still be on its way, so it is neither
    // replayed nor dropped; one that cannot be looked up is only closed after STALE_OPERATION_MS (unknown, staff check)
    if (!found || now - Number(step.op.created_at) < LOOKUP_TRUSTED_AFTER_MS || retried) throw Error(step.sameAmount ? "PAYMENT_PROCESSING" : `PAYMENT_PENDING:${opAmount}`);
    await tx((c) => c.query(`UPDATE payment_transactions SET status='abandoned' WHERE id=$1 AND status='pending'`, [opId]));
    return chargeSavedCard(tx, intents, o, true);
  }
  const b = step.card;
  let intent: Intent;
  try {
    intent = await intents.create(
      { amount: opAmount, currency: "eur", customer: String(b.payment_customer_ref), payment_method: String(b.payment_method_ref), off_session: true, confirm: true, description: `${b.reference} · ${o.companyName}`, ...(statementSuffix(String(b.reference)) ? { statement_descriptor_suffix: statementSuffix(String(b.reference))! } : {}), metadata: { ...o.metadata, pms_operation: String(step.op.provider_reference), booking_reference: String(b.reference) } },
      { idempotencyKey: `corali-${step.op.provider_reference}` },
    );
  } catch (e) {
    // declined: closed; anything else (timeout, Stripe down) stays pending and the next try replays the same key
    if (definitiveDecline(e)) await tx((c) => c.query(`UPDATE payment_transactions SET status='failed' WHERE id=$1 AND status='pending'`, [opId]));
    throw e;
  }
  // a succeeded answer (also an idempotent replay of a charge made earlier with this key) is re-read with its charge
  // first: one refunded / disputed since is a money hold (unknown row under its PaymentIntent id), never recorded
  if (intent.status === "succeeded") {
    const checked = await expandedIntent(intents, intent.id);
    // Stripe took the charge but cannot be asked now: the operation stays pending (a retry replays the same key and
    // checks again; the hourly run looks it up, charge expanded)
    if (!checked) throw Error("STRIPE_UNREACHABLE");
    if (checked.status === "succeeded" && intentMoneyProblem(checked)) {
      await tx((c) => holdProblemOperation(c, o.ownerId, { id: opId, booking_id: o.bookingId, amount_cents: opAmount, provider_reference: String(step.op.provider_reference), reference: String(b.reference) }, checked, Date.now()));
      throw Error("PAYMENT_UNKNOWN");
    }
    if (checked.status === "succeeded") intent = checked;
  }
  return settle(tx, o, opId, intent);
}

/** The PaymentIntent with its latest charge expanded (refunds, dispute), or null when Stripe cannot be asked. */
async function expandedIntent(intents: PaymentIntentsApi, id: string): Promise<Intent | null> {
  const intent = (await intents.retrieve(id, { expand: ["latest_charge"] }).catch(() => null)) as Intent | null;
  return intent && intent.id === id && intent.latest_charge && typeof intent.latest_charge === "object" ? intent : null;
}


/**
 * `confirmInProgress` / `confirmUnknown` / `confirmDisputeHold`: as for a card charge (Charge above) — staff saw the
 * «payment in progress» (balance page open, card charge processing or unanswered), «unknown card charge» or «payment
 * dispute» warning and capture anyway.
 */
type CaptureInput = { ownerId: string; actor: string; bookingId: number; amountCents?: number; confirmExceedsBalance?: boolean; confirmInProgress?: boolean; confirmUnknown?: boolean; confirmDisputeHold?: boolean; now?: number; checkoutSessions?: StaleCheckoutSessions | null };
type Hold = { ref: string; bookingId: number; bookingReference: string; amount: number };

/** Stripe answers that mean the request may still be at work there (another request with the key, a lock, a rate limit): never a refusal. */
const IN_FLIGHT_CODES = ["idempotency_key_in_use", "lock_timeout", "rate_limit"];
/** A Stripe error that proves the capture was refused outright (nothing captured): the hold is offered again. */
function captureRefused(e: unknown) {
  const err = e as { type?: string; code?: string; statusCode?: number };
  if (IN_FLIGHT_CODES.includes(String(err?.code)) || err?.statusCode === 409 || err?.statusCode === 429) return false;
  return (err?.type === "StripeInvalidRequestError" || err?.type === "StripeCardError") && err?.code !== "payment_intent_unexpected_state";
}

/** The row statuses of a hold still open (or held for staff): any other status means the hold has left for good. */
const OPEN_HOLD = ["authorized", "capturing", "unknown"];
/**
 * A row the hold has left for good (succeeded, released, reviewed, failed, refunded… — anything not OPEN_HOLD): the
 * reservation stops offering it (stay-wide), the press is answered with that.
 */
export const settledHold = (status: unknown) => !OPEN_HOLD.includes(String(status));

/**
 * The PaymentIntent re-read with its charge expanded: the intent, missingIntent(ref) when Stripe says it is not there for
 * this key (stripeReadMissing: 404 resource_missing only), forbiddenIntent(ref) when the key may not read it (401 / 403),
 * or null when Stripe did not answer.
 */
async function rereadIntent(intents: PaymentIntentsApi, ref: string): Promise<Intent | ReturnType<typeof missingIntent> | ReturnType<typeof forbiddenIntent> | null> {
  try {
    return (await intents.retrieve(ref, { expand: ["latest_charge"] })) as Intent;
  } catch (e) {
    return stripeReadMissing(e) ? missingIntent(ref) : stripeReadForbidden(e) ? forbiddenIntent(ref) : null;
  }
}

/**
 * The captured hold on the ledger (booking locked): its row `succeeded` with the amount Stripe captured — from
 * `capturing`, or `authorized` (a capture whose own answer was lost, found by a re-read) — the payment posted, the hold no
 * longer offered. A multi-room online booking (one reservation per room of a checkout session) gets the amount split per
 * room as online fulfilment splits a deposit (lib/booking-fulfillment sessionDepositShares, `<pi>#<n>`), exactly as a held
 * deposit is recorded by staff («Η χρέωση έγινε»). Idempotent: recorded once.
 */
async function recordCapture(c: Q, ownerId: string, hold: Hold, captured: number, actor: string) {
  const locked = (await c.query(`SELECT id FROM bookings WHERE owner_id=$1 AND id=$2 FOR UPDATE`, [ownerId, hold.bookingId])).rows[0];
  if (!locked) throw Error("NOT_FOUND");
  const row = (await c.query(`SELECT id,status FROM payment_transactions WHERE provider='stripe' AND provider_reference=$1 FOR UPDATE`, [hold.ref])).rows[0];
  if (row && !["capturing", "authorized"].includes(String(row.status))) {
    await clearAuthorizationRef(c, ownerId, hold.ref);
    if (row.status === "succeeded") return;
    throw Error(row.status === "unknown" ? "PAYMENT_UNKNOWN" : "NO_AUTHORIZATION");
  }
  if (row) await c.query(`UPDATE payment_transactions SET status='succeeded',amount_cents=$2 WHERE id=$1`, [row.id, captured]);
  else await c.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,currency,created_at) VALUES($1,$2,'stripe',$3,'payment','succeeded',$4,'EUR',$5)`, [ownerId, hold.bookingId, hold.ref, captured, Date.now()]);
  const shares = await sessionDepositShares(c, ownerId, hold.bookingId, captured);
  if (shares) {
    for (const share of shares) if (share.cents > 0) await recordPayment(c, ownerId, share.bookingId, `${hold.ref}#${share.index + 1}`, share.cents, "Stripe capture", actor);
  } else await recordPayment(c, ownerId, hold.bookingId, hold.ref, captured, "Stripe capture", actor);
  await clearAuthorizationRef(c, ownerId, hold.ref);
}

/**
 * Captured at Stripe but not recordable (refunded / disputed / other currency, or not verifiable), or not found at Stripe
 * at all (missingIntent: `AUTHORIZATION_MISSING`): a money hold, no longer offered.
 */
async function holdCapture(tx: Tx, ownerId: string, hold: Hold, intent: Intent | { id: string; unverified: true } | { id: string; missing: true }, amount: number, uncaptured = false): Promise<never> {
  await tx(async (c) => {
    // (`uncaptured`: a release of a hold the PMS never sent a capture for — payment-progress-core AUTHORIZATION_UNCAPTURED)
    await holdIntent(c, ownerId, { bookingId: hold.bookingId, bookingReference: hold.bookingReference, intent, amountCents: amount, now: Date.now(), what: AUTHORIZATION_WHAT, uncaptured });
    await clearAuthorizationRef(c, ownerId, hold.ref);
  });
  throw Error("missing" in intent ? "AUTHORIZATION_MISSING" : "PAYMENT_UNKNOWN");
}

/**
 * A capture sent earlier whose answer never arrived (row `capturing`): Stripe is asked what happened — never a second
 * capture call. Captured and clean → recorded; captured but refunded / disputed → money hold (PAYMENT_UNKNOWN); still held
 * on the card → `authorized` again (CAPTURE_NOT_DONE: staff may capture again); canceled → released
 * (AUTHORIZATION_NOT_CAPTURABLE); not at Stripe for this key → money hold (AUTHORIZATION_MISSING: the money may be under
 * another account — staff close it with «Κλείσιμο ελέγχου» or record it); no answer → stays `capturing` (CAPTURE_PENDING;
 * the hourly run re-reads it too).
 */
async function rereadCapture(tx: Tx, intents: PaymentIntentsApi, o: CaptureInput, hold: Hold) {
  const intent = await rereadIntent(intents, hold.ref);
  const verdict = authorizationVerdict(intent, hold.ref);
  // the key may not read it: nothing is known — stays `capturing`, staff told why
  if (intent && "forbidden" in intent) throw Error("STRIPE_PERMISSION");
  if (verdict === "wait" || !intent) throw Error("CAPTURE_PENDING");
  if ("missing" in intent) return holdCapture(tx, o.ownerId, hold, intent, hold.amount);
  if (verdict === "hold") return holdCapture(tx, o.ownerId, hold, intent, Number(intent.amount_received ?? hold.amount));
  if (verdict === "record") {
    await tx((c) => recordCapture(c, o.ownerId, hold, Number(intent.amount_received ?? hold.amount), o.actor));
    return { action: "capture" as const };
  }
  if (verdict === "authorized") {
    // (read after a capture whose answer was lost: that capture may still land — its time kept, R17)
    await tx((c) => restoreAuthorization(c, o.ownerId, hold.ref, { keepCaptureSent: true }));
    throw Error("CAPTURE_NOT_DONE");
  }
  await tx((c) => releaseAuthorizationRow(c, o.ownerId, hold.ref));
  throw Error("AUTHORIZATION_NOT_CAPTURABLE");
}

/**
 * Capture (part of) a held amount, in three steps like a card charge: (1) under the booking lock, check and mark the
 * authorization row `capturing` (it counts as «payment in progress» for every path: no automatic charge, no payment link,
 * no guest checkout — payment-progress-core openAuthorization); (2) call Stripe outside the transaction; (3) record.
 * - Another payment of the booking on its way (balance page open / awaiting the bank, a card charge processing or not
 *   answered yet), a money hold of the stay or a dispute hold asks staff first, as a card charge does
 *   (`CONFIRM_PAYMENT_IN_PROGRESS:<cents>` / `CONFIRM_UNKNOWN_CHARGE:<cents,…>` / `CONFIRM_DISPUTE_HOLD:<cents>[:close]`).
 * - A capture larger than what the stay still owes (all its reservations) asks staff first
 *   (`CONFIRM_CAPTURE_EXCEEDS_BALANCE:<cents owed>`): it would be an overpayment.
 * - A row already `capturing` (an earlier press whose answer was lost) is re-read at Stripe first, never captured again
 *   blindly (rereadCapture) — once CAPTURE_REREAD_AFTER_MS have passed since capture_sent_at; before, `CAPTURE_PENDING`
 *   without asking Stripe (the capture may still be at work there). A row already settled (succeeded / released /
 *   reviewed) whose reference was left on the reservation: the reference is cleared and the press answered
 *   `authorization_settled`.
 * - The row keeps its created_at (the hold's time, as the Stripe reconciliation windows on it); the capture's own time is
 *   `capture_sent_at` (the run waits CAPTURE_REREAD_AFTER_MS from it before a re-read).
 * - No answer from Stripe (network, timeout, 5xx, rate limit, a lock or the key still in use): the row stays `capturing`
 *   and staff are told the capture is not confirmed (`CAPTURE_PENDING`); the hourly run re-reads it by its PaymentIntent
 *   id. A refusal by Stripe (invalid request, card error) means nothing was captured: `authorized` again, Stripe's error
 *   shown. Not found at Stripe for this key (404 / permission): a money hold (`AUTHORIZATION_MISSING`).
 * - A capture already done at Stripe (a retry after a failed save) is recorded; a canceled hold is released.
 * The capture asks for its charge (`expand: latest_charge`), so a fresh answer is checked as it comes; a replayed answer
 * (Stripe's idempotent replay of an earlier capture, stale) or one without its charge is re-read first. One refunded (in
 * part or whole) or with an open / lost dispute is never recorded — it becomes a money hold (its row `unknown`, staff told
 * once, resolved with «Η χρέωση έγινε» / «Δεν έγινε χρέωση» like any unknown card charge). Captured but not verifiable
 * (Stripe does not answer the re-read): also a money hold (`unverified`, under the PaymentIntent id). Either way the hold
 * is no longer offered for capture (`PAYMENT_UNKNOWN`). A multi-room booking's capture is split per room (recordCapture).
 */
export async function captureAuthorization(tx: Tx, intents: PaymentIntentsApi, o: CaptureInput, staleAsked = false): Promise<Exclude<Awaited<ReturnType<typeof captureAuthorizationOnce>>, { staleCheckouts: unknown }>> {
  const r = await captureAuthorizationOnce(tx, intents, o, staleAsked);
  if (!("staleCheckouts" in r)) return r;
  // a guest's balance page past its expiry: asked at Stripe after the lock, then the press is checked again
  await releaseStaleCheckouts(tx, o.ownerId, o.bookingId, o.now ?? Date.now(), o.checkoutSessions ?? null, r.staleCheckouts);
  return captureAuthorization(tx, intents, o, true);
}

async function captureAuthorizationOnce(tx: Tx, intents: PaymentIntentsApi, o: CaptureInput, staleAsked: boolean) {
  const now = o.now ?? Date.now();
  const step = await tx(async (c) => {
    const b = (await c.query(`SELECT reference,stripe_authorization_ref,stripe_authorized_cents,stripe_authorized_at FROM bookings WHERE owner_id=$1 AND id=$2 FOR UPDATE`, [o.ownerId, o.bookingId])).rows[0];
    if (!b) throw Error("NOT_FOUND");
    if (!b.stripe_authorization_ref) throw Error("NO_AUTHORIZATION");
    const ref = String(b.stripe_authorization_ref), held = Number(b.stripe_authorized_cents);
    const row = (await c.query(`SELECT id,status,amount_cents,created_at,capture_sent_at FROM payment_transactions WHERE provider='stripe' AND provider_reference=$1 FOR UPDATE`, [ref])).rows[0];
    const hold = (amount: number): Hold => ({ ref, bookingId: o.bookingId, bookingReference: String(b.reference), amount });
    if (row && settledHold(row.status)) {
      await clearAuthorizationRef(c, o.ownerId, ref);
      return { kind: "settled" as const, status: String(row.status) };
    }
    // a capture sent less than CAPTURE_REREAD_AFTER_MS ago may still be at work at Stripe (a read would show it still
    // held): not re-read yet, as the run waits
    if (row?.status === "capturing" && now - Number(row.capture_sent_at ?? row.created_at) < CAPTURE_REREAD_AFTER_MS) return { kind: "pending" as const };
    if (row?.status === "capturing") return { kind: "reread" as const, hold: hold(Number(row.amount_cents)) };
    if (row && row.status !== "authorized") throw Error(row.status === "unknown" ? "PAYMENT_UNKNOWN" : "NO_AUTHORIZATION");
    const amount = o.amountCents ?? held;
    if (amount > held) throw Error("AMOUNT_EXCEEDS_AUTHORIZATION");
    // money on its way or held for staff: asked first, as for a card charge (chargeSavedCard); a guest's balance page
    // past its expiry is asked at Stripe after this transaction (captureAuthorization)
    if (!staleAsked) {
      const stale = await staleCheckouts(c, o.ownerId, o.bookingId, now);
      if (stale.length) return { kind: "stale_checkout" as const, stale };
    }
    if (!o.confirmInProgress) {
      const busy = await paymentsInProgress(c, o.ownerId, o.bookingId, now, { stay: true });
      if (busy.length) throw Error(`CONFIRM_PAYMENT_IN_PROGRESS:${busy.reduce((sum, p) => sum + p.amountCents, 0)}`);
    }
    if (!o.confirmUnknown) {
      const unknown = (await unknownCardCharges(c, o.ownerId, o.bookingId)).filter((x) => x.reference !== ref);
      if (unknown.length) throw Error(`CONFIRM_UNKNOWN_CHARGE:${unknown.map((x) => x.amountCents).join(",")}`);
    }
    if (!o.confirmDisputeHold) {
      const dispute = await disputeHold(c, o.ownerId, o.bookingId);
      if (dispute) throw Error(disputeHoldConfirmation(dispute));
    }
    const owed = Number((await c.query(`SELECT COALESCE(SUM(GREATEST(balance_cents,0)),0)::bigint AS owed FROM bookings WHERE owner_id=$1 AND id IN ${sameStaySql("$1", "$2")} AND status<>'cancelled'`, [o.ownerId, o.bookingId])).rows[0].owed);
    if (amount > owed && !o.confirmExceedsBalance) throw Error(`CONFIRM_CAPTURE_EXCEEDS_BALANCE:${owed}`);
    // a re-capture after a restore (an earlier capture's answer was lost, capture_sent_at kept): a new idempotency key,
    // from that earlier capture's time — Stripe would replay a stored 5xx of the first key for 24 h; the same press
    // (or a double click: the second sees `capturing`) keeps one key
    const previous = row?.capture_sent_at == null ? null : Number(row.capture_sent_at);
    if (row) await c.query(`UPDATE payment_transactions SET status='capturing',amount_cents=$2,capture_sent_at=$3 WHERE id=$1`, [row.id, amount, now]);
    else await c.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,currency,created_at,capture_sent_at) VALUES($1,$2,'stripe',$3,'payment','capturing',$4,'EUR',$5,$6)`, [o.ownerId, o.bookingId, ref, amount, Number(b.stripe_authorized_at) || now, now]);
    return { kind: "capture" as const, hold: hold(amount), key: `corali-capture-${ref}-${amount}${previous === null ? "" : `-${previous}`}`, previous };
  });
  if (step.kind === "stale_checkout") return { staleCheckouts: step.stale };
  if (step.kind === "settled") return { action: "authorization_settled" as const, status: step.status };
  if (step.kind === "pending") throw Error("CAPTURE_PENDING");
  const hold = step.hold, ref = hold.ref, amount = hold.amount;
  if (step.kind === "reread") return rereadCapture(tx, intents, o, hold);
  // every restore below (nothing captured by this press): after a restore whose earlier capture's answer was lost, that
  // capture may still land — its capture time is kept (this press's, so the next press gets a new key); cleared only
  // when this was the first capture
  const keep = { keepCaptureSent: step.previous !== null };
  let checked: Intent | null;
  try {
    const intent = (await intents.capture(ref, { amount_to_capture: amount, expand: ["latest_charge"] }, { idempotencyKey: step.key })) as Intent & { lastResponse?: { headers?: Record<string, string> } };
    if (intent.status !== "succeeded") {
      // Stripe answered without capturing: whatever it says is what the row becomes
      if (intent.status === "requires_capture") await tx((c) => restoreAuthorization(c, o.ownerId, ref, keep));
      throw Error("CAPTURE_FAILED");
    }
    const replayed = intent.lastResponse?.headers?.["idempotent-replayed"] === "true";
    const charge = intent.latest_charge && typeof intent.latest_charge === "object" ? (intent.latest_charge as { disputed?: boolean }) : null;
    checked = !replayed && charge && !charge.disputed && intent.id === ref ? intent : await expandedIntent(intents, ref);
  } catch (e) {
    if (e instanceof Error && e.message === "CAPTURE_FAILED") throw e;
    // the PaymentIntent is not at Stripe for this key (404 resource_missing only — account changed?): money may be under
    // the other account — a money hold
    if (stripeReadMissing(e)) return holdCapture(tx, o.ownerId, hold, missingIntent(ref), amount);
    // the key may not capture it (401 / 403): refused before anything was done — offered again, staff told why
    if (stripeReadForbidden(e)) {
      await tx((c) => restoreAuthorization(c, o.ownerId, ref, keep));
      throw Error("STRIPE_PERMISSION");
    }
    if ((e as { code?: string })?.code !== "payment_intent_unexpected_state") {
      // refused outright: nothing captured, offered again; no answer (network, timeout, 5xx, rate limit, lock, key in
      // use): stays `capturing` — the next press and the hourly run ask Stripe first
      if (captureRefused(e)) {
        await tx((c) => restoreAuthorization(c, o.ownerId, ref, keep));
        throw e;
      }
      throw Error("CAPTURE_PENDING");
    }
    // not capturable: already captured (a retry), or canceled — Stripe tells which
    const current = (await intents.retrieve(ref, { expand: ["latest_charge"] }).catch(() => null)) as Intent | null;
    if (current && current.id === ref && current.status === "canceled") {
      await tx((c) => releaseAuthorizationRow(c, o.ownerId, ref));
      throw e;
    }
    if (current && current.id === ref && current.status === "requires_capture") {
      await tx((c) => restoreAuthorization(c, o.ownerId, ref, keep));
      throw e;
    }
    if (current && current.status !== "succeeded") throw e;
    checked = current && current.id === ref && current.latest_charge && typeof current.latest_charge === "object" ? current : null;
  }
  // captured at Stripe but it cannot be verified now: a money hold under the PaymentIntent id (all guards block, the run
  // re-reads it by id: clean → recorded, refunded / disputed → stays for staff)
  if (!checked || checked.status !== "succeeded") return holdCapture(tx, o.ownerId, hold, { id: ref, unverified: true }, amount);
  const verified = checked;
  if (intentMoneyProblem(verified)) return holdCapture(tx, o.ownerId, hold, verified, Number(verified.amount_received ?? amount));
  await tx((c) => recordCapture(c, o.ownerId, hold, Number(verified.amount_received ?? amount), o.actor));
  return { action: "capture" as const };
}

/**
 * Release a held amount at Stripe, then mark it released. Only a hold still `authorized` (or a reference alone on the
 * reservation): one whose capture was sent (`capturing`) or held for staff (`unknown`) is never released here; one already
 * settled (succeeded / released / reviewed) only has its reference cleared (`authorization_settled`).
 * Stripe refusing the cancel (the hold expired, was captured or released outside the PMS, or is not there for this key)
 * is not the end: the PaymentIntent is re-read — canceled → released; captured and clean → recorded (`capture`,
 * `foundCaptured`); captured but refunded / disputed → money hold (PAYMENT_UNKNOWN); not at Stripe → money hold
 * (AUTHORIZATION_MISSING); still held, or no answer → Stripe's error.
 */
export async function releaseAuthorization(tx: Tx, intents: PaymentIntentsApi, o: { ownerId: string; bookingId: number; actor?: string }) {
  const step = await tx(async (c) => {
    const b = (await c.query(`SELECT reference,stripe_authorization_ref,stripe_authorized_cents FROM bookings WHERE owner_id=$1 AND id=$2 FOR UPDATE`, [o.ownerId, o.bookingId])).rows[0];
    if (!b) throw Error("NOT_FOUND");
    if (!b.stripe_authorization_ref) throw Error("NO_AUTHORIZATION");
    const ref = String(b.stripe_authorization_ref);
    const row = (await c.query(`SELECT status,amount_cents,capture_sent_at FROM payment_transactions WHERE provider='stripe' AND provider_reference=$1`, [ref])).rows[0];
    if (row && settledHold(row.status)) {
      await clearAuthorizationRef(c, o.ownerId, ref);
      return { kind: "settled" as const, status: String(row.status) };
    }
    if (row && row.status !== "authorized") throw Error(row.status === "capturing" ? "CAPTURE_PENDING" : row.status === "unknown" ? "PAYMENT_UNKNOWN" : "NO_AUTHORIZATION");
    // (`uncaptured`: no capture of the PMS outstanding — an `authorized` row restored after a capture whose answer was
    // lost keeps its capture_sent_at: that capture may still have gone through)
    return { kind: "release" as const, uncaptured: row?.capture_sent_at == null, hold: { ref, bookingId: o.bookingId, bookingReference: String(b.reference), amount: Number(row?.amount_cents ?? b.stripe_authorized_cents ?? 0) } as Hold };
  });
  if (step.kind === "settled") return { action: "authorization_settled" as const, status: step.status };
  const hold = step.hold, ref = hold.ref;
  try {
    await intents.cancel(ref, {}, { idempotencyKey: `corali-release-${ref}` });
  } catch (e) {
    // the key may not cancel it (401 / 403): nothing was done, nothing is known
    if (stripeReadForbidden(e)) throw Error("STRIPE_PERMISSION");
    const current = await rereadIntent(intents, ref);
    const verdict = authorizationVerdict(current, ref);
    if (current && "forbidden" in current) throw Error("STRIPE_PERMISSION");
    if (!current || verdict === "wait" || verdict === "authorized") throw e;
    // (only an `authorized` hold is released; uncaptured unless a capture of the PMS was sent for it and it was restored
    // after that capture's answer was lost — capture_sent_at kept)
    if ("missing" in current) return holdCapture(tx, o.ownerId, hold, current, hold.amount, step.uncaptured);
    if (verdict === "hold") return holdCapture(tx, o.ownerId, hold, current, Number(current.amount_received ?? hold.amount));
    if (verdict === "record") {
      await tx((c) => recordCapture(c, o.ownerId, hold, Number(current.amount_received ?? hold.amount), o.actor ?? "stripe"));
      return { action: "capture" as const, foundCaptured: true };
    }
  }
  await tx((c) => releaseAuthorizationRow(c, o.ownerId, ref, ["authorized"]));
  return { action: "release" as const };
}
