// Owner 17/12/2026: «αυτό το βγάζει χωρίς check in, το βγάζει μόλις γίνει η κράτηση» — the room TV serves a guest only
// once checked in. One rule (lib/tv-stay) for the screen, requests, in-stay answers, the assistant, messages to rooms
// and the staff room picker; at a same-day turnover the departing checked-in guest until check-out time, never the
// arriving guest who is only booked. «Do not disturb» belongs to the booking that switched it on (3rd review).
// Real schema (PGlite) + the shipped modules and routes, on a FIXED hotel clock (no time-of-day flakiness).
import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { roomStay, roomsStay, screenStay } from "../lib/tv-stay.ts";
import { leaveRoomByMove, vacateRoom } from "../scripts/room-vacate.mjs";
import { messageExpiry } from "../lib/tv-messages-core.ts";
import { freshDb, harness, loadModule, loadRoute, owner, ORIGIN, OWNER as o, type DB, type Q } from "./helpers/route-harness.ts";

// 5 May 2027, Europe/Athens (EEST, UTC+3): 10:00 = before check-out time (11:00), 12:00 = after.
const AT_10 = Date.UTC(2027, 4, 5, 7, 0), AT_12 = Date.UTC(2027, 4, 5, 9, 0);
const today = "2027-05-05", yesterday = "2027-05-04", tomorrow = "2027-05-06", later = "2027-05-08", earlier = "2027-04-28";
const clock = (at: number) => { mock.timers.reset(); mock.timers.enable({ apis: ["Date"], now: at }); };
test.afterEach(() => mock.timers.reset());

async function seed(q: Q, code = "112") {
  const room = Number((await q(`INSERT INTO rooms(owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,$2,'qa',2,1,10000,'clean') RETURNING id`, [o, code])).rows[0].id);
  const token = `tok-${code}-abcdefghijklmnopqrst`;
  await q(`INSERT INTO tv_screens(owner_id,room_id,token,created_at,active,last_seen_at) VALUES($1,$2,$3,1,1,$4)`, [o, room, token, Date.now()]);
  await q(`INSERT INTO tv_settings(owner_id,settings_json,updated_at) VALUES($1,$2,1) ON CONFLICT (owner_id) DO NOTHING`, [o, JSON.stringify({ checkOutTime: "11:00", showWeather: false })]);
  const bk = async (ref: string, status: string, ci: string, co: string) => Number((await q(
    `INSERT INTO bookings(owner_id,reference,guest_name,guest_email,guest_language,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at,version,adults) VALUES($1,$2,$3,$4,'de',$5,$6,$7,$8,1,0,1,$9,1,2) RETURNING id`,
    [o, `${code}-${ref}`, `Guest${ref} Family`, `${ref.toLowerCase()}${code}@example.test`, ci, co, status, room, status === "checked_in" ? Date.now() - 86_400_000 : null])).rows[0].id);
  return { room, token, bk };
}
/** A departing guest A (checked in, leaves today) and an arriving guest B (booked, not checked in). */
async function turnover(q: Q, code = "112") {
  const s = await seed(q, code);
  return { ...s, A: await s.bk("A", "checked_in", yesterday, today), B: await s.bk("B", "confirmed", today, later) };
}
const dnd = async (db: DB, room: number) => (await db.query(`SELECT dnd_since,dnd_booking_id FROM tv_screens WHERE room_id=$1`, [room])).rows[0];
const patch = async (id: number, body: unknown) => {
  const route = loadRoute("app/api/pms/reservations/[id]/route.ts") as unknown as { PATCH: (req: Request, ctx: unknown) => Promise<Response> };
  const res = await route.PATCH(new Request(`${ORIGIN}/api/pms/reservations/${id}`, { method: "PATCH", headers: { "Content-Type": "application/json", Origin: ORIGIN, "Sec-Fetch-Site": "same-origin" }, body: JSON.stringify(body) }), { params: Promise.resolve({ id: String(id) }) });
  return { status: res.status, body: await res.json() as Record<string, unknown> };
};
const version = async (db: DB, id: number) => Number((await db.query(`SELECT version FROM bookings WHERE id=$1`, [id])).rows[0].version);

