// Guest self-service on the booking engine: sign in with booking number + email, change dates or cancel within the
// reservation & cancellation policy. Money is never moved automatically here: a higher price adds to the balance
// (with a payment link), and refunds are flagged to reception, who issue them in the payment provider.
import { assertRoomsFree, roomBooked, roomHeld } from "../scripts/room-hold-core.mjs";
import { assertTypeOnlineLimit, emptyTypeInventory, loadTypeInventory } from "../scripts/room-type-inventory-core.mjs";
import { cardFeeSql } from "../scripts/automation-core.mjs";
import { checkoutInProgress, disputeHold, holdNotice, openAuthorization, paymentReview, unknownCardCharges } from "../scripts/payment-progress-core.mjs";
import type { PoolClient } from "pg";
import { enqueueAvailability } from "@/lib/channel-sync";
import { db, withTransaction } from "@/lib/db";
import { env } from "@/lib/env";
import { evenNights } from "@/lib/folio";
import { ensureFolio, recalcBooking } from "@/lib/folio-db";
import { guestChangePolicy, validNewStay } from "@/lib/guest-changes";
import { pushNotification } from "@/lib/pms-notifications";
import { revokeClosedPages, revokeLinksForNewAmount, revokeOpenBalanceLinks } from "@/lib/balance-payment";
import { checkoutPageStates, expireCheckoutSessions } from "@/lib/stripe-expire";
import { publicAvailability } from "@/lib/public-rate";
import { chargeMode, chargeValidOn, isClimateFee } from "@/lib/climate-fee";
import { hashToken, newOpaqueToken } from "@/lib/security/tokens";
import { cancellationPayload, queueGuestMessage } from "@/lib/guest-messages";
import { otaBooking } from "@/lib/ota-booking";
import { afterBookingCancel, afterBookingChange, refundDueAlert } from "../scripts/booking-change-core.mjs";
import { bookingActive, cancelledBody } from "../scripts/booking-cancellation-core.mjs";
import { hotelToday } from "@/lib/tape-chart";
import { leaveRoomByMove } from "../scripts/room-vacate.mjs";
import { gateForStay, loadBookingGate } from "@/lib/booking-gate-core";
import type { BookingLanguage } from "@/lib/booking-i18n";
import type { CheckoutPageState } from "@/lib/balance-payment";

type Q = Pick<PoolClient, "query">;
const euro = (c: number) => `€${(c / 100).toFixed(2)}`;
/** Staff notice: money may be held at Stripe (a card charge with an unknown result) — before any refund. */
const UNKNOWN_BEFORE_REFUND = { el: " · Υπάρχει χρέωση κάρτας με άγνωστο αποτέλεσμα — ελέγξτε το Stripe πριν την επιστροφή χρημάτων", en: " · There is a card charge with an unknown result — check Stripe before any refund" };
/** Staff notice: the stay's card hold is still open (never released automatically): before a refund release it; with a balance due capture or release it. */
const openHoldNotice = (hold: { amountCents: number } | null, mode: "refund" | "balance" = "refund") => (hold ? mode === "balance" ? { el: ` · Δέσμευση κάρτας ${euro(hold.amountCents)} παραμένει ανοιχτή — εισπράξτε ή αποδεσμεύστε την`, en: ` · Card hold ${euro(hold.amountCents)} is still open — capture or release it` } : { el: ` · Δέσμευση κάρτας ${euro(hold.amountCents)} παραμένει ανοιχτή — αποδεσμεύστε την`, en: ` · Card hold ${euro(hold.amountCents)} is still open — release it` } : { el: "", en: "" });
/** Staff notice before a refund / on a cancellation with a dispute hold: never refund a disputed payment (the dispute settles it). */
const DISPUTE_BEFORE_REFUND = { el: "Αμφισβήτηση πληρωμής — μην επιστρέψετε χρήματα για πληρωμή υπό αμφισβήτηση", en: "Payment dispute — do not refund a payment under dispute" };
/** Staff notice: a balance is due but no payment link was made (a card charge with an unknown result). */
const UNKNOWN_NO_LINK = { el: " · άγνωστη χρέωση κάρτας: δεν δημιουργήθηκε σύνδεσμος πληρωμής — ελέγξτε το Stripe", en: " · unknown card charge: no payment link made — check Stripe" };
/** Staff notice: a balance is due but a balance page is in progress (complete / processing, or not read at Stripe): kept, no new link beside it. */
const CHECKOUT_IN_PROGRESS_NO_LINK = { el: " · πληρωμή σε εξέλιξη στη σελίδα πληρωμής — δεν δημιουργήθηκε νέος σύνδεσμος· ελέγξτε μετά την ολοκλήρωση", en: " · payment in progress on the payment page — no new link made; check once it completes" };
/** R23 N1: staff notice on a refund due / a cancellation while a balance page is in progress: it may still be paid. */
const CHECKOUT_IN_PROGRESS_BEFORE_REFUND = { el: " · σελίδα πληρωμής ίσως ακόμη πληρωθεί — ελέγξτε το Stripe πριν την επιστροφή χρημάτων", en: " · a payment page may still be paid — check Stripe before any refund" };
/**
 * Staff notice for money held on the stay (paymentReview), naming every hold there is — a card charge with an unknown
 * result, a dispute / closed-check hold (its own holdNotice wording; before a refund a dispute says not to refund a
 * disputed payment) and an open card hold. `refund`: before a refund or on a cancellation (check / release before
 * refunding); `balance`: a balance is due and no payment link was made (an open card hold: capture or release it).
 */
async function heldMoneyNotice(c: Q, owner: string, bookingId: number, mode: "refund" | "balance") {
  const unknown = (await unknownCardCharges(c, owner, bookingId)).length > 0;
  const hold = await disputeHold(c, owner, bookingId);
  const noLink = mode === "balance" ? { el: " · δεν δημιουργήθηκε σύνδεσμος πληρωμής", en: " · no payment link made" } : { el: "", en: "" };
  const holdText = hold && mode === "refund" && hold.kind === "dispute_hold" ? DISPUTE_BEFORE_REFUND : hold ? holdNotice(hold) : null;
  const parts = [
    unknown ? (mode === "balance" ? UNKNOWN_NO_LINK : UNKNOWN_BEFORE_REFUND) : null,
    holdText ? { el: ` · ${holdText.el}${noLink.el}`, en: ` · ${holdText.en}${noLink.en}` } : null,
    openHoldNotice(await openAuthorization(c, owner, bookingId), mode),
  ];
  return { el: parts.map((p) => p?.el ?? "").join(""), en: parts.map((p) => p?.en ?? "").join("") };
}

export const BOOKING_COLUMNS = `b.id,b.reference,b.guest_name,b.guest_email,b.guest_language,b.room_id,b.check_in,b.check_out,b.status,b.total_cents,b.balance_cents,b.rate_policy,b.cancellation_days,b.adults,b.children,b.folio_initialized_at,b.created_at,b.version,b.channel,b.external_channel,b.guest_phone,b.whatsapp_opt_in,b.refund_percent,r.room_type,${cardFeeSql("b.owner_id", "b.id")} AS card_fee_cents`;

