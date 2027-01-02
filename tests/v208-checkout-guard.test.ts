// v208 (owner 26/12/2026): the booking engine form sends the total it displayed; the checkout compares it with the
// server's total and, when anything changed in between (room rate, card fee, a tax / mandatory charge, the promo code's
// value), answers PRICE_CHANGED with the new total and breakdown — and creates no session and no Stripe checkout. A room
// taken in between is ROOM_UNAVAILABLE. A closed period («Κλείσιμο κρατήσεων») refuses availability and checkout
// (HOTEL_CLOSED). Each selected extra is kept on the session and becomes its own folio line + a staff order to prepare.
// Real checkout route and booking engine (lib/public-rate.ts) against the real schema (PGlite), Stripe stubbed.
/* eslint-disable @typescript-eslint/no-explicit-any -- dynamic modules loaded from source for PGlite tests */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { createRequire } from "node:module";
import ts from "typescript";
import { PGlite } from "@electric-sql/pglite";

const require = createRequire(import.meta.url);
function moduleFromSource(path: string, dependencies: Record<string, unknown> = {}) {
  const compiled = ts.transpileModule(readFileSync(path, "utf8"), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  const exports: Record<string, unknown> = {};
  vm.runInNewContext(compiled, { exports, require: (name: string) => (name in dependencies ? dependencies[name] : require(name)), console: { ...console, error: () => undefined }, Date, JSON, String, Number, Math, Map, Set, Array, Error, Promise, Object, Buffer, Intl, crypto, BigInt, Response, URL, performance }, { filename: path });
  return exports as Record<string, any>;
}
type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, any>[]; rowCount: number }> };
const adapter = (d: { query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[]; affectedRows?: number }> }): Q => ({ query: async (sql, params = []) => { const r = await d.query(sql, params); return { rows: r.rows as Record<string, any>[], rowCount: r.affectedRows || r.rows.length }; } });
const plain = <T>(x: T): T => JSON.parse(JSON.stringify(x));

const o = "hotel-corali", IN = "2027-07-10", OUT = "2027-07-14";
const party = moduleFromSource("lib/booking-party-core.ts");
const tapeChart = moduleFromSource("lib/tape-chart.ts");
const stripeFulfillment = moduleFromSource("lib/stripe-fulfillment.ts");
const folio = moduleFromSource("lib/folio.ts");
const folioDb = moduleFromSource("lib/folio-db.ts", { "@/lib/folio": folio });
const fulfillment = moduleFromSource("lib/booking-fulfillment.ts", { "@/lib/folio-db": folioDb, "@/lib/pms-notifications": { pushNotification: async () => 1 }, "@/lib/stripe-fulfillment": stripeFulfillment, "@/lib/channel-sync": { enqueueAvailability: async () => undefined } });
const paymentPolicy = moduleFromSource("lib/payment-policy.ts", { "./tape-chart.ts": tapeChart });
const env = (extra: Record<string, unknown> = {}) => ({ env: () => ({ PMS_OWNER_ID: o, PUBLIC_BOOKING_MODE: "live", BOOKING_ORIGIN: "https://booking.example", ...extra }) });
const stripeOptions = (fee: Record<string, unknown> = { mode: "none", value: 0, type: "percent" }) => ({ paymentType: "capture", submitType: "auto", automaticMethods: true, futureUsage: false, extendedAuth: false, companyName: "Corali", imageUrl: null, metadata: {}, checkoutNote: {}, fee });
class FakeStripe { checkout = { sessions: { create: async () => ({ id: `cs_${crypto.randomUUID()}`, url: "https://checkout.stripe.example/pay" }) } }; customers = { create: async () => ({ id: "cus_1" }) }; }

