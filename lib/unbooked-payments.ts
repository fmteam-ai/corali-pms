// T6 (27/12/2026): «Πληρωμή χωρίς κράτηση» — the staff actions on an online payment that ended `paid_no_room` (paid
// after its hold ended, the room sold meanwhile): «Επιστροφή όλου του ποσού» (one Stripe refund, stable idempotency key
// from the hold) and «Επιλύθηκε εκτός PMS» (a note is required). Same permission as «Επιστροφή μέσω Stripe» on a
// reservation (folios.write), audited (audit_logs, entity unbooked_payment). Stripe is called outside the database
// transaction; no folio, booking or payment transaction is ever written here (there is no reservation).
import type { PoolClient } from "pg";
import { can, type Permission, type Role } from "@/lib/security/permissions";
import { permanentStripeError, type RefundStripe, type StripeRefund } from "@/lib/stripe-refunds";
import { UNBOOKED_CLOSED, applyUnbookedRefunds, lockUnbooked, saveUnbooked, unbookedRefundKey, type UnbookedRefund } from "../scripts/unbooked-payment-core.mjs";

type Q = Pick<PoolClient, "query">;
type Tx = <T>(fn: (c: Q) => Promise<T>) => Promise<T>;
export type UnbookedActor = { id: number; role: Role; permissions?: Partial<Record<Permission, boolean>> };

/** The permission of «Επιστροφή μέσω Stripe» on a reservation (app/api/pms/reservations/[id]/stripe). */
export const UNBOOKED_PERMISSION: Permission = "folios.write";
export const mayResolveUnbooked = (u: UnbookedActor) => can(u.role, UNBOOKED_PERMISSION, u.permissions ?? {});
/** «Επιλύθηκε εκτός PMS» needs a note of at least this many characters. */
export const UNBOOKED_NOTE_MIN = 5;

function guard(u: UnbookedActor) {
  if (!mayResolveUnbooked(u)) throw Error("FORBIDDEN");
}

async function lockOpen(c: Q, ownerId: string, sessionId: number) {
  const found = await lockUnbooked(c, ownerId, { sessionId });
  if (!found) throw Error("NOT_FOUND");
  const state = found.resolution ? String(found.resolution.state) : "open";
  if (UNBOOKED_CLOSED.includes(state)) throw Error(`UNBOOKED_CLOSED:${state}`);
  return { ...found, state };
}

/**
 * «Επιστροφή όλου του ποσού»: refunds what Stripe still holds of the payment (all of it, unless part was refunded in
 * the Stripe Dashboard already). The idempotency key is the hold + PaymentIntent + attempt (scripts/unbooked-payment-core
 * unbookedRefundKey): a double click or a retry after an unsure answer sends the SAME refund — the hold stays «refund in
 * progress» with the same key until Stripe answers (this button again, the webhook or the reconcile). Only a refund Stripe
 * reported failed / canceled raises the attempt (a new key).
 */