/**
 * Owner 02/01/2027: the refusal of a guest-app route (services, offers, requests, door code, room, partners, push) for a
 * cancelled / no-show stay — HTTP 410 «This booking has been cancelled» in the guest's language — or null while the stay
 * is on. Checked where the artefact is used, so every cancel path is covered. «Η κράτησή μου» itself still opens (it
 * shows the cancellation, payments and refunds).
 */
export function refuseCancelledStay(b: Record<string, unknown>): Response | null {
  return bookingActive(b.status) ? null : Response.json(cancelledBody(b.guest_language), { status: 410, headers: { "Cache-Control": "no-store" } });
}

export async function bookingForToken(q: Q, token: string, lock = false) {
  const r = await q.query(
    `SELECT ${BOOKING_COLUMNS} FROM booking_manage_tokens t JOIN bookings b ON b.id=t.booking_id AND b.owner_id=t.owner_id LEFT JOIN rooms r ON r.id=b.room_id AND r.owner_id=b.owner_id
      WHERE t.owner_id=$1 AND t.token_hash=$2 AND t.status='active' AND t.expires_at>$3 LIMIT 1${lock ? " FOR UPDATE OF b" : ""}`,
    [env().PMS_OWNER_ID, hashToken(token), Date.now()],
  );
  return r.rows[0] ?? null;
}

export function policyFor(b: Record<string, unknown>) {
  return guestChangePolicy({ status: String(b.status), checkIn: String(b.check_in), today: hotelToday(), ratePlanKey: String(b.rate_policy ?? ""), cancellationDays: Number(b.cancellation_days ?? 0), totalCents: Number(b.total_cents), balanceCents: Number(b.balance_cents), refundPercent: b.refund_percent === null || b.refund_percent === undefined ? null : Number(b.refund_percent), channelBooking: otaBooking(b as { channel?: string | null; external_channel?: string | null }), cardFeeCents: Number(b.card_fee_cents ?? 0) || 0 });
}

/** Booking number + email → a manage link token (2 hours). Same generic failure for any mismatch. */
export async function loginWithReference(reference: string, email: string): Promise<string | null> {
  const r = await db().query(`SELECT id FROM bookings WHERE owner_id=$1 AND upper(reference)=upper($2) AND lower(guest_email)=lower($3) AND status NOT IN ('no_show') LIMIT 1`, [env().PMS_OWNER_ID, reference.trim(), email.trim()]);
  const id = r.rows[0]?.id;
  if (!id) return null;
  const token = newOpaqueToken();
  await db().query(`INSERT INTO booking_manage_tokens(owner_id,booking_id,token_hash,status,expires_at,created_by,created_at) VALUES($1,$2,$3,'active',$4,'guest-login',$5)`, [env().PMS_OWNER_ID, id, hashToken(token), Date.now() + 2 * 3_600_000, Date.now()]);
  return token;
}

// The card processing fee line of an online booking (name set at checkout): a fee for the payment, not a charge of
// the stay, so a date change never re-prices or credits it.
const CARD_FEE_LINE = "Χρέωση επεξεργασίας κάρτας / Card processing fee";
// Mandatory charges of one room or its guests; every other mode (per booking, per night) belongs to the whole booking
// and an online booking of several rooms has it split evenly over its rooms (allocateOnlineRooms).
const ROOM_CHARGE_MODES = new Set(["per_person", "per_room", "per_room_night"]);
// Mandatory charges on a date change (review 6), per charge, never «all or nothing»:
// - Climate resilience fee: every tax line of the folio except the card fee is the climate fee — that is its fiscal
//   meaning (fiscal-core payerBuckets: tax → climate), whoever posted it and whatever its words («Τέλος ανθεκτικότητας 3
//   νύχτες»). With at least one such line the change posts only the per-night difference, (new − old nights) × the
//   configured rate for this room (signed: a shorter stay is a negative tax line); the amount in the folio is never
//   re-priced as a whole. No tax line: none is posted (staff are told).
// - Other mandatory charges (fee): re-priced one by one, only a configured charge already in the folio — a line under
//   one of its configured names (online checkout posts each under its name; staff may type it), or a per-charge line of
//   an earlier date change (DATE_CHANGE_LABEL). A configured charge without a line (a phone booking without cleaning,
//   a charge renamed since) is not added; tax / fee lines staff typed under other words are never touched.
// - An online booking posts every charge at checkout, so all its charges are re-priced, as before.
// Whatever is configured but not adjusted is named in the staff notice (NOT_ADJUSTED_*).
// (stored truncated to 300 characters, the folio description limit: matched in that form)
const DATE_CHANGE_LABEL = (name: string) => `Αλλαγή ημερομηνιών: ${name} / Date change: ${name}`.slice(0, 300);
const CLIMATE_CHANGE_LABEL = "Αλλαγή ημερομηνιών: τέλος ανθεκτικότητας / Date change: climate resilience fee";
// Before review 6 a date change posted one line per category under this label: a fee line of it belongs to the
// charges re-priced then (all those in the folio), so it counts with the matched charges. It is offset once, by a line
// under LEGACY_OFFSET_LABEL; once legacy + offset net to zero a later change posts nothing more for it.
const LEGACY_CHANGE_LABEL = "Αλλαγή ημερομηνιών: υποχρεωτικές χρεώσεις / Date change: mandatory charges";
const LEGACY_OFFSET_LABEL = "Αλλαγή ημερομηνιών: συμψηφισμός υποχρεωτικών χρεώσεων / Date change: mandatory charges offset";
const NOT_ADJUSTED_EL = "Το τέλος ανθεκτικότητας/υποχρεωτικές χρεώσεις δεν προσαρμόστηκαν — ελέγξτε";
const NOT_ADJUSTED_EN = "Climate fee / mandatory charges not adjusted — check";
const isClimate = (category: unknown) => /climate/.test(String(category ?? ""));
type Payer = "guest" | "company" | "agency";
type ChargeLine = { category: "tax" | "fee"; description: string; amountCents: number; payer: Payer };
type FolioLine = { category: string; description: string; amount_cents: unknown; payer: unknown; actor_id?: unknown };
const payerOf = (v: unknown): Payer => (v === "company" || v === "agency" ? v : "guest");

/**
 * A date-change correction of `delta` for the folio lines it corrects, split by who pays them: all one payer → one line
 * for that payer (company-paid lines stay company); several → split in proportion to each payer's share of the lines
 * (the rounding rest on the largest share). R22B: `room` (a credit only) — what each payer may be credited at most (its
 * net tax): no payer's line goes beyond it through the rounding rest; the excess goes to a payer with room, else dropped.
 */
