import type Stripe from "stripe";
import { withDisputeStatus } from "../scripts/payment-progress-core.mjs";

// Stripe's charge carries only `disputed: true`; whether a dispute is still open, won or lost is on the dispute itself.
// Every PaymentIntent the PMS reads for money decisions (staff charge / capture / «Η χρέωση έγινε» / lookups) goes
// through this wrapper: a disputed latest charge gets its newest dispute attached (payment-progress-core
// withDisputeStatus), so intentMoneyProblem tells open (held) from won (recordable) and lost (like a full refund).

type Intents = Stripe["paymentIntents"];
export type DisputeAwareIntents = Pick<Intents, "create" | "retrieve" | "capture" | "cancel" | "list">;

/** The disputes of a charge (or of a PaymentIntent when the charge id is missing); throws when Stripe does not answer. */
export function disputeLister(stripe: Pick<Stripe, "disputes">) {
  return async (charge: string, paymentIntent: string) => (await stripe.disputes.list(charge ? { charge, limit: 10 } : { payment_intent: paymentIntent, limit: 10 })).data;
}

/** `stripe.paymentIntents` whose answers carry the dispute status of a disputed latest charge. */
export function disputeAwareIntents(stripe: Pick<Stripe, "paymentIntents" | "disputes">): DisputeAwareIntents {
  const pi = stripe.paymentIntents, list = disputeLister(stripe);
  const fix = <T>(intent: T): Promise<T> => withDisputeStatus(intent, list) as Promise<T>;
  return {
    create: (async (...a: Parameters<Intents["create"]>) => fix(await pi.create(...a))) as unknown as Intents["create"],
    retrieve: (async (...a: Parameters<Intents["retrieve"]>) => fix(await pi.retrieve(...a))) as unknown as Intents["retrieve"],
    capture: (async (...a: Parameters<Intents["capture"]>) => fix(await pi.capture(...a))) as unknown as Intents["capture"],
    cancel: pi.cancel.bind(pi),
    list: (async (...a: Parameters<Intents["list"]>) => {
      const page = await pi.list(...a);
      return { ...page, data: await Promise.all(page.data.map((x) => fix(x))) };
    }) as unknown as Intents["list"],
  };
}
