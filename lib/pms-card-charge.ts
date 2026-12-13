import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type Stripe from "stripe";
import { ensureFolio, recalcBooking } from "@/lib/folio-db";
import { pushNotification } from "@/lib/pms-notifications";

// Stripe "virtual terminal" money moves, each in three steps so a card is never charged inside a database transaction:
// (1) under the booking lock, check and write a pending operation; (2) call Stripe with a key that stays the same for that
// operation (a retry after a timeout or a failed save replays the same charge instead of charging again); (3) record.

type Q = Pick<PoolClient, "query">;
type Tx = <T>(fn: (c: Q) => Promise<T>) => Promise<T>;
export type PaymentIntentsApi = Pick<Stripe["paymentIntents"], "create" | "retrieve" | "capture" | "cancel">;
type Intent = { id: string; status: string; amount?: number | null; amount_received?: number | null };
type Charge = { ownerId: string; actor: string; bookingId: number; amountCents: number; companyName: string; metadata: Record<string, string>; now?: number };

/** Stripe keeps an idempotency key for 24 hours: an older unfinished operation is never replayed blindly. */
export const STALE_OPERATION_MS = 23 * 3600_000;
const euro = (c: number) => `€${(c / 100).toFixed(2)}`;
const BOOKING = `SELECT id,reference,total_cents,balance_cents,check_in,check_out,folio_initialized_at,created_at,status,stripe_authorization_ref,stripe_authorized_cents,payment_customer_ref,payment_method_ref FROM bookings WHERE owner_id=$1 AND id=$2 FOR UPDATE`;

/** Card error from Stripe that means no money moved (declined, authentication needed): the operation is closed. */
function definitiveDecline(e: unknown) {
  const err = e as { type?: string; code?: string };
  return err?.type === "StripeCardError" || err?.code === "authentication_required";
}

async function recordPayment(c: Q, ownerId: string, bookingId: number, reference: string, amount: number, description: string, actor: string) {
  const b = (await c.query(BOOKING, [ownerId, bookingId])).rows[0];
  if (!b) throw Error("NOT_FOUND");
  await ensureFolio(c, ownerId, b);
  await c.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,category,description,amount_cents,payer,actor_id,created_at,payment_method,receipt_reference) VALUES($1,$2,'payment','other',$3,$4,'guest',$5,$6,'stripe',$7) ON CONFLICT DO NOTHING`, [ownerId, bookingId, description, -amount, actor, Date.now(), reference]);
  await recalcBooking(c, ownerId, bookingId);
}

/** Stripe answered for an operation: record it as paid, processing or failed. */
async function settle(tx: Tx, o: Charge, opId: number, intent: Intent) {
  if (intent.status === "succeeded") {
    const amount = Number(intent.amount_received ?? intent.amount ?? o.amountCents);
    await tx(async (c) => {
      await c.query(`SELECT id FROM bookings WHERE owner_id=$1 AND id=$2 FOR UPDATE`, [o.ownerId, o.bookingId]);
      const u = await c.query(`UPDATE payment_transactions SET provider_reference=$1,status='succeeded',amount_cents=$2 WHERE id=$3 AND status IN ('pending','processing') RETURNING id`, [intent.id, amount, opId]);
      if (u.rowCount) await recordPayment(c, o.ownerId, o.bookingId, intent.id, amount, "Stripe card charge (PMS)", o.actor);
    });
    return { status: "succeeded" as const, reference: intent.id };
  }
  if (intent.status === "processing") {
    await tx((c) => c.query(`UPDATE payment_transactions SET provider_reference=$1,status='processing' WHERE id=$2 AND status='pending'`, [intent.id, opId]));
    return { status: "processing" as const, reference: intent.id };
  }
  await tx((c) => c.query(`UPDATE payment_transactions SET status='failed' WHERE id=$1 AND status IN ('pending','processing')`, [opId]));
  throw Error(intent.status === "requires_action" ? "AUTHENTICATION_REQUIRED" : "CHARGE_FAILED");
}

/**
 * Charge the card saved at booking. A retry of an unfinished charge (same amount) reuses its operation and Stripe key;
 * a charge still processing at the bank blocks new ones until Stripe gives its final result.
 */
export async function chargeSavedCard(tx: Tx, intents: PaymentIntentsApi, o: Charge, retried = false): Promise<{ status: "succeeded" | "processing"; reference: string }> {
  const now = o.now ?? Date.now();
  const step = await tx(async (c) => {
    const b = (await c.query(BOOKING, [o.ownerId, o.bookingId])).rows[0];
    if (!b) throw Error("NOT_FOUND");
    if (!b.payment_customer_ref || !b.payment_method_ref) throw Error("NO_SAVED_CARD");
    const open = (await c.query(`SELECT id,status,amount_cents,provider_reference,created_at FROM payment_transactions WHERE owner_id=$1 AND booking_id=$2 AND provider='stripe' AND kind='payment' AND status IN ('pending','processing') ORDER BY id DESC LIMIT 1`, [o.ownerId, o.bookingId])).rows[0];
    if (open?.status === "processing") return { kind: "resolve" as const, op: open, card: b };
    if (open && now - Number(open.created_at) > STALE_OPERATION_MS) {
      await c.query(`UPDATE payment_transactions SET status='unknown' WHERE id=$1`, [open.id]);
      await pushNotification(c, o.ownerId, { kind: "payment", titleEl: `ΕΛΕΓΞΤΕ στο Stripe τη χρέωση ${euro(Number(open.amount_cents))} · ${b.reference}: άγνωστο αποτέλεσμα`, titleEn: `CHECK in Stripe the charge ${euro(Number(open.amount_cents))} · ${b.reference}: result unknown`, link: `/pms/reservations/${o.bookingId}` });
      return { kind: "unknown" as const };
    }
    if (open && Number(open.amount_cents) !== o.amountCents) return { kind: "pending" as const, amount: Number(open.amount_cents) };
    if (open) return { kind: "charge" as const, op: open, card: b };
    const checkout = await c.query(`SELECT 1 FROM balance_payment_links WHERE owner_id=$1 AND booking_id=$2 AND status='checkout_pending' AND checkout_expires_at>$3 LIMIT 1`, [o.ownerId, o.bookingId, now]);
    if (checkout.rowCount) throw Error("STRIPE_PAYMENT_IN_PROGRESS");
    if (o.amountCents > Number(b.balance_cents)) throw Error("AMOUNT_EXCEEDS_BALANCE");
    const op = (await c.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,currency,created_at) VALUES($1,$2,'stripe',$3,'payment','pending',$4,'EUR',$5) RETURNING id,status,amount_cents,provider_reference,created_at`, [o.ownerId, o.bookingId, `pmsop_${randomUUID()}`, o.amountCents, now])).rows[0];
    return { kind: "charge" as const, op, card: b };
  });
  if (step.kind === "unknown") throw Error("PAYMENT_UNKNOWN");
  if (step.kind === "pending") throw Error(`PAYMENT_PENDING:${step.amount}`);
  const opId = Number(step.op.id);
  if (step.kind === "resolve") {
    const intent = await intents.retrieve(String(step.op.provider_reference));
    if (intent.status === "processing") throw Error("PAYMENT_PROCESSING");
    const done = await settle(tx, { ...o, amountCents: Number(step.op.amount_cents) }, opId, intent).catch((e) => {
      if (e instanceof Error && ["CHARGE_FAILED", "AUTHENTICATION_REQUIRED"].includes(e.message)) return null;
      throw e;
    });
    // the earlier charge went through: staff look at the new balance before charging again
    if (done || retried) throw Error("PREVIOUS_PAYMENT_SETTLED");
    return chargeSavedCard(tx, intents, o, true);
  }
  const b = step.card;
  let intent: Intent;
  try {
    intent = await intents.create(
      { amount: Number(step.op.amount_cents), currency: "eur", customer: String(b.payment_customer_ref), payment_method: String(b.payment_method_ref), off_session: true, confirm: true, description: `${o.companyName} · ${b.reference}`, metadata: { ...o.metadata, pms_operation: String(step.op.provider_reference) } },
      { idempotencyKey: `corali-${step.op.provider_reference}` },
    );
  } catch (e) {
    // declined: closed; anything else (timeout, Stripe down) stays pending and the next try replays the same key
    if (definitiveDecline(e)) await tx((c) => c.query(`UPDATE payment_transactions SET status='failed' WHERE id=$1 AND status='pending'`, [opId]));
    throw e;
  }
  return settle(tx, o, opId, intent);
}

