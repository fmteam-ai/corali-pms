// Multi-room public bookings, residuals of review finding 3 (see tests/booking-guest-split.test.ts):
// 1. more rooms than adults (1 adult / 2 rooms) left a room's reservation without an adult: refused by the quote, by
//    checkout and by the search form, with the same rule (lib/booking-party-core.ts);
// 2. the money was split evenly per room while per-person charges depend on each room's guests, so a later guest date
//    change of one room (quoteChange, a one-room quote) charged / credited a difference that was never there.
// Checked end to end against the real schema (PGlite): the real checkout route (Stripe stubbed) → fulfilment with the
// real folio → quoteChange of each split room.
/* eslint-disable @typescript-eslint/no-explicit-any -- dynamic modules loaded from source for PGlite tests */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import test from "node:test";
import vm from "node:vm";
import { createRequire } from "node:module";
import ts from "typescript";
import { PGlite } from "@electric-sql/pglite";
import * as progress from "../scripts/payment-progress-core.mjs";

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
const waitTexts = moduleFromSource("lib/payment-wait-i18n.ts");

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
const stripeOptions = (fee: Record<string, unknown> = { mode: "none", value: 0, type: "percent" }) => ({ paymentType: "capture", submitType: "auto", automaticMethods: true, futureUsage: false, extendedAuth: false, companyName: "Corali", imageUrl: null, metadata: {}, checkoutNote: {}, fee });
class FakeStripe { checkout = { sessions: { create: async () => ({ id: `cs_${crypto.randomUUID()}`, url: "https://checkout.stripe.example/pay" }) } }; customers = { create: async () => ({ id: "cus_1" }) }; }

function availabilityModule(pool: Q) {
  const db = { db: () => pool, withTransaction: async (fn: (c: Q) => Promise<unknown>) => fn(pool) };
  return moduleFromSource("lib/public-rate.ts", { "@/lib/db": db, "@/lib/booking-i18n": moduleFromSource("lib/booking-i18n.ts"), "@/lib/room-pricing": moduleFromSource("lib/room-pricing.ts"), "@/lib/direct-pricing": moduleFromSource("lib/direct-pricing.ts"), "@/lib/amenity-icons": moduleFromSource("lib/amenity-icons.ts"), "@/lib/tape-chart": tapeChart, "@/lib/season-rates": moduleFromSource("lib/season-rates.ts"), "@/lib/min-stay": moduleFromSource("lib/min-stay.ts"), "@/lib/climate-fee": moduleFromSource("lib/climate-fee.ts"), "@/lib/room-card": moduleFromSource("lib/room-card.ts"), "@/lib/offers": moduleFromSource("lib/offers.ts") });
}
function checkoutRoute(pool: Q, availability: Record<string, any>, policy: Record<string, unknown>, holds?: unknown, fee?: Record<string, unknown>) {
  return moduleFromSource("app/api/public/checkout/route.ts", {
    stripe: { default: FakeStripe }, "@/lib/env": env(), "@/lib/db": { db: () => pool, withTransaction: async (fn: (c: Q) => Promise<unknown>) => fn(pool) }, "@/lib/public-rate": availability,
    "@/lib/payment-policy-db": { getPaymentPolicy: async () => policy }, "@/lib/payment-policy": paymentPolicy, "@/lib/booking-i18n": moduleFromSource("lib/booking-i18n.ts"),
    "@/lib/provider-connections": { stripeCredentials: async () => ({ secretKey: "sk_test_x", options: stripeOptions(fee) }) }, "@/lib/stripe-options": moduleFromSource("lib/stripe-options.ts"),
    "@/lib/request-limit": { allowAttempt: async () => true, clientIp: () => "203.0.113.1" }, "@/lib/booking-session-lifecycle": { checkoutLimits: { perIp: 99, perEmail: 99, windowMs: 1, blockMs: 1 } },
    "../../../../scripts/room-hold-core.mjs": holds ?? require("../scripts/room-hold-core.mjs"), "../../../../scripts/room-type-inventory-core.mjs": require("../scripts/room-type-inventory-core.mjs"), "@/lib/booking-gate-core": { gateForStay: () => ({ open: true }), loadBookingGate: async () => ({}) }, "@/lib/tape-chart": tapeChart,
    "@/lib/marketing/booking-links-core": moduleFromSource("lib/marketing/booking-links-core.ts"), "@/lib/booking-party-core": party, "@/lib/booking-access-db": { bookingAccessRequired: async () => true }, "@/lib/payment-wait-i18n": waitTexts,
  });
}
const checkoutBody = (x: Record<string, unknown>) => ({ checkIn: IN, checkOut: OUT, adults: 2, children: 0, rooms: 1, roomType: "double", roomIds: [1], ratePlanKey: "flexible", selectedExtraIds: [], language: "el", guestFirstName: "Anna", guestLastName: "G", guestEmail: "anna@example.com", guestPhone: "+300000000", country: "GR", specialRequests: "", accessAcknowledged: true, policyAccepted: true, ...x });
const post = (route: Record<string, any>, body: unknown) => route.POST(new Request("https://booking.example/api/public/checkout", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })) as Promise<Response>;

