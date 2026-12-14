import type { PoolClient } from "pg";
import Stripe from "stripe";
import { z } from "zod";
import { audited } from "@/lib/audit";
import { reservationSnapshot } from "@/lib/audit-snapshots";
import { requireApiUser } from "@/lib/auth";
import { db, withTransaction } from "@/lib/db";
import { captureAuthorization, chargeSavedCard, releaseAuthorization } from "@/lib/pms-card-charge";
import { stripeCredentials } from "@/lib/provider-connections";
import { assertTrustedOrigin } from "@/lib/security/origin";
import { reviewUnknownOperations } from "../../../../../../scripts/payment-progress-core.mjs";

// Stripe "virtual terminal" on a reservation: capture or release a held authorization, or charge the saved card.
const input = z.discriminatedUnion("action", [
  z.object({ action: z.literal("capture"), amountCents: z.number().int().positive().max(100_000_00).optional() }),
  z.object({ action: z.literal("release") }),
  z.object({ action: z.literal("charge"), amountCents: z.number().int().positive().max(100_000_00), confirmInProgress: z.boolean().optional() }),
  z.object({ action: z.literal("clear_deadline") }),
]);

export async function GET(_: Request, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireApiUser("folios.read");
  if (u instanceof Response) return u;
  const id = Number((await params).id);
  const b = (await db().query(`SELECT stripe_authorization_ref,stripe_authorized_cents,stripe_authorized_at,payment_customer_ref,payment_method_ref,balance_cents,balance_deadline_at,status FROM bookings WHERE owner_id=$1 AND id=$2`, [u.ownerId, id])).rows[0];
  if (!b) return Response.json({ ok: false, error: "NOT_FOUND" }, { status: 404 });
  const credentials = await stripeCredentials(u.ownerId);
  return Response.json({ ok: true, configured: Boolean(credentials?.secretKey), authorization: b.stripe_authorization_ref ? { cents: Number(b.stripe_authorized_cents), at: Number(b.stripe_authorized_at) } : null, savedCard: Boolean(b.payment_customer_ref && b.payment_method_ref), balanceCents: Number(b.balance_cents), deadline: b.status === "confirmed" && Number(b.balance_cents) > 0 && b.balance_deadline_at ? Number(b.balance_deadline_at) : null });
}

function stripeError(e: unknown) {
  const err = e as { type?: string; code?: string; message?: string };
  if (err?.code === "authentication_required") return "AUTHENTICATION_REQUIRED";
  if (err?.type === "StripeCardError") return `CARD_DECLINED${err.code ? `:${err.code}` : ""}`;
  if (err?.code === "payment_intent_unexpected_state") return "AUTHORIZATION_NOT_CAPTURABLE";
  return null;
}

/**
 * «Keep the booking»: staff keep it despite the unpaid balance — no automatic cancellation (the payment link stays valid
 * until it expires). They were told to check Stripe for any card charge with an unknown result first, so pressing «keep»
 * also resolves those (status `reviewed`, scripts/payment-progress-core reviewUnknownOperations): they no longer block the
 * automatic collection or cancellation of this booking for good. Database only (no Stripe call).
 */
async function keepBooking(c: Pick<PoolClient, "query">, ownerId: string, id: number) {
  const r = await c.query(`UPDATE bookings SET balance_deadline_at=NULL,version=version+1 WHERE owner_id=$1 AND id=$2 AND balance_deadline_at IS NOT NULL`, [ownerId, id]);
  if (r.rowCount) await reviewUnknownOperations(c, ownerId, id);
  return r.rowCount ?? 0;
}

async function handlePOST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireApiUser("folios.write");
  if (u instanceof Response) return u;
  try {
    assertTrustedOrigin(request);
    const id = Number((await params).id), x = input.parse(await request.json());
    if (x.action === "clear_deadline") {
      const cleared = await withTransaction((c) => keepBooking(c, u.ownerId, id));
      return cleared ? Response.json({ ok: true, action: "clear_deadline" }) : Response.json({ ok: false, error: "NO_DEADLINE" }, { status: 409 });
    }
    const credentials = await stripeCredentials(u.ownerId);
    if (!credentials?.secretKey) return Response.json({ ok: false, error: "PAYMENT_NOT_CONFIGURED" }, { status: 400 });
    const stripe = new Stripe(credentials.secretKey);
    // Stripe is called outside any database transaction (lib/pms-card-charge): a failed save never hides a charge.
    let result: Record<string, unknown>;
    if (x.action === "capture") result = await captureAuthorization(withTransaction, stripe.paymentIntents, { ownerId: u.ownerId, actor: String(u.id), bookingId: id, amountCents: x.amountCents });
    else if (x.action === "release") result = await releaseAuthorization(withTransaction, stripe.paymentIntents, { ownerId: u.ownerId, bookingId: id });
    else {
      const r = await chargeSavedCard(withTransaction, stripe.paymentIntents, { ownerId: u.ownerId, actor: String(u.id), bookingId: id, amountCents: x.amountCents, confirmInProgress: x.confirmInProgress === true, companyName: credentials.options.companyName, metadata: { ...credentials.options.metadata, kind: "pms_charge", booking_id: String(id), owner_id: u.ownerId } });
      result = { action: r.status === "processing" ? "charge_processing" : "charge", reference: r.reference };
    }
    return Response.json({ ok: true, ...result });
  } catch (e) {
    if (e instanceof z.ZodError) return Response.json({ ok: false, error: "INVALID_INPUT" }, { status: 400 });
    const m = e instanceof Error ? e.message : "";
    const known = ["NOT_FOUND", "NO_AUTHORIZATION", "NO_SAVED_CARD", "AMOUNT_EXCEEDS_AUTHORIZATION", "AMOUNT_EXCEEDS_BALANCE", "CAPTURE_FAILED", "CHARGE_FAILED", "AUTHENTICATION_REQUIRED", "STRIPE_PAYMENT_IN_PROGRESS", "PAYMENT_PROCESSING", "PAYMENT_UNKNOWN", "PREVIOUS_PAYMENT_SETTLED"].includes(m) || m.startsWith("PAYMENT_PENDING:") || m.startsWith("CONFIRM_PAYMENT_IN_PROGRESS:") ? m : stripeError(e);
    // A declined card or Stripe refusal is a 409 answer, not a 5xx (hosting proxies replace 5xx bodies with their own page).
    return Response.json({ ok: false, error: known ?? "STRIPE_FAILED" }, { status: known === "NOT_FOUND" ? 404 : 409 });
  }
}

export const POST = audited("reservation_payment", handlePOST, { snapshot: reservationSnapshot });