test("roomStay / roomsStay: the departing checked-in guest until check-out time; then nobody while the next guest is only booked; then the next guest once checked in", async () => {
  const db = await freshDb();
  const { room, A, B } = await turnover(db.query);
  const other = await seed(db.query, "113");
  const C = await other.bk("C", "confirmed", earlier, later);
  assert.equal(Number((await roomStay(db.c, o, room, today, "10:00"))?.id), A);
  assert.equal(await roomStay(db.c, o, room, today, "12:00"), null, "a confirmed booking is not welcomed");
  assert.equal(await roomStay(db.c, o, room, tomorrow, "15:00"), null, "not mid-stay either, until check-in");
  const many = await roomsStay(db.c, o, [room, other.room], today, "10:00", "11:00");
  assert.deepEqual([Number(many.get(room)?.id), many.get(other.room)], [A, null], "batched: per room, the same rule");
  await db.query(`UPDATE bookings SET status='checked_in' WHERE id IN ($1,$2)`, [B, C]);
  assert.equal(Number((await roomStay(db.c, o, room, today, "12:00"))?.id), B);
  assert.equal(Number((await roomStay(db.c, o, room, today, "10:00"))?.id), A, "both checked in: the departing guest first, until check-out time");
  assert.equal(Number((await roomsStay(db.c, o, [other.room], today, "12:00", "11:00")).get(other.room)?.id), C);
  await db.pg.close();
});

test("the TV screen: a booked guest who has not checked in gets the idle hotel screen in English; after check-in the welcome in the guest's language", async () => {
  clock(AT_12);
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => { throw new Error("offline in tests"); }) as typeof fetch;
  try {
    const db = await freshDb(); harness.db = db;
    const { token, B } = await turnover(db.query);
    const { tvScreenData } = loadModule("lib/tv.ts");
    const idle = await tvScreenData(token);
    assert.equal(idle.guest, null, "no «Welcome, GuestB» before check-in");
    assert.equal(idle.lang, "en");
    assert.equal(idle.requests, null);
    assert.equal(idle.instay, null);
    await db.query(`UPDATE bookings SET status='checked_in' WHERE id=$1`, [B]);
    const stay = await tvScreenData(token);
    assert.equal(stay.guest?.firstName, "GuestB");
    assert.equal(stay.lang, "de");
    assert.ok(stay.requests, "requests open to the checked-in guest");
    await db.pg.close();
  } finally { globalThis.fetch = realFetch; }
});

test("TV request at a same-day turnover belongs to the departing checked-in guest, never to the booked arriving guest (booking, notification name, guest preferences)", async () => {
  clock(AT_10);
  const db = await freshDb(); harness.db = db;
  const { token, A } = await turnover(db.query);
  const { createTvRequest } = loadModule("lib/tv-requests.ts");
  assert.deepEqual(await createTvRequest(token, "pillows"), { recorded: true, dnd: false });
  assert.deepEqual((await db.query(`SELECT booking_id FROM tv_requests WHERE owner_id=$1`, [o])).rows.map((x) => Number(x.booking_id)), [A]);
  const note = String((await db.query(`SELECT title_el FROM pms_notifications WHERE owner_id=$1 ORDER BY id DESC LIMIT 1`, [o])).rows[0]?.title_el ?? "");
  assert.match(note, /GuestA/); assert.doesNotMatch(note, /GuestB/);
  const prefs = (await db.query(`SELECT email FROM guest_preferences WHERE owner_id=$1 ORDER BY email`, [o])).rows.map((x) => String(x.email));
  assert.deepEqual(prefs, ["a112@example.test"], "the pillows go to the departing guest's profile, not the arriving guest's");
  await db.pg.close();
});

test("after check-out time with the next guest only booked, the TV accepts no request (nobody is in house)", async () => {
  clock(AT_12);
  const db = await freshDb(); harness.db = db;
  const { token } = await turnover(db.query);
  const { createTvRequest } = loadModule("lib/tv-requests.ts");
  assert.equal(await createTvRequest(token, "towels"), null);
  assert.equal((await db.query(`SELECT count(*)::int n FROM tv_requests WHERE owner_id=$1`, [o])).rows[0].n, 0);
  await db.pg.close();
});

