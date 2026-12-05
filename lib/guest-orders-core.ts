// Guest orders from "My booking" and online check-in (pure; unit tested): hotel services (extras), late check-out and
// room upgrades. The guest asks, reception confirms in the PMS, and only then is it charged to the guest folio.

export const orderKinds = ["extra", "late_checkout", "upgrade"] as const;
export type OrderKind = (typeof orderKinds)[number];
export type OrderStatus = "pending" | "confirmed" | "declined" | "cancelled";

/** Late check-out until 18:00 costs half of an average night (hotel policy, also on the TV information pages). */
export const LATE_CHECKOUT_UNTIL = "18:00";
export const LATE_CHECKOUT_PERCENT = 50;

export function extraQuantity(mode: string, nights: number, persons: number): number {
  return mode === "per_night" ? Math.max(1, nights) : mode === "per_person" ? Math.max(1, persons) : 1;
}

export function lateCheckoutCents(accommodationCents: number, nights: number): number {
  return Math.round((Math.max(0, accommodationCents) / Math.max(1, nights)) * LATE_CHECKOUT_PERCENT / 100);
}

/** What a guest may still order: services until departure day, late check-out until then, upgrades only before arrival. */
export function orderWindow(status: string, checkIn: string, checkOut: string, today: string): { extras: boolean; lateCheckout: boolean; upgrade: boolean } {
  const live = status === "confirmed" || status === "checked_in";
  return { extras: live && today <= checkOut, lateCheckout: live && today <= checkOut, upgrade: status === "confirmed" && today < checkIn };
}

type L = "el" | "en" | "fr" | "de" | "it" | "es";
type Texts = Record<"title" | "hint" | "recommended" | "services" | "lateTitle" | "lateText" | "upgradeTitle" | "upgradeText" | "order" | "date" | "time" | "note" | "send" | "cancel" | "sent" | "failed" | "yourOrders" | "pending" | "confirmed" | "declined" | "cancelledSt" | "perNight" | "perPerson" | "perStay" | "total" | "lateName" | "upgradeName" | "confirmedMsg" | "declinedMsg" | "none", string>;

