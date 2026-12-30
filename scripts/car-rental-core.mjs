// Owner 30/12/2026: a car-rental link (DiscoverCars, the hotel's partner code «paroscars») on the guest's booking page,
// the online check-in, the thank-you page and the confirmation email. Greek guests get the Greek site; every other
// language gets the English one (the owner gave these two addresses).
export const CAR_RENTAL_URLS = Object.freeze({
  el: "https://www.discovercars.com/gr/greece/paros?a_aid=paroscars&currency=eur",
  en: "https://www.discovercars.com/greece/paros?a_aid=paroscars&currency=eur",
});

/** The partner link for a guest language (Greek → Greek site; anything else → English site). */
export function carRentalUrl(lang) {
  return String(lang ?? "").toLowerCase().slice(0, 2) === "el" ? CAR_RENTAL_URLS.el : CAR_RENTAL_URLS.en;
}

export const CAR_RENTAL_TEXT = Object.freeze({
  el: { title: "Ενοικίαση αυτοκινήτου στην Πάρο", body: "Συγκρίνετε τιμές και κλείστε αυτοκίνητο για τις μέρες σας στο νησί.", button: "Κλείστε αυτοκίνητο" },
  en: { title: "Car rental in Paros", body: "Compare prices and book a car for your days on the island.", button: "Book a car" },
  fr: { title: "Location de voiture à Paros", body: "Comparez les prix et réservez une voiture pour votre séjour sur l’île.", button: "Réserver une voiture" },
  de: { title: "Mietwagen auf Paros", body: "Preise vergleichen und einen Mietwagen für Ihre Tage auf der Insel buchen.", button: "Mietwagen buchen" },
  it: { title: "Noleggio auto a Paros", body: "Confronta i prezzi e prenota un’auto per i tuoi giorni sull’isola.", button: "Prenota un’auto" },
  es: { title: "Alquiler de coches en Paros", body: "Compara precios y reserva un coche para tus días en la isla.", button: "Reservar un coche" },
});

/** Texts + link for a guest language (unknown languages → English). */
export function carRental(lang) {
  const l = String(lang ?? "").toLowerCase().slice(0, 2);
  return { ...(CAR_RENTAL_TEXT[l] ?? CAR_RENTAL_TEXT.en), url: carRentalUrl(l) };
}
