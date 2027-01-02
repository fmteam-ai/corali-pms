// Owner 26/12/2026 (CR-2026-08FB960A: the confirmation e-mail did not show the extras or the total; finding T8: «Υπόλοιπο
// στο ξενοδοχείο» on a booking whose balance is charged to the saved card): the full price breakdown of a booking, read
// from its folio — so the numbers are exactly what was charged — for the confirmation e-mail, the thank-you page and
// «My booking»: accommodation, each extra by name × quantity = amount, mandatory fees (climate fee…), card fee,
// discounts, TOTAL, paid, and the balance with the right words:
//   auto  — «Balance — charged automatically to your card on DD/MM» (saved card, automatic collection as
//           scripts/run-balance-collection.mjs does it: stripe customer + payment method, policy window or the booking's days)
//   hotel — «Balance at the hotel» only when it really is paid on arrival (booking's balance_charge_days = -1, or the
//           hotel has no automatic collection)
//   due   — «Balance» (collection by payment link)
//   none  — fully paid: no balance line.
// Pure formatting + one read-only loader; shared by Next.js (lib/*.ts) and the cron (.mjs).

export const BREAKDOWN_TEXT = {
  el: { title: "Ανάλυση τιμής", accommodation: "Διαμονή", extras: "Πρόσθετες υπηρεσίες", cardFee: "Χρέωση επεξεργασίας κάρτας", discount: "Έκπτωση", total: "Σύνολο", paid: "Πληρώθηκε", balanceAuto: "Υπόλοιπο — αυτόματη χρέωση στην κάρτα στις {date}", balanceHotel: "Υπόλοιπο στο ξενοδοχείο", balanceDue: "Υπόλοιπο", nights: "νύχτες" },
  en: { title: "Price breakdown", accommodation: "Accommodation", extras: "Extras", cardFee: "Card processing fee", discount: "Discount", total: "Total", paid: "Paid", balanceAuto: "Balance — charged automatically to your card on {date}", balanceHotel: "Balance at the hotel", balanceDue: "Balance", nights: "nights" },
  fr: { title: "Détail du prix", accommodation: "Hébergement", extras: "Services supplémentaires", cardFee: "Frais de traitement de la carte", discount: "Remise", total: "Total", paid: "Payé", balanceAuto: "Solde — débité automatiquement sur votre carte le {date}", balanceHotel: "Solde à l'hôtel", balanceDue: "Solde", nights: "nuits" },
  de: { title: "Preisaufstellung", accommodation: "Unterkunft", extras: "Zusatzleistungen", cardFee: "Kartenbearbeitungsgebühr", discount: "Rabatt", total: "Gesamt", paid: "Bezahlt", balanceAuto: "Restbetrag — wird am {date} automatisch von Ihrer Karte abgebucht", balanceHotel: "Restbetrag im Hotel", balanceDue: "Restbetrag", nights: "Nächte" },
  it: { title: "Dettaglio del prezzo", accommodation: "Soggiorno", extras: "Servizi extra", cardFee: "Commissione di elaborazione carta", discount: "Sconto", total: "Totale", paid: "Pagato", balanceAuto: "Saldo — addebitato automaticamente sulla tua carta il {date}", balanceHotel: "Saldo in hotel", balanceDue: "Saldo", nights: "notti" },
  es: { title: "Desglose del precio", accommodation: "Alojamiento", extras: "Servicios adicionales", cardFee: "Comisión de procesamiento de la tarjeta", discount: "Descuento", total: "Total", paid: "Pagado", balanceAuto: "Saldo — se cargará automáticamente en su tarjeta el {date}", balanceHotel: "Saldo en el hotel", balanceDue: "Saldo", nights: "noches" },
};
const LANGS = ["el", "en", "fr", "de", "it", "es"];
const locales = { el: "el-GR", en: "en-GB", fr: "fr-FR", de: "de-DE", it: "it-IT", es: "es-ES" };
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const CARD_FEE = /card processing fee|επεξεργασίας κάρτας/i;
const ONLINE_EXTRAS = "Πρόσθετες υπηρεσίες / Extras";

