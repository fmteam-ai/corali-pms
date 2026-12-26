import type { PoolClient } from "pg";
import { statementSuffix, submitMessage } from "./payment-wait-i18n.ts";
import type Stripe from "stripe";
import { asyncPageIntent, checkoutInProgress, holdCompletedCheckout, moneyHeld, paymentInProgress, unknownChargeHold } from "../scripts/payment-progress-core.mjs";

type Q = Pick<PoolClient, "query">;
type Tx = <T>(fn: (c: Q) => Promise<T>) => Promise<T>;
export type CheckoutSessionsApi = Pick<Stripe["checkout"]["sessions"], "create" | "retrieve" | "expire">;

/** Revoke every open balance link of a booking (unused, or with a Stripe page open); returns the Stripe pages to close after commit. */
export async function revokeOpenBalanceLinks(client: Q, ownerId: string, bookingId: number, exceptLinkId = 0): Promise<string[]> {
  const r = await client.query(`UPDATE balance_payment_links SET status='revoked' WHERE owner_id=$1 AND booking_id=$2 AND id<>$3 AND status IN ('active','checkout_pending') RETURNING checkout_session_id`, [ownerId, bookingId, exceptLinkId]);
  return r.rows.map((x) => x.checkout_session_id).filter((id): id is string => typeof id === "string" && id.length > 0);
}

/** A balance page's state at Stripe read before a guest date change (lib/stripe-expire checkoutPageStates): only `open` / `expired` may be closed; `kept` (complete / processing) is read but kept. */
export type CheckoutPageState = "open" | "expired" | "kept";

/**
 * A guest date change (lib/guest-self-service): the open links were for the old amount and are revoked — except a link
 * whose Stripe page is in progress (open, awaiting the bank, or stale: payment-progress-core checkoutInProgress), which is
 * kept: revoking it would let a new link be paid beside a page that may still be paid. `inProgress`: such a page is kept,
 * so no new link may be made. Returns the Stripe pages to close after commit.
 * R21C: `pages` — the pages' state read at Stripe BEFORE the transaction (never inside it), re-checked here under the
 * lock against the link (still checkout_pending, same page): a page Stripe showed `expired` is revoked now (it can no
 * longer be paid); one Stripe showed `open` (the guest has not completed it) is no longer «in progress» for the new link,
 * but stays checkout_pending until the caller has closed it at Stripe after commit (`close`), then is revoked
 * (revokeClosedPages). A page complete / processing, or not read, is kept as before.
 */
export async function revokeLinksForNewAmount(client: Q, ownerId: string, bookingId: number, now = Date.now(), pages: ReadonlyMap<string, CheckoutPageState> = new Map()): Promise<{ expire: string[]; inProgress: boolean; close: { linkId: number; sessionId: string }[] }> {
  const pending = pages.size
    ? (await client.query(`SELECT id,checkout_session_id FROM balance_payment_links WHERE owner_id=$1 AND booking_id=$2 AND status='checkout_pending' AND checkout_session_id IS NOT NULL ORDER BY id FOR UPDATE`, [ownerId, bookingId])).rows.map((r) => ({ linkId: Number(r.id), sessionId: String(r.checkout_session_id), state: pages.get(String(r.checkout_session_id)) }))
    : [];
  const gone = pending.filter((p) => p.state === "expired").map((p) => p.linkId);
  if (gone.length) await client.query(`UPDATE balance_payment_links SET status='revoked' WHERE owner_id=$1 AND id=ANY($2::bigint[]) AND status='checkout_pending'`, [ownerId, gone]);
  const close = pending.filter((p) => p.state === "open").map(({ linkId, sessionId }) => ({ linkId, sessionId }));
  const keep = close.map((p) => p.linkId);
  const inProgress = await checkoutInProgress(client, ownerId, bookingId, now, keep.length ? keep : 0);
  if (!inProgress) {
    const r = await client.query(`UPDATE balance_payment_links SET status='revoked' WHERE owner_id=$1 AND booking_id=$2 AND status IN ('active','checkout_pending') AND id<>ALL($3::bigint[]) RETURNING checkout_session_id`, [ownerId, bookingId, keep]);
    return { expire: r.rows.map((x) => x.checkout_session_id).filter((id): id is string => typeof id === "string" && id.length > 0), inProgress, close };
  }
  await client.query(`UPDATE balance_payment_links SET status='revoked' WHERE owner_id=$1 AND booking_id=$2 AND status='active'`, [ownerId, bookingId]);
  return { expire: [], inProgress, close };
}