const DEFAULT_CHARGES = `($1,'Cleaning','fee',2500,'per_person',1,1),($1,'Climate resilience fee','climate_resilience',150,'per_room_night',1,1)`;
async function setup(rooms: number, charges = DEFAULT_CHARGES) {
  const database = new PGlite();
  await database.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const pool = adapter(database);
  for (let i = 1; i <= rooms; i++) await database.query(`INSERT INTO rooms(id,owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,$2,$3,'double',2,1,10000,'available')`, [i, o, `10${i}`]);
  await database.query(`INSERT INTO rate_plans(owner_id,plan_key,name,adjustment_percent,payment_policy) VALUES($1,'flexible','Flexible',0,'flexible')`, [o]);
  // Per-person pricing: a charge per guest (the case of the review), plus a per-room-night climate fee.
  if (charges) await database.query(`INSERT INTO mandatory_charges(owner_id,name,category,amount_cents,calculation_mode,active,created_at) VALUES${charges}`, [o]);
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
  const quoteRoute = moduleFromSource("app/api/public/availability/route.ts", { "@/lib/env": env(), "@/lib/public-rate": { publicAvailability: noCall("publicAvailability") }, "@/lib/payment-policy-db": { getPaymentPolicy: async () => null }, "@/lib/payment-policy": paymentPolicy, "@/lib/booking-policy": { policyTextsFrom: () => ({}) }, "@/lib/db": { db: () => ({ query: async () => ({ rows: [] }) }) }, "@/lib/provider-connections": { stripeCredentials: async () => null }, "@/lib/booking-gate-core": { gateForStay: () => ({ open: true }), loadBookingGate: async () => ({}) }, "@/lib/tape-chart": tapeChart, "@/lib/booking-party-core": party, "@/lib/booking-access-db": { bookingAccessConfigOrDefault: async () => ({}), bookingAccessNotice: () => ({}) } });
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

async function checkoutAndFulfil(t: Awaited<ReturnType<typeof setup>>, body: Record<string, unknown>, policy: Record<string, unknown>, fee?: Record<string, unknown>) {
  const availability = availabilityModule(t.pool);
  const r = await post(checkoutRoute(t.pool, availability, policy, undefined, fee), checkoutBody(body));
  const j = await r.json() as Record<string, any>;
  assert.equal(r.status, 200, JSON.stringify(j));
  const s = (await t.pool.query(`SELECT * FROM booking_sessions WHERE owner_id=$1 ORDER BY id DESC LIMIT 1`, [o])).rows[0];
  await fulfillment.fulfillBookingSession(t.pool, o, s, { provider: "stripe", reference: `pi_${s.id}`, amountCents: Number(s.payable_cents) });
  const bookings = (await t.pool.query(`SELECT * FROM bookings WHERE owner_id=$1 ORDER BY id`, [o])).rows;
  return { availability, session: s, quotedTotal: Number(j.totalCents), bookings };
}

function selfServiceModule(pool: Q, availability: Record<string, any>, extraEnv: Record<string, unknown> = {}, notices: { titleEl: string; titleEn: string }[] = [], ledger: Record<string, any> = { ensureFolio: async () => undefined, recalcBooking: async () => undefined }, balancePayment: Record<string, any> = { revokeOpenBalanceLinks: async () => [], revokeLinksForNewAmount: async () => ({ expire: [], inProgress: false, close: [] }) }, stripeExpire: Record<string, any> = { expireCheckoutSessions: async () => [], checkoutPageStates: async () => new Map() }, tx: { inTx: boolean } = { inTx: false }) {
  const db = { db: () => pool, withTransaction: async (fn: (c: Q) => Promise<unknown>) => { tx.inTx = true; try { return await fn(pool); } finally { tx.inTx = false; } } };
  return moduleFromSource("lib/guest-self-service.ts", { "@/lib/ota-booking": moduleFromSource("lib/ota-booking.ts"), "@/lib/climate-fee": moduleFromSource("lib/climate-fee.ts"), "@/lib/channel-sync": { enqueueAvailability: async () => undefined }, "@/lib/db": db, "@/lib/env": env(extraEnv), "@/lib/folio": folio, "@/lib/folio-db": ledger, "@/lib/guest-changes": moduleFromSource("lib/guest-changes.ts"), "@/lib/pms-notifications": { pushNotification: async (_c: unknown, _o: unknown, n: { titleEl: string; titleEn: string }) => { notices.push(n); return 1; } }, "@/lib/public-rate": availability, "@/lib/security/tokens": moduleFromSource("lib/security/tokens.ts"), "@/lib/guest-messages": { cancellationPayload: () => ({}), queueGuestMessage: async () => undefined }, "@/lib/tape-chart": tapeChart, "@/lib/booking-gate-core": moduleFromSource("lib/booking-gate-core.ts"), "@/lib/balance-payment": balancePayment, "@/lib/stripe-expire": stripeExpire });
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

test("promo code + deposit: the code is in the room nights (as for one room, no discount line), per type the rooms sum to the quote, payments sum exactly", async () => {
  const t = await setup(3);
  await t.database.query(`INSERT INTO coupons(owner_id,code,discount_type,discount_value,valid_from,valid_to,active,created_at,combinable) VALUES($1,'SUMMER','fixed',10001,'2026-01-01','2027-12-31',1,1,1)`, [o]);
  const deposit = { fullPayment: false, depositPercent: 33, balanceDueDays: 0, fullPaymentWindowActive: false, fullPaymentDaysBeforeArrival: 0 };
  const { availability, session, quotedTotal, bookings } = await checkoutAndFulfil(t, { adults: 4, children: 1, rooms: 3, roomIds: [3, 1, 2], couponCode: "SUMMER" }, deposit);
  assert.equal(session.coupon_code, "SUMMER");
  // 120000 − 10001 = 109999 room + 5 × 2500 + 1800 = 124299; paid now 33 %.
  assert.equal(quotedTotal, 124299);
  assert.equal(Number(session.room_subtotal_cents), 109999);
  const paidNow = Number(session.payable_cents);
  assert.equal(paidNow, Math.round(124299 * 0.33));
  assert.deepEqual(bookings.map((b) => Number(b.room_id)), [3, 1, 2], "room_allocations order");
  assert.deepEqual(bookings.map((b) => [Number(b.adults), Number(b.children)]), [[2, 0], [1, 1], [1, 0]]);
  const f = await Promise.all(bookings.map((b) => folioOf(t.pool, b.id)));
  // Nights: the discounted room subtotal in proportion to the own prices (40000 each), the rounding cent on the nights.
  assert.deepEqual(f.map((x) => x.nights), [36667, 36666, 36666]);
  assert.deepEqual(f.map((x) => x.lines), [[["charge", "fee", 5000], ["charge", "tax", 600]], [["charge", "fee", 5000], ["charge", "tax", 600]], [["charge", "fee", 2500], ["charge", "tax", 600]]]);
  for (const x of f) assert.equal(x.discounts, 0, "the code is in the room price, as for one room: no discount line");
  const totals = bookings.map((b) => Number(b.total_cents)), balances = bookings.map((b) => Number(b.balance_cents));
  assert.deepEqual(totals, [42267, 42266, 39766]);
  assert.equal(totals.reduce((a, b) => a + b, 0), quotedTotal, "the total charged never changes");
  assert.equal(totals.reduce((a, b) => a + b, 0) - balances.reduce((a, b) => a + b, 0), paidNow, "the payment is fully allocated");
  // myDATA per booking: accommodation = the discounted nights; per type the bookings sum to the quote.
  const buckets = f.map((x) => plain(fiscal.payerBuckets(x.nightRows, x.entryRows, "guest")));
  assert.deepEqual(buckets.map((b: any) => b.accommodation), [36667, 36666, 36666]);
  assert.equal(buckets.reduce((a: number, b: any) => a + b.accommodation, 0), 109999);
  assert.equal(buckets.reduce((a: number, b: any) => a + b.fees, 0), 12500);
  assert.equal(buckets.reduce((a: number, b: any) => a + b.climate, 0), 1800);
  for (const [i, b] of bookings.entries()) {
    // A date change re-prices the room without the code, exactly as for a one-room booking with a code.
    const u = await unchangedStayDifference(t, availability, b);
    assert.equal(u.difference, 40000 - f[i].nights, `room ${b.room_id}`);
    const paid = Number((await t.pool.query(`SELECT COALESCE(sum(-amount_cents),0)::bigint AS p FROM folio_entries WHERE owner_id=$1 AND booking_id=$2 AND entry_type='payment'`, [o, b.id])).rows[0].p);
    assert.equal(paid, totals[i] - balances[i]);
    assert.ok(paid <= totals[i]);
  }
});

test("older sessions without stored room prices: room price split evenly, charges per type, sum unchanged", () => {
  const source = { total_cents: 131800, room_subtotal_cents: 120000, extras_cents: 0, charge_breakdown: JSON.stringify([{ name: "Cleaning", category: "fee", calculation_mode: "per_person", amount_cents: 2500, total_cents: 10000 }, { name: "Climate", category: "climate_resilience", calculation_mode: "per_room_night", amount_cents: 150, total_cents: 1800 }, { name: "Card fee", category: "card_fee", total_cents: 0 }]), room_prices_json: null, check_in: IN, check_out: OUT };
  const a = plain(fulfillment.allocateOnlineRooms(source, [1, 2, 3], [{ adults: 2, children: 0 }, { adults: 1, children: 0 }, { adults: 1, children: 0 }], 131800)) as any[];
  assert.deepEqual(a.map((x) => x.totalCents), [45600, 43100, 43100]);
  assert.deepEqual(a.map((x) => x.paidCents), [45600, 43100, 43100]);
  assert.deepEqual(a.map((x) => x.roomCents), [40000, 40000, 40000]);
  assert.deepEqual(a[0].charges.map((c: any) => [c.category, c.amountCents]), [["fee", 5000], ["tax", 600], ["fee", 0]]);
});

// ───────────── review 3: every folio line is the real amount of its charge type for that room ─────────────

const fiscal = moduleFromSource("lib/fiscal-core.ts");
const economics = moduleFromSource("lib/booking-economics-core.ts");
const full = { fullPayment: true, depositPercent: 30, balanceDueDays: 0, fullPaymentWindowActive: false, fullPaymentDaysBeforeArrival: 0 };

/** One booking's folio: room nights, charge / discount / adjustment lines (type, category, amount), raw rows for fiscal-core. */
async function folioOf(pool: Q, bookingId: unknown) {
  const nightRows = (await pool.query(`SELECT amount_cents,payer FROM booking_nightly_rates WHERE owner_id=$1 AND booking_id=$2 ORDER BY stay_date`, [o, bookingId])).rows.map((r) => ({ amount_cents: Number(r.amount_cents), payer: String(r.payer) }));
  const entryRows = (await pool.query(`SELECT entry_type,category,description,amount_cents,payer FROM folio_entries WHERE owner_id=$1 AND booking_id=$2 ORDER BY id`, [o, bookingId])).rows.map((r) => ({ entry_type: String(r.entry_type), category: r.category === null || r.category === undefined ? null : String(r.category), description: String(r.description), amount_cents: Number(r.amount_cents), payer: String(r.payer) }));
  const lines = entryRows.filter((e) => e.entry_type !== "payment").map((e) => [e.entry_type, e.category, e.amount_cents]);
  return { nightRows, entryRows, nights: nightRows.reduce((a, n) => a + n.amount_cents, 0), lines, discounts: entryRows.filter((e) => e.entry_type === "discount" || e.entry_type === "adjustment").length };
}
async function economicsOf(pool: Q) {
  return (await pool.query(economics.ECONOMICS_SQL, [o, "2027-01-01", "2028-01-01"])).rows.map((r) => ({ id: Number(r.id), room: Number(r.room_cents), extras: Number(r.extras_cents), pass: Number(r.pass_cents), discounts: Number(r.discounts_cents), adjustments: Number(r.adjustments_cents) }));
}

test("review case: 2 rooms × €100 + €30 per-booking cleaning → each folio nights 100 / fee 15, no discount line; myDATA 100 / 15; economics not inflated", async () => {
  const t = await setup(2, `($1,'Cleaning','fee',3000,'per_booking',1,1)`);
  const { session, quotedTotal, bookings } = await checkoutAndFulfil(t, { checkOut: "2027-07-11", adults: 2, rooms: 2, roomIds: [1, 2] }, full);
  assert.equal(quotedTotal, 23000);
  assert.equal(Number(session.total_cents), 23000);
  for (const b of bookings) {
    const f = await folioOf(t.pool, b.id);
    assert.equal(f.nights, 10000);
    assert.deepEqual(f.lines, [["charge", "fee", 1500]], "only the room's half of the cleaning, no discount / adjustment line");
    assert.deepEqual(plain(fiscal.payerBuckets(f.nightRows, f.entryRows, "guest")), { accommodation: 10000, extras: 0, fees: 1500, climate: 0 });
    assert.equal(Number(b.total_cents), 11500);
    assert.equal(Number(b.balance_cents), 0);
  }
  const e = await economicsOf(t.pool);
  assert.deepEqual(e.map((x) => [x.room, x.pass, x.discounts, x.adjustments]), [[10000, 1500, 0, 0], [10000, 1500, 0, 0]]);
  assert.equal(e.reduce((a, x) => a + x.pass, 0), 3000, "the group reports the cleaning once");
});

test("per-night charge + climate fee, 3 rooms / 4 adults: shared per-night split evenly, climate per room-night, per-person per own guests; sums exact", async () => {
  const t = await setup(3, `($1,'Cleaning','fee',2500,'per_person',1,1),($1,'Service','fee',1000,'per_night',1,1),($1,'Climate resilience fee','climate_resilience',150,'per_room_night',1,1)`);
  const { session, quotedTotal, bookings } = await checkoutAndFulfil(t, { adults: 4, rooms: 3, roomIds: [1, 2, 3] }, full);
  // 1200 rooms + 4 × 25 + 4 nights × 10 + 3 × 4 × 1.50 = 1200 + 100 + 40 + 18.
  assert.equal(quotedTotal, 135800);
  assert.equal(Number(session.total_cents), 135800);
  const f = await Promise.all(bookings.map((b) => folioOf(t.pool, b.id)));
  assert.deepEqual(f.map((x) => x.nights), [40000, 40000, 40000]);
  assert.deepEqual(f.map((x) => x.lines), [
    [["charge", "fee", 5000], ["charge", "fee", 1334], ["charge", "tax", 600]],
    [["charge", "fee", 2500], ["charge", "fee", 1333], ["charge", "tax", 600]],
    [["charge", "fee", 2500], ["charge", "fee", 1333], ["charge", "tax", 600]],
  ]);
  const buckets = f.map((x) => plain(fiscal.payerBuckets(x.nightRows, x.entryRows, "guest")) as any);
  assert.deepEqual(buckets.map((b) => [b.accommodation, b.fees, b.climate]), [[40000, 6334, 600], [40000, 3833, 600], [40000, 3833, 600]]);
  assert.equal(buckets.reduce((a, b) => a + b.accommodation + b.fees + b.climate, 0), quotedTotal);
  assert.deepEqual(bookings.map((b) => Number(b.total_cents)), [46934, 44433, 44433]);
});

test("quoteChange on a split room: one night less = exactly one night + its climate fee + the room's per-night share; per-booking share not charged again", async () => {
  const t = await setup(3, `($1,'Cleaning','fee',3000,'per_booking',1,1),($1,'Service','fee',1000,'per_night',1,1),($1,'Climate resilience fee','climate_resilience',150,'per_room_night',1,1)`);
  const { availability, bookings } = await checkoutAndFulfil(t, { adults: 4, rooms: 3, roomIds: [1, 2, 3] }, full);
  const f = await Promise.all(bookings.map((b) => folioOf(t.pool, b.id)));
  // per booking 3000 → 1000 each; per night 4 × 1000 → 1334 / 1333 / 1333; climate 4 × 150 each.
  assert.deepEqual(f.map((x) => x.lines), [0, 1, 2].map((i) => [["charge", "fee", 1000], ["charge", "fee", i === 0 ? 1334 : 1333], ["charge", "tax", 600]]));
  const self = selfServiceModule(t.pool, availability);
  const row = async (id: unknown) => (await t.pool.query(`SELECT ${self.BOOKING_COLUMNS} FROM bookings b LEFT JOIN rooms r ON r.id=b.room_id AND r.owner_id=b.owner_id WHERE b.id=$1`, [id])).rows[0];
  // Same split found without the Stripe payment line (e.g. a card-guarantee booking): from the session's guest email.
  await t.pool.query(`DELETE FROM folio_entries WHERE owner_id=$1 AND booking_id=$2 AND entry_type='payment'`, [o, bookings[2].id]);
  for (const [i, b] of bookings.entries()) {
    const q = await self.quoteChange(t.pool, await row(b.id), IN, "2027-07-13", "en");
    assert.equal(q.ok, true, JSON.stringify(q));
    // New per-night share: 3 × 1000 split over 3 rooms = 1000 each.
    const perNight = 1000 - (i === 0 ? 1334 : 1333);
    assert.equal(q.differenceCents, -10000 - 150 + perNight, `room ${b.room_id}: got ${q.differenceCents}`);
    assert.equal(q.chargesCents, 1000 + 1000 + 450, "per-booking share unchanged, per-night share for 3 nights, climate 3 nights");
  }
  // A booking of its own (one room) still compares with the full one-room charges.
  const t1 = await setup(1, `($1,'Cleaning','fee',3000,'per_booking',1,1),($1,'Service','fee',1000,'per_night',1,1)`);
  const one = await checkoutAndFulfil(t1, { adults: 2, rooms: 1, roomIds: [1] }, full);
  const q1 = await selfServiceModule(t1.pool, one.availability).quoteChange(t1.pool, (await t1.pool.query(`SELECT ${self.BOOKING_COLUMNS} FROM bookings b LEFT JOIN rooms r ON r.id=b.room_id AND r.owner_id=b.owner_id WHERE b.id=$1`, [one.bookings[0].id])).rows[0], IN, "2027-07-13", "en");
  assert.equal(q1.differenceCents, -10000 - 1000);
  assert.equal(q1.chargesCents, 3000 + 3000);
});

test("card processing fee: category fee (pass-through), split evenly; a date change neither re-prices nor credits it", async () => {
  const t = await setup(2, `($1,'Cleaning','fee',3000,'per_booking',1,1)`);
  const { availability, quotedTotal, bookings } = await checkoutAndFulfil(t, { adults: 2, rooms: 2, roomIds: [1, 2] }, full, { mode: "charge", value: 2, type: "percent" });
  // 80000 + 3000 = 83000; 2 % card fee = 1660.
  assert.equal(quotedTotal, 84660);
  const f = await Promise.all(bookings.map((b) => folioOf(t.pool, b.id)));
  for (const x of f) {
    assert.equal(x.nights, 40000);
    assert.deepEqual(x.lines, [["charge", "fee", 1500], ["charge", "fee", 830]]);
    assert.ok(x.entryRows.some((e) => e.description === "Χρέωση επεξεργασίας κάρτας / Card processing fee" && e.category === "fee"));
    assert.deepEqual(plain(fiscal.payerBuckets(x.nightRows, x.entryRows, "guest")), { accommodation: 40000, extras: 0, fees: 2330, climate: 0 });
  }
  const e = await economicsOf(t.pool);
  assert.deepEqual(e.map((x) => [x.room, x.extras, x.pass]), [[40000, 0, 2330], [40000, 0, 2330]], "card fee is pass-through, not extras revenue");
  const self = selfServiceModule(t.pool, availability);
  const row = (await t.pool.query(`SELECT ${self.BOOKING_COLUMNS} FROM bookings b LEFT JOIN rooms r ON r.id=b.room_id AND r.owner_id=b.owner_id WHERE b.id=$1`, [bookings[0].id])).rows[0];
  const q = await self.quoteChange(t.pool, row, IN, "2027-07-13", "en");
  assert.equal(q.differenceCents, -10000, "one night only: the card fee and the cleaning share stay as they are");
});

test("card-payment discount: a real «Booking discount» line per room (accommodation bucket), as for one room; totals sum", async () => {
  const t = await setup(2, `($1,'Cleaning','fee',3000,'per_booking',1,1)`);
  const { quotedTotal, bookings } = await checkoutAndFulfil(t, { adults: 2, rooms: 2, roomIds: [1, 2] }, full, { mode: "discount", value: 5, type: "percent" });
  // 83000 − 5 % (4150) = 78850.
  assert.equal(quotedTotal, 78850);
  const f = await Promise.all(bookings.map((b) => folioOf(t.pool, b.id)));
  assert.deepEqual(f.map((x) => x.lines), [[["charge", "fee", 1500], ["discount", "other", -2075]], [["charge", "fee", 1500], ["discount", "other", -2075]]]);
  const buckets = f.map((x) => plain(fiscal.payerBuckets(x.nightRows, x.entryRows, "guest")) as any);
  assert.deepEqual(buckets.map((b) => [b.accommodation, b.fees]), [[37925, 1500], [37925, 1500]]);
  assert.equal(bookings.reduce((a, b) => a + Number(b.total_cents), 0), quotedTotal);
});

test("one room posts exactly what the folio posted before multi-room pricing (45c2002): nights, charges, card fee / discount, payment", async (tt) => {
  let oldSource: string;
  try { oldSource = execFileSync("git", ["show", "45c2002:lib/folio-db.ts"], { encoding: "utf8" }); } catch { tt.skip("git history not available"); return; }
  const dir = mkdtempSync(join(tmpdir(), "folio-45c2002-"));
  writeFileSync(join(dir, "folio-db.ts"), oldSource);
  const oldFolioDb = moduleFromSource(join(dir, "folio-db.ts"), { "@/lib/folio": folio });
  rmSync(dir, { recursive: true, force: true });
  for (const fee of [undefined, { mode: "charge", value: 2, type: "percent" }, { mode: "discount", value: 5, type: "percent" }]) {
    const t = await setup(1, `($1,'Cleaning','fee',3000,'per_booking',1,1),($1,'Towels','fee',500,'per_person',1,1),($1,'Service','fee',100,'per_night',1,1),($1,'Climate resilience fee','climate_resilience',150,'per_room_night',1,1)`);
    const { session, bookings } = await checkoutAndFulfil(t, { adults: 2, rooms: 1, roomIds: [1] }, { ...full, fullPayment: false, depositPercent: 30 }, fee);
    const b = bookings[0];
    // The same session through the old folio code, on a copy of the booking.
    const copy = (await t.pool.query(`INSERT INTO bookings(owner_id,reference,guest_name,room_id,check_in,check_out,channel,status,total_cents,balance_cents,created_at) VALUES($1,'OLD','x',1,$2,$3,'direct','cancelled',$4,$4,1) RETURNING id`, [o, IN, OUT, Number(session.total_cents)])).rows[0].id;
    await oldFolioDb.postOnlineFolio(t.pool, o, copy, session, 0, 1, Number(session.total_cents), Number(session.payable_cents), "old-ref");
    const now = await folioOf(t.pool, b.id), before = await folioOf(t.pool, copy);
    assert.deepEqual(now.nightRows, before.nightRows, JSON.stringify(fee));
    assert.deepEqual(now.entryRows, before.entryRows, JSON.stringify(fee));
    assert.equal(Number(b.total_cents), Number(session.total_cents));
  }
});

test("bookings.booking_session_id links every room to its session: split room still recognised after staff edit the email and the payment line is gone", async () => {
  const t = await setup(3, `($1,'Cleaning','fee',3000,'per_booking',1,1),($1,'Climate resilience fee','climate_resilience',150,'per_room_night',1,1)`);
  const { availability, session, bookings } = await checkoutAndFulfil(t, { adults: 4, rooms: 3, roomIds: [1, 2, 3] }, full);
  assert.deepEqual(bookings.map((b) => Number(b.booking_session_id)), [1, 2, 3].map(() => Number(session.id)));
  const b = bookings[1];
  await t.pool.query(`UPDATE bookings SET guest_email='changed-by-staff@example.com' WHERE id=$1`, [b.id]);
  await t.pool.query(`DELETE FROM folio_entries WHERE owner_id=$1 AND booking_id=$2 AND entry_type='payment'`, [o, b.id]);
  const self = selfServiceModule(t.pool, availability);
  const row = (await t.pool.query(`SELECT ${self.BOOKING_COLUMNS} FROM bookings b LEFT JOIN rooms r ON r.id=b.room_id AND r.owner_id=b.owner_id WHERE b.id=$1`, [b.id])).rows[0];
  const q = await self.quoteChange(t.pool, row, IN, "2027-07-13", "en");
  assert.equal(q.ok, true, JSON.stringify(q));
  assert.deepEqual(plain(q.chargesByCategory), { tax: 450, fee: 1000 }, "its third of the cleaning, not the whole €30");
  assert.equal(q.differenceCents, -10000 - 150);
  // A booking not made online (no session) is not split.
  await t.pool.query(`UPDATE bookings SET booking_session_id=NULL,guest_email='other@example.com' WHERE id=$1`, [b.id]);
  const q2 = await self.quoteChange(t.pool, (await t.pool.query(`SELECT ${self.BOOKING_COLUMNS} FROM bookings b LEFT JOIN rooms r ON r.id=b.room_id AND r.owner_id=b.owner_id WHERE b.id=$1`, [b.id])).rows[0], IN, "2027-07-13", "en");
  assert.equal(q2.chargesByCategory.fee, 3000);
});

test("applyChange one night shorter: accommodation and climate buckets go down, fees only by a per-night share; no discount line", async () => {
  const tokens = moduleFromSource("lib/security/tokens.ts");
  const change = async (charges: string, rooms: number, adults: number) => {
    const t = await setup(rooms, charges);
    const { availability, bookings } = await checkoutAndFulfil(t, { adults, rooms, roomIds: Array.from({ length: rooms }, (_, i) => i + 1) }, full);
    const b = bookings[0], token = tokens.newOpaqueToken();
    await t.pool.query(`INSERT INTO booking_manage_tokens(owner_id,booking_id,token_hash,status,expires_at,created_by,created_at) VALUES($1,$2,$3,'active',$4,'test',1)`, [o, b.id, tokens.hashToken(token), Date.now() + 3_600_000]);
    const self = selfServiceModule(t.pool, availability);
    const row = (await t.pool.query(`SELECT ${self.BOOKING_COLUMNS} FROM bookings b LEFT JOIN rooms r ON r.id=b.room_id AND r.owner_id=b.owner_id WHERE b.id=$1`, [b.id])).rows[0];
    const before = await folioOf(t.pool, b.id);
    const q = await self.quoteChange(t.pool, row, IN, "2027-07-13", "en");
    await self.applyChange(token, IN, "2027-07-13", q.newTotalCents, "en");
    const after = await folioOf(t.pool, b.id);
    assert.equal(after.entryRows.filter((e) => e.entry_type === "discount").length, 0, "no discount line");
    return { q, before: plain(fiscal.payerBuckets(before.nightRows, before.entryRows, "guest")) as any, after: plain(fiscal.payerBuckets(after.nightRows, after.entryRows, "guest")) as any };
  };
  // Per-booking cleaning + climate fee, 2 rooms: fees unchanged.
  const a = await change(`($1,'Cleaning','fee',3000,'per_booking',1,1),($1,'Climate resilience fee','climate_resilience',150,'per_room_night',1,1)`, 2, 2);
  assert.deepEqual(a.before, { accommodation: 40000, extras: 0, fees: 1500, climate: 600 });
  assert.deepEqual(a.after, { accommodation: 30000, extras: 0, fees: 1500, climate: 450 });
  assert.equal(a.q.differenceCents, -10150);
  // A per-night fee, 3 rooms: fees go down by this room's per-night share (4 × 1000 / 3 → 3 × 1000 / 3).
  const b = await change(`($1,'Service','fee',1000,'per_night',1,1),($1,'Climate resilience fee','climate_resilience',150,'per_room_night',1,1)`, 3, 3);
  assert.deepEqual(b.before, { accommodation: 40000, extras: 0, fees: 1334, climate: 600 });
  assert.deepEqual(b.after, { accommodation: 30000, extras: 0, fees: 1000, climate: 450 });
  // Sum of the buckets after = the quoted new total.
  assert.equal(b.after.accommodation + b.after.fees + b.after.climate, b.q.newTotalCents);
});

// ───────────── review 4 ─────────────

const bookingRow = async (pool: Q, self: Record<string, any>, id: unknown) => (await pool.query(`SELECT ${self.BOOKING_COLUMNS} FROM bookings b LEFT JOIN rooms r ON r.id=b.room_id AND r.owner_id=b.owner_id WHERE b.id=$1`, [id])).rows[0];
async function manageToken(pool: Q, bookingId: unknown) {
  const tokens = moduleFromSource("lib/security/tokens.ts");
  const token = tokens.newOpaqueToken();
  await pool.query(`INSERT INTO booking_manage_tokens(owner_id,booking_id,token_hash,status,expires_at,created_by,created_at) VALUES($1,$2,$3,'active',$4,'test',1)`, [o, bookingId, tokens.hashToken(token), Date.now() + 3_600_000]);
  return token;
}

test("guest date change keeps the promo code: one room re-quoted with it; code expired / used up → the share paid at booking; shifting a day costs nothing", async () => {
  const t = await setup(1);
  await t.database.query(`INSERT INTO coupons(owner_id,code,discount_type,discount_value,valid_from,valid_to,active,created_at,combinable) VALUES($1,'TWENTY','percentage',20,'2026-01-01','2027-12-31',1,1,1)`, [o]);
  const { availability, session, bookings } = await checkoutAndFulfil(t, { adults: 2, rooms: 1, roomIds: [1], couponCode: "TWENTY" }, full);
  assert.equal(session.coupon_code, "TWENTY");
  const b = bookings[0];
  const nights = (await folioOf(t.pool, b.id)).nights;
  const list = JSON.parse(session.room_prices_json)[0].cents;
  assert.equal(nights, Math.round(list * 0.8), "the room nights include the code");
  const self = selfServiceModule(t.pool, availability, { PUBLIC_BOOKING_MODE: "open" });
  const shift = async () => self.quoteChange(t.pool, await bookingRow(t.pool, self, b.id), "2027-07-11", "2027-07-15", "en");
  let q = await shift();
  assert.equal(q.ok, true, JSON.stringify(q));
  assert.equal(q.roomCents, nights, "same nights one day later: same price with the code");
  assert.equal(q.differenceCents, 0, `nothing charged back (got ${q.differenceCents})`);
  // the code no longer valid for the new quote (expired; used up): the share paid at booking is applied instead
  await t.pool.query(`UPDATE coupons SET valid_to='2026-01-01' WHERE code='TWENTY'`);
  q = await shift();
  assert.equal(q.differenceCents, 0, "expired code: same discount kept");
  await t.pool.query(`UPDATE coupons SET valid_to='2027-12-31',max_uses=1,usage_count=1 WHERE code='TWENTY'`);
  q = await shift();
  assert.equal(q.differenceCents, 0, "used-up code: same discount kept");
  // applied: total unchanged, nights re-posted with the discount
  const token = await manageToken(t.pool, b.id);
  const r = await self.applyChange(token, "2027-07-11", "2027-07-15", q.newTotalCents, "en");
  assert.equal(String(r.booking.check_in), "2027-07-11");
  assert.equal((await folioOf(t.pool, b.id)).nights, nights);
  // a fixed-amount code on one room is re-applied whole to the new dates
  const f = await setup(1);
  await f.database.query(`INSERT INTO coupons(owner_id,code,discount_type,discount_value,valid_from,valid_to,active,created_at,combinable) VALUES($1,'MINUS50','fixed',5000,'2026-01-01','2027-12-31',1,1,1)`, [o]);
  const fixed = await checkoutAndFulfil(f, { adults: 2, rooms: 1, roomIds: [1], couponCode: "MINUS50" }, full);
  const fself = selfServiceModule(f.pool, fixed.availability, { PUBLIC_BOOKING_MODE: "open" });
  const fq = await fself.quoteChange(f.pool, await bookingRow(f.pool, fself, fixed.bookings[0].id), "2027-07-11", "2027-07-15", "en");
  assert.equal(fq.differenceCents, 0);
  // a booking without a session link prices as before (no code)
  await f.pool.query(`UPDATE bookings SET booking_session_id=NULL WHERE id=$1`, [fixed.bookings[0].id]);
  const plainQ = await fself.quoteChange(f.pool, await bookingRow(f.pool, fself, fixed.bookings[0].id), "2027-07-11", "2027-07-15", "en");
  assert.equal(plainQ.differenceCents, 5000);
});

test("guest date change of a room of a multi-room booking with a promo code: the share paid at booking (the code was spread over the rooms)", async () => {
  const t = await setup(2);
  await t.database.query(`INSERT INTO coupons(owner_id,code,discount_type,discount_value,valid_from,valid_to,active,created_at,combinable) VALUES($1,'TWENTY','percentage',20,'2026-01-01','2027-12-31',1,1,1)`, [o]);
  const { availability, bookings } = await checkoutAndFulfil(t, { adults: 2, rooms: 2, roomIds: [1, 2], couponCode: "TWENTY" }, full);
  const self = selfServiceModule(t.pool, availability, { PUBLIC_BOOKING_MODE: "open" });
  for (const b of bookings) {
    const q = await self.quoteChange(t.pool, await bookingRow(t.pool, self, b.id), "2027-07-11", "2027-07-15", "en");
    assert.equal(q.ok, true, JSON.stringify(q));
    assert.equal(q.roomCents, (await folioOf(t.pool, b.id)).nights);
    assert.equal(q.differenceCents, 0, `room ${b.room_id}: got ${q.differenceCents}`);
  }
});

test("guest date change never reverses a tax / fee line staff added by hand; only the stay's mandatory charges move", async () => {
  const t = await setup(1, `($1,'Climate resilience fee','climate_resilience',150,'per_room_night',1,1)`);
  const { availability, bookings } = await checkoutAndFulfil(t, { adults: 2, rooms: 1, roomIds: [1] }, full);
  const b = bookings[0];
  const self = selfServiceModule(t.pool, availability);
  const clean = await self.quoteChange(t.pool, await bookingRow(t.pool, self, b.id), IN, "2027-07-13", "en");
  assert.equal(clean.differenceCents, -10000 - 150);
  // reception adds a late-arrival fee and a city tax by hand (staff user 7)
  await t.pool.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,category,description,amount_cents,payer,actor_id,created_at) VALUES($1,$2,'charge','fee','Late arrival fee',2000,'guest','7',1),($1,$2,'charge','tax','City tax (manual)',300,'guest','7',1)`, [o, b.id]);
  const q = await self.quoteChange(t.pool, await bookingRow(t.pool, self, b.id), IN, "2027-07-13", "en");
  assert.equal(q.differenceCents, clean.differenceCents, "manual lines are not part of the difference");
  const token = await manageToken(t.pool, b.id);
  await self.applyChange(token, IN, "2027-07-13", q.newTotalCents, "en");
  const lines = (await folioOf(t.pool, b.id)).entryRows.filter((e) => e.entry_type === "charge").map((e) => [e.category, e.description, e.amount_cents]);
  assert.deepEqual(lines, [
    ["tax", "Climate resilience fee", 600],
    ["fee", "Late arrival fee", 2000],
    ["tax", "City tax (manual)", 300],
    ["tax", "Αλλαγή ημερομηνιών: τέλος ανθεκτικότητας / Date change: climate resilience fee", -150],
  ], "only the climate fee moves, by one night; no line cancels the manual ones");
  // the manual city tax is not the climate fee (R20B2: told apart by actor / words): the change moves only the climate
  // lines, by the nights; the city tax stays on both sides
  const mandatory = await self.quoteChange(t.pool, await bookingRow(t.pool, self, b.id), IN, "2027-07-12", "en");
  assert.equal(mandatory.chargesByCategory.tax, 600 + 300 - 150 - 150);
  // a climate line staff add by hand is climate fee charged: a removed night is credited at its share of all of it
  // (€6 charged for 3 nights → €2), never at today's rate
  await t.pool.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,category,description,amount_cents,payer,actor_id,created_at) VALUES($1,$2,'charge','tax','Climate resilience fee',150,'guest','7',1)`, [o, b.id]);
  const named = await self.quoteChange(t.pool, await bookingRow(t.pool, self, b.id), IN, "2027-07-12", "en");
  assert.equal(named.differenceCents, mandatory.differenceCents - 50);
  assert.equal(named.chargesByCategory.tax, 600 + 300 - 150 + 150 - 200);
});

