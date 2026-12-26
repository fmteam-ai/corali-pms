// Owner 26/12/2026 («να μην κλεισουν τη σελιδα και να περιμενουν»): the waiting texts around a Stripe payment, in the
// six booking languages — above the Stripe Checkout pay button (custom_text.submit.message) and on the return page while
// the booking is being confirmed.
import type { BookingLanguage } from "@/lib/booking-i18n";

/** On the Stripe page of a new booking, above the pay button. */
export const checkoutWaitText: Record<BookingLanguage, string> = {
  el: "Μετά την πληρωμή μην κλείσετε τη σελίδα· σε λίγα δευτερόλεπτα θα μεταφερθείτε αυτόματα στην επιβεβαίωση της κράτησης.",
  en: "After paying, please do not close this page — in a few seconds you will be taken to your booking confirmation automatically.",
  fr: "Après le paiement, ne fermez pas cette page : dans quelques secondes, vous serez redirigé automatiquement vers la confirmation de votre réservation.",
  de: "Bitte schließen Sie diese Seite nach der Zahlung nicht – in wenigen Sekunden werden Sie automatisch zur Buchungsbestätigung weitergeleitet.",
  it: "Dopo il pagamento non chiudere questa pagina: tra pochi secondi verrai portato automaticamente alla conferma della prenotazione.",
  es: "Después de pagar, no cierre esta página: en unos segundos le llevaremos automáticamente a la confirmación de su reserva.",
};

/** On the Stripe page of a balance payment, above the pay button. */
export const balanceWaitText: Record<BookingLanguage, string> = {
  el: "Μετά την πληρωμή μην κλείσετε τη σελίδα· σε λίγα δευτερόλεπτα θα μεταφερθείτε αυτόματα στην επιβεβαίωση της πληρωμής.",
  en: "After paying, please do not close this page — in a few seconds you will be taken to the payment confirmation automatically.",
  fr: "Après le paiement, ne fermez pas cette page : dans quelques secondes, vous serez redirigé automatiquement vers la confirmation du paiement.",
  de: "Bitte schließen Sie diese Seite nach der Zahlung nicht – in wenigen Sekunden werden Sie automatisch zur Zahlungsbestätigung weitergeleitet.",
  it: "Dopo il pagamento non chiudere questa pagina: tra pochi secondi verrai portato automaticamente alla conferma del pagamento.",
  es: "Después de pagar, no cierre esta página: en unos segundos le llevaremos automáticamente a la confirmación del pago.",
};

/** On the return page while the payment is being confirmed (with a progress indicator). */
export const returnWaitText: Record<BookingLanguage, { title: string; body: string }> = {
  el: { title: "Η πληρωμή έγινε", body: "Ολοκληρώνουμε την κράτησή σας — μην κλείσετε τη σελίδα." },
  en: { title: "Payment received", body: "We are completing your booking — please do not close this page." },
  fr: { title: "Paiement effectué", body: "Nous finalisons votre réservation — ne fermez pas cette page." },
  de: { title: "Zahlung erfolgt", body: "Wir schließen Ihre Buchung ab – bitte schließen Sie diese Seite nicht." },
  it: { title: "Pagamento effettuato", body: "Stiamo completando la tua prenotazione: non chiudere questa pagina." },
  es: { title: "Pago realizado", body: "Estamos completando su reserva: no cierre esta página." },
};

const LANGS = ["el", "en", "fr", "de", "it", "es"] as const;
const langOf = (lang: string): BookingLanguage => ((LANGS as readonly string[]).includes(lang) ? (lang as BookingLanguage) : "en");

/** Stripe's custom_text.submit.message: the page's own note (if any) then the waiting text; Stripe allows 1200 characters. */
export function submitMessage(lang: string, kind: "booking" | "balance", note?: string | null): string {
  const wait = (kind === "balance" ? balanceWaitText : checkoutWaitText)[langOf(lang)];
  const text = note && note.trim() ? `${note.trim()}\n\n${wait}` : wait;
  return text.length <= 1200 ? text : wait;
}

/**
 * The booking number in a Stripe statement descriptor suffix: «CR» and the 8 characters after the year (CR-2026-B8592CB3
 * → CRB8592CB3) — short enough for the 22 characters a card statement shows together with the account's prefix, letters
 * and digits only. null when the reference has another form.
 */
export function statementSuffix(reference: string | null | undefined): string | null {
  const m = /^CR-\d{4}-([A-Z0-9]{4,10})$/.exec(String(reference ?? "").trim().toUpperCase());
  return m ? `CR${m[1]}` : null;
}

/** «Η κράτησή μου»: pay the balance now (guest-balance-payment). `{amount}` / `{date}` are filled in. */
export const balancePayText: Record<BookingLanguage, { pay: string; autoCharge: string; failed: string; nothingDue: string }> = {
  el: { pay: "Πληρωμή υπολοίπου {amount}", autoCharge: "Θα χρεωθεί αυτόματα στην κάρτα σας στις {date}. Μπορείτε να πληρώσετε και νωρίτερα.", failed: "Η σελίδα πληρωμής δεν άνοιξε. Δοκιμάστε ξανά σε λίγο.", nothingDue: "Δεν υπάρχει υπόλοιπο προς πληρωμή." },
  en: { pay: "Pay balance {amount}", autoCharge: "It will be charged to your card automatically on {date}. You can also pay earlier.", failed: "The payment page did not open. Please try again shortly.", nothingDue: "There is no balance to pay." },
  fr: { pay: "Payer le solde {amount}", autoCharge: "Il sera débité automatiquement sur votre carte le {date}. Vous pouvez aussi payer plus tôt.", failed: "La page de paiement ne s'est pas ouverte. Réessayez dans un instant.", nothingDue: "Aucun solde à payer." },
  de: { pay: "Restbetrag zahlen {amount}", autoCharge: "Der Betrag wird am {date} automatisch von Ihrer Karte abgebucht. Sie können auch früher zahlen.", failed: "Die Zahlungsseite wurde nicht geöffnet. Bitte versuchen Sie es gleich noch einmal.", nothingDue: "Es ist kein Restbetrag offen." },
  it: { pay: "Paga il saldo {amount}", autoCharge: "Verrà addebitato automaticamente sulla tua carta il {date}. Puoi anche pagare prima.", failed: "La pagina di pagamento non si è aperta. Riprova tra poco.", nothingDue: "Non c'è alcun saldo da pagare." },
  es: { pay: "Pagar el saldo {amount}", autoCharge: "Se cargará automáticamente en su tarjeta el {date}. También puede pagar antes.", failed: "La página de pago no se abrió. Inténtelo de nuevo en unos momentos.", nothingDue: "No hay saldo pendiente." },
};
