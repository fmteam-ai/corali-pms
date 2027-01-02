// Owner 02/01/2027 «θελω να εχω το τυπο του δωματιου και να οριζω ποσα ειναι διαθεσιμα απο καθε τυπο» (+ «ο πελατης θα
// βλεπει το τυπο καθε δωματιου και τη διαθεσιμοτηα», «να εμφανιζεται ως sold out»): one price per room type and how many
// rooms of the type are sold online, on the real schema (PGlite), through the real booking engine, checkout route,
// reception quote, assistant context, channel-sync availability and the PMS API.
/* eslint-disable @typescript-eslint/no-explicit-any -- dynamic modules loaded from source for PGlite tests */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  availabilityModule, availabilityRoute, checkoutBody, checkoutRoute, depositPolicy, o, plain, postJson, receptionModule, setup, stripeCalls,
} from "./helpers/booking-modules.ts";
import { freshDb, harness, loadRoute, owner, ORIGIN } from "./helpers/route-harness.ts";
import {
  assertTypeOnlineLimit, baseForRoom, limitAvailabilityRows, limitOn, onlineLeft, stayOnlineLeft, typeInventoryFrom, validateTypeSettings,
} from "../scripts/room-type-inventory-core.mjs";
import { baseSpread, effectiveRoomBase } from "../scripts/season-base-core.mjs";
import { AVAILABILITY_SQL } from "../scripts/channel-core.mjs";
import { serverContext } from "../lib/assistant-context-core.ts";

const IN = "2027-07-10", OUT = "2027-07-11";
type T = Awaited<ReturnType<typeof setup>>;
const q = (t: T) => (sql: string, params?: unknown[]) => t.pool.query(sql, params);
const avail = (t: T, x: Record<string, unknown> = {}) => availabilityModule(t.pool).publicAvailability({ ownerId: o, checkIn: IN, checkOut: OUT, adults: 2, children: 0, rooms: 1, lang: "el", ...x }).then(plain) as Promise<any>;
const flexible = (room: any) => room.plans.find((p: any) => p.key === "flexible");
const book = (t: T, roomId: number | null, ci: string, co: string, status = "confirmed", extra: { channel?: string; externalType?: string } = {}) =>
  t.pool.query(`INSERT INTO bookings(owner_id,reference,guest_name,room_id,check_in,check_out,channel,status,total_cents,balance_cents,adults,children,created_at,external_room_type) VALUES($1,$2,'G',$3,$4,$5,$6,$7,10000,0,2,0,1,$8) RETURNING id`, [o, `R${Math.random()}`, roomId, ci, co, extra.channel ?? "direct", status, extra.externalType ?? null]).then((r) => Number(r.rows[0].id));
const hold = (t: T, rooms: number[], ci: string, co: string) => t.pool.query(`INSERT INTO booking_sessions(owner_id,token,guest_first_name,guest_last_name,guest_email,guest_phone,country,check_in,check_out,room_allocations,room_key,room_subtotal_cents,total_cents,status,recovery_due_at,created_at,updated_at) VALUES($1,$2,'A','B','a@example.invalid','+300','GR',$3,$4,$5,'double',20000,20000,'payment_pending',$6,1,1)`, [o, `t${Math.random()}`, ci, co, JSON.stringify(rooms), Date.now() + 31 * 60_000]);
const settings = (t: T, base: number | null, limit: number | null, type = "double") => t.pool.query(`INSERT INTO room_type_settings(owner_id,room_type,base_rate_cents,online_limit,updated_at) VALUES($1,$2,$3,$4,1) ON CONFLICT(owner_id,room_type) DO UPDATE SET base_rate_cents=EXCLUDED.base_rate_cents,online_limit=EXCLUDED.online_limit`, [o, type, base, limit]);
const period = (t: T, from: string, to: string, limit: number, type = "double") => t.pool.query(`INSERT INTO room_type_limits(owner_id,room_type,starts_on,ends_on,online_limit,created_at) VALUES($1,$2,$3,$4,$5,1)`, [o, type, from, to, limit]);
/** The owner's real case (T26): rooms of one type with very different own prices. */
const spreadPrices = async (t: T) => { for (const [id, c] of [[1, 7000], [2, 6000], [3, 20000], [4, 15000], [5, 2000]]) await t.pool.query(`UPDATE rooms SET base_rate_cents=$1 WHERE id=$2`, [c, id]); };

