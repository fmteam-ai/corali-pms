import type { PoolClient } from "pg";
import { balanceCheckoutProblems, revokeOpenBalanceLinks, type BalanceProblem } from "@/lib/balance-payment";
import { ensureFolio, recalcBooking } from "@/lib/folio-db";
import { pushNotification } from "@/lib/pms-notifications";

type Q = Pick<PoolClient, "query">;
export type BalanceSession = { id: string; amount_total?: number | null; currency?: string | null; payment_intent?: unknown; metadata?: Record<string, string> | null };
/** HTTP answer for Stripe, plus the other balance checkout pages to close once the transaction has committed. */
export type BalanceResult = { status: number; body: Record<string, unknown>; expire: string[] };

const euro = (c: number) => `€${(c / 100).toFixed(2)}`;
const problemText: Record<BalanceProblem, [string, string]> = {
  cancelled: ["η κράτηση είναι ακυρωμένη", "the booking is cancelled"],
  already_paid: ["ο σύνδεσμος είχε ήδη πληρωθεί (διπλή πληρωμή;)", "the link was already paid (double payment?)"],
  stale_session: ["πληρώθηκε παλιά σελίδα πληρωμής", "an old payment page was paid"],
  amount: ["το ποσό διαφέρει από το υπόλοιπο", "the amount differs from the balance"],
};

function reference(session: BalanceSession) {
  const pi = session.payment_intent;
  if (typeof pi === "string" && pi) return pi;
  if (pi && typeof pi === "object" && "id" in pi && typeof pi.id === "string") return pi.id;
  return session.id;
}

/**
 * A paid balance checkout, verified by Stripe's signature, is always recorded: payment transaction (idempotent on the
 * Stripe reference), folio payment for the amount Stripe collected, balance recalculated. Anything unusual (balance
 * changed, an old page paid, a cancelled booking, an overpayment) is recorded too and flagged to reception. Only
 * metadata that does not point at one of our links is refused.
 */
export async function recordBalanceCheckout(client: Q, ownerId: string, session: BalanceSession): Promise<BalanceResult> {
  const m = session.metadata ?? {};
  const linkId = Number(m.balance_link_id), bookingId = Number(m.booking_id), amount = Number(session.amount_total);
  const refuse = (error: string): BalanceResult => ({ status: 400, body: { ok: false, error }, expire: [] });
  if (m.owner_id !== ownerId || !Number.isSafeInteger(linkId) || !Number.isSafeInteger(bookingId) || !Number.isSafeInteger(amount) || amount <= 0 || session.currency?.toLowerCase() !== "eur") return refuse("INVALID_BALANCE_METADATA");
  const booking = (await client.query(`SELECT * FROM bookings WHERE id=$1 AND owner_id=$2 FOR UPDATE`, [bookingId, ownerId])).rows[0];
  const link = booking ? (await client.query(`SELECT * FROM balance_payment_links WHERE id=$1 AND owner_id=$2 FOR UPDATE`, [linkId, ownerId])).rows[0] : null;
  if (!booking || !link || Number(link.booking_id) !== bookingId) return refuse("BALANCE_LINK_MISMATCH");
  const ref = reference(session), now = Date.now();
  const inserted = await client.query(
    `INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,currency,created_at) VALUES($1,$2,'stripe',$3,'payment','succeeded',$4,'EUR',$5) ON CONFLICT(provider,provider_reference) DO NOTHING RETURNING id`,
    [ownerId, bookingId, ref, amount, now],
  );
  if (!inserted.rowCount) return { status: 200, body: { ok: true, duplicate: true }, expire: [] };
  const problems = balanceCheckoutProblems({ amount, balance: Number(booking.balance_cents), linkStatus: String(link.status), linkSessionId: link.checkout_session_id ?? null, sessionId: session.id, bookingStatus: String(booking.status) });
  await ensureFolio(client, ownerId, booking);
  await client.query(
    `INSERT INTO folio_entries(owner_id,booking_id,entry_type,description,amount_cents,payer,actor_id,created_at,payment_method,receipt_reference) VALUES($1,$2,'payment','Stripe balance payment',$3,'guest','stripe-webhook',$4,'stripe',$5) ON CONFLICT DO NOTHING`,
    [ownerId, bookingId, -amount, now, ref],
  );
  await recalcBooking(client, ownerId, bookingId);
  await client.query(`UPDATE balance_payment_links SET status='paid',paid_at=COALESCE(paid_at,$1) WHERE id=$2`, [now, linkId]);
  // The 48-hour deadline belongs to the request this link answered: once that link is paid it no longer applies.
  await client.query(`UPDATE bookings SET balance_deadline_at=NULL WHERE owner_id=$1 AND id=$2 AND balance_deadline_at IS NOT NULL AND (balance_cents<=0 OR balance_deadline_at=$3)`, [ownerId, bookingId, Number(link.expires_at)]);
  const expire = await revokeOpenBalanceLinks(client, ownerId, bookingId, linkId);
  const label = `${euro(amount)} · ${booking.reference}`;
  if (problems.length) {
    const after = (await client.query(`SELECT balance_cents FROM bookings WHERE owner_id=$1 AND id=$2`, [ownerId, bookingId])).rows[0];
    const over = Math.max(0, amount - Math.max(0, Number(booking.balance_cents)));
    const extraEl = over > 0 ? ` · υπερπληρωμή ${euro(over)}` : Number(after?.balance_cents) > 0 ? ` · υπόλοιπο ${euro(Number(after.balance_cents))}` : "";
    const extraEn = over > 0 ? ` · overpaid ${euro(over)}` : Number(after?.balance_cents) > 0 ? ` · balance ${euro(Number(after.balance_cents))}` : "";
    await pushNotification(client, ownerId, {
      kind: "payment",
      titleEl: `ΕΛΕΓΞΤΕ: πληρωμή υπολοίπου ${label} — ${problems.map((p) => problemText[p][0]).join(", ")}${extraEl} · πιθανή επιστροφή`,
      titleEn: `CHECK: balance payment ${label} — ${problems.map((p) => problemText[p][1]).join(", ")}${extraEn} · possible refund`,
      link: `/pms/reservations/${bookingId}`,
    });
  } else {
    await pushNotification(client, ownerId, { kind: "payment", titleEl: `Πληρωμή υπολοίπου ${label}`, titleEn: `Balance payment ${label}`, link: `/pms/reservations/${bookingId}` });
  }
  return { status: 200, body: { ok: true, recorded: true, ...(problems.length ? { check: problems } : {}) }, expire };
}

/** An expired or failed balance checkout page: the link can be used again (a new page is made on the next «Pay»). */
export async function releaseBalanceCheckout(client: Q, ownerId: string, session: BalanceSession) {
  const linkId = Number(session.metadata?.balance_link_id);
  if (session.metadata?.owner_id !== ownerId || !Number.isSafeInteger(linkId)) return { ok: true, ignored: true };
  const r = await client.query(`UPDATE balance_payment_links SET status='active',checkout_url=NULL,checkout_expires_at=NULL WHERE id=$1 AND owner_id=$2 AND status='checkout_pending' AND checkout_session_id=$3`, [linkId, ownerId, session.id]);
  return { ok: true, released: r.rowCount ? 1 : 0 };
}
