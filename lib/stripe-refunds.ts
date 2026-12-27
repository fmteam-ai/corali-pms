// Π2 (26/12/2026): Stripe refunds on the folio. A refund made in the Stripe Dashboard reaches the PMS through the
// webhook (charge.refunded, refund.created / refund.updated / refund.failed); one made with «Επιστροφή μέσω Stripe» on
// the reservation is written at once. Either way each Stripe refund is booked ONCE (table stripe_refunds, keyed by the
// refund id): an «Επιστροφή» line, method Stripe, on the reservation of the payment it refunds; a refund Stripe later
// reports failed gets a line that cancels it. Stripe is always called outside the database transaction.
import type { PoolClient } from "pg";
import { ensureFolio, recalcBooking } from "@/lib/folio-db";
import { pushNotification } from "@/lib/pms-notifications";
import { applyUnbookedRefunds, type UnbookedRefund } from "../scripts/unbooked-payment-core.mjs";
import { otaBooking } from "@/lib/ota-booking";
import { cardFeeSql, keptCardFee } from "../scripts/automation-core.mjs";

type Q = Pick<PoolClient, "query">;
type Tx = <T>(fn: (c: Q) => Promise<T>) => Promise<T>;

export type StripeRefund = { id: string; amount: number; status?: string | null; currency?: string | null; payment_intent?: string | { id: string } | null; metadata?: Record<string, string> | null; created?: number | null };
/** Refund statuses that mean money goes (or went) back to the guest; `failed` / `canceled`: it did not. */
export const ACTIVE_REFUND = ["succeeded", "pending", "requires_action"];
const FAILED_REFUND = ["failed", "canceled"];
/**
 * `before_live`: a refund Stripe made before this feature went live on this database (staff typed those on the folio by
 * hand): recorded so staff see it and Stripe's money is right, never booked as a folio line. It is money Stripe no longer
 * holds, so it counts with the active ones for what can still be refunded (`predates` does not: that payment reached the
 * folio at the amount kept).
 */
export const BEFORE_LIVE = "before_live";
const NOT_HELD = [...ACTIVE_REFUND, BEFORE_LIVE];
/** Key (schema_data_migrations) of the moment Stripe refunds started being booked on this owner's folios. */
export const liveKey = (ownerId: string) => `feature:stripe-refunds-live:${ownerId}`;
let warnedLazyLive = false;

/**
 * Since when Stripe refunds are booked on the folio (ms): recorded once per owner, never moved. Installs set it at
 * migration time (scripts/migrate-core.mjs), before the new code runs and before Stripe's refund events are switched
 * on. Review 26/12/2026 (2nd): a database the installer did not migrate (development, tests) gets it on first use at
 * exactly that moment — no grace back in time (a refund staff typed by hand within the last hour would otherwise be
 * booked a second time) — and a warning in the log, once per process (no secrets: the owner id only).
 */
export async function stripeRefundsLiveSince(c: Q, ownerId: string, now = Date.now()): Promise<number> {
  const read = async () => (await c.query(`SELECT applied_at FROM schema_data_migrations WHERE key=$1`, [liveKey(ownerId)])).rows[0]?.applied_at;
  let at = await read();
  if (at === undefined || at === null) {
    if (!warnedLazyLive) { warnedLazyLive = true; console.warn(`stripe refunds: the live moment was not set by the installer for ${ownerId}; set now (first use)`); }
    await c.query(`INSERT INTO schema_data_migrations(key,applied_at,how) VALUES($1,$2,'stripe refunds live (first use)') ON CONFLICT (key) DO NOTHING`, [liveKey(ownerId), now]);
    at = await read();
  }
  return Number(at);
}
const euro = (c: number) => `€${(c / 100).toFixed(2)}`;
const idOf = (v: string | { id: string } | null | undefined) => (typeof v === "string" ? v : v && typeof v === "object" ? String(v.id) : null);

export type StripePayment = { paymentIntent: string; paidCents: number; refundedCents: number; refundableCents: number; at: number; cardFeeKeptCents: number };

