// The booking-confirmation e-mail, designed like the thank-you page the guest saw after paying (app/book/result):
// sea-blue header with the logo, a white card with the green tick, «Thank you, <name>!», the booking number in a
// dashed ticket, stay / guests / room / paid / balance, the «My booking» and «Back to the website» buttons and
// «See you soon in Paros!». Pure (unit tested); tables and inline styles only, so mail clients show it the same way.
// The texts are the page's own (lib/payment-result-i18n.ts; tests/confirmation-email.test.ts keeps them identical).
import { contactLines, esc, normalizeBrand } from "./email-brand-core.mjs";
import { BREAKDOWN_TEXT, breakdownRows, loadBookingBreakdown, nightsLabel } from "./booking-breakdown-core.mjs";
import { carRental } from "./car-rental-core.mjs";

/**
 * Owner 26/12/2026: the e-mail after a change of dates / room / guests (the «modification» message), in the same design:
 * «Your booking has changed», the new stay, room, guests, the new price breakdown and the new free-cancellation deadline.
 */
export const MODIFIED_TEXT = {
  el: { title: "Η κράτησή σας άλλαξε", titleName: "{name}, η κράτησή σας άλλαξε", body: "Η αλλαγή καταχωρήθηκε. Παρακάτω θα βρείτε τα νέα στοιχεία της διαμονής σας.", freeCancel: "Δωρεάν ακύρωση έως", nonRefundable: "Μη επιστρέψιμη κράτηση" },
  en: { title: "Your booking has changed", titleName: "{name}, your booking has changed", body: "The change has been saved. Below are the new details of your stay.", freeCancel: "Free cancellation until", nonRefundable: "Non-refundable booking" },
  fr: { title: "Votre réservation a été modifiée", titleName: "{name}, votre réservation a été modifiée", body: "La modification est enregistrée. Voici les nouveaux détails de votre séjour.", freeCancel: "Annulation gratuite jusqu'au", nonRefundable: "Réservation non remboursable" },
  de: { title: "Ihre Buchung wurde geändert", titleName: "{name}, Ihre Buchung wurde geändert", body: "Die Änderung wurde gespeichert. Unten finden Sie die neuen Details Ihres Aufenthalts.", freeCancel: "Kostenlose Stornierung bis", nonRefundable: "Nicht erstattungsfähige Buchung" },
  it: { title: "La tua prenotazione è cambiata", titleName: "{name}, la tua prenotazione è cambiata", body: "La modifica è stata registrata. Qui sotto trovi i nuovi dettagli del soggiorno.", freeCancel: "Cancellazione gratuita fino al", nonRefundable: "Prenotazione non rimborsabile" },
  es: { title: "Su reserva ha cambiado", titleName: "{name}, su reserva ha cambiado", body: "El cambio se ha guardado. A continuación encontrará los nuevos datos de su estancia.", freeCancel: "Cancelación gratuita hasta", nonRefundable: "Reserva no reembolsable" },
};

