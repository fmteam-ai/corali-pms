import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type Stripe from "stripe";
import { ensureFolio, recalcAfterPayment } from "@/lib/folio-db";
import { pushNotification } from "@/lib/pms-notifications";
import { STRIPE_LOOKUP_MAX_PAGES, STRIPE_LOOKUP_SKEW_S, UNKNOWN_CHARGE_NOTICE, disputeHold, holdIntent, holdProblemOperation, intentMoneyProblem, overpaymentNotice, paymentInProgress, paymentsInProgress, releaseStaleCheckouts, unknownCardCharges } from "../scripts/payment-progress-core.mjs";

// Stripe "virtual terminal" money moves, each in three steps so a card is never charged inside a database transaction:
// (1) under the booking lock, check and write a pending operation; (2) call Stripe with a key that stays the same for that
// operation (a retry after a timeout or a failed save replays the same charge instead of charging again); (3) record.

type Q = Pick<PoolClient, "query">;
type Tx = <T>(fn: (c: Q) => Promise<T>) => Promise<T>;
export type PaymentIntentsApi = Pick<Stripe["paymentIntents"], "create" | "retrieve" | "capture" | "cancel" | "list">;
type Intent = { id: string; status: string; amount?: number | null; amount_received?: number | null; currency?: string; latest_charge?: unknown; metadata?: Record<string, string> | null; last_payment_error?: { code?: string | null; decline_code?: string | null } | null };
/**
 * `confirmInProgress`: staff saw the «payment in progress» warning (guest's balance page) and charge anyway;
 * `confirmUnknown`: staff saw the «unknown card charge» warning (the card may already have been charged) and charge anyway;
 * `confirmDisputeHold`: staff saw the «payment dispute» warning (a disputed payment of the stay is with the bank) and charge anyway.
 */
