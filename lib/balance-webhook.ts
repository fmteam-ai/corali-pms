import type { PoolClient } from "pg";
import { balanceCheckoutProblems, revokeOpenBalanceLinks, type BalanceProblem } from "@/lib/balance-payment";
import { ensureFolio, recalcAfterPayment } from "@/lib/folio-db";
import { pushNotification } from "@/lib/pms-notifications";
import { ASYNC_CHECKOUT_MS, intentMoneyProblem } from "../scripts/payment-progress-core.mjs";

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
  unknown_link: ["ο σύνδεσμος πληρωμής δεν βρέθηκε", "the payment link was not found"],
};

function reference(session: BalanceSession) {
  const pi = session.payment_intent;
  if (typeof pi === "string" && pi) return pi;
  if (pi && typeof pi === "object" && "id" in pi && typeof pi.id === "string") return pi.id;
  return session.id;
}

/** A verified paid page that cannot be put on a booking: reception is told once per Stripe page (Stripe retries the event). */
async function unmatched(client: Q, ownerId: string, session: BalanceSession, error: string, bookingId: number | null): Promise<BalanceResult> {
  const seen = await client.query(`SELECT 1 FROM pms_notifications WHERE owner_id=$1 AND kind='payment' AND title_en LIKE $2 LIMIT 1`, [ownerId, `%unmatched Stripe payment%${session.id}%`]);
  if (!seen.rowCount) {
    const amount = Number(session.amount_total), what = `${Number.isSafeInteger(amount) && amount > 0 ? `${(amount / 100).toFixed(2)} ${String(session.currency ?? "").toUpperCase()}` : "?"} (${session.id})`;
    await pushNotification(client, ownerId, {
      kind: "payment",
      titleEl: `ΕΛΕΓΞΤΕ: πληρωμή Stripe ${what} δεν αντιστοιχίστηκε σε κράτηση (${error}) · καταχωρήστε τη ή κάντε επιστροφή`,
      titleEn: `CHECK: unmatched Stripe payment ${what} (${error}) · record it or refund`,
      link: bookingId ? `/pms/reservations/${bookingId}` : "/pms",
    });
  }
  return { status: 400, body: { ok: false, error }, expire: [] };
}

/**
 * A paid balance checkout, verified by Stripe's signature, is always recorded: payment transaction (idempotent on the
 * Stripe reference), folio payment for the amount Stripe collected, balance recalculated. Anything unusual (balance
 * changed, an old page paid, a cancelled booking, an overpayment, an unknown link) is recorded too and flagged to
 * reception. Only a page that cannot be put on one of our bookings is refused, and reported to reception.
 * `intent`: the page's PaymentIntent with `latest_charge` expanded, when Stripe could be asked (the webhook route). One
 * refunded (in part or whole) or disputed by then is not recorded: a `held` transaction (Stripe's retries change
 * nothing), the link usable again, staff told to record by hand what the hotel kept; a dispute also stops automatic
 * charging of the booking's card (`dispute_hold` attempt).
 */