const parse = (v, fallback) => { try { const x = typeof v === "string" ? JSON.parse(v) : v; return x ?? fallback; } catch { return fallback; } };
export const breakdownMoney = (cents, lang) => new Intl.NumberFormat(locales[lang] ?? "en-GB", { style: "currency", currency: "EUR" }).format(Number(cents || 0) / 100);
/** DD/MM of an ISO date (the balance charge day). */
export const ddmm = (iso) => (DATE.test(String(iso ?? "")) ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}` : "");
/** «Greek / English» folio descriptions: the Greek part for Greek, the English part for every other language. */
export function folioLabel(description, lang) {
  const d = String(description ?? "").trim();
  const parts = d.split(" / ");
  if (parts.length !== 2) return d;
  return (lang === "el" ? parts[0] : parts[1]).trim() || d;
}
const addDays = (iso, n) => { const d = new Date(`${iso}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
/** Owner 02/01/2027: «1 night», not «1 nights» — the night count with the right singular / plural word. */
const NIGHT_WORDS = { el: ["νύχτα", "νύχτες"], en: ["night", "nights"], fr: ["nuit", "nuits"], de: ["Nacht", "Nächte"], it: ["notte", "notti"], es: ["noche", "noches"] };
export function nightsLabel(n, lang) {
  const w = NIGHT_WORDS[String(lang ?? "").slice(0, 2)] ?? NIGHT_WORDS.en;
  return `${n} ${Number(n) === 1 ? w[0] : w[1]}`;
}
/** Unit word of a mandatory charge line with the right singular / plural («1 νύχτα δωματίου», «2 νύχτες δωματίου»). */
const UNIT_WORDS = {
  el: { per_night: ["νύχτα", "νύχτες"], per_room: ["δωμάτιο", "δωμάτια"], per_person: ["άτομο", "άτομα"], per_room_night: ["νύχτα δωματίου", "νύχτες δωματίου"] },
  en: { per_night: ["night", "nights"], per_room: ["room", "rooms"], per_person: ["guest", "guests"], per_room_night: ["room night", "room nights"] },
  fr: { per_night: ["nuit", "nuits"], per_room: ["chambre", "chambres"], per_person: ["personne", "personnes"], per_room_night: ["nuit-chambre", "nuits-chambre"] },
  de: { per_night: ["Nacht", "Nächte"], per_room: ["Zimmer", "Zimmer"], per_person: ["Person", "Personen"], per_room_night: ["Zimmernacht", "Zimmernächte"] },
  it: { per_night: ["notte", "notti"], per_room: ["camera", "camere"], per_person: ["persona", "persone"], per_room_night: ["notte-camera", "notti-camera"] },
  es: { per_night: ["noche", "noches"], per_room: ["habitación", "habitaciones"], per_person: ["persona", "personas"], per_room_night: ["noche-habitación", "noches-habitación"] },
};
export function chargeUnitLabel(lang, mode, qty) {
  const w = (UNIT_WORDS[String(lang ?? "").slice(0, 2)] ?? UNIT_WORDS.en)[mode];
  if (!w || qty === undefined || qty === null || !Number.isFinite(Number(qty))) return null;
  return Number(qty) === 1 ? w[0] : w[1];
}
const nightsOf = (a, b) => (DATE.test(String(a)) && DATE.test(String(b)) ? Math.max(0, Math.round((Date.parse(b) - Date.parse(a)) / 864e5)) : 0);

/**
 * How the balance is settled and from which day (pure): `booking` balance_charge_days, payment_provider,
 * payment_customer_ref, payment_method_ref, check_in, status; `policy` { active, days } (payment_policies window).
 */
export function balanceMode(balanceCents, booking, policy, today) {
  if (!(Number(balanceCents) > 0)) return { mode: "none", date: null };
  const own = booking.balance_charge_days;
  if (own !== null && own !== undefined && Number(own) < 0) return { mode: "hotel", date: null };
  const p = own === null || own === undefined ? policy : { active: true, days: Number(own) };
  if (!p || !p.active) return { mode: "hotel", date: null };
  const card = String(booking.payment_provider ?? "") === "stripe" && booking.payment_customer_ref && booking.payment_method_ref;
  if (!card) return { mode: "due", date: null };
  const due = DATE.test(String(booking.check_in ?? "")) ? addDays(String(booking.check_in), -Math.max(0, Number(p.days) || 0)) : null;
  return { mode: "auto", date: due && today && due < today ? today : due };
}

/** Quantity of one extra in a checkout (same rules as app/api/public/checkout). */
export function extraQuantity(mode, { nights, adults, children, rooms }) {
  return mode === "per_night" ? nights : mode === "per_person" ? adults + children : mode === "per_room" ? rooms : 1;
}