test("split by guest email only for an online booking without a session link (direct, folio posted by checkout), never a later booking of the same guest", async () => {
  const t = await setup(3, `($1,'Cleaning','fee',3000,'per_booking',1,1)`);
  const { availability, bookings } = await checkoutAndFulfil(t, { adults: 2, rooms: 2, roomIds: [1, 2] }, full);
  // made before the session link existed: no booking_session_id, no Stripe payment line; staff then changed room 2's email
  await t.pool.query(`UPDATE bookings SET booking_session_id=NULL WHERE owner_id=$1`, [o]);
  await t.pool.query(`DELETE FROM folio_entries WHERE owner_id=$1 AND entry_type='payment'`, [o]);
  await t.pool.query(`UPDATE bookings SET guest_email='other@example.com' WHERE id=$1`, [bookings[1].id]);
  const self = selfServiceModule(t.pool, availability);
  const q0 = await self.quoteChange(t.pool, await bookingRow(t.pool, self, bookings[0].id), IN, "2027-07-13", "en");
  assert.equal(q0.chargesByCategory.fee, 1500, "room 1 still recognised as half of a 2-room booking");
  // a later booking of the same guest entered in the PMS (direct channel, no online folio)
  const later = (await t.pool.query(`INSERT INTO bookings(owner_id,reference,guest_name,guest_email,room_id,check_in,check_out,channel,status,total_cents,balance_cents,adults,children,rate_policy,created_at) VALUES($1,'PHONE','Anna','anna@example.com',3,$2,$3,'direct','confirmed',40000,40000,2,0,'flexible',1) RETURNING id`, [o, IN, OUT])).rows[0].id;
  // staff entered the cleaning under its configured name, so the date change re-prices it (review 5: only then)
  await t.pool.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,category,description,amount_cents,payer,actor_id,created_at) VALUES($1,$2,'charge','fee','Cleaning',3000,'guest','7',1)`, [o, later]);
  const q = await self.quoteChange(t.pool, await bookingRow(t.pool, self, later), IN, "2027-07-13", "en");
  assert.equal(q.ok, true, JSON.stringify(q));
  assert.equal(q.chargesByCategory.fee, 3000, "a booking of its own: the whole per-booking charge, not «room 2 of 2»");
});

// ───────────── review 5 ─────────────

/** A phone booking (direct channel, opened in the folio): its nights and the tax / fee lines staff typed by hand. */
async function phoneBooking(pool: Q, nights: number, lines: ([string, string, number] | [string, string, number, string])[], checkIn = IN) {
  const day = (k: number) => new Date(Date.parse(`${checkIn}T00:00:00Z`) + k * 86_400_000).toISOString().slice(0, 10);
  const out = day(nights), room = nights * 10000, extra = lines.reduce((a, l) => a + l[2], 0);
  const id = (await pool.query(`INSERT INTO bookings(owner_id,reference,guest_name,guest_email,room_id,check_in,check_out,channel,status,total_cents,balance_cents,adults,children,rate_policy,created_at,folio_initialized_at) VALUES($1,'PH'||floor(random()*1e6)::text,'Nikos','nikos@example.com',1,$2,$3,'direct','confirmed',$4,$4,2,0,'flexible',1,1) RETURNING id`, [o, checkIn, out, room + extra])).rows[0].id;
  for (let i = 0; i < nights; i++) await pool.query(`INSERT INTO booking_nightly_rates(owner_id,booking_id,stay_date,amount_cents,original_cents,payer,updated_by,updated_at) VALUES($1,$2,$3,10000,10000,'guest','7',1)`, [o, id, day(i)]);
  for (const [category, description, amount, payer] of lines) await pool.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,category,description,amount_cents,payer,actor_id,created_at) VALUES($1,$2,'charge',$3,$4,$5,$6,'7',1)`, [o, id, category, description, amount, payer ?? "guest"]);
  return id;
}

