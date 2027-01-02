// Owner 26/12/2026 («πρέπει να βάλω ποσό, δεν προχωράει»): the reception's new reservation is priced by the booking
// engine itself (lib/public-rate.ts publicAvailability, the function the booking page and checkout use): nightly rates,
// seasons and offers, the one-night surcharge, the rate plans (Flexible / Non-refundable with their cancellation days and
// payment terms) and the same mandatory charges (climate resilience fee …). Never a second price calculation.
// Warnings (room taken, restriction / stop sell, closed period, minimum stay, online limit of the type) do not block: reception may still book.
import { db } from "@/lib/db";
import { publicAvailability, stayCharges } from "@/lib/public-rate";
import { getPaymentPolicy } from "@/lib/payment-policy-db";
import { calculatePayment, planPaymentTerms } from "@/lib/payment-policy";
import type { BookingLanguage } from "@/lib/booking-i18n";
import { stayClosure } from "@/lib/closed-periods-db";
import { isClimateFee } from "@/lib/climate-fee";

export type ReceptionWarning = "NO_ROOM" | "ROOM_UNAVAILABLE" | "OUT_OF_ORDER" | "CAPACITY" | "MIN_STAY" | "RESTRICTED" | "CLOSED" | "NO_PRICE" | "LONG_STAY" | "ONLINE_LIMIT";
export type ReceptionCharge = { id: number; name: string; category: string; calculationMode: string; multiplier: number; unitCents: number; totalCents: number; climate: boolean };
export type ReceptionPlan = { key: string; name: string; roomCents: number; totalCents: number; cancellationDays: number; refundPercent: number; paymentPolicy: string; restricted: boolean; depositCents: number; depositPercent: number; fullPayment: boolean; balanceAtHotel: boolean };
export type ReceptionQuote = {
  nights: number;
  room: { id: number; code: string; roomType: string; free: boolean } | null;
  plans: ReceptionPlan[];
  charges: ReceptionCharge[];
  chargesCents: number;
  oneNightSurchargePercent: number;
  minNights: number;
  closed: { from: string; to: string; reopensOn: string; message: string } | null;
  warnings: ReceptionWarning[];
};

const MAX_ENGINE_NIGHTS = 60;

export async function receptionQuote(ownerId: string, input: { roomId: number | null; checkIn: string; checkOut: string; adults: number; children: number; lang?: BookingLanguage }): Promise<ReceptionQuote> {
  const lang = input.lang ?? "el";
  const nights = Math.round((Date.parse(`${input.checkOut}T00:00:00Z`) - Date.parse(`${input.checkIn}T00:00:00Z`)) / 86_400_000);
  if (!Number.isFinite(nights) || nights < 1) throw new Error("INVALID_DATES");
  const persons = Math.max(1, input.adults) + Math.max(0, input.children);
  const warnings: ReceptionWarning[] = [];
  const roomRow = input.roomId ? (await db().query(`SELECT id,code,room_type,capacity,operational_status FROM rooms WHERE owner_id=$1 AND id=$2 AND active=1`, [ownerId, input.roomId])).rows[0] : null;
  if (input.roomId && !roomRow) throw new Error("INVALID_ROOM");
  if (!roomRow) warnings.push("NO_ROOM");
  if (roomRow && String(roomRow.operational_status) === "out_of_order") warnings.push("OUT_OF_ORDER");
  if (roomRow && Number(roomRow.capacity) < persons) warnings.push("CAPACITY");
  const charges = (await stayCharges(ownerId, input.checkIn, input.checkOut, 1, persons, lang)).map((c) => ({ id: c.id, name: String(c.name), category: String(c.category ?? ""), calculationMode: String(c.calculation_mode), multiplier: Number(c.multiplier), unitCents: Number(c.amount_cents), totalCents: Number(c.total_cents), climate: isClimateFee(c as never) }));
  const chargesCents = charges.reduce((a, c) => a + c.totalCents, 0);
  // Review 26/12/2026: the closed period is read on its own (lib/closed-periods-db.ts), for a stay of any length — the
  // same check the create route makes — so a long stay (no engine price) still shows it and its override box.
  const closure = await stayClosure(db(), ownerId, input.checkIn, input.checkOut);
  const closed = closure ? { from: closure.from, to: closure.to, reopensOn: closure.reopensOn, message: closure.message } : null;
  if (closed) warnings.push("CLOSED");
  const base = { nights, charges, chargesCents, oneNightSurchargePercent: 0, minNights: 1, closed };
  const roomInfo = roomRow ? { id: Number(roomRow.id), code: String(roomRow.code), roomType: String(roomRow.room_type), free: false } : null;
  if (nights > MAX_ENGINE_NIGHTS) return { ...base, room: roomInfo, plans: [], warnings: [...warnings, "LONG_STAY"] };
  const avail = await publicAvailability({ ownerId, checkIn: input.checkIn, checkOut: input.checkOut, adults: Math.max(1, input.adults), children: Math.max(0, input.children), rooms: 1, lang, couponCode: null, preferRoomId: roomRow ? Number(roomRow.id) : null, staffQuote: true });
  if (!roomRow) return { ...base, room: null, plans: [], warnings };
  // With rooms=1 and the room preferred, the category lists this room first when it is free for the stay (not booked,
  // not on a checkout hold, ready, large enough); otherwise the category is priced from another free room of it.
  const entry = avail.rooms.find((r) => r.roomType === roomRow.room_type);
  const free = Boolean(entry && entry.roomIds[0] === Number(roomRow.id));
  if (!free && !warnings.includes("CAPACITY")) warnings.push("ROOM_UNAVAILABLE");
  if (!entry) return { ...base, room: { ...roomInfo!, free }, plans: [], warnings: [...warnings, "NO_PRICE"] };
  if (entry.minNights > nights) warnings.push("MIN_STAY");
  // Owner 02/01/2027: the room type's online limit (PMS → Δωμάτια → Τύποι δωματίων) is reached on a night of the stay.
  // Reception may still sell the room (the limit is for online sales); it only sees the warning.
  if (entry.onlineLimitReached) warnings.push("ONLINE_LIMIT");
  const policy = await getPaymentPolicy(ownerId);
  const plans: ReceptionPlan[] = entry.plans.map((p) => {
    const terms = planPaymentTerms(policy, p.payment, p.cancellationDays), total = p.totalCents + chargesCents, pay = calculatePayment(total, input.checkIn, terms.policy);
    return { key: p.key, name: p.name, roomCents: p.totalCents, totalCents: total, cancellationDays: p.cancellationDays, refundPercent: p.refundPercent, paymentPolicy: String(p.paymentPolicy ?? p.key), restricted: Boolean(p.restricted), depositCents: pay.payableNowCents, depositPercent: pay.mode === "full" ? 100 : terms.policy.depositPercent, fullPayment: pay.mode === "full", balanceAtHotel: terms.atHotel };
  });
  if (plans.some((p) => p.restricted) && !closed) warnings.push("RESTRICTED");
  return { ...base, oneNightSurchargePercent: Number(entry.oneNightSurchargePercent) || 0, minNights: Number(entry.minNights) || 1, room: { ...roomInfo!, free }, plans, warnings };
}
