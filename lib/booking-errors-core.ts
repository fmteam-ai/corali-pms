// D-20 (commercial 2027, Κύμα 0): the booking form shows a specific message per checkout refusal instead of a generic
// "Checkout failed". Alias-free so tests can import it.

export type CheckoutErrorKey = "bookingClosed" | "roomTaken" | "tooManyAttempts" | "paymentUnavailable" | "checkInvalid" | "checkoutError";

/** Which message the guest sees, and whether the search must be refreshed (the room was just taken). */
export function checkoutErrorKey(status: number, code: unknown): { key: CheckoutErrorKey; refresh: boolean } {
  const c = String(code ?? "");
  if (c === "BOOKING_CLOSED" || status === 423) return { key: "bookingClosed", refresh: false };
  if (c === "ROOM_UNAVAILABLE" || status === 409) return { key: "roomTaken", refresh: true };
  if (c === "TOO_MANY" || status === 429) return { key: "tooManyAttempts", refresh: false };
  if (c === "PAYMENT_NOT_CONFIGURED" || status === 503) return { key: "paymentUnavailable", refresh: false };
  if (c === "INVALID_INPUT" || status === 400) return { key: "checkInvalid", refresh: false };
  return { key: "checkoutError", refresh: false };
}

export const CHECKOUT_ERROR_TEXT: Record<"en" | "el" | "fr" | "de" | "it" | "es", Record<Exclude<CheckoutErrorKey, "checkoutError">, string>> = {
  en: { bookingClosed: "Online booking on this page is not available at the moment. Please book through the hotel website or contact the hotel.", roomTaken: "Sorry, this room was just booked by someone else. We refreshed availability: please choose another room or rate.", tooManyAttempts: "Too many attempts in a short time. Please wait a few minutes and try again, or contact the hotel.", paymentUnavailable: "Online payment is temporarily unavailable. Please try again later or contact the hotel.", checkInvalid: "Some details are missing or not valid. Please check the form and try again." },
  el: { bookingClosed: "Η online κράτηση σε αυτή τη σελίδα δεν είναι διαθέσιμη αυτή τη στιγμή. Κάντε κράτηση από την ιστοσελίδα του ξενοδοχείου ή επικοινωνήστε μαζί μας.", roomTaken: "Λυπούμαστε, το δωμάτιο μόλις κρατήθηκε από άλλον επισκέπτη. Ανανεώσαμε τη διαθεσιμότητα: επιλέξτε άλλο δωμάτιο ή τιμή.", tooManyAttempts: "Πολλές προσπάθειες σε λίγο χρόνο. Περιμένετε λίγα λεπτά και δοκιμάστε ξανά ή επικοινωνήστε με το ξενοδοχείο.", paymentUnavailable: "Η online πληρωμή δεν είναι διαθέσιμη προσωρινά. Δοκιμάστε αργότερα ή επικοινωνήστε με το ξενοδοχείο.", checkInvalid: "Κάποια στοιχεία λείπουν ή δεν είναι σωστά. Ελέγξτε τη φόρμα και δοκιμάστε ξανά." },
  fr: { bookingClosed: "La réservation en ligne sur cette page n’est pas disponible pour le moment. Réservez via le site de l’hôtel ou contactez l’hôtel.", roomTaken: "Désolé, cette chambre vient d’être réservée par quelqu’un d’autre. Nous avons actualisé les disponibilités : choisissez une autre chambre ou un autre tarif.", tooManyAttempts: "Trop de tentatives en peu de temps. Patientez quelques minutes puis réessayez, ou contactez l’hôtel.", paymentUnavailable: "Le paiement en ligne est temporairement indisponible. Réessayez plus tard ou contactez l’hôtel.", checkInvalid: "Certaines informations sont manquantes ou invalides. Vérifiez le formulaire et réessayez." },
  de: { bookingClosed: "Die Online-Buchung auf dieser Seite ist derzeit nicht verfügbar. Bitte buchen Sie über die Website des Hotels oder kontaktieren Sie das Hotel.", roomTaken: "Leider wurde dieses Zimmer gerade von jemand anderem gebucht. Wir haben die Verfügbarkeit aktualisiert: Bitte wählen Sie ein anderes Zimmer oder einen anderen Tarif.", tooManyAttempts: "Zu viele Versuche in kurzer Zeit. Bitte warten Sie einige Minuten und versuchen Sie es erneut, oder kontaktieren Sie das Hotel.", paymentUnavailable: "Die Online-Zahlung ist vorübergehend nicht verfügbar. Bitte versuchen Sie es später erneut oder kontaktieren Sie das Hotel.", checkInvalid: "Einige Angaben fehlen oder sind ungültig. Bitte prüfen Sie das Formular und versuchen Sie es erneut." },
  it: { bookingClosed: "La prenotazione online su questa pagina non è disponibile al momento. Prenota tramite il sito dell’hotel o contatta l’hotel.", roomTaken: "Spiacenti, questa camera è appena stata prenotata da un altro ospite. Abbiamo aggiornato la disponibilità: scegli un’altra camera o tariffa.", tooManyAttempts: "Troppi tentativi in poco tempo. Attendi qualche minuto e riprova, oppure contatta l’hotel.", paymentUnavailable: "Il pagamento online è temporaneamente non disponibile. Riprova più tardi o contatta l’hotel.", checkInvalid: "Alcuni dati mancano o non sono validi. Controlla il modulo e riprova." },
  es: { bookingClosed: "La reserva en línea en esta página no está disponible en este momento. Reserva a través de la web del hotel o contacta con el hotel.", roomTaken: "Lo sentimos, otra persona acaba de reservar esta habitación. Hemos actualizado la disponibilidad: elige otra habitación o tarifa.", tooManyAttempts: "Demasiados intentos en poco tiempo. Espera unos minutos y vuelve a intentarlo, o contacta con el hotel.", paymentUnavailable: "El pago en línea no está disponible temporalmente. Inténtalo más tarde o contacta con el hotel.", checkInvalid: "Faltan algunos datos o no son válidos. Revisa el formulario e inténtalo de nuevo." },
};

/** Message text for a refusal in the guest's language (falls back to English, then the generic checkout error). */
export function checkoutErrorText(lang: string, key: CheckoutErrorKey, generic: string): string {
  if (key === "checkoutError") return generic;
  const table = (CHECKOUT_ERROR_TEXT as Record<string, Record<string, string>>)[lang] ?? CHECKOUT_ERROR_TEXT.en;
  return table[key] ?? generic;
}