/** The Stripe payments on a reservation's folio (one per PaymentIntent) with what was refunded of each through Stripe. */
export async function stripePaymentsOfBooking(c: Q, ownerId: string, bookingId: number): Promise<StripePayment[]> {
  const paid = await c.query(
    `SELECT split_part(receipt_reference,'#',1) AS pi,COALESCE(sum(-amount_cents),0)::bigint AS paid,min(created_at)::bigint AS at FROM folio_entries
      WHERE owner_id=$1 AND booking_id=$2 AND entry_type='payment' AND payment_method='stripe' AND receipt_reference LIKE 'pi\\_%' GROUP BY 1 ORDER BY 3`,
    [ownerId, bookingId],
  );
  const refunded = await c.query(`SELECT payment_intent_id AS pi,COALESCE(sum(amount_cents),0)::bigint AS cents FROM stripe_refunds WHERE owner_id=$1 AND booking_id=$2 AND status=ANY($3::text[]) GROUP BY 1`, [ownerId, bookingId, NOT_HELD]);
  const back = new Map(refunded.rows.map((r) => [String(r.pi), Number(r.cents)]));
  // Owner decision «Α» 27/12/2026: the card processing fee charged on a direct booking is non-refundable — what can
  // still be refunded through Stripe, over all its payments, is what was paid less what was refunded less that fee
  // (each payment: never more than its own remainder; checked again before every refund)
  // a deposit keeps only its share of the fee (keptCardFee, the same rule and the same «paid» — the folio's payments —
  // as the reservation's «Προς επιστροφή»), so the two agree to the cent
  const b = (await c.query(`SELECT b.channel,b.external_channel,b.total_cents,${cardFeeSql("b.owner_id", "b.id")} AS fee,
      (SELECT COALESCE(sum(-p.amount_cents),0) FROM folio_entries p WHERE p.owner_id=b.owner_id AND p.booking_id=b.id AND p.entry_type='payment')::bigint AS folio_paid
      FROM bookings b WHERE b.owner_id=$1 AND b.id=$2`, [ownerId, bookingId])).rows[0];
  const rows = paid.rows.filter((r) => Number(r.paid) > 0);
  const fee = b && !otaBooking(b) ? keptCardFee({ feeCents: b.fee, paidCents: b.folio_paid, totalCents: b.total_cents }) : 0;
  const remaining = rows.reduce((a, r) => a + Math.max(0, Number(r.paid) - (back.get(String(r.pi)) ?? 0)), 0);
  const room = Math.max(0, remaining - fee);
  return rows.map((r) => {
    const refundedCents = back.get(String(r.pi)) ?? 0;
    const own = Math.max(0, Number(r.paid) - refundedCents);
    return { paymentIntent: String(r.pi), paidCents: Number(r.paid), refundedCents, refundableCents: Math.min(own, room), at: Number(r.at), cardFeeKeptCents: Math.min(fee, remaining) };
  });
}

/**
 * Stripe refunds of a reservation that are recorded but NOT booked on its folio, for staff to see: `before_live` (made
 * before Stripe refunds were booked automatically — staff typed them by hand) and `predates` (made before the payment
 * reached the folio, which holds the amount kept).
 */
export async function unbookedStripeRefunds(c: Q, ownerId: string, bookingId: number): Promise<{ refundId: string; paymentIntent: string; cents: number; status: string }[]> {
  const r = await c.query(`SELECT refund_id,payment_intent_id,amount_cents,status FROM stripe_refunds WHERE owner_id=$1 AND booking_id=$2 AND status IN ('before_live','predates') ORDER BY created_at,refund_id`, [ownerId, bookingId]);
  return r.rows.map((x) => ({ refundId: String(x.refund_id), paymentIntent: String(x.payment_intent_id), cents: Number(x.amount_cents), status: String(x.status) }));
}

type Share = { bookingId: number; paid: number; refunded: number };

/**
 * Which reservation(s) a refund of a PaymentIntent goes to. One reservation: all of it. Several (one online payment for
 * several rooms): the reservation named in the refund's metadata (a refund from the PMS), otherwise what each still holds
 * from that payment, in room order; anything above that goes to the last one.
 */