/**
 * The breakdown of one booking or of a whole stay (several rooms: `bookingIds` of one checkout). Read-only.
 * `q(text, values)` → { rows }. Returns null when none of the bookings is found.
 * Lines: { key: accommodation|extra|fee|card_fee|discount|adjustment, label, qty?, unitCents?, amountCents }.
 */
export async function loadBookingBreakdown(q, ownerId, bookingIds, lang, { today = new Date().toISOString().slice(0, 10) } = {}) {
  const L = LANGS.includes(lang) ? lang : "en", t = BREAKDOWN_TEXT[L];
  const ids = [...new Set((Array.isArray(bookingIds) ? bookingIds : [bookingIds]).map(Number).filter((x) => Number.isInteger(x) && x > 0))];
  if (!ids.length) return null;
  const bookings = (await q(`SELECT id,check_in,check_out,status,total_cents,balance_cents,booking_session_id,balance_charge_days,payment_provider,payment_customer_ref,payment_method_ref FROM bookings WHERE owner_id=$1 AND id = ANY($2::bigint[]) ORDER BY id`, [ownerId, ids])).rows;
  if (!bookings.length) return null;
  const [nights, entries, policyRow] = await Promise.all([
    q(`SELECT COALESCE(SUM(amount_cents),0) AS cents,COUNT(*) AS n FROM booking_nightly_rates WHERE owner_id=$1 AND booking_id = ANY($2::bigint[])`, [ownerId, ids]),
    q(`SELECT booking_id,entry_type,category,description,amount_cents FROM folio_entries WHERE owner_id=$1 AND booking_id = ANY($2::bigint[]) ORDER BY created_at,id`, [ownerId, ids]),
    q(`SELECT full_payment_days_before_arrival,full_payment_window_active FROM payment_policies WHERE owner_id=$1 AND active=1 LIMIT 1`, [ownerId]).catch(() => ({ rows: [] })),
  ]);
  const totalBooked = bookings.reduce((a, b) => a + Number(b.total_cents ?? 0), 0);
  const balanceBooked = bookings.reduce((a, b) => a + Math.max(0, Number(b.balance_cents ?? 0)), 0);
  const rows = entries.rows;
  const lines = [];
  let accommodation = Number(nights.rows[0]?.cents ?? 0), payments = 0, refunds = 0;
  const groups = new Map();
  const add = (key, label, cents) => { const k = `${key}|${label}`; const g = groups.get(k) ?? { key, label, amountCents: 0 }; g.amountCents += cents; groups.set(k, g); };
  let onlineExtras = 0;
  for (const e of rows) {
    const cents = Number(e.amount_cents ?? 0), type = String(e.entry_type), cat = String(e.category ?? ""), desc = String(e.description ?? "");
    if (type === "payment") { payments += -cents; continue; }
    if (type === "refund") { refunds += cents; continue; }
    if (type === "discount") { add("discount", folioLabel(desc, L) || t.discount, cents); continue; }
    if (type === "adjustment") { add("adjustment", folioLabel(desc, L), cents); continue; }
    if (cat === "accommodation") { accommodation += cents; continue; }
    if (CARD_FEE.test(desc)) { add("card_fee", t.cardFee, cents); continue; }
    if (cat === "tax" || cat === "fee") { add("fee", folioLabel(desc, L), cents); continue; }
    if (desc === ONLINE_EXTRAS) { onlineExtras += cents; continue; }
    add("extra", folioLabel(desc, L) || t.extras, cents);
  }
  const hasFolio = Number(nights.rows[0]?.n ?? 0) > 0 || rows.length > 0;
  if (!hasFolio) accommodation = totalBooked;
  if (accommodation) lines.push({ key: "accommodation", label: t.accommodation, amountCents: accommodation, small: (() => { const n = nightsOf(bookings[0].check_in, bookings[0].check_out); return n ? nightsLabel(n, L) : ""; })() });
  // The online checkout's extras («Πρόσθετες υπηρεσίες / Extras», split over the rooms): each extra by name × quantity
  // from the checkout, when those add up to exactly what the folio holds; otherwise the folio's one line.
  if (onlineExtras) {
    const expanded = await expandSessionExtras(q, ownerId, bookings, L).catch(() => null);
    if (expanded && expanded.reduce((a, x) => a + x.amountCents, 0) === onlineExtras) lines.push(...expanded);
    else lines.push({ key: "extra", label: t.extras, amountCents: onlineExtras });
  }
  const ordered = [...groups.values()].filter((g) => g.amountCents !== 0);
  for (const key of ["extra", "fee", "adjustment", "card_fee", "discount"]) lines.push(...ordered.filter((g) => g.key === key));
  const totalCents = hasFolio ? lines.reduce((a, l) => a + l.amountCents, 0) : totalBooked;
  const paidCents = hasFolio ? payments - refunds : Math.max(0, totalBooked - balanceBooked);
  const live = bookings.filter((b) => !["cancelled", "no_show"].includes(String(b.status)));
  // owner 27/12/2026: a cancelled / no-show stay owes nothing — after a full refund its folio still holds the nights
  const balanceCents = !live.length ? 0 : hasFolio ? Math.max(0, totalCents - paidCents) : balanceBooked;
  const p = policyRow.rows[0];
  const policy = { active: Number(p?.full_payment_window_active ?? 1) === 1, days: Number(p?.full_payment_days_before_arrival ?? 7) };
  const bm = balanceMode(balanceCents, live[0] ?? bookings[0], policy, today);
  return { lines, totalCents, paidCents, balanceCents, balanceMode: bm.mode, balanceDate: bm.date };
}

