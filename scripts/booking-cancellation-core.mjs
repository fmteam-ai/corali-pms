// Owner 02/01/2027 — mandatory rules when a booking is cancelled (a no-show is treated the same: a stay that will not
// happen), whatever way it got cancelled (PMS, the guest on «Η κράτησή μου», an OTA, the unpaid-balance cron):
//   1. online check-in off            — the check-in link / form refuses it (bookingActive, at the point of use)
//   2. old links refused              — a link or a form opened before the cancellation gets «This booking has been cancelled»
//   3. arrival reminders stopped      — every scheduled message is checked at send time (automation-core eligible) and
//                                       the waiting ones are marked skipped here (revokeStayArtefacts)
//   4. services / offers / QR off     — the guest-app routes refuse a cancelled stay; cards, pending orders, queued Wi-Fi off
//   5. cancellation, payments, charge and refunds shown — summarizeCancellation / cancellationRows («Η κράτησή μου»)
//   6. history kept                   — nothing is deleted; the cancellation is recorded with who / when / where / why
// The check is enforced where each artefact is USED (so no cancel path can be missed); the central cleanup below runs
// in every cancel path too (scripts/booking-change-core afterBookingCancel, the PMS no-show). Shared by Next.js and the
// cron scripts (.mjs, no aliases).

/** Statuses of a booking that will not happen: nothing guest-facing of the stay works any more. */
export const INACTIVE_BOOKING_STATUSES = ["cancelled", "no_show"];
/** Whether the stay is still on (confirmed, checked in, checked out…): false for cancelled / no-show. */
export const bookingActive = (status) => !INACTIVE_BOOKING_STATUSES.includes(String(status ?? ""));
/** The error code every guest-facing route answers for a cancelled stay. */
export const BOOKING_CANCELLED = "BOOKING_CANCELLED";

export const CANCELLED_TEXT = {
  el: "Η κράτηση έχει ακυρωθεί.",
  en: "This booking has been cancelled.",
  fr: "Cette réservation a été annulée.",
  de: "Diese Buchung wurde storniert.",
  it: "Questa prenotazione è stata cancellata.",
  es: "Esta reserva ha sido cancelada.",
};
const LANGS = ["el", "en", "fr", "de", "it", "es"];
const langOf = (lang) => (LANGS.includes(String(lang ?? "").slice(0, 2)) ? String(lang).slice(0, 2) : "en");
/** «This booking has been cancelled.» in the guest's language (English for an unknown one). */
export const cancelledText = (lang) => CANCELLED_TEXT[langOf(lang)];
/** The JSON body of a refusal for a cancelled stay (HTTP 410). */
export const cancelledBody = (lang) => ({ ok: false, error: BOOKING_CANCELLED, message: cancelledText(lang) });

export const CANCELLATION_TEXT = {
  el: { cancelled: "Ακύρωση", noShow: "Μη εμφάνιση", by: { guest: "από εσάς (Η κράτησή μου)", hotel: "από το ξενοδοχείο", ota: "μέσω {channel}", system: "αυτόματα (ανεξόφλητο υπόλοιπο)" }, paid: "Πληρώθηκε", refund: "Επιστροφή", refundDue: "Επιστροφή σε εκκρεμότητα", succeeded: "ολοκληρώθηκε", pending: "σε επεξεργασία", charge: "Χρέωση ακύρωσης", cardFee: "Χρέωση επεξεργασίας κάρτας (δεν επιστρέφεται)", balance: "Υπόλοιπο" },
  en: { cancelled: "Cancelled", noShow: "No-show", by: { guest: "by you (My booking)", hotel: "by the hotel", ota: "via {channel}", system: "automatically (unpaid balance)" }, paid: "Paid", refund: "Refund", refundDue: "Refund pending", succeeded: "completed", pending: "processing", charge: "Cancellation charge", cardFee: "Card processing fee (non-refundable)", balance: "Balance" },
  fr: { cancelled: "Annulée", noShow: "Non-présentation", by: { guest: "par vous (Ma réservation)", hotel: "par l'hôtel", ota: "via {channel}", system: "automatiquement (solde impayé)" }, paid: "Payé", refund: "Remboursement", refundDue: "Remboursement en attente", succeeded: "effectué", pending: "en cours", charge: "Frais d'annulation", cardFee: "Frais de traitement de la carte (non remboursables)", balance: "Solde" },
  de: { cancelled: "Storniert", noShow: "Nichterscheinen", by: { guest: "von Ihnen (Meine Buchung)", hotel: "vom Hotel", ota: "über {channel}", system: "automatisch (offener Restbetrag)" }, paid: "Bezahlt", refund: "Erstattung", refundDue: "Erstattung ausstehend", succeeded: "abgeschlossen", pending: "in Bearbeitung", charge: "Stornogebühr", cardFee: "Kartenbearbeitungsgebühr (nicht erstattungsfähig)", balance: "Restbetrag" },
  it: { cancelled: "Cancellata", noShow: "Mancata presentazione", by: { guest: "da te (La mia prenotazione)", hotel: "dall'hotel", ota: "tramite {channel}", system: "automaticamente (saldo non pagato)" }, paid: "Pagato", refund: "Rimborso", refundDue: "Rimborso in attesa", succeeded: "completato", pending: "in elaborazione", charge: "Penale di cancellazione", cardFee: "Commissione di elaborazione carta (non rimborsabile)", balance: "Saldo" },
  es: { cancelled: "Cancelada", noShow: "No presentado", by: { guest: "por usted (Mi reserva)", hotel: "por el hotel", ota: "a través de {channel}", system: "automáticamente (saldo impagado)" }, paid: "Pagado", refund: "Reembolso", refundDue: "Reembolso pendiente", succeeded: "completado", pending: "en proceso", charge: "Cargo por cancelación", cardFee: "Comisión de procesamiento de la tarjeta (no reembolsable)", balance: "Saldo" },
};

