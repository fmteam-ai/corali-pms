// T26 (+ taxes / mandatory fees, Phase A go-live): ONE price for the same stay everywhere, on the real schema (PGlite):
//   booking form (GET /api/public/availability + the form's own sum) = checkout (POST /api/public/checkout: total,
//   payable, booking session) = the amount sent to Stripe = the guest's date-change quote for the same stay = the
//   reception's new-reservation quote (POST /api/pms/reservations/quote → lib/reception-quote.ts).
// The stay: one night (the 20 % one-night surcharge), the climate resilience fee and a cleaning fee (mandatory charges),
// one extra, the card processing fee 0.3 % (owner decision: option A, charge). Deposit 30 % vs last-minute full payment.
/* eslint-disable @typescript-eslint/no-explicit-any -- dynamic modules loaded from source for PGlite tests */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  addDays, availabilityModule, availabilityRoute, bookingRow, checkoutBody, checkoutRoute, depositPolicy, fulfillment, o, plain, postJson,
  receptionModule, selfServiceModule, setup, stripeCalls, stripeOptionsModule, tapeChart,
} from "./helpers/booking-modules.ts";

const FEE = { mode: "charge", value: 0.3, type: "percent" };
const IN = "2027-07-10", OUT = "2027-07-11";

async function withExtraAndSurcharge(t: Awaited<ReturnType<typeof setup>>) {
  await t.database.query(`INSERT INTO one_night_surcharges(owner_id,percent,active,updated_at) VALUES($1,20,1,1)`, [o]);
  const extra = await t.database.query<{ id: number }>(`INSERT INTO extras(owner_id,code,name,price_cents,pricing_mode,active,created_at) VALUES($1,'basket','Welcome basket',1500,'per_stay',1,1) RETURNING id`, [o]);
  return Number(extra.rows[0].id);
}

/** What the booking form shows for this stay (app/book/booking-form.tsx: plan + extras + charges + card fee; pay now). */
async function formQuote(t: Awaited<ReturnType<typeof setup>>, availability: Record<string, any>, checkIn: string, checkOut: string, extraIds: number[]) {
  const r = await availabilityRoute(t.pool, availability, depositPolicy, FEE).GET(new Request(`https://booking.example/api/public/availability?checkIn=${checkIn}&checkOut=${checkOut}&adults=2&children=0&rooms=1&lang=el`)) as Response;
  const j = await r.json() as Record<string, any>;
  assert.equal(r.status, 200, JSON.stringify(j));
  const room = j.rooms.find((x: any) => x.roomType === "double"), plan = room.plans.find((p: any) => p.key === "flexible");
  const extras = j.extras.filter((x: any) => extraIds.includes(x.id)).reduce((s: number, x: any) => s + x.price_cents, 0);
  const charges = j.charges.reduce((s: number, x: any) => s + x.total_cents, 0);
  const subtotal = plan.totalCents + extras + charges, cardFee = stripeOptionsModule.cardFeeCents(subtotal, j.cardPayment.fee), total = subtotal + cardFee;
  const payNow = plan.terms.fullPrepayment || plan.terms.payNowCents >= plan.totalCents ? total : Math.round(total * plan.terms.payNowPercent / 100);
  return { j, room, plan, extras, charges, cardFee, total, payNow };
}