/**
 * After commit: the pages Stripe closed (revokeLinksForNewAmount `close`) are revoked — only if the link still shows that
 * page. R22A: also when the `checkout.session.expired` webhook of that same page came first and set the link back to
 * `active` (releaseBalanceCheckout keeps the page id): it was for the old amount and must not stay payable.
 */
export async function revokeClosedPages(client: Q, ownerId: string, closed: { linkId: number; sessionId: string }[]) {
  for (const p of closed) await client.query(`UPDATE balance_payment_links SET status='revoked' WHERE owner_id=$1 AND id=$2 AND status IN ('checkout_pending','active') AND checkout_session_id=$3`, [ownerId, p.linkId, p.sessionId]);
}

export type BalanceProblem = "cancelled" | "already_paid" | "stale_session" | "amount" | "unknown_link";

/**
 * A verified Stripe balance payment is always recorded; these are the reasons reception must check it (possible refund).
 * `balance` is the booking balance just before the payment is recorded.
 */
export function balanceCheckoutProblems(x: { amount: number; balance: number; linkStatus: string; linkSessionId: string | null; sessionId: string; bookingStatus: string }): BalanceProblem[] {
  const problems: BalanceProblem[] = [];
  if (x.bookingStatus === "cancelled" || x.bookingStatus === "no_show") problems.push("cancelled");
  if (x.linkStatus === "paid") problems.push("already_paid");
  else if (x.linkStatus !== "checkout_pending" || x.linkSessionId !== x.sessionId) problems.push("stale_session");
  if (x.amount !== x.balance) problems.push("amount");
  return problems;
}

type LinkRow = Record<string, unknown> & { id: unknown; booking_id: unknown; status: string; expires_at: unknown; checkout_session_id: string | null; checkout_url: string | null; amount_cents: unknown; balance_cents: unknown; booking_status: string };

/** Booking first, then link (the same order as the webhook, so the two never deadlock). */
async function lockLink(client: Q, ownerId: string, tokenHash: string): Promise<LinkRow | null> {
  const found = (await client.query(`SELECT booking_id FROM balance_payment_links WHERE owner_id=$1 AND token_hash=$2`, [ownerId, tokenHash])).rows[0];
  if (!found) return null;
  const booking = (await client.query(`SELECT reference,balance_cents,guest_email,guest_language,status AS booking_status FROM bookings WHERE owner_id=$1 AND id=$2 FOR UPDATE`, [ownerId, found.booking_id])).rows[0];
  const link = (await client.query(`SELECT * FROM balance_payment_links WHERE owner_id=$1 AND token_hash=$2 FOR UPDATE`, [ownerId, tokenHash])).rows[0];
  return booking && link && String(link.booking_id) === String(found.booking_id) ? ({ ...link, ...booking } as LinkRow) : null;
}

/** The link can be paid now (valid, booking open, something owed, no card payment on its way); returns the amount. */
async function payable(client: Q, ownerId: string, row: LinkRow | null, now: number) {
  if (!row || Number(row.expires_at) <= now || !["active", "checkout_pending"].includes(row.status) || ["cancelled", "no_show"].includes(row.booking_status)) throw Error("INVALID_LINK");
  const amount = Number(row.balance_cents);
  if (!Number.isSafeInteger(amount) || amount <= 0) throw Error("NOTHING_DUE");
  // a money hold (card charge with an unknown result, a refunded / disputed payment) or a dispute hold: no way to pay
  // until staff or the hourly run resolve it; the guest sees a neutral «being checked by reception» message
  // (payment-progress-core moneyHeld / unknownChargeHold)
  if (await moneyHeld(client, ownerId, Number(row.booking_id))) throw Error("PAYMENT_UNDER_REVIEW");
  // a staff or automatic card charge still processing or awaiting Stripe's answer: paying now could pay twice
  if (await paymentInProgress(client, ownerId, Number(row.booking_id), now, { checkout: false })) throw Error("PAYMENT_IN_PROGRESS");
  // another link of the booking has a Stripe page in progress (open, awaiting the bank, or stale): a page on this link
  // as well could be paid twice
  if (await checkoutInProgress(client, ownerId, Number(row.booking_id), now, Number(row.id))) throw Error("PAYMENT_IN_PROGRESS");
  return amount;
}