function availabilityModule(pool: Q) {
  const db = { db: () => pool, withTransaction: async (fn: (c: Q) => Promise<unknown>) => fn(pool) };
  return moduleFromSource("lib/public-rate.ts", { "@/lib/db": db, "@/lib/booking-i18n": moduleFromSource("lib/booking-i18n.ts"), "@/lib/room-pricing": moduleFromSource("lib/room-pricing.ts"), "@/lib/direct-pricing": moduleFromSource("lib/direct-pricing.ts"), "@/lib/amenity-icons": moduleFromSource("lib/amenity-icons.ts"), "@/lib/tape-chart": tapeChart, "@/lib/season-rates": moduleFromSource("lib/season-rates.ts"), "@/lib/min-stay": moduleFromSource("lib/min-stay.ts"), "@/lib/climate-fee": moduleFromSource("lib/climate-fee.ts"), "@/lib/room-card": moduleFromSource("lib/room-card.ts"), "@/lib/offers": moduleFromSource("lib/offers.ts") });
}
function checkoutRoute(pool: Q, availability: Record<string, any>, policy: Record<string, unknown>, holds?: unknown, fee?: Record<string, unknown>) {
  return moduleFromSource("app/api/public/checkout/route.ts", {
    stripe: { default: FakeStripe }, "@/lib/payment-wait-i18n": moduleFromSource("lib/payment-wait-i18n.ts"), "@/lib/env": env(), "@/lib/db": { db: () => pool, withTransaction: async (fn: (c: Q) => Promise<unknown>) => fn(pool) }, "@/lib/public-rate": availability,
    "@/lib/payment-policy-db": { getPaymentPolicy: async () => policy }, "@/lib/payment-policy": paymentPolicy, "@/lib/booking-i18n": moduleFromSource("lib/booking-i18n.ts"),
    "@/lib/provider-connections": { stripeCredentials: async () => ({ secretKey: "sk_test_x", options: stripeOptions(fee) }) }, "@/lib/stripe-options": moduleFromSource("lib/stripe-options.ts"),
    "@/lib/request-limit": { allowAttempt: async () => true, clientIp: () => "203.0.113.1" }, "@/lib/booking-session-lifecycle": { checkoutLimits: { perIp: 99, perEmail: 99, windowMs: 1, blockMs: 1 } },
    "../../../../scripts/room-hold-core.mjs": holds ?? require("../scripts/room-hold-core.mjs"), "../../../../scripts/room-type-inventory-core.mjs": require("../scripts/room-type-inventory-core.mjs"), "@/lib/booking-gate-core": { gateForStay: () => ({ open: true }), loadBookingGate: async () => ({}) }, "@/lib/tape-chart": tapeChart,
    "@/lib/marketing/booking-links-core": moduleFromSource("lib/marketing/booking-links-core.ts"), "@/lib/booking-party-core": party, "@/lib/booking-access-db": { bookingAccessRequired: async () => true },
  });
}
const checkoutBody = (x: Record<string, unknown>) => ({ checkIn: IN, checkOut: OUT, adults: 2, children: 0, rooms: 1, roomType: "double", roomIds: [1], ratePlanKey: "flexible", selectedExtraIds: [], language: "el", guestFirstName: "Anna", guestLastName: "G", guestEmail: "anna@example.com", guestPhone: "+300000000", country: "GR", specialRequests: "", accessAcknowledged: true, policyAccepted: true, ...x });
const post = (route: Record<string, any>, body: unknown) => route.POST(new Request("https://booking.example/api/public/checkout", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })) as Promise<Response>;


const full = { fullPayment: true, depositPercent: 30, balanceDueDays: 0, fullPaymentWindowActive: false, fullPaymentDaysBeforeArrival: 0 };
async function setup() {
  const database = new PGlite();
  await database.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const pool = adapter(database);
  for (let i = 1; i <= 2; i++) await database.query(`INSERT INTO rooms(id,owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,$2,$3,'double',2,1,10000,'available')`, [i, o, `10${i}`]);
  await database.query(`INSERT INTO rate_plans(owner_id,plan_key,name,adjustment_percent,payment_policy) VALUES($1,'flexible','Flexible',0,'flexible')`, [o]);
  await database.query(`INSERT INTO mandatory_charges(owner_id,name,category,amount_cents,calculation_mode,active,created_at) VALUES($1,'Climate resilience fee','climate_resilience',150,'per_room_night',1,1)`, [o]);
  await database.query(`INSERT INTO extras(id,owner_id,code,name,name_el,name_en,price_cents,pricing_mode,active,created_at) VALUES(1,$1,'BRK','Πρωινό','Πρωινό','Breakfast',1200,'per_person',1,1),(2,$1,'BIKE','Ποδήλατο','Ποδήλατο','Bike',2000,'per_stay',1,1)`, [o]);
  await database.query(`INSERT INTO coupons(owner_id,code,discount_type,discount_value,valid_from,valid_to,active,created_at,combinable) VALUES($1,'TEN','fixed',1000,'2026-01-01','2027-12-31',1,1,1)`, [o]);
  return { database, pool };
}
type T = Awaited<ReturnType<typeof setup>>;
const sessions = async (t: T) => Number((await t.pool.query(`SELECT COUNT(*)::int AS n FROM booking_sessions WHERE owner_id=$1`, [o])).rows[0].n);
async function attempt(t: T, body: Record<string, unknown>, fee?: Record<string, unknown>) {
  const r = await post(checkoutRoute(t.pool, availabilityModule(t.pool), full, undefined, fee), checkoutBody(body));
  return { status: r.status, j: await r.json() as Record<string, any> };
}
/** What the form displayed: the server total of the same request (a mismatching total returns it, without a session). */
async function displayed(t: T, body: Record<string, unknown>, fee?: Record<string, unknown>) {
  const { status, j } = await attempt(t, { ...body, expectedTotalCents: 0 }, fee);
  assert.equal(status, 409, JSON.stringify(j));
  assert.equal(j.error, "PRICE_CHANGED");
  return Number(j.totalCents);
}

