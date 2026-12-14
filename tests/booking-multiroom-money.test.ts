// Multi-room public bookings, residuals of review finding 3 (see tests/booking-guest-split.test.ts):
// 1. more rooms than adults (1 adult / 2 rooms) left a room's reservation without an adult: refused by the quote, by
//    checkout and by the search form, with the same rule (lib/booking-party-core.ts);
// 2. the money was split evenly per room while per-person charges depend on each room's guests, so a later guest date
//    change of one room (quoteChange, a one-room quote) charged / credited a difference that was never there.
// Checked end to end against the real schema (PGlite): the real checkout route (Stripe stubbed) → fulfilment with the
// real folio → quoteChange of each split room.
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
const errors = moduleFromSource("lib/booking-errors-core.ts");
const tapeChart = moduleFromSource("lib/tape-chart.ts");
const stripeFulfillment = moduleFromSource("lib/stripe-fulfillment.ts");
const folio = moduleFromSource("lib/folio.ts");
const folioDb = moduleFromSource("lib/folio-db.ts", { "@/lib/folio": folio });
const fulfillment = moduleFromSource("lib/booking-fulfillment.ts", { "@/lib/folio-db": folioDb, "@/lib/pms-notifications": { pushNotification: async () => 1 }, "@/lib/stripe-fulfillment": stripeFulfillment, "@/lib/channel-sync": { enqueueAvailability: async () => undefined } });
const paymentPolicy = moduleFromSource("lib/payment-policy.ts", { "./tape-chart.ts": tapeChart });
const noCall = (name: string) => () => { throw new Error(`${name} must not be called`); };
const env = (extra: Record<string, unknown> = {}) => ({ env: () => ({ PMS_OWNER_ID: o, PUBLIC_BOOKING_MODE: "live", BOOKING_ORIGIN: "https://booking.example", ...extra }) });
const stripeOptions = { paymentType: "capture", submitType: "auto", automaticMethods: true, futureUsage: false, extendedAuth: false, companyName: "Corali", imageUrl: null, metadata: {}, checkoutNote: {}, fee: { mode: "none", value: 0, type: "percent" } };
class FakeStripe { checkout = { sessions: { create: async () => ({ id: `cs_${crypto.randomUUID()}`, url: "https://checkout.stripe.example/pay" }) } }; customers = { create: async () => ({ id: "cus_1" }) }; }