/**
 * Guest presses «Pay» on a balance link: reuse the Stripe page still open for the same amount, never replace one that
 * is complete (paid or still processing), and make a new page only once the previous one is expired. Decided under the
 * booking lock, Stripe called outside it, then finished under the lock after checking nothing changed meanwhile.
 */
export async function startBalanceCheckout(tx: Tx, sessions: CheckoutSessionsApi, o: { ownerId: string; origin: string; token: string; tokenHash: string; now?: number; cardOnly?: boolean; cancelUrl?: string; language?: string }): Promise<string> {
  const now = o.now ?? Date.now();
  const plan = await tx(async (client) => {
    const row = await lockLink(client, o.ownerId, o.tokenHash);
    const amount = await payable(client, o.ownerId, row, now).catch(async (e: Error) => {
      // staff are told once (committed with this transaction), then the guest gets the neutral message
      if (e.message === "PAYMENT_UNDER_REVIEW" && row) return (await unknownChargeHold(client, o.ownerId, Number(row.booking_id), now), null);
      throw e;
    });
    if (amount === null) return null;
    const r = row as LinkRow;
    return { amount, linkId: Number(r.id), bookingId: Number(r.booking_id), status: r.status, sessionId: r.checkout_session_id ?? null, reference: String(r.reference), email: (r.guest_email as string | null) ?? undefined, language: String(r.guest_language) };
  });
  if (!plan) throw Error("PAYMENT_UNDER_REVIEW");
  if (plan.status === "active" && plan.sessionId) {
    // The link's previous page (released, or kept after a recorded partial payment): re-read first — one Stripe shows
    // paid but no payment row records (webhook late or lost) is never followed by a new page: a money hold, the guest
    // sees «being checked by reception» (payment-progress-core holdCompletedCheckout).
    const previous = await sessions.retrieve(plan.sessionId, { expand: ["payment_intent"] }).catch(() => null);
    if (!previous) throw Error("CHECKOUT_FAILED");
    // completed, unpaid: a bank debit still on its way — unless its PaymentIntent failed (the guest may pay again)
    if (previous.status === "complete" && previous.payment_status !== "paid") {
      if (asyncPageIntent(previous) !== "failed") throw Error("PAYMENT_IN_PROGRESS");
    } else if (previous.status === "complete") {
      const held = await tx(async (client) => {
        const row = await lockLink(client, o.ownerId, o.tokenHash);
        if (!row || row.status !== "active" || row.checkout_session_id !== plan.sessionId) return "changed";
        return (await holdCompletedCheckout(client, o.ownerId, { linkId: plan.linkId, bookingId: plan.bookingId, amountCents: plan.amount }, previous, now)).kind;
      });
      if (held === "held") throw Error("PAYMENT_UNDER_REVIEW");
      if (held === "changed") throw Error("PAYMENT_IN_PROGRESS");
    } else if (previous.status === "open") {
      const closed = await sessions.expire(previous.id).then(() => true, () => false);
      if (!closed) throw Error("PAYMENT_IN_PROGRESS");
    }
  }
  if (plan.status === "checkout_pending" && plan.sessionId) {
    const current = await sessions.retrieve(plan.sessionId, { expand: ["payment_intent"] }).catch(() => null);
    if (!current) throw Error("CHECKOUT_FAILED");
    // complete: paid or still processing — never replaced; only a bank debit that failed (PaymentIntent
    // requires_payment_method / canceled) frees the link for a new page (it replaces this one below)
    if (current.status === "complete" && !(current.payment_status === "unpaid" && asyncPageIntent(current) === "failed")) throw Error("PAYMENT_IN_PROGRESS");
    if (current.status === "open") {
      if (Number(current.amount_total) === plan.amount && current.url) return current.url;
      // The balance changed while the old page was open: close it first, so only the new amount can be paid.
      const closed = await sessions.expire(current.id).then(() => true, () => false);
      if (!closed) throw Error("PAYMENT_IN_PROGRESS");
    }
  }
  // The page's expiry is part of the Stripe key: a retry within the same minute gets the same page, a later one a new page.
  const expiresAt = Math.floor(now / 60_000) * 60_000 + 31 * 60_000;
  const session = await sessions.create(
    {
      mode: "payment",
      // same methods as the booking checkout (PMS → Integrations → Stripe «automatic payment methods»): cards only when
      // the hotel chose cards only, so no bank debit holds the balance as «in progress» for days
      ...(o.cardOnly ? { payment_method_types: ["card" as const] } : {}),
      customer_email: plan.email,
      // the booking number first (Stripe Dashboard, receipt, card statement suffix) and the «do not close» note (6 languages)
      line_items: [{ quantity: 1, price_data: { currency: "eur", unit_amount: plan.amount, product_data: { name: `${plan.reference} · Hotel Corali · balance` } } }],
      payment_intent_data: { description: `${plan.reference} · Hotel Corali · balance`, metadata: { kind: "balance", booking_reference: plan.reference, booking_id: String(plan.bookingId) }, ...(statementSuffix(plan.reference) ? { statement_descriptor_suffix: statementSuffix(plan.reference)! } : {}) },
      custom_text: { submit: { message: submitMessage(o.language ?? plan.language, "balance") } },
      expires_at: expiresAt / 1000,
      success_url: `${o.origin}/pay-balance?status=success&lang=${o.language ?? plan.language}`,
      cancel_url: o.cancelUrl ?? `${o.origin}/pay-balance?token=${encodeURIComponent(o.token)}&status=cancelled&lang=${plan.language}`,
      metadata: { kind: "balance", owner_id: o.ownerId, booking_id: String(plan.bookingId), balance_link_id: String(plan.linkId), amount_cents: String(plan.amount), booking_reference: plan.reference },
    },
    { idempotencyKey: `corali-balance-${plan.linkId}-${plan.amount}-${plan.sessionId ?? "first"}-${expiresAt}` },
  );
  if (!session.url) throw Error("CHECKOUT_FAILED");
  const done = await tx(async (client) => {
    const row = await lockLink(client, o.ownerId, o.tokenHash);
    try {
      if (await payable(client, o.ownerId, row, now) !== plan.amount) throw Error("PAYMENT_IN_PROGRESS");
    } catch (e) {
      return { error: e as Error };
    }
    const r = row as LinkRow;
    if (r.status === "checkout_pending" && r.checkout_session_id === session.id) return { url: String(r.checkout_url ?? session.url) };
    if (r.status !== plan.status || (r.checkout_session_id ?? null) !== plan.sessionId) {
      // another «Pay» finished first: send the guest to that page (ours is closed below)
      if (r.status === "checkout_pending" && r.checkout_url && Number(r.amount_cents) === plan.amount) return { url: String(r.checkout_url), close: true };
      return { error: Error("PAYMENT_IN_PROGRESS") };
    }
    await client.query(`UPDATE balance_payment_links SET status='checkout_pending',checkout_session_id=$1,checkout_url=$2,checkout_expires_at=$3,amount_cents=$4 WHERE id=$5`, [session.id, session.url, expiresAt, plan.amount, plan.linkId]);
    return { url: session.url as string };
  });
  if ("error" in done || done.close) await sessions.expire(session.id).catch(() => undefined);
  if ("error" in done) throw done.error;
  return done.url;
}