// ───────────── the rule (pure) ─────────────

test("rule: type price wins, room price is the fallback, a 0 € room takes the type's highest", () => {
  assert.equal(baseForRoom(12000, 7000, 20000), 12000);
  assert.equal(baseForRoom(null, 7000, 20000), 7000);
  assert.equal(baseForRoom(null, 0, 20000), 20000);
  assert.equal(baseForRoom(0, 0, 0), 0);
  // PMS price overview («Βασική») = the engine rule
  const rooms = [{ code: "115", roomType: "D", baseCents: 7000 }, { code: "117", roomType: "D", baseCents: 20000 }, { code: "119", roomType: "D", baseCents: 2000 }];
  assert.equal(effectiveRoomBase(rooms, "D"), 7000, "no type price: today's rule");
  for (const code of ["115", "117", "119", null]) assert.equal(effectiveRoomBase(rooms, "D", code, { D: 12000 }), 12000);
  assert.deepEqual(baseSpread(rooms, "D"), [2000, 20000]);
  assert.equal(baseSpread(rooms, "D", { D: 12000 }), null, "a type price = one price, no spread warning");
});

test("rule: online left = min(free, limit − sold) per night; the latest period covering a night beats the default", () => {
  assert.equal(onlineLeft(5, null, 3), 5);
  assert.equal(onlineLeft(5, 2, 0), 2);
  assert.equal(onlineLeft(5, 2, 2), 0);
  assert.equal(onlineLeft(1, 3, 0), 1);
  assert.equal(onlineLeft(5, 2, 4), 0, "never negative (reception sold beyond the limit)");
  const inv = typeInventoryFrom([{ room_type: "D", base_rate_cents: null, online_limit: 2 }], [
    { id: 1, room_type: "D", starts_on: "2027-06-01", ends_on: "2027-09-30", online_limit: 3 },
    { id: 2, room_type: "D", starts_on: "2027-08-10", ends_on: "2027-08-20", online_limit: 1 },
  ]);
  assert.equal(limitOn(inv, "D", "2027-05-31"), 2);
  assert.equal(limitOn(inv, "D", "2027-06-01"), 3);
  assert.equal(limitOn(inv, "D", "2027-09-30"), 3, "ends_on is the last night (inclusive)");
  assert.equal(limitOn(inv, "D", "2027-08-15"), 1, "the later period wins");
  assert.equal(limitOn(inv, "Other", "2027-08-15"), null);
  assert.equal(stayOnlineLeft(inv, "D", ["2027-05-31", "2027-06-01"], 5, new Map([["D|2027-06-01", 2]])), 1);
});

test("rule: validation — negative price / limit above the rooms refused; limit = rooms is stored as «all»", () => {
  assert.deepEqual(validateTypeSettings({ baseRateCents: -100 }, 5), { ok: false, errors: ["PRICE"] });
  assert.deepEqual(validateTypeSettings({ onlineLimit: 6 }, 5), { ok: false, errors: ["LIMIT"] });
  assert.deepEqual(validateTypeSettings({ onlineLimit: -1 }, 5), { ok: false, errors: ["LIMIT"] });
  assert.deepEqual(validateTypeSettings({ periods: [{ startsOn: "2027-09-01", endsOn: "2027-06-01", onlineLimit: 2 }] }, 5), { ok: false, errors: ["PERIOD_DATES"] });
  assert.deepEqual(validateTypeSettings({ periods: [{ startsOn: "2027-06-01", endsOn: "2027-09-01", onlineLimit: 9 }] }, 5), { ok: false, errors: ["PERIOD_LIMIT"] });
  assert.deepEqual(validateTypeSettings({ baseRateCents: 12000, onlineLimit: 5 }, 5), { ok: true, value: { baseRateCents: 12000, onlineLimit: null, periods: [] } });
  assert.deepEqual(validateTypeSettings({ baseRateCents: 0, onlineLimit: "" }, 5), { ok: true, value: { baseRateCents: null, onlineLimit: null, periods: [] } });
});

// ───────────── booking engine on the real schema ─────────────