export async function recordBalanceCheckout(client: Q, ownerId: string, session: BalanceSession, intent?: unknown): Promise<BalanceResult> {
  const m = session.metadata ?? {};
  const linkId = Number(m.balance_link_id), bookingId = Number(m.booking_id), amount = Number(session.amount_total);
  const knownBooking = m.owner_id === ownerId && Number.isSafeInteger(bookingId) && bookingId > 0;
  if (!knownBooking || !Number.isSafeInteger(amount) || amount <= 0 || session.currency?.toLowerCase() !== "eur") return unmatched(client, ownerId, session, "INVALID_BALANCE_METADATA", null);
  const booking = (await client.query(`SELECT * FROM bookings WHERE id=$1 AND owner_id=$2 FOR UPDATE`, [bookingId, ownerId])).rows[0];
  if (!booking) return unmatched(client, ownerId, session, "BALANCE_LINK_MISMATCH", null);
  const link = Number.isSafeInteger(linkId) ? (await client.query(`SELECT * FROM balance_payment_links WHERE id=$1 AND owner_id=$2 FOR UPDATE`, [linkId, ownerId])).rows[0] : null;
  // a link of another booking: which booking was paid is ambiguous
  if (link && Number(link.booking_id) !== bookingId) return unmatched(client, ownerId, session, "BALANCE_LINK_MISMATCH", bookingId);
  const ref = reference(session), now = Date.now();
  const problem = intent && typeof intent === "object" ? intentMoneyProblem(intent) : null;
  if (problem) return holdProblemCheckout(client, ownerId, session, { bookingId, bookingReference: String(booking.reference), linkId: link ? linkId : 0, ref, amount, problem, now });
  const inserted = await client.query(
    `INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,currency,created_at) VALUES($1,$2,'stripe',$3,'payment','succeeded',$4,'EUR',$5) ON CONFLICT(provider,provider_reference) DO NOTHING RETURNING id`,
    [ownerId, bookingId, ref, amount, now],
  );
  if (!inserted.rowCount) return { status: 200, body: { ok: true, duplicate: true }, expire: [] };
  const before = Number(booking.balance_cents);
  const problems = link
    ? balanceCheckoutProblems({ amount, balance: before, linkStatus: String(link.status), linkSessionId: link.checkout_session_id ?? null, sessionId: session.id, bookingStatus: String(booking.status) })
    : (["unknown_link", ...balanceCheckoutProblems({ amount, balance: before, linkStatus: "checkout_pending", linkSessionId: session.id, sessionId: session.id, bookingStatus: String(booking.status) })] as BalanceProblem[]);
  await ensureFolio(client, ownerId, booking);
  const line = await client.query(
    `INSERT INTO folio_entries(owner_id,booking_id,entry_type,description,amount_cents,payer,actor_id,created_at,payment_method,receipt_reference) VALUES($1,$2,'payment','Stripe balance payment',$3,'guest','stripe-webhook',$4,'stripe',$5) ON CONFLICT DO NOTHING RETURNING id`,
    [ownerId, bookingId, -amount, now, ref],
  );
  await recalcAfterPayment(client, ownerId, bookingId, amount, Boolean(line.rowCount));
  const after = (await client.query(`SELECT balance_cents,balance_deadline_at,status FROM bookings WHERE owner_id=$1 AND id=$2`, [ownerId, bookingId])).rows[0];
  const remaining = Number(after?.balance_cents);
  // The payment deadline ends only when nothing is owed any more; a partial payment keeps it, and the same link stays
  // usable for the rest while it is valid.
  if (!(remaining > 0)) await client.query(`UPDATE bookings SET balance_deadline_at=NULL WHERE owner_id=$1 AND id=$2 AND balance_deadline_at IS NOT NULL`, [ownerId, bookingId]);
  const keepDeadline = remaining > 0 && after?.balance_deadline_at !== null && after?.balance_deadline_at !== undefined;
  const reusable = keepDeadline && link && Number(link.expires_at) > now && after?.status === "confirmed";
  if (link) {
    await client.query(reusable
      ? `UPDATE balance_payment_links SET status='active',paid_at=COALESCE(paid_at,$1),checkout_url=NULL,checkout_expires_at=NULL WHERE id=$2`
      : `UPDATE balance_payment_links SET status='paid',paid_at=COALESCE(paid_at,$1) WHERE id=$2`, [now, linkId]);
  }
  const expire = await revokeOpenBalanceLinks(client, ownerId, bookingId, link ? linkId : 0);
  const label = `${euro(amount)} · ${booking.reference}`;
  if (problems.length) {
    const over = Math.max(0, amount - Math.max(0, before));
    const deadlineEl = keepDeadline ? " · η προθεσμία πληρωμής παραμένει" : "", deadlineEn = keepDeadline ? " · the payment deadline still applies" : "";
    const extraEl = over > 0 ? ` · υπερπληρωμή ${euro(over)}` : remaining > 0 ? ` · υπόλοιπο ${euro(remaining)}${deadlineEl}` : "";
    const extraEn = over > 0 ? ` · overpaid ${euro(over)}` : remaining > 0 ? ` · balance ${euro(remaining)}${deadlineEn}` : "";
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

type MoneyProblem = { reason: string; keptCents?: number; refundedCents?: number };
/** A paid balance page whose PaymentIntent was refunded / disputed by the time the webhook came (recordBalanceCheckout). */
async function holdProblemCheckout(client: Q, ownerId: string, session: BalanceSession, x: { bookingId: number; bookingReference: string; linkId: number; ref: string; amount: number; problem: MoneyProblem; now: number }): Promise<BalanceResult> {
  const held = await client.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,currency,created_at) VALUES($1,$2,'stripe',$3,'payment','held',$4,'EUR',$5) ON CONFLICT(provider,provider_reference) DO NOTHING RETURNING id`, [ownerId, x.bookingId, x.ref, x.amount, x.now]);
  if (!held.rowCount) return { status: 200, body: { ok: true, duplicate: true }, expire: [] };
  if (x.linkId) await client.query(`UPDATE balance_payment_links SET status='active',checkout_url=NULL,checkout_expires_at=NULL WHERE id=$1 AND owner_id=$2 AND status='checkout_pending' AND checkout_session_id=$3`, [x.linkId, ownerId, session.id]);
  if (x.problem.reason === "disputed") await client.query(`INSERT INTO balance_collection_attempts(owner_id,booking_id,amount_cents,status,provider_reference,created_at) VALUES($1,$2,$3,'dispute_hold',$4,$5)`, [ownerId, x.bookingId, x.amount, x.ref, x.now]);
  const why: [string, string] = x.problem.reason === "partial_refund"
    ? [`έχει μερική επιστροφή χρημάτων (κρατήθηκε ${euro(Number(x.problem.keptCents))}, επιστροφή ${euro(Number(x.problem.refundedCents))})`, `was partly refunded (kept ${euro(Number(x.problem.keptCents))}, refunded ${euro(Number(x.problem.refundedCents))})`]
    : x.problem.reason === "refunded" ? ["έχει πλήρη επιστροφή χρημάτων", "was fully refunded"]
    : x.problem.reason === "disputed" ? ["είναι σε αμφισβήτηση (dispute) · η αυτόματη χρέωση της κάρτας σταματά για την κράτηση", "is disputed · automatic charging of the card stops for this booking"]
    : ["είναι σε άλλο νόμισμα", "is in another currency"];
  await pushNotification(client, ownerId, {
    kind: "payment",
    titleEl: `ΕΛΕΓΞΤΕ στο Stripe: η πληρωμή υπολοίπου ${euro(x.amount)} · ${x.bookingReference} (${x.ref}) ${why[0]} — δεν καταχωρήθηκε· καταχωρήστε χειροκίνητα στο folio ό,τι κρατήθηκε`.slice(0, 300),
    titleEn: `CHECK in Stripe: the balance payment ${euro(x.amount)} · ${x.bookingReference} (${x.ref}) ${why[1]} — not recorded; record by hand in the folio what was kept`.slice(0, 300),
    link: `/pms/reservations/${x.bookingId}`,
  });
  return { status: 200, body: { ok: true, held: true, problem: x.problem.reason }, expire: [] };
}

/**
 * A completed balance page whose money is still on its way (bank debit): the link stays «payment in progress» until
 * Stripe's final event (async_payment_succeeded / async_payment_failed), at most ASYNC_CHECKOUT_MS.
 */
export async function holdBalanceCheckout(client: Q, ownerId: string, session: BalanceSession, now = Date.now()) {
  const linkId = Number(session.metadata?.balance_link_id);
  if (session.metadata?.owner_id !== ownerId || !Number.isSafeInteger(linkId)) return { ok: true, ignored: true };
  const r = await client.query(`UPDATE balance_payment_links SET checkout_expires_at=GREATEST(COALESCE(checkout_expires_at,0),$4::bigint) WHERE id=$1 AND owner_id=$2 AND status='checkout_pending' AND checkout_session_id=$3`, [linkId, ownerId, session.id, now + ASYNC_CHECKOUT_MS]);
  return { ok: true, pending: true, held: r.rowCount ? 1 : 0 };
}

/** An expired or failed balance checkout page: the link can be used again (a new page is made on the next «Pay»). */
export async function releaseBalanceCheckout(client: Q, ownerId: string, session: BalanceSession) {
  const linkId = Number(session.metadata?.balance_link_id);
  if (session.metadata?.owner_id !== ownerId || !Number.isSafeInteger(linkId)) return { ok: true, ignored: true };
  const r = await client.query(`UPDATE balance_payment_links SET status='active',checkout_url=NULL,checkout_expires_at=NULL WHERE id=$1 AND owner_id=$2 AND status='checkout_pending' AND checkout_session_id=$3`, [linkId, ownerId, session.id]);
  return { ok: true, released: r.rowCount ? 1 : 0 };
}