export function allocateRefund(amount: number, shares: Share[], hint: number | null): { bookingId: number; cents: number }[] {
  if (!shares.length || !(amount > 0)) return [];
  const named = hint !== null ? shares.find((s) => s.bookingId === hint) : undefined;
  if (named || shares.length === 1) return [{ bookingId: (named ?? shares[0]).bookingId, cents: amount }];
  const out: { bookingId: number; cents: number }[] = [];
  let left = amount;
  for (const s of shares) {
    const take = Math.min(left, Math.max(0, s.paid - s.refunded));
    if (take > 0) { out.push({ bookingId: s.bookingId, cents: take }); left -= take; }
    if (left <= 0) break;
  }
  if (left > 0) {
    const last = shares.at(-1)!.bookingId, row = out.find((o) => o.bookingId === last);
    if (row) row.cents += left; else out.push({ bookingId: last, cents: left });
  }
  return out;
}

/** The reservations a PaymentIntent paid (folio payment lines `pi_…` / `pi_…#n`, else the payment transaction), in room order. */
async function sharesOf(c: Q, ownerId: string, pi: string): Promise<Share[]> {
  const lines = await c.query(
    `SELECT booking_id,COALESCE(sum(-amount_cents),0)::bigint AS paid,min(receipt_reference) AS ref FROM folio_entries
      WHERE owner_id=$1 AND entry_type='payment' AND payment_method='stripe' AND (receipt_reference=$2 OR receipt_reference LIKE $3) GROUP BY booking_id`,
    [ownerId, pi, `${pi}#%`],
  );
  let rows = lines.rows.map((r) => ({ bookingId: Number(r.booking_id), paid: Number(r.paid), order: Number(String(r.ref).split("#")[1] ?? 0) }));
  if (!rows.length) {
    const t = (await c.query(`SELECT booking_id,amount_cents FROM payment_transactions WHERE owner_id=$1 AND provider='stripe' AND provider_reference=$2 AND status IN ('succeeded','paid')`, [ownerId, pi])).rows[0];
    if (t) rows = [{ bookingId: Number(t.booking_id), paid: Number(t.amount_cents), order: 0 }];
  }
  rows.sort((a, b) => a.order - b.order || a.bookingId - b.bookingId);
  const refunded = await c.query(`SELECT booking_id,COALESCE(sum(amount_cents),0)::bigint AS cents FROM stripe_refunds WHERE owner_id=$1 AND payment_intent_id=$2 AND status=ANY($3::text[]) GROUP BY booking_id`, [ownerId, pi, NOT_HELD]);
  const back = new Map(refunded.rows.map((r) => [Number(r.booking_id), Number(r.cents)]));
  return rows.map((r) => ({ bookingId: r.bookingId, paid: r.paid, refunded: back.get(r.bookingId) ?? 0 }));
}

export type RefundSync = { unknown: boolean; written: { refundId: string; bookingId: number; cents: number }[]; reversed: { refundId: string; bookingId: number; cents: number }[]; failed: string[] };

/**
 * Book the refunds of one PaymentIntent on the folio, in the caller's transaction. Idempotent: a refund already booked
 * is never booked again (a duplicate or late event, the button and the webhook both seeing it); a partial refund adds
 * only its own amount; a refund that turns failed / canceled after it was booked is cancelled by a line of its own.
 * `unknown`: no reservation has this payment (another hotel's, or never recorded) — nothing is written.
 */
