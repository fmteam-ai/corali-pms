// Guest self-service on the booking engine: sign in with booking number + email, change dates or cancel within the
// reservation & cancellation policy. Money is never moved automatically here: a higher price adds to the balance
// (with a payment link), and refunds are flagged to reception, who issue them in the payment provider.
import { assertRoomsFree, roomBooked, roomHeld } from "../scripts/room-hold-core.mjs";
import type { PoolClient } from "pg";
import { enqueueAvailability } from "@/lib/channel-sync";
import { db, withTransaction } from "@/lib/db";
import { env } from "@/lib/env";
import { evenNights } from "@/lib/folio";
import { ensureFolio, recalcBooking } from "@/lib/folio-db";
import { guestChangePolicy, validNewStay } from "@/lib/guest-changes";
import { pushNotification } from "@/lib/pms-notifications";
import { revokeOpenBalanceLinks } from "@/lib/balance-payment";
import { expireCheckoutSessions } from "@/lib/stripe-expire";
import { publicAvailability } from "@/lib/public-rate";
import { hashToken, newOpaqueToken } from "@/lib/security/tokens";
import { cancellationPayload, queueGuestMessage } from "@/lib/guest-messages";
import { hotelToday } from "@/lib/tape-chart";
import { gateForStay, loadBookingGate } from "@/lib/booking-gate-core";
import type { BookingLanguage } from "@/lib/booking-i18n";

type Q = Pick<PoolClient, "query">;
const euro = (c: number) => `€${(c / 100).toFixed(2)}`;

export const BOOKING_COLUMNS = `b.id,b.reference,b.guest_name,b.guest_email,b.guest_language,b.room_id,b.check_in,b.check_out,b.status,b.total_cents,b.balance_cents,b.rate_policy,b.cancellation_days,b.adults,b.children,b.folio_initialized_at,b.created_at,b.version,b.channel,b.guest_phone,b.whatsapp_opt_in,b.refund_percent,r.room_type`;

export async function bookingForToken(q: Q, token: string, lock = false) {
  const r = await q.query(
    `SELECT ${BOOKING_COLUMNS} FROM booking_manage_tokens t JOIN bookings b ON b.id=t.booking_id AND b.owner_id=t.owner_id LEFT JOIN rooms r ON r.id=b.room_id AND r.owner_id=b.owner_id
      WHERE t.owner_id=$1 AND t.token_hash=$2 AND t.status='active' AND t.expires_at>$3 LIMIT 1${lock ? " FOR UPDATE OF b" : ""}`,
    [env().PMS_OWNER_ID, hashToken(token), Date.now()],
  );
  return r.rows[0] ?? null;
}