test("no settings → prices and availability identical to today (also with a row of nulls, and on an old DB without the tables)", async () => {
  const t = await setup(5);
  await spreadPrices(t);
  const before = await avail(t), multi = await avail(t, { rooms: 2, adults: 2 });
  assert.equal(flexible(before.rooms[0]).totalCents, 7000, "today: the first free room's own price");
  assert.equal(before.rooms[0].availableCount, 5);
  assert.deepEqual(before.soldOut, []);
  await settings(t, null, null);
  assert.deepEqual(await avail(t), before);
  assert.deepEqual(await avail(t, { rooms: 2, adults: 2 }), multi);
  await t.database.exec(`DROP TABLE room_type_settings; DROP TABLE room_type_limits;`);
  assert.deepEqual(await avail(t), before, "a database not migrated yet behaves exactly as today");
  const rows = (await t.pool.query(`SELECT '2027-07-10' AS date,'double' AS room_type,5 AS free`)).rows;
  assert.deepEqual(await limitAvailabilityRows(q(t), o, rows), rows);
});

test("type price → every room of the type quotes the same price (booking page, 2 rooms, date change room, reception, checkout, chat); season rule still overrides", async () => {
  const t = await setup(5);
  await spreadPrices(t);
  await settings(t, 12000, null);
  const a = await avail(t);
  assert.equal(flexible(a.rooms[0]).totalCents, 12000);
  for (const preferRoomId of [1, 2, 3, 4, 5]) assert.equal(flexible((await avail(t, { preferRoomId })).rooms[0]).totalCents, 12000, `room ${preferRoomId}`);
  const two = await avail(t, { rooms: 2, adults: 2 });
  assert.deepEqual(flexible(two.rooms[0]).roomPrices.map((r: any) => r.cents), [12000, 12000]);
  assert.equal(flexible(two.rooms[0]).totalCents, 24000);
  // reception quote for the most and the least expensive room
  const reception = receptionModule(t.pool, availabilityModule(t.pool), depositPolicy);
  for (const roomId of [3, 5]) {
    const r = plain(await reception.receptionQuote(o, { roomId, checkIn: IN, checkOut: OUT, adults: 2, children: 0 })) as any;
    assert.equal(r.plans.find((p: any) => p.key === "flexible").roomCents, 12000, `reception room ${roomId}`);
    assert.deepEqual(r.warnings, []);
  }
  // chat / widget assistant context (server-computed prices)
  assert.match(serverContext({ checkIn: IN, checkOut: OUT, adults: 2, children: 0, rooms: 1 }, a, ""), /double: 5 available; \S+ total €120\.00/);
  // checkout of room 5 (own price 20 €) charges the type price
  stripeCalls.length = 0;
  const r = await postJson(checkoutRoute(t.pool, availabilityModule(t.pool), depositPolicy), "https://booking.example/api/public/checkout", checkoutBody({ roomIds: [1] }));
  assert.equal(r.status, 200, await r.clone().text());
  const s = (await t.pool.query(`SELECT room_subtotal_cents FROM booking_sessions WHERE owner_id=$1`, [o])).rows[0];
  assert.equal(Number(s.room_subtotal_cents), 12000);
  // a season rate for the type overrides the type price on its nights
  await t.pool.query(`INSERT INTO rate_rules(owner_id,room_type,starts_on,ends_on,price_cents,active,updated_at) VALUES($1,'double',$2,$2,9000,1,1)`, [o, IN]);
  assert.equal(flexible((await avail(t)).rooms[0]).totalCents, 9000);
  assert.equal(flexible((await avail(t, { checkIn: IN, checkOut: "2027-07-12" })).rooms[0]).totalCents, 9000 + 12000);
});