export async function syncStripeRefunds(c: Q, ownerId: string, pi: string, refunds: StripeRefund[], o: { actor: string; now?: number }): Promise<RefundSync> {
  const now = o.now ?? Date.now(), out: RefundSync = { unknown: false, written: [], reversed: [], failed: [] };
  const mine = refunds.filter((r) => r && typeof r.id === "string" && r.id && idOf(r.payment_intent) === pi && Number.isSafeInteger(Number(r.amount)) && Number(r.amount) > 0 && (!r.currency || String(r.currency).toLowerCase() === "eur"));
  const first = await sharesOf(c, ownerId, pi);
  if (!first.length) return { ...out, unknown: true };
  // every reservation of the payment locked (id order: the same order as any other path), then read again under the lock
  const locked = new Map<number, Record<string, unknown>>();
  for (const id of [...new Set(first.map((s) => s.bookingId))].sort((a, b) => a - b)) {
    const b = (await c.query(`SELECT id,reference,total_cents,balance_cents,check_in,check_out,folio_initialized_at,created_at,status FROM bookings WHERE owner_id=$1 AND id=$2 FOR UPDATE`, [ownerId, id])).rows[0];
    if (b) locked.set(id, b);
  }
  const touched = new Set<number>();
  const firstPaymentAt = (await c.query(`SELECT min(created_at)::bigint AS at FROM folio_entries WHERE owner_id=$1 AND entry_type='payment' AND payment_method='stripe' AND (receipt_reference=$2 OR receipt_reference LIKE $3)`, [ownerId, pi, `${pi}#%`])).rows[0]?.at;
  const firstPaymentAtMs = firstPaymentAt === null || firstPaymentAt === undefined ? null : Number(firstPaymentAt);
  // before this feature went live staff typed Stripe refunds on the folio by hand: the first refund event of a payment
  // lists those too (stripe_refunds starts empty) — recorded `before_live`, never booked again. Compared in whole seconds
  // (Stripe's `created`): a refund in the very second of the switch counts as new.
  const liveSinceSec = Math.floor((await stripeRefundsLiveSince(c, ownerId, now)) / 1000);
  const booked = new Map<string, Record<string, unknown>[]>();
  if (mine.length) for (const r of (await c.query(`SELECT * FROM stripe_refunds WHERE owner_id=$1 AND refund_id=ANY($2::text[])`, [ownerId, mine.map((r) => r.id)])).rows) booked.set(String(r.refund_id), [...(booked.get(String(r.refund_id)) ?? []), r]);
  for (const r of [...mine].sort((a, b) => Number(a.created ?? 0) - Number(b.created ?? 0))) {
    const status = String(r.status ?? "succeeded"), rows = booked.get(r.id) ?? [];
    if (ACTIVE_REFUND.includes(status)) {
      if (rows.length) continue; // booked already (by the button or an earlier event)
      const shares = (await sharesOf(c, ownerId, pi)).filter((s) => locked.has(s.bookingId));
      const hint = Number(r.metadata?.booking_id);
      // a refund made before the payment reached the folio is already in it: a payment refunded by the time it was
      // recorded is held and recorded by staff at the amount kept («Η χρέωση έγινε»). Noted (status `predates`), not booked.
      const predates = Number(r.created ?? 0) > 0 && firstPaymentAtMs !== null && Number(r.created) * 1000 < firstPaymentAtMs;
      const beforeLive = !predates && Number(r.created ?? 0) > 0 && Number(r.created) < liveSinceSec;
      for (const part of allocateRefund(Number(r.amount), shares, Number.isSafeInteger(hint) ? hint : null)) {
        const ins = await c.query(`INSERT INTO stripe_refunds(owner_id,refund_id,booking_id,payment_intent_id,amount_cents,status,source,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$8) ON CONFLICT DO NOTHING RETURNING refund_id`, [ownerId, r.id, part.bookingId, pi, part.cents, predates ? "predates" : beforeLive ? BEFORE_LIVE : status, o.actor, now]);
        if (!ins.rowCount || predates || beforeLive) continue;
        const b = locked.get(part.bookingId)!;
        await ensureFolio(c, ownerId, b as never);
        const line = await c.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,category,description,amount_cents,payer,actor_id,created_at,payment_method,receipt_reference) VALUES($1,$2,'refund','other',$3,$4,'guest',$5,$6,'stripe',$7) RETURNING id`, [ownerId, part.bookingId, "Επιστροφή Stripe / Stripe refund", part.cents, o.actor, now, r.id]);
        await c.query(`UPDATE stripe_refunds SET folio_entry_id=$1 WHERE owner_id=$2 AND refund_id=$3 AND booking_id=$4`, [line.rows[0].id, ownerId, r.id, part.bookingId]);
        await c.query(`INSERT INTO reservation_audit(owner_id,booking_id,actor_id,action,before_json,after_json,created_at) VALUES($1,$2,$3,'stripe_refund',$4,$5,$6)`, [ownerId, part.bookingId, o.actor, JSON.stringify({ balance_cents: Number(b.balance_cents) }), JSON.stringify({ refund: r.id, payment_intent: pi, amount_cents: part.cents, status }), now]);
        out.written.push({ refundId: r.id, bookingId: part.bookingId, cents: part.cents });
        touched.add(part.bookingId);
      }
    } else if (FAILED_REFUND.includes(status)) {
      const live = rows.filter((x) => ACTIVE_REFUND.includes(String(x.status)));
      const typed = rows.filter((x) => String(x.status) === BEFORE_LIVE);
      // a refund from before the feature (staff typed it by hand) that Stripe now reports failed: recorded, no folio line
      // (none was booked); staff are told below — their hand-typed line is theirs to reverse
      if (typed.length) await c.query(`UPDATE stripe_refunds SET status=$1,updated_at=$2 WHERE owner_id=$3 AND refund_id=$4 AND status=$5`, [status, now, ownerId, r.id, BEFORE_LIVE]);
      if (!live.length && rows.length && !typed.length) continue; // failure already handled
      if (live.length) {
        for (const x of live) {
          const bookingId = Number(x.booking_id), cents = Number(x.amount_cents), b = locked.get(bookingId);
          if (!b) continue;
          const line = await c.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,category,description,amount_cents,payer,actor_id,created_at,payment_method,receipt_reference) VALUES($1,$2,'refund','other',$3,$4,'guest',$5,$6,'stripe',$7) RETURNING id`, [ownerId, bookingId, "Αποτυχία επιστροφής Stripe / Stripe refund failed", -cents, o.actor, now, `${r.id}:failed`]);
          await c.query(`UPDATE stripe_refunds SET status=$1,reversal_entry_id=$2,updated_at=$3 WHERE owner_id=$4 AND refund_id=$5 AND booking_id=$6`, [status, line.rows[0].id, now, ownerId, r.id, bookingId]);
          await c.query(`INSERT INTO reservation_audit(owner_id,booking_id,actor_id,action,before_json,after_json,created_at) VALUES($1,$2,$3,'stripe_refund_failed',$4,$5,$6)`, [ownerId, bookingId, o.actor, JSON.stringify({ refund: r.id, status: String(x.status) }), JSON.stringify({ refund: r.id, status, amount_cents: -cents }), now]);
          out.reversed.push({ refundId: r.id, bookingId, cents });
          touched.add(bookingId);
        }
      } else {
        // failed before it was ever booked: recorded (so a later event changes nothing), no folio line
        const shares = (await sharesOf(c, ownerId, pi)).filter((s) => locked.has(s.bookingId));
        const hint = Number(r.metadata?.booking_id);
        for (const part of allocateRefund(Number(r.amount), shares, Number.isSafeInteger(hint) ? hint : null)) await c.query(`INSERT INTO stripe_refunds(owner_id,refund_id,booking_id,payment_intent_id,amount_cents,status,source,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$8) ON CONFLICT DO NOTHING`, [ownerId, r.id, part.bookingId, pi, part.cents, status, o.actor, now]);
        // review 26/12/2026 (2nd): a refund made before the feature went live, seen for the first time already failed /
        // canceled (the first event of a payment lists its whole history): recorded quietly — no «FAILED» alert for
        // something that happened before the PMS followed Stripe refunds. (One staff typed by hand that was recorded
        // `before_live` and turns failed later is still announced above: that change is new.)
        if (!rows.length && Number(r.created ?? 0) > 0 && Number(r.created) < liveSinceSec) continue;
      }
      const b = locked.get(Number(live[0]?.booking_id ?? first[0].bookingId));
      out.failed.push(r.id);
      await pushNotification(c, ownerId, { kind: "payment", titleEl: `Η επιστροφή ${euro(Number(r.amount))} μέσω Stripe ΑΠΕΤΥΧΕ · ${String(b?.reference ?? "")} (${r.id}) — τα χρήματα δεν επέστρεψαν στον επισκέπτη, ελέγξτε το Stripe`, titleEn: `Stripe refund of ${euro(Number(r.amount))} FAILED · ${String(b?.reference ?? "")} (${r.id}) — the money did not go back to the guest, check Stripe`, link: b ? `/pms/reservations/${String(b.id)}` : "/pms/payments" });
    }
  }
  for (const id of touched) await recalcBooking(c, ownerId, id);
  return out;
}