test("in-stay answer from the TV: the guest the TV shows (screenStay); a booked guest (not checked in) mid-dates is nobody; an inactive screen or room is nobody", async () => {
  const db = await freshDb();
  const s = await seed(db.query);
  const G = await s.bk("G", "confirmed", earlier, later);
  assert.equal(await screenStay(db.c, s.token, today, "12:00"), null, "a confirmed booking is nobody");
  await db.query(`UPDATE bookings SET status='checked_in' WHERE id=$1`, [G]);
  const got = await screenStay(db.c, s.token, today, "12:00");
  assert.deepEqual([got?.ownerId, Number(got?.stay.id)], [o, G]);
  await db.query(`UPDATE rooms SET active=0 WHERE id=$1`, [s.room]);
  assert.equal(await screenStay(db.c, s.token, today, "12:00"), null, "an inactive room");
  await db.query(`UPDATE rooms SET active=1 WHERE id=$1`, [s.room]);
  await db.query(`UPDATE tv_screens SET active=0 WHERE room_id=$1`, [s.room]);
  assert.equal(await screenStay(db.c, s.token, today, "12:00"), null, "an inactive screen");
  assert.match(readFileSync("app/api/public/tv/[token]/instay/route.ts", "utf8"), /await screenStay\(db\(\), token, today, hotelTime\(at\)\)/, "the route answers for exactly this guest");
  await db.pg.close();
});

test("«until check-out» message to a room: the check-out of the guest the TV shows (departing guest), not of another checked-in or booked guest", async () => {
  clock(AT_10);
  const db = await freshDb(); harness.db = db;
  const { room, B } = await turnover(db.query);
  await db.query(`UPDATE bookings SET status='checked_in' WHERE id=$1`, [B]); // the next guest checked in early
  const { sendTvMessage } = loadModule("lib/tv-messages.ts");
  const m = await sendTvMessage(o, 1, { el: "Σημείωμα" }, [room], "checkout", false);
  const exp = Number((await db.query(`SELECT expires_at FROM tv_message_rooms WHERE message_id=$1`, [m.id])).rows[0].expires_at);
  assert.equal(exp, messageExpiry("checkout", AT_10, today, today, "11:00"), "expires at the departing guest's check-out today");
  assert.ok(exp < messageExpiry("checkout", AT_10, today, later, "11:00"), "never runs into the next guest's stay");
  await db.pg.close();
});

test("«Do not disturb» belongs to the booking that switched it on: a new arrival keeps the departing guest's, the departure clears its own, a late departure keeps the new guest's", async () => {
  clock(AT_10);
  const db = await freshDb(); harness.db = db; harness.user = owner();
  const { room, token, A, B } = await turnover(db.query);
  const { createTvRequest } = loadModule("lib/tv-requests.ts");
  // 1) A (departing, still shown on the TV) switches DND on
  assert.deepEqual(await createTvRequest(token, "dnd", true), { recorded: true, dnd: true });
  assert.equal(Number((await dnd(db, room)).dnd_booking_id), A);
  // 2) B checks in early: A is still in the room — A's DND stays
  const ci = await patch(B, { version: await version(db, B), action: "check_in" });
  assert.equal(ci.status, 200, JSON.stringify(ci.body));
  assert.equal(Number((await dnd(db, room)).dnd_booking_id), A, "the arrival does not wipe the departing guest's DND");
  // 3) A checks out: A's DND is A's — cleared, B starts without it
  const co = await patch(A, { version: await version(db, A), action: "check_out" });
  assert.equal(co.status, 200, JSON.stringify(co.body));
  assert.deepEqual(await dnd(db, room), { dnd_since: null, dnd_booking_id: null }, "never passed to the next guest");
  await db.pg.close();
});