test("limit 2 of 5 rooms: a night with 2 sold closes the type (shown «sold out», no prices); other stays offered; 2 rooms with 1 left refused", async () => {
  const t = await setup(5);
  await settings(t, null, 2);
  await book(t, 1, IN, OUT); await book(t, 2, IN, OUT, "confirmed", { channel: "booking.com" });
  const blocked = await avail(t, { checkIn: IN, checkOut: "2027-07-12" });
  assert.deepEqual(blocked.rooms, [], "3 rooms are free, but 2 are already sold on the night of 10/07");
  assert.equal(blocked.soldOut.length, 1);
  assert.equal(blocked.soldOut[0].roomType, "double");
  assert.equal(blocked.soldOut[0].soldOut, true);
  assert.equal(blocked.soldOut[0].availableCount, 0);
  assert.equal(blocked.soldOut[0].plans, undefined, "no prices on a sold-out card");
  const next = await avail(t, { checkIn: OUT, checkOut: "2027-07-12" });
  assert.equal(next.rooms.length, 1);
  assert.equal(next.rooms[0].availableCount, 2, "the guest sees the ONLINE availability (limit), not the 5 free rooms");
  assert.deepEqual(next.soldOut, []);
  await book(t, 3, "2027-07-15", "2027-07-16");
  assert.equal((await avail(t, { checkIn: "2027-07-15", checkOut: "2027-07-16", rooms: 2, adults: 2 })).rooms.length, 0, "2 rooms asked, 1 left online");
  assert.equal((await avail(t, { checkIn: "2027-07-15", checkOut: "2027-07-16" })).rooms[0].availableCount, 1);
  // an OTA booking imported without a room counts too
  await book(t, null, "2027-07-15", "2027-07-16", "confirmed", { channel: "booking.com", externalType: "double" });
  assert.equal((await avail(t, { checkIn: "2027-07-15", checkOut: "2027-07-16" })).rooms.length, 0);
  // checkout for the sold-out stay is refused server-side, whatever the form sent
  const r = await postJson(checkoutRoute(t.pool, availabilityModule(t.pool), depositPolicy), "https://booking.example/api/public/checkout", checkoutBody({ roomIds: [4], checkIn: IN, checkOut: "2027-07-12" }));
  assert.equal(r.status, 409);
  assert.equal((await r.json() as any).error, "ROOM_UNAVAILABLE");
});

test("guest sees «N available» = online availability: 5 rooms, limit 3, 1 sold → 2 available (GET /api/public/availability)", async () => {
  const t = await setup(5);
  await settings(t, null, 3);
  await book(t, 5, IN, OUT);
  const res = await availabilityRoute(t.pool, availabilityModule(t.pool), depositPolicy).GET(new Request(`https://booking.example/api/public/availability?checkIn=${IN}&checkOut=${OUT}&adults=2&children=0&rooms=1&lang=en`)) as Response;
  const j = await res.json() as any;
  assert.equal(res.status, 200, JSON.stringify(j));
  assert.equal(j.rooms[0].availableCount, 2);
  assert.deepEqual(j.soldOut, []);
});

test("payment_pending hold counts; a cancelled booking frees the place", async () => {
  const t = await setup(5);
  await settings(t, null, 2);
  const id = await book(t, 1, "2027-07-20", "2027-07-21");
  await hold(t, [2], "2027-07-20", "2027-07-22");
  const stay = { checkIn: "2027-07-20", checkOut: "2027-07-21" };
  assert.equal((await avail(t, stay)).rooms.length, 0, "1 booked + 1 paying online = the limit");
  await t.pool.query(`UPDATE bookings SET status='cancelled' WHERE id=$1`, [id]);
  assert.equal((await avail(t, stay)).rooms[0].availableCount, 1);
  // a guest changing their own dates does not count their own booking
  const own = await book(t, 3, "2027-07-20", "2027-07-21");
  assert.equal((await avail(t, stay)).rooms.length, 0);
  assert.equal((await avail(t, { ...stay, excludeBookingId: own })).rooms[0].availableCount, 1);
});

test("period override beats the default", async () => {
  const t = await setup(5);
  await settings(t, null, 2);
  await period(t, "2027-07-01", "2027-07-31", 4);
  await book(t, 1, IN, OUT); await book(t, 2, IN, OUT);
  assert.equal((await avail(t)).rooms[0].availableCount, 2, "July: 4 − 2 sold");
  await book(t, 1, "2027-08-10", "2027-08-11"); await book(t, 2, "2027-08-10", "2027-08-11");
  assert.equal((await avail(t, { checkIn: "2027-08-10", checkOut: "2027-08-11" })).rooms.length, 0, "August: default 2 − 2 sold");
  // a period can also close online sales (0) while the default is «all»
  await settings(t, null, null);
  await period(t, "2027-09-01", "2027-09-05", 0);
  const sept = await avail(t, { checkIn: "2027-09-03", checkOut: "2027-09-04" });
  assert.equal(sept.rooms.length, 0);
  assert.equal(sept.soldOut[0].roomType, "double");
});

