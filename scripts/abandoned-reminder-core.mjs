// Owner 26/12/2026 («οταν καποιος δεν πληρωνει τη κρατηση, η υπαρχει προβλημα με τη πληρωμη να του στελνεται μια
// υπενθυμιση στο email μετα απο 10 λεπτα»): an online booking left unpaid (the Stripe page still open, left, expired, or
// the card declined) gets ONE e-mail N minutes after it started (PMS → Ειδοποιήσεις ξενοδοχείου: on/off, minutes,
// default 10), in the guest's language and the confirmation's design: «Your booking is not complete — the room is held
// for you until HH:MM», dates, room, amount and «Complete payment» — the same Stripe page while it is open, otherwise
// the booking form with the same search (availability and price are checked again there).
// Never when it was paid (also a paid page whose webhook is late), the booking was made, or the same e-mail booked —
// or started again — the same dates; never twice for a session (the claim row's unique key), also with two cron runs
// at the same moment. The hotel gets «Μη ολοκληρωμένη online κράτηση». Run by the message cron every minute.
import { renderConfirmationEmail } from "./confirmation-email-core.mjs";
import { loadNoticeSettings, queueHotelAlert } from "./hotel-alert-core.mjs";

export const ABANDONED_TEXT = {
  el: { subject: "Η κράτησή σας δεν ολοκληρώθηκε", title: "Η κράτησή σας δεν ολοκληρώθηκε", held: "Το δωμάτιο κρατιέται για εσάς έως τις {time}. Ολοκληρώστε την πληρωμή για να επιβεβαιωθεί η κράτηση.", again: "Η πληρωμή δεν ολοκληρώθηκε και η κράτηση δεν επιβεβαιώθηκε. Πατήστε το κουμπί: θα ελέγξουμε ξανά διαθεσιμότητα και τιμή και θα ολοκληρώσετε την κράτηση σε λίγα λεπτά.", button: "Ολοκλήρωση πληρωμής", total: "Σύνολο", payNow: "Πληρωμή τώρα", subjectHeld: "Η κράτησή σας δεν ολοκληρώθηκε — το δωμάτιο κρατιέται για εσάς έως τις {time}" },
  en: { subject: "Your booking is not complete", title: "Your booking is not complete", held: "The room is held for you until {time}. Complete the payment to confirm your booking.", again: "The payment was not completed and the booking is not confirmed. Press the button: we will check availability and price again and you can finish your booking in a few minutes.", button: "Complete payment", total: "Total", payNow: "Pay now", subjectHeld: "Your booking is not complete — the room is held for you until {time}" },
  fr: { subject: "Votre réservation n'est pas finalisée", title: "Votre réservation n'est pas finalisée", held: "La chambre vous est réservée jusqu'à {time}. Finalisez le paiement pour confirmer votre réservation.", again: "Le paiement n'a pas abouti et la réservation n'est pas confirmée. Appuyez sur le bouton : nous vérifierons à nouveau la disponibilité et le prix, et vous finaliserez votre réservation en quelques minutes.", button: "Finaliser le paiement", total: "Total", payNow: "À payer maintenant", subjectHeld: "Votre réservation n'est pas finalisée — la chambre vous est réservée jusqu'à {time}" },
  de: { subject: "Ihre Buchung ist nicht abgeschlossen", title: "Ihre Buchung ist nicht abgeschlossen", held: "Das Zimmer ist bis {time} Uhr für Sie reserviert. Schließen Sie die Zahlung ab, um Ihre Buchung zu bestätigen.", again: "Die Zahlung wurde nicht abgeschlossen und die Buchung ist nicht bestätigt. Drücken Sie die Schaltfläche: Wir prüfen Verfügbarkeit und Preis erneut und Sie schließen Ihre Buchung in wenigen Minuten ab.", button: "Zahlung abschließen", total: "Gesamt", payNow: "Jetzt zu zahlen", subjectHeld: "Ihre Buchung ist nicht abgeschlossen — das Zimmer ist bis {time} Uhr für Sie reserviert" },
  it: { subject: "La tua prenotazione non è completata", title: "La tua prenotazione non è completata", held: "La camera è riservata per te fino alle {time}. Completa il pagamento per confermare la prenotazione.", again: "Il pagamento non è stato completato e la prenotazione non è confermata. Premi il pulsante: verificheremo di nuovo disponibilità e prezzo e completerai la prenotazione in pochi minuti.", button: "Completa il pagamento", total: "Totale", payNow: "Da pagare ora", subjectHeld: "La tua prenotazione non è completata — la camera è riservata per te fino alle {time}" },
  es: { subject: "Su reserva no se ha completado", title: "Su reserva no se ha completado", held: "La habitación está reservada para usted hasta las {time}. Complete el pago para confirmar su reserva.", again: "El pago no se completó y la reserva no está confirmada. Pulse el botón: comprobaremos de nuevo la disponibilidad y el precio y podrá terminar su reserva en pocos minutos.", button: "Completar el pago", total: "Total", payNow: "A pagar ahora", subjectHeld: "Su reserva no se ha completado — la habitación está reservada para usted hasta las {time}" },
};
const LANGS = ["el", "en", "fr", "de", "it", "es"];
const locales = { el: "el-GR", en: "en-GB", fr: "fr-FR", de: "de-DE", it: "it-IT", es: "es-ES" };
/** Sessions that may get the reminder: not paid, not booked (payment_creation_failed: no page was ever shown). */
export const ABANDONED_STATUSES = ["payment_pending", "payment_failed", "payment_cancelled", "expired"];
const LIVE_BOOKING = ["confirmed", "checked_in", "checked_out"];
const DAY = 86400_000, WINDOW_MS = 60 * 60_000;
const parse = (v, f) => { try { return JSON.parse(String(v ?? "")) ?? f; } catch { return f; } };
export const athensTime = (ms) => new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Athens", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(Number(ms)));

