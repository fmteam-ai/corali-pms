// «Πληρωμή υπολοίπου» (next package 26/12/2026): the guest pays the balance from «Η κράτησή μου» whenever something is
// owed — the Stripe page is made on the click, on a balance payment link of the booking (a live one reused, else a new
// one), through the same startBalanceCheckout as the guest's emailed link (lib/balance-payment): one Stripe page per
// link, an open page for the same amount reused, never a page beside a payment in progress or under review. And the
// PMS button «Αποστολή συνδέσμου πληρωμής υπολοίπου», which queues the existing «balance» guest message (email, and
// WhatsApp where the guest opted in and WhatsApp is on): the automation worker makes or reuses the link and sends it.
import type { PoolClient } from "pg";
import { startBalanceCheckout, type CheckoutSessionsApi } from "@/lib/balance-payment";
import { hashToken, newOpaqueToken } from "@/lib/security/tokens";
import { checkoutInProgress, paymentInProgress, paymentReview } from "../scripts/payment-progress-core.mjs";
import { eventOn, guestMessaging } from "../scripts/automation-core.mjs";
import { refundedBookingSql } from "../scripts/balance-collection-core.mjs";

type Q = Pick<PoolClient, "query">;
type Tx = <T>(fn: (c: Q) => Promise<T>) => Promise<T>;
const DAY = 86_400_000;
const addDays = (iso: string, n: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);

export type GuestBalance = { balanceCents: number; canPay: boolean; reason: "under_review" | "in_progress" | null; reviewReason: string | null; autoChargeOn: string | null };

/**
 * The day the balance is charged automatically to the saved card (scripts/run-balance-collection: the rate plan's charge
 * day, or the general policy for older bookings), or null when it is not. A day already past means the next run.
 * `stripe_refunded`: a Stripe refund is booked on the reservation — the cron never charges it (refundedBookingSql), so
 * the guest is not told of an automatic charge.
 */
export function autoChargeDay(b: { status: string; balance_cents: number | string; check_in: string; balance_charge_days?: number | string | null; payment_customer_ref?: string | null; payment_method_ref?: string | null; balance_deadline_at?: number | string | null; stripe_refunded?: boolean | null }, policy: { active: boolean; days: number }, today: string): string | null {
  if (b.status !== "confirmed" || !(Number(b.balance_cents) > 0) || !b.payment_customer_ref || !b.payment_method_ref || b.balance_deadline_at || b.stripe_refunded) return null;
  const days = b.balance_charge_days === null || b.balance_charge_days === undefined ? (policy.active ? policy.days : null) : Number(b.balance_charge_days);
  if (days === null || !Number.isFinite(days) || days < 0 || b.check_in < today) return null;
  const day = addDays(b.check_in, -days);
  return day < today ? today : day;
}

async function chargePolicy(c: Q, ownerId: string) {
  const p = (await c.query(`SELECT full_payment_days_before_arrival,full_payment_window_active FROM payment_policies WHERE owner_id=$1 AND active=1 LIMIT 1`, [ownerId])).rows[0];
  return { active: Number(p?.full_payment_window_active ?? 1) === 1, days: Number(p?.full_payment_days_before_arrival ?? 7) };
}

/** What «Η κράτησή μου» shows about the balance: the pay button, or why not, and the automatic charge day. */
export async function guestBalanceState(c: Q, ownerId: string, bookingId: number, today: string, now = Date.now()): Promise<GuestBalance> {
  const b = (await c.query(`SELECT id,status,balance_cents,check_in,check_out,balance_charge_days,payment_customer_ref,payment_method_ref,balance_deadline_at,${refundedBookingSql("bookings.owner_id", "bookings.id")} AS stripe_refunded FROM bookings WHERE owner_id=$1 AND id=$2`, [ownerId, bookingId])).rows[0];
  const none: GuestBalance = { balanceCents: 0, canPay: false, reason: null, reviewReason: null, autoChargeOn: null };
  if (!b || !["confirmed", "checked_in"].includes(String(b.status)) || !(Number(b.balance_cents) > 0) || String(b.check_out) < today) return { ...none, balanceCents: b && !["cancelled", "no_show"].includes(String(b.status)) ? Math.max(0, Number(b.balance_cents)) : 0 };
  const review = await paymentReview(c, ownerId, bookingId);
  const inProgress = !review && ((await paymentInProgress(c, ownerId, bookingId, now, { checkout: false })) || (await checkoutInProgress(c, ownerId, bookingId, now)));
  return { balanceCents: Number(b.balance_cents), canPay: !review && !inProgress, reason: review ? "under_review" : inProgress ? "in_progress" : null, reviewReason: review, autoChargeOn: autoChargeDay(b, await chargePolicy(c, ownerId), today) };
}

/**
 * «Πληρωμή υπολοίπου» pressed: the Stripe page URL. Under the booking lock: the booking may be paid now (active, a
 * balance, nothing under review or on its way), and the link is the newest live one, or a new one valid until 3 days
 * after check-out (as the date-change link). Then startBalanceCheckout decides the page, exactly as for an emailed link —
 * a double click gets the same page. Errors: INVALID_LINK / NOTHING_DUE / PAYMENT_UNDER_REVIEW / PAYMENT_IN_PROGRESS / CHECKOUT_FAILED.
 */