test("guest date change of a phone booking whose climate fee staff typed under their own words: only the extra night + its climate fee, the fee is never charged twice", async () => {
  const t = await setup(1, `($1,'Climate resilience fee','climate_resilience',500,'per_room_night',1,1)`);
  const id = await phoneBooking(t.pool, 3, [["tax", "Τέλος ανθεκτικότητας 3 νύχτες", 1500]]);
  const self = selfServiceModule(t.pool, availabilityModule(t.pool), { PUBLIC_BOOKING_MODE: "open" });
  const q = await self.quoteChange(t.pool, await bookingRow(t.pool, self, id), IN, OUT, "en");
  assert.equal(q.ok, true, JSON.stringify(q));
  assert.equal(q.differenceCents, 10000 + 500, "one more night + one night's climate fee; never a 4-night fee on top of the €15 already in the folio");
  assert.deepEqual(plain(q.chargesByCategory), { tax: 2000, fee: 0 });
  assert.equal(q.mandatoryChargesRepriced, true);
  assert.equal(q.newTotalCents, 31500 + 10500);
  await self.applyChange(await manageToken(t.pool, id), IN, OUT, q.newTotalCents, "en");
  const f = await folioOf(t.pool, id);
  assert.equal(f.nights, 40000);
  assert.deepEqual(f.lines, [["charge", "tax", 1500], ["charge", "tax", 500]], "the staff line stays; the extra night's fee is its own line");
});

test("guest date change after a mandatory charge was renamed in settings: the line under the old name is not re-priced as if missing", async () => {
  const t = await setup(1, `($1,'Climate resilience fee','climate_resilience',500,'per_room_night',1,1),($1,'Service','fee',1000,'per_night',1,1)`);
  const id = await phoneBooking(t.pool, 3, [["tax", "Climate resilience fee", 1500], ["fee", "Service", 3000]]);
  const self = selfServiceModule(t.pool, availabilityModule(t.pool), { PUBLIC_BOOKING_MODE: "open" });
  const named = await self.quoteChange(t.pool, await bookingRow(t.pool, self, id), IN, OUT, "en");
  assert.equal(named.mandatoryChargesRepriced, true, "a line under the configured name is the mandatory charge");
  assert.equal(named.differenceCents, 10000 + 500 + 1000, "one night + one night's climate fee + one night's service");
  assert.equal(named.chargesNotAdjusted, false);
  await t.pool.query(`UPDATE mandatory_charges SET name=name||' (new)' WHERE owner_id=$1`, [o]);
  const renamed = await self.quoteChange(t.pool, await bookingRow(t.pool, self, id), IN, OUT, "en");
  assert.equal(renamed.differenceCents, 10000 + 500, "climate fee (a tax line) still by the night; the renamed service is not re-priced, never added in full (+€40)");
  assert.equal(renamed.chargesNotAdjusted, true, "staff are told");
});

test("an online booking still re-prices its mandatory charges on a date change", async () => {
  const t = await setup(1, `($1,'Climate resilience fee','climate_resilience',500,'per_room_night',1,1)`);
  const { availability, bookings } = await checkoutAndFulfil(t, { adults: 2, rooms: 1, roomIds: [1] }, full);
  const self = selfServiceModule(t.pool, availability);
  const q = await self.quoteChange(t.pool, await bookingRow(t.pool, self, bookings[0].id), IN, "2027-07-13", "en");
  assert.equal(q.mandatoryChargesRepriced, true);
  assert.equal(q.differenceCents, -10000 - 500);
  assert.deepEqual(plain(q.chargesByCategory), { tax: 1500, fee: 0 });
});

test("split by guest email: a later phone booking partly paid by a balance link is not a room of a linked 2-room session", async () => {
  const t = await setup(3, `($1,'Cleaning','fee',3000,'per_booking',1,1)`);
  const { availability, bookings } = await checkoutAndFulfil(t, { adults: 2, rooms: 2, roomIds: [1, 2] }, full);
  assert.ok(bookings.every((b) => b.booking_session_id !== null), "the session links its rooms");
  // a later phone booking of the same guest, partly paid by a balance link (stripe-webhook payment line), with the
  // cleaning entered under its configured name
  const later = (await t.pool.query(`INSERT INTO bookings(owner_id,reference,guest_name,guest_email,room_id,check_in,check_out,channel,status,total_cents,balance_cents,adults,children,rate_policy,created_at,folio_initialized_at) VALUES($1,'PHONE','Anna','anna@example.com',3,$2,$3,'direct','confirmed',43000,23000,2,0,'flexible',1,1) RETURNING id`, [o, IN, OUT])).rows[0].id;
  for (let i = 0; i < 4; i++) await t.pool.query(`INSERT INTO booking_nightly_rates(owner_id,booking_id,stay_date,amount_cents,original_cents,payer,updated_by,updated_at) VALUES($1,$2,$3,10000,10000,'guest','7',1)`, [o, later, `2027-07-${10 + i}`]);
  await t.pool.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,category,description,amount_cents,payer,actor_id,created_at,payment_method,receipt_reference) VALUES($1,$2,'charge','fee','Cleaning',3000,'guest','7',1,NULL,NULL),($1,$2,'payment','other','Stripe balance payment',-20000,'guest','stripe-webhook',2,'stripe','pi_balance_1')`, [o, later]);
  const self = selfServiceModule(t.pool, availability);
  const q = await self.quoteChange(t.pool, await bookingRow(t.pool, self, later), IN, "2027-07-13", "en");
  assert.equal(q.ok, true, JSON.stringify(q));
  assert.equal(q.chargesByCategory.fee, 3000, "a booking of its own: the whole per-booking charge, not «room 1 of 2»");
  // even an online-looking booking without a session link is not matched to a session whose rooms are linked
  await t.pool.query(`UPDATE booking_nightly_rates SET updated_by='online' WHERE owner_id=$1 AND booking_id=$2`, [o, later]);
  const q2 = await self.quoteChange(t.pool, await bookingRow(t.pool, self, later), IN, "2027-07-13", "en");
  assert.equal(q2.chargesByCategory.fee, 3000);
});

test("folio: a stored total above the posted lines is a «Pricing adjustment» charge (other), exactly as at 45c2002, for one room and each room of several", async (tt) => {
  let oldSource: string;
  try { oldSource = execFileSync("git", ["show", "45c2002:lib/folio-db.ts"], { encoding: "utf8" }); } catch { tt.skip("git history not available"); return; }
  const dir = mkdtempSync(join(tmpdir(), "folio-45c2002-"));
  writeFileSync(join(dir, "folio-db.ts"), oldSource);
  const oldFolioDb = moduleFromSource(join(dir, "folio-db.ts"), { "@/lib/folio": folio });
  rmSync(dir, { recursive: true, force: true });
  const t = await setup(1, "");
  const session = { check_in: IN, check_out: OUT, room_subtotal_cents: 40000, extras_cents: 0, charge_breakdown: "[]" };
  const copy = async () => (await t.pool.query(`INSERT INTO bookings(owner_id,reference,guest_name,room_id,check_in,check_out,channel,status,total_cents,balance_cents,created_at) VALUES($1,'GAP'||floor(random()*1e6)::text,'x',1,$2,$3,'direct','cancelled',40777,40777,1) RETURNING id`, [o, IN, OUT])).rows[0].id;
  const before = await copy(), now1 = await copy(), now2 = await copy();
  await oldFolioDb.postOnlineFolio(t.pool, o, before, session, 0, 1, 40777, 0, "ref");
  await folioDb.postOnlineFolio(t.pool, o, now1, session, { totalCents: 40777, paidCents: 0, roomCents: 40000, extrasCents: 0, charges: [] }, "ref");
  // a room of a multi-room booking: the same line
  await folioDb.postOnlineFolio(t.pool, o, now2, session, { totalCents: 40777, paidCents: 0, roomCents: 40000, extrasCents: 0, charges: [] }, "ref#2");
  const old = await folioOf(t.pool, before);
  assert.deepEqual(old.lines, [["charge", "other", 777]]);
  assert.deepEqual((await folioOf(t.pool, now1)).entryRows, old.entryRows);
  assert.deepEqual((await folioOf(t.pool, now2)).entryRows, old.entryRows);
});

// ───────────── review 6: per-charge re-pricing, climate fee by the night ─────────────

const CLIMATE_AND_CLEANING = `($1,'Final cleaning','fee',3000,'per_booking',1,1),($1,'Climate resilience fee','climate_resilience',500,'per_room_night',1,1)`;
const NOT_ADJUSTED_EL = "Το τέλος ανθεκτικότητας/υποχρεωτικές χρεώσεις δεν προσαρμόστηκαν — ελέγξτε";
const NOT_ADJUSTED_EN = "Climate fee / mandatory charges not adjusted — check";
/** Quote then apply a date change; returns the quote, the charge lines after, the buckets before / after and the notice. */
async function changeDates(t: Awaited<ReturnType<typeof setup>>, id: unknown, checkOut: string, availability = availabilityModule(t.pool), checkIn = IN) {
  const notices: { titleEl: string; titleEn: string }[] = [];
  const self = selfServiceModule(t.pool, availability, { PUBLIC_BOOKING_MODE: "open" }, notices);
  const before = await folioOf(t.pool, id);
  const q = await self.quoteChange(t.pool, await bookingRow(t.pool, self, id), checkIn, checkOut, "en");
  assert.equal(q.ok, true, JSON.stringify(q));
  await self.applyChange(await manageToken(t.pool, id), checkIn, checkOut, q.newTotalCents, "en");
  const after = await folioOf(t.pool, id);
  const total = (f: Awaited<ReturnType<typeof folioOf>>) => f.nights + f.entryRows.filter((e) => e.entry_type !== "payment").reduce((a, e) => a + e.amount_cents, 0);
  assert.equal(total(after) - total(before), q.differenceCents, "what applyChange posts = the quoted difference");
  return { q, lines: after.entryRows.filter((e) => e.entry_type === "charge").map((e) => [e.category, e.amount_cents]), before: plain(fiscal.payerBuckets(before.nightRows, before.entryRows, "guest")) as any, after: plain(fiscal.payerBuckets(after.nightRows, after.entryRows, "guest")) as any, notice: notices[0] };
}

test("R6: phone booking with only a climate line + a configured final cleaning: no new cleaning line, climate +1 night only; staff are told", async () => {
  const t = await setup(1, CLIMATE_AND_CLEANING);
  const id = await phoneBooking(t.pool, 3, [["tax", "Climate resilience fee", 1500]]);
  const r = await changeDates(t, id, OUT);
  assert.equal(r.q.differenceCents, 10000 + 500, "one night + one night's climate fee; never a +€30 cleaning");
  assert.deepEqual(r.lines, [["tax", 1500], ["tax", 500]]);
  assert.deepEqual(r.before, { accommodation: 30000, extras: 0, fees: 0, climate: 1500 });
  assert.deepEqual(r.after, { accommodation: 40000, extras: 0, fees: 0, climate: 2000 });
  assert.ok(r.notice.titleEl.includes(NOT_ADJUSTED_EL), r.notice.titleEl);
  assert.ok(r.notice.titleEn.includes(NOT_ADJUSTED_EN), r.notice.titleEn);
});

test("R6: shortening a phone booking credits one night of climate fee as a negative tax line", async () => {
  const t = await setup(1, CLIMATE_AND_CLEANING);
  const id = await phoneBooking(t.pool, 3, [["tax", "Climate resilience fee", 1500]]);
  const r = await changeDates(t, id, "2027-07-12");
  assert.equal(r.q.differenceCents, -10000 - 500);
  assert.deepEqual(r.lines, [["tax", 1500], ["tax", -500]]);
  assert.deepEqual(r.after, { accommodation: 20000, extras: 0, fees: 0, climate: 1000 });
});

test("R6: a climate line staff typed in their own words is the climate fee: per-night difference, never the whole fee again", async () => {
  const t = await setup(1, CLIMATE_AND_CLEANING);
  const id = await phoneBooking(t.pool, 3, [["tax", "Τέλος ανθεκτικότητας 3 νύχτες", 1500]]);
  const r = await changeDates(t, id, OUT);
  assert.equal(r.q.differenceCents, 10000 + 500);
  assert.deepEqual(r.lines, [["tax", 1500], ["tax", 500]]);
  assert.equal(r.after.climate, 2000);
});

test("R6: no climate line in the folio: none posted, only the nights move, and staff are told to check", async () => {
  const t = await setup(1, CLIMATE_AND_CLEANING);
  const id = await phoneBooking(t.pool, 3, []);
  const r = await changeDates(t, id, OUT);
  assert.equal(r.q.differenceCents, 10000);
  assert.equal(r.q.mandatoryChargesRepriced, false);
  assert.deepEqual(r.lines, []);
  assert.ok(r.notice.titleEl.includes(NOT_ADJUSTED_EL));
  assert.ok(r.notice.titleEn.includes(NOT_ADJUSTED_EN));
});

test("R6: a phone booking whose staff posted the configured cleaning keeps it re-priced per charge (per booking: unchanged); no notice when all are adjusted", async () => {
  const t = await setup(1, `($1,'Service','fee',1000,'per_night',1,1),($1,'Climate resilience fee','climate_resilience',500,'per_room_night',1,1)`);
  const id = await phoneBooking(t.pool, 3, [["fee", "Service", 3000], ["tax", "Climate resilience fee", 1500]]);
  const r = await changeDates(t, id, OUT);
  assert.equal(r.q.differenceCents, 10000 + 1000 + 500);
  assert.deepEqual(r.after, { accommodation: 40000, extras: 0, fees: 4000, climate: 2000 });
  assert.ok(!r.notice.titleEn.includes(NOT_ADJUSTED_EN), r.notice.titleEn);
  // a second change finds the first change's per-charge line: re-priced again from the new total, never twice
  const again = await changeDates(t, id, "2027-07-12");
  assert.deepEqual(again.after, { accommodation: 20000, extras: 0, fees: 2000, climate: 1000 });
});

test("R6: online booking unchanged — all its charges re-priced, buckets move with the nights, no notice", async () => {
  const t = await setup(1, CLIMATE_AND_CLEANING);
  const { availability, bookings } = await checkoutAndFulfil(t, { adults: 2, rooms: 1, roomIds: [1] }, full);
  const r = await changeDates(t, bookings[0].id, "2027-07-13", availability);
  assert.equal(r.q.differenceCents, -10000 - 500);
  assert.deepEqual(r.before, { accommodation: 40000, extras: 0, fees: 3000, climate: 2000 });
  assert.deepEqual(r.after, { accommodation: 30000, extras: 0, fees: 3000, climate: 1500 });
  assert.ok(!r.notice.titleEn.includes(NOT_ADJUSTED_EN));
});

test("R6: multi-room share kept — a split room's climate moves by its own nights, its per-night fee share is re-priced", async () => {
  const t = await setup(3, `($1,'Service','fee',1000,'per_night',1,1),($1,'Climate resilience fee','climate_resilience',150,'per_room_night',1,1)`);
  const { availability, bookings } = await checkoutAndFulfil(t, { adults: 3, rooms: 3, roomIds: [1, 2, 3] }, full);
  const r = await changeDates(t, bookings[0].id, "2027-07-13", availability);
  assert.deepEqual(r.before, { accommodation: 40000, extras: 0, fees: 1334, climate: 600 });
  assert.deepEqual(r.after, { accommodation: 30000, extras: 0, fees: 1000, climate: 450 });
});

// ───────────── review 7 ─────────────

const chargesTable = async (t: Awaited<ReturnType<typeof setup>>, rows: [string, string, number, string, number, string | null, string | null][]) => {
  for (const [name, category, amount, mode, active, from, to] of rows) await t.pool.query(`INSERT INTO mandatory_charges(owner_id,name,category,amount_cents,calculation_mode,active,valid_from,valid_to,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,1)`, [o, name, category, amount, mode, active, from, to]);
};
const entries = async (t: Awaited<ReturnType<typeof setup>>, id: unknown) => (await folioOf(t.pool, id)).entryRows.filter((e) => e.entry_type === "charge").map((e) => [e.category, e.description, e.amount_cents, e.payer]);

test("R7 MED-2: a seasonal charge out of its validity after the move is reversed (credit, same category); quote = apply; buckets", async () => {
  const t = await setup(1, "");
  await chargesTable(t, [["Beach service", "fee", 1000, "per_booking", 1, "2027-07-01", "2027-07-15"], ["Climate resilience fee", "climate_resilience", 500, "per_room_night", 1, null, null]]);
  const id = await phoneBooking(t.pool, 3, [["tax", "Climate resilience fee", 1500], ["fee", "Beach service", 1000]]);
  const r = await changeDates(t, id, "2027-07-23", availabilityModule(t.pool), "2027-07-20");
  assert.equal(r.q.differenceCents, -1000, "same nights, same climate; the beach service no longer applies");
  assert.deepEqual((await entries(t, id)).at(-1), ["fee", "Αλλαγή ημερομηνιών: Beach service / Date change: Beach service", -1000, "guest"]);
  assert.deepEqual(r.before, { accommodation: 30000, extras: 0, fees: 1000, climate: 1500 });
  assert.deepEqual(r.after, { accommodation: 30000, extras: 0, fees: 0, climate: 1500 });
  // back in season: charged again, once (its lines net to 0 before; never reversed twice)
  const back = await changeDates(t, id, "2027-07-13", availabilityModule(t.pool), "2027-07-10");
  assert.equal(back.after.fees, 1000);
});

test("R7 MED-2: a deactivated charge with lines in the folio is reversed on a date change", async () => {
  const t = await setup(1, "");
  await chargesTable(t, [["Service", "fee", 1000, "per_night", 0, null, null], ["Climate resilience fee", "climate_resilience", 500, "per_room_night", 1, null, null]]);
  const id = await phoneBooking(t.pool, 3, [["fee", "Service", 3000], ["tax", "Climate resilience fee", 1500]]);
  const r = await changeDates(t, id, OUT);
  assert.equal(r.q.differenceCents, 10000 + 500 - 3000);
  assert.deepEqual(r.after, { accommodation: 40000, extras: 0, fees: 0, climate: 2000 });
  assert.equal(r.q.mandatoryChargesRepriced, true);
});

test("R7 LOW: climate fee — old nights at the old stay's seasonal rate, new at the new one's: a same-length move across seasons is re-priced", async () => {
  const t = await setup(1, "");
  await chargesTable(t, [["Climate resilience fee", "climate_resilience", 150, "per_room_night", 1, "2027-04-01", "2027-06-30"], ["Climate resilience fee", "climate_resilience", 500, "per_room_night", 1, "2027-07-01", "2027-09-30"]]);
  const id = await phoneBooking(t.pool, 3, [["tax", "Climate resilience fee", 1500]]);
  const r = await changeDates(t, id, "2027-06-29", availabilityModule(t.pool), "2027-06-26");
  assert.equal(r.q.differenceCents, 450 - 1500);
  assert.deepEqual(r.after, { accommodation: 30000, extras: 0, fees: 0, climate: 450 });
  // a stay across the boundary: each night at its own rate (Jun 29, Jun 30 at 1.50; Jul 1 at 5.00)
  const across = await changeDates(t, id, "2027-07-02", availabilityModule(t.pool), "2027-06-29");
  assert.equal(across.after.climate, 150 + 150 + 500);
});

test("R7 LOW: per-night climate charge on a room of a multi-room booking (shared path): the room's share moves with the nights; quote = apply", async () => {
  const t = await setup(3, `($1,'Eco levy','climate_levy',300,'per_night',1,1)`);
  const { availability, bookings } = await checkoutAndFulfil(t, { adults: 3, rooms: 3, roomIds: [1, 2, 3] }, full);
  const r = await changeDates(t, bookings[0].id, "2027-07-13", availability);
  assert.equal(r.before.climate, 400, "a third of 4 × €3");
  assert.equal(r.after.climate, 300, "a third of 3 × €3");
});

test("R7 LOW: a booking never opened in the folio (no nightly rates) with a climate line: the quote equals what applyChange posts, the charges are subtracted once", async () => {
  const t = await setup(1, `($1,'Climate resilience fee','climate_resilience',500,'per_room_night',1,1)`);
  const id = (await t.pool.query(`INSERT INTO bookings(owner_id,reference,guest_name,guest_email,room_id,check_in,check_out,channel,status,total_cents,balance_cents,adults,children,rate_policy,created_at) VALUES($1,'UNOPENED','Nikos','nikos@example.com',1,$2,'2027-07-13','direct','confirmed',30000,31500,2,0,'flexible',1) RETURNING id`, [o, IN])).rows[0].id;
  await t.pool.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,category,description,amount_cents,payer,actor_id,created_at) VALUES($1,$2,'charge','tax','Climate resilience fee',1500,'guest','7',1)`, [o, id]);
  const self = selfServiceModule(t.pool, availabilityModule(t.pool), { PUBLIC_BOOKING_MODE: "open" }, [], folioDb);
  const q = await self.quoteChange(t.pool, await bookingRow(t.pool, self, id), IN, OUT, "en");
  assert.equal(q.differenceCents, 10000 + 500);
  assert.equal(q.newTotalCents, 30000 + 1500 + 10500, "room + the climate line already posted + the difference");
  await self.applyChange(await manageToken(t.pool, id), IN, OUT, q.newTotalCents, "en");
  const after = (await t.pool.query(`SELECT total_cents,balance_cents FROM bookings WHERE id=$1`, [id])).rows[0];
  assert.equal(Number(after.total_cents), q.newTotalCents, "the ledger total after the change is the quoted one");
  assert.equal(Number(after.balance_cents), q.newBalanceCents);
});

