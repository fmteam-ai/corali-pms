import type { PoolClient } from "pg";
import type Stripe from "stripe";

type Q = Pick<PoolClient, "query">;
type Tx = <T>(fn: (c: Q) => Promise<T>) => Promise<T>;
export type CheckoutSessionsApi = Pick<Stripe["checkout"]["sessions"], "create" | "retrieve" | "expire">;

/** Revoke every open balance link of a booking (unused, or with a Stripe page open); returns the Stripe pages to close after commit. */
export async function revokeOpenBalanceLinks(client: Q, ownerId: string, bookingId: number, exceptLinkId = 0): Promise<string[]> {
  const r = await client.query(`UPDATE balance_payment_links SET status='revoked' WHERE owner_id=$1 AND booking_id=$2 AND id<>$3 AND status IN ('active','checkout_pending') RETURNING checkout_session_id`, [ownerId, bookingId, exceptLinkId]);
  return r.rows.map((x) => x.checkout_session_id).filter((id): id is string => typeof id === "string" && id.length > 0);
}

export type BalanceProblem = "cancelled" | "already_paid" | "stale_session" | "amount";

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

/**
 * Guest presses «Pay» on a balance link: reuse the Stripe page still open for the same amount, never replace one that
 * is complete (paid or still processing), and make a new page only once the previous one is expired.
 */
export async function startBalanceCheckout(tx: Tx, sessions: CheckoutSessionsApi, o: { ownerId: string; origin: string; token: string; tokenHash: string; now?: number }): Promise<string> {
  return tx(async (client) => {
    const result = await client.query(
      `SELECT l.*,b.reference,b.balance_cents,b.guest_email,b.guest_language,b.status AS booking_status FROM balance_payment_links l JOIN bookings b ON b.id=l.booking_id AND b.owner_id=l.owner_id WHERE l.owner_id=$1 AND l.token_hash=$2 FOR UPDATE OF l,b`,
      [o.ownerId, o.tokenHash],
    );
    const row = result.rows[0], now = o.now ?? Date.now();
    if (!row || row.expires_at <= now || !["active", "checkout_pending"].includes(row.status) || ["cancelled", "no_show"].includes(row.booking_status)) throw Error("INVALID_LINK");
    const amount = Number(row.balance_cents);
    if (!Number.isSafeInteger(amount) || amount <= 0) throw Error("NOTHING_DUE");
    if (row.status === "checkout_pending" && row.checkout_session_id) {
      const current = await sessions.retrieve(String(row.checkout_session_id)).catch(() => null);
      if (!current) throw Error("CHECKOUT_FAILED");
      if (current.status === "complete") throw Error("PAYMENT_IN_PROGRESS");
      if (current.status === "open") {
        if (Number(current.amount_total) === amount && current.url) return current.url;
        // The balance changed while the old page was open: close it first, so only the new amount can be paid.
        const closed = await sessions.expire(current.id).then(() => true, () => false);
        if (!closed) throw Error("PAYMENT_IN_PROGRESS");
      }
    }
    const session = await sessions.create(
      {
        mode: "payment",
        customer_email: row.guest_email ?? undefined,
        line_items: [{ quantity: 1, price_data: { currency: "eur", unit_amount: amount, product_data: { name: `Hotel Corali · ${row.reference} · balance` } } }],
        expires_at: Math.floor((now + 31 * 60_000) / 1000),
        success_url: `${o.origin}/pay-balance?status=success&lang=${row.guest_language}`,
        cancel_url: `${o.origin}/pay-balance?token=${encodeURIComponent(o.token)}&status=cancelled&lang=${row.guest_language}`,
        metadata: { kind: "balance", owner_id: o.ownerId, booking_id: String(row.booking_id), balance_link_id: String(row.id), amount_cents: String(amount) },
      },
      { idempotencyKey: `corali-balance-${row.id}-${amount}-${row.checkout_session_id ?? "first"}-${Math.floor(now / 1860000)}` },
    );
    if (!session.url) throw Error("CHECKOUT_FAILED");
    await client.query(`UPDATE balance_payment_links SET status='checkout_pending',checkout_session_id=$1,checkout_url=$2,checkout_expires_at=$3,amount_cents=$4 WHERE id=$5`, [session.id, session.url, now + 31 * 60_000, amount, row.id]);
    return session.url;
  });
}