function linesByPayer(category: ChargeLine["category"], description: string, delta: number, matched: FolioLine[], room?: Map<Payer, number>): ChargeLine[] {
  if (!delta) return [];
  const shares = new Map<Payer, number>();
  for (const l of matched) shares.set(payerOf(l.payer), (shares.get(payerOf(l.payer)) ?? 0) + Number(l.amount_cents));
  const total = [...shares.values()].reduce((a, v) => a + v, 0);
  const payers = [...shares.entries()].filter(([, v]) => v !== 0);
  if (payers.length <= 1 || total === 0) return [{ category, description, amountCents: delta, payer: payers[0]?.[0] ?? payerOf(matched[0]?.payer) }];
  const largest = payers.reduce((a, b) => (Math.abs(b[1]) > Math.abs(a[1]) ? b : a))[0];
  const out = payers.map(([payer, v]) => ({ category, description, amountCents: Math.trunc((delta * v) / total), payer }));
  const rest = delta - out.reduce((a, l) => a + l.amountCents, 0);
  out.find((l) => l.payer === largest)!.amountCents += rest;
  if (room && delta < 0) {
    const floor = (p: Payer) => -Math.max(0, room.get(p) ?? 0);
    let excess = 0;
    for (const l of out) if (l.amountCents < floor(l.payer)) { excess += l.amountCents - floor(l.payer); l.amountCents = floor(l.payer); }
    for (const l of out) { if (!excess) break; const take = Math.max(excess, Math.min(0, floor(l.payer) - l.amountCents)); l.amountCents += take; excess -= take; }
  }
  return out;
}

/** Each night of a stay (YYYY-MM-DD), from check-in to the night before check-out. */
function stayNights(from: string, to: string) {
  const out: string[] = [];
  for (let d = Date.parse(`${from}T00:00:00Z`); d < Date.parse(`${to}T00:00:00Z`); d += 86_400_000) out.push(new Date(d).toISOString().slice(0, 10));
  return out;
}

/** Every name a configured charge may carry in the folio: base, Greek, English and each translation. */
function chargeNames(row: Record<string, unknown>): Set<string> {
  const names = [row.name, row.name_el, row.name_en];
  let translations: unknown = row.name_translations_json;
  if (typeof translations === "string") try { translations = JSON.parse(translations); } catch { translations = null; }
  if (translations && typeof translations === "object" && !Array.isArray(translations)) names.push(...Object.values(translations as Record<string, unknown>));
  return new Set(names.filter((n): n is string => typeof n === "string" && n.trim() !== "").map((n) => n.trim()));
}

/**
 * Which room of an online multi-room booking this reservation is ({ rooms, index }), or null for a booking of its own.
 * From bookings.booking_session_id (set at fulfilment; the rooms are created in room order). Bookings created before that
 * column: from the Stripe payment line («pi_…#k» → that payment → the session it fulfilled), else from the session of the
 * same guest email whose reservations (created together, in room order) include it.
 */
async function onlineSplit(q: Q, b: Record<string, unknown>): Promise<{ rooms: number; index: number } | null> {
  const owner = env().PMS_OWNER_ID;
  const linked = (await q.query(`SELECT s.rooms_count,(SELECT count(*) FROM bookings x WHERE x.owner_id=b.owner_id AND x.booking_session_id=b.booking_session_id AND x.id<b.id)::int AS position
      FROM bookings b JOIN booking_sessions s ON s.owner_id=b.owner_id AND s.id=b.booking_session_id WHERE b.owner_id=$1 AND b.id=$2`, [owner, b.id])).rows[0];
  if (linked) {
    const rooms = Number(linked.rooms_count), index = Number(linked.position);
    return rooms > 1 && index < rooms ? { rooms, index } : null;
  }
  const paid = (await q.query(`SELECT s.rooms_count,f.receipt_reference FROM folio_entries f
      JOIN payment_transactions t ON t.owner_id=f.owner_id AND t.provider_reference=split_part(f.receipt_reference,'#',1)
      JOIN booking_sessions s ON s.owner_id=t.owner_id AND s.fulfilled_booking_id=t.booking_id AND s.status='completed'
      WHERE f.owner_id=$1 AND f.booking_id=$2 AND f.entry_type='payment' AND f.actor_id='stripe-webhook' AND f.receipt_reference LIKE '%#%' ORDER BY f.id LIMIT 1`, [owner, b.id])).rows[0];
  if (paid) {
    const rooms = Number(paid.rooms_count), index = Number(String(paid.receipt_reference).split("#").pop()) - 1;
    return rooms > 1 && Number.isSafeInteger(index) && index >= 0 && index < rooms ? { rooms, index } : null;
  }
  if (!b.guest_email) return null;
  // Last resort, only for an online booking made before the session link existed: no booking_session_id, direct
  // channel (as fulfilment writes it) and a folio posted by checkout (postOnlineFolio: nights `online`, charges /
  // discount `online`) — never a phone / OTA booking of the same guest. Not the `stripe-webhook` actor: a balance-link
  // payment (lib/balance-webhook.ts) writes it on any booking. And only a session whose rooms carry no session link
  // (made before the link existed): a session fulfilled since links its own rooms, so a later booking is not one of them.
  const online = await q.query(`SELECT 1 FROM bookings x WHERE x.owner_id=$1 AND x.id=$2 AND x.booking_session_id IS NULL AND x.channel='direct'
      AND (EXISTS (SELECT 1 FROM booking_nightly_rates n WHERE n.owner_id=x.owner_id AND n.booking_id=x.id AND n.updated_by='online') OR EXISTS (SELECT 1 FROM folio_entries f WHERE f.owner_id=x.owner_id AND f.booking_id=x.id AND f.actor_id='online'))`, [owner, b.id]);
  if (!online.rowCount) return null;
  const s = (await q.query(`SELECT rooms_count,fulfilled_booking_id,guest_email FROM booking_sessions s WHERE owner_id=$1 AND status='completed' AND rooms_count>1 AND fulfilled_booking_id<=$2 AND lower(guest_email)=lower($3)
      AND NOT EXISTS (SELECT 1 FROM bookings y WHERE y.owner_id=s.owner_id AND y.booking_session_id=s.id) ORDER BY fulfilled_booking_id DESC LIMIT 1`, [owner, b.id, b.guest_email])).rows[0];
  if (!s) return null;
  const ids = (await q.query(`SELECT id FROM bookings WHERE owner_id=$1 AND id>=$2 AND lower(guest_email)=lower($3) AND booking_session_id IS NULL AND channel='direct' ORDER BY id LIMIT $4`, [owner, s.fulfilled_booking_id, s.guest_email, Number(s.rooms_count)])).rows.map((r) => Number(r.id));
  const index = ids.indexOf(Number(b.id));
  return index < 0 ? null : { rooms: Number(s.rooms_count), index };
}

/**
 * The promo code the booking was made with (booking_sessions.coupon_code through bookings.booking_session_id) and the
 * share of the list price the guest paid for the rooms with it: room_subtotal_cents / Σ room_prices_json (each room's
 * own price without the code, stored at checkout), at most 1. Null for a booking without a session link or a code.
 */
async function bookedCoupon(q: Q, b: Record<string, unknown>): Promise<{ code: string; ratio: number } | null> {
  const s = (await q.query(`SELECT s.coupon_code,s.room_subtotal_cents,s.room_prices_json FROM bookings b JOIN booking_sessions s ON s.owner_id=b.owner_id AND s.id=b.booking_session_id WHERE b.owner_id=$1 AND b.id=$2`, [env().PMS_OWNER_ID, b.id])).rows[0];
  if (!s?.coupon_code) return null;
  let prices: { cents?: unknown }[] = [];
  try { const parsed = JSON.parse(String(s.room_prices_json ?? "[]")); if (Array.isArray(parsed)) prices = parsed; } catch { prices = []; }
  const listCents = prices.reduce((sum, r) => sum + Math.max(0, Math.trunc(Number(r?.cents) || 0)), 0);
  const ratio = listCents > 0 ? Math.min(1, Math.max(0, Number(s.room_subtotal_cents) / listCents)) : 1;
  return { code: String(s.coupon_code), ratio };
}

