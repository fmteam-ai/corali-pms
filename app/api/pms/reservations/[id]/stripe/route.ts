import { owedBalance } from "@/lib/folio";
import Stripe from "stripe";
import { z } from "zod";
import { audited } from "@/lib/audit";
import { reservationSnapshot } from "@/lib/audit-snapshots";
import { requireApiUser } from "@/lib/auth";
import { db, withTransaction } from "@/lib/db";
import { captureAuthorization, chargeSavedCard, releaseAuthorization } from "@/lib/pms-card-charge";
import { stripeCredentials } from "@/lib/provider-connections";
import { disputeAwareIntents } from "@/lib/stripe-dispute";
import { assertTrustedOrigin } from "@/lib/security/origin";
import { staffReleaseStaleLink, staleCheckouts } from "../../../../../../scripts/payment-progress-core.mjs";
import { refundFromPms, stripePaymentsOfBooking, unbookedStripeRefunds, type StripeRefund } from "@/lib/stripe-refunds";
import { refundedBookingSql } from "../../../../../../scripts/balance-collection-core.mjs";
import { closeCheck, confirmUnknownCharged, confirmUnknownNotCharged, disputeHoldView, keepBooking, lookupUnknownCharge, releaseDisputeHold, unknownChargesView } from "@/lib/unknown-card-charge";

// Stripe "virtual terminal" on a reservation: capture or release a held authorization, or charge the saved card; resolve
// a money hold, lift a dispute hold, or close a check Stripe shows over («Κλείσιμο ελέγχου»).
const input = z.discriminatedUnion("action", [
  z.object({ action: z.literal("capture"), amountCents: z.number().int().positive().max(100_000_00).optional(), confirmExceedsBalance: z.boolean().optional(), confirmInProgress: z.boolean().optional(), confirmUnknown: z.boolean().optional(), confirmDisputeHold: z.boolean().optional() }),
  z.object({ action: z.literal("release") }),
  z.object({ action: z.literal("charge"), amountCents: z.number().int().positive().max(100_000_00), confirmInProgress: z.boolean().optional(), confirmUnknown: z.boolean().optional(), confirmDisputeHold: z.boolean().optional(), confirmAuthorizationOpen: z.boolean().optional() }),
  z.object({ action: z.literal("clear_deadline") }),
  // a card charge with an unknown result (lib/unknown-card-charge): look it up, record it, or mark it not made
  z.object({ action: z.literal("unknown_lookup"), opId: z.number().int().positive() }),
  // (a row that is itself a PaymentIntent needs no id: the server uses the row's own)
  z.object({ action: z.literal("unknown_charged"), opId: z.number().int().positive(), paymentIntentId: z.string().trim().regex(/^pi_[A-Za-z0-9_]{1,200}$/).optional(), confirmPartial: z.string().regex(/^\d+,\d+$/).optional() }),
  z.object({ action: z.literal("unknown_not_charged"), opId: z.number().int().positive(), confirmText: z.string().max(40).optional() }),
  // «Άρση»: lift the booking's dispute hold (automatic collection and payment links resume)
  z.object({ action: z.literal("dispute_release") }),
  // «Κλείσιμο ελέγχου»: close a money hold (opId) or the open card hold (no opId) that Stripe shows gone or over without
  // money — typed confirmation, a fresh Stripe read first (lib/unknown-card-charge closeCheck)
  // (`confirmCapture`: the second acknowledgement for a capture Stripe no longer finds — CONFIRM_CLOSE_CAPTURE)
  z.object({ action: z.literal("check_close"), opId: z.number().int().positive().optional(), confirmText: z.string().max(40).optional(), confirmCapture: z.boolean().optional() }),
  // «Αποδέσμευση συνδέσμου πληρωμής»: a stale balance page that keeps the booking «payment in progress» — asked at Stripe
  // first; typed confirmation when Stripe cannot confirm it expired; never for a paid page (payment-progress-core
  // staffReleaseStaleLink)
  z.object({ action: z.literal("release_link"), confirmText: z.string().max(40).optional() }),
  // Π2 «Επιστροφή μέσω Stripe»: part or all of one Stripe payment of the stay, up to what it paid and Stripe still holds;
  // `confirmAmountCents` is the second confirmation (the amount typed again); `requestId`: made by the panel when the
  // refund confirmation opened and sent again on a retry — the Stripe idempotency key (a retry never refunds twice)
  z.object({ action: z.literal("refund"), paymentIntentId: z.string().trim().regex(/^pi_[A-Za-z0-9_]{1,200}$/), amountCents: z.number().int().positive().max(100_000_00), confirmAmountCents: z.number().int().positive().max(100_000_00).optional(), requestId: z.string().regex(/^[A-Za-z0-9-]{8,64}$/).optional() }),
]);