test("reception can still book beyond the limit and gets the ONLINE_LIMIT warning; other types unaffected", async () => {
  const t = await setup(5);
  await t.pool.query(`INSERT INTO rooms(id,owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES(6,$1,'201','suite',2,1,30000,'available')`, [o]);
  await settings(t, null, 1);
  await book(t, 1, IN, OUT);
  const r = plain(await receptionModule(t.pool, availabilityModule(t.pool), depositPolicy).receptionQuote(o, { roomId: 3, checkIn: IN, checkOut: OUT, adults: 2, children: 0 })) as any;
  assert.ok(r.warnings.includes("ONLINE_LIMIT"), JSON.stringify(r.warnings));
  assert.equal(r.room.free, true);
  assert.ok(r.plans.find((p: any) => p.key === "flexible").roomCents > 0, "priced: reception is not blocked");
  const pub = await avail(t);
  assert.deepEqual(pub.rooms.map((x: any) => x.roomType), ["suite"]);
  assert.deepEqual(pub.soldOut.map((x: any) => x.roomType), ["double"]);
  // the staff reservation route never applies the online limit
  assert.doesNotMatch(readFileSync("app/api/pms/reservations/route.ts", "utf8"), /assertTypeOnlineLimit|onlineLimit/);
  const i18n = readFileSync("lib/pms-i18n.ts", "utf8");
  assert.equal((i18n.match(/"new\.w\.ONLINE_LIMIT":/g) ?? []).length, 2, "warning text in Greek and English");
});

test("sold-out card only for types shown on the booking page (category hidden → no card)", async () => {
  const t = await setup(2);
  await t.pool.query(`INSERT INTO room_categories(id,owner_id,name_el,name_en,show_in_booking,active,created_at,updated_at) VALUES(1,$1,'Δίκλινο','Double Room',1,1,1,1)`, [o]);
  await t.pool.query(`UPDATE rooms SET category_id=1`);
  await settings(t, null, 0);
  const a = await avail(t, { lang: "en" });
  assert.equal(a.soldOut[0].name, "Double Room", "the card title is the type's guest-facing name");
  await t.pool.query(`UPDATE room_categories SET show_in_booking=0`);
  assert.deepEqual((await avail(t)).soldOut, []);
});