export type ChangeQuote = { ok: true; roomId: number; nights: number; roomCents: number; chargesCents: number; chargesByCategory: { tax: number; fee: number }; chargeLines: ChargeLine[]; chargesNotAdjusted: boolean; differenceCents: number; newTotalCents: number; mandatoryChargesRepriced: boolean; newBalanceCents: number; refundDueCents: number; lastMinute: boolean } | { ok: false; error: "BOOKING_CLOSED" | "NOT_ALLOWED" | "INVALID_DATES" | "UNAVAILABLE" | "HOTEL_CLOSED"; notice?: string };

/** Price of the same room type and rate plan for new dates (the booking's own room does not block itself). */
export async function quoteChange(q: Q, b: Record<string, unknown>, checkIn: string, checkOut: string, lang: BookingLanguage): Promise<ChangeQuote> {
  if (!policyFor(b).canChangeDates) return { ok: false, error: "NOT_ALLOWED" };
  const today = hotelToday();
  if (!validNewStay(checkIn, checkOut, today) || (checkIn === b.check_in && checkOut === b.check_out)) return { ok: false, error: "INVALID_DATES" };
  // D-21 (red team M1): a guest date change sells PMS inventory too; same gate as the booking engine.
  // Review W0-2 #4: shortening inside the booked nights sells nothing new — not gated.
  const within = checkIn >= String(b.check_in) && checkOut <= String(b.check_out);
  if (!within) {
    const gate = gateForStay(await loadBookingGate((sql, params) => db().query(sql, params), env().PMS_OWNER_ID, env().PUBLIC_BOOKING_MODE), checkOut, today);
    if (!gate.open) return { ok: false, error: "BOOKING_CLOSED" };
  }
  // Like with like: a room of an online multi-room booking holds only its even share of the booking's per-booking /
  // per-night charges (and its share of a promo code); see below.
  const split = await onlineSplit(q, b);
  // The promo code the guest booked with keeps applying to the new dates (room nights include it since fulfilment).
  // One room: re-quoted with the code. Several rooms: the code was taken off the whole booking and spread over the rooms
  // by their price (a fixed amount must not go whole to one room), so — like a code no longer valid for the new dates
  // (expired, used up, outside its stay dates) — the new list price gets the share the guest paid at booking
  // (bookedCoupon ratio): deterministic, and the guest keeps the discount bought. No session link: as before.
  const coupon = await bookedCoupon(q, b);
  const withCode = coupon && !split ? coupon.code : null;
  const avail = await publicAvailability({ ownerId: env().PMS_OWNER_ID, checkIn, checkOut, adults: Number(b.adults ?? 1), children: Number(b.children ?? 0), rooms: 1, lang, couponCode: withCode, guestEmail: withCode && b.guest_email ? String(b.guest_email) : null, excludeBookingId: Number(b.id), preferRoomId: Number(b.room_id) || null });
  // Owner 26/12/2026: a closed period («Κλείσιμο κρατήσεων») on a night of the new stay — refused with the hotel's message.
  if (avail.closed) return { ok: false, error: "HOTEL_CLOSED", notice: avail.closed.notice };
  const entry = avail.rooms.find((r) => r.roomType === b.room_type);
  const plan = entry?.plans.find((p) => p.key === b.rate_policy) ?? entry?.plans.find((p) => p.key === "flexible");
  if (!entry || !plan) return { ok: false, error: "UNAVAILABLE" };
  const codeApplies = Boolean(withCode && avail.coupon && !avail.coupon.problem);
  const roomCents = coupon && !codeApplies ? Math.round(plan.totalCents * coupon.ratio) : plan.totalCents;
  // Keep the same room when it is free for the new dates; otherwise another room of the same type.
  // Directive §3: the shared definition (read-only here; applyChange locks and checks again).
  const sameFree = Boolean(b.room_id) && !(await roomBooked(q, env().PMS_OWNER_ID, Number(b.room_id), checkIn, checkOut, Number(b.id))) && !(await roomHeld(q, env().PMS_OWNER_ID, Number(b.room_id), checkIn, checkOut, Date.now()));
  const roomId = sameFree ? Number(b.room_id) : Number(entry.roomIds[0]);
  // The one-room quote prices this room's own guests; a room of an online multi-room booking is priced with its share of
  // the per-booking / per-night charges (an unchanged per-booking charge is not charged again; one night less takes one
  // night's share).
  const share = (total: number) => (split ? Math.floor(total / split.rooms) + (split.index < total % split.rooms ? 1 : 0) : total);
  const owner = env().PMS_OWNER_ID;
  const oldRoomPosted = Number((await q.query(`SELECT COALESCE(sum(amount_cents),0)::bigint AS room FROM booking_nightly_rates WHERE owner_id=$1 AND booking_id=$2`, [owner, b.id])).rows[0]?.room ?? 0);
  const lines = (await q.query(`SELECT category,description,amount_cents,payer,actor_id FROM folio_entries WHERE owner_id=$1 AND booking_id=$2 AND entry_type='charge' AND category IN ('tax','fee') AND description<>$3 ORDER BY id`, [owner, b.id, CARD_FEE_LINE])).rows as FolioLine[];
  // Every configured charge, active or not and whatever its validity: a charge that no longer applies to the new stay
  // still has its lines in the folio, and those are reversed (below).
  const configured = (await q.query(`SELECT id,name,name_el,name_en,name_translations_json,category,amount_cents,calculation_mode,active,valid_from,valid_to FROM mandatory_charges WHERE owner_id=$1 ORDER BY id`, [owner])).rows;
  const names = new Map(configured.map((r) => [Number(r.id), chargeNames(r)]));
  const oldNights = stayNights(String(b.check_in), String(b.check_out)), newNights = stayNights(checkIn, checkOut);
  const chargeLines: ChargeLine[] = [];
  const chargesByCategory = { tax: 0, fee: 0 };
  let oldCharges = 0, notAdjusted = false;
  // Climate fee: the difference only, when the folio has the fee at all. Its lines are told apart from other tax lines
  // staff added by hand (a city tax…): a tax line posted by online checkout (actor `online`) or by an earlier date change
  // (`guest-change`), or one whose words name the climate fee (lib/climate-fee stems, or a configured climate charge's
  // name — a phone booking's fee typed by staff); any other tax line is never credited or re-priced here. The nights the
  // stay keeps are not touched. The nights it loses are credited at their share of what those climate lines charged:
  // when EVERY old night is covered by an active configured rate, weighted by those rates (R21B: charged ×
  // climateFor(removed) / climateFor(old) — a stay across a season boundary gets back the dropped night's own rate's
  // share, not the average); otherwise (R22B: a night no active rate covers any more, e.g. a deactivated season row —
  // its weight would be 0) the per-night average, × removed / old nights. Either way whatever the rate is today: a rate
  // raised or lowered since the booking neither over- nor under-refunds, a deactivated one never leaves the old nights
  // charged (nor takes all the credit to the nights still rated). The nights it
  // gains are charged at the rate(s) valid that night (a seasonal rate, valid_from / valid_to; a per-room-night rate is
  // this room's, a per-night one shared by the rooms of an online multi-room booking is this room's share); a gained
  // night no active rate covers at the folio's own share per night (staff told when the length changes). The credit is
  // never more than was charged, nor (R21B LOW-6) more than the net of all the tax lines of each payer it is taken from
  // (a negative manual tax line counts): the payer's tax / climate bucket (fiscal-core payerBuckets) never goes below zero.
  const climateNames = new Set(configured.filter((r) => isClimate(r.category)).flatMap((r) => [...(names.get(Number(r.id)) ?? [])]));
  const isClimateLine = (l: FolioLine) => ["online", "guest-change"].includes(String(l.actor_id ?? "")) || climateNames.has(String(l.description).trim()) || isClimateFee({ name: l.description });
  const taxLines = lines.filter((l) => l.category === "tax" && isClimateLine(l));
  const climateRates = configured.filter((r) => Number(r.active) === 1 && isClimate(r.category));
  const validOn = chargeValidOn; // R23 L3: the same rule as the booking price (lib/public-rate)
  const climateFor = (nights: string[]) => {
    let room = 0, shared = 0;
    for (const night of nights) for (const r of climateRates) {
      if (!validOn(r, night)) continue;
      const mode = chargeMode(r), unit = Math.max(0, Number(r.amount_cents) || 0);
      if (mode === "per_room_night") room += unit;
      else if (mode === "per_night") shared += unit;
    }
    return room + share(shared);
  };
  const climateNew = avail.charges.filter((c) => isClimate(c.category) && Number(c.total_cents) > 0);
  if (taxLines.length) {
    const oldTax = taxLines.reduce((a, l) => a + Number(l.amount_cents), 0);
    const charged = Math.max(0, oldTax);
    const kept = new Set(newNights), had = new Set(oldNights);
    const covered = (n: string) => climateRates.some((r) => validOn(r, n));
    const perFolio = (nights: number) => (oldNights.length ? Math.round((charged * nights) / oldNights.length) : 0);
    const removed = oldNights.filter((n) => !kept.has(n)), added = newNights.filter((n) => !had.has(n));
    const addedRated = added.filter(covered);
    // weighted by the active rates of the old nights only when every old night has one (a season-crossing stay);
    // otherwise (one not covered any more) the per-night average
    const ratedOld = oldNights.every(covered) ? climateFor(oldNights) : 0;
    const weighted = ratedOld > 0 ? Math.round((charged * climateFor(removed)) / ratedOld) : perFolio(removed.length);
    // each payer's share of the credit (linesByPayer: in proportion to its climate lines) stays within its net tax
    const taxBy = (pick: (l: FolioLine) => boolean) => { const m = new Map<Payer, number>(); for (const l of lines) if (l.category === "tax" && pick(l)) m.set(payerOf(l.payer), (m.get(payerOf(l.payer)) ?? 0) + Number(l.amount_cents)); return m; };
    const allTaxBy = taxBy(() => true);
    let cap = charged;
    for (const [payer, climateCents] of taxBy(isClimateLine)) if (climateCents > 0 && charged > 0) cap = Math.min(cap, Math.floor((Math.max(0, allTaxBy.get(payer) ?? 0) * charged) / climateCents));
    const credit = Math.max(0, Math.min(cap, weighted));
    const unrated = added.length - addedRated.length;
    const extra = climateFor(addedRated) + perFolio(unrated);
    // a credit only: each payer's line stays within its net tax (allTaxBy) — the rounding rest included (R22B)
    const climateLines = linesByPayer("tax", CLIMATE_CHANGE_LABEL, extra - credit, taxLines, allTaxBy);
    const delta = climateLines.reduce((a, l) => a + l.amountCents, 0);
    if (unrated && newNights.length !== oldNights.length) notAdjusted = true;
    oldCharges += oldTax;
    chargesByCategory.tax = oldTax + delta;
    chargeLines.push(...climateLines);
  } else if (climateNew.length) notAdjusted = true;
  // tax lines that are not the climate fee stay as they are: on both sides of the difference
  const manualTax = lines.filter((l) => l.category === "tax" && !isClimateLine(l)).reduce((a, l) => a + Number(l.amount_cents), 0);
  oldCharges += manualTax;
  chargesByCategory.tax += manualTax;
  // Other mandatory charges: one by one, only those already in the folio. Each line counts for one charge at most.
  const used = new Set<number>();
  let matched = 0;
  const linesOf = (own: Set<string>) => {
    const labels = new Set([...own].map(DATE_CHANGE_LABEL));
    return lines.map((l, i) => ({ l, i })).filter(({ l, i }) => l.category === "fee" && !used.has(i) && (own.has(String(l.description).trim()) || labels.has(String(l.description))));
  };
  const priced = new Set<number>();
  for (const c of avail.charges) {
    if (isClimate(c.category)) continue;
    priced.add(Number(c.id));
    const own = names.get(Number(c.id)) ?? new Set<string>([String(c.name)]);
    const mine = linesOf(own);
    const newCents = ROOM_CHARGE_MODES.has(String(c.calculation_mode)) ? Number(c.total_cents) : share(Number(c.total_cents));
    if (!mine.length) { if (newCents > 0) notAdjusted = true; continue; }
    matched++;
    for (const { i } of mine) used.add(i);
    const oldCents = mine.reduce((a, { l }) => a + Number(l.amount_cents), 0);
    oldCharges += oldCents;
    chargesByCategory.fee += newCents;
    chargeLines.push(...linesByPayer("fee", DATE_CHANGE_LABEL([...own][0] ?? String(c.name)), newCents - oldCents, mine.map(({ l }) => l)));
  }
  // A configured charge that no longer applies to the new stay (out of its validity, deactivated) but has lines in the
  // folio: its net amount there is reversed (a credit in its category), never left charged for a stay it does not cover.
  for (const r of configured) {
    if (priced.has(Number(r.id)) || isClimate(r.category)) continue;
    const own = names.get(Number(r.id)) ?? new Set<string>();
    const mine = own.size ? linesOf(own) : [];
    if (!mine.length) continue;
    matched++;
    for (const { i } of mine) used.add(i);
    const oldCents = mine.reduce((a, { l }) => a + Number(l.amount_cents), 0);
    oldCharges += oldCents;
    chargeLines.push(...linesByPayer("fee", DATE_CHANGE_LABEL([...own][0] ?? String(r.name)), -oldCents, mine.map(({ l }) => l)));
  }
  // A pre-review-6 date-change fee line belongs to the charges re-priced then: it counts with the matched ones and is
  // offset once (legacy + offset lines net to zero afterwards: nothing more is posted for it).
  if (matched) {
    const legacy = lines.filter((l, i) => l.category === "fee" && !used.has(i) && (l.description === LEGACY_CHANGE_LABEL || l.description === LEGACY_OFFSET_LABEL));
    const net = legacy.reduce((a, l) => a + Number(l.amount_cents), 0);
    if (net) {
      oldCharges += net;
      chargeLines.push(...linesByPayer("fee", LEGACY_OFFSET_LABEL, -net, legacy.filter((l) => l.description === LEGACY_CHANGE_LABEL)));
    }
  }
  const repriced = taxLines.length > 0 || matched > 0;
  const chargesCents = chargesByCategory.tax + chargesByCategory.fee;
  // Bookings never opened in the folio have no nightly lines yet: their stored total is the room price, and the folio
  // will hold it as their nights (lib/folio-db ensureFolio) beside any lines already posted — so the old total on the
  // ledger is that price + those lines (the charges are subtracted once, as lines, never again from the total). The
  // quote is the same before and inside applyChange (which quotes before ensureFolio).
  const oldRoom = oldRoomPosted || Number(b.total_cents);
  const posted = oldRoomPosted ? 0 : Number((await q.query(`SELECT COALESCE(sum(amount_cents),0)::bigint AS s FROM folio_entries WHERE owner_id=$1 AND booking_id=$2 AND entry_type NOT IN ('payment','refund')`, [owner, b.id])).rows[0]?.s ?? 0);
  const oldTotal = Number(b.total_cents) + posted;
  const differenceCents = roomCents + chargesCents - oldRoom - oldCharges;
  const newTotalCents = oldTotal + differenceCents;
  const paid = Math.max(0, oldTotal - Number(b.balance_cents));
  const lastMinute = Math.round((Date.parse(`${checkIn}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000) < 7;
  return { ok: true, roomId, nights: newNights.length, roomCents, chargesCents, chargesByCategory, chargeLines: chargeLines.filter((l) => l.amountCents !== 0), chargesNotAdjusted: notAdjusted, differenceCents, newTotalCents, mandatoryChargesRepriced: repriced, newBalanceCents: Math.max(0, newTotalCents - paid), refundDueCents: Math.max(0, paid - newTotalCents), lastMinute };
}

/** Apply a quoted date change; the price must still match what the guest confirmed. Returns a payment link if a balance is due. */
export async function applyChange(token: string, checkIn: string, checkOut: string, expectedTotalCents: number, lang: BookingLanguage) {
  // R21C: the state at Stripe of a balance page in progress (for the OLD amount) is read BEFORE the transaction — never
  // inside it — and re-checked under the lock (revokeLinksForNewAmount): an open page is closed after commit, then revoked
  const { ids: read, states: pages } = await balancePageStates(token);
  // Owner 02/01/2027: the room type's online limit, read before the transaction (no table = no limit), checked in it.
  const typeInv = await loadTypeInventory((sql, params) => db().query(sql, params), env().PMS_OWNER_ID, checkIn, checkOut).catch(() => emptyTypeInventory());
  const { expire, close, retry, reference, bookingId, ...result } = await withTransaction(async (c) => {
    const b = await bookingForToken(c, token, true);
    if (!b) throw Error("INVALID_TOKEN");
    const quote = await quoteChange(c, b, checkIn, checkOut, lang);
    if (!quote.ok) throw Error(quote.error);
    if (quote.newTotalCents !== expectedTotalCents) throw Error("PRICE_CHANGED");
    // Concurrent bookings (W0, directive §3): the shared lock + definition — also a guest paying online for this room
    // right now, and confirmed late check-outs.
    await assertTypeOnlineLimit(c, env().PMS_OWNER_ID, typeInv, String(b.room_type ?? ""), checkIn, checkOut, 1, { now: Date.now(), exceptBookingId: Number(b.id) }).catch((e) => { throw e instanceof Error && e.message === "ROOM_UNAVAILABLE" ? Error("UNAVAILABLE") : e; });
    await assertRoomsFree(c, env().PMS_OWNER_ID, [quote.roomId], checkIn, checkOut, { now: Date.now(), exceptBookingId: Number(b.id) }).catch((e) => { throw e instanceof Error && e.message === "ROOM_UNAVAILABLE" ? Error("UNAVAILABLE") : e; });
    const owner = env().PMS_OWNER_ID, now = Date.now();
    await ensureFolio(c, owner, b);
    const before = { ...b };
    await c.query(`DELETE FROM booking_nightly_rates WHERE owner_id=$1 AND booking_id=$2`, [owner, b.id]);
    for (const n of evenNights(quote.roomCents, checkIn, checkOut)) await c.query(`INSERT INTO booking_nightly_rates(owner_id,booking_id,stay_date,amount_cents,original_cents,payer,updated_by,updated_at) VALUES($1,$2,$3,$4,$4,'guest','guest-change',$5)`, [owner, b.id, n.stay_date, n.amount_cents, now]);
    // Room nights are re-posted above (accommodation). Mandatory charges: exactly the quoted lines (see DATE_CHANGE_LABEL),
    // each in its folio category (lowered = a negative charge line), so myDATA's buckets (fiscal-core payerBuckets: tax →
    // climate fee, fee → fees) move with the charge they correct — never a «discount», which is accommodation.
    // Each line is paid by whoever pays the lines it corrects (linesByPayer: company-paid lines stay company).
    for (const line of quote.chargeLines) await c.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,category,description,amount_cents,payer,actor_id,created_at) VALUES($1,$2,'charge',$3,$4,$5,$6,'guest-change',$7)`, [owner, b.id, line.category, line.description.slice(0, 300), line.amountCents, line.payer, now]);
    await c.query(`UPDATE bookings SET room_assigned_at=CASE WHEN room_id IS DISTINCT FROM $3 THEN $6 ELSE room_assigned_at END,check_in=$1,check_out=$2,room_id=$3,version=version+1 WHERE owner_id=$4 AND id=$5`, [checkIn, checkOut, quote.roomId, owner, b.id, now]);
    // 30th review MED-2: a checked-in guest whose change puts them in another room leaves the old one as a staff move does
    if (await leaveRoomByMove(c, owner, Number(b.id), String(b.status), b.room_id, quote.roomId, now)) { const today = hotelToday(); await enqueueAvailability(c, owner, today, today, "room_ready"); }
    await recalcBooking(c, owner, Number(b.id));
    const after = (await c.query(`SELECT * FROM bookings WHERE owner_id=$1 AND id=$2`, [owner, b.id])).rows[0];
    await c.query(`INSERT INTO reservation_audit(owner_id,booking_id,actor_id,action,before_json,after_json,created_at) VALUES($1,$2,'guest','guest_change_dates',$3,$4,$5)`, [owner, b.id, JSON.stringify(before), JSON.stringify(after), now]);
    await enqueueAvailability(c, owner, String(b.check_in), String(b.check_out), "guest_change");
    await enqueueAvailability(c, owner, checkIn, checkOut, "guest_change");
    const refund = quote.refundDueCents > 0 ? ` · επιστροφή ${euro(quote.refundDueCents)}` : "";
    const check = quote.chargesNotAdjusted ? { el: ` · ${NOT_ADJUSTED_EL}`, en: ` · ${NOT_ADJUSTED_EN}` } : { el: "", en: "" };
    // a money hold or a dispute hold (scripts/payment-progress-core UNKNOWN_CHARGE_NOTICE): the dates and price change,
    // but no payment link is made until staff resolve it; the guest sees a neutral message, staff are told here
    // an open card hold of the stay too: the guest is told reception completes the payment from it (paymentReviewReason)
    // a refund due with money held (as cancelBooking): staff check Stripe / release the hold before refunding
    // every open link was for the old amount — except one whose Stripe page is in progress: kept, and no new link beside
    // it (R21C: a page Stripe showed open is closed after commit instead — `close` — and no longer blocks a new link)
    const { expire, inProgress, close } = await revokeLinksForNewAmount(c, owner, Number(b.id), now, pages);
    // R22A: a page kept only because Stripe could not be read about it (asked, no answer): closed best effort after
    // commit too, and revoked only once Stripe confirms. R23A NIT-1: a page read complete / processing (`kept`) is in
    // `pages`, so never retried (Stripe would refuse the expire)
    const unread = read.filter((id) => !pages.has(id));
    const retry = inProgress && unread.length ? (await c.query(`SELECT id,checkout_session_id FROM balance_payment_links WHERE owner_id=$1 AND booking_id=$2 AND status='checkout_pending' AND checkout_session_id=ANY($3::text[]) ORDER BY id`, [owner, b.id, unread])).rows.map((r) => ({ linkId: Number(r.id), sessionId: String(r.checkout_session_id) })) : [];
    const held = Number(after.balance_cents) > 0 || quote.refundDueCents > 0 ? await paymentReview(c, owner, Number(b.id)) : null;
    const paymentReviewReason = Number(after.balance_cents) > 0 ? held : null;
    const paymentUnderReview = Boolean(paymentReviewReason);
    const reviewed = paymentReviewReason === "authorization" ? { el: " · ανοιχτή εγγύηση κάρτας: δεν δημιουργήθηκε σύνδεσμος πληρωμής — εισπράξτε ή αποδεσμεύστε την", en: " · open card hold: no payment link made — capture or release it" } : paymentUnderReview ? await heldMoneyNotice(c, owner, Number(b.id), "balance") : quote.refundDueCents > 0 && held ? await heldMoneyNotice(c, owner, Number(b.id), "refund") : { el: "", en: "" };
    // R21C: a balance due beside a page in progress: staff told why no new link was made; R22B: a refund due too (the
    // page may still be paid — check it before refunding)
    const paymentInProgress = Number(after.balance_cents) > 0 && !paymentUnderReview && inProgress;
    // R23 N1: a refund due (no balance): the page may still be paid — check Stripe before refunding
    const busy = inProgress && paymentInProgress ? CHECKOUT_IN_PROGRESS_NO_LINK : inProgress && quote.refundDueCents > 0 ? CHECKOUT_IN_PROGRESS_BEFORE_REFUND : { el: "", en: "" };
    const review = { el: `${reviewed.el}${busy.el}`, en: `${reviewed.en}${busy.en}` };
    await pushNotification(c, owner, { kind: "direct_booking", titleEl: `Αλλαγή ημερομηνιών από τον επισκέπτη: ${b.reference} · ${checkIn} – ${checkOut} · νέο σύνολο ${euro(Number(after.total_cents))}${refund}${check.el}${review.el}`, titleEn: `Guest changed dates: ${b.reference} · ${checkIn} – ${checkOut} · new total ${euro(Number(after.total_cents))}${quote.refundDueCents > 0 ? ` · refund due ${euro(quote.refundDueCents)}` : ""}${check.en}${review.en}`, link: `/pms/reservations/${b.id}` });
    // Owner 26/12/2026: the guest's «modification» message (new dates, room, amounts, new free-cancellation deadline) and
    // the hotel's notification (+ «refund due» when the change leaves money to give back) — with the change, one per change
    await afterBookingChange(c, owner, Number(b.id), before, { source: "guest", actorLabel: String(b.guest_name ?? "") });
    await refundDueAlert(c, owner, Number(b.id), { source: "guest", actorLabel: String(b.guest_name ?? ""), refundCents: quote.refundDueCents, reason: "Αλλαγή ημερομηνιών από τον επισκέπτη", changeKey: `${b.check_in}|${b.check_out}>${checkIn}|${checkOut}` });
    let payUrl: string | null = null;
    if (Number(after.balance_cents) > 0 && !paymentUnderReview && !inProgress) {
      const payToken = newOpaqueToken();
      await c.query(`INSERT INTO balance_payment_links(owner_id,booking_id,token_hash,status,expires_at,created_at) VALUES($1,$2,$3,'active',$4,$5)`, [owner, b.id, hashToken(payToken), Date.parse(`${checkOut}T00:00:00Z`) + 3 * 86_400_000, now]);
      payUrl = `/pay-balance?token=${payToken}&lang=${lang}`;
    }
    // R22B NIT-1: no link only because a page is in progress — the guest is told a payment page is already in progress (R23A NIT-6: neutral, it may not be paid)
    return { booking: after, quote, payUrl, paymentUnderReview, paymentReviewReason, paymentInProgress: paymentInProgress && !payUrl, expire, close, retry, reference: String(b.reference), bookingId: Number(b.id) };
  });
  await expireCheckoutSessions(env().PMS_OWNER_ID, expire);
  // R22A: the change is committed — a failure here (DB, notification) is logged, never a failed change for the guest;
  // a page left checkout_pending is settled by the stale-page path
  if (close.length || retry.length) await closeOldPages(close, retry, reference, bookingId).catch((e) => console.error("Guest date change: closing the old payment pages failed", e));
  doorCodeFollows(bookingId);
  return result;
}