test("«Do not disturb»: a late check-out keeps the DND of the guest already checked in; a stale forgotten check-in never pins it on an empty room; a DND without owner is cleared at check-in", async () => {
  clock(AT_12);
  const db = await freshDb(); harness.db = db; harness.user = owner();
  const { room, A, B, bk } = await turnover(db.query);
  await db.query(`UPDATE bookings SET status='checked_in' WHERE id=$1`, [B]);
  await db.query(`UPDATE tv_screens SET dnd_since=123,dnd_booking_id=$2 WHERE room_id=$1`, [room, B]); // B's
  await vacateRoom(db.c, o, room, A, Date.now()); // A's check-out processed late
  assert.equal(Number((await dnd(db, room)).dnd_booking_id), B, "B's DND stays");
  // a stale checked-in booking (forgotten check-out, due yesterday) in the same room: B leaves — B's DND is cleared
  const X = await bk("X", "checked_in", earlier, yesterday);
  await db.query(`UPDATE bookings SET status='checked_out' WHERE id IN ($1,$2)`, [A, B]);
  await vacateRoom(db.c, o, room, B, Date.now());
  assert.deepEqual(await dnd(db, room), { dnd_since: null, dnd_booking_id: null }, "the empty room carries no DND");
  // … and a DND switched on by that stale guest is not pinned on the next guest (their check-out date is past)
  await db.query(`UPDATE tv_screens SET dnd_since=321,dnd_booking_id=$2 WHERE room_id=$1`, [room, X]);
  const M = await bk("M", "checked_in", today, later);
  await vacateRoom(db.c, o, room, M, Date.now());
  assert.deepEqual(await dnd(db, room), { dnd_since: null, dnd_booking_id: null }, "a stale guest's DND is not kept");
  // a DND from before ownership existed (no booking): cleared when a guest checks in
  await db.query(`UPDATE bookings SET status='checked_out' WHERE id IN ($1,$2)`, [X, M]);
  await db.query(`UPDATE tv_screens SET dnd_since=456,dnd_booking_id=NULL WHERE room_id=$1`, [room]);
  await db.query(`UPDATE rooms SET operational_status='clean' WHERE id=$1`, [room]); // cleaned and inspected after B's departure
  await db.query(`UPDATE housekeeping_tasks SET status='ready',inspection_status='approved' WHERE room_id=$1`, [room]);
  const N = await bk("N", "confirmed", today, later);
  const ci = await patch(N, { version: await version(db, N), action: "check_in" });
  assert.equal(ci.status, 200, JSON.stringify(ci.body));
  assert.deepEqual(await dnd(db, room), { dnd_since: null, dnd_booking_id: null });
  await db.pg.close();
});

test("«Do not disturb» on a room move: the guest moved in arrives without a previous guest's DND (theirs, if any, is not carried)", async () => {
  clock(AT_12);
  const db = await freshDb(); harness.db = db; harness.user = owner();
  const a = await seed(db.query, "201"), b = await seed(db.query, "202");
  const G = await a.bk("G", "checked_in", yesterday, later);
  const P = await b.bk("P", "checked_out", earlier, today);
  await db.query(`UPDATE tv_screens SET dnd_since=789,dnd_booking_id=$2 WHERE room_id=$1`, [b.room, P]); // the previous guest's, left behind
  const mv = await patch(G, { version: await version(db, G), action: "move", roomId: b.room });
  assert.equal(mv.status, 200, JSON.stringify(mv.body));
  assert.deepEqual(await dnd(db, b.room), { dnd_since: null, dnd_booking_id: null });
  await db.pg.close();
});

test("«Do not disturb» when a guest is moved out of a room another guest is still checked in to: the moved guest's own DND goes, the other guest's stays (reception move and self-service/OTA move)", async () => {
  clock(AT_12);
  const db = await freshDb(); harness.db = db; harness.user = owner();
  const a = await seed(db.query, "301"), b = await seed(db.query, "302"), c = await seed(db.query, "303");
  const A = await a.bk("A", "checked_in", yesterday, later), K = await a.bk("K", "checked_in", yesterday, later);
  // 1) reception moves A (whose DND it is) out of 301 while K is still checked in there: A's DND is cleared
  await db.query(`UPDATE tv_screens SET dnd_since=111,dnd_booking_id=$2 WHERE room_id=$1`, [a.room, A]);
  const mv = await patch(A, { version: await version(db, A), action: "move", roomId: b.room });
  assert.equal(mv.status, 200, JSON.stringify(mv.body));
  assert.deepEqual(await dnd(db, a.room), { dnd_since: null, dnd_booking_id: null }, "A's DND does not stay with K");
  // 2) K's own DND stays when another guest is moved out (leaveRoomByMove: self-service / OTA path)
  const L = await a.bk("L", "checked_in", yesterday, later);
  await db.query(`UPDATE tv_screens SET dnd_since=222,dnd_booking_id=$2 WHERE room_id=$1`, [a.room, K]);
  await db.query(`UPDATE bookings SET room_id=$2 WHERE id=$1`, [L, c.room]);
  assert.equal(await leaveRoomByMove(db.c, o, L, "checked_in", a.room, c.room, Date.now()), false);
  assert.equal(Number((await dnd(db, a.room)).dnd_booking_id), K, "K's DND stays");
  // 3) and the guest leaving by that path takes theirs with them
  await db.query(`UPDATE bookings SET room_id=$2 WHERE id=$1`, [L, a.room]);
  await db.query(`UPDATE tv_screens SET dnd_since=333,dnd_booking_id=$2 WHERE room_id=$1`, [a.room, L]);
  await db.query(`UPDATE bookings SET room_id=$2 WHERE id=$1`, [L, c.room]);
  assert.equal(await leaveRoomByMove(db.c, o, L, "checked_in", a.room, c.room, Date.now()), false);
  assert.deepEqual(await dnd(db, a.room), { dnd_since: null, dnd_booking_id: null }, "L's DND left with L");
  await db.pg.close();
});