test("PRICE_CHANGED: the displayed total is accepted as is; nothing created on a mismatch", async () => {
  const t = await setup();
  const body = { selectedExtraIds: [1, 2] };
  const shown = await displayed(t, body);
  // 4 nights × 100 € + breakfast 12 € × 2 guests + bike 20 € + climate fee 1,50 € × 4
  assert.equal(shown, 40000 + 2400 + 2000 + 600);
  assert.equal(await sessions(t), 0, "the probe created no session");
  const off = await attempt(t, { ...body, expectedTotalCents: shown - 7 });
  assert.equal(off.status, 409);
  assert.equal(off.j.error, "PRICE_CHANGED");
  assert.equal(off.j.totalCents, shown);
  assert.equal(off.j.expectedTotalCents, shown - 7);
  // the breakdown adds up to the total: room + each extra + each charge + card fee
  const b = off.j.breakdown;
  assert.equal(b.roomCents + b.extras.reduce((a: number, x: any) => a + x.totalCents, 0) + b.charges.reduce((a: number, x: any) => a + x.totalCents, 0) + b.cardFeeCents, shown);
  assert.deepEqual(b.extras.map((x: any) => [x.id, x.quantity, x.totalCents]), [[1, 2, 2400], [2, 1, 2000]]);
  assert.equal(await sessions(t), 0, "no session, no Stripe checkout");
  const ok = await attempt(t, { ...body, expectedTotalCents: shown });
  assert.equal(ok.status, 200, JSON.stringify(ok.j));
  assert.equal(ok.j.totalCents, shown);
  assert.equal(await sessions(t), 1);
  // without expectedTotalCents (older pages) the checkout goes on as before
  const legacy = await attempt(t, { roomIds: [2] });
  assert.equal(legacy.status, 200, JSON.stringify(legacy.j));
});

test("PRICE_CHANGED for each cause: room rate, card fee, mandatory charge (tax), promo code value", async () => {
  const causes: [string, (t: T) => Promise<void>, Record<string, unknown> | undefined, Record<string, unknown> | undefined][] = [
    ["room rate", async (t) => { await t.database.query(`UPDATE rooms SET base_rate_cents=10007 WHERE owner_id=$1`, [o]); }, undefined, undefined],
    ["mandatory charge", async (t) => { await t.database.query(`UPDATE mandatory_charges SET amount_cents=200 WHERE owner_id=$1`, [o]); }, undefined, undefined],
    ["promo code", async (t) => { await t.database.query(`UPDATE coupons SET discount_value=1500 WHERE owner_id=$1`, [o]); }, undefined, undefined],
  ];
  for (const [name, change] of causes) {
    const t = await setup();
    const body = name === "promo code" ? { couponCode: "TEN" } : {};
    const shown = await displayed(t, body);
    await change(t);
    const r = await attempt(t, { ...body, expectedTotalCents: shown });
    assert.equal(r.status, 409, `${name}: ${JSON.stringify(r.j)}`);
    assert.equal(r.j.error, "PRICE_CHANGED", name);
    assert.notEqual(r.j.totalCents, shown, name);
    assert.equal(await sessions(t), 0, `${name}: no session`);
    // the guest confirms the new price: it goes through
    const again = await attempt(t, { ...body, expectedTotalCents: r.j.totalCents });
    assert.equal(again.status, 200, `${name}: ${JSON.stringify(again.j)}`);
  }
  // card fee switched on between display and payment
  const t = await setup();
  const shown = await displayed(t, {});
  const fee = { mode: "charge", value: 3, type: "percent" };
  const r = await attempt(t, { expectedTotalCents: shown }, fee);
  assert.equal(r.status, 409, JSON.stringify(r.j));
  assert.equal(r.j.error, "PRICE_CHANGED");
  assert.ok(r.j.breakdown.cardFeeCents > 0, "the new card fee is in the breakdown");
  assert.equal(r.j.totalCents, shown + r.j.breakdown.cardFeeCents);
  assert.equal(await sessions(t), 0);
});