test("R7 NIT: date-change lines are paid by whoever paid the lines they correct (company stays company; mixed split by share)", async () => {
  const t = await setup(1, `($1,'Service','fee',1000,'per_night',1,1),($1,'Climate resilience fee','climate_resilience',500,'per_room_night',1,1)`);
  const id = await phoneBooking(t.pool, 3, [["fee", "Service", 3000, "company"], ["tax", "Climate resilience fee", 1500, "company"]]);
  const r = await changeDates(t, id, OUT);
  assert.deepEqual((await entries(t, id)).slice(2).map((e) => [e[0], e[2], e[3]]), [["tax", 500, "company"], ["fee", 1000, "company"]]);
  const company = (await folioOf(t.pool, id));
  assert.deepEqual(plain(fiscal.payerBuckets(company.nightRows, company.entryRows, "company")), { accommodation: 0, extras: 0, fees: 4000, climate: 2000 });
  assert.equal(r.after.fees, 0, "nothing moved to the guest");
  // mixed: guest €20 + company €10 of service, one night more (+€10) → +€6.67 guest, +€3.33 company
  const mixed = await phoneBooking(t.pool, 3, [["fee", "Service", 2000, "guest"], ["fee", "Service", 1000, "company"], ["tax", "Climate resilience fee", 1500]], "2027-08-10");
  await changeDates(t, mixed, "2027-08-14", availabilityModule(t.pool), "2027-08-10");
  assert.deepEqual((await entries(t, mixed)).filter((e) => String(e[1]).startsWith("Αλλαγή ημερομηνιών: Service")).map((e) => [e[2], e[3]]), [[667, "guest"], [333, "company"]]);
});

test("R7 NIT: a charge with a long name — its date-change line (stored truncated to 300) is found by the next change", async () => {
  const long = "Service " + "x".repeat(290);
  const t = await setup(1, "");
  await chargesTable(t, [[long, "fee", 1000, "per_night", 1, null, null], ["Climate resilience fee", "climate_resilience", 500, "per_room_night", 1, null, null]]);
  const id = await phoneBooking(t.pool, 3, [["fee", long, 3000], ["tax", "Climate resilience fee", 1500]]);
  const r1 = await changeDates(t, id, OUT);
  assert.equal(r1.after.fees, 4000);
  const r2 = await changeDates(t, id, "2027-07-12");
  assert.equal(r2.q.chargesNotAdjusted, false);
  assert.equal(r2.after.fees, 2000, "re-priced from the new total, never from the original line alone");
});

test("R7 NIT: a pre-review-6 legacy line is offset once — two consecutive changes post no accumulating ± pairs", async () => {
  const t = await setup(1, `($1,'Service','fee',1000,'per_night',1,1),($1,'Climate resilience fee','climate_resilience',500,'per_room_night',1,1)`);
  const id = await phoneBooking(t.pool, 3, [["fee", "Service", 2000], ["fee", "Αλλαγή ημερομηνιών: υποχρεωτικές χρεώσεις / Date change: mandatory charges", 1000], ["tax", "Climate resilience fee", 1500]]);
  const r1 = await changeDates(t, id, OUT);
  assert.equal(r1.after.fees, 4000);
  const r2 = await changeDates(t, id, "2027-07-12");
  assert.equal(r2.after.fees, 2000);
  const legacyish = (await entries(t, id)).filter((e) => /mandatory charges/.test(String(e[1])));
  assert.equal(legacyish.length, 2, "the legacy line and its single offset");
  assert.equal(legacyish.reduce((a, e) => a + Number(e[2]), 0), 0);
});

test("R8 MED-1: a guest date change while a card op is unknown applies the dates and price but makes no payment link; guest gets a neutral message, staff are told", async () => {
  const t = await setup(1, CLIMATE_AND_CLEANING);
  const id = await phoneBooking(t.pool, 3, [["tax", "Climate resilience fee", 1500]]);
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pmsop_r8_change','payment','unknown',20000,1)`, [o, id]);
  const notices: { titleEl: string; titleEn: string }[] = [];
  const self = selfServiceModule(t.pool, availabilityModule(t.pool), { PUBLIC_BOOKING_MODE: "open" }, notices);
  const q = await self.quoteChange(t.pool, await bookingRow(t.pool, self, id), IN, OUT, "en");
  assert.equal(q.ok, true, JSON.stringify(q));
  const r = await self.applyChange(await manageToken(t.pool, id), IN, OUT, q.newTotalCents, "en");
  assert.equal(String(r.booking.check_out), OUT, "dates applied");
  assert.ok(Number(r.booking.balance_cents) > 0);
  assert.equal(r.payUrl, null, "no payment link");
  assert.equal(r.paymentUnderReview, true);
  assert.equal(Number((await t.pool.query(`SELECT count(*)::int AS n FROM balance_payment_links WHERE booking_id=$1`, [id])).rows[0].n), 0);
  assert.ok(notices.some((n) => n.titleEl.includes("άγνωστη χρέωση κάρτας") && n.titleEl.includes("δεν δημιουργήθηκε σύνδεσμος πληρωμής")), JSON.stringify(notices));
  const route = readFileSync("app/api/public/manage-booking/change/route.ts", "utf8");
  assert.match(route, /paymentUnderReview: r\.paymentUnderReview/);
  assert.match(readFileSync("app/manage-booking/manage-booking.tsx", "utf8"), /d\.paymentUnderReview\?` \$\{paymentReviewText\(lang,d\.paymentReviewReason\)\}`/);
});