test("T26: one-night stay — form = checkout = Stripe amount = reception quote; fee lines (climate, cleaning, card 0.3 %) identical", async () => {
  const t = await setup(2);
  const extraId = await withExtraAndSurcharge(t);
  const availability = availabilityModule(t.pool);
  const f = await formQuote(t, availability, IN, OUT, [extraId]);

  // The one-night surcharge is in the room price the form shows: +20 % on the same room without it.
  assert.equal(f.room.oneNightSurchargePercent, 20);
  await t.database.query(`UPDATE one_night_surcharges SET active=0`);
  const noSurcharge = plain(await availability.publicAvailability({ ownerId: o, checkIn: IN, checkOut: OUT, adults: 2, children: 0, rooms: 1, lang: "el" })) as any;
  await t.database.query(`UPDATE one_night_surcharges SET active=1`);
  const base = noSurcharge.rooms[0].plans.find((p: any) => p.key === "flexible").totalCents;
  assert.equal(f.plan.totalCents, Math.round(base * 1.2), `surcharge: ${base} → ${f.plan.totalCents}`);
  assert.equal(noSurcharge.rooms[0].oneNightSurchargePercent, 0);

  // Taxes / mandatory fees: the lines the guest sees.
  assert.deepEqual(f.j.charges.map((c: any) => [c.name, c.category, c.total_cents]), [["Cleaning", "fee", 2500], ["Climate resilience fee", "climate_resilience", 150]]);
  assert.equal(f.extras, 1500);
  assert.deepEqual(f.j.cardPayment.fee, FEE);
  assert.equal(f.cardFee, Math.round((f.plan.totalCents + 1500 + 2650) * 0.003));
  assert.ok(f.cardFee > 0);

  // Reception's new reservation (before the checkout holds room 1): same room price, same charges, no card / extra.
  const reception = plain(await receptionModule(t.pool, availability, depositPolicy).receptionQuote(o, { roomId: 1, checkIn: IN, checkOut: OUT, adults: 2, children: 0 })) as any;
  assert.deepEqual(reception.warnings, []);
  assert.equal(reception.oneNightSurchargePercent, 20);
  const rPlan = reception.plans.find((p: any) => p.key === "flexible");
  assert.equal(rPlan.roomCents, f.plan.totalCents, "reception room price = public room price (incl. one-night surcharge)");
  assert.deepEqual(reception.charges.map((c: any) => [c.name, c.totalCents, c.climate]), [["Cleaning", 2500, false], ["Climate resilience fee", 150, true]]);
  assert.equal(rPlan.totalCents, f.total - f.extras - f.cardFee, "reception total = public total without the extra and the card fee");

  // Checkout: the exact total the form showed, the same payable, and that amount is what Stripe is asked to charge.
  stripeCalls.length = 0;
  const r = await postJson(checkoutRoute(t.pool, availability, depositPolicy, FEE), "https://booking.example/api/public/checkout", checkoutBody({ selectedExtraIds: [extraId], expectedTotalCents: f.total }));
  const j = await r.json() as Record<string, any>;
  assert.equal(r.status, 200, JSON.stringify(j));
  assert.equal(j.totalCents, f.total);
  assert.equal(j.payNowCents, f.payNow, "deposit 30 % of the whole total (card fee included), as the form says");
  assert.equal(f.payNow, Math.round(f.total * 0.3));
  const s = (await t.pool.query(`SELECT * FROM booking_sessions WHERE owner_id=$1`, [o])).rows[0];
  assert.deepEqual([Number(s.total_cents), Number(s.payable_cents), Number(s.room_subtotal_cents), Number(s.extras_cents), Number(s.charges_cents)], [f.total, f.payNow, f.plan.totalCents, 1500, 2650 + f.cardFee]);
  assert.deepEqual(JSON.parse(s.charge_breakdown).map((c: any) => [c.category, c.total_cents]), [["fee", 2500], ["climate_resilience", 150], ["card_fee", f.cardFee]]);
  assert.equal(stripeCalls.length, 1);
  const sent = stripeCalls[0].params;
  assert.equal(sent.mode, "payment");
  assert.deepEqual(sent.line_items.map((l: any) => [l.quantity, l.price_data.currency, l.price_data.unit_amount]), [[1, "eur", f.payNow]]);

  // A form total that differs by one cent is refused with the new price, and no Stripe session is created.
  stripeCalls.length = 0;
  const stale = await postJson(checkoutRoute(t.pool, availability, depositPolicy, FEE), "https://booking.example/api/public/checkout", checkoutBody({ roomIds: [2], selectedExtraIds: [extraId], expectedTotalCents: f.total - 1 }));
  assert.equal(stale.status, 409);
  const sj = await stale.json() as Record<string, any>;
  assert.equal(sj.error, "PRICE_CHANGED");
  assert.equal(sj.totalCents, f.total);
  assert.equal(stripeCalls.length, 0);
});

