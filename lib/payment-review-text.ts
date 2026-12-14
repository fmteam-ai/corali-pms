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
export const paymentReviewText = (lang: BookingLanguage) => PAYMENT_REVIEW_TEXT[lang] ?? PAYMENT_REVIEW_TEXT.en;