test("checkout re-check inside the transaction: the type's limit is checked under the type lock", async () => {
  const t = await setup(5);
  await settings(t, null, 2);
  await hold(t, [1, 2], IN, OUT);
  const inv = typeInventoryFrom([{ room_type: "double", base_rate_cents: null, online_limit: 2 }], []);
  const calls: string[] = [];
  const client = { query: (sql: string, p?: unknown[]) => { calls.push(sql); return t.pool.query(sql, p); } };
  await assert.rejects(assertTypeOnlineLimit(client, o, inv, "double", IN, OUT, 1), /ROOM_UNAVAILABLE/);
  assert.match(calls[0], /pg_advisory_xact_lock\(\$1, hashtext\(\$2\)\)/);
  await assertTypeOnlineLimit(client, o, inv, "double", OUT, "2027-07-12", 2);
  await assertTypeOnlineLimit(client, o, typeInventoryFrom([], []), "double", IN, OUT, 5);
  const route = readFileSync("app/api/public/checkout/route.ts", "utf8");
  assert.ok(route.indexOf("assertTypeOnlineLimit(client") > route.indexOf("withTransaction(async client"));
  assert.ok(route.indexOf("assertTypeOnlineLimit(client") < route.indexOf("assertRoomsFreeForHold(client"), "type lock before the per-room locks");
  assert.match(readFileSync("lib/guest-self-service.ts", "utf8"), /assertTypeOnlineLimit\(c, /);
});

test("channel sync pushes min(free, limit − sold) for a limited type (and the reconcile / readback compare the same)", async () => {
  const t = await setup(5);
  await t.pool.query(`INSERT INTO channel_room_mappings(owner_id,room_type,external_room_type_id,updated_at) VALUES($1,'double','ext-1',1)`, [o]);
  await settings(t, null, 3);
  await book(t, 1, IN, OUT); await hold(t, [2], IN, OUT);
  const rows = (await t.pool.query(AVAILABILITY_SQL, [o, IN, "2027-07-11", Date.now()])).rows;
  const free = Object.fromEntries(rows.map((r) => [r.date, Number(r.free)]));
  assert.deepEqual(free, { [IN]: 3, "2027-07-11": 5 });
  const pushed = Object.fromEntries((await limitAvailabilityRows(q(t), o, rows)).map((r: any) => [r.date, Number(r.free)]));
  assert.deepEqual(pushed, { [IN]: 1, "2027-07-11": 3 }, "10/07: min(3 free, 3 − 2 sold/held); 11/07: min(5, 3)");
  const sync = readFileSync("scripts/run-channel-sync.mjs", "utf8");
  assert.match(sync, /limitAvailabilityRows\(\(sql, params\) => pool\.query\(sql, params\), owner, rows, now\)/);
  assert.match(sync, /baseForRoom\(typePriceOf\(typeInv, m\.room_type\)/, "OTA rates use the type price too");
  assert.match(readFileSync("scripts/ota-reconcile-core.mjs", "utf8"), /limitAvailabilityRows/);
  assert.match(readFileSync("lib/channel-sync.ts", "utf8"), /limitAvailabilityRows/);
});

// ───────────── PMS API ─────────────

const put = async (body: unknown, headers: Record<string, string> = { Origin: ORIGIN, "Sec-Fetch-Site": "same-origin" }) => {
  const route = loadRoute("app/api/pms/room-types/route.ts") as unknown as { PUT: (req: Request, ctx: unknown) => Promise<Response>; GET: (req: Request) => Promise<Response> };
  const res = await route.PUT(new Request(`${ORIGIN}/api/pms/room-types`, { method: "PUT", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) }), { params: Promise.resolve({}) });
  return { status: res.status, body: await res.json() as Record<string, any> };
};

test("API: 403 without pricing.edit, cross-site refused, invalid input refused, saved + audited + OTA push queued; GET lists the types", async () => {
  const db = await freshDb(); harness.db = db;
  for (const [id, code, c] of [[1, "115", 7000], [2, "116", 6000], [3, "117", 20000]] as const) await db.query(`INSERT INTO rooms(id,owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,$2,$3,'Deluxe Double Sea View',2,1,$4,'available')`, [id, o, code, c]);
  harness.user = { ...owner(), role: "reception" };
  assert.equal((await put({ roomType: "Deluxe Double Sea View", baseRateCents: 12000 })).status, 403);
  harness.user = owner();
  assert.equal((await put({ roomType: "Deluxe Double Sea View", baseRateCents: 12000 }, { Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" })).status, 403);
  const neg = await put({ roomType: "Deluxe Double Sea View", baseRateCents: -1 });
  assert.equal(neg.status, 400); assert.deepEqual(neg.body.errors, ["PRICE"]);
  const over = await put({ roomType: "Deluxe Double Sea View", onlineLimit: 4 });
  assert.equal(over.status, 400); assert.deepEqual(over.body.errors, ["LIMIT"], "a limit above the rooms of the type is refused");
  assert.equal((await put({ roomType: "Nope", onlineLimit: 1 })).status, 404);
  assert.equal((await put({ roomType: "Deluxe Double Sea View", baseRateCents: "12" })).status, 400);
  assert.equal((await db.query(`SELECT count(*)::int n FROM audit_logs`)).rows[0].n, 0, "refused attempts write nothing");
  const ok = await put({ roomType: "Deluxe Double Sea View", baseRateCents: 12000, onlineLimit: 2, periods: [{ startsOn: "2027-06-01", endsOn: "2027-09-30", onlineLimit: 3 }] });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.deepEqual((await db.query(`SELECT base_rate_cents,online_limit,updated_by FROM room_type_settings`)).rows.map((r) => [Number(r.base_rate_cents), Number(r.online_limit), Number(r.updated_by)]), [[12000, 2, 1]]);
  assert.deepEqual((await db.query(`SELECT starts_on,ends_on,online_limit FROM room_type_limits`)).rows.map((r) => [r.starts_on, r.ends_on, Number(r.online_limit)]), [["2027-06-01", "2027-09-30", 3]]);
  assert.deepEqual((await db.query(`SELECT entity_name FROM audit_logs`)).rows.map((r) => r.entity_name), ["room_type_settings"]);
  assert.equal((await db.query(`SELECT count(*)::int n FROM channel_sync_outbox WHERE reason='room_type_settings'`)).rows[0].n, 1);
  // saving again replaces the periods; limit = all rooms is stored as «no limit»
  assert.equal((await put({ roomType: "Deluxe Double Sea View", baseRateCents: null, onlineLimit: 3, periods: [] })).status, 200);
  assert.deepEqual((await db.query(`SELECT base_rate_cents,online_limit FROM room_type_settings`)).rows.map((r) => [r.base_rate_cents, r.online_limit]), [[null, null]]);
  assert.equal((await db.query(`SELECT count(*)::int n FROM room_type_limits`)).rows[0].n, 0);
  const route = loadRoute("app/api/pms/room-types/route.ts") as any;
  const list = await (await route.GET(new Request(`${ORIGIN}/api/pms/room-types`))).json();
  assert.equal(list.types[0].roomCount, 3);
  assert.deepEqual(list.types[0].rooms.map((r: any) => r.code), ["115", "116", "117"]);
  assert.deepEqual(list.types[0].roomPriceSpread, [6000, 20000], "the page warns that the rooms have different prices");
  harness.db = null;
});

// ───────────── schema / UI / packaging ─────────────

test("schema: two new tables + 1 index only (additive, nullable settings, PG10-safe)", () => {
  const schema = readFileSync("server/postgres-schema.sql", "utf8");
  const block = schema.slice(schema.indexOf("CREATE TABLE IF NOT EXISTS room_type_settings"));
  assert.match(block, /^CREATE TABLE IF NOT EXISTS room_type_settings \(\s*owner_id TEXT NOT NULL,\s*room_type TEXT NOT NULL,\s*base_rate_cents BIGINT,\s*online_limit BIGINT,\s*updated_by BIGINT,\s*updated_at BIGINT NOT NULL,\s*PRIMARY KEY \(owner_id, room_type\)\s*\);/);
  assert.match(block, /CREATE TABLE IF NOT EXISTS room_type_limits \(/);
  assert.match(block, /CREATE INDEX IF NOT EXISTS room_type_limits_owner_idx/);
  assert.doesNotMatch(schema, /ALTER TABLE \S+ (DROP|ALTER) [^;]*room_type_(settings|limits)/i);
});

test("UI: booking page renders sold-out cards with the badge (6 languages), no price / Select; PMS menu links the page", () => {
  const form = readFileSync("app/book/booking-form.tsx", "utf8");
  assert.match(form, /data\?\.soldOut\?\.map\(room=><article key=\{`sold-\$\{room\.roomType\}`\} className=\{`soldOutCard/);
  const card = form.slice(form.indexOf("data?.soldOut?.map("), form.indexOf("</article>)}", form.indexOf("data?.soldOut?.map(")));
  assert.match(card, /<p className="soldOutBadge" role="note">\{t\.soldOut\}<\/p>/);
  assert.doesNotMatch(card, /plan|onClick|setSelected|euro\(/, "no prices and no Select button");
  const i18n = readFileSync("lib/booking-i18n.ts", "utf8");
  for (const word of ["Εξαντλημένο", "Sold out", "Complet", "Ausgebucht", "Esaurito", "Agotado"]) assert.match(i18n, new RegExp(`soldOut:"${word}"`));
  assert.match(readFileSync("app/styles.css", "utf8"), /\.soldOutBadge\{/);
  assert.match(readFileSync("lib/assistant-context-core.ts", "utf8"), /SOLD OUT for these dates/);
  assert.match(readFileSync("app/pms/layout.tsx", "utf8"), /\{href:"\/pms\/rooms\/types",label:"nav\.roomTypes",permission:"pricing\.read"\}/);
  const pms = readFileSync("lib/pms-i18n.ts", "utf8");
  assert.match(pms, /"nav\.roomTypes": "Τύποι δωματίων"/);
  assert.match(pms, /"nav\.roomTypes": "Room types"/);
  assert.match(pms, /Με τιμή τύπου, όλα τα δωμάτια πουλιούνται στην ίδια τιμή/);
  assert.match(readFileSync("app/pms/pricing/seasons/page.tsx", "utf8"), /typePrices=/);
  for (const f of ["scripts/package-cpanel.sh", "scripts/verify-package.sh"]) assert.match(readFileSync(f, "utf8"), /scripts\/room-type-inventory-core\.mjs/);
});
