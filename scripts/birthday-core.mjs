// Birthday offer: personal, single-use, non-stackable 10% code for adult guests who consented to marketing.
import { randomInt } from "node:crypto";
import { OTA_RELAY_DOMAINS } from "./campaign-core.mjs";

/** OTA relay addresses (and their subdomains), as a PostgreSQL regular expression. */
const OTA_RELAY_REGEX = `(@|\\.)(${OTA_RELAY_DOMAINS.map((d) => d.replaceAll(".", "\\.")).join("|")})$`;

export const BIRTHDAY_DISCOUNT_PERCENT = 10;
export const BIRTHDAY_VALID_DAYS = 60;
export const BIRTHDAY_MINIMUM_AGE = 18;
const bound = /^(\d{4}-)?(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

/** Hotel-configured birthday offer terms, falling back to the defaults for anything missing or invalid. */
export function birthdayTerms(row) {
  const pct = Number(row?.discount_percent), days = Number(row?.valid_days);
  const ok = (v) => typeof v === "string" && bound.test(v);
  let blackout = [];
  try { blackout = JSON.parse(row?.blackout_json || "[]"); } catch { blackout = []; }
  if (!Array.isArray(blackout)) blackout = [];
  return {
    percent: Number.isInteger(pct) && pct >= 1 && pct <= 50 ? pct : BIRTHDAY_DISCOUNT_PERCENT,
    validDays: Number.isInteger(days) && days >= 7 && days <= 365 ? days : BIRTHDAY_VALID_DAYS,
    stayFrom: ok(row?.stay_from) ? row.stay_from : null,
    stayTo: ok(row?.stay_to) ? row.stay_to : null,
    blackout: blackout.filter((r) => r && ok(r.from) && ok(r.to) && r.from.length === r.to.length).slice(0, 20),
  };
}

/** "20/07–20/08" style list of the excluded periods for the guest message. */
export function formatRanges(ranges) {
  const f = (v) => v.split("-").reverse().join("/");
  return ranges.map((r) => `${f(r.from)}–${f(r.to)}`).join(", ");
}

const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O/1/I

export function birthdayCode(random = randomInt) {
  let suffix = "";
  for (let i = 0; i < 8; i++) suffix += alphabet[random(alphabet.length)];
  return `BDAY-${suffix}`;
}

const copy = {
  el: { subject: "Χρόνια πολλά από το Hotel Corali!", body: "Αγαπητέ/ή {name},\n\nσας ευχόμαστε χρόνια πολλά! Ως δώρο, ο προσωπικός κωδικός {code} σας δίνει έκπτωση {percent}% στη διαμονή σας με απευθείας κράτηση στο hotelcorali.gr έως {until}.\nΟ κωδικός ισχύει για μία κράτηση, μόνο για εσάς, και δεν συνδυάζεται με άλλη προσφορά ή έκπτωση.\n\nΜε αγάπη από την Πάρο,\nHotel Corali" },
  en: { subject: "Happy birthday from Hotel Corali!", body: "Dear {name},\n\nhappy birthday! As a gift, your personal code {code} gives you {percent}% off your stay when you book directly at hotelcorali.gr until {until}.\nThe code is valid for one booking, for you only, and cannot be combined with any other offer or discount.\n\nWarm wishes from Paros,\nHotel Corali" },
  fr: { subject: "Joyeux anniversaire de l'Hotel Corali !", body: "Cher/Chère {name},\n\njoyeux anniversaire ! En cadeau, votre code personnel {code} vous offre {percent}% de réduction sur votre séjour en réservant directement sur hotelcorali.gr jusqu'au {until}.\nLe code est valable pour une réservation, pour vous uniquement, et n'est cumulable avec aucune autre offre ou remise.\n\nAmitiés de Paros,\nHotel Corali" },
  de: { subject: "Alles Gute zum Geburtstag vom Hotel Corali!", body: "Liebe/r {name},\n\nalles Gute zum Geburtstag! Als Geschenk erhalten Sie mit Ihrem persönlichen Code {code} {percent}% Rabatt auf Ihren Aufenthalt bei Direktbuchung auf hotelcorali.gr bis {until}.\nDer Code gilt für eine Buchung, nur für Sie, und ist nicht mit anderen Angeboten oder Rabatten kombinierbar.\n\nHerzliche Grüße aus Paros,\nHotel Corali" },
  it: { subject: "Buon compleanno dall'Hotel Corali!", body: "Gentile {name},\n\nbuon compleanno! In regalo, il tuo codice personale {code} ti offre il {percent}% di sconto sul soggiorno prenotando direttamente su hotelcorali.gr entro il {until}.\nIl codice è valido per una prenotazione, solo per te, e non è cumulabile con altre offerte o sconti.\n\nUn caro saluto da Paros,\nHotel Corali" },
  es: { subject: "¡Feliz cumpleaños de parte del Hotel Corali!", body: "Estimado/a {name}:\n\n¡feliz cumpleaños! Como regalo, tu código personal {code} te ofrece un {percent}% de descuento en tu estancia reservando directamente en hotelcorali.gr hasta el {until}.\nEl código es válido para una reserva, solo para ti, y no se puede combinar con otras ofertas o descuentos.\n\nUn cordial saludo desde Paros,\nHotel Corali" },
};

export function birthdayLanguage(value) {
  return Object.prototype.hasOwnProperty.call(copy, value) ? value : "en";
}

const termsCopy = {
  el: { window: "Ισχύει για διαμονές από {from} έως {to}.", blackout: "Δεν ισχύει για διαμονές στις περιόδους {ranges}." },
  en: { window: "Valid for stays from {from} to {to}.", blackout: "Not valid for stays during {ranges}." },
  fr: { window: "Valable pour les séjours du {from} au {to}.", blackout: "Non valable pour les séjours pendant {ranges}." },
  de: { window: "Gültig für Aufenthalte vom {from} bis {to}.", blackout: "Nicht gültig für Aufenthalte im Zeitraum {ranges}." },
  it: { window: "Valido per soggiorni dal {from} al {to}.", blackout: "Non valido per soggiorni nei periodi {ranges}." },
  es: { window: "Válido para estancias del {from} al {to}.", blackout: "No válido para estancias durante {ranges}." },
};

export function birthdayMessage(language, values) {
  const lang = birthdayLanguage(language);
  const text = copy[lang];
  const fill = (s, v = values) => s.replace(/\{(\w+)\}/g, (_, k) => String(v[k] ?? ""));
  const f = (v) => v.split("-").reverse().join("/");
  const terms = [];
  if (values.stayFrom && values.stayTo) terms.push(fill(termsCopy[lang].window, { from: f(values.stayFrom), to: f(values.stayTo) }));
  if (values.blackout?.length) terms.push(fill(termsCopy[lang].blackout, { ranges: formatRanges(values.blackout) }));
  const body = fill(text.body);
  if (!terms.length) return { subject: fill(text.subject), body };
  const parts = body.split("\n\n");
  parts.splice(parts.length - 1, 0, terms.join(" "));
  return { subject: fill(text.subject), body: parts.join("\n\n") };
}

/**
 * C0 (D-13): who gets a birthday message today. The guest's LATEST check-in decides (a later "no" withdraws an
 * earlier "yes"), and an unsubscribe from any hotel message stops the channel. Consent is checked per channel:
 * email_ok / whatsapp_ok. OTA relay addresses never receive marketing.
 */
export function birthdayRecipientsQuery(owner, month, day) {
  const phone = `regexp_replace(regexp_replace(coalesce(l.phone,''),'[^0-9]','','g'),'^00','')`;
  const sql = `WITH latest AS (
      SELECT DISTINCT ON (lower(trim(g.email))) g.id,lower(trim(g.email)) AS email,g.phone,g.first_name,g.preferred_language,g.email_marketing_consent,g.whatsapp_marketing_consent,g.birth_month,g.birth_day,g.adult_at_submission,g.identity_purged_at
        FROM guest_checkins g WHERE g.owner_id=$1 AND coalesce(g.email,'')<>''
       ORDER BY lower(trim(g.email)), g.submitted_at DESC NULLS LAST, g.id DESC)
    SELECT l.id,l.email,l.phone,l.first_name,l.preferred_language,
      (l.email_marketing_consent=1 AND l.email !~ $4 AND NOT EXISTS(SELECT 1 FROM marketing_unsubscribes u WHERE u.owner_id=$1 AND u.channel='email' AND u.address=l.email))::int AS email_ok,
      (l.whatsapp_marketing_consent=1 AND length(${phone}) BETWEEN 10 AND 15 AND NOT EXISTS(SELECT 1 FROM marketing_unsubscribes u WHERE u.owner_id=$1 AND u.channel='whatsapp' AND u.address=${phone}))::int AS whatsapp_ok
      FROM latest l
     WHERE l.birth_month=$2 AND l.birth_day=$3 AND l.adult_at_submission=1 AND l.identity_purged_at IS NULL`;
  return { sql: `SELECT * FROM (${sql}) r WHERE r.email_ok=1 OR r.whatsapp_ok=1`, params: [owner, month, day, OTA_RELAY_REGEX] };
}

/** Unsubscribe link id of a birthday message (a different namespace from campaign recipients: "b" + run id). */
export const birthdayUnsubscribeId = (runId) => `b${runId}`;

const unsubscribeFooter = {
  el: "Δεν θέλετε ευχές και προσφορές; Διαγραφή: {url}", en: "Prefer not to receive wishes and offers? Unsubscribe: {url}",
  fr: "Vous ne souhaitez plus recevoir nos vœux et offres ? Se désabonner : {url}", de: "Keine Glückwünsche und Angebote mehr? Abmelden: {url}",
  it: "Non vuoi più ricevere auguri e offerte? Annulla l'iscrizione: {url}", es: "¿Prefiere no recibir felicitaciones ni ofertas? Darse de baja: {url}",
};
export function birthdayUnsubscribeLine(language, url) {
  return (unsubscribeFooter[language] ?? unsubscribeFooter.en).replace("{url}", url);
}