test("R19B LOW-4: a guest date change that leaves a refund due while a card charge is unknown / a card hold is open tells staff (check Stripe before the refund / release the hold)", async () => {
  let t: Awaited<ReturnType<typeof setup>>;
  const run = async (prepare: (id: unknown) => Promise<void>) => {
    t = await setup(1, CLIMATE_AND_CLEANING);
    const id = await phoneBooking(t.pool, 3, [["tax", "Climate resilience fee", 1500]]);
    await t.pool.query(`UPDATE bookings SET balance_cents=0 WHERE id=$1`, [id]);
    await prepare(id);
    const notices: { titleEl: string; titleEn: string }[] = [];
    const self = selfServiceModule(t.pool, availabilityModule(t.pool), { PUBLIC_BOOKING_MODE: "open" }, notices);
    const q = await self.quoteChange(t.pool, await bookingRow(t.pool, self, id), IN, "2027-07-12", "en");
    assert.equal(q.ok, true, JSON.stringify(q));
    assert.ok(q.refundDueCents > 0, JSON.stringify(q));
    const r = await self.applyChange(await manageToken(t.pool, id), IN, "2027-07-12", q.newTotalCents, "en");
    assert.equal(r.paymentUnderReview, false, "nothing to pay: the guest's message is unchanged");
    return notices.find((n) => n.titleEl.startsWith("Αλλαγή ημερομηνιών από τον επισκέπτη"))!;
  };
  const unknown = await run(async (id) => { await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe',$3,'payment','unknown',20000,1)`, [o, id, `pmsop_r19b_l4_${id}`]); });
  assert.ok(unknown.titleEl.includes("Υπάρχει χρέωση κάρτας με άγνωστο αποτέλεσμα — ελέγξτε το Stripe πριν την επιστροφή χρημάτων"), unknown.titleEl);
  assert.ok(unknown.titleEn.includes("There is a card charge with an unknown result — check Stripe before any refund"), unknown.titleEn);
  const held = await run(async (id) => { await t.pool.query(`UPDATE bookings SET stripe_authorization_ref='pi_r19b_l4',stripe_authorized_cents=12000,stripe_authorized_at=1 WHERE id=$1`, [id]); });
  assert.ok(held.titleEl.includes("Δέσμευση κάρτας €120.00 παραμένει ανοιχτή — αποδεσμεύστε την"), held.titleEl);
  const clean = await run(async () => undefined);
  assert.ok(!/άγνωστο αποτέλεσμα|Δέσμευση κάρτας/.test(clean.titleEl), clean.titleEl);
});

test("R20B MED-5: climate fee — removed nights are credited at what the folio charged (rate raised since: no negative bucket, no over-refund); quote = apply", async () => {
  const t = await setup(1, `($1,'Climate resilience fee','climate_resilience',800,'per_room_night',1,1)`);
  // booked at €5 a night (3 nights = €15), the rate is €8 now
  const id = await phoneBooking(t.pool, 3, [["tax", "Climate resilience fee", 1500]]);
  const r = await changeDates(t, id, "2027-07-12");
  assert.equal(r.q.differenceCents, -10000 - 500, "one night and a third of the €15 charged");
  assert.deepEqual(plain(r.q.chargeLines).map((l: { category: string; amountCents: number }) => [l.category, l.amountCents]), [["tax", -500]]);
  assert.deepEqual(r.after, { accommodation: 20000, extras: 0, fees: 0, climate: 1000 });
  // two of three nights removed with the rate raised a lot: never below zero, never more than charged
  const t2 = await setup(1, `($1,'Climate resilience fee','climate_resilience',5000,'per_room_night',1,1)`);
  const id2 = await phoneBooking(t2.pool, 3, [["tax", "Climate resilience fee", 1500]]);
  const r2 = await changeDates(t2, id2, "2027-07-11");
  assert.equal(r2.after.climate, 500);
  assert.ok(r2.after.climate >= 0);
  // extended with the raised rate: the added night at the rate valid for it
  const t3 = await setup(1, `($1,'Climate resilience fee','climate_resilience',800,'per_room_night',1,1)`);
  const id3 = await phoneBooking(t3.pool, 3, [["tax", "Climate resilience fee", 1500]]);
  const r3 = await changeDates(t3, id3, OUT);
  assert.equal(r3.after.climate, 1500 + 800);
});

test("R20B MED-5: climate fee — the stay's rate row deactivated (a new row for other dates) + same-length move: the old nights credited at what was charged, never charged twice", async () => {
  const t = await setup(1, "");
  await chargesTable(t, [["Climate resilience fee", "climate_resilience", 500, "per_room_night", 0, "2027-07-01", "2027-09-30"], ["Climate resilience fee", "climate_resilience", 150, "per_room_night", 1, "2027-04-01", "2027-06-30"]]);
  const id = await phoneBooking(t.pool, 3, [["tax", "Climate resilience fee", 1500]]);
  const r = await changeDates(t, id, "2027-06-29", availabilityModule(t.pool), "2027-06-26");
  assert.deepEqual(r.after, { accommodation: 30000, extras: 0, fees: 0, climate: 450 }, "the June nights at €1.50, the July ones credited");
  // the only rate row deactivated: a one-day shift keeps the fee charged (the folio's own rate), never drops or doubles it
  const t2 = await setup(1, "");
  await chargesTable(t2, [["Climate resilience fee", "climate_resilience", 500, "per_room_night", 0, null, null]]);
  const id2 = await phoneBooking(t2.pool, 3, [["tax", "Climate resilience fee", 1500]]);
  const r2 = await changeDates(t2, id2, "2027-07-14", availabilityModule(t2.pool), "2027-07-11");
  assert.equal(r2.after.climate, 1500);
  assert.equal(r2.q.differenceCents, 0);
});

test("R20B NIT-7: a refund due with a dispute / close hold names that hold (not «unknown result»); an unknown charge and an open card hold together are both named", async () => {
  let t: Awaited<ReturnType<typeof setup>>;
  const run = async (prepare: (id: unknown) => Promise<void>) => {
    t = await setup(1, CLIMATE_AND_CLEANING);
    const id = await phoneBooking(t.pool, 3, [["tax", "Climate resilience fee", 1500]]);
    await t.pool.query(`UPDATE bookings SET balance_cents=0 WHERE id=$1`, [id]);
    await prepare(id);
    const notices: { titleEl: string; titleEn: string }[] = [];
    const self = selfServiceModule(t.pool, availabilityModule(t.pool), { PUBLIC_BOOKING_MODE: "open" }, notices);
    const q = await self.quoteChange(t.pool, await bookingRow(t.pool, self, id), IN, "2027-07-12", "en");
    assert.ok(q.refundDueCents > 0, JSON.stringify(q));
    await self.applyChange(await manageToken(t.pool, id), IN, "2027-07-12", q.newTotalCents, "en");
    return notices.find((n) => n.titleEl.startsWith("Αλλαγή ημερομηνιών από τον επισκέπτη"))!;
  };
  const dispute = await run(async (id) => { await t.pool.query(`INSERT INTO balance_collection_attempts(owner_id,booking_id,amount_cents,status,provider_reference,created_at) VALUES($1,$2,20000,'dispute_hold','pi_d20',1)`, [o, id]); });
  assert.ok(dispute.titleEl.includes("Αμφισβήτηση πληρωμής"), dispute.titleEl);
  assert.ok(dispute.titleEn.includes("Payment dispute"), dispute.titleEn);
  assert.ok(!dispute.titleEl.includes("άγνωστο αποτέλεσμα"), dispute.titleEl);
  const closed = await run(async (id) => { await t.pool.query(`INSERT INTO balance_collection_attempts(owner_id,booking_id,amount_cents,status,provider_reference,created_at) VALUES($1,$2,20000,'close_hold','pi_c20',1)`, [o, id]); });
  assert.ok(closed.titleEl.includes("Κλειστός έλεγχος είσπραξης εγγύησης"), closed.titleEl);
  assert.ok(!closed.titleEl.includes("άγνωστο αποτέλεσμα"), closed.titleEl);
  const both = await run(async (id) => {
    await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe',$3,'payment','unknown',20000,1)`, [o, id, `pmsop_n7_${id}`]);
    await t.pool.query(`UPDATE bookings SET stripe_authorization_ref='pi_n7',stripe_authorized_cents=12000,stripe_authorized_at=1 WHERE id=$1`, [id]);
  });
  assert.ok(both.titleEl.includes("άγνωστο αποτέλεσμα") && both.titleEl.includes("Δέσμευση κάρτας €120.00 παραμένει ανοιχτή"), both.titleEl);
  assert.ok(both.titleEn.includes("unknown result") && both.titleEn.includes("Card hold €120.00 is still open"), both.titleEn);
});

test("R20B2-1: climate fee — rate lowered after booking: removed nights credited at what the climate lines charged (no current-rate cap); a manual tax line is never credited", async () => {
  // booked at €5 a night (3 × €5), the rate is €1.50 now; reception also added a city tax by hand
  const t = await setup(1, `($1,'Climate resilience fee','climate_resilience',150,'per_room_night',1,1)`);
  const id = await phoneBooking(t.pool, 3, [["tax", "Τέλος ανθεκτικότητας 3 νύχτες", 1500], ["tax", "City tax (manual)", 300]]);
  const r = await changeDates(t, id, "2027-07-12");
  assert.equal(r.q.differenceCents, -10000 - 500, "one night + a third of the €15 climate fee charged; the €3 city tax untouched");
  assert.deepEqual(r.after, { accommodation: 20000, extras: 0, fees: 0, climate: 1000 + 300 });
  // an online booking (fulfilment's climate line) shortened after a rate cut: the same
  const t2 = await setup(1, `($1,'Climate resilience fee','climate_resilience',500,'per_room_night',1,1)`);
  const { availability, bookings } = await checkoutAndFulfil(t2, { adults: 2, rooms: 1, roomIds: [1] }, full);
  await t2.pool.query(`UPDATE mandatory_charges SET amount_cents=150`);
  await t2.pool.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,category,description,amount_cents,payer,actor_id,created_at) VALUES($1,$2,'charge','tax','City tax (manual)',300,'guest','7',1)`, [o, bookings[0].id]);
  const r2 = await changeDates(t2, bookings[0].id, "2027-07-13", availability);
  assert.equal(r2.after.climate, 2000 - 500 + 300);
  assert.equal(r2.q.differenceCents, -10000 - 500);
});

test("R20B2-1: a folio whose only tax line is a manual one (not the climate fee) is never credited by a date change; staff are told", async () => {
  const t = await setup(1, `($1,'Climate resilience fee','climate_resilience',500,'per_room_night',1,1)`);
  const id = await phoneBooking(t.pool, 3, [["tax", "City tax (manual)", 300]]);
  const r = await changeDates(t, id, "2027-07-12");
  assert.equal(r.q.differenceCents, -10000);
  assert.deepEqual(r.lines, [["tax", 300]]);
  assert.ok(r.notice.titleEl.includes(NOT_ADJUSTED_EL), r.notice.titleEl);
});

test("R20B2-3: a balance due while a dispute / close hold is open names that hold (no payment link), never «άγνωστη χρέωση κάρτας»; a guest cancellation names it too", async () => {
  for (const [status, el] of [["dispute_hold", "Αμφισβήτηση πληρωμής"], ["close_hold", "Κλειστός έλεγχος είσπραξης εγγύησης"]] as const) {
    const t = await setup(1, CLIMATE_AND_CLEANING);
    const id = await phoneBooking(t.pool, 3, [["tax", "Climate resilience fee", 1500]]);
    await t.pool.query(`INSERT INTO balance_collection_attempts(owner_id,booking_id,amount_cents,status,provider_reference,created_at) VALUES($1,$2,20000,$3,'pi_h',1)`, [o, id, status]);
    const notices: { titleEl: string; titleEn: string }[] = [];
    const self = selfServiceModule(t.pool, availabilityModule(t.pool), { PUBLIC_BOOKING_MODE: "open" }, notices);
    const q = await self.quoteChange(t.pool, await bookingRow(t.pool, self, id), IN, OUT, "en");
    const r = await self.applyChange(await manageToken(t.pool, id), IN, OUT, q.newTotalCents, "en");
    assert.deepEqual([r.payUrl, r.paymentUnderReview], [null, true]);
    const n = notices.find((x) => x.titleEl.startsWith("Αλλαγή ημερομηνιών από τον επισκέπτη"))!;
    assert.ok(n.titleEl.includes(el) && n.titleEl.includes("δεν δημιουργήθηκε σύνδεσμος πληρωμής"), n.titleEl);
    assert.ok(!n.titleEl.includes("άγνωστη χρέωση κάρτας"), n.titleEl);
    assert.ok(n.titleEn.includes("no payment link made"), n.titleEn);
    await self.cancelBooking(await manageToken(t.pool, id));
    const c = notices.find((x) => x.titleEl.startsWith("Ακύρωση από τον επισκέπτη"))!;
    assert.ok(c.titleEl.includes(el), c.titleEl);
  }
  // an unknown charge keeps its wording
  const t = await setup(1, CLIMATE_AND_CLEANING);
  const id = await phoneBooking(t.pool, 3, [["tax", "Climate resilience fee", 1500]]);
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pmsop_20b2','payment','unknown',20000,1)`, [o, id]);
  const notices: { titleEl: string; titleEn: string }[] = [];
  const self = selfServiceModule(t.pool, availabilityModule(t.pool), { PUBLIC_BOOKING_MODE: "open" }, notices);
  const q = await self.quoteChange(t.pool, await bookingRow(t.pool, self, id), IN, OUT, "en");
  await self.applyChange(await manageToken(t.pool, id), IN, OUT, q.newTotalCents, "en");
  assert.ok(notices[0].titleEl.includes(" · άγνωστη χρέωση κάρτας: δεν δημιουργήθηκε σύνδεσμος πληρωμής — ελέγξτε το Stripe"), notices[0].titleEl);
});

test("R21A MED: a guest date change while a balance page is in progress (bank debit pending) keeps that page and makes no new link beside it; otherwise a new link as before", async () => {
  const balancePayment = moduleFromSource("lib/balance-payment.ts", { "../scripts/payment-progress-core.mjs": progress, "./payment-wait-i18n.ts": waitTexts });
  const run = async (page: "sepa" | "stale" | "none") => {
    const t = await setup(1, `($1,'Climate resilience fee','climate_resilience',500,'per_room_night',1,1)`);
    const id = await phoneBooking(t.pool, 3, [["tax", "Climate resilience fee", 1500]]);
    const now = Date.now();
    await t.pool.query(`INSERT INTO balance_payment_links(owner_id,booking_id,token_hash,status,expires_at,created_at) VALUES($1,$2,'h-old','active',$3,$4)`, [o, id, now + 86_400_000, now]);
    if (page !== "none") await t.pool.query(`INSERT INTO balance_payment_links(owner_id,booking_id,token_hash,status,expires_at,created_at,checkout_session_id,checkout_expires_at,amount_cents) VALUES($1,$2,'h-page','checkout_pending',$3,$4,'cs_r21_page',$5,31500)`, [o, id, now + 86_400_000, now, page === "sepa" ? now + progress.ASYNC_CHECKOUT_MS : now - progress.CHECKOUT_GRACE_MS - 60_000]);
    const self = selfServiceModule(t.pool, availabilityModule(t.pool), { PUBLIC_BOOKING_MODE: "open" }, [], undefined, balancePayment);
    const q = await self.quoteChange(t.pool, await bookingRow(t.pool, self, id), IN, OUT, "en");
    assert.equal(q.ok, true, JSON.stringify(q));
    const r = await self.applyChange(await manageToken(t.pool, id), IN, OUT, q.newTotalCents, "en");
    const links = (await t.pool.query(`SELECT token_hash,status FROM balance_payment_links WHERE booking_id=$1 ORDER BY id`, [id])).rows.map((x) => [x.token_hash === "h-old" || x.token_hash === "h-page" ? x.token_hash : "new", x.status]);
    return { payUrl: r.payUrl, links };
  };
  for (const page of ["sepa", "stale"] as const) assert.deepEqual(await run(page), { payUrl: null, links: [["h-old", "revoked"], ["h-page", "checkout_pending"]] }, page);
  const none = await run("none");
  assert.match(String(none.payUrl), /^\/pay-balance\?token=/);
  assert.deepEqual(none.links, [["h-old", "revoked"], ["new", "active"]]);
});

// ───────────── review 21B ─────────────

test("R21B MED-2: a season-crossing stay — a removed night's climate credit is weighted by the configured rates (drop the €1.50 night → €1.50; drop a €5 night → €5); quote = apply", async () => {
  const seasons: [string, string, number, string, number, string | null, string | null][] = [["Climate resilience fee", "climate_resilience", 500, "per_room_night", 1, "2027-04-01", "2027-10-31"], ["Climate resilience fee", "climate_resilience", 150, "per_room_night", 1, "2027-11-01", "2028-03-31"]];
  // 30 Oct – 2 Nov: 500 + 500 + 150 = 1150 charged
  const t = await setup(1, "");
  await chargesTable(t, seasons);
  const id = await phoneBooking(t.pool, 3, [["tax", "Climate resilience fee", 1150]], "2027-10-30");
  const low = await changeDates(t, id, "2027-11-01", availabilityModule(t.pool), "2027-10-30");
  assert.deepEqual(plain(low.q.chargeLines).map((l: { category: string; amountCents: number }) => [l.category, l.amountCents]), [["tax", -150]], "Nov 1 (€1.50) dropped: credit €1.50, not a third of €11.50");
  assert.equal(low.after.climate, 1000);
  // drop a high-season night (Oct 30)
  const t2 = await setup(1, "");
  await chargesTable(t2, seasons);
  const id2 = await phoneBooking(t2.pool, 3, [["tax", "Climate resilience fee", 1150]], "2027-10-30");
  const high = await changeDates(t2, id2, "2027-11-02", availabilityModule(t2.pool), "2027-10-31");
  assert.deepEqual(plain(high.q.chargeLines).map((l: { category: string; amountCents: number }) => [l.category, l.amountCents]), [["tax", -500]]);
  assert.equal(high.after.climate, 650);
});

test("R21B LOW-6: the climate credit is capped at the net of ALL the payer's tax lines — a negative manual tax line never drives the climate bucket below zero", async () => {
  const t = await setup(1, `($1,'Climate resilience fee','climate_resilience',500,'per_room_night',1,1)`);
  const id = await phoneBooking(t.pool, 3, [["tax", "Climate resilience fee", 1500], ["tax", "Correction (manual)", -1200]]);
  const r = await changeDates(t, id, "2027-07-12");
  assert.equal(r.before.climate, 300);
  assert.deepEqual(r.lines.at(-1), ["tax", -300], "credit capped at the €3 net tax, not one night's €5");
  assert.equal(r.after.climate, 0);
  assert.ok(r.q.chargesByCategory.tax >= 0, JSON.stringify(r.q.chargesByCategory));
});