function availabilityModule(pool: Q) {
  const db = { db: () => pool, withTransaction: async (fn: (c: Q) => Promise<unknown>) => fn(pool) };
  return moduleFromSource("lib/public-rate.ts", { "@/lib/db": db, "@/lib/booking-i18n": moduleFromSource("lib/booking-i18n.ts"), "@/lib/room-pricing": moduleFromSource("lib/room-pricing.ts"), "@/lib/direct-pricing": moduleFromSource("lib/direct-pricing.ts"), "@/lib/amenity-icons": moduleFromSource("lib/amenity-icons.ts"), "@/lib/tape-chart": tapeChart, "@/lib/season-rates": moduleFromSource("lib/season-rates.ts"), "@/lib/min-stay": moduleFromSource("lib/min-stay.ts"), "@/lib/climate-fee": moduleFromSource("lib/climate-fee.ts"), "@/lib/room-card": moduleFromSource("lib/room-card.ts"), "@/lib/offers": moduleFromSource("lib/offers.ts") });
}
function checkoutRoute(pool: Q, availability: Record<string, any>, policy: Record<string, unknown>, holds?: unknown) {
  return moduleFromSource("app/api/public/checkout/route.ts", {
    stripe: { default: FakeStripe }, "@/lib/env": env(), "@/lib/db": { db: () => pool, withTransaction: async (fn: (c: Q) => Promise<unknown>) => fn(pool) }, "@/lib/public-rate": availability,
    "@/lib/payment-policy-db": { getPaymentPolicy: async () => policy }, "@/lib/payment-policy": paymentPolicy, "@/lib/booking-i18n": moduleFromSource("lib/booking-i18n.ts"),
    "@/lib/provider-connections": { stripeCredentials: async () => ({ secretKey: "sk_test_x", options: stripeOptions }) }, "@/lib/stripe-options": moduleFromSource("lib/stripe-options.ts"),
    "@/lib/request-limit": { allowAttempt: async () => true, clientIp: () => "203.0.113.1" }, "@/lib/booking-session-lifecycle": { checkoutLimits: { perIp: 99, perEmail: 99, windowMs: 1, blockMs: 1 } },
    "../../../../scripts/room-hold-core.mjs": holds ?? require("../scripts/room-hold-core.mjs"), "@/lib/booking-gate-core": { gateForStay: () => ({ open: true }), loadBookingGate: async () => ({}) }, "@/lib/tape-chart": tapeChart,
    "@/lib/marketing/booking-links-core": moduleFromSource("lib/marketing/booking-links-core.ts"), "@/lib/booking-party-core": party,
  });
}
const checkoutBody = (x: Record<string, unknown>) => ({ checkIn: IN, checkOut: OUT, adults: 2, children: 0, rooms: 1, roomType: "double", roomIds: [1], ratePlanKey: "flexible", selectedExtraIds: [], language: "el", guestFirstName: "Anna", guestLastName: "G", guestEmail: "anna@example.com", guestPhone: "+300000000", country: "GR", specialRequests: "", accessAcknowledged: true, policyAccepted: true, ...x });
const post = (route: Record<string, any>, body: unknown) => route.POST(new Request("https://booking.example/api/public/checkout", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })) as Promise<Response>;

async function setup(rooms: number) {
  const database = new PGlite();
  await database.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const pool = adapter(database);
  for (let i = 1; i <= rooms; i++) await database.query(`INSERT INTO rooms(id,owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,$2,$3,'double',2,1,10000,'available')`, [i, o, `10${i}`]);
  await database.query(`INSERT INTO rate_plans(owner_id,plan_key,name,adjustment_percent,payment_policy) VALUES($1,'flexible','Flexible',0,'flexible')`, [o]);
  // Per-person pricing: a charge per guest (the case of the review), plus a per-room-night climate fee.
  await database.query(`INSERT INTO mandatory_charges(owner_id,name,category,amount_cents,calculation_mode,active,created_at) VALUES($1,'Cleaning','fee',2500,'per_person',1,1),($1,'Climate resilience fee','climate_resilience',150,'per_room_night',1,1)`, [o]);
  return { database, pool };
}

// ───────────── 1. more rooms than adults ─────────────

test("party rule: never more rooms than adults (shared by form, quote and checkout)", () => {
  assert.equal(party.roomsExceedAdults(1, 2), true);
  assert.equal(party.roomsExceedAdults(2, 2), false);
  assert.equal(party.roomsExceedAdults(4, 3), false);
  assert.equal(party.maxRoomsFor(1, 5), 1);
  assert.equal(party.maxRoomsFor(3, 5), 3);
  assert.equal(party.maxRoomsFor(10, 5), 5);
  assert.deepEqual(plain(errors.checkoutErrorKey(400, "ROOMS_EXCEED_ADULTS")), { key: "roomsExceedAdults", refresh: false });
  assert.match(errors.checkoutErrorText("el", "roomsExceedAdults", "g"), /τουλάχιστον έναν ενήλικα/);
  assert.match(errors.checkoutErrorText("en", "roomsExceedAdults", "g"), /at least one adult/);
  for (const l of ["el", "en", "fr", "de", "it", "es"]) assert.ok(errors.CHECKOUT_ERROR_TEXT[l].roomsExceedAdults.length > 20, l);
  // Marketing links never point at a party the engine refuses.
  const links = moduleFromSource("lib/marketing/booking-links-core.ts");
  const spec = { checkIn: IN, checkOut: OUT, adults: 1, children: 1, rooms: 2, lang: "en", cid: "c1", utm: { source: "ig", medium: "social", campaign: "summer" } };
  assert.ok(links.validateLinkSpec(spec, "2027-01-01").includes("INVALID_PARTY"));
  assert.ok(!links.validateLinkSpec({ ...spec, adults: 2 }, "2027-01-01").includes("INVALID_PARTY"));
});