export const CONFIRMATION_TEXT = {
  el: {thanksTitle:"Σας ευχαριστούμε!",thanksName:"Σας ευχαριστούμε, {name}!",thanksBody:"Χαιρόμαστε πολύ που επιλέξατε το Hotel Corali. Η κράτησή σας επιβεβαιώθηκε και σας περιμένουμε στο Πίσω Λιβάδι της Πάρου.",bookingNo:"Αριθμός κράτησης",stay:"Διαμονή",nights:"νύχτες",guests:"Επισκέπτες",adults:"ενήλικες",children:"παιδιά",paid:"Πληρώθηκε",total:"Σύνολο",balance:"Υπόλοιπο στο ξενοδοχείο",manage:"Η κράτησή μου",website:"Επιστροφή στο site",seeYou:"Τα λέμε σύντομα στην Πάρο!",emailNote:"Κρατήστε τον αριθμό κράτησης· με αυτόν βλέπετε και αλλάζετε την κράτησή σας στο «Η κράτησή μου».",heldOnCard:"Δέσμευση στην κάρτα",heldNote:"χρεώνεται μόνο όταν εισπραχθεί",cardGuarantee:"Εγγύηση κάρτας",nothingCharged:"Δεν έγινε χρέωση",paymentChecking:"Η πληρωμή ελέγχεται",room:"Δωμάτιο"},
  en: {thanksTitle:"Thank you!",thanksName:"Thank you, {name}!",thanksBody:"We are delighted you chose Hotel Corali. Your booking is confirmed and we look forward to welcoming you to Piso Livadi, Paros.",bookingNo:"Booking number",stay:"Stay",nights:"nights",guests:"Guests",adults:"adults",children:"children",paid:"Paid",total:"Total",balance:"Balance at the hotel",manage:"My booking",website:"Back to the website",seeYou:"See you soon in Paros!",emailNote:"Keep your booking number: with it you can view and change your booking under «My booking».",heldOnCard:"Held on card",heldNote:"charged only when captured",cardGuarantee:"Card guarantee",nothingCharged:"Nothing charged",paymentChecking:"Payment being checked",room:"Room"},
  fr: {thanksTitle:"Merci !",thanksName:"Merci, {name} !",thanksBody:"Nous sommes ravis que vous ayez choisi l'Hotel Corali. Votre réservation est confirmée et nous avons hâte de vous accueillir à Piso Livadi, Paros.",bookingNo:"Numéro de réservation",stay:"Séjour",nights:"nuits",guests:"Voyageurs",adults:"adultes",children:"enfants",paid:"Payé",total:"Total",balance:"Solde à l'hôtel",manage:"Ma réservation",website:"Retour au site",seeYou:"À bientôt à Paros !",emailNote:"Conservez votre numéro de réservation : il permet de consulter et modifier votre réservation dans « Ma réservation ».",heldOnCard:"Bloqué sur la carte",heldNote:"débité uniquement lors de l'encaissement",cardGuarantee:"Garantie par carte",nothingCharged:"Aucun débit",paymentChecking:"Paiement en cours de vérification",room:"Chambre"},
  de: {thanksTitle:"Vielen Dank!",thanksName:"Vielen Dank, {name}!",thanksBody:"Wir freuen uns sehr, dass Sie sich für das Hotel Corali entschieden haben. Ihre Buchung ist bestätigt und wir freuen uns, Sie in Piso Livadi auf Paros zu begrüßen.",bookingNo:"Buchungsnummer",stay:"Aufenthalt",nights:"Nächte",guests:"Gäste",adults:"Erwachsene",children:"Kinder",paid:"Bezahlt",total:"Gesamt",balance:"Restbetrag im Hotel",manage:"Meine Buchung",website:"Zurück zur Website",seeYou:"Bis bald auf Paros!",emailNote:"Bewahren Sie Ihre Buchungsnummer auf: damit sehen und ändern Sie Ihre Buchung unter „Meine Buchung“.",heldOnCard:"Auf der Karte reserviert",heldNote:"erst bei Einzug belastet",cardGuarantee:"Kartengarantie",nothingCharged:"Nichts belastet",paymentChecking:"Zahlung wird geprüft",room:"Zimmer"},
  it: {thanksTitle:"Grazie!",thanksName:"Grazie, {name}!",thanksBody:"Siamo felici che tu abbia scelto l'Hotel Corali. La prenotazione è confermata e non vediamo l'ora di accoglierti a Piso Livadi, Paros.",bookingNo:"Numero di prenotazione",stay:"Soggiorno",nights:"notti",guests:"Ospiti",adults:"adulti",children:"bambini",paid:"Pagato",total:"Totale",balance:"Saldo in hotel",manage:"La mia prenotazione",website:"Torna al sito",seeYou:"A presto a Paros!",emailNote:"Conserva il numero di prenotazione: con esso puoi vedere e modificare la prenotazione in «La mia prenotazione».",heldOnCard:"Bloccato sulla carta",heldNote:"addebitato solo all'incasso",cardGuarantee:"Garanzia con carta",nothingCharged:"Nessun addebito",paymentChecking:"Pagamento in verifica",room:"Camera"},
  es: {thanksTitle:"¡Gracias!",thanksName:"¡Gracias, {name}!",thanksBody:"Nos alegra mucho que haya elegido el Hotel Corali. Su reserva está confirmada y le esperamos en Piso Livadi, Paros.",bookingNo:"Número de reserva",stay:"Estancia",nights:"noches",guests:"Huéspedes",adults:"adultos",children:"niños",paid:"Pagado",total:"Total",balance:"Saldo en el hotel",manage:"Mi reserva",website:"Volver a la web",seeYou:"¡Hasta pronto en Paros!",emailNote:"Guarde su número de reserva: con él puede ver y cambiar su reserva en «Mi reserva».",heldOnCard:"Retenido en la tarjeta",heldNote:"se cobra solo al capturarse",cardGuarantee:"Garantía con tarjeta",nothingCharged:"Sin cargo",paymentChecking:"Pago en revisión",room:"Habitación"},};