test("R21B NIT: a balance due with an unknown charge AND an open card hold names both; a guest cancellation with a dispute hold says not to refund a disputed payment", async () => {
  const t = await setup(1, CLIMATE_AND_CLEANING);
  const id = await phoneBooking(t.pool, 3, [["tax", "Climate resilience fee", 1500]]);
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pmsop_21b_n','payment','unknown',20000,1)`, [o, id]);
  await t.pool.query(`UPDATE bookings SET stripe_authorization_ref='pi_21b_n',stripe_authorized_cents=12000,stripe_authorized_at=1 WHERE id=$1`, [id]);
  const notices: { titleEl: string; titleEn: string }[] = [];
  const self = selfServiceModule(t.pool, availabilityModule(t.pool), { PUBLIC_BOOKING_MODE: "open" }, notices);
  const q = await self.quoteChange(t.pool, await bookingRow(t.pool, self, id), IN, OUT, "en");
  const r = await self.applyChange(await manageToken(t.pool, id), IN, OUT, q.newTotalCents, "en");
  assert.equal(r.payUrl, null);
  const n = notices.find((x) => x.titleEl.startsWith("Αλλαγή ημερομηνιών από τον επισκέπτη"))!;
  assert.ok(n.titleEl.includes("άγνωστη χρέωση κάρτας: δεν δημιουργήθηκε σύνδεσμος πληρωμής") && n.titleEl.includes("Δέσμευση κάρτας €120.00 παραμένει ανοιχτή — εισπράξτε ή αποδεσμεύστε την"), n.titleEl);
  assert.ok(n.titleEn.includes("Card hold €120.00 is still open — capture or release it"), n.titleEn);
  // cancellation with a dispute hold
  const t2 = await setup(1, CLIMATE_AND_CLEANING);
  const id2 = await phoneBooking(t2.pool, 3, [["tax", "Climate resilience fee", 1500]]);
  await t2.pool.query(`INSERT INTO balance_collection_attempts(owner_id,booking_id,amount_cents,status,provider_reference,created_at) VALUES($1,$2,20000,'dispute_hold','pi_21b_d',1)`, [o, id2]);
  const notices2: { titleEl: string; titleEn: string }[] = [];
  const self2 = selfServiceModule(t2.pool, availabilityModule(t2.pool), { PUBLIC_BOOKING_MODE: "open" }, notices2);
  await self2.cancelBooking(await manageToken(t2.pool, id2));
  const c = notices2.find((x) => x.titleEl.startsWith("Ακύρωση από τον επισκέπτη"))!;
  assert.ok(c.titleEl.includes("Αμφισβήτηση πληρωμής — μην επιστρέψετε χρήματα για πληρωμή υπό αμφισβήτηση"), c.titleEl);
  assert.ok(c.titleEn.includes("Payment dispute — do not refund a payment under dispute"), c.titleEn);
  assert.ok(!/αυτόματη είσπραξη/.test(c.titleEl) && !/automatic collection/.test(c.titleEn), c.titleEl);
});

// ───────────── review 21C ─────────────

test("R21C-2: a guest date change while a balance page for the OLD amount is in progress — open at Stripe: closed after commit, then revoked, a new link; complete / processing (or not read): kept, no new link, staff told why; expire refused: kept, staff told; re-checked under the lock", async () => {
  const balancePayment = moduleFromSource("lib/balance-payment.ts", { "../scripts/payment-progress-core.mjs": progress, "./payment-wait-i18n.ts": waitTexts });
  type State = "open" | "expired" | "complete";
  const run = async (state: State | "unread", o2: { expireOk?: boolean; changeMeanwhile?: boolean } = {}) => {
    const t = await setup(1, `($1,'Climate resilience fee','climate_resilience',500,'per_room_night',1,1)`);
    const id = await phoneBooking(t.pool, 3, [["tax", "Climate resilience fee", 1500]]);
    const now = Date.now();
    await t.pool.query(`INSERT INTO balance_payment_links(owner_id,booking_id,token_hash,status,expires_at,created_at) VALUES($1,$2,'h-old','active',$3,$4)`, [o, id, now + 86_400_000, now]);
    await t.pool.query(`INSERT INTO balance_payment_links(owner_id,booking_id,token_hash,status,expires_at,created_at,checkout_session_id,checkout_expires_at,amount_cents) VALUES($1,$2,'h-page','checkout_pending',$3,$4,'cs_r21c_page',$5,31500)`, [o, id, now + 86_400_000, now, now + 20 * 60_000]);
    const tx = { inTx: false }, read: string[][] = [], expired: string[][] = [];
    const stripeExpire = {
      // read BEFORE the transaction; Stripe never called inside it
      checkoutPageStates: async (_o: string, ids: string[]) => {
        assert.equal(tx.inTx, false, "Stripe read before the transaction");
        read.push(ids);
        // a new page made on the link meanwhile (between the Stripe read and the lock): the read no longer describes it
        if (o2.changeMeanwhile) await t.pool.query(`UPDATE balance_payment_links SET checkout_session_id='cs_r21c_new' WHERE token_hash='h-page'`);
        // R23A NIT-1: a complete / processing page is read as `kept` (not closable), never retried after commit
        return new Map(state === "unread" ? [] : [["cs_r21c_page", state === "complete" ? "kept" : state]]);
      },
      expireCheckoutSessions: async (_o: string, ids: string[]) => { assert.equal(tx.inTx, false, "Stripe expire after commit"); expired.push(plain(ids)); return o2.expireOk === false ? [] : ids; },
    };
    const notices: { titleEl: string; titleEn: string }[] = [];
    const self = selfServiceModule(t.pool, availabilityModule(t.pool), { PUBLIC_BOOKING_MODE: "open" }, notices, undefined, balancePayment, stripeExpire, tx);
    const q = await self.quoteChange(t.pool, await bookingRow(t.pool, self, id), IN, OUT, "en");
    assert.equal(q.ok, true, JSON.stringify(q));
    const r = await self.applyChange(await manageToken(t.pool, id), IN, OUT, q.newTotalCents, "en");
    const rows = (await t.pool.query(`SELECT id,token_hash,status FROM balance_payment_links WHERE booking_id=$1 ORDER BY id`, [id])).rows;
    const links = rows.map((x) => [x.token_hash === "h-old" || x.token_hash === "h-page" ? x.token_hash : "new", x.status]);
    const fresh = rows.find((x) => x.token_hash !== "h-old" && x.token_hash !== "h-page");
    // the new link cannot be paid while the old page is still in progress (payable(): checkoutInProgress of another link)
    const newBlocked = fresh ? await progress.checkoutInProgress(t.pool, o, id, Date.now(), Number(fresh.id)) : null;
    return { payUrl: r.payUrl as string | null, links, read, expired: expired.filter((x) => x.length), notices, newBlocked };
  };
  const NOTICE_EL = "πληρωμή σε εξέλιξη στη σελίδα πληρωμής — δεν δημιουργήθηκε νέος σύνδεσμος· ελέγξτε μετά την ολοκλήρωση";
  const NOTICE_EN = "payment in progress on the payment page — no new link made; check once it completes";
  const change = (n: { titleEl: string }[]) => n.find((x) => x.titleEl.startsWith("Αλλαγή ημερομηνιών από τον επισκέπτη"))! as { titleEl: string; titleEn: string };

  // open at Stripe (the guest has not completed it): expired at Stripe after commit, then revoked; a new link for the new amount
  const open = await run("open");
  assert.deepEqual(open.read, [["cs_r21c_page"]]);
  assert.deepEqual(open.expired, [["cs_r21c_page"]]);
  assert.deepEqual(open.links, [["h-old", "revoked"], ["h-page", "revoked"], ["new", "active"]]);
  assert.match(String(open.payUrl), /^\/pay-balance\?token=/);
  assert.equal(open.newBlocked, false, "the new link can be paid");
  assert.ok(!change(open.notices).titleEl.includes(NOTICE_EL), change(open.notices).titleEl);

  // already expired at Stripe: revoked in the transaction, nothing to close
  const gone = await run("expired");
  assert.deepEqual(gone.expired, []);
  assert.deepEqual(gone.links, [["h-old", "revoked"], ["h-page", "revoked"], ["new", "active"]]);

  // complete / processing (money in flight), or Stripe not read: kept, no new link; staff told why (el / en).
  // R22A: after commit an expire is tried on the page not read — a complete one Stripe refuses: kept; one Stripe closes
  // (it was still open after all): revoked
  for (const state of ["complete", "unread"] as const) {
    const kept = await run(state, { expireOk: state === "unread" });
    assert.deepEqual([kept.payUrl, kept.links, kept.expired], [null, [["h-old", "revoked"], ["h-page", state === "unread" ? "revoked" : "checkout_pending"]], state === "unread" ? [["cs_r21c_page"]] : []], state);
    const n = change(kept.notices);
    assert.ok(n.titleEl.includes(` · ${NOTICE_EL}`), n.titleEl);
    assert.ok(n.titleEn.includes(` · ${NOTICE_EN}`), n.titleEn);
  }

  // open, but Stripe refuses the expire: the link stays checkout_pending (the stale-page path takes it), staff told;
  // the new link cannot be paid until the old page is settled
  const refused = await run("open", { expireOk: false });
  assert.deepEqual(refused.expired, [["cs_r21c_page"]]);
  assert.deepEqual(refused.links, [["h-old", "revoked"], ["h-page", "checkout_pending"], ["new", "active"]]);
  assert.equal(refused.newBlocked, true, "payable() refuses the new link while the old page is in progress");
  const after = refused.notices.find((x) => x.titleEl.includes("δεν έκλεισε στο Stripe"));
  assert.ok(after, JSON.stringify(refused.notices));
  assert.match(after!.titleEl, /σελίδα πληρωμής για το παλιό ποσό δεν έκλεισε στο Stripe/);
  assert.match(after!.titleEn, /payment page for the old amount could not be closed at Stripe/);

  // re-checked under the lock: the page changed between the Stripe read and the transaction → kept, never closed
  const moved = await run("open", { changeMeanwhile: true });
  assert.deepEqual([moved.payUrl, moved.expired, moved.links], [null, [], [["h-old", "revoked"], ["h-page", "checkout_pending"]]]);
  assert.ok(change(moved.notices).titleEl.includes(NOTICE_EL));
});

test("R21C-2: stripe-expire — checkoutPageStates returns only open / expired pages (complete, unreadable or no key: left out, kept); expireCheckoutSessions returns the pages Stripe closed", async () => {
  const calls: string[] = [];
  const sessions = {
    retrieve: async (id: string) => { calls.push(`get:${id}`); if (id === "cs_err") throw Error("down"); return { id, status: id.slice(3) }; },
    expire: async (id: string) => { calls.push(`expire:${id}`); if (id !== "cs_open") throw Error("not open"); return { id, status: "expired" }; },
  };
  class FakeStripe { checkout = { sessions }; }
  const load = (key: string | null) => moduleFromSource("lib/stripe-expire.ts", { stripe: { __esModule: true, default: FakeStripe }, "@/lib/provider-connections": { stripeCredentials: async () => (key ? { secretKey: key } : null) } });
  const m = load("sk_test_x");
  // R23A NIT-1: a complete page is read (`kept`: not closable); an unreadable one is left out
  assert.deepEqual(plain([...(await m.checkoutPageStates(o, ["cs_open", "cs_expired", "cs_complete", "cs_err"])).entries()]), [["cs_open", "open"], ["cs_expired", "expired"], ["cs_complete", "kept"]]);
  assert.deepEqual(plain(await m.expireCheckoutSessions(o, ["cs_open", "cs_complete"])), ["cs_open"]);
  assert.deepEqual(plain(await m.expireCheckoutSessions(o, [])), []);
  const none = load(null);
  assert.equal((await none.checkoutPageStates(o, ["cs_open"])).size, 0, "no Stripe key: nothing read → every page kept");
  assert.deepEqual(plain(await none.expireCheckoutSessions(o, ["cs_open"])), []);
});

// ───────────── review 22A ─────────────

test("R22A NIT-4: expireCheckoutSessions — an expire Stripe refuses on a page already `expired` counts as closed (no spurious «could not be closed»); complete / unreadable: not closed", async () => {
  const sessions = {
    retrieve: async (id: string) => { if (id === "cs_err") throw Error("down"); return { id, status: id.slice(3) }; },
    expire: async (id: string) => { if (id !== "cs_open") throw Error("not open"); return { id, status: "expired" }; },
  };
  class FakeStripe { checkout = { sessions }; }
  const m = moduleFromSource("lib/stripe-expire.ts", { stripe: { __esModule: true, default: FakeStripe }, "@/lib/provider-connections": { stripeCredentials: async () => ({ secretKey: "sk_test_x" }) } });
  assert.deepEqual(plain(await m.expireCheckoutSessions(o, ["cs_open", "cs_expired", "cs_complete", "cs_err"])), ["cs_open", "cs_expired"]);
});

// ───────────── review 22B ─────────────

test("R22B MED: the climate credit is weighted by the configured rates only when EVERY old night is covered by an active rate; otherwise the per-night average (winter row deactivated: 2×€1.50 + 2×€8 charged)", async () => {
  // 30 Mar – 3 Apr 2027: charged 150 + 150 + 800 + 800 = 1900; the winter (€1.50) row has since been deactivated
  const seasons: [string, string, number, string, number, string | null, string | null][] = [["Climate resilience fee", "climate_resilience", 150, "per_room_night", 0, "2026-11-01", "2027-03-31"], ["Climate resilience fee", "climate_resilience", 800, "per_room_night", 1, "2027-04-01", "2027-10-31"]];
  const run = async (checkIn: string, checkOut: string) => {
    const t = await setup(1, "");
    await chargesTable(t, seasons);
    const id = await phoneBooking(t.pool, 4, [["tax", "Climate resilience fee", 1900]], "2027-03-30");
    const r = await changeDates(t, id, checkOut, availabilityModule(t.pool), checkIn);
    return { lines: plain(r.q.chargeLines).map((l: { category: string; amountCents: number }) => [l.category, l.amountCents]), climate: r.after.climate };
  };
  // drop Apr 1 + Apr 2: the average (1900 / 4 × 2 = 950), never the whole 1900 (only the summer row is active)
  assert.deepEqual(await run("2027-03-30", "2027-04-01"), { lines: [["tax", -950]], climate: 950 });
  // drop Mar 30 + Mar 31: the average 950, never 0 (no active rate covers those nights)
  assert.deepEqual(await run("2027-04-01", "2027-04-03"), { lines: [["tax", -950]], climate: 950 });
});

test("R22B NIT-3: several payers with a binding cap — the rounding rest never takes a payer's climate bucket below zero (clamped, moved to a payer with room); quote = apply", async () => {
  const t = await setup(1, `($1,'Climate resilience fee','climate_resilience',555,'per_room_night',1,1)`);
  const id = await phoneBooking(t.pool, 3, [["tax", "Climate resilience fee", 1000, "guest"], ["tax", "Correction (manual)", -500, "guest"], ["tax", "Climate resilience fee", 333, "company"], ["tax", "Climate resilience fee", 333, "agency"]]);
  const before = await folioOf(t.pool, id);
  const r = await changeDates(t, id, "2027-07-11");
  const after = await folioOf(t.pool, id);
  const credit = plain(r.q.chargeLines).reduce((a: number, l: { amountCents: number }) => a + l.amountCents, 0);
  assert.equal(credit, -833, "credit capped by the guest's €5 net tax (500 × 1666 / 1000)");
  for (const payer of ["guest", "company", "agency"]) {
    const b = plain(fiscal.payerBuckets(after.nightRows, after.entryRows, payer)) as { climate: number };
    assert.ok(b.climate >= 0, `${payer}: ${b.climate}`);
  }
  assert.equal((plain(fiscal.payerBuckets(before.nightRows, before.entryRows, "guest")) as { climate: number }).climate, 500);
  assert.equal((plain(fiscal.payerBuckets(after.nightRows, after.entryRows, "guest")) as { climate: number }).climate, 0);
});