test("«Do not disturb» after the check-out time: the departing guest (not yet checked out) is no longer in house — the guest checking in starts without their DND", async () => {
  clock(AT_12);
  const db = await freshDb(); harness.db = db; harness.user = owner();
  const { room, A, B } = await turnover(db.query);
  await db.query(`UPDATE tv_screens SET dnd_since=1,dnd_booking_id=$2 WHERE room_id=$1`, [room, A]); // A's, from this morning
  const ci = await patch(B, { version: await version(db, B), action: "check_in" });
  assert.equal(ci.status, 200, JSON.stringify(ci.body));
  assert.deepEqual(await dnd(db, room), { dnd_since: null, dnd_booking_id: null }, "past 11:00 the TV shows B — and B has no DND");
  await db.pg.close();
});

test("«Do not disturb» follows the HOTEL's check-out time (13:00): at 12:00 the departing guest is still in house — the early arrival keeps their DND", async () => {
  clock(AT_12);
  const db = await freshDb(); harness.db = db; harness.user = owner();
  const { room, A, B } = await turnover(db.query);
  await db.query(`UPDATE tv_settings SET settings_json=$1`, [JSON.stringify({ checkOutTime: "13:00", showWeather: false })]);
  await db.query(`UPDATE tv_screens SET dnd_since=1,dnd_booking_id=$2 WHERE room_id=$1`, [room, A]);
  const ci = await patch(B, { version: await version(db, B), action: "check_in" });
  assert.equal(ci.status, 200, JSON.stringify(ci.body));
  assert.equal(Number((await dnd(db, room)).dnd_booking_id), A, "A leaves at 13:00 — their DND stays until then");
  await db.pg.close();
});

test("«Do not disturb» on an upgrade of a checked-in guest out of a shared room: their own DND leaves the old room, the suite starts without the previous guest's", async () => {
  clock(AT_12);
  const db = await freshDb(); harness.db = db; harness.user = owner();
  const a = await seed(db.query, "401"), b = await seed(db.query, "402");
  await db.query(`UPDATE rooms SET room_type='suite' WHERE id=$1`, [b.room]);
  await db.query(`UPDATE tv_settings SET settings_json=$1`, [JSON.stringify({ checkOutTime: "11:00", showWeather: false })]);
  const A = await a.bk("A", "checked_in", yesterday, later); await a.bk("K", "checked_in", yesterday, later);
  const P = await b.bk("P", "checked_out", earlier, today);
  await db.query(`UPDATE tv_screens SET dnd_since=11,dnd_booking_id=$2 WHERE room_id=$1`, [a.room, A]);
  await db.query(`UPDATE tv_screens SET dnd_since=22,dnd_booking_id=$2 WHERE room_id=$1`, [b.room, P]);
  const order = Number((await db.query(`INSERT INTO guest_orders(owner_id,booking_id,kind,room_type,title_el,title_guest,amount_cents,created_at) VALUES($1,$2,'upgrade','suite','Αναβάθμιση','Upgrade',5000,$3) RETURNING id`, [o, A, Date.now()])).rows[0].id);
  const { confirmOrder } = loadModule("lib/guest-orders.ts");
  await confirmOrder(o, order, 1);
  assert.equal(Number((await db.query(`SELECT room_id FROM bookings WHERE id=$1`, [A])).rows[0].room_id), b.room, "upgraded to the suite");
  assert.deepEqual(await dnd(db, a.room), { dnd_since: null, dnd_booking_id: null }, "A's DND does not stay with K");
  assert.deepEqual(await dnd(db, b.room), { dnd_since: null, dnd_booking_id: null }, "no previous guest's DND in the suite");
  await db.pg.close();
});