type Charge = { ownerId: string; actor: string; bookingId: number; amountCents: number; companyName: string; metadata: Record<string, string>; now?: number; confirmInProgress?: boolean; confirmUnknown?: boolean; confirmDisputeHold?: boolean };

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
export async function chargeSavedCard(tx: Tx, intents: PaymentIntentsApi, o: Charge, retried = false): Promise<{ status: "succeeded" | "processing"; reference: string }> {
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
    await releaseStaleCheckouts(c, o.ownerId, o.bookingId, now);
    // a card charge on its way (no person in the loop to notice a double charge): always refused
    if (await paymentInProgress(c, o.ownerId, o.bookingId, now, { checkout: false })) throw Error("STRIPE_PAYMENT_IN_PROGRESS");
    if (o.amountCents > Number(b.balance_cents)) throw Error("AMOUNT_EXCEEDS_BALANCE");
    // the guest's balance page is open or awaiting the bank (e.g. SEPA, up to 15 days): staff confirm, a late payment is
    // then flagged as an overpayment («ΕΛΕΓΞΤΕ … πιθανή επιστροφή»)
    if (!o.confirmInProgress) {
      const link = (await paymentsInProgress(c, o.ownerId, o.bookingId, now)).find((p) => p.kind === "link");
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
      if (dispute) throw Error(`CONFIRM_DISPUTE_HOLD:${dispute.amountCents}`);
    }
    const op = (await c.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,currency,created_at) VALUES($1,$2,'stripe',$3,'payment','pending',$4,'EUR',$5) RETURNING id,status,amount_cents,provider_reference,created_at`, [o.ownerId, o.bookingId, `pmsop_${randomUUID()}`, o.amountCents, now])).rows[0];
    return { kind: "charge" as const, op, card: b };
  });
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
      { amount: opAmount, currency: "eur", customer: String(b.payment_customer_ref), payment_method: String(b.payment_method_ref), off_session: true, confirm: true, description: `${o.companyName} · ${b.reference}`, metadata: { ...o.metadata, pms_operation: String(step.op.provider_reference) } },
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
 * Capture (part of) a held amount; a capture already done at Stripe (a retry after a failed save) is recorded. The capture
 * asks for its charge (`expand: latest_charge`), so a fresh answer is checked as it comes; a replayed answer (Stripe's
 * idempotent replay of an earlier capture, stale) or one without its charge is re-read first. One refunded (in part or
 * whole) or with an open / lost dispute is never recorded — it becomes a money hold (its row `unknown`, staff told once,
 * resolved with «Η χρέωση έγινε» / «Δεν έγινε χρέωση» like any unknown card charge). Captured but not verifiable (Stripe
 * does not answer the re-read): also a money hold (`unverified`, under the PaymentIntent id) — never left `authorized`,
 * so no path charges the balance again while the hourly run re-reads it by id. Either way the hold is no longer offered
 * for capture (`PAYMENT_UNKNOWN`).
 */
export async function captureAuthorization(tx: Tx, intents: PaymentIntentsApi, o: { ownerId: string; actor: string; bookingId: number; amountCents?: number }) {
  const b = (await tx((c) => c.query(`SELECT reference,stripe_authorization_ref,stripe_authorized_cents FROM bookings WHERE owner_id=$1 AND id=$2`, [o.ownerId, o.bookingId]))).rows[0];
  if (!b) throw Error("NOT_FOUND");
  if (!b.stripe_authorization_ref) throw Error("NO_AUTHORIZATION");
  const ref = String(b.stripe_authorization_ref), held = Number(b.stripe_authorized_cents), amount = o.amountCents ?? held;
  if (amount > held) throw Error("AMOUNT_EXCEEDS_AUTHORIZATION");
  const what = { el: "η είσπραξη της δέσμευσης", en: "the captured hold" };
  const clearHold = (c: Q) => c.query(`UPDATE bookings SET stripe_authorization_ref=NULL,stripe_authorized_cents=NULL,stripe_authorized_at=NULL WHERE owner_id=$1 AND id=$2 AND stripe_authorization_ref=$3`, [o.ownerId, o.bookingId, ref]);
  let checked: Intent | null;
  try {
    const intent = (await intents.capture(ref, { amount_to_capture: amount, expand: ["latest_charge"] }, { idempotencyKey: `corali-capture-${ref}-${amount}` })) as Intent & { lastResponse?: { headers?: Record<string, string> } };
    if (intent.status !== "succeeded") throw Error("CAPTURE_FAILED");
    const replayed = intent.lastResponse?.headers?.["idempotent-replayed"] === "true";
    const charge = intent.latest_charge && typeof intent.latest_charge === "object" ? (intent.latest_charge as { disputed?: boolean }) : null;
    checked = !replayed && charge && !charge.disputed && intent.id === ref ? intent : await expandedIntent(intents, ref);
  } catch (e) {
    if ((e as { code?: string })?.code !== "payment_intent_unexpected_state") throw e;
    // not capturable: already captured (a retry), or canceled — Stripe tells which
    const now = (await intents.retrieve(ref, { expand: ["latest_charge"] }).catch(() => null)) as Intent | null;
    if (now && now.status !== "succeeded") throw e;
    checked = now && now.id === ref && now.latest_charge && typeof now.latest_charge === "object" ? now : null;
  }
  if (!checked || checked.status !== "succeeded") {
    // captured at Stripe but it cannot be verified now: a money hold under the PaymentIntent id (all guards block, the
    // run re-reads it by id: clean → recorded, refunded / disputed → stays for staff)
    await tx(async (c) => {
      await holdIntent(c, o.ownerId, { bookingId: o.bookingId, bookingReference: String(b.reference), intent: { id: ref, unverified: true }, amountCents: amount, now: Date.now(), what });
      await clearHold(c);
    });
    throw Error("PAYMENT_UNKNOWN");
  }
  const verified = checked;
  if (intentMoneyProblem(verified)) {
    await tx(async (c) => {
      await holdIntent(c, o.ownerId, { bookingId: o.bookingId, bookingReference: String(b.reference), intent: verified, amountCents: Number(verified.amount_received ?? amount), now: Date.now(), what });
      await clearHold(c);
    });
    throw Error("PAYMENT_UNKNOWN");
  }
  const captured = Number(verified.amount_received ?? amount);
  await tx(async (c) => {
    const locked = (await c.query(`SELECT stripe_authorization_ref FROM bookings WHERE owner_id=$1 AND id=$2 FOR UPDATE`, [o.ownerId, o.bookingId])).rows[0];
    if (!locked) throw Error("NOT_FOUND");
    await c.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,currency,created_at) VALUES($1,$2,'stripe',$3,'payment','succeeded',$4,'EUR',$5) ON CONFLICT(provider,provider_reference) DO UPDATE SET status='succeeded',amount_cents=$4`, [o.ownerId, o.bookingId, ref, captured, Date.now()]);
    await recordPayment(c, o.ownerId, o.bookingId, ref, captured, "Stripe capture", o.actor);
    await clearHold(c);
  });
  return { action: "capture" as const };
}

/** Release a held amount at Stripe, then mark it released. */
export async function releaseAuthorization(tx: Tx, intents: PaymentIntentsApi, o: { ownerId: string; bookingId: number }) {
  const b = (await tx((c) => c.query(`SELECT stripe_authorization_ref FROM bookings WHERE owner_id=$1 AND id=$2`, [o.ownerId, o.bookingId]))).rows[0];
  if (!b) throw Error("NOT_FOUND");
  if (!b.stripe_authorization_ref) throw Error("NO_AUTHORIZATION");
  const ref = String(b.stripe_authorization_ref);
  await intents.cancel(ref, {}, { idempotencyKey: `corali-release-${ref}` });
  await tx(async (c) => {
    await c.query(`UPDATE payment_transactions SET status='released' WHERE owner_id=$1 AND provider='stripe' AND provider_reference=$2`, [o.ownerId, ref]);
    await c.query(`UPDATE bookings SET stripe_authorization_ref=NULL,stripe_authorized_cents=NULL,stripe_authorized_at=NULL WHERE owner_id=$1 AND id=$2 AND stripe_authorization_ref=$3`, [o.ownerId, o.bookingId, ref]);
  });
  return { action: "release" as const };
}
