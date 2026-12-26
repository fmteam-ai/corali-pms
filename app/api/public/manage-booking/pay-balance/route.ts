import Stripe from "stripe";
import { z } from "zod";
import { bookingLanguage } from "@/lib/booking-i18n";
import { db, withTransaction } from "@/lib/db";
import { env } from "@/lib/env";
import { startGuestBalancePayment } from "@/lib/guest-balance-payment";
import { bookingForToken } from "@/lib/guest-self-service";
import { stripeCredentials } from "@/lib/provider-connections";
import { allowAttempt, clientIp } from "@/lib/request-limit";
import { encryptField } from "@/lib/security/encryption";

const input = z.object({ token: z.string().min(32).max(200), lang: z.string().max(5).optional() });
const known = ["INVALID_LINK", "NOTHING_DUE", "PAYMENT_UNDER_REVIEW", "PAYMENT_IN_PROGRESS"];

/**
 * «Πληρωμή υπολοίπου» in «Η κράτησή μου»: the Stripe page for the balance, made now (lib/guest-balance-payment) — a
 * live balance link of the booking reused, a double click gets the same page, nothing beside a payment in progress.
 */
export async function POST(request: Request) {
  try {
    const x = input.parse(await request.json());
    const lang = bookingLanguage(x.lang);
    if (!(await allowAttempt(`manage-pay:${clientIp(request)}`, 30, 15 * 60_000, 15 * 60_000))) return Response.json({ ok: false, error: "TOO_MANY_ATTEMPTS" }, { status: 429 });
    const b = await bookingForToken(db(), x.token);
    if (!b) return Response.json({ ok: false, error: "INVALID_TOKEN" }, { status: 401 });
    const settings = env(), credentials = await stripeCredentials(settings.PMS_OWNER_ID);
    if (!credentials?.secretKey) return Response.json({ ok: false, error: "PAYMENT_NOT_CONFIGURED" }, { status: 503 });
    const stripe = new Stripe(credentials.secretKey);
    const url = await startGuestBalancePayment(withTransaction, stripe.checkout.sessions, {
      ownerId: settings.PMS_OWNER_ID, origin: settings.BOOKING_ORIGIN, bookingId: Number(b.id), lang, cardOnly: !credentials.options.automaticMethods,
      seal: (token) => (settings.PMS_DOCUMENT_KEY ? encryptField(token, settings.PMS_DOCUMENT_KEY) : null),
    });
    return Response.json({ ok: true, url }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    if (e instanceof z.ZodError) return Response.json({ ok: false, error: "INVALID_INPUT" }, { status: 400 });
    const m = e instanceof Error ? e.message : "";
    if (known.includes(m)) return Response.json({ ok: false, error: m }, { status: m === "INVALID_LINK" || m === "NOTHING_DUE" ? 404 : 409 });
    console.error("Guest balance payment failed", e);
    return Response.json({ ok: false, error: "CHECKOUT_FAILED" }, { status: 500 });
  }
}