/** The Stripe calls the refund paths need (a fake in tests). */
export type RefundStripe = {
  listRefunds(paymentIntent: string): Promise<StripeRefund[]>;
  retrieveIntent(paymentIntent: string): Promise<{ id: string; status: string; amount_received?: number | null; currency?: string | null; latest_charge?: unknown }>;
  createRefund(params: { payment_intent: string; amount: number; reason: "requested_by_customer"; metadata: Record<string, string> }, idempotencyKey: string): Promise<StripeRefund>;
};

const permanent = (e: unknown) => [400, 401, 403, 404].includes(Number((e as { statusCode?: number })?.statusCode));
/** A Stripe error that is a definite answer (bad request, no access, not found) — anything else may have gone through. */
export const permanentStripeError = permanent;

/** The event types handled here — the Stripe webhook endpoint must be set to send them (Stripe Dashboard → Webhooks → the endpoint → events). */
export const REFUND_EVENTS = ["charge.refunded", "charge.refund.updated", "refund.created", "refund.updated", "refund.failed"];

/**
 * A Stripe refund event: the refunds of its PaymentIntent are read from Stripe (the event alone may not list them) and
 * booked. Returns the HTTP answer for the webhook: 503 while Stripe cannot be read (Stripe sends the event again), 200
 * otherwise — an unknown payment is logged and ignored, never an error.
 */