test("1 adult / 2 rooms: refused by the quote (availability route + engine) and by checkout, with the guest's message", async () => {
  const quoteRoute = moduleFromSource("app/api/public/availability/route.ts", { "@/lib/env": env(), "@/lib/public-rate": { publicAvailability: noCall("publicAvailability") }, "@/lib/payment-policy-db": { getPaymentPolicy: async () => null }, "@/lib/payment-policy": paymentPolicy, "@/lib/booking-policy": { policyTextsFrom: () => ({}) }, "@/lib/db": { db: () => ({ query: async () => ({ rows: [] }) }) }, "@/lib/provider-connections": { stripeCredentials: async () => null }, "@/lib/booking-gate-core": { gateForStay: () => ({ open: true }), loadBookingGate: async () => ({}) }, "@/lib/tape-chart": tapeChart, "@/lib/booking-party-core": party });
  const quote = await quoteRoute.GET(new Request(`https://booking.example/api/public/availability?checkIn=${IN}&checkOut=${OUT}&adults=1&children=1&rooms=2`)) as Response;
  assert.equal(quote.status, 400);
  assert.deepEqual(await quote.json(), { ok: false, error: "ROOMS_EXCEED_ADULTS" });

  const t = await setup(2);
  const availability = availabilityModule(t.pool);
  await assert.rejects(availability.publicAvailability({ ownerId: o, checkIn: IN, checkOut: OUT, adults: 1, children: 1, rooms: 2, lang: "en" }), /ROOMS_EXCEED_ADULTS/);
  // One room keeps any party (a date change of an old booking recorded without an adult is still priced).
  assert.ok((await availability.publicAvailability({ ownerId: o, checkIn: IN, checkOut: OUT, adults: 0, children: 1, rooms: 1, lang: "en" })).rooms.length > 0);

  const route = checkoutRoute(t.pool, { publicAvailability: noCall("publicAvailability") }, { fullPayment: true, depositPercent: 30, balanceDueDays: 0, fullPaymentWindowActive: false, fullPaymentDaysBeforeArrival: 0 }, { assertRoomsFreeForHold: noCall("hold") });
  const r = await post(route, checkoutBody({ adults: 1, children: 1, rooms: 2, roomIds: [1, 2] }));
  assert.equal(r.status, 400);
  assert.deepEqual(await r.json(), { ok: false, error: "ROOMS_EXCEED_ADULTS" });
  assert.equal(Number((await t.pool.query(`SELECT count(*)::int AS n FROM booking_sessions`)).rows[0].n), 0, "no hold, no session");
  // The same message key reaches the form.
  assert.equal(errors.checkoutErrorKey(r.status, "ROOMS_EXCEED_ADULTS").key, "roomsExceedAdults");
});