/**
 * Review 26/12/2026: after a committed guest change (new dates / room, cancellation) the smart-lock door code follows
 * at once instead of at the next cron pass. Best effort, never awaited, never fails the guest's change (loaded lazily:
 * the door-code worker is only needed here).
 */
function doorCodeFollows(bookingId: number) {
  void import("@/lib/smart-locks").then((m) => m.syncBookingDoorCodeSoon(env().PMS_OWNER_ID, bookingId)).catch(() => undefined);
}

/** R21C: before applyChange's transaction — the Stripe state of the booking's balance pages in progress (none read: an empty map); `ids`: the pages asked about. */
async function balancePageStates(token: string): Promise<{ ids: string[]; states: Map<string, CheckoutPageState> }> {
  const b = await bookingForToken(db(), token);
  if (!b) return { ids: [], states: new Map() };
  const ids = (await db().query(`SELECT checkout_session_id FROM balance_payment_links WHERE owner_id=$1 AND booking_id=$2 AND status='checkout_pending' AND checkout_session_id IS NOT NULL`, [env().PMS_OWNER_ID, b.id])).rows.map((r) => String(r.checkout_session_id));
  return { ids, states: ids.length ? await checkoutPageStates(env().PMS_OWNER_ID, ids) : new Map() };
}

/**
 * R21C: after applyChange commits — the open pages for the old amount are closed at Stripe, then their links revoked. One
 * Stripe would not close (just completed, Stripe not answering): its link stays checkout_pending — the new link cannot be
 * paid beside it (checkoutInProgress) and the stale-page path settles it — and staff are told.
 * R22A: `retry` — pages Stripe could not be read about (kept, no new link made): closed best effort; one Stripe closed is
 * revoked and staff are told to send the guest a link for the new balance — R23A NIT-2: only when nothing on the booking
 * is still in progress after the revokes (checkoutInProgress: no new link could be paid yet); one it would not close
 * stays kept (silently: staff were already told a payment is in progress).
 */