export async function applyStripeRefundEvent(tx: Tx, stripe: Pick<RefundStripe, "listRefunds">, ownerId: string, event: { type: string; data: { object: Record<string, unknown> } }): Promise<{ status: number; body: Record<string, unknown> }> {
  const obj = event.data.object ?? {};
  const pi = idOf(obj.payment_intent as string | { id: string } | null);
  if (!pi || !pi.startsWith("pi_")) return { status: 200, body: { ok: true, ignored: true, reason: "NO_PAYMENT_INTENT" } };
  let refunds: StripeRefund[];
  try {
    refunds = await stripe.listRefunds(pi);
  } catch (e) {
    if (!permanent(e)) return { status: 503, body: { ok: false, error: "STRIPE_UNREACHABLE" } };
    console.warn("stripe refund event: refunds not readable", pi, event.type);
    return { status: 200, body: { ok: true, ignored: true, reason: "NOT_READABLE" } };
  }
  // the event's own refund in its latest state (a list read a moment earlier than the event never hides it)
  if (event.type.startsWith("refund.") || event.type === "charge.refund.updated") {
    const own = obj as unknown as StripeRefund;
    if (typeof own.id === "string") refunds = [...refunds.filter((r) => r.id !== own.id), own];
  }
  const r = await tx((c) => syncStripeRefunds(c, ownerId, pi, refunds, { actor: "stripe-webhook" }));
  if (r.unknown) {
    // T6: a payment that ended «Πληρωμή χωρίς κράτηση» (paid_no_room, no reservation): its hold's resolution follows the
    // refund (refunded / in progress / failed → open again with the reason). No folio is touched.
    const u = await tx(async (c) => {
      const x = await applyUnbookedRefunds(c, ownerId, pi, refunds as UnbookedRefund[], { actor: "stripe-webhook" });
      if (x.matched && x.changed && x.failed) await pushNotification(c, ownerId, { kind: "payment", titleEl: `Η επιστροφή μέσω Stripe για πληρωμή χωρίς κράτηση ΑΠΕΤΥΧΕ (${pi}: ${x.failed}) — η εκκρεμότητα άνοιξε ξανά, ελέγξτε το Stripe`, titleEn: `Stripe refund of a payment without a booking FAILED (${pi}: ${x.failed}) — the item is open again, check Stripe`, link: "/pms/payments?tab=unbooked" });
      return x;
    });
    if (u.matched) return { status: 200, body: { ok: true, unbooked: true, state: u.state, changed: u.changed } };
    console.warn("stripe refund event for a payment no reservation has", pi, event.type);
    return { status: 200, body: { ok: true, ignored: true, reason: "UNKNOWN_PAYMENT" } };
  }
  return { status: 200, body: { ok: true, refunds: r.written.length, reversed: r.reversed.length } };
}