/** The booking form with the same search: it checks availability and price again (PRICE_CHANGED rule there). */
export function rebookUrl(origin, s, lang) {
  const q = new URLSearchParams({ checkIn: String(s.check_in), checkOut: String(s.check_out), adults: String(Number(s.guests) || 1), children: String(Number(s.children) || 0), rooms: String(Number(s.rooms_count) || 1), lang });
  return `${String(origin || "").replace(/\/$/, "")}/book?${q}`;
}

async function roomNames(pool, owner, s, lang) {
  const ids = (parse(s.room_allocations, []) || []).map(Number).filter((x) => Number.isInteger(x) && x > 0);
  if (!ids.length) return s.room_key ? [String(s.room_key)] : [];
  const rows = (await pool.query(`SELECT r.id,r.room_type,c.name_el,c.name_en,c.name_translations_json FROM rooms r LEFT JOIN room_categories c ON c.owner_id=r.owner_id AND c.id=r.category_id WHERE r.owner_id=$1 AND r.id = ANY($2::bigint[])`, [owner, ids])).rows;
  return rows.map((r) => { const own = parse(r.name_translations_json, {})?.[lang]; return String((typeof own === "string" && own.trim()) || (lang === "el" ? r.name_el || r.name_en : r.name_en || r.name_el) || r.room_type || s.room_key || ""); }).filter(Boolean);
}