export async function GET(_: Request, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireApiUser("folios.read");
  if (u instanceof Response) return u;
  const id = Number((await params).id);
  const b = (await db().query(`SELECT stripe_authorization_ref,stripe_authorized_cents,stripe_authorized_at,payment_customer_ref,payment_method_ref,balance_cents,balance_deadline_at,status FROM bookings WHERE owner_id=$1 AND id=$2`, [u.ownerId, id])).rows[0];
  if (!b) return Response.json({ ok: false, error: "NOT_FOUND" }, { status: 404 });
  const credentials = await stripeCredentials(u.ownerId);
  const unknown = await unknownChargesView(db(), u.ownerId, id);
  const dispute = await disputeHoldView(db(), u.ownerId, id);
  // a capture sent but not confirmed yet (`capturing`): «Είσπραξη» asks Stripe first (lib/pms-card-charge)
  // a guest's balance page past its expiry that Stripe has not released (blocks automatic charge and cancellation)
  const stale = (await staleCheckouts(db(), u.ownerId, id, Date.now()))[0];
  const staleLink = stale ? { id: Number(stale.id), session: stale.checkout_session_id ? String(stale.checkout_session_id) : null, amountCents: Number(stale.amount_cents ?? 0) } : null;
  const capturing = b.stripe_authorization_ref ? Boolean((await db().query(`SELECT 1 FROM payment_transactions WHERE provider='stripe' AND provider_reference=$1 AND status='capturing'`, [b.stripe_authorization_ref])).rowCount) : false;
  // Stripe payments of the stay that can still be refunded from here (lib/stripe-refunds)
  const refundable = (await stripePaymentsOfBooking(db(), u.ownerId, id)).filter((p) => p.refundableCents > 0);
  // Stripe refunds recorded but not booked on the folio (before the refunds went live / before the payment was recorded)
  const unbooked = await unbookedStripeRefunds(db(), u.ownerId, id);
  // a Stripe refund booked on a reservation that still owes a balance: the balance cron neither charges nor cancels it
  // (scripts/run-balance-collection) — staff collect it at the hotel or send a payment link
  const refundHold = ["confirmed", "checked_in"].includes(String(b.status)) && Number(b.balance_cents) > 0
    && Boolean((await db().query(`SELECT 1 FROM bookings WHERE owner_id=$1 AND id=$2 AND ${refundedBookingSql("bookings.owner_id", "bookings.id")}`, [u.ownerId, id])).rowCount);
  return Response.json({ ok: true, configured: Boolean(credentials?.secretKey), unknown, dispute, staleLink, refundable, unbooked, refundHold, authorization: b.stripe_authorization_ref ? { cents: Number(b.stripe_authorized_cents), at: Number(b.stripe_authorized_at), capturing } : null, savedCard: Boolean(b.payment_customer_ref && b.payment_method_ref), balanceCents: owedBalance(String(b.status), Number(b.balance_cents)).cents, deadline: b.status === "confirmed" && Number(b.balance_cents) > 0 && b.balance_deadline_at ? Number(b.balance_deadline_at) : null });
}

function stripeError(e: unknown) {
  const err = e as { type?: string; code?: string; message?: string };
  if (err?.code === "authentication_required") return "AUTHENTICATION_REQUIRED";
  if (err?.type === "StripeCardError") return `CARD_DECLINED${err.code ? `:${err.code}` : ""}`;
  if (err?.code === "payment_intent_unexpected_state") return "AUTHORIZATION_NOT_CAPTURABLE";
  return null;
}