async function closeOldPages(close: { linkId: number; sessionId: string }[], retry: { linkId: number; sessionId: string }[], reference: string, bookingId: number) {
  const owner = env().PMS_OWNER_ID;
  const closed = new Set((await expireCheckoutSessions(owner, [...close, ...retry].map((p) => p.sessionId))) ?? []);
  await revokeClosedPages(db(), owner, [...close, ...retry].filter((p) => closed.has(p.sessionId)));
  if (retry.some((p) => closed.has(p.sessionId)) && !(await checkoutInProgress(db(), owner, bookingId, Date.now()))) {
    await pushNotification(db(), owner, { kind: "direct_booking", titleEl: `Αλλαγή ημερομηνιών από τον επισκέπτη: ${reference} · η σελίδα πληρωμής για το παλιό ποσό έκλεισε στο Stripe — στείλτε στον επισκέπτη σύνδεσμο για το νέο υπόλοιπο`.slice(0, 300), titleEn: `Guest changed dates: ${reference} · the payment page for the old amount was closed at Stripe — send the guest a link for the new balance`.slice(0, 300), link: `/pms/reservations/${bookingId}` });
  }
  if (close.some((p) => !closed.has(p.sessionId))) {
    await pushNotification(db(), owner, { kind: "direct_booking", titleEl: `Αλλαγή ημερομηνιών από τον επισκέπτη: ${reference} · η σελίδα πληρωμής για το παλιό ποσό δεν έκλεισε στο Stripe — παραμένει σε εξέλιξη έως την ολοκλήρωση ή τη λήξη της· ο νέος σύνδεσμος πληρώνεται μετά· ελέγξτε μετά την ολοκλήρωση`.slice(0, 300), titleEn: `Guest changed dates: ${reference} · the payment page for the old amount could not be closed at Stripe — it stays in progress until it completes or expires; the new link can be paid after; check once it completes`.slice(0, 300), link: `/pms/reservations/${bookingId}` });
  }
}