/** Why this session must NOT get the reminder (null = send). Read just before sending, after the claim. */
export async function abandonedSkipReason(pool, owner, s, now) {
  if (s.fulfilled_booking_id) return "booked";
  if (!ABANDONED_STATUSES.includes(String(s.status))) return `status_${s.status}`;
  if (!String(s.guest_email ?? "").includes("@")) return "no_email";
  const email = String(s.guest_email).trim().toLowerCase();
  if ((await pool.query(`SELECT 1 FROM bookings WHERE owner_id=$1 AND lower(trim(guest_email))=$2 AND check_in=$3 AND check_out=$4 AND status = ANY($5::text[]) LIMIT 1`, [owner, email, s.check_in, s.check_out, LIVE_BOOKING])).rowCount) return "booked_same_dates";
  if ((await pool.query(`SELECT 1 FROM booking_sessions WHERE owner_id=$1 AND id<>$2 AND lower(trim(guest_email))=$3 AND check_in=$4 AND check_out=$5 AND created_at>=$6 AND (status IN ('completed','paid_no_room') OR fulfilled_booking_id IS NOT NULL OR (status='payment_pending' AND recovery_due_at>$7)) LIMIT 1`, [owner, s.id, email, s.check_in, s.check_out, Number(s.created_at), now])).rowCount) return "started_again";
  if ((await pool.query(`SELECT 1 FROM abandoned_reminders WHERE owner_id=$1 AND session_id<>$2 AND guest_email=$3 AND check_in=$4 AND check_out=$5 AND status='sent' AND created_at>$6 LIMIT 1`, [owner, s.id, email, s.check_in, s.check_out, now - DAY])).rowCount) return "already_reminded";
  return null;
}

/**
 * One pass (the message cron, every minute). `readCheckout(id)` → { status, payment_status, url, expires_at } of the
 * Stripe page or null (unknown); throws when Stripe cannot be asked (the session is tried again next minute).
 * `sendEmail(to, subject, text, html)`. Returns counts.
 */