const locales = { el: "el-GR", en: "en-GB", fr: "fr-FR", de: "de-DE", it: "it-IT", es: "es-ES" };
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const day = (iso, lang) => (DATE.test(String(iso ?? "")) ? new Intl.DateTimeFormat(locales[lang], { weekday: "short", day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${iso}T12:00:00Z`)) : "");
const money = (cents, lang) => new Intl.NumberFormat(locales[lang], { style: "currency", currency: "EUR" }).format(Number(cents) / 100);
const nightsOf = (a, b) => (DATE.test(String(a ?? "")) && DATE.test(String(b ?? "")) ? Math.round((Date.parse(b) - Date.parse(a)) / 864e5) : 0);
const isCents = (v) => typeof v === "number" && Number.isFinite(v);

/** First name only, as on the page (no title, no surname). */
export function firstNameOf(fullName) {
  return String(fullName ?? "").trim().split(/\s+/)[0]?.slice(0, 60) ?? "";
}

/**
 * The booked room types in the guest's language, each once ("Deluxe Double Room, 2nd Floor"), joined for WhatsApp
 * and the e-mail. Empty when none is known.
 */
export function roomLabel(names) {
  return [...new Set((Array.isArray(names) ? names : []).map((n) => String(n ?? "").replace(/\s+/g, " ").trim()).filter(Boolean))].join(" · ").slice(0, 200);
}

/** The facts (what fulfilment recorded) → the rows of the card, as label/value pairs; also used by the tests. */
export function confirmationRows(f, lang) {
  const t = CONFIRMATION_TEXT[lang] ?? CONFIRMATION_TEXT.en;
  const rows = [];
  const n = nightsOf(f.checkIn, f.checkOut);
  if (day(f.checkIn, lang) && day(f.checkOut, lang)) rows.push({ key: "stay", wide: true, label: t.stay, value: `${day(f.checkIn, lang)} → ${day(f.checkOut, lang)}`, small: n > 0 ? nightsLabel(n, lang) : "" });
  const guests = [Number(f.adults) > 0 ? `${Number(f.adults)} ${t.adults}` : "", Number(f.children) > 0 ? `${Number(f.children)} ${t.children}` : ""].filter(Boolean).join(" · ");
  if (guests) rows.push({ key: "guests", label: t.guests, value: guests });
  const room = roomLabel(f.roomTypes);
  if (room) rows.push({ key: "room", label: t.room, value: room });
  // With the full price breakdown (owner 26/12/2026) the money is shown there: paid, total and balance rows are left out
  // here; a hold, a card guarantee or a payment being checked keep their row (they are not «paid»).
  const priced = Boolean(f.breakdown && Array.isArray(f.breakdown.lines));
  if (priced) {
    if (f.paymentMode === "authorized") { if (isCents(f.heldCents) && f.heldCents > 0) rows.push({ key: "held", label: t.heldOnCard, value: money(f.heldCents, lang), small: t.heldNote }); }
    else if (f.paymentMode === "card_saved") rows.push({ key: "guarantee", label: t.cardGuarantee, value: t.nothingCharged });
    else if (f.paymentMode === "checking") rows.push({ key: "paid", label: t.paid, value: t.paymentChecking });
    return rows;
  }
  // A hold is never shown as paid; a room whose own share of the stay's hold is 0 shows no payment row at all.
  if (f.paymentMode === "authorized") { if (isCents(f.heldCents) && f.heldCents > 0) rows.push({ key: "held", label: t.heldOnCard, value: money(f.heldCents, lang), small: t.heldNote }); }
  else if (f.paymentMode === "card_saved") rows.push({ key: "guarantee", label: t.cardGuarantee, value: t.nothingCharged });
  else if (f.paymentMode === "checking") rows.push({ key: "paid", label: t.paid, value: t.paymentChecking });
  else if (isCents(f.paidCents) && f.paidCents > 0) rows.push({ key: "paid", label: t.paid, value: money(f.paidCents, lang), green: true });
  if (isCents(f.balanceCents) && f.balanceCents > 0) rows.push({ key: "balance", label: t.balance, value: money(f.balanceCents, lang) });
  else if (isCents(f.totalCents) && f.totalCents > 0) rows.push({ key: "total", label: t.total, value: money(f.totalCents, lang) });
  return rows;
}

function cell(r) {
  const small = r.small ? `<span style="font-weight:600;color:#6b7d83"> · ${esc(r.small)}</span>` : "";
  return `<td valign="top" style="padding:14px 16px;border-radius:14px;background:#f6f8f8;border:1px solid #e6ecee;font-family:Arial,Helvetica,sans-serif;text-align:left">
<div style="font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:#6b7d83;margin:0 0 4px">${esc(r.label)}</div>
<div style="font-size:16px;font-weight:700;color:${r.green ? "#1f6f58" : "#1d2b30"};line-height:1.4">${esc(r.value)}${small}</div></td>`;
}

/** Rows two by two (the stay on its own line), with a gap, like the page's grid. */
function grid(rows) {
  const out = [];
  const wide = rows.filter((r) => r.wide), rest = rows.filter((r) => !r.wide);
  for (const r of wide) out.push(`<tr>${cell(r).replace("<td ", '<td colspan="3" ')}</tr><tr><td colspan="3" style="height:10px;font-size:0;line-height:0">&nbsp;</td></tr>`);
  for (let i = 0; i < rest.length; i += 2) {
    const a = rest[i], b = rest[i + 1];
    out.push(`<tr>${cell(a).replace("<td ", '<td width="49%" ')}<td width="2%" style="font-size:0">&nbsp;</td>${b ? cell(b).replace("<td ", '<td width="49%" ') : '<td width="49%">&nbsp;</td>'}</tr><tr><td colspan="3" style="height:10px;font-size:0;line-height:0">&nbsp;</td></tr>`);
  }
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:22px 0 0;border-collapse:separate">${out.join("")}</table>`;
}

/** The price breakdown (one line each, TOTAL and balance in bold), as on the thank-you page. */
export function breakdownTable(f, lang) {
  if (!f.breakdown || !Array.isArray(f.breakdown.lines)) return "";
  const L = BREAKDOWN_TEXT[lang] ? lang : "en";
  const paid = !f.paymentMode || f.paymentMode === "paid";
  // a hold / card guarantee / payment being checked: no «paid» and no balance words (the payment row above says it)
  const rows = breakdownRows(f.breakdown, L, { paidLabel: paid }).filter((r) => paid || r.key !== "balance");
  if (!rows.length) return "";
  const tr = (r) => `<tr><td style="padding:9px 0;${r.key === "total" ? "border-top:1px solid #d9e3e6;" : ""}font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.4;color:${r.green ? "#1f6f58" : "#33454b"};${r.strong ? "font-weight:700;" : ""}text-align:left">${esc(r.label)}${r.small ? `<span style="color:#6b7d83;font-weight:400"> · ${esc(r.small)}</span>` : ""}</td><td style="padding:9px 0 9px 12px;${r.key === "total" ? "border-top:1px solid #d9e3e6;" : ""}font-family:Arial,Helvetica,sans-serif;font-size:15px;color:${r.green ? "#1f6f58" : "#1d2b30"};${r.strong ? "font-weight:700;" : ""}text-align:right;white-space:nowrap">${esc(r.value)}</td></tr>`;
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:6px 0 10px"><tr><td style="padding:14px 18px;border-radius:14px;background:#f6f8f8;border:1px solid #e6ecee">
<div style="font-family:Arial,Helvetica,sans-serif;font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:#6b7d83;margin:0 0 4px;text-align:left">${esc(BREAKDOWN_TEXT[L].title)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0">${rows.map(tr).join("")}</table></td></tr></table>`;
}

/** Owner 30/12/2026: car rental in Paros (partner link: Greek site for Greek, English site otherwise). */
export function carRentalBlock(lang) {
  const c = carRental(lang);
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:22px 0 0"><tr><td style="padding:16px 18px;border:1px solid #d9e6e8;border-radius:16px;background:#f4f9fa;text-align:center;font-family:Arial,Helvetica,sans-serif">
<div style="font-size:17px;font-weight:700;color:#103e49">&#128663; ${esc(c.title)}</div>
<div style="margin:6px 0 12px;font-size:14px;line-height:1.5;color:#4a5b61">${esc(c.body)}</div>
<a href="${esc(c.url)}" target="_blank" rel="noopener sponsored" style="display:inline-block;padding:11px 20px;border-radius:12px;border:2px solid #1b5968;color:#1b5968;font-size:15px;font-weight:700;text-decoration:none">${esc(c.button)}</a>
</td></tr></table>`;
}

/**
 * The confirmation text as the hotel wrote it in PMS → Αυτόματα μηνύματα. The default texts say only what the design
 * already shows, so they are left out; anything the hotel changed or added appears in the card, escaped, as paragraphs.
 */
export const DEFAULT_CONFIRMATION_BODIES = [
  "Hello {{name}}, your reservation {{reference}} is confirmed for {{checkIn}} to {{checkOut}}. We look forward to welcoming you.",
  "Αγαπητέ/ή {{name}}, η κράτησή σας {{reference}} επιβεβαιώθηκε για {{checkIn}} έως {{checkOut}}. Σας περιμένουμε!",
  "Bonjour {{name}}, votre réservation {{reference}} est confirmée du {{checkIn}} au {{checkOut}}. À bientôt !",
  "Hallo {{name}}, Ihre Buchung {{reference}} vom {{checkIn}} bis {{checkOut}} ist bestätigt. Wir freuen uns auf Sie!",
  "Ciao {{name}}, la prenotazione {{reference}} dal {{checkIn}} al {{checkOut}} è confermata. Ti aspettiamo!",
  "Hola {{name}}, tu reserva {{reference}} del {{checkIn}} al {{checkOut}} está confirmada. ¡Te esperamos!",
];
const squash = (v) => String(v ?? "").replace(/\s+/g, " ").trim();
export function isDefaultConfirmationBody(body) {
  const b = squash(body);
  return !b || DEFAULT_CONFIRMATION_BODIES.some((d) => squash(d) === b);
}
function hotelMessage(message) {
  const paras = String(message ?? "").replace(/\r\n?/g, "\n").split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  if (!paras.length) return "";
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:6px 0 0"><tr><td style="padding:18px 20px;border-radius:16px;background:#fdfaf4;border:1px solid #efe3cf;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.6;color:#33454b;text-align:left">${paras.map((p) => `<p style="margin:0 0 10px">${p.split("\n").map(esc).join("<br>")}</p>`).join("")}</td></tr></table>`;
}

const button = (href, label, primary) => `<a href="${esc(href)}" style="display:inline-block;margin:6px;white-space:nowrap;padding:15px 26px;border-radius:14px;font-family:Arial,Helvetica,sans-serif;font-size:16px;font-weight:800;text-decoration:none;${primary ? "background:#b64b31;color:#ffffff;border:2px solid #b64b31" : "background:#ffffff;color:#103e49;border:2px solid #cbd9dd"}">${esc(label)}</a>`;

/**
 * The designed confirmation e-mail. `facts`: reference, fullName, checkIn, checkOut, adults, children, roomTypes[],
 * paymentMode ('paid'|'authorized'|'card_saved'|'checking'), paidCents, totalCents, balanceCents, heldCents.
 * `manageUrl`: «My booking»; the website button uses the hotel's website (PMS → Εμφάνιση μηνυμάτων).
 */
export function renderConfirmationEmail({ subject, lang = "en", brand: raw, logoUrl = "", facts = {}, manageUrl = "", notes = [], message = "", variant = "confirmed", texts = null, primary = null, extraRows = [] }) {
  const L = CONFIRMATION_TEXT[lang] ? lang : "en", t = CONFIRMATION_TEXT[L];
  const brand = normalizeBrand(raw);
  const name = firstNameOf(facts.fullName);
  // variants (owner 26/12/2026): «modified» — a change of the booking; «pending» — an unfinished online booking (its
  // title, text and «complete payment» button come in `texts` / `primary`)
  const mt = MODIFIED_TEXT[L];
  const title = variant === "pending" && texts?.title ? texts.title : variant === "modified" ? (name ? mt.titleName.replace("{name}", name) : mt.title) : name ? t.thanksName.replace("{name}", name) : t.thanksTitle;
  const lead = variant === "pending" && texts?.body ? texts.body : variant === "modified" ? mt.body : t.thanksBody;
  const rows = [...confirmationRows(facts, L), ...extraRows.filter((r) => r && r.label && r.value)];
  const site = brand.website || "";
  const buttons = [primary?.href && button(primary.href, primary.label, true), manageUrl && button(manageUrl, t.manage, !primary?.href), site && button(site, t.website, !manageUrl && !primary?.href)].filter(Boolean).join("");
  const mark = variant === "pending" ? { bg: "#c98a1b", grad: "#e0a63a,#c98a1b", glyph: "&#9203;" } : variant === "modified" ? { bg: "#1b5968", grad: "#2a7484,#1b5968", glyph: "&#9998;" } : { bg: "#1f6f58", grad: "#2e8b6e,#1f6f58", glyph: "&#10003;" };
  const logo = logoUrl ? `<img src="${esc(logoUrl)}" alt="${esc(brand.name)}" width="210" style="display:block;width:210px;max-width:60%;height:auto;border:0;margin:0 auto">` : `<span style="font-family:Georgia,'Times New Roman',serif;font-size:26px;color:#103e49">${esc(brand.name)}</span>`;
  const contact = contactLines(brand).map(esc);
  const preheader = facts.reference ? `${title} ${t.bookingNo}: ${facts.reference}` : title;
  return `<!doctype html><html lang="${esc(L)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${esc(subject || title)}</title></head>
<body style="margin:0;padding:0;background:#faf9f6">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">${esc(preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#faf9f6"><tr><td align="center" style="padding:0">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#1b5968;background-image:linear-gradient(135deg,#0e3843 0%,#1b5968 55%,#2a7484 100%)"><tr><td align="center" style="padding:34px 16px 120px">
<table role="presentation" cellpadding="0" cellspacing="0"><tr><td style="padding:12px 20px;background:#ffffff;border-radius:18px">${logo}</td></tr></table>
</td></tr></table>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:640px;margin:-96px auto 0"><tr><td style="padding:0 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#ffffff;border:1px solid #ece4d8;border-radius:28px;box-shadow:0 24px 60px rgba(23,62,71,.13)"><tr><td align="center" style="padding:36px 32px 32px;text-align:center">
<table role="presentation" cellpadding="0" cellspacing="0" align="center"><tr><td width="72" height="72" align="center" valign="middle" style="width:72px;height:72px;border-radius:36px;background:${mark.bg};background-image:linear-gradient(135deg,${mark.grad});color:#ffffff;font-family:Arial,Helvetica,sans-serif;font-size:38px;font-weight:700;line-height:72px">${mark.glyph}</td></tr></table>
<h1 style="margin:18px 0 10px;font-family:Georgia,'Times New Roman',serif;font-size:32px;line-height:1.15;color:#103e49;font-weight:700">${esc(title)}</h1>
<p style="margin:0 auto;max-width:480px;font-family:Arial,Helvetica,sans-serif;font-size:17px;line-height:1.6;color:#4a5b61">${esc(lead)}</p>
${facts.reference ? `<table role="presentation" cellpadding="0" cellspacing="0" align="center" style="margin:26px auto 4px"><tr><td align="center" style="padding:14px 22px;border:2px dashed #d8c7ae;border-radius:16px;background:#fdfaf4;font-family:Arial,Helvetica,sans-serif">
<div style="font-size:12px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#8a7a62">${esc(t.bookingNo)}</div>
<div style="font-size:22px;font-weight:700;letter-spacing:.03em;white-space:nowrap;color:#103e49;margin-top:4px">${esc(facts.reference)}</div></td></tr></table>` : ""}
${rows.length ? grid(rows) : ""}
${breakdownTable(facts, L)}
${hotelMessage(message)}
${variant === "pending" ? "" : carRentalBlock(L)}
${variant === "pending" ? "" : `<p style="margin:14px auto 0;max-width:460px;font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#6b7d83">${esc(t.emailNote)}</p>`}
${buttons ? `<div style="margin:20px 0 0;text-align:center">${buttons}</div>` : ""}
<p style="margin:28px 0 0;padding-top:20px;border-top:1px solid #efe7db;font-family:Arial,Helvetica,sans-serif;font-size:18px;font-weight:700;color:#b64b31">&#9728;&#65039; ${esc(t.seeYou)}</p>
</td></tr></table>
</td></tr></table>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:640px;margin:0 auto"><tr><td style="padding:26px 24px 34px;text-align:center;font-family:Arial,Helvetica,sans-serif;font-size:13px;line-height:1.8;color:#6b7d83">
<div style="font-family:Georgia,'Times New Roman',serif;font-size:17px;color:#103e49;margin-bottom:4px">${esc(brand.name)}</div>
${contact.join("<br>")}
${notes.length ? `<div style="margin-top:12px;font-size:11px;color:#8a979b">${notes.map((n) => (n.href ? `<a href="${esc(n.href)}" style="color:#8a979b">${esc(n.text)}</a>` : esc(n.text))).join("<br>")}</div>` : ""}
</td></tr></table>
</td></tr></table></body></html>`;
}

const parseJson = (v) => { try { const x = typeof v === "string" ? JSON.parse(v) : v; return x && typeof x === "object" && !Array.isArray(x) ? x : {}; } catch { return {}; } };

/**
 * What the confirmation of one booking shows:
 * dates, guests, the room types in the guest's language, and what fulfilment recorded as paid — the same rules as
 * the thank-you page (lib/booking-session-lifecycle.ts → recordedPayment). Read-only. `q(text, values)` → {rows}.
 * `b`: id, reference, guest_name, check_in, check_out. Null when the booking is not found.
 */
export async function loadConfirmationFacts(q, ownerId, b, lang, { withBreakdown = true } = {}) {
  // Only this booking: each room of a multi-room stay has its own booking number and its own confirmation.
  const stay = `SELECT id FROM bookings WHERE owner_id=$1 AND id=$2`;
  const rows = (await q(`SELECT x.id,x.adults,x.children,x.total_cents,x.balance_cents,x.external_room_type,r.room_type,c.name_el,c.name_en,c.name_translations_json FROM bookings x LEFT JOIN rooms r ON r.owner_id=x.owner_id AND r.id=x.room_id LEFT JOIN room_categories c ON c.owner_id=r.owner_id AND c.id=r.category_id WHERE x.owner_id=$1 AND x.id IN (${stay}) ORDER BY x.id`, [ownerId, b.id])).rows;
  if (!rows.length) return null;
  // The payment of an online checkout is one transaction on the stay's first room, split over every room's balance:
  // read it across the whole stay (same booking_session_id) so each room's e-mail tells held / checking / paid right.
  const session = `SELECT x.id FROM bookings me JOIN bookings x ON x.owner_id=me.owner_id AND (x.id=me.id OR (me.booking_session_id IS NOT NULL AND x.booking_session_id=me.booking_session_id)) WHERE me.owner_id=$1 AND me.id=$2`;
  const tx = (await q(`SELECT status,amount_cents FROM payment_transactions WHERE owner_id=$1 AND booking_id IN (${session}) AND provider='stripe'`, [ownerId, b.id])).rows;
  const has = (st) => tx.some((r) => String(r.status) === st);
  const holding = tx.some((r) => (r.status === "authorized" || r.status === "capturing") && Number(r.amount_cents) > 0);
  const paymentMode = has("unknown") ? "checking" : holding ? "authorized" : has("card_saved") ? "card_saved" : "paid";
  const sum = (f) => rows.reduce((a, r) => a + Number(r[f] ?? 0), 0);
  const name = (r) => {
    const own = parseJson(r.name_translations_json)[lang];
    if (typeof own === "string" && own.trim()) return own.trim();
    return String((lang === "el" ? r.name_el || r.name_en : r.name_en) || r.room_type || r.external_room_type || "");
  };
  return {
    reference: String(b.reference ?? ""), fullName: String(b.guest_name ?? ""), checkIn: String(b.check_in ?? ""), checkOut: String(b.check_out ?? ""),
    adults: sum("adults"), children: sum("children"), roomTypes: rows.map(name), paymentMode,
    totalCents: sum("total_cents"),
    balanceCents: rows.reduce((a, r) => a + Math.max(0, Number(r.balance_cents)), 0),
    paidCents: rows.reduce((a, r) => a + Math.max(0, Number(r.total_cents) - Number(r.balance_cents)), 0),
    // Held on the card: this room's own share (what fulfilment took off its balance), not the whole stay's hold.
    ...(paymentMode === "authorized" ? { heldCents: rows.reduce((a, r) => a + Math.max(0, Number(r.total_cents) - Number(r.balance_cents)), 0) } : {}),
    // owner 26/12/2026: the full price breakdown from the folio (accommodation, each extra, fees, card fee, total, paid,
    // balance with the right words); without it the e-mail shows paid / balance as before
    ...(withBreakdown ? { breakdown: await loadBookingBreakdown(q, ownerId, [Number(b.id)], lang).catch(() => null) ?? undefined } : {}),
  };
}
