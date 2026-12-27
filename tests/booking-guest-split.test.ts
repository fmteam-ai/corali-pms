// Review finding 3: a multi-room booking from the booking engine creates one reservation per room, and each room must
// carry its own share of the party, not the whole group. Checked end to end against the real schema (PGlite):
// fulfilment of the paid session, then a guest date change of one of the split rooms (quoteChange asks for 1 room).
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
  vm.runInNewContext(compiled, { exports, require: (name: string) => (name in dependencies ? dependencies[name] : require(name)), console: { ...console, error: () => undefined }, Date, JSON, String, Number, Math, Map, Set, Array, Error, Promise, Object, Buffer, Intl, crypto }, { filename: path });
  return exports as Record<string, any>;
}
type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, any>[]; rowCount: number }> };
const adapter = (d: { query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[]; affectedRows?: number }> }): Q => ({ query: async (sql, params = []) => { const r = await d.query(sql, params); return { rows: r.rows as Record<string, any>[], rowCount: r.affectedRows || r.rows.length }; } });

const o = "hotel-corali", IN = "2027-07-10", OUT = "2027-07-14";
const stripeFulfillment = moduleFromSource("lib/stripe-fulfillment.ts");
const fulfillment = moduleFromSource("lib/booking-fulfillment.ts", { "@/lib/folio-db": { postOnlineFolio: async () => undefined }, "@/lib/pms-notifications": { pushNotification: async () => 1 }, "@/lib/stripe-fulfillment": stripeFulfillment, "@/lib/channel-sync": { enqueueAvailability: async () => undefined } });
// JSON round trip: objects made inside the vm context have another realm's prototypes (deepStrictEqual compares them).
const split = (a: number, c: number, n: number) => JSON.parse(JSON.stringify(fulfillment.splitGuests(a, c, n))) as { adults: number; children: number }[];

test("the party is split across rooms like the quote assumed (even share, adults first)", () => {
  assert.deepEqual(split(4, 0, 2), [{ adults: 2, children: 0 }, { adults: 2, children: 0 }]);
  assert.deepEqual(split(4, 0, 3), [{ adults: 2, children: 0 }, { adults: 1, children: 0 }, { adults: 1, children: 0 }]);
  assert.deepEqual(split(4, 2, 2), [{ adults: 2, children: 1 }, { adults: 2, children: 1 }]);
  assert.deepEqual(split(4, 2, 3), [{ adults: 2, children: 0 }, { adults: 1, children: 1 }, { adults: 1, children: 1 }]);
  assert.deepEqual(split(3, 1, 2), [{ adults: 2, children: 0 }, { adults: 1, children: 1 }]);
  assert.deepEqual(split(2, 3, 2), [{ adults: 1, children: 2 }, { adults: 1, children: 1 }]);
  assert.deepEqual(split(2, 1, 1), [{ adults: 2, children: 1 }], "one room keeps the whole party");
  // Exhaustive: totals preserved, one adult per room when there are enough, never more people than the quote's
  // capacity filter (ceil(people / rooms)), and rooms differ by at most one person.
  for (let rooms = 1; rooms <= 10; rooms++) for (let adults = 1; adults <= 20; adults++) for (let children = 0; children <= 20; children++) {
    const s = split(adults, children, rooms), sizes = s.map((r) => r.adults + r.children);
    assert.equal(s.reduce((n, r) => n + r.adults, 0), adults);
    assert.equal(s.reduce((n, r) => n + r.children, 0), children);
    assert.ok(s.every((r) => r.children >= 0));
    if (adults >= rooms) assert.ok(s.every((r) => r.adults >= 1));
    assert.ok(Math.max(...sizes) <= Math.ceil((adults + children) / rooms));
    assert.ok(Math.max(...sizes) - Math.min(...sizes) <= 1);
  }
  assert.throws(() => split(2, 0, 0), /INVALID_ALLOCATION/);
});

async function setup(rooms: number) {
  const database = new PGlite();
  await database.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const pool = adapter(database);
  for (let i = 1; i <= rooms; i++) await database.query(`INSERT INTO rooms(id,owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,$2,$3,'double',2,1,10000,'available')`, [i, o, `10${i}`]);
  await database.query(`INSERT INTO rate_plans(owner_id,plan_key,name,adjustment_percent,payment_policy) VALUES($1,'flexible','Flexible',0,'flexible')`, [o]);
  return { database, pool };
}

async function paidSession(t: Awaited<ReturnType<typeof setup>>, roomIds: number[], adults: number, children: number) {
  const total = 40000 * roomIds.length;
  const s = (await t.pool.query(
    `INSERT INTO booking_sessions(owner_id,token,guest_first_name,guest_last_name,guest_email,guest_phone,country,check_in,check_out,guests,children,rooms_count,room_allocations,room_key,rate_policy,room_subtotal_cents,total_cents,status,recovery_due_at,created_at,updated_at,payment_gateway,payable_cents,cancellation_days,refund_percent)
     VALUES($1,$2,'Anna','G','anna@example.com','+300000000','GR',$3,$4,$5,$6,$7,$8,'double','flexible',$9,$9,'payment_pending',$10,$11,$11,'stripe',$9,7,100) RETURNING *`,
    [o, crypto.randomUUID(), IN, OUT, adults, children, roomIds.length, JSON.stringify(roomIds), total, Date.now() + 60_000, Date.now()],
  )).rows[0];
  await fulfillment.fulfillBookingSession(t.pool, o, s, { provider: "stripe", reference: `pi_${s.id}`, amountCents: total });
  return (await t.pool.query(`SELECT id,room_id,adults,children FROM bookings WHERE owner_id=$1 ORDER BY id`, [o])).rows.map((b) => ({ ...b, id: Number(b.id), room_id: Number(b.room_id), adults: Number(b.adults), children: Number(b.children) }));
}