test("availability changed: the room taken in between is ROOM_UNAVAILABLE, never a session", async () => {
  const t = await setup();
  const shown = await displayed(t, {});
  await t.database.query(`INSERT INTO bookings(owner_id,reference,guest_name,room_id,check_in,check_out,status,total_cents,balance_cents,created_at) VALUES($1,'X1','Other',1,$2,$3,'confirmed',1,1,1)`, [o, IN, OUT]);
  const r = await attempt(t, { expectedTotalCents: shown });
  assert.equal(r.status, 409, JSON.stringify(r.j));
  assert.equal(r.j.error, "ROOM_UNAVAILABLE");
  assert.equal(await sessions(t), 0);
});

test("closed period: availability answers closed (message, reopening day, first open dates) and checkout refuses HOTEL_CLOSED", async () => {
  const t = await setup();
  await t.database.query(`INSERT INTO booking_restrictions(owner_id,name,starts_on,ends_on,minimum_stay,room_codes,rate_plan_keys,priority,active,stop_sell,kind,guest_message,created_at,updated_at) VALUES($1,'Κλείσιμο κρατήσεων','2027-07-12','2027-07-20',1,'[]','[]',0,1,1,'closed_period','Ανοίγουμε ξανά σύντομα',1,1)`, [o]);
  const availability = availabilityModule(t.pool);
  const a = plain(await availability.publicAvailability({ ownerId: o, checkIn: IN, checkOut: OUT, adults: 2, children: 0, rooms: 1, lang: "el", couponCode: null })) as any;
  assert.equal(a.rooms.length, 0, "nothing bookable");
  assert.equal(a.closed.from, "2027-07-12");
  assert.equal(a.closed.to, "2027-07-20");
  assert.equal(a.closed.reopensOn, "2027-07-21");
  assert.equal(a.closed.message, "Ανοίγουμε ξανά σύντομα");
  assert.ok(a.closed.suggestion.checkIn >= "2027-07-21", JSON.stringify(a.closed.suggestion));
  assert.match(a.closed.notice, /Ανοίγουμε ξανά σύντομα/);
  const r = await attempt(t, {});
  assert.equal(r.status, 409);
  assert.equal(r.j.error, "HOTEL_CLOSED");
  assert.equal(await sessions(t), 0);
  // switched off → bookable again; before / after the period untouched
  const before = plain(await availability.publicAvailability({ ownerId: o, checkIn: "2027-07-08", checkOut: "2027-07-12", adults: 2, children: 0, rooms: 1, lang: "en", couponCode: null })) as any;
  assert.equal(before.closed, null);
  assert.ok(before.rooms.length > 0);
  await t.database.query(`UPDATE booking_restrictions SET active=0 WHERE owner_id=$1`, [o]);
  const open = await attempt(t, {});
  assert.equal(open.status, 200, JSON.stringify(open.j));
});