export async function startGuestBalancePayment(tx: Tx, sessions: CheckoutSessionsApi, o: { ownerId: string; origin: string; bookingId: number; lang: string; cardOnly?: boolean; now?: number; seal?: (token: string) => string | null }): Promise<string> {
  const now = o.now ?? Date.now();
  const tokenHash = await tx(async (c) => {
    const b = (await c.query(`SELECT id,status,balance_cents,check_out FROM bookings WHERE owner_id=$1 AND id=$2 FOR UPDATE`, [o.ownerId, o.bookingId])).rows[0];
    if (!b || !["confirmed", "checked_in"].includes(String(b.status))) throw Error("INVALID_LINK");
    if (!(Number(b.balance_cents) > 0)) throw Error("NOTHING_DUE");
    if (await paymentReview(c, o.ownerId, o.bookingId)) throw Error("PAYMENT_UNDER_REVIEW");
    if (await paymentInProgress(c, o.ownerId, o.bookingId, now, { checkout: false })) throw Error("PAYMENT_IN_PROGRESS");
    const live = (await c.query(`SELECT id,token_hash FROM balance_payment_links WHERE owner_id=$1 AND booking_id=$2 AND status IN ('active','checkout_pending') AND expires_at>$3 ORDER BY id DESC LIMIT 1 FOR UPDATE`, [o.ownerId, o.bookingId, now])).rows[0];
    // a page in progress on ANOTHER link of the booking: no page beside it (the live link's own page is decided below)
    if (await checkoutInProgress(c, o.ownerId, o.bookingId, now, live ? Number(live.id) : 0)) throw Error("PAYMENT_IN_PROGRESS");
    if (live) return String(live.token_hash);
    // sealed as the emailed links are, so the «balance» message and the reminders send this same link (no second one)
    const token = newOpaqueToken(), hash = hashToken(token);
    await c.query(`INSERT INTO balance_payment_links(owner_id,booking_id,token_hash,token_encrypted,status,expires_at,created_at) VALUES($1,$2,$3,$4,'active',$5,$6)`, [o.ownerId, o.bookingId, hash, o.seal?.(token) ?? null, Math.max(now + 3 * DAY, Date.parse(`${b.check_out}T00:00:00Z`) + 3 * DAY), now]);
    return hash;
  });
  return startBalanceCheckout(tx, sessions, { ownerId: o.ownerId, origin: o.origin, token: "", tokenHash, now, cardOnly: o.cardOnly, language: o.lang, cancelUrl: `${o.origin}/manage-booking?lang=${encodeURIComponent(o.lang)}&payment=cancelled` });
}

/**
 * PMS «Αποστολή συνδέσμου πληρωμής υπολοίπου»: the «balance» guest message queued now (sent again if it was sent before),
 * by email and by WhatsApp where the guest opted in and WhatsApp messages are on (one being sent right now is left
 * alone: never sent twice). Returns the channels queued.
 */
export async function queueBalanceLinkMessage(c: Q, ownerId: string, bookingId: number, now = Date.now()): Promise<string[]> {
  const b = (await c.query(`SELECT id,status,balance_cents,channel,guest_email,guest_phone,whatsapp_opt_in FROM bookings WHERE owner_id=$1 AND id=$2 FOR UPDATE`, [ownerId, bookingId])).rows[0];
  if (!b) throw Error("NOT_FOUND");
  if (!["confirmed", "checked_in"].includes(String(b.status))) throw Error("NOT_ACTIVE");
  if (!(Number(b.balance_cents) > 0)) throw Error("NOTHING_DUE");
  if (!guestMessaging(b.channel)) throw Error("OTA");
  if (await paymentReview(c, ownerId, bookingId)) throw Error("PAYMENT_UNDER_REVIEW");
  if ((await paymentInProgress(c, ownerId, bookingId, now, { checkout: false })) || (await checkoutInProgress(c, ownerId, bookingId, now))) throw Error("PAYMENT_IN_PROGRESS");
  const s = (await c.query(`SELECT enabled,email_enabled,whatsapp_enabled,events_json FROM message_automation_settings WHERE owner_id=$1`, [ownerId])).rows[0] ?? { enabled: 0, email_enabled: 1, whatsapp_enabled: 0, events_json: "{}" };
  let events: Record<string, boolean> = {};
  try { events = JSON.parse(String(s.events_json ?? "{}")); } catch { events = {}; }
  // the hotel switched the «balance» message off (Messages): the worker would skip it, so it is not queued
  if (!eventOn("balance", events, Number(s.enabled) === 1)) throw Error("DISABLED");
  const channels = [Number(s.email_enabled) === 1 && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(b.guest_email ?? "")) ? "email" : null, Number(s.whatsapp_enabled) === 1 && Number(b.whatsapp_opt_in) === 1 && b.guest_phone ? "whatsapp" : null].filter((x): x is string => Boolean(x));
  if (!channels.length) throw Error("NO_CHANNEL");
  for (const channel of channels) {
    await c.query(
      `INSERT INTO message_deliveries(owner_id,booking_id,event_key,channel,scheduled_at,status,created_at,updated_at) VALUES($1,$2,'balance',$3,$4,'pending',$4,$4)
       ON CONFLICT(owner_id,booking_id,event_key,channel) DO UPDATE SET status='pending',attempts=0,last_error=NULL,scheduled_at=$4,updated_at=$4 WHERE message_deliveries.status<>'processing'`,
      [ownerId, bookingId, channel, now],
    );
  }
  return channels;
}