export async function refundUnbookedPayment(tx: Tx, stripe: RefundStripe, o: { ownerId: string; user: UnbookedActor; sessionId: number; now?: number }) {
  guard(o.user);
  const actor = String(o.user.id);
  const plan = await tx(async (c) => {
    const { session, resolution, state } = await lockOpen(c, o.ownerId, o.sessionId);
    const pi = String(session.unbooked_payment_reference ?? "");
    if (String(session.unbooked_payment_provider ?? "stripe") !== "stripe" || !pi.startsWith("pi_")) throw Error("UNBOOKED_NOT_REFUNDABLE");
    const attempt = Number(resolution?.attempt ?? 1);
    if (state !== "refund_pending") await saveUnbooked(c, o.ownerId, session, resolution, { state: "refund_pending", attempt, refund_id: resolution?.refund_id ? String(resolution.refund_id) : null, refund_cents: null, last_error: null, note: resolution?.note ? String(resolution.note) : null }, { actor, userId: o.user.id, action: "unbooked_payment.refund_requested", now: o.now ?? Date.now() });
    return { pi, attempt, cents: Number(session.unbooked_payment_cents ?? 0) };
  });
  const key = unbookedRefundKey({ ownerId: o.ownerId, sessionId: o.sessionId, paymentIntent: plan.pi, attempt: plan.attempt });
  // a definite refusal before anything was refunded: back to open with the reason (no money moved). `sent`: the refund
  // request reached Stripe and Stripe refused it permanently — Stripe stores that answer under the idempotency key for
  // 24 h, so the attempt is raised (a retry gets a new key); a refusal before any Stripe call keeps the attempt.
  const refuse = async (code: string, sent = false) => {
    await tx(async (c) => {
      const found = await lockUnbooked(c, o.ownerId, { sessionId: o.sessionId });
      const attempt = sent ? Math.max(Number(found?.resolution?.attempt ?? plan.attempt), plan.attempt + 1) : plan.attempt;
      if (found && found.resolution && String(found.resolution.state) === "refund_pending") await saveUnbooked(c, o.ownerId, found.session, found.resolution, { state: "open", attempt, refund_id: found.resolution.refund_id ? String(found.resolution.refund_id) : null, refund_cents: null, last_error: code, note: found.resolution.note ? String(found.resolution.note) : null }, { actor, userId: o.user.id, action: "unbooked_payment.refund_refused", now: o.now ?? Date.now() });
    });
    return Error(code);
  };
  const sync = async (refunds: StripeRefund[]) => tx((c) => applyUnbookedRefunds(c, o.ownerId, plan.pi, refunds as UnbookedRefund[], { actor, now: o.now ?? Date.now() }));
  let intent;
  try { intent = await stripe.retrieveIntent(plan.pi); } catch (e) { if (permanentStripeError(e)) throw await refuse("PI_NOT_FOUND"); throw Error("STRIPE_UNREACHABLE"); }
  const charge = intent.latest_charge && typeof intent.latest_charge === "object" ? (intent.latest_charge as { amount_refunded?: number; disputed?: boolean }) : null;
  if (intent.status !== "succeeded" || !charge) throw await refuse("REFUND_NOT_SUCCEEDED");
  if (charge.disputed) throw await refuse("REFUND_DISPUTED");
  const held = Number(intent.amount_received ?? 0) - Number(charge.amount_refunded ?? 0);
  if (held <= 0) {
    // refunded at Stripe already (e.g. in the Dashboard): recorded from Stripe's list, nothing sent
    let list: StripeRefund[] = [];
    try { list = await stripe.listRefunds(plan.pi); } catch { throw Error("STRIPE_UNREACHABLE"); }
    const r = await sync(list);
    return { refundId: null, status: "already_refunded", state: r.matched ? r.state : "refunded", key };
  }
  const amount = Math.min(plan.cents > 0 ? plan.cents : held, held);
  let refund: StripeRefund;
  try {
    refund = await stripe.createRefund({ payment_intent: plan.pi, amount, reason: "requested_by_customer", metadata: { kind: "unbooked_refund", owner_id: o.ownerId, booking_session_id: String(o.sessionId), attempt: String(plan.attempt), actor } }, key);
  } catch (e) {
    const code = (e as { code?: string })?.code;
    if (code === "charge_already_refunded") {
      try { await sync(await stripe.listRefunds(plan.pi)); } catch { /* the webhook / reconcile records it */ }
      throw Error("REFUND_ALREADY_REFUNDED");
    }
    if (code === "charge_disputed") throw await refuse("REFUND_DISPUTED", true);
    if (permanentStripeError(e)) throw await refuse(`REFUND_REFUSED${code ? `:${code}` : ""}`, true);
    // unsure (timeout, 5xx, 409 key in use): the refund may have gone through — the hold stays «refund in progress»
    // with the same key, a retry sends the same refund
    throw Error("STRIPE_UNREACHABLE");
  }
  const r = await sync([{ ...refund, payment_intent: plan.pi, metadata: { ...(refund.metadata ?? {}), kind: "unbooked_refund", booking_session_id: String(o.sessionId), attempt: String(plan.attempt) } }]);
  return { refundId: refund.id, status: String(refund.status ?? ""), state: r.matched ? r.state : "refund_pending", key };
}

/** «Επιλύθηκε εκτός PMS»: closed with a note (e.g. refunded by bank transfer, guest moved to another booking). */
export async function resolveUnbookedManually(tx: Tx, o: { ownerId: string; user: UnbookedActor; sessionId: number; note: string; now?: number }) {
  guard(o.user);
  const note = String(o.note ?? "").trim();
  if (note.length < UNBOOKED_NOTE_MIN) throw Error("NOTE_REQUIRED");
  return tx(async (c) => {
    const { session, resolution, state } = await lockOpen(c, o.ownerId, o.sessionId);
    // a refund sent to Stripe and not answered yet: its answer decides first (closing it here would hide money on its way)
    if (state === "refund_pending") throw Error("UNBOOKED_REFUND_PENDING");
    await saveUnbooked(c, o.ownerId, session, resolution, { state: "resolved", attempt: Number(resolution?.attempt ?? 1), refund_id: resolution?.refund_id ? String(resolution.refund_id) : null, refund_cents: null, last_error: resolution?.last_error ? String(resolution.last_error) : null, note: note.slice(0, 1000) }, { actor: String(o.user.id), userId: o.user.id, action: "unbooked_payment.resolved_manually", now: o.now ?? Date.now() });
    return { state: "resolved" as const };
  });
}