test("«Do not disturb» from the guest's phone: a tap that crosses a move records nothing in the room left behind", async () => {
  clock(AT_12);
  const db = await freshDb(); harness.db = db; harness.user = owner();
  const a = await seed(db.query, "501"), b = await seed(db.query, "502");
  const G = await a.bk("G", "checked_in", yesterday, later);
  const stale = (await db.query(`SELECT * FROM bookings WHERE id=$1`, [G])).rows[0]; // read by the phone before the move
  await db.query(`UPDATE bookings SET room_id=$2 WHERE id=$1`, [G, b.room]); // reception moves G meanwhile
  const { guestRoomRequest } = loadModule("lib/guest-room.ts");
  await assert.rejects(guestRoomRequest(o, stale, "dnd", true), /NOT_IN_HOUSE/);
  assert.deepEqual(await dnd(db, a.room), { dnd_since: null, dnd_booking_id: null });
  // in the right room it works and records the guest
  const fresh = (await db.query(`SELECT * FROM bookings WHERE id=$1`, [G])).rows[0];
  await guestRoomRequest(o, fresh, "dnd", true);
  assert.equal(Number((await dnd(db, b.room)).dnd_booking_id), G);
  await db.pg.close();
});

test("«Do not disturb» from the TV: a press that crosses the guest's check-out records nothing (still-checked-in guard)", async () => {
  clock(AT_10);
  const db = await freshDb();
  const { room, token, A } = await turnover(db.query);
  // reception checks A out right after the TV decided whose request it is (between the read and the write)
  let crossed = false;
  const query = async (sql: string, params?: unknown[]) => {
    const r = await db.query(sql, params);
    if (!crossed && /FROM bookings WHERE owner_id=\$1 AND room_id=\$2 AND status='checked_in'/.test(sql)) { crossed = true; await db.query(`UPDATE bookings SET status='checked_out' WHERE id=$1`, [A]); }
    return r;
  };
  harness.db = { ...db, pool: { ...db.pool, query } }; harness.user = owner();
  const { createTvRequest } = loadModule("lib/tv-requests.ts");
  assert.deepEqual(await createTvRequest(token, "dnd", true), { recorded: false, dnd: false });
  assert.ok(crossed, "the check-out crossed the press");
  assert.deepEqual(await dnd(db, room), { dnd_since: null, dnd_booking_id: null }, "no DND of a guest who has left");
  await db.pg.close();
});

test("«Do not disturb» is decided again when read: past the check-out time, with the next guest checked in, the departed guest's DND no longer shows — on every reader (TV, guest phone, housekeeping, reception); alone, a late guest keeps theirs", async () => {
  clock(AT_10);
  const db = await freshDb(); harness.db = db; harness.user = owner();
  const { room, token, A, B } = await turnover(db.query);
  const tvReq = loadModule("lib/tv-requests.ts"), guestRoom = loadModule("lib/guest-room.ts"), hk = loadModule("lib/hk-mobile.ts"), hks = loadModule("lib/hk-services.ts");
  assert.deepEqual(await tvReq.createTvRequest(token, "dnd", true), { recorded: true, dnd: true }); // A at 10:00
  // alone in the room after 11:00 (not yet checked out): A keeps it — they may still be there
  clock(AT_12);
  assert.equal(await tvReq.screenDnd(o, room), true);
  // B checked in at 10:30 (A still in house then, so A's DND was kept)
  await db.query(`UPDATE bookings SET status='checked_in',checked_in_at=$2 WHERE id=$1`, [B, Date.now()]);
  const bRow = async () => (await db.query(`SELECT * FROM bookings WHERE id=$1`, [B])).rows[0];
  const readers: [string, () => Promise<boolean>][] = [
    ["TV (screenDnd)", async () => tvReq.screenDnd(o, room)],
    ["guest phone", async () => (await guestRoom.guestRoomState(o, await bRow(), "en")).dnd],
    ["housekeeping mobile", async () => (await hk.hkDay(owner())).rooms.find((r: { id: number }) => r.id === room)?.dnd],
    ["housekeeping services", async () => (await hks.hkServiceRows(o, today)).rows.find((r: { roomId: number }) => r.roomId === room)?.dnd ?? false],
    ["reception (dndRooms)", async () => (await tvReq.dndRooms(o)).some((r: { roomId: number }) => r.roomId === room)],
  ];
  for (const [name, read] of readers) {
    await db.query(`UPDATE tv_screens SET dnd_since=5,dnd_booking_id=$2 WHERE room_id=$1`, [room, A]); // A's, still there
    assert.equal(await read(), false, `${name}: B never sees A's DND`);
    assert.deepEqual(await dnd(db, room), { dnd_since: null, dnd_booking_id: null }, `${name} cleared it`);
  }
  // the TV's own request path: B switching DND on finds it off (A's settled away) — recorded as B's, not «already on»
  await db.query(`UPDATE tv_screens SET dnd_since=5,dnd_booking_id=$2 WHERE room_id=$1`, [room, A]);
  assert.deepEqual(await tvReq.createTvRequest(token, "dnd", true), { recorded: true, dnd: true });
  assert.equal(Number((await dnd(db, room)).dnd_booking_id), B, "B's own DND");
  await db.pg.close();
});

