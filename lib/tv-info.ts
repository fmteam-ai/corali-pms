// Corali TV hotel information tabs (from the Hotel Corali welcome letter). Editable in PMS → Corali TV; each section has
// an icon, a title and a body per language. Body format: one paragraph per line, "- " for a bullet, **bold**.
// Placeholders filled on screen: {checkIn} {checkOut} {wifi} {password}.
import type { Localized, TvLanguage } from "./tv-core.ts";

export type TvInfoSection = { key: string; icon: string; title: Localized; body: Localized };

export const MAX_INFO_SECTIONS = 10;

export const defaultInfoSections: TvInfoSection[] = [
  {
    key: "checkin", icon: "🕐",
    title: { en: "Check-in & check-out", el: "Check-in & check-out", fr: "Arrivée et départ", de: "Check-in & Check-out", it: "Check-in & check-out", es: "Entrada y salida" },
    body: {
      en: "**Check-in:** from {checkIn}\n**Check-out:** by {checkOut}\nLate check-out is subject to availability and additional charges may apply:\n- Departure until 18:00: 50% of the daily room rate\n- Departure after 18:00: 100% of the daily room rate\nFor an earlier departure than originally booked, the full amount of your reservation will be charged.",
      el: "**Check-in:** από τις {checkIn}\n**Check-out:** έως τις {checkOut}\nΤο αργό check-out γίνεται ανάλογα με τη διαθεσιμότητα και μπορεί να υπάρξει επιπλέον χρέωση:\n- Αναχώρηση έως τις 18:00: 50% της ημερήσιας τιμής δωματίου\n- Αναχώρηση μετά τις 18:00: 100% της ημερήσιας τιμής δωματίου\nΣε αναχώρηση νωρίτερα από την αρχική κράτηση χρεώνεται ολόκληρο το ποσό της κράτησης.",
      fr: "**Arrivée :** à partir de {checkIn}\n**Départ :** au plus tard à {checkOut}\nUn départ tardif est possible selon les disponibilités et des frais supplémentaires peuvent s'appliquer :\n- Départ jusqu'à 18:00 : 50 % du prix de la chambre pour une nuit\n- Départ après 18:00 : 100 % du prix de la chambre pour une nuit\nEn cas de départ anticipé par rapport à la réservation initiale, le montant total de votre réservation sera facturé.",
      de: "**Check-in:** ab {checkIn}\n**Check-out:** bis {checkOut}\nEin später Check-out ist je nach Verfügbarkeit möglich; es können zusätzliche Kosten anfallen:\n- Abreise bis 18:00: 50 % des Zimmerpreises pro Nacht\n- Abreise nach 18:00: 100 % des Zimmerpreises pro Nacht\nBei einer früheren Abreise als gebucht wird der volle Betrag Ihrer Reservierung berechnet.",
      it: "**Check-in:** dalle {checkIn}\n**Check-out:** entro le {checkOut}\nIl check-out posticipato è soggetto a disponibilità e possono essere applicati costi aggiuntivi:\n- Partenza entro le 18:00: 50% della tariffa giornaliera della camera\n- Partenza dopo le 18:00: 100% della tariffa giornaliera della camera\nIn caso di partenza anticipata rispetto alla prenotazione, verrà addebitato l'importo totale della prenotazione.",
      es: "**Entrada:** a partir de las {checkIn}\n**Salida:** hasta las {checkOut}\nLa salida tardía está sujeta a disponibilidad y puede tener un coste adicional:\n- Salida hasta las 18:00: 50 % de la tarifa diaria de la habitación\n- Salida después de las 18:00: 100 % de la tarifa diaria de la habitación\nSi se marcha antes de lo reservado, se cobrará el importe total de su reserva.",
    },
  },
  {
    key: "rates", icon: "💶",
    title: { en: "Room rates & fees", el: "Τιμές & τέλη", fr: "Tarifs & taxes", de: "Preise & Gebühren", it: "Tariffe e tasse", es: "Tarifas y tasas" },
    body: {
      en: "Room rates include VAT and applicable municipal taxes.\n**Accepted cards:** Visa, Mastercard, Maestro\nThe **Climate Crisis Resilience Fee** is not included in the room rate and is payable separately, as required by Greek legislation, unless it has already been paid in accordance with the terms and conditions of your reservation.\n- April – October: **€2.00 per room / per night**",
      el: "Οι τιμές των δωματίων περιλαμβάνουν ΦΠΑ και τους δημοτικούς φόρους.\n**Δεκτές κάρτες:** Visa, Mastercard, Maestro\nΤο **Τέλος Ανθεκτικότητας στην Κλιματική Κρίση** δεν περιλαμβάνεται στην τιμή και καταβάλλεται χωριστά, όπως ορίζει η ελληνική νομοθεσία, εκτός αν έχει ήδη πληρωθεί σύμφωνα με τους όρους της κράτησής σας.\n- Απρίλιος – Οκτώβριος: **€2,00 ανά δωμάτιο / ανά νύχτα**",
      fr: "Les tarifs des chambres incluent la TVA et les taxes municipales applicables.\n**Cartes acceptées :** Visa, Mastercard, Maestro\nLa **taxe de résilience à la crise climatique** n'est pas incluse dans le prix de la chambre et se paie séparément, conformément à la législation grecque, sauf si elle a déjà été payée selon les conditions de votre réservation.\n- Avril – octobre : **2,00 € par chambre / par nuit**",
      de: "Die Zimmerpreise enthalten die Mehrwertsteuer und die geltenden Gemeindeabgaben.\n**Akzeptierte Karten:** Visa, Mastercard, Maestro\nDie **Klimaresilienzgebühr** ist nicht im Zimmerpreis enthalten und wird gemäß griechischem Gesetz separat bezahlt, sofern sie nicht bereits gemäß den Bedingungen Ihrer Reservierung bezahlt wurde.\n- April – Oktober: **2,00 € pro Zimmer / pro Nacht**",
      it: "Le tariffe delle camere includono l'IVA e le tasse comunali applicabili.\n**Carte accettate:** Visa, Mastercard, Maestro\nLa **tassa di resilienza alla crisi climatica** non è inclusa nella tariffa della camera e si paga a parte, come previsto dalla legge greca, salvo che sia già stata pagata secondo le condizioni della prenotazione.\n- Aprile – ottobre: **2,00 € a camera / a notte**",
      es: "Las tarifas de las habitaciones incluyen el IVA y las tasas municipales aplicables.\n**Tarjetas aceptadas:** Visa, Mastercard, Maestro\nLa **tasa de resiliencia ante la crisis climática** no está incluida en el precio de la habitación y se paga aparte, según exige la legislación griega, salvo que ya se haya pagado según las condiciones de su reserva.\n- Abril – octubre: **2,00 € por habitación / por noche**",
    },
  },
  {
    key: "housekeeping", icon: "🧹",
    title: { en: "Housekeeping", el: "Καθαριότητα", fr: "Ménage", de: "Zimmerreinigung", it: "Pulizia camere", es: "Limpieza" },
    body: {
      en: "Rooms are serviced daily until 13:00.\nAs part of our effort to conserve water and reduce our environmental impact:\n- Towels are changed every 2 days\n- Bed linen is changed every 3 days\nIf you need anything additional, please contact us and we will be happy to assist.\nPlease do not take the hotel room towels to the beach. **Complimentary beach towels** are available at Reception upon request.",
      el: "Τα δωμάτια καθαρίζονται καθημερινά έως τις 13:00.\nΣτο πλαίσιο της προσπάθειάς μας να εξοικονομούμε νερό και να προστατεύουμε το περιβάλλον:\n- Οι πετσέτες αλλάζουν κάθε 2 ημέρες\n- Τα σεντόνια αλλάζουν κάθε 3 ημέρες\nΑν χρειάζεστε κάτι επιπλέον, ενημερώστε μας και θα χαρούμε να βοηθήσουμε.\nΠαρακαλούμε μην παίρνετε τις πετσέτες του δωματίου στην παραλία. **Πετσέτες θαλάσσης** δίνονται δωρεάν από τη ρεσεψιόν.",
      fr: "Les chambres sont nettoyées chaque jour jusqu'à 13:00.\nDans le cadre de nos efforts pour économiser l'eau et réduire notre impact sur l'environnement :\n- Les serviettes sont changées tous les 2 jours\n- Les draps sont changés tous les 3 jours\nSi vous avez besoin de quoi que ce soit, contactez-nous, nous serons heureux de vous aider.\nMerci de ne pas emporter les serviettes de la chambre à la plage. Des **serviettes de plage gratuites** sont disponibles à la réception sur demande.",
      de: "Die Zimmer werden täglich bis 13:00 gereinigt.\nUm Wasser zu sparen und die Umwelt zu schonen:\n- Handtücher werden alle 2 Tage gewechselt\n- Bettwäsche wird alle 3 Tage gewechselt\nWenn Sie etwas zusätzlich benötigen, kontaktieren Sie uns bitte – wir helfen Ihnen gerne.\nBitte nehmen Sie die Zimmerhandtücher nicht mit an den Strand. **Kostenlose Strandtücher** erhalten Sie auf Anfrage an der Rezeption.",
      it: "Le camere vengono pulite ogni giorno entro le 13:00.\nNell'ambito del nostro impegno per risparmiare acqua e ridurre l'impatto ambientale:\n- Gli asciugamani vengono cambiati ogni 2 giorni\n- La biancheria da letto viene cambiata ogni 3 giorni\nSe avete bisogno di altro, contattateci e saremo felici di aiutarvi.\nVi preghiamo di non portare in spiaggia gli asciugamani della camera. **Teli mare gratuiti** sono disponibili alla reception su richiesta.",
      es: "Las habitaciones se limpian cada día hasta las 13:00.\nComo parte de nuestro esfuerzo por ahorrar agua y reducir nuestro impacto ambiental:\n- Las toallas se cambian cada 2 días\n- La ropa de cama se cambia cada 3 días\nSi necesita algo más, contacte con nosotros y estaremos encantados de ayudarle.\nPor favor, no lleve las toallas de la habitación a la playa. En recepción hay **toallas de playa gratuitas** a su disposición bajo petición.",
    },
  },
  {
    key: "reception", icon: "🛎️",
    title: { en: "Reception", el: "Ρεσεψιόν", fr: "Réception", de: "Rezeption", it: "Reception", es: "Recepción" },
    body: {
      en: "Reception is open daily: **07:30 – 21:00**\nPlease do not hesitate to contact us if you need assistance or experience any problem during your stay. We will be happy to help.\nContact Reception if you need information about **car or scooter rentals**, **day trips** or **sightseeing**.\nYou may also use our lending library and computer/printer.",
      el: "Η ρεσεψιόν είναι ανοιχτή καθημερινά: **07:30 – 21:00**\nΜη διστάσετε να επικοινωνήσετε μαζί μας αν χρειάζεστε βοήθεια ή αντιμετωπίσετε οποιοδήποτε πρόβλημα κατά τη διαμονή σας. Θα χαρούμε να βοηθήσουμε.\nΕπικοινωνήστε με τη ρεσεψιόν αν χρειάζεστε πληροφορίες για **ενοικιάσεις αυτοκινήτων ή μηχανακιών**, **ημερήσιες εκδρομές** ή **αξιοθέατα**.\nΜπορείτε επίσης να χρησιμοποιήσετε τη δανειστική μας βιβλιοθήκη και τον υπολογιστή/εκτυπωτή.",
      fr: "La réception est ouverte tous les jours : **07:30 – 21:00**\nN'hésitez pas à nous contacter si vous avez besoin d'aide ou rencontrez un problème pendant votre séjour. Nous serons heureux de vous aider.\nContactez la réception pour toute information sur la **location de voitures ou de scooters**, les **excursions d'une journée** ou les **sites à visiter**.\nVous pouvez aussi utiliser notre bibliothèque de prêt et l'ordinateur/imprimante.",
      de: "Die Rezeption ist täglich geöffnet: **07:30 – 21:00**\nBitte wenden Sie sich jederzeit an uns, wenn Sie Hilfe benötigen oder während Ihres Aufenthalts ein Problem haben. Wir helfen Ihnen gerne.\nWenden Sie sich an die Rezeption für Informationen zu **Auto- oder Rollervermietung**, **Tagesausflügen** oder **Sehenswürdigkeiten**.\nSie können auch unsere Leihbibliothek und den Computer/Drucker nutzen.",
      it: "La reception è aperta tutti i giorni: **07:30 – 21:00**\nNon esitate a contattarci se avete bisogno di aiuto o riscontrate un problema durante il soggiorno. Saremo felici di aiutarvi.\nContattate la reception per informazioni su **noleggio auto o scooter**, **escursioni giornaliere** o **luoghi da visitare**.\nPotete anche usare la nostra biblioteca in prestito e il computer/stampante.",
      es: "La recepción está abierta todos los días: **07:30 – 21:00**\nNo dude en contactarnos si necesita ayuda o tiene algún problema durante su estancia. Estaremos encantados de ayudarle.\nContacte con recepción si necesita información sobre **alquiler de coches o motos**, **excursiones de un día** o **lugares de interés**.\nTambién puede usar nuestra biblioteca de préstamo y el ordenador/impresora.",
    },
  },
  {
    key: "important", icon: "❗",
    title: { en: "Information", el: "Πληροφορίες", fr: "Informations", de: "Informationen", it: "Informazioni", es: "Información" },
    body: {
      en: "**Smoking:** all rooms are non-smoking. Thank you for smoking only in permitted outdoor areas.\n**Pets:** pets are not permitted at the hotel.\n**Drinking water:** we recommend using bottled water for drinking.\n**Air conditioning:**\n- Please keep the doors and windows closed\n- Insert the room key fob into the energy-saving socket below the switches near the entrance",
      el: "**Κάπνισμα:** όλα τα δωμάτια είναι μη καπνιζόντων. Σας ευχαριστούμε που καπνίζετε μόνο στους επιτρεπόμενους εξωτερικούς χώρους.\n**Κατοικίδια:** δεν επιτρέπονται κατοικίδια στο ξενοδοχείο.\n**Πόσιμο νερό:** προτείνουμε εμφιαλωμένο νερό για πόσιμο.\n**Κλιματισμός:**\n- Παρακαλούμε κρατάτε πόρτες και παράθυρα κλειστά\n- Τοποθετήστε το μπρελόκ του κλειδιού στην υποδοχή εξοικονόμησης ενέργειας κάτω από τους διακόπτες, δίπλα στην είσοδο",
      fr: "**Tabac :** toutes les chambres sont non-fumeurs. Merci de fumer uniquement dans les espaces extérieurs autorisés.\n**Animaux :** les animaux ne sont pas admis à l'hôtel.\n**Eau potable :** nous vous recommandons de boire de l'eau en bouteille.\n**Climatisation :**\n- Veuillez garder les portes et fenêtres fermées\n- Insérez le porte-clés de la chambre dans le boîtier d'économie d'énergie situé sous les interrupteurs près de l'entrée",
      de: "**Rauchen:** Alle Zimmer sind Nichtraucherzimmer. Bitte rauchen Sie nur in den erlaubten Außenbereichen.\n**Haustiere:** Haustiere sind im Hotel nicht erlaubt.\n**Trinkwasser:** Wir empfehlen, Wasser aus Flaschen zu trinken.\n**Klimaanlage:**\n- Bitte halten Sie Türen und Fenster geschlossen\n- Stecken Sie den Zimmerschlüssel in den Energiesparschalter unter den Lichtschaltern am Eingang",
      it: "**Fumo:** tutte le camere sono per non fumatori. Vi preghiamo di fumare solo nelle aree esterne consentite.\n**Animali:** gli animali non sono ammessi in hotel.\n**Acqua potabile:** consigliamo di bere acqua in bottiglia.\n**Aria condizionata:**\n- Tenete chiuse porte e finestre\n- Inserite il portachiavi della camera nella presa di risparmio energetico sotto gli interruttori vicino all'ingresso",
      es: "**Tabaco:** todas las habitaciones son de no fumadores. Gracias por fumar solo en las zonas exteriores permitidas.\n**Mascotas:** no se admiten mascotas en el hotel.\n**Agua potable:** le recomendamos beber agua embotellada.\n**Aire acondicionado:**\n- Mantenga cerradas las puertas y ventanas\n- Introduzca el llavero de la habitación en la ranura de ahorro de energía situada bajo los interruptores junto a la entrada",
    },
  },
  {
    key: "checkout", icon: "🧳",
    title: { en: "Before your check-out", el: "Πριν το check-out", fr: "Avant votre départ", de: "Vor Ihrer Abreise", it: "Prima del check-out", es: "Antes de su salida" },
    body: {
      en: "Please make sure you have taken all your belongings and kindly leave the room key:\n- at Reception, if it is open during your departure\n- if Reception is closed, please leave the key inside your room\nThank you for choosing Hotel Corali. We wish you a wonderful stay!",
      el: "Βεβαιωθείτε ότι έχετε πάρει όλα τα πράγματά σας και αφήστε το κλειδί του δωματίου:\n- στη ρεσεψιόν, αν είναι ανοιχτή την ώρα της αναχώρησής σας\n- αν η ρεσεψιόν είναι κλειστή, αφήστε το κλειδί μέσα στο δωμάτιο\nΣας ευχαριστούμε που επιλέξατε το Hotel Corali. Σας ευχόμαστε υπέροχη διαμονή!",
      fr: "Assurez-vous d'avoir pris toutes vos affaires et laissez la clé de la chambre :\n- à la réception, si elle est ouverte au moment de votre départ\n- si la réception est fermée, laissez la clé dans votre chambre\nMerci d'avoir choisi l'Hotel Corali. Nous vous souhaitons un excellent séjour !",
      de: "Bitte vergewissern Sie sich, dass Sie alle Ihre Sachen mitgenommen haben, und hinterlassen Sie den Zimmerschlüssel:\n- an der Rezeption, wenn sie bei Ihrer Abreise geöffnet ist\n- im Zimmer, wenn die Rezeption geschlossen ist\nVielen Dank, dass Sie das Hotel Corali gewählt haben. Wir wünschen Ihnen einen wunderbaren Aufenthalt!",
      it: "Assicuratevi di aver preso tutti i vostri effetti personali e lasciate la chiave della camera:\n- alla reception, se è aperta al momento della partenza\n- se la reception è chiusa, lasciate la chiave in camera\nGrazie per aver scelto l'Hotel Corali. Vi auguriamo un soggiorno meraviglioso!",
      es: "Asegúrese de llevarse todas sus pertenencias y deje la llave de la habitación:\n- en recepción, si está abierta en el momento de su salida\n- si la recepción está cerrada, deje la llave dentro de su habitación\nGracias por elegir el Hotel Corali. ¡Le deseamos una estancia maravillosa!",
    },
  },
];