async function handlePOST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireApiUser("folios.write");
  if (u instanceof Response) return u;
  try {
    assertTrustedOrigin(request);
    const id = Number((await params).id), x = input.parse(await request.json());
    if (x.action === "clear_deadline") {
      // «Keep the booking»: no automatic cancellation (the payment link stays valid until it expires). A card charge with
      // an unknown result is NOT resolved by this: it keeps blocking automatic charges until the run or staff resolve it.
      const cleared = await withTransaction((c) => keepBooking(c, u.ownerId, id));
      return cleared ? Response.json({ ok: true, action: "clear_deadline" }) : Response.json({ ok: false, error: "NO_DEADLINE" }, { status: 409 });
    }
    if (x.action === "dispute_release") {
      const r = await withTransaction((c) => releaseDisputeHold(c, u.ownerId, id, String(u.id)));
      return Response.json({ ok: true, action: "dispute_release", ...r });
    }
    const credentials = await stripeCredentials(u.ownerId);
    // «Δεν έγινε χρέωση» works without Stripe too (typed confirmation); the lookup and «Η χρέωση έγινε» need it
    if (x.action === "unknown_not_charged") {
      const r = await confirmUnknownNotCharged(withTransaction, credentials?.secretKey ? disputeAwareIntents(new Stripe(credentials.secretKey)) : null, { ownerId: u.ownerId, actor: String(u.id), bookingId: id, opId: x.opId, confirmText: x.confirmText });
      return Response.json({ ok: true, action: "unknown_not_charged", ...r });
    }
    if (x.action === "unknown_lookup") {
      const r = await lookupUnknownCharge(withTransaction, credentials?.secretKey ? disputeAwareIntents(new Stripe(credentials.secretKey)) : null, { ownerId: u.ownerId, bookingId: id, opId: x.opId });
      return Response.json({ ok: true, action: "unknown_lookup", ...r });
    }
    // works without Stripe too (typed confirmation): a page that cannot be asked is the very case it exists for
    if (x.action === "release_link") {
      const r = await staffReleaseStaleLink(withTransaction, credentials?.secretKey ? new Stripe(credentials.secretKey).checkout.sessions : null, { ownerId: u.ownerId, actor: String(u.id), bookingId: id, confirmText: x.confirmText });
      return Response.json({ ok: true, action: "release_link", ...r });
    }
    if (!credentials?.secretKey) return Response.json({ ok: false, error: "PAYMENT_NOT_CONFIGURED" }, { status: 400 });
    if (x.action === "check_close") {
      const r = await closeCheck(withTransaction, disputeAwareIntents(new Stripe(credentials.secretKey)), { ownerId: u.ownerId, actor: String(u.id), bookingId: id, opId: x.opId, confirmText: x.confirmText, confirmCapture: x.confirmCapture === true });
      return Response.json({ ok: true, action: "check_close", ...r });
    }
    // every PaymentIntent read carries its dispute status (open / won / lost) when its charge is disputed
    const client = new Stripe(credentials.secretKey);
    if (x.action === "refund") {
      // 2nd review: the request id is the Stripe idempotency key — no refund without one (no time-window fallback)
      if (!x.requestId) return Response.json({ ok: false, error: "REQUEST_ID_REQUIRED" }, { status: 400 });
      const r = await refundFromPms(withTransaction, {
        listRefunds: async (pi) => (await client.refunds.list({ payment_intent: pi, limit: 100 })).data as unknown as StripeRefund[],
        retrieveIntent: async (pi) => (await client.paymentIntents.retrieve(pi, { expand: ["latest_charge"] })) as unknown as { id: string; status: string; amount_received: number; latest_charge: unknown },
        createRefund: async (params, idempotencyKey) => (await client.refunds.create(params, { idempotencyKey })) as unknown as StripeRefund,
      }, { ownerId: u.ownerId, actor: String(u.id), bookingId: id, paymentIntent: x.paymentIntentId, amountCents: x.amountCents, confirmAmountCents: x.confirmAmountCents, requestId: x.requestId });
      return Response.json({ ok: true, action: r.failed ? "refund_failed" : "refund", ...r });
    }
    // checkout sessions: a stale balance page is asked at Stripe before it stops counting as a payment on its way
    const stripe = { paymentIntents: disputeAwareIntents(client), checkout: client.checkout };
    // Stripe is called outside any database transaction (lib/pms-card-charge): a failed save never hides a charge.
    let result: Record<string, unknown>;
    if (x.action === "unknown_charged") result = { action: "unknown_charged", ...(await confirmUnknownCharged(withTransaction, stripe.paymentIntents, { ownerId: u.ownerId, actor: String(u.id), bookingId: id, opId: x.opId, paymentIntentId: x.paymentIntentId, confirmPartial: x.confirmPartial })) };
    else if (x.action === "capture") result = await captureAuthorization(withTransaction, stripe.paymentIntents, { ownerId: u.ownerId, actor: String(u.id), bookingId: id, amountCents: x.amountCents, confirmExceedsBalance: x.confirmExceedsBalance === true, confirmInProgress: x.confirmInProgress === true, confirmUnknown: x.confirmUnknown === true, confirmDisputeHold: x.confirmDisputeHold === true, checkoutSessions: stripe.checkout.sessions });
    else if (x.action === "release") result = await releaseAuthorization(withTransaction, stripe.paymentIntents, { ownerId: u.ownerId, bookingId: id, actor: String(u.id) });
    else {
      const r = await chargeSavedCard(withTransaction, stripe.paymentIntents, { ownerId: u.ownerId, actor: String(u.id), bookingId: id, amountCents: x.amountCents, confirmInProgress: x.confirmInProgress === true, confirmUnknown: x.confirmUnknown === true, confirmDisputeHold: x.confirmDisputeHold === true, confirmAuthorizationOpen: x.confirmAuthorizationOpen === true, checkoutSessions: stripe.checkout.sessions, companyName: credentials.options.companyName, metadata: { ...credentials.options.metadata, kind: "pms_charge", booking_id: String(id), owner_id: u.ownerId } });
      result = { action: r.status === "processing" ? "charge_processing" : "charge", reference: r.reference };
    }
    return Response.json({ ok: true, ...result });
  } catch (e) {
    if (e instanceof z.ZodError) return Response.json({ ok: false, error: "INVALID_INPUT" }, { status: 400 });
    const m = e instanceof Error ? e.message : "";
    const known = ["NOT_FOUND", "NO_AUTHORIZATION", "NO_SAVED_CARD", "AMOUNT_EXCEEDS_AUTHORIZATION", "AMOUNT_EXCEEDS_BALANCE", "CAPTURE_FAILED", "CHARGE_FAILED", "NO_DISPUTE_HOLD", "AUTHENTICATION_REQUIRED", "STRIPE_PAYMENT_IN_PROGRESS", "PAYMENT_PROCESSING", "PAYMENT_UNKNOWN", "PREVIOUS_PAYMENT_SETTLED", "INVALID_PAYMENT_ID", "NOT_UNKNOWN", "PI_NOT_FOUND", "PI_NOT_SUCCEEDED", "PI_CUSTOMER_MISMATCH", "PI_AMOUNT_MISMATCH", "PI_OTHER_OPERATION", "PI_ALREADY_RECORDED", "PI_REFUNDED", "PI_DISPUTED", "PI_CURRENCY_MISMATCH", "PI_TOO_OLD", "STRIPE_UNREACHABLE", "CONFIRM_NO_CHARGE", "CAPTURE_PENDING", "CAPTURE_NOT_DONE", "AUTHORIZATION_NOT_CAPTURABLE", "AUTHORIZATION_MISSING", "CONFIRM_CLOSE_CHECK", "CLOSE_CHECK_OPEN", "CLOSE_CHECK_NOT_DEFINITIVE", "CONFIRM_CLOSE_CAPTURE", "STRIPE_PERMISSION", "USE_CLOSE_CHECK", "NO_STALE_LINK", "BALANCE_PAGE_PAID", "BALANCE_PAGE_PROCESSING", "LINK_CHANGED"].includes(m) || m.startsWith("CONFIRM_RELEASE_LINK:") || m.startsWith("CONFIRM_NO_CHARGE:") || m.startsWith("UNKNOWN_CHARGE_FOUND:") || m.startsWith("PAYMENT_PENDING:") || m.startsWith("CONFIRM_PAYMENT_IN_PROGRESS:") || m.startsWith("CONFIRM_UNKNOWN_CHARGE:") || m.startsWith("CONFIRM_DISPUTE_HOLD:") || m.startsWith("CONFIRM_PARTIAL_REFUND:") || m.startsWith("CONFIRM_AUTHORIZATION_OPEN:") || m.startsWith("CONFIRM_CAPTURE_EXCEEDS_BALANCE:") || m.startsWith("CLOSE_CHECK_MONEY:") || ["REFUND_NO_PAYMENT", "REFUND_ALREADY_REFUNDED", "REFUND_DISPUTED", "REFUND_NOT_SUCCEEDED"].includes(m) || /^(CONFIRM_REFUND|REFUND_EXCEEDS_PAID|REFUND_EXCEEDS_STRIPE|REFUND_REFUSED)(:|$)/.test(m) ? m : stripeError(e);
    // A declined card or Stripe refusal is a 409 answer, not a 5xx (hosting proxies replace 5xx bodies with their own page).
    return Response.json({ ok: false, error: known ?? "STRIPE_FAILED" }, { status: known === "NOT_FOUND" ? 404 : 409 });
  }
}

export const POST = audited("reservation_payment", handlePOST, { snapshot: reservationSnapshot });
