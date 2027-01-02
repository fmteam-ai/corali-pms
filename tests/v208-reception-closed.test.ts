// v208 (owner 26/12/2026), end to end on the real routes and the real schema (PGlite):
// - reception new reservation priced by the booking engine (quote route), the server adding the same mandatory charges
//   (climate resilience fee) to an itemised folio, the plan's cancellation terms, a manual price recorded (who, engine vs
//   manual), amounts / phone validated on the server, a closed period refused unless staff confirm the override;
// - a reception date change re-prices the climate fee already in the folio;
// - «Κλείσιμο κρατήσεων για περίοδο» (PMS API): stored as a stop-sell closed_period row, on / off, not editable from the
//   ordinary rules page, and refusing the guest's self-service date change.
import { test } from "node:test";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { freshDb, harness, loadModule, loadRoute, owner, post, ORIGIN, OWNER as o, type Q } from "./helpers/route-harness.ts";

const IN = "2027-07-10", OUT = "2027-07-14";
async function seed(q: Q) {
  await q(`INSERT INTO rooms(id,owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES(1,$1,'101','double',2,1,10000,'clean'),(2,$1,'102','double',2,1,10000,'clean')`, [o]);
  await q(`INSERT INTO rate_plans(owner_id,plan_key,name,adjustment_percent,payment_policy) VALUES($1,'flexible','Flexible',0,'flexible'),($1,'non_refundable','Non-refundable',-10,'non_refundable')`, [o]);
  await q(`INSERT INTO mandatory_charges(owner_id,name,category,amount_cents,calculation_mode,active,created_at) VALUES($1,'Τέλος ανθεκτικότητας στην κλιματική κρίση','climate_resilience',150,'per_room_night',1,1)`, [o]);
}
async function setup() {
  const db = await freshDb();
  harness.db = db;
  harness.user = owner();
  await seed(db.query);
  return db;
}
const quote = (body: Record<string, unknown>) => post(loadRoute("app/api/pms/reservations/quote/route.ts"), "/api/pms/reservations/quote", body);
const create = (body: Record<string, unknown>) => post(loadRoute("app/api/pms/reservations/route.ts"), "/api/pms/reservations", { guestName: "Test Guest", guestEmail: null, guestPhone: "+30 6900000000", guestLanguage: "el", roomId: 1, checkIn: IN, checkOut: OUT, channel: "phone", adults: 2, children: 0, ...body });
const closePeriod = (q: Q, from: string, to: string, message = "") => q(`INSERT INTO booking_restrictions(owner_id,name,starts_on,ends_on,minimum_stay,room_codes,rate_plan_keys,priority,active,stop_sell,kind,guest_message,created_at,updated_at) VALUES($1,'Κλείσιμο κρατήσεων',$2,$3,1,'[]','[]',0,1,1,'closed_period',$4,1,1)`, [o, from, to, message || null]);