const clip = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const langs: TvLanguage[] = ["el", "en", "fr", "de", "it", "es"];
const loc = (v: unknown, max: number): Localized => {
  const out: Localized = {};
  if (v && typeof v === "object") for (const l of langs) { const t = clip((v as Record<string, unknown>)[l], max); if (t) out[l] = t; }
  return out;
};

// v76: "Accepted cards" moved from Important information to Room rates & fees. Saved copies of the untouched default
// texts follow automatically; texts the hotel edited stay as they are.
const movedCards: Record<string, Partial<Record<TvLanguage, [string, string]>>> = {
  rates: {
    en: ["\n**Accepted cards:** Visa, Mastercard, Maestro", "insert"],
    el: ["\n**Δεκτές κάρτες:** Visa, Mastercard, Maestro", "insert"],
  },
  important: {
    en: ["\n**Accepted cards:** Visa, Mastercard, Maestro", "remove"],
    el: ["\n**Κάρτες:** Visa, Mastercard, Maestro", "remove"],
  },
};
// v178: «Important information» is now «Information» — saved titles still equal to an old default follow.
const oldTitles: Record<string, Partial<Record<TvLanguage, string[]>>> = {
  important: { en: ["Important information", "Important Information"], el: ["Σημαντικές πληροφορίες"], fr: ["Informations importantes"], de: ["Wichtige Informationen"], it: ["Informazioni importanti"], es: ["Información importante"] },
};
function upgradeTitle(section: TvInfoSection): TvInfoSection {
  const old = oldTitles[section.key], now = defaultInfoSections.find((d) => d.key === section.key)?.title;
  if (!old || !now) return section;
  const title = { ...section.title };
  for (const [lang, list] of Object.entries(old) as [TvLanguage, string[]][]) if (title[lang] && list.includes(title[lang]!) && now[lang]) title[lang] = now[lang];
  return { ...section, title };
}
function upgradeDefaults(section: TvInfoSection): TvInfoSection {
  const rules = movedCards[section.key];
  const current = defaultInfoSections.find((d) => d.key === section.key);
  if (!rules || !current) return section;
  const body = { ...section.body };
  for (const [lang, [line, how]] of Object.entries(rules) as [TvLanguage, [string, string]][]) {
    const now = current.body[lang] ?? "";
    // The text as it was before the move: rates without the line, important with it at the end.
    const before = how === "insert" ? now.replace(line, "") : now + line;
    if (body[lang] === before) body[lang] = now;
  }
  return { ...section, body };
}