export function policyFor(b: Record<string, unknown>) {
  return guestChangePolicy({ status: String(b.status), checkIn: String(b.check_in), today: hotelToday(), ratePlanKey: String(b.rate_policy ?? ""), cancellationDays: Number(b.cancellation_days ?? 0), totalCents: Number(b.total_cents), balanceCents: Number(b.balance_cents), refundPercent: b.refund_percent === null || b.refund_percent === undefined ? null : Number(b.refund_percent) });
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
const DATE_CHANGE_LABEL = (name: string) => `Αλλαγή ημερομηνιών: ${name} / Date change: ${name}`;
const CLIMATE_CHANGE_LABEL = "Αλλαγή ημερομηνιών: τέλος ανθεκτικότητας / Date change: climate resilience fee";
// Before review 6 a date change posted one line per category under this label: a fee line of it belongs to the
// charges re-priced then (all those in the folio), so it counts with the matched charges.
const LEGACY_CHANGE_LABEL = "Αλλαγή ημερομηνιών: υποχρεωτικές χρεώσεις / Date change: mandatory charges";
const NOT_ADJUSTED_EL = "Το τέλος ανθεκτικότητας/υποχρεωτικές χρεώσεις δεν προσαρμόστηκαν — ελέγξτε";
const NOT_ADJUSTED_EN = "Climate fee / mandatory charges not adjusted — check";
const isClimate = (category: unknown) => /climate/.test(String(category ?? ""));
type ChargeLine = { category: "tax" | "fee"; description: string; amountCents: number };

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

export type ChangeQuote = { ok: true; roomId: number; nights: number; roomCents: number; chargesCents: number; chargesByCategory: { tax: number; fee: number }; chargeLines: ChargeLine[]; chargesNotAdjusted: boolean; differenceCents: number; newTotalCents: number; mandatoryChargesRepriced: boolean; newBalanceCents: number; refundDueCents: number; lastMinute: boolean } | { ok: false; error: "BOOKING_CLOSED" | "NOT_ALLOWED" | "INVALID_DATES" | "UNAVAILABLE" };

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
  const lines = (await q.query(`SELECT category,description,amount_cents FROM folio_entries WHERE owner_id=$1 AND booking_id=$2 AND entry_type='charge' AND category IN ('tax','fee') AND description<>$3 ORDER BY id`, [owner, b.id, CARD_FEE_LINE])).rows;
  const names = new Map((await q.query(`SELECT id,name,name_el,name_en,name_translations_json FROM mandatory_charges WHERE owner_id=$1`, [owner])).rows.map((r) => [Number(r.id), chargeNames(r)]));
  const nightsOf = (from: unknown, to: unknown) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
  const oldNights = nightsOf(b.check_in, b.check_out), newNights = nightsOf(checkIn, checkOut);
  const chargeLines: ChargeLine[] = [];
  const chargesByCategory = { tax: 0, fee: 0 };
  let oldCharges = 0, notAdjusted = false;
  // Climate fee: the per-night difference only, when the folio has the fee at all.
  const taxLines = lines.filter((l) => l.category === "tax");
  const climate = avail.charges.filter((c) => isClimate(c.category) && Number(c.total_cents) > 0);
  if (taxLines.length) {
    const oldTax = taxLines.reduce((a, l) => a + Number(l.amount_cents), 0);
    // Per charge: its total for a number of nights (a per-room-night fee is this room's; a per-night one shared by the
    // rooms of an online multi-room booking is this room's share; other modes do not depend on the nights).
    const forNights = (n: number) => climate.reduce((a, c) => {
      const mode = String(c.calculation_mode), unit = Number(c.amount_cents);
      return a + (mode === "per_room_night" ? unit * n : mode === "per_night" ? share(unit * n) : 0);
    }, 0);
    const delta = forNights(newNights) - forNights(oldNights);
    if (!climate.length && newNights !== oldNights) notAdjusted = true;
    oldCharges += oldTax;
    chargesByCategory.tax = oldTax + delta;
    if (delta !== 0) chargeLines.push({ category: "tax", description: CLIMATE_CHANGE_LABEL, amountCents: delta });
  } else if (climate.length) notAdjusted = true;
  // Other mandatory charges: one by one, only those already in the folio. Each line counts for one charge at most.
  const used = new Set<number>();
  let matched = 0, firstLabel = "";
  for (const c of avail.charges) {
    if (isClimate(c.category)) continue;
    const own = names.get(Number(c.id)) ?? new Set<string>([String(c.name)]);
    const labels = new Set([...own].map(DATE_CHANGE_LABEL));
    const mine = lines.map((l, i) => ({ l, i })).filter(({ l, i }) => l.category === "fee" && !used.has(i) && (own.has(String(l.description).trim()) || labels.has(String(l.description))));
    const newCents = ROOM_CHARGE_MODES.has(String(c.calculation_mode)) ? Number(c.total_cents) : share(Number(c.total_cents));
    if (!mine.length) { if (newCents > 0) notAdjusted = true; continue; }
    matched++;
    const label = DATE_CHANGE_LABEL([...own][0] ?? String(c.name));
    firstLabel ||= label;
    for (const { i } of mine) used.add(i);
    const oldCents = mine.reduce((a, { l }) => a + Number(l.amount_cents), 0);
    oldCharges += oldCents;
    chargesByCategory.fee += newCents;
    if (newCents !== oldCents) chargeLines.push({ category: "fee", description: label, amountCents: newCents - oldCents });
  }
  // A pre-review-6 date-change fee line belongs to the charges re-priced then: it counts with the matched ones.
  if (matched) {
    const legacy = lines.filter((l, i) => l.category === "fee" && !used.has(i) && l.description === LEGACY_CHANGE_LABEL).reduce((a, l) => a + Number(l.amount_cents), 0);
    if (legacy) {
      oldCharges += legacy;
      chargeLines.push({ category: "fee", description: firstLabel, amountCents: -legacy });
    }
  }
  const repriced = taxLines.length > 0 || matched > 0;
  const chargesCents = chargesByCategory.tax + chargesByCategory.fee;
  // Bookings never opened in the folio have no nightly lines yet: their stored total is the room price.
  const oldRoom = oldRoomPosted || Number(b.total_cents);
  const differenceCents = roomCents + chargesCents - oldRoom - oldCharges;
  const newTotalCents = Number(b.total_cents) + differenceCents;
  const paid = Math.max(0, Number(b.total_cents) - Number(b.balance_cents));
  const lastMinute = Math.round((Date.parse(`${checkIn}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000) < 7;
  return { ok: true, roomId, nights: newNights, roomCents, chargesCents, chargesByCategory, chargeLines: chargeLines.filter((l) => l.amountCents !== 0), chargesNotAdjusted: notAdjusted, differenceCents, newTotalCents, mandatoryChargesRepriced: repriced, newBalanceCents: Math.max(0, newTotalCents - paid), refundDueCents: Math.max(0, paid - newTotalCents), lastMinute };
}

/** Apply a quoted date change; the price must still match what the guest confirmed. Returns a payment link if a balance is due. */
export async function applyChange(token: string, checkIn: string, checkOut: string, expectedTotalCents: number, lang: BookingLanguage) {
  const { expire, ...result } = await withTransaction(async (c) => {
    const b = await bookingForToken(c, token, true);
    if (!b) throw Error("INVALID_TOKEN");
    const quote = await quoteChange(c, b, checkIn, checkOut, lang);
    if (!quote.ok) throw Error(quote.error);
    if (quote.newTotalCents !== expectedTotalCents) throw Error("PRICE_CHANGED");
    // Concurrent bookings (W0, directive §3): the shared lock + definition — also a guest paying online for this room
    // right now, and confirmed late check-outs.
    await assertRoomsFree(c, env().PMS_OWNER_ID, [quote.roomId], checkIn, checkOut, { now: Date.now(), exceptBookingId: Number(b.id) }).catch((e) => { throw e instanceof Error && e.message === "ROOM_UNAVAILABLE" ? Error("UNAVAILABLE") : e; });
    const owner = env().PMS_OWNER_ID, now = Date.now();
    await ensureFolio(c, owner, b);
    const before = { ...b };
    await c.query(`DELETE FROM booking_nightly_rates WHERE owner_id=$1 AND booking_id=$2`, [owner, b.id]);
    for (const n of evenNights(quote.roomCents, checkIn, checkOut)) await c.query(`INSERT INTO booking_nightly_rates(owner_id,booking_id,stay_date,amount_cents,original_cents,payer,updated_by,updated_at) VALUES($1,$2,$3,$4,$4,'guest','guest-change',$5)`, [owner, b.id, n.stay_date, n.amount_cents, now]);
    // Room nights are re-posted above (accommodation). Mandatory charges: exactly the quoted lines (see DATE_CHANGE_LABEL),
    // each in its folio category (lowered = a negative charge line), so myDATA's buckets (fiscal-core payerBuckets: tax →
    // climate fee, fee → fees) move with the charge they correct — never a «discount», which is accommodation.
    for (const line of quote.chargeLines) await c.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,category,description,amount_cents,payer,actor_id,created_at) VALUES($1,$2,'charge',$3,$4,$5,'guest','guest-change',$6)`, [owner, b.id, line.category, line.description.slice(0, 300), line.amountCents, now]);
    await c.query(`UPDATE bookings SET check_in=$1,check_out=$2,room_id=$3,version=version+1 WHERE owner_id=$4 AND id=$5`, [checkIn, checkOut, quote.roomId, owner, b.id]);
    await recalcBooking(c, owner, Number(b.id));
    const after = (await c.query(`SELECT * FROM bookings WHERE owner_id=$1 AND id=$2`, [owner, b.id])).rows[0];
    await c.query(`INSERT INTO reservation_audit(owner_id,booking_id,actor_id,action,before_json,after_json,created_at) VALUES($1,$2,'guest','guest_change_dates',$3,$4,$5)`, [owner, b.id, JSON.stringify(before), JSON.stringify(after), now]);
    await enqueueAvailability(c, owner, String(b.check_in), String(b.check_out), "guest_change");
    await enqueueAvailability(c, owner, checkIn, checkOut, "guest_change");
    const refund = quote.refundDueCents > 0 ? ` · επιστροφή ${euro(quote.refundDueCents)}` : "";
    const check = quote.chargesNotAdjusted ? { el: ` · ${NOT_ADJUSTED_EL}`, en: ` · ${NOT_ADJUSTED_EN}` } : { el: "", en: "" };
    await pushNotification(c, owner, { kind: "direct_booking", titleEl: `Αλλαγή ημερομηνιών από τον επισκέπτη: ${b.reference} · ${checkIn} – ${checkOut} · νέο σύνολο ${euro(Number(after.total_cents))}${refund}${check.el}`, titleEn: `Guest changed dates: ${b.reference} · ${checkIn} – ${checkOut} · new total ${euro(Number(after.total_cents))}${quote.refundDueCents > 0 ? ` · refund due ${euro(quote.refundDueCents)}` : ""}${check.en}`, link: `/pms/reservations/${b.id}` });
    let payUrl: string | null = null;
    // every open link (also one with a Stripe page open) was for the old amount
    const expire = await revokeOpenBalanceLinks(c, owner, Number(b.id));
    if (Number(after.balance_cents) > 0) {
      const payToken = newOpaqueToken();
      await c.query(`INSERT INTO balance_payment_links(owner_id,booking_id,token_hash,status,expires_at,created_at) VALUES($1,$2,$3,'active',$4,$5)`, [owner, b.id, hashToken(payToken), Date.parse(`${checkOut}T00:00:00Z`) + 3 * 86_400_000, now]);
      payUrl = `/pay-balance?token=${payToken}&lang=${lang}`;
    }
    return { booking: after, quote, payUrl, expire };
  });
  await expireCheckoutSessions(env().PMS_OWNER_ID, expire);
  return result;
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
    const expire = await revokeOpenBalanceLinks(c, owner, Number(b.id));
    const after = (await c.query(`SELECT * FROM bookings WHERE owner_id=$1 AND id=$2`, [owner, b.id])).rows[0];
    await c.query(`INSERT INTO reservation_audit(owner_id,booking_id,actor_id,action,before_json,after_json,created_at) VALUES($1,$2,'guest','guest_cancel',$3,$4,$5)`, [owner, b.id, JSON.stringify(b), JSON.stringify(after), now]);
    await enqueueAvailability(c, owner, String(b.check_in), String(b.check_out), "guest_cancel");
    await queueGuestMessage(c, owner, b, "cancellation", cancellationPayload(b, "guest_request", null, hotelToday()));
    const refundEl = policy.refundCents > 0 ? ` · ΕΠΙΣΤΡΟΦΗ ${euro(policy.refundCents)} (δωρεάν ακύρωση)` : " · χωρίς επιστροφή";
    const refundEn = policy.refundCents > 0 ? ` · REFUND ${euro(policy.refundCents)} (free cancellation)` : " · no refund";
    await pushNotification(c, owner, { kind: "direct_booking", titleEl: `Ακύρωση από τον επισκέπτη: ${b.reference} · ${b.guest_name}${refundEl}`, titleEn: `Guest cancelled: ${b.reference} · ${b.guest_name}${refundEn}`, link: `/pms/reservations/${b.id}` });
    return { booking: after, refundCents: policy.refundCents, expire };
  });
  await expireCheckoutSessions(env().PMS_OWNER_ID, expire);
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