/**
 * «Επιστροφή μέσω Stripe» on a reservation: up to what this reservation paid with that payment and Stripe still holds.
 * `confirmAmountCents` (the second confirmation, typed by staff) must repeat the amount. The refund is booked here with
 * its Stripe id, so the webhook that follows changes nothing. Idempotency key (Stripe keeps one 24 hours): the payment,
 * the reservation, the amount and the request id the panel made when staff opened the refund confirmation — kept by the
 * panel until a definite answer, so a retry after a timeout (the refund may have gone through) sends the SAME refund,
 * never a second one. Nothing read from Stripe is in the key (what Stripe had refunded changes once the first try went
 * through). Review 26/12/2026 (2nd): the request id is required (REQUEST_ID_REQUIRED) — the only caller is the PMS
 * route, which requires it from the panel; the earlier 10-minute fallback key is gone.
 */
export const validRefundRequestId = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9-]{8,64}$/.test(v);
export function refundIdempotencyKey(o: { paymentIntent: string; bookingId: number; amountCents: number; requestId?: string | null }): string {
  if (!validRefundRequestId(o.requestId)) throw Error("REQUEST_ID_REQUIRED");
  return `corali-refund-${o.paymentIntent}-${o.bookingId}-${o.amountCents}-r${o.requestId}`;
}

export async function refundFromPms(tx: Tx, stripe: RefundStripe, o: { ownerId: string; actor: string; bookingId: number; paymentIntent: string; amountCents: number; confirmAmountCents?: number; requestId?: string | null; now?: number }) {
  if (!validRefundRequestId(o.requestId)) throw Error("REQUEST_ID_REQUIRED");
  const plan = await tx(async (c) => {
    const b = (await c.query(`SELECT id,reference FROM bookings WHERE owner_id=$1 AND id=$2 FOR UPDATE`, [o.ownerId, o.bookingId])).rows[0];
    if (!b) throw Error("NOT_FOUND");
    const p = (await stripePaymentsOfBooking(c, o.ownerId, o.bookingId)).find((x) => x.paymentIntent === o.paymentIntent);
    if (!p) throw Error("REFUND_NO_PAYMENT");
    if (o.amountCents > p.refundableCents) throw Error(`REFUND_EXCEEDS_PAID:${p.refundableCents}`);
    return { reference: String(b.reference) };
  });
  if (o.confirmAmountCents !== o.amountCents) throw Error(`CONFIRM_REFUND:${o.amountCents}`);
  let intent;
  try { intent = await stripe.retrieveIntent(o.paymentIntent); } catch (e) { throw Error(permanent(e) ? "PI_NOT_FOUND" : "STRIPE_UNREACHABLE"); }
  const charge = intent.latest_charge && typeof intent.latest_charge === "object" ? (intent.latest_charge as { amount_refunded?: number; disputed?: boolean }) : null;
  if (intent.status !== "succeeded" || !charge) throw Error("REFUND_NOT_SUCCEEDED");
  if (charge.disputed) throw Error("REFUND_DISPUTED");
  const before = Number(charge.amount_refunded ?? 0), held = Number(intent.amount_received ?? 0) - before;
  if (o.amountCents > held) throw Error(`REFUND_EXCEEDS_STRIPE:${Math.max(0, held)}`);
  let refund: StripeRefund;
  try {
    refund = await stripe.createRefund(
      { payment_intent: o.paymentIntent, amount: o.amountCents, reason: "requested_by_customer", metadata: { kind: "pms_refund", owner_id: o.ownerId, booking_id: String(o.bookingId), booking_reference: plan.reference, actor: o.actor } },
      refundIdempotencyKey(o),
    );
  } catch (e) {
    const code = (e as { code?: string })?.code;
    if (code === "charge_already_refunded") throw Error("REFUND_ALREADY_REFUNDED");
    if (code === "charge_disputed") throw Error("REFUND_DISPUTED");
    if (permanent(e)) throw Error(`REFUND_REFUSED${code ? `:${code}` : ""}`);
    throw Error("STRIPE_UNREACHABLE");
  }
  // booked at once with Stripe's answer (Stripe's refund object carries the PaymentIntent)
  const r = await tx((c) => syncStripeRefunds(c, o.ownerId, o.paymentIntent, [{ ...refund, payment_intent: o.paymentIntent }], { actor: o.actor }));
  return { refundId: refund.id, status: String(refund.status ?? ""), booked: r.written.reduce((s, w) => s + w.cents, 0), failed: r.failed.length > 0 };
}
