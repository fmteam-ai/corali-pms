import type { BookingLanguage } from "@/lib/booking-i18n";

/**
 * What the guest sees instead of a way to pay while one of the booking's card charges has an `unknown` result
 * (scripts/payment-progress-core UNKNOWN_CHARGE_NOTICE): short and neutral — reception checks it and gets in touch.
 */
export const PAYMENT_REVIEW_TEXT: Record<BookingLanguage, string> = {
  el: "Η πληρωμή σας ελέγχεται από τη ρεσεψιόν — θα επικοινωνήσουμε μαζί σας.",
  en: "Your payment is being checked by reception — we will contact you.",
  fr: "Votre paiement est en cours de vérification par la réception — nous vous contacterons.",
  de: "Ihre Zahlung wird von der Rezeption geprüft — wir melden uns bei Ihnen.",
  it: "Il tuo pagamento è in verifica presso la reception — ti contatteremo.",
  es: "La recepción está revisando tu pago — nos pondremos en contacto contigo.",
};
/**
 * What the guest sees instead of a way to pay while a guarantee is held on their card (an open card authorization of
 * the stay: scripts/payment-progress-core openAuthorization) — reception completes the payment from it.
 */
export const AUTHORIZATION_REVIEW_TEXT: Record<BookingLanguage, string> = {
  el: "Υπάρχει εγγύηση στην κάρτα σας — η ρεσεψιόν θα ολοκληρώσει την πληρωμή.",
  en: "A guarantee is held on your card — reception will complete the payment.",
  fr: "Une garantie est bloquée sur votre carte — la réception finalisera le paiement.",
  de: "Auf Ihrer Karte ist eine Garantie reserviert — die Rezeption schließt die Zahlung ab.",
  it: "Sulla tua carta è presente una garanzia — la reception completerà il pagamento.",
  es: "Hay una garantía retenida en tu tarjeta — la recepción completará el pago.",
};
/** `reason`: payment-progress-core paymentReview (`authorization` → the guarantee text; anything else → the neutral one). */
export const paymentReviewText = (lang: BookingLanguage, reason?: string | boolean | null) => {
  const texts = reason === "authorization" ? AUTHORIZATION_REVIEW_TEXT : PAYMENT_REVIEW_TEXT;
  return texts[lang] ?? texts.en;
};
/**
 * R22B: what the guest sees after a date change that left a balance due while a payment page for the old amount is
 * still in progress (no new link was made — lib/guest-self-service applyChange `paymentInProgress`).
 */
export const PAYMENT_IN_PROGRESS_TEXT: Record<BookingLanguage, string> = {
  el: "Η προηγούμενη πληρωμή σας βρίσκεται σε επεξεργασία — θα σας ενημερώσουμε για το υπόλοιπο.",
  en: "Your previous payment is being processed — we will let you know about the balance.",
  fr: "Votre paiement précédent est en cours de traitement — nous vous informerons du solde.",
  de: "Ihre vorherige Zahlung wird bearbeitet — wir informieren Sie über den Restbetrag.",
  it: "Il tuo pagamento precedente è in elaborazione — ti informeremo sul saldo.",
  es: "Tu pago anterior se está procesando — te informaremos sobre el saldo pendiente.",
};
export const paymentInProgressText = (lang: BookingLanguage) => PAYMENT_IN_PROGRESS_TEXT[lang] ?? PAYMENT_IN_PROGRESS_TEXT.en;