/** A phone booking with a balance page for the OLD amount in progress (h-page, cs_r22b_page) and an active link (h-old). */
async function bookingWithPage(t: Awaited<ReturnType<typeof setup>>, paid = false) {
  const id = await phoneBooking(t.pool, 3, [["tax", "Climate resilience fee", 1500]]);
  if (paid) await t.pool.query(`UPDATE bookings SET balance_cents=0 WHERE id=$1`, [id]);
  const now = Date.now();
  await t.pool.query(`INSERT INTO balance_payment_links(owner_id,booking_id,token_hash,status,expires_at,created_at) VALUES($1,$2,'h-old','active',$3,$4)`, [o, id, now + 86_400_000, now]);
  await t.pool.query(`INSERT INTO balance_payment_links(owner_id,booking_id,token_hash,status,expires_at,created_at,checkout_session_id,checkout_expires_at,amount_cents) VALUES($1,$2,'h-page','checkout_pending',$3,$4,'cs_r22b_page',$5,31500)`, [o, id, now + 86_400_000, now, now + 20 * 60_000]);
  return id;
}
const R22_NOTICE_EL = "πληρωμή σε εξέλιξη στη σελίδα πληρωμής — δεν δημιουργήθηκε νέος σύνδεσμος· ελέγξτε μετά την ολοκλήρωση";
const R22_NOTICE_EN = "payment in progress on the payment page — no new link made; check once it completes";
const R23_REFUND_EL = "σελίδα πληρωμής ίσως ακόμη πληρωθεί — ελέγξτε το Stripe πριν την επιστροφή χρημάτων";
const R23_REFUND_EN = "a payment page may still be paid — check Stripe before any refund";
const linkStates = async (t: Awaited<ReturnType<typeof setup>>, id: unknown) => (await t.pool.query(`SELECT token_hash,status FROM balance_payment_links WHERE booking_id=$1 ORDER BY id`, [id])).rows.map((x) => [x.token_hash === "h-old" || x.token_hash === "h-page" ? x.token_hash : "new", x.status]);

test("R22B LOW-3: a page in progress is named in the staff notice when a refund is due too; a guest cancellation checks it before revoking the links and says so", async () => {
  const balancePayment = moduleFromSource("lib/balance-payment.ts", { "../scripts/payment-progress-core.mjs": progress, "./payment-wait-i18n.ts": waitTexts });
  const stripeExpire = { checkoutPageStates: async () => new Map(), expireCheckoutSessions: async () => [] };
  // shorter stay, fully paid → refund due, page kept in progress (Stripe not read)
  const t = await setup(1, `($1,'Climate resilience fee','climate_resilience',500,'per_room_night',1,1)`);
  const id = await bookingWithPage(t, true);
  const notices: { titleEl: string; titleEn: string }[] = [];
  const self = selfServiceModule(t.pool, availabilityModule(t.pool), { PUBLIC_BOOKING_MODE: "open" }, notices, undefined, balancePayment, stripeExpire);
  const q = await self.quoteChange(t.pool, await bookingRow(t.pool, self, id), IN, "2027-07-12", "en");
  assert.ok(q.ok && q.refundDueCents > 0, JSON.stringify(q));
  await self.applyChange(await manageToken(t.pool, id), IN, "2027-07-12", q.newTotalCents, "en");
  const n = notices.find((x) => x.titleEl.startsWith("Αλλαγή ημερομηνιών από τον επισκέπτη"))!;
  // R23 N1: a refund due — the page may still be paid: check Stripe before refunding (never «no new link made»)
  assert.ok(n.titleEl.includes(R23_REFUND_EL), n.titleEl);
  assert.ok(n.titleEn.includes(R23_REFUND_EN), n.titleEn);
  assert.ok(!n.titleEl.includes(R22_NOTICE_EL) && !n.titleEn.includes(R22_NOTICE_EN), n.titleEn);
  // cancellation
  const t2 = await setup(1, `($1,'Climate resilience fee','climate_resilience',500,'per_room_night',1,1)`);
  const id2 = await bookingWithPage(t2);
  const notices2: { titleEl: string; titleEn: string }[] = [];
  const self2 = selfServiceModule(t2.pool, availabilityModule(t2.pool), { PUBLIC_BOOKING_MODE: "open" }, notices2, undefined, balancePayment, stripeExpire);
  await self2.cancelBooking(await manageToken(t2.pool, id2));
  const c = notices2.find((x) => x.titleEl.startsWith("Ακύρωση από τον επισκέπτη"))!;
  assert.ok(c.titleEl.includes(R23_REFUND_EL), c.titleEl);
  assert.ok(c.titleEn.includes(R23_REFUND_EN), c.titleEn);
  assert.ok(!c.titleEl.includes(R22_NOTICE_EL), c.titleEl);
  // no page in progress: no such words
  const t3 = await setup(1, `($1,'Climate resilience fee','climate_resilience',500,'per_room_night',1,1)`);
  const id3 = await phoneBooking(t3.pool, 3, [["tax", "Climate resilience fee", 1500]]);
  const notices3: { titleEl: string; titleEn: string }[] = [];
  await selfServiceModule(t3.pool, availabilityModule(t3.pool), { PUBLIC_BOOKING_MODE: "open" }, notices3, undefined, balancePayment, stripeExpire).cancelBooking(await manageToken(t3.pool, id3));
  assert.ok(!notices3[0].titleEl.includes(R22_NOTICE_EL) && !notices3[0].titleEl.includes(R23_REFUND_EL), notices3[0].titleEl);
});

test("R22B NIT-1: a balance due with no link only because a page is in progress → applyChange says paymentInProgress; the guest page shows it in every language", async () => {
  const balancePayment = moduleFromSource("lib/balance-payment.ts", { "../scripts/payment-progress-core.mjs": progress, "./payment-wait-i18n.ts": waitTexts });
  const t = await setup(1, `($1,'Climate resilience fee','climate_resilience',500,'per_room_night',1,1)`);
  const id = await bookingWithPage(t);
  const self = selfServiceModule(t.pool, availabilityModule(t.pool), { PUBLIC_BOOKING_MODE: "open" }, [], undefined, balancePayment, { checkoutPageStates: async () => new Map(), expireCheckoutSessions: async () => [] });
  const q = await self.quoteChange(t.pool, await bookingRow(t.pool, self, id), IN, OUT, "en");
  const r = await self.applyChange(await manageToken(t.pool, id), IN, OUT, q.newTotalCents, "en");
  assert.deepEqual([r.payUrl, r.paymentUnderReview, r.paymentInProgress], [null, false, true]);
  // a new link made: not in progress
  const t2 = await setup(1, `($1,'Climate resilience fee','climate_resilience',500,'per_room_night',1,1)`);
  const id2 = await phoneBooking(t2.pool, 3, [["tax", "Climate resilience fee", 1500]]);
  const self2 = selfServiceModule(t2.pool, availabilityModule(t2.pool), { PUBLIC_BOOKING_MODE: "open" }, [], undefined, balancePayment, { checkoutPageStates: async () => new Map(), expireCheckoutSessions: async () => [] });
  const q2 = await self2.quoteChange(t2.pool, await bookingRow(t2.pool, self2, id2), IN, OUT, "en");
  const r2 = await self2.applyChange(await manageToken(t2.pool, id2), IN, OUT, q2.newTotalCents, "en");
  assert.equal(r2.paymentInProgress, false);
  assert.match(String(r2.payUrl), /^\/pay-balance/);
  const text = moduleFromSource("lib/payment-review-text.ts");
  for (const lang of ["el", "en", "fr", "de", "it", "es"]) assert.ok(String(text.PAYMENT_IN_PROGRESS_TEXT[lang] ?? "").length > 10, lang);
  // R23A NIT-6: neutral — a page in progress may not have been paid at all
  assert.equal(text.PAYMENT_IN_PROGRESS_TEXT.el, "Υπάρχει ήδη μια σελίδα πληρωμής σε εξέλιξη — θα σας ενημερώσουμε για το υπόλοιπο.");
  assert.equal(text.PAYMENT_IN_PROGRESS_TEXT.en, "A payment page is already in progress — we will let you know about the balance.");
  for (const lang of ["el", "en", "fr", "de", "it", "es"]) assert.doesNotMatch(String(text.PAYMENT_IN_PROGRESS_TEXT[lang]), /previous payment|προηγούμενη πληρωμή|paiement précédent|vorherige Zahlung|pagamento precedente|pago anterior/i, lang);
  assert.match(readFileSync("app/api/public/manage-booking/change/route.ts", "utf8"), /paymentInProgress: r\.paymentInProgress/);
  assert.match(readFileSync("app/manage-booking/manage-booking.tsx", "utf8"), /d\.paymentInProgress&&!d\.payUrl&&!d\.paymentUnderReview\?` \$\{paymentInProgressText\(lang\)\}`/);
});

test("R22A: after commit — closing the old pages fails (DB error): the committed date change still succeeds; a page Stripe could not be read is closed best effort and revoked only once Stripe confirms", async () => {
  const realBalance = moduleFromSource("lib/balance-payment.ts", { "../scripts/payment-progress-core.mjs": progress, "./payment-wait-i18n.ts": waitTexts });
  const run = async (o2: { state?: "open" | null; expireOk?: boolean; revokeFails?: boolean }) => {
    const t = await setup(1, `($1,'Climate resilience fee','climate_resilience',500,'per_room_night',1,1)`);
    const id = await bookingWithPage(t);
    const expired: string[][] = [];
    const stripeExpire = {
      checkoutPageStates: async () => new Map(o2.state ? [["cs_r22b_page", o2.state]] : []),
      expireCheckoutSessions: async (_o: string, ids: string[]) => { if (ids.length) expired.push(plain(ids)); return o2.expireOk === false ? [] : ids; },
    };
    const balancePayment = o2.revokeFails ? { ...realBalance, revokeClosedPages: async () => { throw Error("connection terminated"); } } : realBalance;
    const notices: { titleEl: string; titleEn: string }[] = [];
    const self = selfServiceModule(t.pool, availabilityModule(t.pool), { PUBLIC_BOOKING_MODE: "open" }, notices, undefined, balancePayment, stripeExpire);
    const q = await self.quoteChange(t.pool, await bookingRow(t.pool, self, id), IN, OUT, "en");
    const r = await self.applyChange(await manageToken(t.pool, id), IN, OUT, q.newTotalCents, "en");
    return { r, expired, links: await linkStates(t, id), notices, checkOut: (await t.pool.query(`SELECT check_out FROM bookings WHERE id=$1`, [id])).rows[0].check_out };
  };
  // (a) the page was open at Stripe and closed, but revoking it fails after commit: still a success for the guest
  const failed = await run({ state: "open", revokeFails: true });
  assert.equal(String(failed.checkOut).slice(0, 10), OUT);
  assert.match(String(failed.r.payUrl), /^\/pay-balance/);
  // (b) Stripe not read: closed best effort after commit, revoked once Stripe confirms
  const unread = await run({ state: null });
  assert.deepEqual(unread.expired, [["cs_r22b_page"]]);
  assert.deepEqual(unread.links, [["h-old", "revoked"], ["h-page", "revoked"]]);
  assert.equal(unread.r.payUrl, null);
  assert.ok(unread.notices.some((n) => /έκλεισε στο Stripe/.test(n.titleEl) && /closed at Stripe/.test(n.titleEn)), JSON.stringify(unread.notices));
  // Stripe refuses (complete / processing): kept, never revoked
  const kept = await run({ state: null, expireOk: false });
  assert.deepEqual(kept.expired, [["cs_r22b_page"]]);
  assert.deepEqual(kept.links, [["h-old", "revoked"], ["h-page", "checkout_pending"]]);
});

// ───────────── review 23 ─────────────

test("R23 L3: seasonal climate rows priced per night at the rows valid that night (valid_from < check-out, valid_to inclusive); booking = date change", async () => {
  const t = await setup(1, "");
  // nights Jul 10–13: €1.50 on Jul 10–11, €5.00 on Jul 12–13; a €9.00 row starting on check-out day (Jul 14) is not charged
  await chargesTable(t, [["Climate resilience fee", "climate_resilience", 150, "per_room_night", 1, "2027-04-01", "2027-07-11"], ["Climate resilience fee", "climate_resilience", 500, "per_room_night", 1, "2027-07-12", "2027-07-13"], ["Climate resilience fee", "climate_resilience", 900, "per_room_night", 1, "2027-07-14", "2027-09-30"]]);
  const a = await availabilityModule(t.pool).publicAvailability({ ownerId: o, checkIn: IN, checkOut: OUT, adults: 2, children: 0, rooms: 1, lang: "en" });
  assert.deepEqual(a.charges.map((c: any) => [c.amount_cents, c.multiplier, c.total_cents]), [[150, 2, 300], [500, 2, 1000]], "the row starting on check-out day is not listed");
  const { availability, bookings, quotedTotal } = await checkoutAndFulfil(t, { adults: 2, rooms: 1, roomIds: [1] }, full);
  assert.equal(quotedTotal, 40000 + 300 + 1000);
  assert.equal((await unchangedStayDifference(t, availability, bookings[0])).difference, 0, "a date-change quote of the same stay: no phantom difference");
  // one more night (Jul 14): the €9.00 row only
  const r = await changeDates(t, bookings[0].id, "2027-07-15", availability);
  assert.equal(r.before.climate, 1300);
  assert.equal(r.after.climate, 1300 + 900);
});

test("R23A NIT-2: «page closed — send the guest a link» only when nothing on the booking is still in progress after the revokes", async () => {
  const balancePayment = moduleFromSource("lib/balance-payment.ts", { "../scripts/payment-progress-core.mjs": progress, "./payment-wait-i18n.ts": waitTexts });
  const run = async (closes: string[]) => {
    const t = await setup(1, `($1,'Climate resilience fee','climate_resilience',500,'per_room_night',1,1)`);
    const id = await bookingWithPage(t);
    const now = Date.now();
    // a second page in progress for the old amount (Stripe not read about either)
    await t.pool.query(`INSERT INTO balance_payment_links(owner_id,booking_id,token_hash,status,expires_at,created_at,checkout_session_id,checkout_expires_at,amount_cents) VALUES($1,$2,'h-page2','checkout_pending',$3,$4,'cs_r23_page2',$5,31500)`, [o, id, now + 86_400_000, now, now + 20 * 60_000]);
    const stripeExpire = { checkoutPageStates: async () => new Map(), expireCheckoutSessions: async (_o: string, ids: string[]) => ids.filter((x) => closes.includes(x)) };
    const notices: { titleEl: string; titleEn: string }[] = [];
    const self = selfServiceModule(t.pool, availabilityModule(t.pool), { PUBLIC_BOOKING_MODE: "open" }, notices, undefined, balancePayment, stripeExpire);
    const q = await self.quoteChange(t.pool, await bookingRow(t.pool, self, id), IN, OUT, "en");
    await self.applyChange(await manageToken(t.pool, id), IN, OUT, q.newTotalCents, "en");
    return notices.some((n) => /send the guest a link for the new balance/.test(n.titleEn) && /στείλτε στον επισκέπτη σύνδεσμο/.test(n.titleEl));
  };
  assert.equal(await run(["cs_r22b_page"]), false, "one page closed, the other still in progress: no «send a link»");
  assert.equal(await run(["cs_r22b_page", "cs_r23_page2"]), true, "both closed: staff told to send a link");
});