test("the search form offers no more rooms than adults and shows the server's refusal", () => {
  const form = readFileSync("app/book/booking-form.tsx", "utf8");
  assert.match(form, /import \{maxRoomsFor,roomsExceedAdults\} from "@\/lib\/booking-party-core"/);
  assert.match(form, /Array\.from\(\{length:maxRoomsFor\(adults,5\)\}/, "rooms selector bounded by adults");
  assert.match(form, /if\(roomsExceedAdults\(n,roomsCount\)\)setRoomsCount\(maxRoomsFor\(n,5\)\)/, "fewer adults lowers the rooms");
  assert.match(form, /e\.message==="ROOMS_EXCEED_ADULTS"\?checkoutErrorText\(lang,"roomsExceedAdults"/);
});

// ───────────── 2. money split follows each room's own price ─────────────

test("splitProportional: exact sum, deterministic remainder (earlier room on ties), never above a room's weight", () => {
  const split = (t: number, w: number[]) => plain(fulfillment.splitProportional(t, w)) as number[];
  assert.deepEqual(split(122000, [41000, 40500, 40500]), [41000, 40500, 40500]);
  assert.deepEqual(split(100, [1, 1, 1]), [34, 33, 33]);
  assert.deepEqual(split(10, [0, 0]), [5, 5]);
  for (let i = 0; i < 2000; i++) {
    const w = Array.from({ length: 1 + (i % 5) }, (_, k) => ((i * 7919 + k * 104729) % 90000) + (k === 0 ? 1 : 0));
    const sum = w.reduce((a, b) => a + b, 0), total = (i * 31337) % (sum + 1);
    const s = split(total, w);
    assert.equal(s.reduce((a, b) => a + b, 0), total);
    s.forEach((x, k) => assert.ok(x >= 0 && x <= w[k], `room ${k}: ${x} of weight ${w[k]}`));
  }
});

async function checkoutAndFulfil(t: Awaited<ReturnType<typeof setup>>, body: Record<string, unknown>, policy: Record<string, unknown>) {
  const availability = availabilityModule(t.pool);
  const r = await post(checkoutRoute(t.pool, availability, policy), checkoutBody(body));
  const j = await r.json() as Record<string, any>;
  assert.equal(r.status, 200, JSON.stringify(j));
  const s = (await t.pool.query(`SELECT * FROM booking_sessions WHERE owner_id=$1 ORDER BY id DESC LIMIT 1`, [o])).rows[0];
  await fulfillment.fulfillBookingSession(t.pool, o, s, { provider: "stripe", reference: `pi_${s.id}`, amountCents: Number(s.payable_cents) });
  const bookings = (await t.pool.query(`SELECT * FROM bookings WHERE owner_id=$1 ORDER BY id`, [o])).rows;
  return { availability, session: s, quotedTotal: Number(j.totalCents), bookings };
}

function selfServiceModule(pool: Q, availability: Record<string, any>) {
  const db = { db: () => pool, withTransaction: async (fn: (c: Q) => Promise<unknown>) => fn(pool) };
  return moduleFromSource("lib/guest-self-service.ts", { "@/lib/channel-sync": { enqueueAvailability: async () => undefined }, "@/lib/db": db, "@/lib/env": env(), "@/lib/folio": folio, "@/lib/folio-db": { ensureFolio: async () => undefined, recalcBooking: async () => undefined }, "@/lib/guest-changes": moduleFromSource("lib/guest-changes.ts"), "@/lib/pms-notifications": { pushNotification: async () => 1 }, "@/lib/public-rate": availability, "@/lib/security/tokens": moduleFromSource("lib/security/tokens.ts"), "@/lib/guest-messages": { cancellationPayload: () => ({}), queueGuestMessage: async () => undefined }, "@/lib/tape-chart": tapeChart, "@/lib/booking-gate-core": moduleFromSource("lib/booking-gate-core.ts"), "@/lib/balance-payment": { revokeOpenBalanceLinks: async () => [] }, "@/lib/stripe-expire": { expireCheckoutSessions: async () => undefined } });
}

/** What quoteChange would charge for the same stay of this room (one-room quote for its own party) minus what its folio holds. */
async function unchangedStayDifference(t: Awaited<ReturnType<typeof setup>>, availability: Record<string, any>, b: Record<string, any>) {
  const a = await availability.publicAvailability({ ownerId: o, checkIn: String(b.check_in), checkOut: String(b.check_out), adults: Number(b.adults), children: Number(b.children), rooms: 1, lang: "en", excludeBookingId: Number(b.id), preferRoomId: Number(b.room_id) });
  const plan = a.rooms.find((r: any) => r.roomType === "double").plans.find((p: any) => p.key === "flexible");
  const charges = a.charges.reduce((sum: number, c: any) => sum + Number(c.total_cents), 0);
  const old = (await t.pool.query(`SELECT (SELECT COALESCE(sum(amount_cents),0)::bigint FROM booking_nightly_rates WHERE owner_id=$1 AND booking_id=$2) AS room, (SELECT COALESCE(sum(amount_cents),0)::bigint FROM folio_entries WHERE owner_id=$1 AND booking_id=$2 AND entry_type='charge' AND category IN ('tax','fee')) AS charges`, [o, b.id])).rows[0];
  return { own: plan.totalCents + charges, difference: plan.totalCents + charges - Number(old.room) - Number(old.charges) };
}

test("3 rooms / 4 adults, per-person charges: each room's total = its own one-room quote, the rooms sum to what was paid, date change prices no phantom difference", async () => {
  const t = await setup(3);
  const fullPayment = { fullPayment: true, depositPercent: 30, balanceDueDays: 0, fullPaymentWindowActive: false, fullPaymentDaysBeforeArrival: 0 };
  const { availability, session, quotedTotal, bookings } = await checkoutAndFulfil(t, { adults: 4, rooms: 3, roomIds: [1, 2, 3] }, fullPayment);
  // 3 × 4 nights × €100 + 4 guests × €25 + 3 rooms × 4 nights × €1.50 = 1200 + 100 + 18 = €1318.
  assert.equal(quotedTotal, 131800);
  assert.equal(Number(session.total_cents), 131800);
  assert.deepEqual(JSON.parse(session.room_prices_json), [{ roomId: 1, cents: 40000 }, { roomId: 2, cents: 40000 }, { roomId: 3, cents: 40000 }]);
  assert.deepEqual(bookings.map((b) => [Number(b.adults), Number(b.children)]), [[2, 0], [1, 0], [1, 0]]);
  // Room 1 (2 guests): 400 + 2 × 25 + 6 = €456; rooms 2 and 3 (1 guest): 400 + 25 + 6 = €431. Before: 43934 / 43933 / 43933.
  assert.deepEqual(bookings.map((b) => Number(b.total_cents)), [45600, 43100, 43100]);
  assert.equal(bookings.reduce((s, b) => s + Number(b.total_cents), 0), quotedTotal, "the rooms sum to the quoted / paid total");
  assert.deepEqual(bookings.map((b) => Number(b.balance_cents)), [0, 0, 0], "the payment follows the charge split (fully paid each)");
  const paid = (await t.pool.query(`SELECT booking_id,sum(-amount_cents)::bigint AS paid FROM folio_entries WHERE owner_id=$1 AND entry_type='payment' GROUP BY booking_id ORDER BY booking_id`, [o])).rows.map((r) => Number(r.paid));
  assert.deepEqual(paid, [45600, 43100, 43100]);
  for (const b of bookings) {
    const u = await unchangedStayDifference(t, availability, b);
    assert.equal(u.own, Number(b.total_cents), `room ${b.room_id}: total = own one-room quote`);
    assert.equal(u.difference, 0, `room ${b.room_id}: unchanged stay → no difference`);
  }
  // quoteChange itself (one night shorter, inside the stay): only the night goes, no per-person charge difference.
  const self = selfServiceModule(t.pool, availability);
  for (const b of bookings) {
    const row = (await t.pool.query(`SELECT ${self.BOOKING_COLUMNS} FROM bookings b LEFT JOIN rooms r ON r.id=b.room_id AND r.owner_id=b.owner_id WHERE b.id=$1`, [b.id])).rows[0];
    const q = await self.quoteChange(t.pool, row, IN, "2027-07-13", "en");
    assert.equal(q.ok, true, JSON.stringify(q));
    assert.equal(q.roomId, Number(b.room_id), "keeps its own room");
    assert.equal(q.differenceCents, -10000 - 150, `room ${b.room_id}: one night and its climate fee, nothing else (got ${q.differenceCents})`);
  }
});

test("promo code + deposit: rooms keep the proportional share, totals and payments sum exactly to the session, date change still neutral", async () => {
  const t = await setup(3);
  await t.database.query(`INSERT INTO coupons(owner_id,code,discount_type,discount_value,valid_from,valid_to,active,created_at,combinable) VALUES($1,'SUMMER','fixed',10001,'2026-01-01','2027-12-31',1,1,1)`, [o]);
  const deposit = { fullPayment: false, depositPercent: 33, balanceDueDays: 0, fullPaymentWindowActive: false, fullPaymentDaysBeforeArrival: 0 };
  const { availability, session, quotedTotal, bookings } = await checkoutAndFulfil(t, { adults: 4, children: 1, rooms: 3, roomIds: [3, 1, 2], couponCode: "SUMMER" }, deposit);
  assert.equal(session.coupon_code, "SUMMER");
  // 120000 − 10001 = 109999 room + 5 × 2500 + 1800 = 124299; paid now 33 %.
  assert.equal(quotedTotal, 124299);
  const paidNow = Number(session.payable_cents);
  assert.equal(paidNow, Math.round(124299 * 0.33));
  assert.deepEqual(bookings.map((b) => Number(b.room_id)), [3, 1, 2], "room_allocations order");
  assert.deepEqual(bookings.map((b) => [Number(b.adults), Number(b.children)]), [[2, 0], [1, 1], [1, 0]]);
  const totals = bookings.map((b) => Number(b.total_cents)), balances = bookings.map((b) => Number(b.balance_cents));
  assert.equal(totals.reduce((a, b) => a + b, 0), quotedTotal, "the total charged never changes");
  assert.equal(totals.reduce((a, b) => a + b, 0) - balances.reduce((a, b) => a + b, 0), paidNow, "the payment is fully allocated");
  // Own one-room prices (no code): 45600 (2 guests) / 45600 (2 guests) / 43100 (1 guest) → the code spreads proportionally.
  assert.deepEqual(totals, plain(fulfillment.splitProportional(124299, [45600, 45600, 43100])));
  assert.ok(totals[0] > totals[2]);
  for (const [i, b] of bookings.entries()) {
    const u = await unchangedStayDifference(t, availability, b);
    assert.equal(u.difference, 0, `room ${b.room_id}: unchanged stay → no difference`);
    const paid = Number((await t.pool.query(`SELECT COALESCE(sum(-amount_cents),0)::bigint AS p FROM folio_entries WHERE owner_id=$1 AND booking_id=$2 AND entry_type='payment'`, [o, b.id])).rows[0].p);
    assert.equal(paid, totals[i] - balances[i]);
    assert.ok(paid <= totals[i]);
  }
});

test("older sessions without stored room prices: room price split evenly, charges still per room, sum unchanged", () => {
  const source = { total_cents: 131800, room_subtotal_cents: 120000, extras_cents: 0, charge_breakdown: JSON.stringify([{ name: "Cleaning", category: "fee", calculation_mode: "per_person", amount_cents: 2500, total_cents: 10000 }, { name: "Climate", category: "climate_resilience", calculation_mode: "per_room_night", amount_cents: 150, total_cents: 1800 }, { name: "Card fee", category: "card_fee", total_cents: 0 }]), room_prices_json: null, check_in: IN, check_out: OUT };
  const a = plain(fulfillment.allocateOnlineRooms(source, [1, 2, 3], [{ adults: 2, children: 0 }, { adults: 1, children: 0 }, { adults: 1, children: 0 }], 131800)) as any[];
  assert.deepEqual(a.map((x) => x.totalCents), [45600, 43100, 43100]);
  assert.deepEqual(a.map((x) => x.paidCents), [45600, 43100, 43100]);
  assert.deepEqual(a[0].charges.map((c: any) => [c.category, c.amountCents]), [["fee", 5000], ["tax", 600], ["other", 0]]);
});