// v93: the "Wi-Fi & facilities" tab is gone (the Starlink line sits under the Wi-Fi QR code on the home screen, the
// library and computer/printer line moved to Reception, which also mentions rentals, day trips and sightseeing).
// Saved copies of the untouched old texts follow; texts the hotel edited stay as they are.
const retired: Record<string, Partial<Record<TvLanguage, string>>> = {
  wifi: {
    en: "Hotel Corali provides **high-speed internet access up to 350 Mbps with Starlink**.\nWi-Fi is available throughout the hotel.\n- Network: **{wifi}**\n- Password: **{password}**\nGuests may also use our lending library and computer/printer facilities.",
    el: "Το Hotel Corali προσφέρει **γρήγορο internet έως 350 Mbps μέσω Starlink**.\nΤο Wi-Fi είναι διαθέσιμο σε όλο το ξενοδοχείο.\n- Δίκτυο: **{wifi}**\n- Κωδικός: **{password}**\nΜπορείτε επίσης να χρησιμοποιήσετε τη δανειστική μας βιβλιοθήκη και τον υπολογιστή/εκτυπωτή.",
  },
  reception: {
    en: "Reception is open daily: **07:30 – 21:00**\nPlease do not hesitate to contact us if you need assistance or experience any problem during your stay. We will be happy to help.",
    el: "Η ρεσεψιόν είναι ανοιχτή καθημερινά: **07:30 – 21:00**\nΜη διστάσετε να επικοινωνήσετε μαζί μας αν χρειάζεστε βοήθεια ή αντιμετωπίσετε οποιοδήποτε πρόβλημα κατά τη διαμονή σας. Θα χαρούμε να βοηθήσουμε.",
  },
};
// 15/12/2026 (owner): the TV speaks the guest's language. A saved section whose English text is still the default one
// gets the default French / German / Italian / Spanish text for any of those languages it lacks (title and body
// separately); a text the hotel wrote itself is never replaced. Greek is never filled (el/en are the hotel's anchors).
// Review: once the hotel changes the English, a translation that is still the untouched default no longer says the
// same thing — it is dropped, so those guests read the hotel's new English instead of a stale default.
// (A translation the hotel deletes while the English is still the default comes back with the default text; an English
// the hotel clears also drops the untouched default translations. The PMS editor says so — «tv.infoHelp».)
const translated: TvLanguage[] = ["fr", "de", "it", "es"];
function addTranslations(section: TvInfoSection): TvInfoSection {
  const now = defaultInfoSections.find((d) => d.key === section.key);
  if (!now) return section;
  const fill = (saved: Localized, def: Localized): Localized => {
    if (!def.en) return saved;
    const out = { ...saved };
    for (const l of translated) {
      if (saved.en === def.en) { if (!out[l] && def[l]) out[l] = def[l]; }
      else if (out[l] && out[l] === def[l]) delete out[l];
    }
    return out;
  };
  return { ...section, title: fill(section.title, now.title), body: fill(section.body, now.body) };
}