/** Cancel per the policy: free cancellation flags a refund of what was paid to reception; otherwise nothing is refunded. */
export async function cancelBooking(token: string) {
  const { expire, ...result } = await withTransaction(async (c) => {
    const b = await bookingForToken(c, token, true);
    if (!b) throw Error("INVALID_TOKEN");
    const policy = policyFor(b);
    if (!policy.canCancel) throw Error("NOT_ALLOWED");
    const owner = env().PMS_OWNER_ID, now = Date.now();
    await c.query(`UPDATE bookings SET status='cancelled',cancelled_at=$1,version=version+1 WHERE owner_id=$2 AND id=$3`, [now, owner, b.id]);
    // R22B: a balance page in progress (may still be paid) — read before the links are revoked; staff told below
    const busy = (await checkoutInProgress(c, owner, Number(b.id), now)) ? CHECKOUT_IN_PROGRESS_BEFORE_REFUND : { el: "", en: "" };
    const expire = await revokeOpenBalanceLinks(c, owner, Number(b.id));
    const after = (await c.query(`SELECT * FROM bookings WHERE owner_id=$1 AND id=$2`, [owner, b.id])).rows[0];
    await c.query(`INSERT INTO reservation_audit(owner_id,booking_id,actor_id,action,before_json,after_json,created_at) VALUES($1,$2,'guest','guest_cancel',$3,$4,$5)`, [owner, b.id, JSON.stringify(b), JSON.stringify({ ...after, cancellation: { source: "guest", reason: "Ακύρωση από τον επισκέπτη (Η κράτησή μου)" } }), now]);
    await enqueueAvailability(c, owner, String(b.check_in), String(b.check_out), "guest_cancel");
    await queueGuestMessage(c, owner, b, "cancellation", cancellationPayload(b, "guest_request", null, hotelToday()));
    // Owner 26/12/2026: the hotel's notification (+ «refund due» under the free-cancellation policy), with the cancellation
    await afterBookingCancel(c, owner, Number(b.id), { source: "guest", actorLabel: String(b.guest_name ?? ""), reason: "Ακύρωση από τον επισκέπτη (Η κράτησή μου)", refundCents: policy.refundCents });
    const feeKept = policy.refundCents > 0 && policy.cardFeeCents > 0;
    const refundEl = policy.refundCents > 0 ? ` · ΕΠΙΣΤΡΟΦΗ ${euro(policy.refundCents)} (δωρεάν ακύρωση${feeKept ? ` · η χρέωση επεξεργασίας κάρτας ${euro(policy.cardFeeCents)} δεν επιστρέφεται` : ""})` : " · χωρίς επιστροφή";
    const refundEn = policy.refundCents > 0 ? ` · REFUND ${euro(policy.refundCents)} (free cancellation${feeKept ? `; the card processing fee of ${euro(policy.cardFeeCents)} is non-refundable` : ""})` : " · no refund";
    // a card charge with an unknown result (scripts/payment-progress-core UNKNOWN_CHARGE_NOTICE: the guest may have paid
    // more or less than the folio shows — check Stripe before any refund), a dispute / closed-check hold, and an open card
    // hold of the stay (staff release it, never automatically here)
    const held = await heldMoneyNotice(c, owner, Number(b.id), "refund");
    await pushNotification(c, owner, { kind: "direct_booking", titleEl: `Ακύρωση από τον επισκέπτη: ${b.reference} · ${b.guest_name}${refundEl}${held.el}${busy.el}`, titleEn: `Guest cancelled: ${b.reference} · ${b.guest_name}${refundEn}${held.en}${busy.en}`, link: `/pms/reservations/${b.id}` });
    return { booking: after, refundCents: policy.refundCents, cardFeeCents: policy.refundCents > 0 ? policy.cardFeeCents : 0, expire };
  });
  await expireCheckoutSessions(env().PMS_OWNER_ID, expire);
  doorCodeFollows(Number(result.booking?.id));
  return result;
}

/**
 * Guest app on the phone: a sign-in that lasts until the day after check-out (noon), so the app opens straight into
 * the booking. Made only from a valid token of the same booking; cancelled / past stays get none.
 */
export async function rememberGuest(token: string): Promise<{ token: string; expiresAt: number } | null> {
  const b = token.length >= 32 && token.length <= 200 ? await bookingForToken(db(), token) : null;
  if (!b || !["confirmed", "checked_in"].includes(String(b.status))) return null;
  const expiresAt = Date.parse(`${b.check_out}T10:00:00Z`) + 86_400_000;
  if (expiresAt <= Date.now()) return null;
  const long = newOpaqueToken();
  await db().query(`INSERT INTO booking_manage_tokens(owner_id,booking_id,token_hash,status,expires_at,created_by,created_at) VALUES($1,$2,$3,'active',$4,'guest-app',$5)`, [env().PMS_OWNER_ID, b.id, hashToken(long), expiresAt, Date.now()]);
  return { token: long, expiresAt };
}