test("source contract: every TV guest path uses the one rule (lib/tv-stay); none reads not-yet-arrived bookings; every DND writer records its owner", () => {
  const src = (f: string) => readFileSync(fileURLToPath(new URL(`../${f}`, import.meta.url)), "utf8"); // (any working directory)
  for (const f of ["lib/tv.ts", "lib/tv-assistant.ts", "lib/tv-requests.ts", "lib/tv-messages.ts", "app/pms/tv-messages/page.tsx", "app/api/public/tv/[token]/instay/route.ts"]) {
    assert.match(src(f), /(rooms?|screen)Stays?\(/, `${f} uses lib/tv-stay`);
    assert.ok(!/'confirmed'/.test(src(f)), `${f} reads confirmed bookings`);
    assert.ok(!/currentStay\(/.test(src(f)) || f === "lib/tv.ts", `${f} decides with lib/tv-stay, not its own copy`);
  }
  // 7th/8th review: EVERY file that reads the room's DND (SELECT … dnd_since) decides «in house» again first
  const walk = (d: string): string[] => readdirSync(fileURLToPath(new URL(`../${d}`, import.meta.url)), { withFileTypes: true })
    .flatMap((e) => e.isDirectory() ? walk(`${d}/${e.name}`) : /\.(ts|tsx)$/.test(e.name) ? [`${d}/${e.name}`] : []);
  const readers = [...walk("lib"), ...walk("app")].filter((f) => /SELECT[^`]*dnd_since/.test(src(f)));
  assert.ok(readers.length >= 5, readers.join()); // tv-requests, guest-room, hk-mobile, hk-services, housekeeping page
  for (const f of readers) assert.match(src(f), /await settleRoomDnd\(db\(\)/, `${f} settles DND before reading it`);
  for (const f of ["lib/tv-requests.ts", "lib/guest-room.ts"]) {
    assert.match(src(f), /SET dnd_since=\$1,dnd_booking_id=\$4[^`]*status='checked_in'/, `${f}: DND only for a guest still checked in to the room`);
    for (const m of src(f).matchAll(/SET dnd_since=\$1[^`]*`/g)) assert.match(m[0], /dnd_booking_id=/, `${f}: a DND write records whose it is`);
  }
  // 4th review: the TV records a DND only for a guest still checked in to the room (a press crossing their check-out)
  assert.match(src("lib/tv-requests.ts"), /SET dnd_since=\$1,dnd_booking_id=\$4[^`]*status='checked_in'/);
  // 6th review LOW 2: a refused phone request answers with the room state as it is now (re-read booking)
  assert.match(src("app/api/public/guest-room/route.ts"), /const now = \(await bookingForToken\(db\(\), x\.token\)\) \?\? b;[\s\S]{0,120}guestRoomState\(ownerId, now, lang\)/);
  // every «moved out, another guest still in» branch takes the moved guest's own DND with them (upgrade included)
  for (const f of ["lib/guest-orders.ts", "app/api/pms/reservations/[id]/route.ts", "scripts/room-vacate.mjs"]) {
    for (const m of src(f).matchAll(/await expireGuestWelcome\((?:client|c),/g)) {
      const before = src(f).slice(Math.max(0, (m.index ?? 0) - 200), m.index);
      assert.match(before, /releaseOwnDnd\(/, `${f}: releaseOwnDnd before expireGuestWelcome`);
    }
  }
});
