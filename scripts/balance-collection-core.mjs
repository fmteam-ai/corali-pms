// Rules for automatic balance collection before arrival (pure; unit tested).

export const MAX_ATTEMPTS = 3;
export const RETRY_AFTER_MS = 24 * 60 * 60 * 1000;

function days(from, to) {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/** A confirmed booking with a balance is due once arrival is within the policy window (and not in the past). */
export function collectionDue(booking, policy, today) {
  if (!policy || !policy.active) return false;
  if (booking.status !== "confirmed" || !(Number(booking.balance_cents) > 0)) return false;
  const until = days(today, booking.check_in);
  return until >= 0 && until <= Number(policy.days);
}

/** Whether another charge attempt may be made, given previous attempts (newest first). */
export function attemptAllowed(attempts, now) {
  // a charge still processing at the bank blocks new attempts until a later run sees its final result
  // and so does one whose result is unknown (`unknown`: until the hourly re-lookup or staff resolve it — never by
  // «Keep the booking» or a balance paid to zero; payment-progress-core UNKNOWN_CHARGE_NOTICE)
  // and a disputed charge on this card (`dispute_hold`: staff chose «Δεν έγινε» on a disputed match, or a balance payment
  // came in disputed): never charged automatically again — staff charge from the PMS or take the payment another way
  // and a `close_hold` (staff closed the check of a capture Stripe no longer finds — it may have gone through under a
  // previous Stripe account): paused until staff lift it («Άρση»)
  if (attempts.some((a) => a.status === "succeeded" || a.status === "processing" || a.status === "unknown" || a.status === "dispute_hold" || a.status === "close_hold")) return false;
  const tries = attempts.filter((a) => a.status === "failed");
  if (tries.length >= MAX_ATTEMPTS) return false;
  const last = attempts[0];
  return !last || now - Number(last.created_at) >= RETRY_AFTER_MS;
}

/** Stripe PaymentIntent form body for an off-session balance charge. */
export function balanceChargeForm(booking, amountCents) {
  const form = new URLSearchParams();
  form.set("amount", String(amountCents));
  form.set("currency", "eur");
  form.set("customer", booking.payment_customer_ref);
  form.set("payment_method", booking.payment_method_ref);
  form.set("off_session", "true");
  form.set("confirm", "true");
  // the booking number first (Stripe Dashboard, receipt) and on the card statement (suffix CR + the 8 characters)
  form.set("description", `${booking.reference} · Hotel Corali balance`);
  const suffix = /^CR-\d{4}-([A-Z0-9]{4,10})$/.exec(String(booking.reference ?? "").toUpperCase());
  if (suffix) form.set("statement_descriptor_suffix", `CR${suffix[1]}`);
  form.set("metadata[booking_reference]", String(booking.reference));
  form.set("metadata[booking_id]", String(booking.id));
  form.set("metadata[kind]", "balance_auto");
  return form;
}

/** After a failed (or impossible) balance charge the guest has this long to pay with the link before automatic cancellation. */
export const PAYMENT_DEADLINE_MS = 48 * 60 * 60 * 1000;

/** Whether a booking given a payment deadline is still unpaid after it (and should be cancelled automatically). */
export function deadlineExpired(booking, now) {
  return booking.status === "confirmed" && Number(booking.balance_cents) > 0 && booking.balance_deadline_at !== null && booking.balance_deadline_at !== undefined && Number(booking.balance_deadline_at) <= now;
}

/** Deadline shown to the guest, in Greek time, e.g. "6 Oct 2026, 09:05". */
export function deadlineLabel(ms, lang) {
  const locale = { el: "el-GR", en: "en-GB", fr: "fr-FR", de: "de-DE", it: "it-IT", es: "es-ES" }[lang] ?? "en-GB";
  return new Intl.DateTimeFormat(locale, { timeZone: "Europe/Athens", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }).format(new Date(ms));
}

/**
 * A reservation with a Stripe refund booked on its folio (stripe_refunds: the refund button or Stripe's refund event):
 * the refund raises its balance again, so the cron neither charges the card for it nor cancels the booking as unpaid —
 * staff decide (the balance stays on the folio, to be collected at the hotel or by a balance link). SQL for a WHERE.
 */
export function refundedBookingSql(ownerCol, bookingCol) {
  return `EXISTS (SELECT 1 FROM stripe_refunds sr WHERE sr.owner_id=${ownerCol} AND sr.booking_id=${bookingCol} AND sr.status IN ('succeeded','pending','requires_action'))`;
}