export async function runAbandonedReminders({ pool, owner, now = Date.now(), readCheckout = async () => null, sendEmail, bookingOrigin = "", brand = {}, logoUrl = "", log = console }) {
  const out = { sent: 0, skipped: 0, failed: 0, retry: 0 };
  const settings = await loadNoticeSettings(pool, owner);
  if (!settings.abandonedEnabled) return out;
  const delay = settings.abandonedMinutes * 60_000;
  // review 26/12/2026: only sessions started within the delay + 60′ — switching the reminder on (or a first deploy) never
  // e-mails every unpaid session of the last day at once; a cron pause of up to an hour is still caught up
  const due = (await pool.query(
    `SELECT s.* FROM booking_sessions s WHERE s.owner_id=$1 AND s.fulfilled_booking_id IS NULL AND s.status = ANY($2::text[]) AND s.created_at<=$3 AND s.created_at>=$4 AND s.guest_email<>''
       AND NOT EXISTS (SELECT 1 FROM abandoned_reminders a WHERE a.owner_id=s.owner_id AND a.session_id=s.id) ORDER BY s.id LIMIT 20`,
    [owner, ABANDONED_STATUSES, now - delay, now - delay - WINDOW_MS])).rows;
  for (const candidate of due) {
    // the claim: one row per session — a second run at the same moment gets nothing back and leaves it
    const claim = await pool.query(`INSERT INTO abandoned_reminders(owner_id,session_id,guest_email,check_in,check_out,status,created_at,updated_at) VALUES($1,$2,$3,$4,$5,'processing',$6,$6) ON CONFLICT (owner_id,session_id) DO NOTHING RETURNING id`,
      [owner, candidate.id, String(candidate.guest_email).trim().toLowerCase(), candidate.check_in, candidate.check_out, now]);
    if (!claim.rows[0]) continue;
    const claimId = Number(claim.rows[0].id);
    const finish = (status, reason, extra = {}) => pool.query(`UPDATE abandoned_reminders SET status=$3,reason=$4,last_error=$5,provider_reference=$6,updated_at=$7 WHERE owner_id=$1 AND id=$2`, [owner, claimId, status, reason, extra.error ?? null, extra.reference ?? null, Date.now()]);
    try {
      const s = (await pool.query(`SELECT * FROM booking_sessions WHERE owner_id=$1 AND id=$2`, [owner, candidate.id])).rows[0];
      const skip = s ? await abandonedSkipReason(pool, owner, s, now) : "gone";
      if (skip) { await finish("skipped", skip); out.skipped++; continue; }
      let page = null;
      if (s.provider_session_id) {
        try { page = await readCheckout(String(s.provider_session_id)); }
        catch (e) { await pool.query(`DELETE FROM abandoned_reminders WHERE owner_id=$1 AND id=$2`, [owner, claimId]); out.retry++; log.error?.("abandoned reminder: Stripe not read", s.id, e instanceof Error ? e.message : e); continue; }
      }
      if (page && (page.status === "complete" || page.payment_status === "paid" || page.payment_status === "no_payment_required")) { await finish("skipped", "paid"); out.skipped++; continue; }
      const lang = LANGS.includes(String(s.language)) ? String(s.language) : "en", t = ABANDONED_TEXT[lang];
      const pageOpen = Boolean(page && page.status === "open" && typeof page.url === "string" && page.url.startsWith("https://"));
      const holdUntil = String(s.status) === "payment_pending" && Number(s.recovery_due_at) > now ? Math.min(Number(s.recovery_due_at), page?.expires_at ? Number(page.expires_at) * 1000 : Infinity) : 0;
      const held = pageOpen && holdUntil > now;
      const href = held ? page.url : rebookUrl(bookingOrigin, s, lang);
      const time = held ? athensTime(holdUntil) : "";
      const money = (c) => new Intl.NumberFormat(locales[lang], { style: "currency", currency: "EUR" }).format(Number(c || 0) / 100);
      const total = Number(s.total_cents ?? 0), payNow = Number(s.payable_cents ?? total);
      const subject = held ? t.subjectHeld.replace("{time}", time) : t.subject;
      const body = held ? t.held.replace("{time}", time) : t.again;
      const facts = { fullName: `${s.guest_first_name ?? ""}`, checkIn: String(s.check_in), checkOut: String(s.check_out), adults: Number(s.guests ?? 0), children: Number(s.children ?? 0), roomTypes: await roomNames(pool, owner, s, lang).catch(() => []) };
      const extraRows = [{ key: "total", label: t.total, value: money(total) }, ...(payNow > 0 && payNow !== total ? [{ key: "paynow", label: t.payNow, value: money(payNow) }] : [])];
      const html = renderConfirmationEmail({ subject, lang, brand, logoUrl, facts, variant: "pending", texts: { title: t.title, body }, primary: { href, label: t.button }, extraRows });
      const text = `${t.title}\n\n${body}\n\n${t.total}: ${money(total)}\n\n${t.button}: ${href}`;
      // the hotel is told after the guest's e-mail, in words that match what happened (review 26/12/2026: never
      // «reminder sent» before it was)
      const hotelAlert = (sentOk) => queueHotelAlert(pool, owner, { event: "abandoned_booking", sessionId: Number(s.id), source: "online", actorLabel: `${s.guest_first_name ?? ""} ${s.guest_last_name ?? ""}`.trim(), details: { reason: `Κατάσταση: ${s.status}${held ? ` · το δωμάτιο κρατιέται έως ${time}` : " · η προσωρινή κράτηση έληξε"} · ${sentOk ? "στάλθηκε υπενθύμιση στον επισκέπτη" : "η υπενθύμιση στον επισκέπτη ΔΕΝ στάλθηκε (σφάλμα e-mail)"}` } }, { log, inTransaction: false });
      // (accepted: a crash between the send and finish() leaves the claim «processing» — the guest is never e-mailed twice)
      let reference;
      try { reference = await sendEmail(String(s.guest_email).trim(), subject, text, html); }
      catch (e) { await finish("failed", "send", { error: (e instanceof Error ? e.message : String(e)).slice(0, 300) }); out.failed++; await hotelAlert(false); continue; }
      await finish("sent", held ? "page_open" : "rebook", { reference: reference ? String(reference).slice(0, 200) : null }); out.sent++;
      await hotelAlert(true);
    } catch (e) {
      await finish("failed", "error", { error: (e instanceof Error ? e.message : String(e)).slice(0, 300) }).catch(() => {});
      out.failed++;
      log.error?.("abandoned reminder failed", candidate.id, e instanceof Error ? e.message : e);
    }
  }
  return out;
}