test("reception quote: the booking engine's price, plans, climate fee and suggested deposit for the chosen room", async () => {
  await setup();
  const r = await quote({ roomId: 1, checkIn: IN, checkOut: OUT, adults: 2, children: 0 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const q = r.body.quote;
  assert.equal(q.nights, 4);
  assert.deepEqual(q.warnings, []);
  assert.equal(q.room.free, true);
  assert.equal(q.chargesCents, 600, "1,50 € × 4 nights");
  const flexible = q.plans.find((p: { key: string }) => p.key === "flexible");
  assert.ok(flexible, JSON.stringify(q.plans));
  assert.equal(flexible.roomCents, 40000);
  assert.equal(flexible.totalCents, 40600);
  assert.ok(flexible.depositCents > 0 && flexible.depositCents <= flexible.totalCents);
  assert.ok(q.plans.some((p: { key: string; roomCents: number }) => p.key === "non_refundable" && p.roomCents < 40000), "the non-refundable plan is offered too");
  // the same total as the public engine (lib/public-rate.ts) for the same stay
  const { publicAvailability } = loadModule("lib/public-rate.ts");
  const pub = await publicAvailability({ ownerId: o, checkIn: IN, checkOut: OUT, adults: 2, children: 0, rooms: 1, lang: "el", couponCode: null });
  assert.equal(pub.rooms[0].plans.find((p: { key: string }) => p.key === "flexible").totalCents, flexible.roomCents);
});

test("reception quote warnings: room taken, stop sell restriction, closed period, minimum stay", async () => {
  const db = await setup();
  await db.query(`INSERT INTO bookings(owner_id,reference,guest_name,room_id,check_in,check_out,status,total_cents,balance_cents,created_at) VALUES($1,'X1','Other',1,$2,$3,'confirmed',1,1,1)`, [o, IN, OUT]);
  const taken = (await quote({ roomId: 1, checkIn: IN, checkOut: OUT, adults: 2, children: 0 })).body.quote;
  assert.ok(taken.warnings.includes("ROOM_UNAVAILABLE"), JSON.stringify(taken.warnings));
  assert.ok(taken.plans.length > 0, "still priced from the category");
  await db.query(`INSERT INTO booking_restrictions(owner_id,name,starts_on,ends_on,minimum_stay,room_codes,rate_plan_keys,priority,active,stop_sell,created_at,updated_at) VALUES($1,'Stop','2027-08-01','2027-08-05',1,'[]','[]',0,1,1,1,1),($1,'Min','2027-09-01','2027-09-30',5,'[]','[]',0,1,0,1,1)`, [o]);
  const stop = (await quote({ roomId: 2, checkIn: "2027-08-02", checkOut: "2027-08-04", adults: 2, children: 0 })).body.quote;
  assert.ok(stop.warnings.includes("RESTRICTED"), JSON.stringify(stop.warnings));
  assert.ok(stop.plans.length > 0 && stop.plans.every((p: { restricted: boolean }) => p.restricted), "reception still sees the price");
  const min = (await quote({ roomId: 2, checkIn: "2027-09-10", checkOut: "2027-09-12", adults: 2, children: 0 })).body.quote;
  assert.ok(min.warnings.includes("MIN_STAY"), JSON.stringify(min.warnings));
  assert.equal(min.minNights, 5);
  await closePeriod(db.query, "2027-10-01", "2027-10-31", "Κλειστά τον Οκτώβριο");
  const closed = (await quote({ roomId: 2, checkIn: "2027-10-05", checkOut: "2027-10-07", adults: 2, children: 0 })).body.quote;
  assert.ok(closed.warnings.includes("CLOSED"), JSON.stringify(closed.warnings));
  assert.equal(closed.closed.reopensOn, "2027-11-01");
});

test("reception create: engine price + climate fee in an itemised folio, plan terms, paid amount, no override audit", async () => {
  const db = await setup();
  const r = await create({ roomAmount: "400", paidAmount: "100,50", ratePlanKey: "flexible" });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const b = r.body.booking;
  assert.equal(Number(b.total_cents), 40600, "room 400 € + climate fee 6 €");
  assert.equal(Number(b.balance_cents), 40600 - 10050);
  assert.equal(b.rate_policy, "flexible");
  const nights = (await db.query(`SELECT amount_cents FROM booking_nightly_rates WHERE owner_id=$1 AND booking_id=$2`, [o, b.id])).rows;
  assert.equal(nights.length, 4);
  assert.equal(nights.reduce((a, n) => a + Number(n.amount_cents), 0), 40000);
  const entries = (await db.query(`SELECT entry_type,category,amount_cents FROM folio_entries WHERE owner_id=$1 AND booking_id=$2 ORDER BY id`, [o, b.id])).rows.map((e) => [e.entry_type, e.category, Number(e.amount_cents)]);
  assert.deepEqual(entries, [["charge", "tax", 600], ["payment", "other", -10050]]);
  const audit = (await db.query(`SELECT action FROM reservation_audit WHERE owner_id=$1 AND booking_id=$2 ORDER BY id`, [o, b.id])).rows.map((x) => x.action);
  assert.deepEqual(audit, ["created"]);
});

test("reception create: a manual price is recorded (who, engine vs manual); the non-refundable plan's terms are kept", async () => {
  const db = await setup();
  const r = await create({ roomAmount: "350.00", paidAmount: "", ratePlanKey: "non_refundable" });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(Number(r.body.booking.total_cents), 35600);
  assert.equal(r.body.booking.rate_policy, "non_refundable");
  assert.equal(Number(r.body.booking.refund_percent), 0);
  const row = (await db.query(`SELECT actor_id,before_json,after_json FROM reservation_audit WHERE owner_id=$1 AND booking_id=$2 AND action='price_override'`, [o, r.body.booking.id])).rows[0];
  assert.ok(row, "override recorded");
  assert.equal(row.actor_id, "1");
  assert.equal(JSON.parse(String(row.before_json)).engineRoomCents, 36000);
  assert.deepEqual(JSON.parse(String(row.after_json)), { manualRoomCents: 35000, by: "owner1" });
});

test("reception create: amounts and phone validated on the server", async () => {
  await setup();
  for (const roomAmount of ["12a", "1.000,00", "-5", "10,123"]) {
    const r = await create({ roomAmount });
    assert.equal(r.status, 400, roomAmount);
    assert.equal(r.body.error, "INVALID_AMOUNT", roomAmount);
  }
  assert.equal((await create({ roomAmount: "100", paidAmount: "abc" })).body.error, "INVALID_AMOUNT");
  for (const guestPhone of ["69-123-456", "phone 123", "69+12345"]) {
    const r = await create({ roomAmount: "100", guestPhone });
    assert.equal(r.status, 400, guestPhone);
    assert.equal(r.body.error, "INVALID_PHONE", guestPhone);
  }
});

test("reception create inside a closed period: refused (HOTEL_CLOSED) unless staff confirm, then recorded", async () => {
  const db = await setup();
  await closePeriod(db.query, "2027-07-01", "2027-07-31");
  const refused = await create({ roomAmount: "400" });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error, "HOTEL_CLOSED");
  assert.equal(Number((await db.query(`SELECT COUNT(*)::int AS n FROM bookings WHERE owner_id=$1`, [o])).rows[0].n), 0);
  const ok = await create({ roomAmount: "400", overrideClosed: true });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  const audit = (await db.query(`SELECT action FROM reservation_audit WHERE owner_id=$1 AND booking_id=$2 ORDER BY id`, [o, ok.body.booking.id])).rows.map((x) => x.action);
  assert.ok(audit.includes("closed_period_override"), JSON.stringify(audit));
});

test("reception date change: the climate fee already in the folio follows the new number of nights", async () => {
  const db = await setup();
  const r = await create({ roomAmount: "400", ratePlanKey: "flexible" });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const id = Number(r.body.booking.id);
  const route = loadRoute("app/api/pms/reservations/[id]/route.ts") as unknown as { PATCH: (req: Request, ctx: unknown) => Promise<Response> };
  const res = await route.PATCH(new Request(`${ORIGIN}/api/pms/reservations/${id}`, { method: "PATCH", headers: { "Content-Type": "application/json", Origin: ORIGIN, "Sec-Fetch-Site": "same-origin" }, body: JSON.stringify({ version: Number(r.body.booking.version), action: "move", roomId: 1, checkIn: IN, checkOut: "2027-07-16" }) }), { params: Promise.resolve({ id: String(id) }) });
  assert.equal(res.status, 200, await res.clone().text());
  const tax = (await db.query(`SELECT COALESCE(SUM(amount_cents),0)::int AS s FROM folio_entries WHERE owner_id=$1 AND booking_id=$2 AND category='tax'`, [o, id])).rows[0].s;
  assert.equal(tax, 900, "1,50 € × 6 nights");
  const b = (await db.query(`SELECT total_cents FROM bookings WHERE owner_id=$1 AND id=$2`, [o, id])).rows[0];
  assert.equal(Number(b.total_cents), 40000 + 2 * 10000 + 900, "the 2 new nights (reconciled at the last rate) + the fee");
});

test("closed periods API: create, switch off / on, rules page cannot touch them, invalid dates refused, delete", async () => {
  const db = await setup();
  const api = loadRoute("app/api/pms/closed-periods/route.ts") as unknown as { POST: (r: Request, c?: unknown) => Promise<Response>; DELETE: (r: Request, c?: unknown) => Promise<Response> };
  const created = await post(api, "/api/pms/closed-periods", { startsOn: "2027-01-01", endsOn: "2027-03-31", message: "Το ξενοδοχείο λειτουργεί από Απρίλιο.", active: true });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const row = (await db.query(`SELECT * FROM booking_restrictions WHERE owner_id=$1 AND id=$2`, [o, created.body.id])).rows[0];
  assert.equal(row.kind, "closed_period");
  assert.equal(Number(row.stop_sell), 1, "a stop sell: OTAs closed through the channel restriction push");
  assert.equal(Number(row.active), 1);
  assert.equal(row.guest_message, "Το ξενοδοχείο λειτουργεί από Απρίλιο.");
  const { publicAvailability } = loadModule("lib/public-rate.ts");
  const stay = () => publicAvailability({ ownerId: o, checkIn: "2027-02-10", checkOut: "2027-02-12", adults: 2, children: 0, rooms: 1, lang: "en", couponCode: null });
  assert.equal((await stay()).rooms.length, 0);
  const off = await post(api, "/api/pms/closed-periods", { id: created.body.id, active: false });
  assert.equal(off.status, 200);
  assert.ok((await stay()).rooms.length > 0, "switched off: bookable");
  assert.equal((await stay()).closed, null);
  await post(api, "/api/pms/closed-periods", { id: created.body.id, active: true });
  assert.equal((await stay()).rooms.length, 0);
  const bad = await post(api, "/api/pms/closed-periods", { startsOn: "2027-03-31", endsOn: "2027-01-01" });
  assert.equal(bad.status, 400);
  // the ordinary rules API does not delete a closure
  const rules = loadRoute("app/api/pms/rules/route.ts") as unknown as { DELETE: (r: Request) => Promise<Response> };
  await rules.DELETE(new Request(`${ORIGIN}/api/pms/rules`, { method: "DELETE", headers: { "Content-Type": "application/json", Origin: ORIGIN, "Sec-Fetch-Site": "same-origin" }, body: JSON.stringify({ id: created.body.id }) }));
  assert.equal((await db.query(`SELECT COUNT(*)::int AS n FROM booking_restrictions WHERE id=$1`, [created.body.id])).rows[0].n, 1);
  const del = await api.DELETE(new Request(`${ORIGIN}/api/pms/closed-periods`, { method: "DELETE", headers: { "Content-Type": "application/json", Origin: ORIGIN, "Sec-Fetch-Site": "same-origin" }, body: JSON.stringify({ id: created.body.id }) }));
  assert.equal(del.status, 200);
  assert.equal((await db.query(`SELECT COUNT(*)::int AS n FROM booking_restrictions WHERE id=$1`, [created.body.id])).rows[0].n, 0);
  // housekeeping (no pricing rights) cannot close the hotel (reception's pricing.read alone is refused by can(pricing.create))
  harness.user = { id: 9, ownerId: o, username: "hk", role: "housekeeping", permissions: {} };
  const denied = await post(api, "/api/pms/closed-periods", { startsOn: "2027-01-01", endsOn: "2027-01-31" });
  assert.ok([401, 403].includes(denied.status), String(denied.status));
});

test("guest self-service date change into a closed period: HOTEL_CLOSED with the hotel's message", async () => {
  const db = await setup();
  const id = Number((await db.query(`INSERT INTO bookings(owner_id,reference,guest_name,guest_email,room_id,check_in,check_out,status,total_cents,balance_cents,created_at,rate_policy,cancellation_days,adults,children,channel) VALUES($1,'CR-1','Guest','guest@example.com',1,'2027-07-10','2027-07-16','confirmed',60000,60000,1,'flexible',7,2,0,'direct') RETURNING id`, [o])).rows[0].id);
  await closePeriod(db.query, "2027-07-12", "2027-07-20", "Κλειστά για συντήρηση");
  const { quoteChange, BOOKING_COLUMNS } = loadModule("lib/guest-self-service.ts");
  const b = (await db.query(`SELECT ${BOOKING_COLUMNS} FROM bookings b LEFT JOIN rooms r ON r.id=b.room_id AND r.owner_id=b.owner_id WHERE b.id=$1`, [id])).rows[0];
  const q = await quoteChange(db.c, b, "2027-07-11", "2027-07-14", "el");
  assert.equal(q.ok, false);
  assert.equal(q.error, "HOTEL_CLOSED");
  assert.match(q.notice, /Κλειστά για συντήρηση/);
});

// ── Review 26/12/2026 ───────────────────────────────────────────────────────────────────────────────────────────────
const patchRoute = () => loadRoute("app/api/pms/reservations/[id]/route.ts") as unknown as { PATCH: (req: Request, ctx: unknown) => Promise<Response> };
async function move(id: number, version: number, body: Record<string, unknown>) {
  const res = await patchRoute().PATCH(new Request(`${ORIGIN}/api/pms/reservations/${id}`, { method: "PATCH", headers: { "Content-Type": "application/json", Origin: ORIGIN, "Sec-Fetch-Site": "same-origin" }, body: JSON.stringify({ version, action: "move", ...body }) }), { params: Promise.resolve({ id: String(id) }) });
  return { status: res.status, body: await res.json() };
}
const auditRows = async (db: Awaited<ReturnType<typeof setup>>, id: number) => (await db.query(`SELECT action,before_json,after_json FROM reservation_audit WHERE owner_id=$1 AND booking_id=$2 ORDER BY id`, [o, id])).rows;

test("review: a long stay (> 60 nights, no engine price) in a closed period is refused unless confirmed; the climate fee is still added", async () => {
  const db = await setup();
  await closePeriod(db.query, "2027-09-01", "2027-09-05");
  const long = { checkIn: "2027-07-10", checkOut: "2027-09-20", roomAmount: "5000" }; // 72 nights
  const q = (await quote({ roomId: 1, checkIn: long.checkIn, checkOut: long.checkOut, adults: 2, children: 0 })).body.quote;
  assert.ok(q.warnings.includes("LONG_STAY") && q.warnings.includes("CLOSED"), JSON.stringify(q.warnings));
  const refused = await create(long);
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(refused.body.error, "HOTEL_CLOSED");
  assert.equal(Number((await db.query(`SELECT COUNT(*)::int AS n FROM bookings WHERE owner_id=$1`, [o])).rows[0].n), 0);
  const ok = await create({ ...long, overrideClosed: true });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  assert.equal(Number(ok.body.booking.total_cents), 500000 + 72 * 150, "the climate fee for every night");
  const audit = await auditRows(db, Number(ok.body.booking.id));
  const closed = audit.find((a) => a.action === "closed_period_override");
  assert.ok(closed, JSON.stringify(audit.map((a) => a.action)));
  assert.deepEqual(JSON.parse(String(closed.after_json)).dates, ["2027-09-01", "2027-09-02", "2027-09-03", "2027-09-04", "2027-09-05"]);
  const price = audit.find((a) => a.action === "price_override");
  assert.ok(price, "no engine price: the typed amount is recorded");
  assert.equal(JSON.parse(String(price.before_json)).noEnginePrice, true);
});

test("review: a quote failure refuses the booking (fail closed, never saved without its charges)", async () => {
  const db = await setup();
  await db.query(`ALTER TABLE mandatory_charges RENAME TO mandatory_charges_broken`);
  const r = await create({ roomAmount: "400", ratePlanKey: "flexible" });
  assert.equal(r.status, 503, JSON.stringify(r.body));
  assert.equal(r.body.error, "QUOTE_FAILED");
  assert.equal(Number((await db.query(`SELECT COUNT(*)::int AS n FROM bookings WHERE owner_id=$1`, [o])).rows[0].n), 0);
});

test("review: an unknown rate plan is refused; a booking without a room records its typed price as «no engine price»", async () => {
  const db = await setup();
  const bad = await create({ roomAmount: "400", ratePlanKey: "half_board_special" });
  assert.equal(bad.status, 400, JSON.stringify(bad.body));
  assert.equal(bad.body.error, "UNKNOWN_RATE_PLAN");
  assert.equal(Number((await db.query(`SELECT COUNT(*)::int AS n FROM bookings WHERE owner_id=$1`, [o])).rows[0].n), 0);
  const noRoom = await create({ roomId: null, roomAmount: "123,45" });
  assert.equal(noRoom.status, 201, JSON.stringify(noRoom.body));
  const row = (await auditRows(db, Number(noRoom.body.booking.id))).find((a) => a.action === "price_override");
  assert.ok(row, "recorded");
  assert.deepEqual(JSON.parse(String(row.before_json)), { engineRoomCents: null, plan: null, noEnginePrice: true });
  assert.equal(JSON.parse(String(row.after_json)).manualRoomCents, 12345);
  // the engine's own price is not an override
  const engine = await create({ roomId: 2, roomAmount: "400", ratePlanKey: "flexible" });
  assert.equal(engine.status, 201, JSON.stringify(engine.body));
  assert.ok(!(await auditRows(db, Number(engine.body.booking.id))).some((a) => a.action === "price_override"));
});

test("review: a reception move onto closed nights — HOTEL_CLOSED unless confirmed, then recorded; nights already held need no override", async () => {
  const db = await setup();
  const r = await create({ roomAmount: "400", ratePlanKey: "flexible" }); // 10–14 July
  const id = Number(r.body.booking.id);
  await closePeriod(db.query, "2027-07-14", "2027-07-20");
  const refused = await move(id, Number(r.body.booking.version), { roomId: 1, checkIn: IN, checkOut: "2027-07-16" });
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(refused.body.error, "HOTEL_CLOSED");
  assert.deepEqual(refused.body.closed.dates, ["2027-07-14", "2027-07-15"]);
  assert.equal((await db.query(`SELECT check_out FROM bookings WHERE id=$1`, [id])).rows[0].check_out, OUT, "unchanged");
  const ok = await move(id, Number(r.body.booking.version), { roomId: 1, checkIn: IN, checkOut: "2027-07-16", overrideClosed: true });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const closed = (await auditRows(db, id)).find((a) => a.action === "closed_period_override");
  assert.ok(closed);
  assert.deepEqual(JSON.parse(String(closed.after_json)), { from: "2027-07-14", to: "2027-07-20", dates: ["2027-07-14", "2027-07-15"], by: "owner1" });
  // a room change on the same (already held) closed nights is not a new closure override
  const roomOnly = await move(id, Number(ok.body.booking.version), { roomId: 2 });
  assert.equal(roomOnly.status, 200, JSON.stringify(roomOnly.body));
  assert.equal((await auditRows(db, id)).filter((a) => a.action === "closed_period_override").length, 1);
});

test("review: a climate fee recognised by its name (not its category) is filed as tax and re-priced on a date change", async () => {
  const db = await setup();
  await db.query(`UPDATE mandatory_charges SET category='other', name='Climate resilience fee' WHERE owner_id=$1`, [o]);
  const r = await create({ roomAmount: "400", ratePlanKey: "flexible" });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const id = Number(r.body.booking.id);
  const tax = async () => (await db.query(`SELECT COALESCE(SUM(amount_cents),0)::int AS s FROM folio_entries WHERE owner_id=$1 AND booking_id=$2 AND category='tax'`, [o, id])).rows[0].s;
  assert.equal(await tax(), 600, "filed as tax");
  const moved = await move(id, Number(r.body.booking.version), { roomId: 1, checkIn: IN, checkOut: "2027-07-16" });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.equal(await tax(), 900, "1,50 € × 6 nights");
});

test("review: source guards — the form waits for the new quote, the closures page and the tape chart", async () => {
  const { readFileSync } = await import("node:fs");
  const form = readFileSync("app/pms/reservations/new/new-reservation-form.tsx", "utf8");
  assert.match(form, /disabled=\{busy \|\| quoting \|\|/, "submit disabled while the quote for the current inputs is pending");
  assert.match(form, /quoted\?\.key === stayKey \? quoted\.quote : null/, "a quote for other inputs is never used");
  assert.match(form, /const isManual = manual &&/, "an override only when staff edited the amount");
  const closed = readFileSync("app/pms/pricing/closed/closed-manager.tsx", "utf8");
  assert.match(closed, /today = \(\) => hotelToday\(\)/);
  assert.doesNotMatch(closed, /toISOString\(\)\.slice\(0, 10\)/);
  const grid = readFileSync("app/pms/rooms/grid.tsx", "utf8");
  assert.match(grid, /HOTEL_CLOSED[\s\S]{0,200}window\.confirm\(t\("tape\.closedConfirm"[\s\S]{0,300}overrideClosed: true/);
  const sync = readFileSync("scripts/run-channel-sync.mjs", "utf8");
  assert.doesNotMatch(sync, /FROM bookings WHERE id=\$1/, "owner scoped");
});

test("reception new booking: «Δική μου τιμή» in the rate-plan list (owner 02/01/2027)", () => {
  const src = readFileSync("app/pms/reservations/new/new-reservation-form.tsx", "utf8");
  assert.match(src, /<option value=\{CUSTOM_PLAN\}>✍️ \{t\("new\.customPlan"\)\}<\/option>/);
  // price per night × nights fills the amount box as a manual (audited) price
  assert.match(src, /setAmount\(c !== null \? centsToInput\(c \* quote\.nights\) : ""\)/);
  // cancellation / deposit terms come from a real plan, so ratePlanKey is still sent
  assert.match(src, /p\.key === \(custom \? termsKey : planKey\)/);
  assert.match(src, /\.\.\.\(plan \? \{ ratePlanKey: plan\.key \} : \{\}\)/);
  const i18n = readFileSync("lib/pms-i18n.ts", "utf8");
  for (const k of ["new.customPlan", "new.customPerNight", "new.customTerms"]) assert.equal(i18n.split(`"${k}"`).length - 1, 2, k);
});