test("fulfilment: 2 rooms / 4 adults → 2+2; 3 rooms / 4 adults → 2+1+1; children split; one room keeps everyone", async () => {
  let t = await setup(2);
  assert.deepEqual((await paidSession(t, [1, 2], 4, 0)).map((b) => [b.room_id, b.adults, b.children]), [[1, 2, 0], [2, 2, 0]]);
  t = await setup(3);
  assert.deepEqual((await paidSession(t, [1, 2, 3], 4, 0)).map((b) => [b.room_id, b.adults, b.children]), [[1, 2, 0], [2, 1, 0], [3, 1, 0]]);
  t = await setup(3);
  assert.deepEqual((await paidSession(t, [1, 2, 3], 4, 2)).map((b) => [b.adults, b.children]), [[2, 0], [1, 1], [1, 1]]);
  t = await setup(1);
  assert.deepEqual((await paidSession(t, [1], 2, 1)).map((b) => [b.adults, b.children]), [[2, 1]]);
});

test("guest date change of one split room: quoted for that room's own party (available, per-person charges for 2)", async () => {
  const t = await setup(2);
  // A per-person charge shows the per-person pricing the date change uses.
  await t.database.query(`INSERT INTO mandatory_charges(owner_id,name,category,amount_cents,calculation_mode,active,created_at) VALUES($1,'Cleaning','fee',500,'per_person',1,1)`, [o]);
  const [first] = await paidSession(t, [1, 2], 4, 0);
  const env = { env: () => ({ PMS_OWNER_ID: o, PUBLIC_BOOKING_MODE: "live" }) };
  const db = { db: () => t.pool, withTransaction: async (fn: (c: Q) => Promise<unknown>) => fn(t.pool) };
  const tapeChart = moduleFromSource("lib/tape-chart.ts");
  const availability = moduleFromSource("lib/public-rate.ts", { "@/lib/db": db, "@/lib/booking-i18n": moduleFromSource("lib/booking-i18n.ts"), "@/lib/room-pricing": moduleFromSource("lib/room-pricing.ts"), "@/lib/direct-pricing": moduleFromSource("lib/direct-pricing.ts"), "@/lib/amenity-icons": moduleFromSource("lib/amenity-icons.ts"), "@/lib/tape-chart": tapeChart, "@/lib/season-rates": moduleFromSource("lib/season-rates.ts"), "@/lib/min-stay": moduleFromSource("lib/min-stay.ts"), "@/lib/climate-fee": moduleFromSource("lib/climate-fee.ts"), "@/lib/room-card": moduleFromSource("lib/room-card.ts"), "@/lib/offers": moduleFromSource("lib/offers.ts") });
  const selfService = moduleFromSource("lib/guest-self-service.ts", { "@/lib/ota-booking": moduleFromSource("lib/ota-booking.ts"), "@/lib/climate-fee": moduleFromSource("lib/climate-fee.ts"), "@/lib/channel-sync": { enqueueAvailability: async () => undefined }, "@/lib/db": db, "@/lib/env": env, "@/lib/folio": moduleFromSource("lib/folio.ts"), "@/lib/folio-db": { ensureFolio: async () => undefined, recalcBooking: async () => undefined }, "@/lib/guest-changes": moduleFromSource("lib/guest-changes.ts"), "@/lib/pms-notifications": { pushNotification: async () => 1 }, "@/lib/public-rate": availability, "@/lib/security/tokens": moduleFromSource("lib/security/tokens.ts"), "@/lib/guest-messages": { cancellationPayload: () => ({}), queueGuestMessage: async () => undefined }, "@/lib/tape-chart": tapeChart, "@/lib/booking-gate-core": moduleFromSource("lib/booking-gate-core.ts"), "@/lib/balance-payment": { revokeOpenBalanceLinks: async () => [], revokeLinksForNewAmount: async () => ({ expire: [], inProgress: false }) }, "@/lib/stripe-expire": { expireCheckoutSessions: async () => undefined } });
  const b = (await t.pool.query(`SELECT ${selfService.BOOKING_COLUMNS} FROM bookings b LEFT JOIN rooms r ON r.id=b.room_id AND r.owner_id=b.owner_id WHERE b.id=$1`, [first.id])).rows[0];
  assert.equal(Number(b.adults), 2);
  // the room's per-person charge as the online folio posts it (postOnlineFolio is stubbed here): a date change re-prices
  // mandatory charges only when the folio holds them (review 5)
  await t.pool.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,category,description,amount_cents,payer,actor_id,created_at) VALUES($1,$2,'charge','fee','Cleaning',1000,'guest','online',1)`, [o, first.id]);
  // One night shorter, inside the booked stay (no new inventory, so no booking gate): same room, 3 nights × €100.
  const quote = await selfService.quoteChange(t.pool, b, IN, "2027-07-13", "en");
  assert.equal(quote.ok, true, `expected a quote, got ${JSON.stringify(quote)}`);
  assert.equal(quote.roomId, 1);
  assert.equal(quote.roomCents, 30000);
  assert.equal(quote.chargesCents, 2 * 500, "per-person charge for this room's 2 guests, not the whole group of 4");
  // Before the fix each room recorded the whole group: the same change asked for one room for 4 and failed.
  assert.equal(JSON.stringify(await selfService.quoteChange(t.pool, { ...b, adults: 4 }, IN, "2027-07-13", "en")), JSON.stringify({ ok: false, error: "UNAVAILABLE" }));
});