async function expandSessionExtras(q, ownerId, bookings, lang) {
  const sessionId = bookings.find((b) => b.booking_session_id)?.booking_session_id;
  if (!sessionId) return null;
  // the whole stay must be in the breakdown: the extras are one amount of the checkout, split over its rooms
  const stay = (await q(`SELECT id FROM bookings WHERE owner_id=$1 AND booking_session_id=$2`, [ownerId, sessionId])).rows.map((r) => Number(r.id));
  if (stay.some((id) => !bookings.some((b) => Number(b.id) === id))) return null;
  const s = (await q(`SELECT selected_extra_ids,check_in,check_out,guests,children,rooms_count FROM booking_sessions WHERE owner_id=$1 AND id=$2`, [ownerId, sessionId])).rows[0];
  if (!s) return null;
  const ids = (parse(s.selected_extra_ids, []) || []).map(Number).filter((x) => Number.isInteger(x) && x > 0);
  if (!ids.length) return null;
  const extras = (await q(`SELECT id,name,name_el,name_en,name_translations_json,price_cents,pricing_mode FROM extras WHERE owner_id=$1 AND id = ANY($2::bigint[]) ORDER BY sort_order,id`, [ownerId, ids])).rows;
  const ctx = { nights: nightsOf(s.check_in, s.check_out), adults: Number(s.guests ?? 0), children: Number(s.children ?? 0), rooms: Number(s.rooms_count ?? 1) };
  return extras.map((x) => {
    const own = parse(x.name_translations_json, {})?.[lang];
    const label = (typeof own === "string" && own.trim()) || (lang === "el" ? x.name_el || x.name_en : x.name_en || x.name_el) || x.name;
    const qty = extraQuantity(String(x.pricing_mode), ctx), unit = Number(x.price_cents ?? 0);
    return { key: "extra", label: String(label), qty, unitCents: unit, amountCents: qty * unit };
  });
}

/**
 * The breakdown as label / value rows for the e-mail, the thank-you page and «My booking» (all six languages):
 * every line («Breakfast × 8 = €80.00»), TOTAL, paid, balance (with the right words), nothing for a 0 balance.
 */
export function breakdownRows(b, lang, { paidLabel = true } = {}) {
  const L = LANGS.includes(lang) ? lang : "en", t = BREAKDOWN_TEXT[L];
  if (!b) return [];
  const m = (c) => breakdownMoney(c, L);
  const rows = b.lines.map((l) => ({ key: l.key, label: l.qty && l.qty > 1 ? `${l.label} × ${l.qty}` : l.label, value: m(l.amountCents), small: l.small || "" }));
  rows.push({ key: "total", label: t.total, value: m(b.totalCents), strong: true });
  if (paidLabel && b.paidCents > 0) rows.push({ key: "paid", label: t.paid, value: m(b.paidCents), green: true });
  if (b.balanceCents > 0 && b.balanceMode !== "none") {
    const label = b.balanceMode === "auto" && b.balanceDate ? t.balanceAuto.replace("{date}", ddmm(b.balanceDate)) : b.balanceMode === "hotel" ? t.balanceHotel : t.balanceDue;
    rows.push({ key: "balance", label, value: m(b.balanceCents), strong: true });
  }
  return rows;
}