/** Who / where cancelled it, from the history row the cancel path wrote (reservation_audit action). */
export function cancellationSource(action, after) {
  const a = String(action ?? "");
  let recorded = "";
  try { recorded = String((typeof after === "string" ? JSON.parse(after) : after)?.cancellation?.source ?? ""); } catch { recorded = ""; }
  if (a === "no_show") return "no_show";
  if (a === "guest_cancel") return "guest";
  if (a === "ota_cancel" || recorded === "ota") return "ota";
  if (a === "auto_cancel_unpaid" || recorded === "system") return "system";
  if (a === "cancel") return "hotel";
  return null;
}
/** The reservation_audit actions that end a stay (every cancel path writes one of them). */
export const CANCEL_ACTIONS = ["cancel", "no_show", "guest_cancel", "ota_cancel", "auto_cancel_unpaid"];

const cents = (v) => Math.trunc(Number(v) || 0);
const PENDING_REFUND = ["pending", "requires_action"];
const FAILED_REFUND = ["failed", "canceled"];

/**
 * What a cancelled / no-show stay shows the guest (pure): the cancellation (date, who), what was paid, each refund
 * (amount, date, completed / processing), a refund still owed under the policy, what was kept — the card processing
 * fee (owner rule: never refunded) and any cancellation charge — and the final balance, always 0 (owner 27/12/2026: a
 * cancelled / no-show stay owes nothing). `entries`: the folio (payments negative, refunds positive, as folio_entries),
 * each refund optionally with the Stripe status of its refund (`refund_status`). `dueCents`: refund still owed
 * (lib/refund-due refundDueView). `cardFeeCents`: the card fee charged on the booking. Null for a live booking.
 */
export function summarizeCancellation({ status, cancelledAt = null, source = null, channel = null, entries = [], dueCents = 0, cardFeeCents = 0 }) {
  if (bookingActive(status)) return null;
  let paid = 0;
  const refunds = [];
  for (const e of entries) {
    const type = String(e.entry_type ?? ""), amount = cents(e.amount_cents);
    if (type === "payment") paid += -amount;
    // a refund Stripe reported failed: its line and the line that cancels it are both left out (nothing came back)
    if (type === "refund" && amount > 0 && !FAILED_REFUND.includes(String(e.refund_status ?? ""))) refunds.push({ amountCents: amount, at: Number(e.created_at) || null, status: PENDING_REFUND.includes(String(e.refund_status ?? "")) ? "pending" : "succeeded" });
  }
  paid = Math.max(0, paid);
  const refunded = refunds.reduce((a, r) => a + r.amountCents, 0);
  const due = Math.max(0, Math.min(cents(dueCents), paid - refunded));
  const retained = Math.max(0, paid - refunded - due);
  const cardFeeKept = Math.min(Math.max(0, cents(cardFeeCents)), retained);
  return {
    status: String(status), cancelledAt: cancelledAt === null || cancelledAt === undefined || !Number(cancelledAt) ? null : Number(cancelledAt), source, channel: channel ? String(channel) : null,
    paidCents: paid, refunds, refundedCents: refunded, refundDueCents: due, retainedCents: retained, cardFeeKeptCents: cardFeeKept, cancellationChargeCents: retained - cardFeeKept, balanceCents: 0,
  };
}