test("extras: each selected extra is stored on the session and becomes its own folio line (× qty) + a staff order to prepare", async () => {
  const t = await setup();
  const r = await attempt(t, { selectedExtraIds: [1, 2] });
  assert.equal(r.status, 200, JSON.stringify(r.j));
  const s = (await t.pool.query(`SELECT * FROM booking_sessions WHERE owner_id=$1`, [o])).rows[0];
  assert.deepEqual(JSON.parse(s.extras_breakdown).map((x: any) => [x.id, x.quantity, x.totalCents]), [[1, 2, 2400], [2, 1, 2000]]);
  await fulfillment.fulfillBookingSession(t.pool, o, s, { provider: "stripe", reference: `pi_${s.id}`, amountCents: Number(s.payable_cents) });
  const b = (await t.pool.query(`SELECT * FROM bookings WHERE owner_id=$1`, [o])).rows[0];
  const lines = (await t.pool.query(`SELECT description,amount_cents FROM folio_entries WHERE owner_id=$1 AND booking_id=$2 AND category='extra' ORDER BY id`, [o, b.id])).rows;
  assert.deepEqual(lines.map((l: any) => [l.description, Number(l.amount_cents)]), [["Πρωινό / Breakfast × 2", 2400], ["Ποδήλατο / Bike", 2000]]);
  const orders = (await t.pool.query(`SELECT kind,status,source,extra_id,quantity,amount_cents,service_date,folio_entry_id FROM guest_orders WHERE owner_id=$1 AND booking_id=$2 ORDER BY id`, [o, b.id])).rows;
  assert.equal(orders.length, 2);
  assert.deepEqual(orders.map((x: any) => [x.kind, x.status, x.source, Number(x.extra_id), Number(x.quantity), Number(x.amount_cents), x.service_date]), [["extra", "confirmed", "booking", 1, 2, 2400, IN], ["extra", "confirmed", "booking", 2, 1, 2000, IN]]);
  assert.ok(orders.every((x: any) => Number(x.folio_entry_id) > 0), "linked to their folio line");
  // the booking total is unchanged: room + extras + climate fee
  assert.equal(Number(b.total_cents), 40000 + 4400 + 600);
});

test("extras: a free extra (price 0) still gets its staff order to prepare — no folio line", async () => {
  const t = await setup();
  await t.pool.query(`INSERT INTO extras(id,owner_id,code,name,name_el,name_en,price_cents,pricing_mode,active,created_at) VALUES(3,$1,'WELCOME','Καλωσόρισμα','Καλωσόρισμα','Welcome drink',0,'per_stay',1,1)`, [o]);
  const r = await attempt(t, { selectedExtraIds: [2, 3] });
  assert.equal(r.status, 200, JSON.stringify(r.j));
  const s = (await t.pool.query(`SELECT * FROM booking_sessions WHERE owner_id=$1`, [o])).rows[0];
  await fulfillment.fulfillBookingSession(t.pool, o, s, { provider: "stripe", reference: `pi_${s.id}`, amountCents: Number(s.payable_cents) });
  const b = (await t.pool.query(`SELECT * FROM bookings WHERE owner_id=$1`, [o])).rows[0];
  const lines = (await t.pool.query(`SELECT description,amount_cents FROM folio_entries WHERE owner_id=$1 AND booking_id=$2 AND category='extra' ORDER BY id`, [o, b.id])).rows;
  assert.deepEqual(lines.map((l: any) => [l.description, Number(l.amount_cents)]), [["Ποδήλατο / Bike", 2000]], "no €0 folio line");
  const orders = (await t.pool.query(`SELECT extra_id,quantity,amount_cents,status,folio_entry_id FROM guest_orders WHERE owner_id=$1 AND booking_id=$2 ORDER BY id`, [o, b.id])).rows;
  assert.deepEqual(orders.map((x: any) => [Number(x.extra_id), Number(x.amount_cents), x.status, x.folio_entry_id === null]), [[2, 2000, "confirmed", false], [3, 0, "confirmed", true]]);
  // a room's 0 share of a PAID extra is not «free» (no order from rounding); a free one is, in every room
  const rooms = plain(fulfillment.allocateOnlineRooms({ total_cents: 20001, room_subtotal_cents: 20000, extras_cents: 1, charge_breakdown: "[]", room_prices_json: null, check_in: IN, check_out: OUT, extras_breakdown: JSON.stringify([{ id: 1, name: "A", totalCents: 1, quantity: 1 }, { id: 3, name: "F", totalCents: 0, quantity: 1 }]) }, [1, 2], [{ adults: 1, children: 0 }, { adults: 1, children: 0 }], 0)) as any[];
  assert.deepEqual(rooms.map((x) => x.extraItems.map((i: any) => [i.extraId, i.amountCents, i.free === true])), [[[1, 1, false], [3, 0, true]], [[1, 0, false], [3, 0, true]]]);
});