test("T26: guest date change to the same one-night stay is quoted at the same room price and fees (card fee, extras: not re-priced)", async () => {
  const t = await setup(1);
  const extraId = await withExtraAndSurcharge(t);
  const availability = availabilityModule(t.pool);
  // Booked online for 2 nights (no surcharge), paid in full, fulfilled with the real folio.
  const two = await formQuote(t, availability, IN, addDays(IN, 2), [extraId]);
  const r = await postJson(checkoutRoute(t.pool, availability, { ...depositPolicy, fullPayment: true }, FEE), "https://booking.example/api/public/checkout", checkoutBody({ checkOut: addDays(IN, 2), selectedExtraIds: [extraId], expectedTotalCents: two.total }));
  assert.equal(r.status, 200, await r.clone().text());
  const s = (await t.pool.query(`SELECT * FROM booking_sessions WHERE owner_id=$1`, [o])).rows[0];
  await fulfillment.fulfillBookingSession(t.pool, o, s, { provider: "stripe", reference: `pi_${s.id}`, amountCents: Number(s.payable_cents) });
  const b = (await t.pool.query(`SELECT * FROM bookings WHERE owner_id=$1`, [o])).rows[0];
  assert.equal(Number(b.total_cents), two.total);

  // What a new guest would pay for the one-night stay (the booking's own room does not block itself).
  const one = plain(await availability.publicAvailability({ ownerId: o, checkIn: IN, checkOut: OUT, adults: 2, children: 0, rooms: 1, lang: "el", excludeBookingId: Number(b.id) })) as any;
  const onePlan = one.rooms[0].plans.find((p: any) => p.key === "flexible");
  assert.equal(one.rooms[0].oneNightSurchargePercent, 20);
  const oneCharges = one.charges.reduce((a: number, c: any) => a + c.total_cents, 0);
  const oneFee = stripeOptionsModule.cardFeeCents(onePlan.totalCents + 1500 + oneCharges, FEE);
  const oneTotal = onePlan.totalCents + 1500 + oneCharges + oneFee;

  const self = selfServiceModule(t.pool, availability);
  const q = await self.quoteChange(t.pool, await bookingRow(t.pool, self, b.id), IN, OUT, "el");
  assert.equal(q.ok, true, JSON.stringify(q));
  assert.equal(q.nights, 1);
  assert.equal(q.roomCents, onePlan.totalCents, "same room price, one-night surcharge included");
  assert.deepEqual(plain(q.chargesByCategory), { tax: 150, fee: 2500 }, "climate fee for one night, cleaning unchanged");
  assert.equal(q.chargesCents, oneCharges);
  assert.equal(q.chargesNotAdjusted, false);
  // By design the card fee paid at booking is neither re-priced nor credited, and the extra stays: the quoted new total
  // is the one-night public price with the card fee the guest already paid instead of the new one.
  assert.equal(q.newTotalCents - two.cardFee, oneTotal - oneFee);
  assert.equal(q.differenceCents, q.newTotalCents - two.total);
  assert.equal(q.refundDueCents, two.total - q.newTotalCents, "fully paid → the difference is due back");
});

test("T26 / fees: last-minute stays pay the whole total now (form, checkout and Stripe agree); a summer stay pays the 30 % deposit", async () => {
  const today = tapeChart.hotelToday();
  const lastIn = addDays(today, 3), lastOut = addDays(today, 4);
  const t = await setup(1);
  const extraId = await withExtraAndSurcharge(t);
  const availability = availabilityModule(t.pool);
  const f = await formQuote(t, availability, lastIn, lastOut, [extraId]);
  assert.equal(f.j.lastMinute, true);
  assert.equal(f.plan.terms.payNowPercent, 100);
  assert.equal(f.payNow, f.total, "the form says: the whole amount now");
  stripeCalls.length = 0;
  const r = await postJson(checkoutRoute(t.pool, availability, depositPolicy, FEE), "https://booking.example/api/public/checkout", checkoutBody({ checkIn: lastIn, checkOut: lastOut, selectedExtraIds: [extraId], expectedTotalCents: f.total }));
  const j = await r.json() as Record<string, any>;
  assert.equal(r.status, 200, JSON.stringify(j));
  assert.deepEqual([j.totalCents, j.payNowCents], [f.total, f.total]);
  assert.equal(stripeCalls[0].params.line_items[0].price_data.unit_amount, f.total);
  const s = (await t.pool.query(`SELECT payable_cents,total_cents FROM booking_sessions WHERE owner_id=$1`, [o])).rows[0];
  assert.deepEqual([Number(s.payable_cents), Number(s.total_cents)], [f.total, f.total]);

  const summer = await formQuote(t, availability, IN, OUT, []);
  assert.equal(summer.j.lastMinute, false);
  assert.equal(summer.plan.terms.payNowPercent, 30);
  assert.equal(summer.payNow, Math.round(summer.total * 0.3));
});

test("T26 finding: lib/commercial/rates.ts «current price» is the nightly season/base rate, without the one-night surcharge (staff-side consumers only)", () => {
  const rates = readFileSync("lib/commercial/rates.ts", "utf8");
  assert.doesNotMatch(rates, /oneNight|one_night|withSurcharge/);
  // Its consumers: revenue report reference rate, AI pricing / suggestions (nightly rates), PMS assistant (occupancy only).
  assert.match(readFileSync("app/pms/reports/revenue/page.tsx", "utf8"), /lowestRatePerNight\(n\)/);
  assert.doesNotMatch(readFileSync("lib/pms-assistant.ts", "utf8"), /rateCents/);
  // The guest-facing prices all come from publicAvailability (the surcharge applied there).
  assert.match(readFileSync("lib/public-rate.ts", "utf8"), /withSurcharge\(base,oneNightPercent\)/);
  for (const file of ["app/api/public/checkout/route.ts", "app/api/public/availability/route.ts", "lib/reception-quote.ts", "lib/guest-self-service.ts"]) assert.match(readFileSync(file, "utf8"), /publicAvailability\(/, file);
});