const untouched = (section: TvInfoSection) => {
  const old = retired[section.key];
  return Boolean(old) && Object.keys(section.body).length > 0 && (Object.entries(section.body) as [TvLanguage, string][]).every(([l, t]) => old![l] === t);
};

/** Sections from storage or the PMS form (defaults when never saved; an empty list stays empty). */
export function normalizeInfoSections(raw: unknown): TvInfoSection[] {
  if (!Array.isArray(raw)) return defaultInfoSections.map((s) => ({ ...s, title: { ...s.title }, body: { ...s.body } }));
  const seen = new Set<string>();
  return raw.slice(0, MAX_INFO_SECTIONS).flatMap((r, i) => {
    if (!r || typeof r !== "object") return [];
    const x = r as Record<string, unknown>;
    let key = clip(x.key, 30).replace(/[^a-z0-9_-]/gi, "") || `s${i + 1}`;
    while (seen.has(key)) key = `${key}_`;
    seen.add(key);
    const section = addTranslations(upgradeTitle(upgradeDefaults({ key, icon: clip(x.icon, 8) || "ℹ️", title: loc(x.title, 60), body: loc(x.body, 2500) })));
    if (!untouched(section)) return [section];
    const now = defaultInfoSections.find((d) => d.key === key);
    return now ? [{ ...section, title: { ...now.title }, body: { ...now.body } }] : [];
  });
}

/** Fill {checkIn} {checkOut} {wifi} {password}; a missing value becomes "—". */
export function fillInfo(text: string, values: Record<"checkIn" | "checkOut" | "wifi" | "password", string>): string {
  return text.replace(/\{(checkIn|checkOut|wifi|password)\}/g, (_, k: keyof typeof values) => values[k] || "—");
}
