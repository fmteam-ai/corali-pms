import Stripe from "stripe";
import { z } from "zod";
import { audited } from "@/lib/audit";
import { requireApiUser } from "@/lib/auth";
import { withTransaction } from "@/lib/db";
import { stripeCredentials } from "@/lib/provider-connections";
import { assertTrustedOrigin } from "@/lib/security/origin";
import type { StripeRefund } from "@/lib/stripe-refunds";
import { UNBOOKED_PERMISSION, refundUnbookedPayment, resolveUnbookedManually } from "@/lib/unbooked-payments";

// T6 «Πληρωμή χωρίς κράτηση»: an online payment kept on a hold whose room was sold meanwhile (paid_no_room).
// «Επιστροφή όλου του ποσού» (one Stripe refund, idempotency key from the hold) or «Επιλύθηκε εκτός PMS» (note required).
// Same permission as «Επιστροφή μέσω Stripe» on a reservation; every call audited (and each change in audit_logs).
const input = z.discriminatedUnion("action", [
  z.object({ action: z.literal("refund"), sessionId: z.number().int().positive() }),
  z.object({ action: z.literal("resolve"), sessionId: z.number().int().positive(), note: z.string().max(1000) }),
]);

async function handlePOST(request: Request) {
  const u = await requireApiUser(UNBOOKED_PERMISSION);
  if (u instanceof Response) return u;
  try {
    assertTrustedOrigin(request);
    const x = input.parse(await request.json());
    const user = { id: u.id, role: u.role, permissions: u.permissions };
    if (x.action === "resolve") {
      const r = await resolveUnbookedManually(withTransaction, { ownerId: u.ownerId, user, sessionId: x.sessionId, note: x.note });
      return Response.json({ ok: true, action: "resolve", sessionId: x.sessionId, ...r });
    }
    const credentials = await stripeCredentials(u.ownerId);
    if (!credentials?.secretKey) return Response.json({ ok: false, error: "PAYMENT_NOT_CONFIGURED" }, { status: 400 });
    const client = new Stripe(credentials.secretKey);
    const r = await refundUnbookedPayment(withTransaction, {
      listRefunds: async (pi) => (await client.refunds.list({ payment_intent: pi, limit: 100 })).data as unknown as StripeRefund[],
      retrieveIntent: async (pi) => (await client.paymentIntents.retrieve(pi, { expand: ["latest_charge"] })) as unknown as { id: string; status: string; amount_received: number; latest_charge: unknown },
      createRefund: async (params, idempotencyKey) => (await client.refunds.create(params, { idempotencyKey })) as unknown as StripeRefund,
    }, { ownerId: u.ownerId, user, sessionId: x.sessionId });
    return Response.json({ ok: true, action: "refund", sessionId: x.sessionId, refundId: r.refundId, status: r.status, state: r.state });
  } catch (e) {
    if (e instanceof z.ZodError) return Response.json({ ok: false, error: "INVALID_INPUT" }, { status: 400 });
    const m = e instanceof Error ? e.message : "";
    const known = ["NOT_FOUND", "FORBIDDEN", "NOTE_REQUIRED", "UNBOOKED_NOT_REFUNDABLE", "UNBOOKED_REFUND_PENDING", "PI_NOT_FOUND", "REFUND_NOT_SUCCEEDED", "REFUND_DISPUTED", "REFUND_ALREADY_REFUNDED", "STRIPE_UNREACHABLE"].includes(m) || /^(UNBOOKED_CLOSED|REFUND_REFUSED)(:|$)/.test(m) ? m : null;
    if (!known) console.error("unbooked payment action failed", e);
    return Response.json({ ok: false, error: known ?? "FAILED" }, { status: known === "NOT_FOUND" ? 404 : known === "FORBIDDEN" ? 403 : 409 });
  }
}

export const POST = audited("unbooked_payment", handlePOST, { entityIdFromResponse: (j) => j.sessionId });
