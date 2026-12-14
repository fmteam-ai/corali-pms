import Stripe from "stripe";
import { stripeCredentials } from "@/lib/provider-connections";
import type { CheckoutPageState } from "@/lib/balance-payment";

async function stripeClient(ownerId: string) {
  const credentials = await stripeCredentials(ownerId).catch(() => null);
  return credentials?.secretKey ? new Stripe(credentials.secretKey) : null;
}

/**
 * After commit, best effort: Stripe checkout pages of revoked balance links can no longer be paid. Never throws.
 * Returns the pages Stripe closed (a page already complete, a Stripe error or no Stripe key: not returned).
 */
export async function expireCheckoutSessions(ownerId: string, ids: string[]): Promise<string[]> {
  if (!ids.length) return [];
  const stripe = await stripeClient(ownerId);
  if (!stripe) return [];
  const closed: string[] = [];
  // R22A: an expire Stripe refuses on a page already expired (by Stripe, or by an earlier call) is closed all the same
  for (const id of ids) if (await stripe.checkout.sessions.expire(id).then(() => true, () => stripe.checkout.sessions.retrieve(id).then((page) => page?.status === "expired", () => false))) closed.push(id);
  return closed;
}

/**
 * R21C: before a guest date change (outside any transaction), the state at Stripe of the booking's balance pages in
 * progress: `open` (the guest has not completed it — it may be closed), `expired` (can no longer be paid) or `kept`
 * (R23A NIT-1: read, complete — paid or a bank debit still processing — so it cannot be closed: kept, and never tried
 * again after commit). A page Stripe could not be asked about is left out: it is kept, and closed best effort after
 * commit. Never throws.
 */
export async function checkoutPageStates(ownerId: string, ids: string[]): Promise<Map<string, CheckoutPageState>> {
  const states = new Map<string, CheckoutPageState>();
  if (!ids.length) return states;
  const stripe = await stripeClient(ownerId);
  if (!stripe) return states;
  for (const id of ids) {
    const page = await stripe.checkout.sessions.retrieve(id).catch(() => null);
    const status = page?.status;
    if (status === "open") states.set(id, "open");
    else if (status === "expired") states.set(id, "expired");
    else if (status === "complete") states.set(id, "kept");
  }
  return states;
}
