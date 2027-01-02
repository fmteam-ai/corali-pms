// Booking form: names of what the guest still has to fill in or tick (owner 02/01/2027), 6 languages.
export const MISSING_TITLE = {
  el: "Για να συνεχίσετε, συμπληρώστε ή τσεκάρετε:",
  en: "To continue, please fill in or tick:",
  fr: "Pour continuer, veuillez remplir ou cocher :",
  de: "Um fortzufahren, bitte ausfüllen oder ankreuzen:",
  it: "Per continuare, compila o spunta:",
  es: "Para continuar, rellene o marque:",
};
const NAMES = {
  el: { firstName: "Όνομα", lastName: "Επώνυμο", email: "Email", emailInvalid: "Email (μη έγκυρη διεύθυνση)", phoneLocal: "Τηλέφωνο", country: "Χώρα", access: "Επιβεβαίωση πληροφοριών πρόσβασης", policy: "Αποδοχή πολιτικής κρατήσεων και ακυρώσεων" },
  en: { firstName: "First name", lastName: "Last name", email: "Email", emailInvalid: "Email (not a valid address)", phoneLocal: "Telephone", country: "Country", access: "Access information confirmation", policy: "Acceptance of the reservation and cancellation policy" },
  fr: { firstName: "Prénom", lastName: "Nom", email: "E-mail", emailInvalid: "E-mail (adresse non valide)", phoneLocal: "Téléphone", country: "Pays", access: "Confirmation des informations d'accès", policy: "Acceptation de la politique de réservation et d'annulation" },
  de: { firstName: "Vorname", lastName: "Nachname", email: "E-Mail", emailInvalid: "E-Mail (ungültige Adresse)", phoneLocal: "Telefon", country: "Land", access: "Bestätigung der Zugangsinformationen", policy: "Annahme der Buchungs- und Stornierungsbedingungen" },
  it: { firstName: "Nome", lastName: "Cognome", email: "Email", emailInvalid: "Email (indirizzo non valido)", phoneLocal: "Telefono", country: "Paese", access: "Conferma delle informazioni di accesso", policy: "Accettazione della politica di prenotazione e cancellazione" },
  es: { firstName: "Nombre", lastName: "Apellidos", email: "Email", emailInvalid: "Email (dirección no válida)", phoneLocal: "Teléfono", country: "País", access: "Confirmación de la información de acceso", policy: "Aceptación de la política de reservas y cancelaciones" },
};
export function missingFieldLabel(lang, name, emailInvalid = false) {
  const n = NAMES[lang] ?? NAMES.en;
  if (name === "email" && emailInvalid) return n.emailInvalid;
  return n[name] ?? (NAMES.en[name] ?? name);
}
