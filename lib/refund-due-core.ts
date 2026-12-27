// Money owed back to the guest of a cancelled reservation («Προς επιστροφή»), pure so it can be unit tested.
// What comes back follows the reservation & cancellation policy at the time of the cancellation (the same rule as the
// cancellation message: scripts/automation-core cancellationRefund), less what was already refunded.
import { cancellationRefund } from "../scripts/automation-core.mjs";

export type RefundDueInput = {
  status: string;
  paymentsCents: number; // money received (folio payments, positive)
  refundsCents: number; // money already given back (folio refunds, positive)
  ratePolicy: string | null;
  cancellationDays: number | null;
  refundPercent: number | null;
  checkIn: string;
  cancelledOn: string; // YYYY-MM-DD (hotel day of the cancellation)
  totalCents?: number | null; // the booking total INCLUDING the card fee: a deposit keeps only its share of the fee
  cardFeeCents?: number; // owner decision «Α» 27/12/2026: the card processing fee charged on the booking — never refunded
};
export type RefundDue = { dueCents: number; refundableCents: number; retainedCents: number; refundedCents: number; outcome: string; cardFeeCents: number };

const cents = (v: unknown) => Math.max(0, Math.trunc(Number(v) || 0));

/** Only a cancelled reservation with money kept has a refund due; `retainedCents`: what the policy lets the hotel keep. */
export function refundDue(x: RefundDueInput): RefundDue {
  const paid = cents(x.paymentsCents), refunded = cents(x.refundsCents);
  if (x.status !== "cancelled" || paid <= 0) return { dueCents: 0, refundableCents: 0, retainedCents: 0, refundedCents: refunded, outcome: "none", cardFeeCents: 0 };
  const policy = cancellationRefund({ paidCents: paid, ratePolicy: x.ratePolicy, cancellationDays: x.cancellationDays, checkIn: x.checkIn, cancelledOn: x.cancelledOn, refundPercent: x.refundPercent, cardFeeCents: cents(x.cardFeeCents), totalCents: x.totalCents ?? null });
  const refundable = Math.min(paid, cents(policy.refundCents));
  // the fee is named only when something comes back (on a non-refundable outcome nothing does anyway)
  const fee = refundable > 0 || policy.outcome === "refund" || policy.outcome === "partial_refund" ? cents(policy.feeCents) : 0;
  return { dueCents: Math.max(0, refundable - refunded), refundableCents: refundable, retainedCents: paid - refundable, refundedCents: refunded, outcome: String(policy.outcome), cardFeeCents: fee };
}

type MethodEntry = { entry_type: string; amount_cents: number | string; payment_method?: string | null; payer?: string | null; created_at?: number | string };

/**
 * Money still held per payment method (payments less refunds with that method), newest payment first — the method a
 * refund should go back by. Methods the folio form offers only («prior» = paid at booking, unknown method: skipped).
 */
export function heldByMethod(entries: MethodEntry[], payer = "guest") {
  const held = new Map<string, { cents: number; last: number }>();
  for (const e of entries) {
    if ((e.payer ?? "guest") !== payer || !e.payment_method) continue;
    const m = String(e.payment_method), at = Number(e.created_at ?? 0), amount = Number(e.amount_cents);
    const cur = held.get(m) ?? { cents: 0, last: 0 };
    if (e.entry_type === "payment") held.set(m, { cents: cur.cents - amount, last: Math.max(cur.last, at) });
    else if (e.entry_type === "refund") held.set(m, { ...cur, cents: cur.cents - amount });
  }
  return [...held.entries()].filter(([, v]) => v.cents > 0).sort((a, b) => b[1].last - a[1].last).map(([method, v]) => ({ method, cents: v.cents }));
}

/** The method a manual refund is suggested with: that of the newest payment still holding money, else of the newest payment. */
export function defaultRefundMethod(entries: MethodEntry[], allowed: readonly string[], payer = "guest"): string {
  const held = heldByMethod(entries, payer).find((h) => allowed.includes(h.method));
  if (held) return held.method;
  const last = [...entries].filter((e) => e.entry_type === "payment" && (e.payer ?? "guest") === payer && e.payment_method && allowed.includes(String(e.payment_method))).sort((a, b) => Number(b.created_at ?? 0) - Number(a.created_at ?? 0))[0];
  return last ? String(last.payment_method) : allowed[0];
}

/** Whole days since `fromMs` (at least 0). */
export const daysWaiting = (fromMs: number, now: number) => Math.max(0, Math.floor((now - fromMs) / 86_400_000));