const locales = { el: "el-GR", en: "en-GB", fr: "fr-FR", de: "de-DE", it: "it-IT", es: "es-ES" };
/** DD/MM/YYYY of a moment, hotel time (Europe/Athens). */
export const athensDay = (ms) => (Number(ms) ? new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Athens", day: "2-digit", month: "2-digit", year: "numeric" }).format(new Date(Number(ms))) : "");
const money = (c, lang) => new Intl.NumberFormat(locales[lang], { style: "currency", currency: "EUR" }).format(Number(c || 0) / 100);

/**
 * The summary as label / value rows (the same shape as booking-breakdown-core breakdownRows), in the guest's language:
 * «Ακύρωση · 02/01/2027 · από εσάς», Πληρώθηκε, each Επιστροφή (date · completed / processing) as a minus amount, a
 * refund still owed, the cancellation charge and the card fee kept, and Υπόλοιπο €0.00.
 */
export function cancellationRows(s, lang) {
  if (!s) return [];
  const L = langOf(lang), t = CANCELLATION_TEXT[L], m = (c) => money(c, L);
  const by = s.source && s.source !== "no_show" ? t.by[s.source]?.replace("{channel}", s.channel || "OTA") : "";
  const rows = [{ key: "cancelled", label: s.status === "no_show" ? t.noShow : t.cancelled, value: athensDay(s.cancelledAt) || "—", small: by || "", strong: true }];
  rows.push({ key: "paid", label: t.paid, value: m(s.paidCents) });
  for (const r of s.refunds) rows.push({ key: "refund", label: t.refund, value: `−${m(r.amountCents)}`, small: [athensDay(r.at), t[r.status]].filter(Boolean).join(" · "), green: r.status === "succeeded" });
  if (s.refundDueCents > 0) rows.push({ key: "refund_due", label: t.refundDue, value: `−${m(s.refundDueCents)}`, small: t.pending });
  if (s.cancellationChargeCents > 0) rows.push({ key: "charge", label: t.charge, value: m(s.cancellationChargeCents) });
  if (s.cardFeeKeptCents > 0) rows.push({ key: "card_fee", label: t.cardFee, value: m(s.cardFeeKeptCents) });
  rows.push({ key: "balance", label: t.balance, value: m(s.balanceCents), strong: true });
  return rows;
}

/**
 * The central cleanup of a cancelled / no-show stay, in the cancellation's own transaction (under a SAVEPOINT: a
 * failure never undoes the cancellation; none outside a transaction). Nothing is deleted — rows change status, so the
 * history stays: active online check-in links revoked; waiting scheduled messages skipped (the cancellation message
 * itself still goes); pending guest requests and partner orders cancelled; digital keys (QR / wallet cards) revoked; a
 * Wi-Fi password not yet created dropped (an active one is removed by the Wi-Fi cron, which does it on the controller).
 * Each artefact is also refused where it is used, so this is the tidy-up, not the only guard. Returns the counts.
 */
export async function revokeStayArtefacts(q, owner, bookingId, { now = Date.now(), log = console } = {}) {
  const id = Number(bookingId), out = {};
  const steps = [
    ["checkinLinks", `UPDATE checkin_access_tokens SET status='revoked' WHERE owner_id=$1 AND booking_id=$2 AND status='active' AND $3::bigint>0`],
    ["messages", `UPDATE message_deliveries SET status='skipped',last_error='${BOOKING_CANCELLED}',updated_at=$3 WHERE owner_id=$1 AND booking_id=$2 AND status IN ('pending','failed') AND event_key<>'cancellation'`],
    ["guestOrders", `UPDATE guest_orders SET status='cancelled',decline_reason='${BOOKING_CANCELLED}',handled_at=$3 WHERE owner_id=$1 AND booking_id=$2 AND status='pending'`],
    ["partnerOrders", `UPDATE partner_orders SET status='cancelled',updated_at=$3 WHERE owner_id=$1 AND booking_id=$2 AND status='placed'`],
    ["accessCards", `UPDATE access_cards SET status='revoked',revoked_at=$3,revoked_reason='booking cancelled',updated_at=$3 WHERE owner_id=$1 AND booking_id=$2 AND status='active'`],
    ["wifi", `UPDATE guest_wifi SET status='removed',removed_at=$3,error='' WHERE owner_id=$1 AND booking_id=$2 AND status='pending'`],
  ];
  for (const [key, sql] of steps) {
    let sp = false;
    try { await q.query("SAVEPOINT stay_revoke"); sp = true; } catch { sp = false; }
    try {
      const r = await q.query(sql, [owner, id, now]);
      out[key] = Number(r?.rowCount ?? 0);
      if (sp) await q.query("RELEASE SAVEPOINT stay_revoke");
    } catch (e) {
      if (sp) await q.query("ROLLBACK TO SAVEPOINT stay_revoke").catch(() => {});
      out[key] = 0;
      log.error?.(`stay revoke (${key}) failed`, e instanceof Error ? e.message : e);
    }
  }
  return out;
}