export const orderTexts: Record<L, Texts> = {
  el: { title: "Κάντε τη διαμονή σας ακόμη καλύτερη", hint: "Ζητήστε το εδώ· η ρεσεψιόν επιβεβαιώνει και χρεώνεται στον λογαριασμό του δωματίου.", recommended: "Προτείνεται για εσάς", services: "Υπηρεσίες", lateTitle: "Αργό check-out", lateText: "Μείνετε στο δωμάτιο έως τις {until} την ημέρα αναχώρησης.", upgradeTitle: "Αναβάθμιση δωματίου", upgradeText: "Για όλη τη διαμονή σας", order: "Ζητήστε το", date: "Ημερομηνία", time: "Ώρα", note: "Σημείωση", send: "Αποστολή αιτήματος", cancel: "Άκυρο", sent: "Το αίτημα στάλθηκε. Θα το επιβεβαιώσουμε σύντομα.", failed: "Δεν ήταν δυνατό να σταλεί. Δοκιμάστε ξανά.", yourOrders: "Τα αιτήματά σας", pending: "Αναμονή επιβεβαίωσης", confirmed: "Επιβεβαιώθηκε", declined: "Δεν είναι διαθέσιμο", cancelledSt: "Ακυρώθηκε", perNight: "/ νύχτα", perPerson: "/ άτομο", perStay: "", total: "Σύνολο", lateName: "Αργό check-out έως {until}", upgradeName: "Αναβάθμιση σε {room}", confirmedMsg: "✓ Επιβεβαιώθηκε: {item}. Το ποσό {amount} προστέθηκε στον λογαριασμό σας.", declinedMsg: "Λυπούμαστε, το «{item}» δεν είναι διαθέσιμο.{reason}", none: "Δεν υπάρχουν διαθέσιμες προσφορές για αυτή την κράτηση." },
  en: { title: "Make your stay even better", hint: "Ask here; reception confirms and it is charged to your room account.", recommended: "Recommended for you", services: "Services", lateTitle: "Late check-out", lateText: "Keep your room until {until} on your departure day.", upgradeTitle: "Room upgrade", upgradeText: "For your whole stay", order: "Request", date: "Date", time: "Time", note: "Note", send: "Send request", cancel: "Cancel", sent: "Request sent. We will confirm it shortly.", failed: "Could not send it. Please try again.", yourOrders: "Your requests", pending: "Waiting for confirmation", confirmed: "Confirmed", declined: "Not available", cancelledSt: "Cancelled", perNight: "/ night", perPerson: "/ person", perStay: "", total: "Total", lateName: "Late check-out until {until}", upgradeName: "Upgrade to {room}", confirmedMsg: "✓ Confirmed: {item}. {amount} has been added to your account.", declinedMsg: "Sorry, “{item}” is not available.{reason}", none: "There are no offers for this booking." },
  fr: { title: "Rendez votre séjour encore meilleur", hint: "Demandez ici ; la réception confirme et c'est ajouté à votre note.", recommended: "Recommandé pour vous", services: "Services", lateTitle: "Départ tardif", lateText: "Gardez votre chambre jusqu'à {until} le jour du départ.", upgradeTitle: "Surclassement", upgradeText: "Pour tout votre séjour", order: "Demander", date: "Date", time: "Heure", note: "Remarque", send: "Envoyer la demande", cancel: "Annuler", sent: "Demande envoyée. Nous la confirmerons rapidement.", failed: "Envoi impossible. Veuillez réessayer.", yourOrders: "Vos demandes", pending: "En attente de confirmation", confirmed: "Confirmé", declined: "Non disponible", cancelledSt: "Annulé", perNight: "/ nuit", perPerson: "/ personne", perStay: "", total: "Total", lateName: "Départ tardif jusqu'à {until}", upgradeName: "Surclassement en {room}", confirmedMsg: "✓ Confirmé : {item}. {amount} a été ajouté à votre note.", declinedMsg: "Désolés, « {item} » n'est pas disponible.{reason}", none: "Aucune offre pour cette réservation." },
  de: { title: "Machen Sie Ihren Aufenthalt noch schöner", hint: "Hier anfragen; die Rezeption bestätigt und es wird Ihrer Zimmerrechnung belastet.", recommended: "Für Sie empfohlen", services: "Services", lateTitle: "Später Check-out", lateText: "Behalten Sie Ihr Zimmer am Abreisetag bis {until} Uhr.", upgradeTitle: "Zimmer-Upgrade", upgradeText: "Für Ihren gesamten Aufenthalt", order: "Anfragen", date: "Datum", time: "Uhrzeit", note: "Hinweis", send: "Anfrage senden", cancel: "Abbrechen", sent: "Anfrage gesendet. Wir bestätigen sie in Kürze.", failed: "Senden nicht möglich. Bitte erneut versuchen.", yourOrders: "Ihre Anfragen", pending: "Wartet auf Bestätigung", confirmed: "Bestätigt", declined: "Nicht verfügbar", cancelledSt: "Storniert", perNight: "/ Nacht", perPerson: "/ Person", perStay: "", total: "Gesamt", lateName: "Später Check-out bis {until} Uhr", upgradeName: "Upgrade auf {room}", confirmedMsg: "✓ Bestätigt: {item}. {amount} wurde Ihrer Rechnung hinzugefügt.", declinedMsg: "Leider ist „{item}“ nicht verfügbar.{reason}", none: "Für diese Buchung gibt es keine Angebote." },
  it: { title: "Rendete il soggiorno ancora migliore", hint: "Richiedete qui; la reception conferma e viene addebitato sul conto della camera.", recommended: "Consigliato per voi", services: "Servizi", lateTitle: "Check-out posticipato", lateText: "Tenete la camera fino alle {until} il giorno della partenza.", upgradeTitle: "Upgrade della camera", upgradeText: "Per tutto il soggiorno", order: "Richiedi", date: "Data", time: "Ora", note: "Nota", send: "Invia richiesta", cancel: "Annulla", sent: "Richiesta inviata. La confermeremo a breve.", failed: "Invio non riuscito. Riprovate.", yourOrders: "Le vostre richieste", pending: "In attesa di conferma", confirmed: "Confermato", declined: "Non disponibile", cancelledSt: "Annullato", perNight: "/ notte", perPerson: "/ persona", perStay: "", total: "Totale", lateName: "Check-out posticipato fino alle {until}", upgradeName: "Upgrade a {room}", confirmedMsg: "✓ Confermato: {item}. {amount} è stato aggiunto al vostro conto.", declinedMsg: "Spiacenti, «{item}» non è disponibile.{reason}", none: "Nessuna offerta per questa prenotazione." },
  es: { title: "Haga su estancia aún mejor", hint: "Pídalo aquí; recepción lo confirma y se carga a la cuenta de la habitación.", recommended: "Recomendado para usted", services: "Servicios", lateTitle: "Salida tardía", lateText: "Conserve la habitación hasta las {until} el día de salida.", upgradeTitle: "Mejora de habitación", upgradeText: "Para toda su estancia", order: "Solicitar", date: "Fecha", time: "Hora", note: "Nota", send: "Enviar solicitud", cancel: "Cancelar", sent: "Solicitud enviada. La confirmaremos en breve.", failed: "No se pudo enviar. Inténtelo de nuevo.", yourOrders: "Sus solicitudes", pending: "Pendiente de confirmación", confirmed: "Confirmado", declined: "No disponible", cancelledSt: "Cancelado", perNight: "/ noche", perPerson: "/ persona", perStay: "", total: "Total", lateName: "Salida tardía hasta las {until}", upgradeName: "Mejora a {room}", confirmedMsg: "✓ Confirmado: {item}. Se han añadido {amount} a su cuenta.", declinedMsg: "Lo sentimos, «{item}» no está disponible.{reason}", none: "No hay ofertas para esta reserva." },
};

/**
 * D-15 (commercial 2027): the late check-out is checked again when reception confirms it — a guest may have been put in
 * the room for the departure day after the request was made. Same per-room lock as the OTA import and room moves.
 */
export async function assertLateCheckoutFree(c: { query: (sql: string, params?: unknown[]) => Promise<{ rowCount: number | null }> }, ownerId: string, b: Record<string, unknown>): Promise<void> {
  if (!b.room_id) throw Error("NO_ROOM");
  await c.query("SELECT pg_advisory_xact_lock($1)", [Number(b.room_id)]);
  const next = await c.query(`SELECT 1 FROM bookings WHERE owner_id=$1 AND room_id=$2 AND id<>$4 AND status NOT IN ('cancelled','no_show','checked_out') AND check_in<=$3 AND check_out>$3 LIMIT 1`, [ownerId, b.room_id, b.check_out, b.id]);
  if (next.rowCount) throw Error("NEXT_ARRIVAL");
  // Review W0 #6a: a guest paying at Stripe right now for this room, arriving on the departure day, also blocks it.
  const held = await c.query(`SELECT 1 FROM booking_sessions WHERE owner_id=$1 AND status='payment_pending' AND recovery_due_at>$4 AND check_in<=$3 AND check_out>$3 AND room_allocations::jsonb @> jsonb_build_array($2::bigint) LIMIT 1`, [ownerId, Number(b.room_id), b.check_out, Date.now()]);
  if (held.rowCount) throw Error("NEXT_ARRIVAL");
}
