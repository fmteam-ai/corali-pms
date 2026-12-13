import Stripe from "stripe";
import { stripeCredentials } from "@/lib/provider-connections";

/** After commit, best effort: Stripe checkout pages of revoked balance links can no longer be paid. Never throws. */
export async function expireCheckoutSessions(ownerId: string, ids: string[]) {
  if (!ids.length) return;
  const credentials = await stripeCredentials(ownerId).catch(() => null);
  if (!credentials?.secretKey) return;
  const stripe = new Stripe(credentials.secretKey);
  for (const id of ids) await stripe.checkout.sessions.expire(id).catch(() => undefined);
}