/** Capture (part of) a held amount; a capture already done at Stripe (a retry after a failed save) is recorded. */
export async function captureAuthorization(tx: Tx, intents: PaymentIntentsApi, o: { ownerId: string; actor: string; bookingId: number; amountCents?: number }) {
  const b = (await tx((c) => c.query(`SELECT stripe_authorization_ref,stripe_authorized_cents FROM bookings WHERE owner_id=$1 AND id=$2`, [o.ownerId, o.bookingId]))).rows[0];
  if (!b) throw Error("NOT_FOUND");
  if (!b.stripe_authorization_ref) throw Error("NO_AUTHORIZATION");
  const ref = String(b.stripe_authorization_ref), held = Number(b.stripe_authorized_cents), amount = o.amountCents ?? held;
  if (amount > held) throw Error("AMOUNT_EXCEEDS_AUTHORIZATION");
  let intent: Intent;
  try {
    intent = await intents.capture(ref, { amount_to_capture: amount }, { idempotencyKey: `corali-capture-${ref}-${amount}` });
  } catch (e) {
    if ((e as { code?: string })?.code !== "payment_intent_unexpected_state") throw e;
    intent = await intents.retrieve(ref);
    if (intent.status !== "succeeded") throw e;
  }
  if (intent.status !== "succeeded") throw Error("CAPTURE_FAILED");
  const captured = Number(intent.amount_received ?? amount);
  await tx(async (c) => {
    const locked = (await c.query(`SELECT stripe_authorization_ref FROM bookings WHERE owner_id=$1 AND id=$2 FOR UPDATE`, [o.ownerId, o.bookingId])).rows[0];
    if (!locked) throw Error("NOT_FOUND");
    await c.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,currency,created_at) VALUES($1,$2,'stripe',$3,'payment','succeeded',$4,'EUR',$5) ON CONFLICT(provider,provider_reference) DO UPDATE SET status='succeeded',amount_cents=$4`, [o.ownerId, o.bookingId, ref, captured, Date.now()]);
    await recordPayment(c, o.ownerId, o.bookingId, ref, captured, "Stripe capture", o.actor);
    await c.query(`UPDATE bookings SET stripe_authorization_ref=NULL,stripe_authorized_cents=NULL,stripe_authorized_at=NULL WHERE owner_id=$1 AND id=$2 AND stripe_authorization_ref=$3`, [o.ownerId, o.bookingId, ref]);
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
