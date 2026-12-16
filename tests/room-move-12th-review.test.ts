// 12th independent review 16/12/2026 (TV messages when a guest leaves a room): `to_all` is really stored by the send
// path, messages from before the column existed keep the old rule, a journey welcome committed just before the move
// with its own later «now» is still expired, and — on a REAL PostgreSQL server, since PGlite cannot race — a journey
// welcome racing an uncommitted move waits for it and is never left on the room the guest just left.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { expireGuestWelcome, vacateRoom } from "../scripts/room-vacate.mjs";
import { arrivalAutomationFlag, checkinFlag, confirmJourneyStep, preArrivalFlag, runJourney, welcomeExpiry } from "../scripts/journey-worker.mjs";
import { checkReliability, recoverReliability } from "../scripts/reliability-core.mjs";
import { athensMs } from "../scripts/access-card-core.mjs";
import { STALE_QUEUE, STALE_QUEUE_NOTE, evalInstructions, evalTvWelcome, quietHour } from "../scripts/journey-core.mjs";
import { freshDb, harness, loadModule, loadRoute, owner as ownerUser, ORIGIN, OWNER as o, type Q } from "./helpers/route-harness.ts";
import { confirmedArrivalSql } from "../scripts/journey-core.mjs";

const H = 3_600_000;
const athens = (ms: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Athens", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));

async function seed(q: Q) {
  const room = async (code: string) => {
    const id = Number((await q(`INSERT INTO rooms(owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,$2,'qa',2,1,10000,'clean') RETURNING id`, [o, code])).rows[0].id);
    await q(`INSERT INTO tv_screens(owner_id,room_id,token,created_at,active,last_seen_at) VALUES($1,$2,$3,1,1,$4)`, [o, id, `tok-${code}-abcdefghijklmnop`, Date.now()]);
    return id;
  };
  const a = await room("101"), b = await room("102");
  const g = Number((await q(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,'G','John Smith',$2,$3,'checked_in',$4,1,0,1,$5) RETURNING id`,
    [o, athens(Date.now()), athens(Date.now() + 48 * H), a, Date.now() - 2 * H])).rows[0].id);
  return { a, b, g };
}
const expiry = async (q: Q, m: number, room: number) => Number((await q(`SELECT expires_at FROM tv_message_rooms WHERE message_id=$1 AND room_id=$2`, [m, room])).rows[0].expires_at);

test("12th review: sendTvMessage stores to_all (1 for all rooms, 0 for chosen rooms); vacating keeps the hotel's, expires the guest's", async () => {
  const db = await freshDb();
  harness.db = db;
  const { a, b, g } = await seed(db.query);
  const { sendTvMessage } = loadModule("lib/tv-messages.ts");
  const all = await sendTvMessage(o, 1, { el: "Η πισίνα κλειστή" }, "all", "checkout", false);
  const chosen = await sendTvMessage(o, 1, { el: "Για την οικογένεια" }, [a, b], "checkout", false);
  const toAll = async (id: number) => (await db.query(`SELECT to_all FROM tv_messages WHERE id=$1`, [id])).rows[0].to_all;
  assert.equal(Number(await toAll(all.id)), 1);
  assert.equal(Number(await toAll(chosen.id)), 0);
  const now = Date.now() + 1000;
  const before = await expiry(db.query, all.id, a);
  await vacateRoom(db.c, o, a, g, now);
  assert.equal(await expiry(db.query, all.id, a), before, "the hotel's notice stays for the next guest");
  assert.equal(await expiry(db.query, chosen.id, a), now, "the note to the family's rooms is theirs: expired");
});

test("12th review LOW: a message from before to_all existed (NULL) keeps the old rule — sent to more than one room = the hotel's", async () => {
  const db = await freshDb();
  const q = db.query;
  const { a, b, g } = await seed(q);
  const now = Date.now();
  const legacy = async (rooms: number[]) => {
    const m = Number((await q(`INSERT INTO tv_messages(owner_id,body_json,urgent,created_at) VALUES($1,'{}',0,$2) RETURNING id`, [o, now - H])).rows[0].id);
    for (const r of rooms) await q(`INSERT INTO tv_message_rooms(message_id,owner_id,room_id,expires_at) VALUES($1,$2,$3,$4)`, [m, o, r, now + 5 * H]);
    return m;
  };
  const many = await legacy([a, b]), one = await legacy([a]);
  await vacateRoom(db.c, o, a, g, now);
  assert.equal(await expiry(q, many, a), now + 5 * H, "before the fix: a «pool closed» notice to all rooms was expired");
  assert.equal(await expiry(q, one, a), now);
});

test("12th review MED (2nd form): a welcome committed just before the move, with a «now» later than the move's, is still expired (by its booking, 14th review)", async () => {
  const db = await freshDb();
  const q = db.query;
  const { a, g } = await seed(q);
  const journeyNow = Date.now(), moveNow = journeyNow - 5000; // the move read its clock first, then waited for the lock
  const m = Number((await q(`INSERT INTO tv_messages(owner_id,body_json,urgent,created_at,to_all,booking_id) VALUES($1,'{}',0,$2,0,$3) RETURNING id`, [o, journeyNow, g])).rows[0].id);
  await q(`INSERT INTO tv_message_rooms(message_id,owner_id,room_id,expires_at) VALUES($1,$2,$3,$4)`, [m, o, a, journeyNow + 12 * H]);
  await vacateRoom(db.c, o, a, g, moveNow);
  assert.equal(await expiry(q, m, a), moveNow, "before the fix: m.created_at<=now skipped it — the welcome with the name stayed 12 h");
});

test("13th review LOW-1: a welcome from a journey pass that started before the check-in committed is still that guest's at vacate (stored at the DB clock, expired by its booking)", async () => {
  const db = await freshDb();
  const q = db.query;
  const { a, g } = await seed(q);
  const passNow = Date.now() - 60_000; // the pass read its clock, then the check-in committed, then it read the booking
  await q(`UPDATE bookings SET checked_in_at=$2 WHERE id=$1`, [g, Date.now() - 30_000]);
  const r = await runJourney({ pool: { query: q }, owner: o, now: passNow, bookingId: g, force: true, step: "tv_welcome" });
  assert.deepEqual(r.actions.map((x: { action: string }) => x.action), ["tv_send"]);
  const m = (await q(`SELECT id,created_at,to_all FROM tv_messages`)).rows[0];
  assert.equal(Number(m.to_all), 0, "13th review NIT: the journey's welcome is stored as the guest's (to_all=0)");
  assert.equal(Number((await q(`SELECT booking_id FROM tv_messages WHERE id=$1`, [m.id])).rows[0].booking_id), g, "14th review: bound to the booking");
  assert.ok(Number(m.created_at) >= Date.now() - 30_000, "stored at the DB clock, not the pass's earlier «now»");
  const now = Date.now() + 1000;
  await vacateRoom(db.c, o, a, g, now);
  assert.equal(await expiry(q, Number(m.id), a), now, "before the fix: created_at < checked_in_at — the welcome stayed 12 h");
});

test("13th review LOW-3: a STAFF message sent after the move's «now» (e.g. to the next guest) is not expired by the DB-clock bound", async () => {
  const db = await freshDb();
  const q = db.query;
  const { a, g } = await seed(q);
  const moveNow = Date.now() - 5000;
  const staff = Number((await q(`INSERT INTO tv_messages(owner_id,body_json,urgent,created_by,created_at) VALUES($1,'{}',0,1,$2) RETURNING id`, [o, Date.now() - 1000])).rows[0].id);
  await q(`INSERT INTO tv_message_rooms(message_id,owner_id,room_id,expires_at) VALUES($1,$2,$3,$4)`, [staff, o, a, Date.now() + 5 * H]);
  await vacateRoom(db.c, o, a, g, moveNow);
  assert.ok(await expiry(q, staff, a) > Date.now(), "the note for the next guest stays");
});

test("13th review NIT: a welcome not placed (guest moved meanwhile) is not recorded as sent", async () => {
  const db = await freshDb();
  const q = db.query;
  const { b, g } = await seed(q);
  const racing = { query: async (s: string, p: unknown[] = []) => {
    if (s.includes("FOR SHARE")) await q(`UPDATE bookings SET room_id=$2,room_assigned_at=$3 WHERE id=$1`, [g, b, Date.now()]);
    return q(s, p);
  } };
  const r = await runJourney({ pool: racing, owner: o, now: Date.now(), bookingId: g, force: true, step: "tv_welcome" });
  assert.deepEqual(r.actions, [], "before the fix: the action was listed as done");
  const row = (await q(`SELECT status,detail,result_json FROM journey_actions WHERE step='tv_welcome'`)).rows[0];
  assert.equal(row.status, "pending");
  assert.match(String(row.detail), /δεν είναι πια σε αυτό το δωμάτιο/);
  assert.equal(JSON.parse(String(row.result_json)).messageId, undefined);
  // 14th review NIT-2: one history row for the lost race, no alert
  assert.equal(Number((await q(`SELECT count(*)::int n FROM journey_events WHERE step='tv_welcome'`)).rows[0].n), 1);
  assert.equal(Number((await q(`SELECT count(*)::int n FROM pms_notifications`)).rows[0].n), 0);
});

test("14th review LOW-1: the journey welcome is expired at vacate whatever the clocks say (cron host ahead, or behind the check-in)", async () => {
  const db = await freshDb();
  const q = db.query;
  const { a, g } = await seed(q);
  const now = Date.now();
  const welcome = async (createdAt: number) => {
    const m = Number((await q(`INSERT INTO tv_messages(owner_id,body_json,urgent,created_by,created_at,to_all,booking_id) VALUES($1,'{}',0,NULL,$2,0,$3) RETURNING id`, [o, createdAt, g])).rows[0].id);
    await q(`INSERT INTO tv_message_rooms(message_id,owner_id,room_id,expires_at) VALUES($1,$2,$3,$4)`, [m, o, a, now + 12 * H]);
    return m;
  };
  const ahead = await welcome(now + 30_000);      // cron host 30 s ahead of the DB and the app server
  const behind = await welcome(now - 3 * H);      // stamped before the check-in (app server ahead)
  await vacateRoom(db.c, o, a, g, now);
  assert.equal(await expiry(q, ahead, a), now, "before the fix: created_at > both bounds — left 12 h");
  assert.equal(await expiry(q, behind, a), now, "before the fix: created_at < checked_in_at — left 12 h");
  // another booking's welcome (a previous guest's, already handled at their departure) is not this guest's
  const other = Number((await q(`INSERT INTO tv_messages(owner_id,body_json,urgent,created_at,to_all,booking_id) VALUES($1,'{}',0,$2,0,$3) RETURNING id`, [o, now - 1000, g + 1000])).rows[0].id); // inside the stay window: only booking_id tells it is not theirs
  await q(`INSERT INTO tv_message_rooms(message_id,owner_id,room_id,expires_at) VALUES($1,$2,$3,$4)`, [other, o, a, now + 12 * H]);
  await vacateRoom(db.c, o, a, g, now + 1);
  assert.equal(await expiry(q, other, a), now + 12 * H);
});

test("15th review LOW-1: the guest's welcome is expired at check-out even with another guest wrongly checked in to the room; a staff note stays", async () => {
  const db = await freshDb();
  const q = db.query;
  const { a, g } = await seed(q);
  await q(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,'Y','Yannis',$2,$3,'checked_in',$4,1,0,1,$5)`, [o, athens(Date.now()), athens(Date.now() + 24 * H), a, Date.now() - H]);
  const now = Date.now();
  const mk = async (bookingId: number | null) => {
    const m = Number((await q(`INSERT INTO tv_messages(owner_id,body_json,urgent,created_by,created_at,to_all,booking_id) VALUES($1,'{}',0,$2,$3,0,$4) RETURNING id`, [o, bookingId ? null : 1, now - 30 * 60_000, bookingId])).rows[0].id);
    await q(`INSERT INTO tv_message_rooms(message_id,owner_id,room_id,expires_at) VALUES($1,$2,$3,$4)`, [m, o, a, now + 12 * H]);
    return m;
  };
  const welcome = await mk(g), note = await mk(null);
  await vacateRoom(db.c, o, a, g, now);
  assert.equal(await expiry(q, welcome, a), now, "before the fix: «Welcome, John» stayed on Yannis's TV");
  assert.equal(await expiry(q, note, a), now + 12 * H, "a staff note in a shared room is not touched (who it is for is unknown)");
});

test("15th review LOW-3: a welcome written before booking_id existed (no sender, no booking) committed just before the move is still expired", async () => {
  const db = await freshDb();
  const q = db.query;
  const { a, g } = await seed(q);
  const journeyNow = Date.now(), moveNow = journeyNow - 5000;
  const m = Number((await q(`INSERT INTO tv_messages(owner_id,body_json,urgent,created_at) VALUES($1,'{}',0,$2) RETURNING id`, [o, journeyNow])).rows[0].id);
  await q(`INSERT INTO tv_message_rooms(message_id,owner_id,room_id,expires_at) VALUES($1,$2,$3,$4)`, [m, o, a, journeyNow + 12 * H]);
  await vacateRoom(db.c, o, a, g, moveNow);
  assert.equal(await expiry(q, m, a), moveNow);
});

test("15th review LOW-2: a guest moved A→B→A with no journey pass in B gets the welcome again in A (the expired copy does not count)", async () => {
  const db = await freshDb();
  const q = db.query;
  const { a, b, g } = await seed(q);
  const pool = { query: q };
  await runJourney({ pool, owner: o, now: Date.now(), bookingId: g, force: true, step: "tv_welcome" });
  const live = async (room: number) => Number((await q(`SELECT count(*)::int n FROM tv_message_rooms WHERE room_id=$1 AND expires_at>$2 AND seen_at IS NULL`, [room, Date.now()])).rows[0].n);
  assert.equal(await live(a), 1);
  const t1 = Date.now();
  await q(`UPDATE bookings SET room_id=$2,room_assigned_at=$3 WHERE id=$1`, [g, b, t1]);
  await vacateRoom(db.c, o, a, g, t1);
  await q(`UPDATE bookings SET room_id=$2,room_assigned_at=$3 WHERE id=$1`, [g, a, t1 + 1]);
  await vacateRoom(db.c, o, b, g, t1 + 1);
  assert.equal(await live(a), 0);
  await runJourney({ pool, owner: o, now: Date.now() + 10, bookingId: g, force: true, step: "tv_welcome" });
  assert.equal(await live(a), 1, "before the fix: the old expired copy in A counted as «here» — no welcome ever shown");
});

test("16th review LOW 2: a guest in a room with no TV is checked again hourly — moved into a room with a TV, they are welcomed there", async () => {
  const db = await freshDb();
  const q = db.query;
  const { a, b, g } = await seed(q);
  await q(`DELETE FROM tv_screens WHERE room_id=$1`, [a]);
  const pool = { query: q }, t0 = Date.now();
  await runJourney({ pool, owner: o, now: t0, bookingId: g, step: "tv_welcome" });
  const row = (await q(`SELECT status,next_check_at FROM journey_actions WHERE step='tv_welcome'`)).rows[0];
  assert.equal(row.status, "skipped");
  assert.ok(Number(row.next_check_at) <= t0 + 61 * 60_000, "before the fix: next check in a year");
  await q(`UPDATE bookings SET room_id=$2,room_assigned_at=$3 WHERE id=$1`, [g, b, t0 + 1]);
  const r = await runJourney({ pool, owner: o, now: t0 + 61 * 60_000, bookingId: g, step: "tv_welcome" });
  assert.deepEqual(r.actions.map((x: { action: string }) => x.action), ["tv_send"]);
  assert.equal(Number((await q(`SELECT count(*)::int n FROM tv_message_rooms WHERE room_id=$1`, [b])).rows[0].n), 1);
});

test("16th review NIT 3: a move audit row whose after_json is not JSON never breaks vacateRoom's message expiry", async () => {
  const db = await freshDb();
  const q = db.query;
  const { a, g } = await seed(q);
  await q(`INSERT INTO reservation_audit(owner_id,booking_id,actor_id,action,before_json,after_json,created_at) VALUES($1,$2,'1','move','x','not json',$3)`, [o, g, Date.now() - 1000]);
  await vacateRoom(db.c, o, a, g, Date.now());
});

test("17th review LOW 1: at night (23:00–08:00 hotel time) the welcome is silent and the screen is never woken; by day as before", async () => {
  const night = Date.UTC(2026, 11, 16, 0, 30), day = Date.UTC(2026, 11, 16, 9, 0); // 02:30 and 11:00 in Athens (UTC+2)
  assert.equal(quietHour(night), true);
  assert.equal(quietHour(day), false);
  const b = { id: 1, status: "checked_in", checkIn: "2026-12-16", checkOut: "2026-12-18", guestName: "John", lang: "en", roomId: 1, email: "", phone: "" };
  const offline = (now: number) => evalTvWelcome({ booking: b, now, today: "2026-12-16", checkInMs: 0, room: null, prev: { status: "pending", detail: "", result: { messageId: 5, sentAt: now - 20 * 60_000 } }, deliveries: [], climate: null, ac: null, tv: { lastSeenAt: now - 60 * 60_000, seenAt: null }, arrivalAutomationOn: true } as never);
  assert.equal(offline(night).action, undefined, "before the fix: a wake (screen switched on at 02:30)");
  assert.equal(offline(night).status, "pending");
  assert.equal(offline(day).action, undefined, "19th review: no screen wake by day either");
  const db = await freshDb();
  const q = db.query;
  const { g } = await seed(q);
  await runJourney({ pool: { query: q }, owner: o, now: night, bookingId: g, force: true, step: "tv_welcome" });
  assert.equal(Number((await q(`SELECT sound FROM tv_messages`)).rows[0].sound), 0, "silent at night");
});

test("17th review LOW 2: an hourly re-check of a skipped step (no TV) does not add to its check count", async () => {
  const db = await freshDb();
  const q = db.query;
  const { a, g } = await seed(q);
  await q(`DELETE FROM tv_screens WHERE room_id=$1`, [a]);
  const t0 = Date.now();
  for (let i = 0; i < 3; i++) await runJourney({ pool: { query: q }, owner: o, now: t0 + i * 61 * 60_000, bookingId: g, step: "tv_welcome" });
  const row = (await q(`SELECT attempts,updated_at FROM journey_actions WHERE step='tv_welcome'`)).rows[0];
  assert.equal(Number(row.updated_at), t0 + 122 * 60_000, "all three re-checks really ran");
  assert.equal(Number(row.attempts), 1, "before the fix: 3");
});

// 18th/19th independent review (16/12/2026): the screen is never woken for the welcome (a wake could light it up at
// night or pull the guest out of a film); reception is alerted once, never at night
const athensAt = (d: number, h: number, m = 0) => Date.UTC(2026, 11, d, h - 2, m); // December: Athens = UTC+2
const tvB = { id: 1, status: "checked_in", checkIn: "2026-12-16", checkOut: "2026-12-18", guestName: "John", lang: "en", roomId: 1, email: "", phone: "" };
const offlineAt = (now: number, sentAt: number, prevStatus = "pending") => evalTvWelcome({ booking: tvB, now, today: "2026-12-16", checkInMs: 0, room: null, prev: { status: prevStatus, detail: "", result: { messageId: 5, sentAt } }, deliveries: [], climate: null, ac: null, tv: { lastSeenAt: now - 60 * 60_000, seenAt: null }, arrivalAutomationOn: true } as never);

test("18th review NIT: the night starts at 23:00 and ends at 08:00 hotel time, exactly", () => {
  assert.equal(quietHour(athensAt(16, 22, 59)), false);
  assert.equal(quietHour(athensAt(16, 23, 0)), true);
  assert.equal(quietHour(athensAt(17, 7, 59)), true);
  assert.equal(quietHour(athensAt(17, 8, 0)), false);
  assert.equal(quietHour(Date.UTC(2026, 6, 16, 20, 0)), true, "summer: 23:00 in Athens is 20:00 UTC");
});

test("18th/19th review: a TV off since 22:40 never wakes and never alerts at night; reception is told once at 08:00, not every day", () => {
  const sent = athensAt(16, 22, 40);
  for (const t of [athensAt(16, 22, 50), athensAt(16, 23, 5), athensAt(17, 3, 0), athensAt(17, 7, 59)]) {
    const e = offlineAt(t, sent);
    assert.equal(e.status, "pending", `pending at ${new Date(t).toISOString()} (before the fix: failed + alert at 23:05)`);
    assert.equal(e.action, undefined, "never a wake");
    assert.equal(e.alert, undefined);
  }
  const morning = offlineAt(athensAt(17, 8, 0), sent);
  assert.equal(morning.status, "failed");
  assert.equal(morning.alert, "reception");
  assert.equal(morning.action, undefined);
  const nextNight = offlineAt(athensAt(17, 23, 30), sent, "failed");
  assert.equal(nextNight.status, "failed", "stays failed overnight: no pending → failed flip, so no second alert the next morning");
  assert.equal(offlineAt(athensAt(16, 12, 31), athensAt(16, 12)).status, "failed", "by day: after 30′");
  assert.equal(offlineAt(athensAt(16, 12, 20), athensAt(16, 12)).status, "pending", "by day: waits 30′ first");
});

test("19th/20th review: the welcome is stored with wake=0 and kept until the morning of departure; sound by day", async () => {
  const db = await freshDb();
  const q = db.query;
  const { a, g } = await seed(q);
  const day = athensAt(16, 12), pool = { query: q };
  await q(`UPDATE tv_screens SET last_seen_at=$2 WHERE room_id=$1`, [a, day]);
  await runJourney({ pool, owner: o, now: day, bookingId: g, force: true, step: "tv_welcome" });
  await q(`UPDATE tv_screens SET last_seen_at=$2 WHERE room_id=$1`, [a, day - 60 * 60_000]);
  for (const m of [20, 40]) await runJourney({ pool, owner: o, now: day + m * 60_000, bookingId: g, force: true, step: "tv_welcome" });
  const rows = (await q(`SELECT sound,wake,urgent FROM tv_messages`)).rows;
  assert.equal(rows.length, 1, "before the 19th review: a second copy re-sent with wake=1");
  assert.deepEqual([Number(rows[0].sound), Number(rows[0].wake), Number(rows[0].urgent)], [1, 0, 0]);
  const out = String((await q(`SELECT check_out FROM bookings WHERE id=$1`, [g])).rows[0].check_out);
  assert.equal(Number((await q(`SELECT expires_at FROM tv_message_rooms`)).rows[0].expires_at), welcomeExpiry(out, "11:00", day), "before the 20th review: 12 h after sending");
  assert.equal((await q(`SELECT status FROM journey_actions WHERE step='tv_welcome'`)).rows[0].status, "failed");
});

// 21st independent review (16/12/2026)
test("21st review: the welcome lasts until the hotel's check-out time, at most 36 h after sending", () => {
  const sent = athensAt(16, 12);
  assert.equal(welcomeExpiry("2026-12-20", "11:00", sent), sent + 36 * 3_600_000, "a long stay: 36 h, not until the 20th");
  const late = athensAt(19, 20);
  assert.equal(welcomeExpiry("2026-12-20", "11:00", late), athensMs("2026-12-20", "11:00"), "the night before departure: until 11:00");
  assert.equal(welcomeExpiry("2026-07-20", "09:00", Date.UTC(2026, 6, 19, 18)), Date.UTC(2026, 6, 20, 6), "summer, check-out 09:00 = 06:00 UTC (before the fix: 08:00 UTC, after check-out)");
  assert.equal(welcomeExpiry("bad", "11:00", sent), sent + 12 * 3_600_000);
});

test("21st review MED: a stay shortened after the welcome was sent takes the welcome with it (no «Welcome, John» for the next guest)", async () => {
  const db = await freshDb();
  const q = db.query;
  const { a, g } = await seed(q);
  const now = Date.now(), pool = { query: q };
  await q(`UPDATE tv_screens SET last_seen_at=$2 WHERE room_id=$1`, [a, now]);
  await q(`UPDATE bookings SET check_out=$2 WHERE id=$1`, [g, athens(now + 72 * H)]);
  await runJourney({ pool, owner: o, now, bookingId: g, force: true, step: "tv_welcome" });
  const first = Number((await q(`SELECT expires_at FROM tv_message_rooms`)).rows[0].expires_at);
  const tomorrow = athens(now + 24 * H);
  await q(`UPDATE bookings SET check_out=$2 WHERE id=$1`, [g, tomorrow]); // OTA modification: leaves tomorrow
  await runJourney({ pool, owner: o, now: now + 60_000, bookingId: g, force: true, step: "tv_welcome" });
  const after = Number((await q(`SELECT expires_at FROM tv_message_rooms`)).rows[0].expires_at);
  assert.equal(after, Math.min(first, athensMs(tomorrow, "11:00")), "before the fix: unchanged");
});

test("21st review LOW: «Επανάληψη» removes the unseen first welcome and alerts again; a move to a room with another TV alerts again", async () => {
  const db = await freshDb();
  harness.db = db;
  const q = db.query;
  const { a, b, g } = await seed(q);
  const pool = { query: q }, day = (t: number, step: number) => { while (quietHour(t) || quietHour(t + 40 * 60_000)) t += step; return t; }; // daytime, whatever the clock
  const t0 = day(Date.now() - 2 * H, -30 * 60_000);
  const alerts = async () => Number((await q(`SELECT count(*)::int n FROM pms_notifications WHERE link='/pms/journey'`)).rows[0].n);
  await q(`UPDATE tv_screens SET last_seen_at=$1`, [t0 - H]);
  await runJourney({ pool, owner: o, now: t0, bookingId: g, force: true, step: "tv_welcome" });
  await runJourney({ pool, owner: o, now: t0 + 40 * 60_000, bookingId: g, force: true, step: "tv_welcome" });
  assert.equal(await alerts(), 1);
  const first = Number(JSON.parse(String((await q(`SELECT result_json FROM journey_actions WHERE step='tv_welcome'`)).rows[0].result_json)).messageId);
  const id = Number((await q(`SELECT id FROM journey_actions WHERE step='tv_welcome'`)).rows[0].id);
  const { retryJourney } = loadModule("lib/journey.ts");
  await retryJourney(o, id, 1);
  assert.ok(Number((await q(`SELECT expires_at FROM tv_message_rooms WHERE message_id=$1`, [first])).rows[0].expires_at) <= Date.now(), "before the fix: still on the TV next to the new one");
  assert.equal(Number((await q(`SELECT count(*)::int n FROM tv_message_rooms WHERE room_id=$1 AND seen_at IS NULL AND expires_at>$2`, [a, Date.now()])).rows[0].n), 1, "one welcome on the TV");
  await runJourney({ pool, owner: o, now: day(Date.now() + 31 * 60_000, 30 * 60_000), bookingId: g, force: true, step: "tv_welcome" });
  assert.equal(await alerts(), 2, "before the fix: 1 (alerted_at never reset)");
  // a move to room b (another TV, also off): its failure is reported too
  await q(`UPDATE bookings SET room_id=$2,room_assigned_at=$3 WHERE id=$1`, [g, b, Date.now()]);
  await q(`UPDATE tv_message_rooms SET expires_at=$1 WHERE room_id=$2`, [Date.now(), a]);
  const t1 = day(Date.now() + 12 * H, 30 * 60_000);
  await runJourney({ pool, owner: o, now: t1, bookingId: g, force: true, step: "tv_welcome" });
  await runJourney({ pool, owner: o, now: t1 + 31 * 60_000, bookingId: g, force: true, step: "tv_welcome" });
  assert.equal(Number((await q(`SELECT count(*)::int n FROM tv_message_rooms WHERE room_id=$1`, [b])).rows[0].n), 1, "sent to room b");
  assert.equal(await alerts(), 3, "before the fix: 2");
});

test("20th review MED-2: a TV going off and on (key-card power) alerts reception once per stay, not on every cycle", async () => {
  const db = await freshDb();
  const q = db.query;
  const { a, g } = await seed(q);
  const d = athensAt(16, 12), pool = { query: q };
  const at = async (seen: number, now: number) => {
    await q(`UPDATE tv_screens SET last_seen_at=$2 WHERE room_id=$1`, [a, seen]);
    await runJourney({ pool, owner: o, now, bookingId: g, force: true, step: "tv_welcome" });
    return String((await q(`SELECT status FROM journey_actions WHERE step='tv_welcome'`)).rows[0].status);
  };
  const alerts = async () => Number((await q(`SELECT count(*)::int n FROM pms_notifications WHERE link='/pms/journey'`)).rows[0].n);
  assert.equal(await at(d, d), "pending");
  assert.equal(await at(d - 60 * 60_000, d + 40 * 60_000), "failed");
  assert.equal(await alerts(), 1);
  assert.equal(await at(d + 50 * 60_000, d + 55 * 60_000), "pending", "the TV is back");
  assert.equal(await at(d + 50 * 60_000, d + 80 * 60_000), "failed", "off again");
  assert.equal(await alerts(), 1, "before the fix: 2");
});

// 22nd independent review (16/12/2026)
test("22nd review MED: a welcome that expired by itself (36 h, TV never turned on) is not sent again, nor reception alerted again", async () => {
  const db = await freshDb();
  const q = db.query;
  const { a, g } = await seed(q);
  await q(`UPDATE bookings SET check_out=$2 WHERE id=$1`, [g, athens(Date.now() + 120 * H)]);
  const pool = { query: q }, day = (t: number) => { while (quietHour(t) || quietHour(t + 40 * 60_000)) t -= 30 * 60_000; return t; };
  const t0 = day(Date.now() - 2 * H);
  const alerts = async () => Number((await q(`SELECT count(*)::int n FROM pms_notifications WHERE link='/pms/journey'`)).rows[0].n);
  const sent = async () => Number((await q(`SELECT count(*)::int n FROM tv_messages`)).rows[0].n);
  await q(`UPDATE tv_screens SET last_seen_at=$2 WHERE room_id=$1`, [a, t0 - H]);
  await q(`UPDATE bookings SET room_assigned_at=$2 WHERE id=$1`, [g, t0 - 30_000]); // 23rd review: the room given at check-in, just before the send
  await runJourney({ pool, owner: o, now: t0, bookingId: g, force: true, step: "tv_welcome" });
  await runJourney({ pool, owner: o, now: t0 + 40 * 60_000, bookingId: g, force: true, step: "tv_welcome" });
  assert.deepEqual([await sent(), await alerts()], [1, 1]);
  for (const h of [37, 38, 74]) await runJourney({ pool, owner: o, now: t0 + h * H, bookingId: g, force: true, step: "tv_welcome" });
  assert.deepEqual([await sent(), await alerts()], [1, 1], "before the fix: sent again and reception alerted every 36 h");
  // a copy expired by hand (e.g. «Επανάληψη» racing a cron run that read the old state) is not a move either
  await q(`UPDATE tv_message_rooms SET expires_at=$1`, [t0 + 75 * H]);
  await runJourney({ pool, owner: o, now: t0 + 76 * H, bookingId: g, force: true, step: "tv_welcome" });
  assert.equal(await sent(), 1);
});

test("23rd review: a move back into the first room (A→B→A) sends the unseen welcome again there — told by the move, no clocks", async () => {
  const db = await freshDb();
  const q = db.query;
  const { a, b, g } = await seed(q);
  const pool = { query: q }, now = Date.now();
  await q(`UPDATE tv_screens SET last_seen_at=$1`, [now]);
  await runJourney({ pool, owner: o, now, bookingId: g, force: true, step: "tv_welcome" });
  for (const [from, to] of [[a, b], [b, a]]) {
    await vacateRoom(db.c, o, from, g, now + 60_000);
    await q(`UPDATE bookings SET room_id=$2,room_assigned_at=$3 WHERE id=$1`, [g, to, now - 10 * 60_000]); // an app server clock 10′ behind
  }
  await runJourney({ pool, owner: o, now: now + 2 * 60_000, bookingId: g, force: true, step: "tv_welcome" });
  const live = (await q(`SELECT room_id FROM tv_message_rooms WHERE seen_at IS NULL AND expires_at>$1`, [now + 2 * 60_000])).rows.map((r) => Number(r.room_id));
  assert.deepEqual(live, [a], "the welcome is on room A's TV again");
});

const liveRooms = async (q: Q, at: number) => (await q(`SELECT room_id FROM tv_message_rooms WHERE seen_at IS NULL AND expires_at>$1 ORDER BY room_id`, [at])).rows.map((r) => Number(r.room_id));

test("24th review LOW-1/LOW-3: after a move the welcome goes to the new room on the NEXT ordinary run (no waiting for the old schedule) — journey runs between A→B→A", async () => {
  const db = await freshDb();
  const q = db.query;
  const { a, b, g } = await seed(q);
  const pool = { query: q }, now = Date.now();
  await q(`UPDATE tv_screens SET last_seen_at=$1`, [now + 10 * 60_000]);
  await runJourney({ pool, owner: o, now, bookingId: g, force: true, step: "tv_welcome" });
  let t = now;
  for (const [from, to] of [[a, b], [b, a]]) {
    t += 60_000;
    await vacateRoom(db.c, o, from, g, t);
    await q(`UPDATE bookings SET room_id=$2,room_assigned_at=$3 WHERE id=$1`, [g, to, t]);
    assert.equal(Number((await q(`SELECT next_check_at FROM journey_actions WHERE booking_id=$1 AND step='tv_welcome'`, [g])).rows[0].next_check_at), 0, "re-armed for the next run");
    t += 60_000;
    await runJourney({ pool, owner: o, now: t, bookingId: g, step: "tv_welcome" }); // an ordinary (not forced) run
    assert.deepEqual(await liveRooms(q, t), [to], `the welcome is on the TV of the room the guest is in now (${to === a ? "A" : "B"})`);
  }
});

test("24th review LOW-3: a welcome expired by expireGuestWelcome (another guest wrongly in the room) is re-armed for the guest's room", async () => {
  const db = await freshDb();
  const q = db.query;
  const { a, b, g } = await seed(q);
  const pool = { query: q }, now = Date.now();
  await q(`UPDATE tv_screens SET last_seen_at=$1`, [now + 10 * 60_000]);
  await runJourney({ pool, owner: o, now, bookingId: g, force: true, step: "tv_welcome" });
  await expireGuestWelcome(db.c, o, a, g, now + 60_000);
  await q(`UPDATE bookings SET room_id=$2,room_assigned_at=$3 WHERE id=$1`, [g, b, now + 60_000]);
  await runJourney({ pool, owner: o, now: now + 2 * 60_000, bookingId: g, step: "tv_welcome" });
  assert.deepEqual(await liveRooms(q, now + 2 * 60_000), [b]);
});

test("24th review LOW-2: a run that read the welcome before an A→B→A move does not write the old message back over the re-armed state", async () => {
  const db = await freshDb();
  const q = db.query;
  const { a, b, g } = await seed(q);
  const now = Date.now();
  await q(`UPDATE tv_screens SET last_seen_at=$1`, [now + 10 * 60_000]);
  await runJourney({ pool: { query: q }, owner: o, now, bookingId: g, force: true, step: "tv_welcome" });
  // the moves commit while the run is between reading the state and saving it
  let moved = false;
  const racing = { query: async (sql: string, params?: unknown[]) => {
    if (!moved && /INSERT INTO journey_actions/.test(sql) && params?.[2] === "tv_welcome") {
      moved = true;
      for (const [from, to] of [[a, b], [b, a]]) { await vacateRoom(db.c, o, from, g, now + 60_000); await q(`UPDATE bookings SET room_id=$2 WHERE id=$1`, [g, to]); }
    }
    return q(sql, params as never);
  } };
  await runJourney({ pool: racing, owner: o, now: now + 60_000, bookingId: g, force: true, step: "tv_welcome" });
  assert.ok(moved);
  await runJourney({ pool: { query: q }, owner: o, now: now + 2 * 60_000, bookingId: g, step: "tv_welcome" });
  assert.deepEqual(await liveRooms(q, now + 2 * 60_000), [a], "before the fix: the old message was saved back — room A never got the welcome again");
});

/** A pool that runs `hook` once, just before the first query that `when` matches (another transaction committing then). */
const racingPool = (q: Q, when: (sql: string, params?: unknown[]) => boolean, hook: () => Promise<unknown>) => {
  let fired = false;
  const pool = { fired: () => fired, query: async (sql: string, params?: unknown[]) => {
    if (!fired && when(sql, params)) { fired = true; await hook(); }
    return q(sql, params as never);
  } };
  return pool;
};

test("25th review LOW-1: an A→B→A move between the send's commit and the run's save still gets the welcome again in A", async () => {
  const db = await freshDb();
  const q = db.query;
  const { a, b, g } = await seed(q);
  const now = Date.now();
  await q(`UPDATE tv_screens SET last_seen_at=$1`, [now + 10 * 60_000]);
  const racing = racingPool(q, (sql, p) => /INSERT INTO journey_actions/.test(sql) && p?.[2] === "tv_welcome", async () => {
    for (const [from, to] of [[a, b], [b, a]]) { await q(`UPDATE bookings SET room_id=$2 WHERE id=$1`, [g, to]); await vacateRoom(db.c, o, from, g, now + 30_000); }
  });
  await runJourney({ pool: racing, owner: o, now, bookingId: g, force: true, step: "tv_welcome" });
  assert.ok(racing.fired());
  assert.deepEqual(await liveRooms(q, now + 30_000), [], "the copy sent before the moves expired with them");
  await runJourney({ pool: { query: q }, owner: o, now: now + 60_000, bookingId: g, step: "tv_welcome" });
  assert.deepEqual(await liveRooms(q, now + 60_000), [a], "before the fix: the save wrote the expired message back — never sent again");
});

test("25th review LOW-2: a move while the first welcome is being sent — the next ordinary run sends it to the new room", async () => {
  const db = await freshDb();
  const q = db.query;
  const { b, g } = await seed(q);
  const now = Date.now();
  await q(`UPDATE tv_screens SET last_seen_at=$1`, [now + 10 * 60_000]);
  const racing = racingPool(q, (sql) => sql === "BEGIN", () => q(`UPDATE bookings SET room_id=$2 WHERE id=$1`, [g, b]));
  await runJourney({ pool: racing, owner: o, now, bookingId: g, force: true, step: "tv_welcome" });
  assert.ok(racing.fired());
  assert.equal(Number((await q(`SELECT count(*)::int n FROM tv_messages`)).rows[0].n), 0);
  await runJourney({ pool: { query: q }, owner: o, now: now + 60_000, bookingId: g, step: "tv_welcome" });
  assert.deepEqual(await liveRooms(q, now + 60_000), [b], "before the fix: waited 5′ more");
});

test("25th review LOW-3: two runs at once (cron + «Έλεγχος τώρα») put ONE welcome on the TV; the skipped save writes no event or alert", async () => {
  const db = await freshDb();
  const q = db.query;
  const { g } = await seed(q);
  const now = Date.now();
  await q(`UPDATE tv_screens SET last_seen_at=$1`, [now + 10 * 60_000]);
  await runJourney({ pool: { query: q }, owner: o, now: now - 60_000, bookingId: g, force: true, step: "ac_precondition" }); // any other step: the welcome row does not exist yet
  const racing = racingPool(q, (sql) => sql === "BEGIN", () => runJourney({ pool: { query: q }, owner: o, now, bookingId: g, force: true, step: "tv_welcome" }));
  const events = async () => Number((await q(`SELECT count(*)::int n FROM journey_events WHERE step='tv_welcome'`)).rows[0].n);
  await runJourney({ pool: racing, owner: o, now, bookingId: g, force: true, step: "tv_welcome" });
  assert.ok(racing.fired());
  assert.equal(Number((await q(`SELECT count(*)::int n FROM tv_messages`)).rows[0].n), 1, "before the fix: two welcomes");
  assert.equal(await events(), 1);
  // and once the welcome exists: a second overlapping pair after «Επανάληψη» still sends one
  await q(`UPDATE journey_actions SET result_json='{}' WHERE booking_id=$1 AND step='tv_welcome'`, [g]);
  const again = racingPool(q, (sql) => sql === "BEGIN", () => runJourney({ pool: { query: q }, owner: o, now: now + 60_000, bookingId: g, force: true, step: "tv_welcome" }));
  await runJourney({ pool: again, owner: o, now: now + 60_000, bookingId: g, force: true, step: "tv_welcome" });
  assert.equal(Number((await q(`SELECT count(*)::int n FROM tv_messages`)).rows[0].n), 2);
});

test("26th review LOW-1: a move landing between the failed save and the alert stamp leaves the new room's alert armed", async () => {
  const db = await freshDb();
  const q = db.query;
  const { a, b, g } = await seed(q);
  const pool = { query: q }, day = (t: number) => { while (quietHour(t) || quietHour(t + 40 * 60_000)) t -= 30 * 60_000; return t; };
  const t0 = day(Date.now() - 2 * H);
  await q(`UPDATE tv_screens SET last_seen_at=$1`, [t0 - H]); // both TVs off
  await runJourney({ pool, owner: o, now: t0, bookingId: g, force: true, step: "tv_welcome" });
  const racing = racingPool(q, (sql) => /SET alerted_at=\$2/.test(sql), async () => { await q(`UPDATE bookings SET room_id=$2 WHERE id=$1`, [g, b]); await vacateRoom(db.c, o, a, g, t0 + 40 * 60_000); });
  await runJourney({ pool: racing, owner: o, now: t0 + 40 * 60_000, bookingId: g, force: true, step: "tv_welcome" });
  assert.ok(racing.fired());
  assert.equal((await q(`SELECT alerted_at FROM journey_actions WHERE booking_id=$1 AND step='tv_welcome'`, [g])).rows[0].alerted_at, null, "before the fix: stamped — room B's TV would never alert reception");
});

test("26th review LOW-2: a guest moved from a room with no TV is welcomed in the new room on the next run (not after the hour)", async () => {
  const db = await freshDb();
  const q = db.query;
  const { a, b, g } = await seed(q);
  const pool = { query: q }, now = Date.now();
  await q(`DELETE FROM tv_screens WHERE room_id=$1`, [a]);
  await q(`UPDATE tv_screens SET last_seen_at=$1`, [now + 10 * 60_000]);
  await runJourney({ pool, owner: o, now, bookingId: g, force: true, step: "tv_welcome" });
  assert.equal((await q(`SELECT status FROM journey_actions WHERE booking_id=$1 AND step='tv_welcome'`, [g])).rows[0].status, "skipped");
  await q(`UPDATE bookings SET room_id=$2 WHERE id=$1`, [g, b]);
  await vacateRoom(db.c, o, a, g, now + 60_000);
  await runJourney({ pool, owner: o, now: now + 2 * 60_000, bookingId: g, step: "tv_welcome" });
  assert.deepEqual(await liveRooms(q, now + 2 * 60_000), [b]);
});

test("26th review NIT-1/NIT-2: the send's own record reads «sent»; an older run's save never overwrites a newer run's evaluation", async () => {
  const db = await freshDb();
  const q = db.query;
  const { g } = await seed(q);
  const now = Date.now();
  await q(`UPDATE tv_screens SET last_seen_at=$1`, [now + 10 * 60_000]);
  const row = async () => (await q(`SELECT detail,updated_at FROM journey_actions WHERE booking_id=$1 AND step='tv_welcome'`, [g])).rows[0];
  let mid: Record<string, unknown> | undefined, newer: Record<string, unknown> | undefined;
  const racing = racingPool(q, (sql, p) => /INSERT INTO journey_actions/.test(sql) && p?.[2] === "tv_welcome", async () => {
    mid = await row();
    await runJourney({ pool: { query: q }, owner: o, now: now + 60_000, bookingId: g, force: true, step: "tv_welcome" });
    newer = await row();
  });
  await runJourney({ pool: racing, owner: o, now, bookingId: g, force: true, step: "tv_welcome" });
  assert.equal(mid?.detail, "Στάλθηκε το καλωσόρισμα.");
  assert.deepEqual(await row(), newer, "before the fix: the older «Αποστολή…» overwrote the newer evaluation");
  assert.equal(Number((await q(`SELECT count(*)::int n FROM tv_messages`)).rows[0].n), 1);
});

const savingWelcome = (sql: string, p?: unknown[]) => /INSERT INTO journey_actions/.test(sql) && p?.[2] === "tv_welcome";

test("27th review LOW-1: two runs at once that send nothing (TV off) alert reception once", async () => {
  const db = await freshDb();
  const q = db.query;
  const { g } = await seed(q);
  const pool = { query: q }, day = (t: number) => { while (quietHour(t) || quietHour(t + 40 * 60_000)) t -= 30 * 60_000; return t; };
  const t0 = day(Date.now() - 2 * H);
  await q(`UPDATE tv_screens SET last_seen_at=$1`, [t0 - H]);
  await runJourney({ pool, owner: o, now: t0, bookingId: g, force: true, step: "tv_welcome" });
  const racing = racingPool(q, savingWelcome, () => runJourney({ pool, owner: o, now: t0 + 40 * 60_000, bookingId: g, force: true, step: "tv_welcome" }));
  await runJourney({ pool: racing, owner: o, now: t0 + 40 * 60_000, bookingId: g, force: true, step: "tv_welcome" });
  assert.ok(racing.fired());
  assert.equal(Number((await q(`SELECT count(*)::int n FROM pms_notifications WHERE link='/pms/journey'`)).rows[0].n), 1, "before the fix: reception alerted twice");
});

test("27th review LOW-2: a move to a room with a TV while a run is evaluating the old room (no TV) — the next run welcomes in the new room", async () => {
  const db = await freshDb();
  const q = db.query;
  const { a, b, g } = await seed(q);
  const pool = { query: q }, now = Date.now();
  await q(`DELETE FROM tv_screens WHERE room_id=$1`, [a]);
  await q(`UPDATE tv_screens SET last_seen_at=$1`, [now + 10 * 60_000]);
  await runJourney({ pool, owner: o, now, bookingId: g, force: true, step: "tv_welcome" });
  const racing = racingPool(q, savingWelcome, async () => { await q(`UPDATE bookings SET room_id=$2 WHERE id=$1`, [g, b]); await vacateRoom(db.c, o, a, g, now + 60_000); });
  await runJourney({ pool: racing, owner: o, now: now + 60_000, bookingId: g, force: true, step: "tv_welcome" });
  assert.ok(racing.fired());
  await runJourney({ pool, owner: o, now: now + 2 * 60_000, bookingId: g, step: "tv_welcome" });
  assert.deepEqual(await liveRooms(q, now + 2 * 60_000), [b], "before the fix: the old room's «no TV» was saved over the move — an hour's wait");
});

test("27th review LOW-2: staff confirming the welcome by hand while a run is evaluating it — the confirmation stands", async () => {
  const db = await freshDb();
  const q = db.query;
  const { g } = await seed(q);
  const pool = { query: q }, now = Date.now();
  await q(`UPDATE tv_screens SET last_seen_at=$1`, [now + 10 * 60_000]);
  await runJourney({ pool, owner: o, now, bookingId: g, force: true, step: "tv_welcome" });
  const id = Number((await q(`SELECT id FROM journey_actions WHERE booking_id=$1 AND step='tv_welcome'`, [g])).rows[0].id);
  const racing = racingPool(q, savingWelcome, () => confirmJourneyStep({ pool, owner: o, actionId: id, userId: 1, userName: "Reception", note: "", now: now + 60_000 }));
  await runJourney({ pool: racing, owner: o, now: now + 60_000, bookingId: g, force: true, step: "tv_welcome" });
  assert.ok(racing.fired());
  assert.equal((await q(`SELECT status FROM journey_actions WHERE id=$1`, [id])).rows[0].status, "succeeded", "before the fix: the run overwrote the confirmation");
});

test("27th review NIT-1: a send stopped by a check-out reads true and does not loop", async () => {
  const db = await freshDb();
  const q = db.query;
  const { a, g } = await seed(q);
  const pool = { query: q }, now = Date.now();
  await q(`UPDATE tv_screens SET last_seen_at=$1`, [now + 10 * 60_000]);
  const racing = racingPool(q, (sql) => sql === "BEGIN", async () => { await q(`UPDATE bookings SET status='checked_out' WHERE id=$1`, [g]); await vacateRoom(db.c, o, a, g, now); });
  await runJourney({ pool: racing, owner: o, now, bookingId: g, force: true, step: "tv_welcome" });
  assert.ok(racing.fired());
  assert.match(String((await q(`SELECT detail FROM journey_actions WHERE booking_id=$1 AND step='tv_welcome'`, [g])).rows[0].detail), /δεν είναι πια σε αυτό το δωμάτιο/);
  const r = await runJourney({ pool, owner: o, now: now + 60_000, bookingId: g, step: "tv_welcome" });
  assert.equal(r.bookings, 0, "a checked-out stay is no longer run");
  assert.equal(Number((await q(`SELECT count(*)::int n FROM tv_messages`)).rows[0].n), 0);
});

test("28th review LOW-1: a second move (A→B→C, the first two rooms without TV) while a run evaluates B — C is welcomed on the next run", async () => {
  const db = await freshDb();
  const q = db.query;
  const { a, b, g } = await seed(q);
  const cRoom = Number((await q(`INSERT INTO rooms(owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,'103','qa',2,1,10000,'clean') RETURNING id`, [o])).rows[0].id);
  const pool = { query: q }, now = Date.now();
  await q(`DELETE FROM tv_screens`);
  await q(`INSERT INTO tv_screens(owner_id,room_id,token,created_at,active,last_seen_at) VALUES($1,$2,'tok-103-abcdefghijklmnop',1,1,$3)`, [o, cRoom, now + 10 * 60_000]);
  await runJourney({ pool, owner: o, now, bookingId: g, force: true, step: "tv_welcome" });
  await q(`UPDATE bookings SET room_id=$2 WHERE id=$1`, [g, b]);
  await vacateRoom(db.c, o, a, g, now + 30_000);
  const racing = racingPool(q, savingWelcome, async () => { await q(`UPDATE bookings SET room_id=$2 WHERE id=$1`, [g, cRoom]); await vacateRoom(db.c, o, b, g, now + 60_000); });
  await runJourney({ pool: racing, owner: o, now: now + 60_000, bookingId: g, step: "tv_welcome" });
  assert.ok(racing.fired());
  await runJourney({ pool, owner: o, now: now + 2 * 60_000, bookingId: g, step: "tv_welcome" });
  assert.deepEqual(await liveRooms(q, now + 2 * 60_000), [cRoom], "before the fix: room B's «no TV» was saved over the second move — an hour's wait");
});

/** «Επανάληψη»'s first read of the step: a hook `after` it runs between staff pressing it and the retry acting. */
const retryRead = (sql: string) => /SELECT booking_id,step,status,confirmed_by,result_json FROM journey_actions/.test(sql);
/** The harness DB with a hook run once before (or `after`) the first statement `when` matches — on pool.query and on a transaction's client alike. */
const hookedDb = (db: Awaited<ReturnType<typeof freshDb>>, when: (sql: string) => boolean, hook: () => Promise<unknown>, after = false) => {
  let fired = false;
  const query = async (sql: string, params?: unknown[]) => {
    const hit = !fired && when(sql);
    if (hit) fired = true;
    if (hit && !after) await hook();
    const r = await db.query(sql, params as never);
    if (hit && after) await hook();
    return r;
  };
  const pool = { query, connect: async () => { const c = await db.pool.connect(); return { query, release: c.release }; } };
  const tx = (work: (c: { query: typeof query }) => Promise<unknown>) => db.tx((c: unknown) => work({ ...(c as object), query }) as never);
  return { db: { ...db, pool, tx } as typeof db, fired: () => fired };
};

/** A guest moved by an OTA change (no vacateRoom: the welcome is not re-armed) after a welcome that failed in room A. */
async function failedThenOtaMove(q: Q, a: number, b: number, g: number) {
  const pool = { query: q }, day = (t: number) => { while (quietHour(t) || quietHour(t + 40 * 60_000)) t -= 30 * 60_000; return t; };
  const t0 = day(Date.now() - 3 * H);
  await q(`UPDATE tv_screens SET last_seen_at=$2 WHERE room_id=$1`, [a, t0 - H]);
  await runJourney({ pool, owner: o, now: t0, bookingId: g, force: true, step: "tv_welcome" });
  await runJourney({ pool, owner: o, now: t0 + 40 * 60_000, bookingId: g, force: true, step: "tv_welcome" });
  const row = (await q(`SELECT id,status,alerted_at FROM journey_actions WHERE booking_id=$1 AND step='tv_welcome'`, [g])).rows[0];
  assert.equal(row.status, "failed");
  assert.ok(row.alerted_at);
  await q(`UPDATE bookings SET room_id=$2 WHERE id=$1`, [g, b]);
  await q(`UPDATE tv_screens SET last_seen_at=$2 WHERE room_id=$1`, [b, Date.now() + 10 * 60_000]);
  return { id: Number(row.id), t: t0 + 60 * 60_000 };
}

test("28th review LOW-2: «Επανάληψη» racing a run that just sent the welcome to the new room leaves ONE welcome on the TV", async () => {
  const db = await freshDb();
  const q = db.query;
  const { a, b, g } = await seed(q);
  const { id } = await failedThenOtaMove(q, a, b, g);
  harness.db = db;
  const h = hookedDb(db, retryRead, async () => { await runJourney({ pool: { query: q }, owner: o, bookingId: g, force: true, step: "tv_welcome" }); }, true);
  harness.db = h.db;
  const fired = h.fired;
  const { retryJourney } = loadModule("lib/journey.ts");
  await retryJourney(o, id, 1);
  assert.ok(fired());
  assert.equal((await liveRooms(q, Date.now())).filter((r) => r === b).length, 1, "before the fix: two welcomes on room B's TV");
});

test("28th review NIT-2: «Επανάληψη» (real code) replaces the unseen failed welcome with one new welcome", async () => {
  const db = await freshDb();
  const q = db.query;
  const { a, b, g } = await seed(q);
  const { id } = await failedThenOtaMove(q, a, b, g);
  harness.db = db;
  const { retryJourney } = loadModule("lib/journey.ts");
  await retryJourney(o, id, 1);
  assert.deepEqual(await liveRooms(q, Date.now()), [b]);
  assert.equal((await q(`SELECT alerted_at FROM journey_actions WHERE id=$1`, [id])).rows[0].alerted_at, null, "a new failure alerts again");
});

test("28th review LOW-3: «Έλεγχος τώρα» leaves a welcome staff confirmed by hand alone, even after a move", async () => {
  const db = await freshDb();
  const q = db.query;
  const { a, b, g } = await seed(q);
  const pool = { query: q }, now = Date.now();
  await q(`UPDATE tv_screens SET last_seen_at=$1`, [now + 10 * 60_000]);
  await runJourney({ pool, owner: o, now, bookingId: g, force: true, step: "tv_welcome" });
  const id = Number((await q(`SELECT id FROM journey_actions WHERE booking_id=$1 AND step='tv_welcome'`, [g])).rows[0].id);
  await confirmJourneyStep({ pool, owner: o, actionId: id, userId: 1, userName: "Reception", note: "", now: now + 30_000 });
  await q(`UPDATE bookings SET room_id=$2 WHERE id=$1`, [g, b]);
  await vacateRoom(db.c, o, a, g, now + 60_000);
  await runJourney({ pool, owner: o, now: now + 2 * 60_000, force: true }); // what «Έλεγχος τώρα» runs
  assert.equal((await q(`SELECT status FROM journey_actions WHERE id=$1`, [id])).rows[0].status, "succeeded");
  assert.equal(Number((await q(`SELECT count(*)::int n FROM tv_messages`)).rows[0].n), 1, "before the fix: sent again over the confirmation");
});

test("28th review NIT-1: a run that read an older version does not clear the alert stamp of a newer one", async () => {
  const db = await freshDb();
  const q = db.query;
  const { a, b, g } = await seed(q);
  const { id, t } = await failedThenOtaMove(q, a, b, g);
  const racing = racingPool(q, (sql) => /SET alerted_at=NULL WHERE id=/.test(sql), () => q(`UPDATE journey_actions SET updated_at=updated_at+1 WHERE id=$1`, [id]));
  await runJourney({ pool: racing, owner: o, now: t, bookingId: g, force: true, step: "tv_welcome" });
  assert.ok(racing.fired());
  assert.ok((await q(`SELECT alerted_at FROM journey_actions WHERE id=$1`, [id])).rows[0].alerted_at, "before the fix: cleared");
});

test("29th review LOW-1: «Επανάληψη» still works when a run only re-saved the same failed state meanwhile", async () => {
  const db = await freshDb();
  const q = db.query;
  const { a, b, g } = await seed(q);
  const { id } = await failedThenOtaMove(q, a, b, g);
  const h = hookedDb(db, retryRead, async () => { await q(`UPDATE journey_actions SET updated_at=updated_at+1 WHERE id=$1`, [id]); }, true);
  harness.db = h.db;
  const fired = h.fired;
  const { retryJourney } = loadModule("lib/journey.ts");
  await retryJourney(o, id, 1);
  assert.ok(fired());
  assert.equal(Number((await q(`SELECT count(*)::int n FROM tv_messages`)).rows[0].n), 2, "before the fix: the retry did nothing");
  assert.deepEqual(await liveRooms(q, Date.now()), [b]);
});

test("29th review LOW-2: a welcome re-sent after an OTA move (no re-arm) takes the old room's unseen copy away", async () => {
  const db = await freshDb();
  const q = db.query;
  const { a, b, g } = await seed(q);
  const { t } = await failedThenOtaMove(q, a, b, g);
  await runJourney({ pool: { query: q }, owner: o, now: t, bookingId: g, force: true, step: "tv_welcome" });
  assert.deepEqual(await liveRooms(q, t), [b], "before the fix: «Welcome, John» still live on room A's TV for the next guest");
});

test("29th review LOW-2: «Επανάληψη» losing to a run that re-sent meanwhile still takes the old room's copy away", async () => {
  const db = await freshDb();
  const q = db.query;
  const { a, b, g } = await seed(q);
  const { id } = await failedThenOtaMove(q, a, b, g);
  // the run that re-sends meanwhile is the pre-fix one: it leaves room A's copy live
  await q(`UPDATE tv_message_rooms SET expires_at=$1`, [Date.now() + 10 * H]);
  const h = hookedDb(db, retryRead, async () => {
    await runJourney({ pool: { query: q }, owner: o, bookingId: g, force: true, step: "tv_welcome" });
    await q(`UPDATE tv_message_rooms SET expires_at=$2 WHERE room_id=$1`, [a, Date.now() + 10 * H]);
  }, true);
  harness.db = h.db;
  const fired = h.fired;
  const { retryJourney } = loadModule("lib/journey.ts");
  await retryJourney(o, id, 1);
  assert.ok(fired());
  assert.deepEqual(await liveRooms(q, Date.now()), [b], "before the fix: room A's copy stayed live");
});

test("29th review LOW-3: a welcome the guest SAW stays succeeded after a move, even with «Έλεγχος τώρα»", async () => {
  const db = await freshDb();
  const q = db.query;
  const { a, b, g } = await seed(q);
  const pool = { query: q }, now = Date.now();
  await q(`UPDATE tv_screens SET last_seen_at=$1`, [now + 10 * 60_000]);
  await runJourney({ pool, owner: o, now, bookingId: g, force: true, step: "tv_welcome" });
  await q(`UPDATE tv_message_rooms SET seen_at=$1`, [now + 60_000]);
  await runJourney({ pool, owner: o, now: now + 2 * 60_000, bookingId: g, force: true, step: "tv_welcome" });
  assert.equal((await q(`SELECT status FROM journey_actions WHERE booking_id=$1 AND step='tv_welcome'`, [g])).rows[0].status, "succeeded");
  await q(`UPDATE bookings SET room_id=$2 WHERE id=$1`, [g, b]);
  await vacateRoom(db.c, o, a, g, now + 3 * 60_000);
  await runJourney({ pool, owner: o, now: now + 4 * 60_000, force: true });
  assert.equal((await q(`SELECT status FROM journey_actions WHERE booking_id=$1 AND step='tv_welcome'`, [g])).rows[0].status, "succeeded", "before the fix: back to pending");
  assert.equal(Number((await q(`SELECT count(*)::int n FROM tv_messages`)).rows[0].n), 1);
});

test("30th review MED-1: «Επανάληψη» on a welcome the guest has already SEEN puts no second welcome on the TV", async () => {
  const db = await freshDb();
  const q = db.query;
  const { a, b, g } = await seed(q);
  const { id } = await failedThenOtaMove(q, a, b, g);
  await q(`UPDATE tv_message_rooms SET seen_at=$1`, [Date.now() - 60_000]);
  harness.db = db;
  const { retryJourney } = loadModule("lib/journey.ts");
  await retryJourney(o, id, 1);
  assert.equal(Number((await q(`SELECT count(*)::int n FROM tv_messages`)).rows[0].n), 1, "before the fix: a second welcome was sent");
});

test("30th review MED-2: a checked-in guest moved by an OTA change leaves the old room cleaned and its welcome gone (new room without TV)", async () => {
  const db = await freshDb();
  const q = db.query;
  const { a, b, g } = await seed(q);
  const pool = { query: q }, now = Date.now();
  await q(`UPDATE tv_screens SET last_seen_at=$1`, [now + 10 * 60_000]);
  await runJourney({ pool, owner: o, now, bookingId: g, force: true, step: "tv_welcome" });
  assert.deepEqual(await liveRooms(q, now), [a]);
  await q(`DELETE FROM tv_screens WHERE room_id=$1`, [b]);
  const { applyOtaStayChange } = await import("../scripts/ota-modify-core.mjs");
  const booking = (await q(`SELECT * FROM bookings WHERE id=$1`, [g])).rows[0];
  const rev = { revisionId: "rev-30", channel: "booking.com", paymentCollect: "ota", guestName: "John Smith", guestEmail: null, guestPhone: "", notes: "" };
  await applyOtaStayChange(db.c, { owner: o, booking, room: { totalCents: 1, nights: null }, rev, stay: { roomId: b, checkIn: String(booking.check_in), checkOut: String(booking.check_out), adults: 2, children: 0, roomType: "qa" }, now: now + 60_000 });
  await runJourney({ pool, owner: o, now: now + 2 * 60_000, bookingId: g, step: "tv_welcome" });
  assert.deepEqual(await liveRooms(q, now + 2 * 60_000), [], "before the fix: «Welcome, John» stayed on room A's TV for the next guest");
  assert.equal((await q(`SELECT operational_status FROM rooms WHERE id=$1`, [a])).rows[0].operational_status, "dirty", "before the fix: the room left behind stayed «clean»");
});

test("30th review MED-2: an OTA change that keeps the guest in the same room touches nothing", async () => {
  const db = await freshDb();
  const q = db.query;
  const { a, g } = await seed(q);
  const { applyOtaStayChange } = await import("../scripts/ota-modify-core.mjs");
  const booking = (await q(`SELECT * FROM bookings WHERE id=$1`, [g])).rows[0];
  const rev = { revisionId: "rev-31", channel: "booking.com", paymentCollect: "ota", guestName: "John Smith", guestEmail: null, guestPhone: "", notes: "" };
  await applyOtaStayChange(db.c, { owner: o, booking, room: { totalCents: 1, nights: null }, rev, stay: { roomId: a, checkIn: String(booking.check_in), checkOut: String(booking.check_out), adults: 2, children: 0, roomType: "qa" }, now: Date.now() });
  assert.equal((await q(`SELECT operational_status FROM rooms WHERE id=$1`, [a])).rows[0].operational_status, "clean");
  assert.equal(Number((await q(`SELECT count(*)::int n FROM housekeeping_tasks`)).rows[0].n), 0);
});

test("30th review LOW-1: a view of the old room's copy AFTER the guest left it (the next guest's) does not count as theirs", async () => {
  const db = await freshDb();
  const q = db.query;
  const { a, b, g } = await seed(q);
  const pool = { query: q }, now = Date.now();
  await q(`UPDATE tv_screens SET last_seen_at=$1`, [now + 10 * 60_000]);
  await runJourney({ pool, owner: o, now, bookingId: g, force: true, step: "tv_welcome" });
  // moved without passing through vacateRoom (as an OTA change did before the 30th review); the next guest of room A sees it
  await q(`UPDATE bookings SET room_id=$2,room_assigned_at=$3 WHERE id=$1`, [g, b, now + 60_000]);
  await q(`UPDATE tv_message_rooms SET seen_at=$1 WHERE room_id=$2`, [now + 90_000, a]);
  await runJourney({ pool, owner: o, now: now + 2 * 60_000, bookingId: g, force: true, step: "tv_welcome" });
  assert.equal(Number((await q(`SELECT count(*)::int n FROM tv_message_rooms WHERE room_id=$1`, [b])).rows[0].n), 1, "before the fix: taken as seen — no welcome in room B");
  assert.notEqual((await q(`SELECT status FROM journey_actions WHERE booking_id=$1 AND step='tv_welcome'`, [g])).rows[0].status, "succeeded");
});

test("30th review LOW-1: a view of the old room's copy BEFORE the move is the guest's — no second welcome", async () => {
  const db = await freshDb();
  const q = db.query;
  const { a, b, g } = await seed(q);
  const pool = { query: q }, now = Date.now();
  await q(`UPDATE tv_screens SET last_seen_at=$1`, [now + 10 * 60_000]);
  await runJourney({ pool, owner: o, now, bookingId: g, force: true, step: "tv_welcome" });
  await q(`UPDATE tv_message_rooms SET seen_at=$1 WHERE room_id=$2`, [now + 30_000, a]);
  await q(`UPDATE bookings SET room_id=$2,room_assigned_at=$3 WHERE id=$1`, [g, b, now + 60_000]);
  await runJourney({ pool, owner: o, now: now + 2 * 60_000, bookingId: g, force: true, step: "tv_welcome" });
  assert.equal(Number((await q(`SELECT count(*)::int n FROM tv_messages`)).rows[0].n), 1);
  assert.equal((await q(`SELECT status FROM journey_actions WHERE booking_id=$1 AND step='tv_welcome'`, [g])).rows[0].status, "succeeded");
});

test("30th review LOW-2: a re-send that loses its compare-and-swap leaves the old room's copy as it was (nothing stranded)", async () => {
  const db = await freshDb();
  const q = db.query;
  const { a, b, g } = await seed(q);
  const { id, t } = await failedThenOtaMove(q, a, b, g);
  await q(`UPDATE tv_message_rooms SET expires_at=$1`, [t + 10 * H]);
  const racing = racingPool(q, (sql) => /INSERT INTO tv_messages/.test(sql), () => q(`UPDATE journey_actions SET updated_at=updated_at+1 WHERE id=$1`, [id]));
  await runJourney({ pool: racing, owner: o, now: t, bookingId: g, force: true, step: "tv_welcome" });
  assert.ok(racing.fired());
  assert.equal(Number((await q(`SELECT count(*)::int n FROM tv_messages`)).rows[0].n), 1, "the losing send rolled back");
  assert.deepEqual(await liveRooms(q, t), [a], "before the fix: room A's copy was expired with no new welcome sent");
  // (PGlite has one connection, so the racing write above rolls back with the send; on PostgreSQL it stays and the
  // run's save is skipped — either way room A's copy is expired only together with a welcome that really went out)
});

test("30th review LOW-3: «Επανάληψη» does not undo a confirmation staff made after pressing it", async () => {
  const db = await freshDb();
  const q = db.query;
  const { a, b, g } = await seed(q);
  const { id } = await failedThenOtaMove(q, a, b, g);
  const h = hookedDb(db, retryRead, async () => { await confirmJourneyStep({ pool: { query: q }, owner: o, actionId: id, userId: 2, userName: "Reception", note: "seen in person" }); }, true);
  harness.db = h.db;
  const fired = h.fired;
  const { retryJourney } = loadModule("lib/journey.ts");
  await retryJourney(o, id, 1);
  assert.ok(fired());
  assert.equal((await q(`SELECT status FROM journey_actions WHERE id=$1`, [id])).rows[0].status, "succeeded", "before the fix: re-run over the confirmation");
  assert.equal(Number((await q(`SELECT count(*)::int n FROM tv_messages`)).rows[0].n), 1);
});

test("31st review LOW-A: «Επανάληψη» pressed on a page loaded before a colleague confirmed the step keeps the confirmation", async () => {
  const db = await freshDb();
  const q = db.query;
  const { a, b, g } = await seed(q);
  const { id } = await failedThenOtaMove(q, a, b, g);
  await confirmJourneyStep({ pool: { query: q }, owner: o, actionId: id, userId: 2, userName: "Reception", note: "seen in person" });
  harness.db = db;
  const { retryJourney } = loadModule("lib/journey.ts");
  await retryJourney(o, id, 1);
  assert.equal((await q(`SELECT status FROM journey_actions WHERE id=$1`, [id])).rows[0].status, "succeeded", "before the fix: re-run over the confirmation");
  assert.equal(Number((await q(`SELECT count(*)::int n FROM tv_messages`)).rows[0].n), 1);
});

test("32nd review LOW-1: a run's save never overwrites a step staff confirmed by hand meanwhile (any step, not only the welcome)", async () => {
  const db = await freshDb();
  const q = db.query;
  const { b } = await seed(q);
  const pool = { query: q }, now = Date.now();
  // an arrival today whose room is out of order: «Housekeeping · room ready» fails
  await q(`UPDATE rooms SET operational_status='out_of_order' WHERE id=$1`, [b]);
  const g = Number((await q(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at) VALUES($1,'A','Maria P',$2,$3,'confirmed',$4,1,0,1) RETURNING id`,
    [o, athens(now), athens(now + 48 * H), b])).rows[0].id);
  await runJourney({ pool, owner: o, now, bookingId: g, force: true, step: "hk_ready" });
  const row = (await q(`SELECT id,status FROM journey_actions WHERE booking_id=$1 AND step='hk_ready'`, [g])).rows[0];
  assert.notEqual(row.status, "succeeded", "the room is not ready: the step is not done");
  const racing = racingPool(q, (sql, p) => /INSERT INTO journey_actions/.test(sql) && p?.[2] === "hk_ready",
    () => confirmJourneyStep({ pool, owner: o, actionId: Number(row.id), userId: 2, userName: "Reception", note: "checked in person", now: now + 30_000 }));
  await runJourney({ pool: racing, owner: o, now: now + 60_000, bookingId: g, force: true, step: "hk_ready" });
  assert.ok(racing.fired());
  assert.equal((await q(`SELECT status FROM journey_actions WHERE id=$1`, [row.id])).rows[0].status, "succeeded", "before the fix: the run saved «not ready» over the confirmation");
});

async function instructionsStep(q: Q, g: number, status: string, confirmedBy: number | null, event = "checkin") {
  const now = Date.now();
  await q(`INSERT INTO message_deliveries(owner_id,booking_id,event_key,channel,scheduled_at,status,attempts,last_error,created_at,updated_at) VALUES($1,$2,$4,'email',$3,'failed',3,'bounced',$3,$3)`, [o, g, now - H, event]);
  return Number((await q(`INSERT INTO journey_actions(owner_id,booking_id,step,status,detail,result_json,attempts,next_check_at,created_at,updated_at,confirmed_by,confirmed_at)
    VALUES($1,$2,'msg_instructions',$3,'','{}',1,$4,$5,$5,$6,$7) RETURNING id`, [o, g, status, now + 365 * 86_400_000, now - H, confirmedBy, confirmedBy ? now - 60_000 : null])).rows[0].id);
}
const deliveryStatus = async (q: Q, g: number) => String((await q(`SELECT status FROM message_deliveries WHERE booking_id=$1`, [g])).rows[0].status);

test("32nd review LOW-2/NIT-3: «Επανάληψη» on arrival instructions confirmed by hand re-sends nothing and says so", async () => {
  const db = await freshDb();
  const q = db.query;
  const { g } = await seed(q);
  const id = await instructionsStep(q, g, "succeeded", 2);
  harness.db = db;
  const { retryJourney } = loadModule("lib/journey.ts");
  const info = await retryJourney(o, id, 1) as { confirmed?: boolean };
  assert.equal(await deliveryStatus(q, g), "failed", "before the fix: the instructions were queued to the guest again");
  assert.equal(info.confirmed, true, "the page is told nothing was done");
});

test("32nd review LOW-2: … also when a colleague confirms it while «Επανάληψη» is running", async () => {
  const db = await freshDb();
  const q = db.query;
  const { g } = await seed(q);
  const id = await instructionsStep(q, g, "failed", null);
  // (33rd review LOW-1: the confirmation lands after «Επανάληψη» read the step — its locked re-read sees it)
  const h = hookedDb(db, retryRead, () => confirmJourneyStep({ pool: { query: q }, owner: o, actionId: id, userId: 2, userName: "Reception", note: "phoned the guest" }), true);
  harness.db = h.db;
  const { retryJourney } = loadModule("lib/journey.ts");
  await retryJourney(o, id, 1);
  assert.ok(h.fired());
  assert.equal(await deliveryStatus(q, g), "failed", "before the fix: queued again over the confirmation"); // (the online check-in invitation: not stopped by the confirmation — 35th review L2)
  assert.equal((await q(`SELECT status FROM journey_actions WHERE id=$1`, [id])).rows[0].status, "succeeded");
});

/** A statement of the message cron, as it runs (its one shared fragment filled in). */
const cronSql = (re: RegExp) => re.exec(readFileSync("scripts/run-message-automations.mjs", "utf8"))?.[1]?.replaceAll('${confirmedArrivalSql("d")}', confirmedArrivalSql("d"));

/** An arrival tomorrow with an email whose instructions failed to send — the journey's «retry» step is due. */
async function arrivalWithFailedInstructions(q: Q, ref = "A") {
  const now = Date.now();
  const g = Number((await q(`INSERT INTO bookings(owner_id,reference,guest_name,guest_email,check_in,check_out,status,total_cents,balance_cents,created_at) VALUES($1,$2,'Maria P','maria@example.com',$3,$4,'confirmed',1,0,1) RETURNING id`,
    [o, ref, athens(now + 24 * H), athens(now + 72 * H)])).rows[0].id);
  return { g, id: await instructionsStep(q, g, "pending", null, "pre_arrival") };
}

/** 36th review LOW-1: what «confirmed by hand» must and must not cover. X: confirmed (its pre-arrival rows in every
 * state, its check-in invitation). A: succeeded by itself (no one confirmed it). B: confirmed_by set but the step failed.
 * And a row of another hotel carrying X's booking number. Returns a reader of «label:status» for each row. */
async function confirmedMatrix(q: Q) {
  const ins = (owner: string, g: number, event: string, channel: string, status: string, at = Date.now() - 2 * H) =>
    q(`INSERT INTO message_deliveries(owner_id,booking_id,event_key,channel,scheduled_at,status,attempts,last_error,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,1,'x',$5,$5)`, [owner, g, event, channel, at, status]);
  const x = await arrivalWithFailedInstructions(q, "X"), a = await arrivalWithFailedInstructions(q, "A"), b = await arrivalWithFailedInstructions(q, "B");
  await q(`UPDATE journey_actions SET status='succeeded',confirmed_by=2,confirmed_at=1 WHERE id=$1`, [x.id]);
  await q(`UPDATE journey_actions SET status='succeeded' WHERE id=$1`, [a.id]);
  await q(`UPDATE journey_actions SET status='failed',confirmed_by=2,confirmed_at=1 WHERE id=$1`, [b.id]);
  await ins(o, x.g, "pre_arrival", "whatsapp", "pending");
  await ins(o, x.g, "pre_arrival", "sms", "processing");
  await ins(o, x.g, "pre_arrival", "viber", "uncertain");
  await ins(o, x.g, "checkin", "email", "pending");
  await ins("another-hotel", x.g, "pre_arrival", "email", "pending");
  const name: Record<number, string> = { [x.g]: "X", [a.g]: "A", [b.g]: "B" };
  return {
    x, a, b,
    rows: async () => (await q(`SELECT owner_id,booking_id,event_key,channel,status FROM message_deliveries`)).rows
      .map((r) => `${r.owner_id === o ? name[Number(r.booking_id)] : "other"}:${r.event_key}/${r.channel}:${r.status}`).sort(),
  };
}
const MATRIX_BEFORE = ["X:checkin/email:pending", "X:pre_arrival/email:failed", "X:pre_arrival/sms:processing", "X:pre_arrival/viber:uncertain", "X:pre_arrival/whatsapp:pending", "A:pre_arrival/email:failed", "B:pre_arrival/email:failed", "other:pre_arrival/email:pending"].sort();

test("33rd review LOW-1: a run re-queues no message when staff confirm the step by hand while it runs", async () => {
  const db = await freshDb();
  const q = db.query;
  await seed(q);
  await q(`INSERT INTO message_automation_settings(owner_id,enabled,events_json,updated_at) VALUES($1,1,'{"pre_arrival":true,"checkin":true}',1) ON CONFLICT (owner_id) DO UPDATE SET enabled=1,events_json=EXCLUDED.events_json`, [o]); // (63rd/65th review: automation on — with a message switched off no resend is queued)
  const { g, id } = await arrivalWithFailedInstructions(q);
  const confirm = () => confirmJourneyStep({ pool: { query: q }, owner: o, actionId: id, userId: 2, userName: "Reception", note: "phoned the guest" });
  // the confirmation lands after the run read the step — just before its action's transaction (PGlite has one connection:
  // it must commit before that transaction starts; the old code had no transaction: then just before the re-queue)
  const racing = racingPool(q, (sql) => sql === "BEGIN" || /UPDATE message_deliveries/.test(sql), confirm);
  const r = await runJourney({ pool: racing, owner: o, bookingId: g, force: true, step: "msg_instructions" }) as { confirmed?: boolean };
  assert.ok(racing.fired());
  assert.equal(await deliveryStatus(q, g), "skipped", "before the fix: the instructions were queued to the guest again over the confirmation"); // (stopped by the confirmation since the 34th review)
  assert.equal((await q(`SELECT status FROM journey_actions WHERE id=$1`, [id])).rows[0].status, "succeeded");
  assert.equal(r.confirmed, true, "«Επανάληψη» is told nothing was done");
});

test("33rd review LOW-1 (guard): an unconfirmed failed message is still re-queued by the run", async () => {
  const db = await freshDb();
  const q = db.query;
  await seed(q);
  await q(`INSERT INTO message_automation_settings(owner_id,enabled,events_json,updated_at) VALUES($1,1,'{"pre_arrival":true,"checkin":true}',1) ON CONFLICT (owner_id) DO UPDATE SET enabled=1,events_json=EXCLUDED.events_json`, [o]); // (63rd/65th review: automation on — with a message switched off no resend is queued)
  const { g } = await arrivalWithFailedInstructions(q);
  await runJourney({ pool: { query: q }, owner: o, bookingId: g, force: true, step: "msg_instructions" });
  assert.equal(await deliveryStatus(q, g), "pending");
});

test("33rd/35th review: «retry failed messages» (all, or one by id) never re-queues the pre-arrival message of a stay confirmed by hand", async () => {
  const db = await freshDb();
  const q = db.query;
  await seed(q);
  const x = await arrivalWithFailedInstructions(q, "X"), y = await arrivalWithFailedInstructions(q, "Y");
  // (confirmed before the 34th review: its messages were left failed — since then the confirmation stops them itself)
  await q(`UPDATE journey_actions SET status='succeeded',confirmed_by=2,confirmed_at=1 WHERE id=$1`, [x.id]);
  harness.db = db;
  const { retryFailedMessages } = loadModule("lib/journey.ts");
  assert.equal(await retryFailedMessages(o), 1);
  assert.equal(await deliveryStatus(q, x.g), "failed", "before the fix: the confirmed guest got the instructions again");
  assert.equal(await deliveryStatus(q, y.g), "pending");
  const dx = Number((await q(`SELECT id FROM message_deliveries WHERE booking_id=$1`, [x.g])).rows[0].id);
  assert.equal(await retryFailedMessages(o, dx), 0, "by id neither (35th review M1: it would only wait for ever — the cron never sends it)");
  assert.equal(await deliveryStatus(q, x.g), "failed");
});

test("33rd review NIT-1: a single step asked for that is confirmed by hand is reported as such (not «retried»)", async () => {
  const db = await freshDb();
  const q = db.query;
  const { a, b, g } = await seed(q);
  const { id } = await failedThenOtaMove(q, a, b, g);
  await confirmJourneyStep({ pool: { query: q }, owner: o, actionId: id, userId: 2, userName: "Reception", note: "seen in person" });
  const r = await runJourney({ pool: { query: q }, owner: o, bookingId: g, force: true, step: "tv_welcome" }) as { confirmed?: boolean };
  assert.equal(r.confirmed, true, "before the fix: no flag — the page said «retried»");
  const all = await runJourney({ pool: { query: q }, owner: o, force: true }) as { confirmed?: boolean };
  assert.equal(all.confirmed, undefined, "«Έλεγχος τώρα» of everything is not one confirmed step");
});

test("33rd review NIT-2: «Επανάληψη» on a welcome confirmed by hand still takes its unseen copy off the room the guest left", async () => {
  const db = await freshDb();
  const q = db.query;
  const { a, b, g } = await seed(q);
  const { id } = await failedThenOtaMove(q, a, b, g);
  await confirmJourneyStep({ pool: { query: q }, owner: o, actionId: id, userId: 2, userName: "Reception", note: "seen in person" });
  assert.deepEqual(await liveRooms(q, Date.now()), [a], "the copy in the old room is live");
  harness.db = db;
  const { retryJourney } = loadModule("lib/journey.ts");
  const info = await retryJourney(o, id, 1) as { confirmed?: boolean };
  assert.equal(info.confirmed, true);
  assert.deepEqual(await liveRooms(q, Date.now()), [], "before the fix: the old room kept the confirmed guest's welcome");
  assert.equal(Number((await q(`SELECT count(*)::int n FROM tv_messages`)).rows[0].n), 1, "nothing new sent");
});

test("34th review MED-1: confirming the arrival instructions by hand stops their failed / waiting messages — the cron never sends them after", async () => {
  const db = await freshDb();
  const q = db.query;
  await seed(q);
  const { g, id } = await arrivalWithFailedInstructions(q);
  for (const [event, channel, status] of [["pre_arrival", "whatsapp", "pending"], ["checkin", "email", "failed"], ["confirmation", "email", "failed"]]) {
    await q(`INSERT INTO message_deliveries(owner_id,booking_id,event_key,channel,scheduled_at,status,attempts,last_error,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,1,'x',$5,$5)`, [o, g, event, channel, Date.now(), status]);
  }
  await confirmJourneyStep({ pool: { query: q }, owner: o, actionId: id, userId: 2, userName: "Reception", note: "phoned the guest" });
  const rows = (await q(`SELECT event_key,channel,status FROM message_deliveries WHERE booking_id=$1 ORDER BY event_key,channel`, [g])).rows.map((r) => `${r.event_key}/${r.channel}:${r.status}`);
  // (35th review L2: the online check-in invitation is not the instructions — it still goes)
  assert.deepEqual(rows, ["checkin/email:failed", "confirmation/email:failed", "pre_arrival/email:skipped", "pre_arrival/whatsapp:skipped"], "before the fix: the cron would still send the instructions (failed, attempts < 5) after the confirmation");
});

test("34th review MED-1: the message cron does not pick the arrival messages of a stay confirmed by hand (confirmations from before this release)", async () => {
  const db = await freshDb();
  const q = db.query;
  await seed(q);
  const claim = cronSql(/const row=await client\.query\(`(SELECT d\.\*[^`]*)`/);
  assert.ok(claim, "the cron's claim query");
  const m = await confirmedMatrix(q); // confirmed, deliveries left as they were
  const now = Date.now(), picked: string[] = [];
  for (let row; (row = (await q(claim, [o, now, now])).rows[0]); picked.push(`${row.booking_id}/${row.event_key}/${row.channel}`)) await q(`UPDATE message_deliveries SET status='sent' WHERE id=$1`, [row.id]);
  // (36th review LOW-1: X's check-in invitation, and the stays not confirmed by hand — A, B — are still sent)
  assert.deepEqual(picked.sort(), [`${m.a.g}/pre_arrival/email`, `${m.b.g}/pre_arrival/email`, `${m.x.g}/checkin/email`].sort(), "before the fix: the confirmed stay's instructions were picked to be sent again");
});

test("34th/35th review: the reliability page's retries (all, or by id) leave the pre-arrival message of a stay confirmed by hand", async () => {
  const db = await freshDb();
  const q = db.query;
  await seed(q);
  const x = await arrivalWithFailedInstructions(q, "X"), y = await arrivalWithFailedInstructions(q, "Y");
  await q(`UPDATE journey_actions SET status='succeeded',confirmed_by=2,confirmed_at=1 WHERE id=$1`, [x.id]);
  assert.equal(await recoverReliability({ pool: { query: q }, owner: o, type: "retry_delivery" }), 1);
  assert.equal(await deliveryStatus(q, x.g), "failed", "before the fix: re-queued over the confirmation");
  assert.equal(await deliveryStatus(q, y.g), "pending");
  const dx = Number((await q(`SELECT id FROM message_deliveries WHERE booking_id=$1`, [x.g])).rows[0].id);
  assert.equal(await recoverReliability({ pool: { query: q }, owner: o, type: "retry_delivery", id: dx }), 0, "by id neither (35th review M1)");
  assert.equal(await deliveryStatus(q, x.g), "failed");
});

test("36th review LOW-2: «resend» of an uncertain message refuses the pre-arrival message of a stay confirmed by hand", async () => {
  const db = await freshDb();
  const q = db.query;
  await seed(q);
  const m = await confirmedMatrix(q);
  const id = (channel: string) => q(`SELECT id FROM message_deliveries WHERE owner_id=$1 AND booking_id=$2 AND channel=$3`, [o, m.x.g, channel]).then((r) => Number(r.rows[0].id));
  assert.equal(await recoverReliability({ pool: { query: q }, owner: o, type: "resend_uncertain", id: await id("viber") }), 0, "before the fix: queued again — after the guest was told another way");
  assert.deepEqual(await m.rows(), MATRIX_BEFORE);
  await q(`UPDATE journey_actions SET confirmed_by=NULL WHERE id=$1`, [m.x.id]); // the same row, no confirmation: resent
  assert.equal(await recoverReliability({ pool: { query: q }, owner: o, type: "resend_uncertain", id: await id("viber") }), 1);
});

test("36th review NIT-4: «retry all» takes failed and stuck messages — not one deliberately waiting (e.g. a card charge with an unknown result)", async () => {
  const db = await freshDb();
  const q = db.query;
  const { g } = await seed(q);
  const now = Date.now();
  for (const [event, at] of [["balance", now + H], ["review", now - H]] as const) // waiting 1h more / stuck an hour
    await q(`INSERT INTO message_deliveries(owner_id,booking_id,event_key,channel,scheduled_at,status,attempts,last_error,created_at,updated_at) VALUES($1,$2,$3,'email',$4,'pending',0,'UNKNOWN_CARD_CHARGE',$4,$4)`, [o, g, event, at]);
  // (37th review LOW-3: and not a message of a stay long over — failed weeks ago, or stuck for days)
  await q(`INSERT INTO message_deliveries(owner_id,booking_id,event_key,channel,scheduled_at,status,attempts,last_error,created_at,updated_at) VALUES($1,$2,'welcome','email',$3,'failed',5,'x',$3,$3),($1,$2,'pre_departure','email',$4,'pending',0,'',$4,$4)`, [o, g, now - 30 * 86_400_000, now - 4 * 86_400_000]);
  await recoverReliability({ pool: { query: q }, owner: o, type: "retry_delivery", now });
  const at = (await q(`SELECT event_key,status,scheduled_at FROM message_deliveries WHERE booking_id=$1 ORDER BY event_key`, [g])).rows.map((r) => `${r.event_key}:${r.status}:${Number(r.scheduled_at) - now}`);
  assert.deepEqual(at, [`balance:pending:${H}`, `pre_departure:pending:${-4 * 86_400_000}`, "review:pending:0", `welcome:failed:${-30 * 86_400_000}`], "before the fix: the deferred message was pulled forward / an old one sent");
});

test("37th review MED: a message that used up its 5 tries is really sent again when staff press «Νέα αποστολή» (any of the three buttons); one stuck is retried by id", async () => {
  const db = await freshDb();
  const q = db.query;
  const { g } = await seed(q);
  const claim = cronSql(/const row=await client\.query\(`(SELECT d\.\*[^`]*)`/)!;
  harness.db = db;
  const { retryFailedMessages } = loadModule("lib/journey.ts");
  const now = Date.now();
  const failed = async (event: string) => Number((await q(`INSERT INTO message_deliveries(owner_id,booking_id,event_key,channel,scheduled_at,status,attempts,last_error,created_at,updated_at) VALUES($1,$2,$3,'email',$4,'failed',5,'x',$4,$4) RETURNING id`, [o, g, event, now - H])).rows[0].id);
  const a = await failed("balance"), b = await failed("review");
  const stuck = Number((await q(`INSERT INTO message_deliveries(owner_id,booking_id,event_key,channel,scheduled_at,status,attempts,last_error,created_at,updated_at) VALUES($1,$2,'welcome','email',$3,'pending',5,'',$3,$3) RETURNING id`, [o, g, now - 21 * 60_000])).rows[0].id);
  assert.equal(await recoverReliability({ pool: { query: q }, owner: o, type: "retry_delivery", id: a }), 1);
  assert.equal(await retryFailedMessages(o, b), 1);
  assert.equal(await recoverReliability({ pool: { query: q }, owner: o, type: "retry_delivery", id: stuck }), 1, "the «stuck» item's button (20+ minutes late)");
  const picked: number[] = [];
  for (let row; (row = (await q(claim, [o, Date.now(), Date.now()])).rows[0]); picked.push(Number(row.id))) await q(`UPDATE message_deliveries SET status='sent' WHERE id=$1`, [row.id]);
  assert.deepEqual(picked.sort((x, y) => x - y), [a, b, stuck].sort((x, y) => x - y), "before the fix: queued, but never picked by the cron (5 tries used)");
});

test("34th review LOW-2: «Επανάληψη» on a failed welcome with no message recorded (or a record that is not JSON) still resets it and re-arms the alert", async () => {
  for (let record of ["{}", "not json", "{bad", '{"messageId":""}', ' {"messageId":null}', '{"messageId":1.5}', '{"messageId":{"a":1}}', '{"messageId":"\\u0000"}', '{"messageId":[OTHER]}', '{"messageId":[[OTHER]]}', '{"messageId":"OTHER.0"}']) { // (35th review L1: a broken record never throws; N2; 36th review NIT-1/2; 37th review LOW-1)
    const db = await freshDb();
    const q = db.query;
    const { g, b } = await seed(q);
    // (37th review LOW-1: another live TV message — one in a room the guest is not in — whose number a broken record
    // only resembles, is left alone)
    const other = Number((await q(`INSERT INTO tv_messages(owner_id,body_json,urgent,created_at) VALUES($1,'{}',0,$2) RETURNING id`, [o, Date.now() - H])).rows[0].id);
    await q(`INSERT INTO tv_message_rooms(message_id,owner_id,room_id,expires_at) VALUES($1,$2,$3,$4)`, [other, o, b, Date.now() + 5 * H]);
    record = record.replace("OTHER", String(other));
    const id = Number((await q(`INSERT INTO journey_actions(owner_id,booking_id,step,status,detail,result_json,attempts,next_check_at,created_at,updated_at,alerted_at) VALUES($1,$2,'tv_welcome','failed','',$3,2,0,1,1,5) RETURNING id`, [o, g, record])).rows[0].id);
    harness.db = db;
    const { retryJourney } = loadModule("lib/journey.ts");
    await retryJourney(o, id, 1);
    const row = (await q(`SELECT alerted_at,result_json FROM journey_actions WHERE id=$1`, [id])).rows[0];
    assert.equal(row.alerted_at, null, `before the fix: the alert stayed stamped (${record})`);
    assert.ok(Number(JSON.parse(String(row.result_json)).messageId) > 0, "a welcome was sent");
    assert.ok(await expiry(q, other, b) > Date.now(), `before the fix: another TV message was taken off room 102 (${record})`);
  }
});

test("34th review LOW-3: the A/C is not started when staff confirm the comfort step by hand while the run is on it", async () => {
  const db = await freshDb();
  const q = db.query;
  const { b } = await seed(q);
  const now = Date.now();
  await q(`INSERT INTO tv_settings(owner_id,settings_json,updated_at) VALUES($1,$2,1)`, [o, JSON.stringify({ checkInTime: "00:00" })]);
  await q(`INSERT INTO tv_power_settings(owner_id,settings_json,updated_at) VALUES($1,$2,1)`, [o, JSON.stringify({ acEnabled: true })]);
  await q(`INSERT INTO room_climate(owner_id,room_id,device_id,temp,read_at,updated_at) VALUES($1,$2,'s1',31.5,$3,$3)`, [o, b, now - 60_000]);
  await q(`INSERT INTO room_ac_devices(owner_id,room_id,device_id,occupied,updated_at) VALUES($1,$2,'ac1',0,1)`, [o, b]);
  const g = Number((await q(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at) VALUES($1,'A','Maria P',$2,$3,'confirmed',$4,1,0,1) RETURNING id`,
    [o, athens(now), athens(now + 48 * H), b])).rows[0].id);
  const id = Number((await q(`INSERT INTO journey_actions(owner_id,booking_id,step,status,detail,result_json,attempts,next_check_at,created_at,updated_at) VALUES($1,$2,'climate_comfort','pending','','{}',1,0,1,1) RETURNING id`, [o, g])).rows[0].id);
  const racing = racingPool(q, (sql) => sql === "BEGIN" || /UPDATE room_ac_devices/.test(sql),
    () => confirmJourneyStep({ pool: { query: q }, owner: o, actionId: id, userId: 2, userName: "Reception", note: "room checked" }));
  await runJourney({ pool: racing, owner: o, now, bookingId: g, force: true, step: "climate_comfort" });
  assert.ok(racing.fired());
  assert.equal((await q(`SELECT override_on FROM room_ac_devices WHERE room_id=$1`, [b])).rows[0].override_on, null, "before the fix: the A/C was started over the confirmation");
  assert.equal((await q(`SELECT status FROM journey_actions WHERE id=$1`, [id])).rows[0].status, "succeeded");
  // (guard: unconfirmed, the A/C is started)
  await q(`UPDATE journey_actions SET status='pending',confirmed_by=NULL WHERE id=$1`, [id]);
  await runJourney({ pool: { query: q }, owner: o, now, bookingId: g, force: true, step: "climate_comfort" });
  assert.equal(Number((await q(`SELECT override_on FROM room_ac_devices WHERE room_id=$1`, [b])).rows[0].override_on), 1);
});

test("35th review M1: each cron run stops the pre-arrival messages of a stay confirmed by hand (re-queued, added later, or failed from before) — none waits for ever", async () => {
  const db = await freshDb();
  const q = db.query;
  await seed(q);
  const sweep = cronSql(/await pool\.query\(`(WITH l AS \(SELECT d\.id FROM message_deliveries d WHERE d\.owner_id=\$1 AND d\.status IN \('pending','failed'\)[^`]*)`/);
  assert.ok(sweep, "the cron's sweep");
  const m = await confirmedMatrix(q); // confirmed before this release; rows added after it
  await q(sweep!, [o, Date.now(), "skipped by test"]);
  // (36th review LOW-1: only X's waiting / failed pre-arrival rows — not one being sent or uncertain, not the check-in
  // invitation, not stays succeeded on their own or with a failed step, not another hotel's row)
  assert.deepEqual(await m.rows(), MATRIX_BEFORE.map((r) => r === "X:pre_arrival/email:failed" || r === "X:pre_arrival/whatsapp:pending" ? r.replace(/:[a-z]+$/, ":skipped") : r).sort());
});

test("35th review M1: the automations page's «retry» of one message refuses the pre-arrival message of a stay confirmed by hand", async () => {
  const db = await freshDb();
  const q = db.query;
  await seed(q);
  const x = await arrivalWithFailedInstructions(q, "X"), y = await arrivalWithFailedInstructions(q, "Y");
  await q(`UPDATE journey_actions SET status='succeeded',confirmed_by=2,confirmed_at=1 WHERE id=$1`, [x.id]);
  harness.db = db; harness.user = ownerUser();
  const route = loadRoute("app/api/pms/automations/route.ts") as { PATCH: (r: Request) => Promise<Response> };
  let last: unknown = null;
  const patch = async (id: number) => { const r = await route.PATCH(new Request(`${ORIGIN}/api/pms/automations`, { method: "PATCH", headers: { "Content-Type": "application/json", Origin: ORIGIN, "Sec-Fetch-Site": "same-origin" }, body: JSON.stringify({ id }) })); last = await r.json(); return r.status; };
  const idOf = async (g: number) => Number((await q(`SELECT id FROM message_deliveries WHERE booking_id=$1`, [g])).rows[0].id);
  const dx = await idOf(x.g);
  assert.equal(await patch(dx), 409);
  assert.deepEqual(last, { ok: false, error: "CONFIRMED_BY_HAND", status: "skipped", stopped: true }, "before the fix: queued — and then never sent");
  // (37th/38th review LOW: in the audit log as what it is — a refused retry, the row stopped — never as a retry)
  const audit = async () => (await q(`SELECT action,entity_name,entity_id FROM audit_logs WHERE owner_id=$1 ORDER BY id`, [o])).rows.map((r) => `${r.action}:${r.entity_name}:${r.entity_id}`);
  assert.deepEqual(await audit(), [`retry_refused_confirmed_by_hand:message_deliveries:${dx}`]);
  const logged = (await q(`SELECT payload_before,payload_after FROM audit_logs WHERE owner_id=$1`, [o])).rows[0];
  assert.match(JSON.stringify(logged.payload_before), /"status":"failed"/, "39th review NIT-3: the state it was stopped from");
  assert.equal(await patch(dx), 409, "again: nothing left to stop");
  assert.deepEqual(last, { ok: false, error: "CONFIRMED_BY_HAND", status: "skipped", stopped: false });
  assert.equal((await audit()).length, 1, "a refusal that changes nothing is not logged");
  assert.equal(await deliveryStatus(q, x.g), "skipped", "36th review LOW-4: said so, and stopped now");
  assert.equal(await patch(999999), 404);
  await q(`UPDATE message_deliveries SET scheduled_at=1 WHERE booking_id=$1`, [y.g]);
  const t0 = Date.now();
  assert.equal(await patch(await idOf(y.g)), 200);
  assert.equal(await deliveryStatus(q, y.g), "pending");
  // (41st review LOW-2: sent now, as every other «retry» — not queued with its old date)
  assert.ok(Number((await q(`SELECT scheduled_at FROM message_deliveries WHERE booking_id=$1`, [y.g])).rows[0].scheduled_at) >= t0, "before the fix: kept its old date");
  assert.equal(await patch(await idOf(y.g)), 409, "39th review NIT-4: no longer failed (queued already) — said so");
  assert.deepEqual(last, { ok: false, error: "NOT_FAILED", status: "pending" });
  // (40th review LOW-3: a waiting row stopped is logged as stopped from «pending»)
  const z = await arrivalWithFailedInstructions(q, "Z");
  await q(`UPDATE journey_actions SET status='succeeded',confirmed_by=2,confirmed_at=1 WHERE id=$1`, [z.id]);
  const dz = await idOf(z.g);
  await q(`UPDATE message_deliveries SET status='pending' WHERE id=$1`, [dz]);
  assert.equal(await patch(dz), 409);
  assert.deepEqual(last, { ok: false, error: "CONFIRMED_BY_HAND", status: "skipped", stopped: true });
  const before = (await q(`SELECT payload_before FROM audit_logs WHERE owner_id=$1 AND entity_name='message_deliveries' AND action='retry_refused_confirmed_by_hand' AND entity_id=$2`, [o, String(dz)])).rows[0];
  assert.match(JSON.stringify(before?.payload_before), /"status":"pending"/);
  // (40th review NIT-3: a request from another site — 403, as on every other page, not «invalid input»)
  const cross = await route.PATCH(new Request(`${ORIGIN}/api/pms/automations`, { method: "PATCH", headers: { "Content-Type": "application/json", Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" }, body: JSON.stringify({ id: dz }) }));
  assert.equal(cross.status, 403);
  assert.equal((await cross.json()).error, "UNTRUSTED_ORIGIN");
  // (40th review NIT-4: the page says what happened to it, by its real state)
  const page = readFileSync("app/pms/automations/automations-manager.tsx", "utf8");
  assert.match(page, /setMessage\(notFailedText\(String\(j\.status/);
  for (const t of ["ήδη στην ουρά", "έχει ήδη σταλεί", "στέλνεται αυτή τη στιγμή", "Δεν είναι γνωστό αν στάλθηκε", "παραλείφθηκε — δεν θα σταλεί"]) assert.ok(page.includes(t), t);
});

test("36th review LOW-4: the failed / stuck message lists leave out the pre-arrival messages of stays confirmed by hand (their retry is refused)", async () => {
  const db = await freshDb();
  const q = db.query;
  await seed(q);
  const m = await confirmedMatrix(q);
  await q(`UPDATE message_deliveries SET scheduled_at=$1 WHERE status='pending'`, [Date.now() - 2 * H]);
  harness.db = db;
  const { automationHealth } = loadModule("lib/journey.ts");
  const failed = (await automationHealth(o)).failedMessages.map((d: { reference: string; event: string }) => `${d.reference}:${d.event}`).sort();
  assert.deepEqual(failed, ["A:pre_arrival", "B:pre_arrival"], "before the fix: X listed, with a retry that is refused");
  const keys = new Set([...JSON.stringify(await checkReliability({ pool: { query: q }, owner: o })).matchAll(/"key":"([a-z]+:\d+)"/g)].map((k) => k[1]));
  const ids = async (g: number, event = "pre_arrival") => (await q(`SELECT id FROM message_deliveries WHERE owner_id=$1 AND booking_id=$2 AND event_key=$3`, [o, g, event])).rows.map((r) => Number(r.id));
  const listed = (id: number) => ["delivery", "stuck", "uncertain"].some((k) => keys.has(`${k}:${id}`));
  const [viber] = (await q(`SELECT id FROM message_deliveries WHERE owner_id=$1 AND booking_id=$2 AND channel='viber'`, [o, m.x.g])).rows.map((r) => Number(r.id));
  const items = JSON.parse(JSON.stringify(await checkReliability({ pool: { query: q }, owner: o }))) as unknown;
  const findKey = (v: unknown, key: string): Record<string, unknown> | null => { if (!v || typeof v !== "object") return null; const r = v as Record<string, unknown>; if (r.key === key) return r; for (const x of Object.values(r)) { const f = findKey(x, key); if (f) return f; } return null; };
  const u = findKey(items, `uncertain:${viber}`);
  // (37th review LOW-4: an uncertain one may have reached the guest — still listed, with «mark as sent» only)
  assert.deepEqual([u?.action, u?.altAction], [undefined, { type: "mark_sent", id: viber }], "uncertain: listed, never «send again» — «mark as sent» as the ✓ choice only (38th review M1)");
  const [sms] = (await q(`SELECT id FROM message_deliveries WHERE owner_id=$1 AND booking_id=$2 AND channel='sms'`, [o, m.x.g])).rows.map((r) => Number(r.id));
  const s = findKey(items, `stuck:${sms}`);
  assert.ok(s, "one being sent: listed (it may go out) — 38th review LOW-2");
  assert.equal(s.action, undefined, "… with no button");
  assert.deepEqual((await ids(m.x.g)).filter((id) => id !== viber && id !== sms).filter(listed), [], "before the fix: X's failed / waiting pre-arrival rows listed, each with a refused retry");
  for (const id of [...await ids(m.a.g), ...await ids(m.x.g, "checkin")]) assert.ok(listed(id), "others still listed");
});

test("38th review M2: a message that used up its 5 tries is really sent again by the journey's «Επανάληψη», by «Δεν το έλαβε — νέα αποστολή» and by the journey's own retry", async () => {
  const db = await freshDb();
  const q = db.query;
  await seed(q);
  await q(`INSERT INTO message_automation_settings(owner_id,enabled,events_json,updated_at) VALUES($1,1,'{"pre_arrival":true,"checkin":true}',1) ON CONFLICT (owner_id) DO UPDATE SET enabled=1,events_json=EXCLUDED.events_json`, [o]); // (65th review MED-2: automation on — «Επανάληψη» queues only messages switched on)
  const claim = cronSql(/const row=await client\.query\(`(SELECT d\.\*[^`]*)`/)!;
  harness.db = db;
  const { retryJourney } = loadModule("lib/journey.ts");
  const x = await arrivalWithFailedInstructions(q, "X");
  await q(`UPDATE message_deliveries SET attempts=5 WHERE booking_id=$1`, [x.g]);
  await q(`UPDATE journey_actions SET status='failed' WHERE id=$1`, [x.id]);
  const y = await arrivalWithFailedInstructions(q, "Y");
  await q(`UPDATE message_deliveries SET status='uncertain',attempts=5 WHERE booking_id=$1`, [y.g]);
  const dy = Number((await q(`SELECT id FROM message_deliveries WHERE booking_id=$1`, [y.g])).rows[0].id);
  // the journey's «Επανάληψη»: the instructions are queued again — and with their tries reset, the cron sends them
  const sent: number[] = [];
  // (39th review: the cron's own backoff, as it runs it)
  const cron = async () => { for (let row; (row = (await q(claim, [o, Date.now(), Date.now() - 15 * 60_000])).rows[0]); sent.push(Number(row.booking_id))) await q(`UPDATE message_deliveries SET status='sent' WHERE id=$1`, [row.id]); };
  await q(`UPDATE message_deliveries SET status='failed',updated_at=$2 WHERE booking_id=$1`, [x.g, Date.now()]);
  await retryJourney(o, x.id, 1);
  assert.deepEqual((await q(`SELECT status,attempts FROM message_deliveries WHERE booking_id=$1`, [x.g])).rows.map((r) => `${r.status}:${r.attempts}`), ["pending:0"], "before the fix: queued with 5 tries used — the cron never picks it");
  assert.equal(await recoverReliability({ pool: { query: q }, owner: o, type: "resend_uncertain", id: dy }), 1);
  await cron();
  assert.deepEqual([...new Set(sent)].sort(), [x.g, y.g].sort(), "before the fix: both waited for ever");
});

test("38th review M2: the journey's own retry of failed arrival messages gives each one more try (bounded), never a silent wait", async () => {
  const src = readFileSync("scripts/journey-worker.mjs", "utf8");
  const db = await freshDb();
  const q = db.query;
  await seed(q);
  const x = await arrivalWithFailedInstructions(q, "X");
  await q(`UPDATE message_deliveries SET attempts=$2 WHERE booking_id=$1`, [x.g, 5]);
  const sql = /await c\.query\(`(WITH l AS \(SELECT id FROM message_deliveries WHERE owner_id=\$1 AND booking_id=\$2 AND event_key IN \('pre_arrival','checkin'\) AND event_key=ANY\(\$5::text\[\]\) AND status='failed'[^`]*)`/.exec(src)?.[1];
  assert.ok(sql, "the worker's retry");
  await q(sql!, [o, x.g, Date.now(), STALE_QUEUE, ["pre_arrival", "checkin"]]);
  assert.deepEqual((await q(`SELECT status,attempts FROM message_deliveries WHERE booking_id=$1`, [x.g])).rows.map((r) => `${r.status}:${r.attempts}`), ["pending:4"], "before the fix: pending with 5 tries — never sent");
});

test("39th review LOW-2: the journey's own retry runs at most twice per stay — then the step fails and reception is told", async () => {
  const db = await freshDb();
  const q = db.query;
  await seed(q);
  await q(`INSERT INTO message_automation_settings(owner_id,enabled,events_json,updated_at) VALUES($1,1,'{"pre_arrival":true,"checkin":true}',1) ON CONFLICT (owner_id) DO UPDATE SET enabled=1,events_json=EXCLUDED.events_json`, [o]); // (63rd review: automation on — with it off a resend is skipped, so no retry)
  const x = await arrivalWithFailedInstructions(q, "X");
  await q(`UPDATE message_deliveries SET attempts=5 WHERE booking_id=$1`, [x.g]);
  let requeued = 0;
  for (let run = 0; run < 4; run++) {
    await runJourney({ pool: { query: q }, owner: o, now: Date.now(), bookingId: x.g, force: true, step: "msg_instructions" });
    const d = (await q(`SELECT status,attempts FROM message_deliveries WHERE booking_id=$1`, [x.g])).rows[0];
    if (d.status === "pending") { requeued++; assert.equal(Number(d.attempts), 4, "one more try — not left waiting with 5 used"); }
    await q(`UPDATE message_deliveries SET status='failed',attempts=5 WHERE booking_id=$1`, [x.g]); // the try failed again
  }
  assert.equal(requeued, 2, "bounded: twice, however often the step is checked");
  assert.equal(String((await q(`SELECT status FROM journey_actions WHERE id=$1`, [x.id])).rows[0].status), "failed");
});

test("39th review LOW-1 / 40th review MED-1: a message left waiting by older code with its 5 tries used — a recent one gets one more try and is sent; an older one goes to the failed list, never sent weeks late", async () => {
  const db = await freshDb();
  const q = db.query;
  const { g } = await seed(q);
  const old = cronSql(/await pool\.query\(`(UPDATE message_deliveries SET status='failed',last_error=\$3,updated_at=\$2 WHERE owner_id=\$1 AND status='pending' AND attempts>=5 AND scheduled_at<=\$2::bigint-259200000)`/);
  const repair = cronSql(/await pool\.query\(`(UPDATE message_deliveries SET attempts=4,updated_at=\$2 WHERE owner_id=\$1 AND status='pending' AND attempts>=5 AND scheduled_at>\$2::bigint-259200000)`/);
  assert.ok(old && repair, "the cron's repair, in two parts");
  const now = Date.now();
  for (const [event, status, attempts, at] of [["balance", "pending", 5, now - H], ["cancellation", "pending", 5, now - 20 * 24 * H], ["review", "failed", 5, now - H], ["welcome", "pending", 2, now - H], ["instay", "pending", 5, now - 72 * H], ["pre_departure", "pending", 5, now - 72 * H + 1]] as const)
    await q(`INSERT INTO message_deliveries(owner_id,booking_id,event_key,channel,scheduled_at,status,attempts,last_error,created_at,updated_at) VALUES($1,$2,$3,'email',$4,$5,$6,'',1,1)`, [o, g, event, at, status, attempts]);
  await q(`INSERT INTO message_deliveries(owner_id,booking_id,event_key,channel,scheduled_at,status,attempts,last_error,created_at,updated_at) VALUES('another-hotel',$1,'balance','email',$2,'pending',5,'',1,1)`, [g, now - H]);
  await q(old!, [o, now, STALE_QUEUE]);
  await q(repair!, [o, now]);
  const rows = (await q(`SELECT owner_id,event_key,status,attempts FROM message_deliveries ORDER BY owner_id,event_key`)).rows.map((r) => `${r.owner_id === o ? "" : "other:"}${r.event_key}:${r.status}:${r.attempts}`);
  // (41st review NIT-2: exactly 3 days old → failed; a millisecond younger → one more try)
  assert.deepEqual(rows.sort(), ["balance:pending:4", "cancellation:failed:5", "instay:failed:5", "other:balance:pending:5", "pre_departure:pending:4", "review:failed:5", "welcome:pending:2"], "before the fix: the 20-day-old cancellation was queued to be sent now");
  // (40th review LOW-2: the recent one is really picked by the cron's claim — and only it, of the used-up ones)
  const claim = cronSql(/const row=await client\.query\(`(SELECT d\.\*[^`]*)`/)!;
  const picked: string[] = [];
  for (let row; (row = (await q(claim, [o, Date.now(), Date.now() - 15 * 60_000])).rows[0]); picked.push(String(row.event_key))) await q(`UPDATE message_deliveries SET status='sent' WHERE id=$1`, [row.id]);
  assert.deepEqual(picked.sort(), ["balance", "pre_departure", "welcome"]);
  // (41st review NIT-2: never picked later either — its tries are used up, however long it has been failed)
  assert.equal((await q(claim, [o, Date.now() + H, Date.now() + H])).rows.length, 0);
  // the old one is in the failed list for staff, with why
  harness.db = db;
  const { automationHealth } = loadModule("lib/journey.ts");
  const failed = (await automationHealth(o)).failedMessages.map((d: { event: string; error: string }) => `${d.event}:${d.error}`);
  assert.ok(failed.includes(`cancellation:${STALE_QUEUE_NOTE}`), JSON.stringify(failed));
  // (41st review NIT-3: the reliability page does not count tries that were never sends)
  const text = JSON.stringify(await checkReliability({ pool: { query: q }, owner: o }));
  assert.match(text, /«cancellation» \(email\) απέτυχε · Έμεινε κολλημένο στην ουρά 3 ημέρες ή περισσότερο και δεν στάλθηκε\. Ελέγξτε αν χρειάζεται ακόμη πριν το στείλετε\."/);
});

test("41st review LOW-1: the guest journey never resends on its own an arrival message left waiting for days by older code — reception decides", async () => {
  const base = { booking: { id: 1, status: "confirmed", checkIn: "2026-12-20", checkOut: "2026-12-22", guestName: "G", lang: "en", roomId: null, email: "g@example.com", phone: "" }, now: 1_000_000, checkInMs: 2_000_000, today: "2026-12-18", arrivalAutomationOn: true, prev: null };
  const stale = { event: "checkin", channel: "email", status: "failed", error: STALE_QUEUE as string, sentAt: null };
  const only = evalInstructions({ ...base, deliveries: [{ ...stale, event: "pre_arrival" }] });
  assert.equal(only.action, undefined, "before the fix: queued again (retry_deliveries) — sent days late with nobody deciding");
  assert.equal(only.status, "failed");
  assert.equal(only.alert, "reception");
  assert.match(only.detail, /Επανάληψη/);
  // a real failure next to it is still retried — but only that one
  const mixed = evalInstructions({ ...base, deliveries: [stale, { ...stale, event: "pre_arrival", error: "SMTP 451" }] });
  assert.equal(mixed.action?.type, "retry_deliveries");
  assert.match(mixed.detail, /SMTP 451/);
  // (42nd review LOW-2: one of them resent and on its way — handled, no alarm)
  const resent = evalInstructions({ ...base, deliveries: [stale, { ...stale, channel: "whatsapp", status: "pending", error: "" }] });
  assert.equal(resent.status, "pending");
  assert.equal(resent.alert, undefined);
  // (44th review LOW-1/2: a stuck check-in invitation is reported as what it is — never hidden, never called the
  // instructions, even next to a pre-arrival message whose result is unknown or skipped)
  for (const other of [[], [{ ...stale, event: "pre_arrival", status: "uncertain", error: "" }], [{ ...stale, event: "pre_arrival", status: "skipped", error: "" }]]) {
    const inv = evalInstructions({ ...base, deliveries: [stale, ...other] });
    assert.equal(inv.status, "failed");
    assert.equal(inv.alert, "reception");
    assert.match(inv.detail, /^Η πρόσκληση για online check-in έμεινε κολλημένη/);
  }
  assert.match(only.detail, /^Το μήνυμα με τις οδηγίες άφιξης έμεινε κολλημένο/);
  // (43rd review LOW-3: sent beats stuck; a real failure past its 2 retries is reported with its own error)
  assert.equal(evalInstructions({ ...base, deliveries: [stale, { ...stale, event: "pre_arrival", status: "sent", error: "" }] }).status, "succeeded");
  const spent = evalInstructions({ ...base, prev: { status: "pending", detail: "", result: { retries: 2 } }, deliveries: [stale, { ...stale, event: "pre_arrival", error: "SMTP 451" }] });
  assert.equal(spent.status, "failed");
  assert.match(spent.detail, /SMTP 451/);
  const db = await freshDb();
  const q = db.query;
  await seed(q);
  const x = await arrivalWithFailedInstructions(q, "X");
  await q(`INSERT INTO message_deliveries(owner_id,booking_id,event_key,channel,scheduled_at,status,attempts,last_error,created_at,updated_at) VALUES($1,$2,'checkin','email',1,'failed',5,$3,1,1)`, [o, x.g, STALE_QUEUE]);
  const sql = /await c\.query\(`(WITH l AS \(SELECT id FROM message_deliveries WHERE owner_id=\$1 AND booking_id=\$2 AND event_key IN \('pre_arrival','checkin'\) AND event_key=ANY\(\$5::text\[\]\) AND status='failed'[^`]*)`/.exec(readFileSync("scripts/journey-worker.mjs", "utf8"))?.[1];
  await q(sql!, [o, x.g, Date.now(), STALE_QUEUE, ["pre_arrival", "checkin"]]);
  assert.deepEqual((await q(`SELECT event_key,status FROM message_deliveries WHERE booking_id=$1 ORDER BY event_key`, [x.g])).rows.map((r) => `${r.event_key}:${r.status}`), ["checkin:failed", "pre_arrival:pending"], "only the real failure is queued again");
});

test("42nd review LOW-1/LOW-4: a message left waiting for days is resent only on its own, by choice — never by «all»; the journey alerts once and its «Επανάληψη» sends it", async () => {
  const db = await freshDb();
  const q = db.query;
  await seed(q);
  await q(`INSERT INTO message_automation_settings(owner_id,enabled,events_json,updated_at) VALUES($1,1,'{"pre_arrival":true,"checkin":true}',1) ON CONFLICT (owner_id) DO UPDATE SET enabled=1,events_json=EXCLUDED.events_json`, [o]); // (63rd review: automation on — with it off a resend is skipped, so no retry)
  harness.db = db;
  const { retryFailedMessages, retryJourney } = loadModule("lib/journey.ts");
  const x = await arrivalWithFailedInstructions(q, "X"), y = await arrivalWithFailedInstructions(q, "Y");
  const now = Date.now();
  const mark = async (g: number, error: string) => q(`UPDATE message_deliveries SET status='failed',attempts=5,last_error=$2,updated_at=$3 WHERE booking_id=$1`, [g, error, now]);
  const state = async (g: number) => String((await q(`SELECT status FROM message_deliveries WHERE booking_id=$1`, [g])).rows[0].status);
  // the two «all» buttons: the real failure goes, the stale one stays for a decision
  for (const all of [() => retryFailedMessages(o), () => recoverReliability({ pool: { query: q }, owner: o, type: "retry_delivery", id: null })]) {
    await mark(x.g, STALE_QUEUE); await mark(y.g, "SMTP 451");
    await all();
    assert.deepEqual([await state(x.g), await state(y.g)], ["failed", "pending"], "before the fix: the stale one was sent with the rest");
  }
  // one by one, by choice: sent
  const dx = Number((await q(`SELECT id FROM message_deliveries WHERE booking_id=$1`, [x.g])).rows[0].id);
  for (const one of [() => retryFailedMessages(o, dx), () => recoverReliability({ pool: { query: q }, owner: o, type: "retry_delivery", id: dx })]) {
    await mark(x.g, STALE_QUEUE);
    await one();
    assert.deepEqual((await q(`SELECT status,attempts,last_error FROM message_deliveries WHERE id=$1`, [dx])).rows.map((r) => `${r.status}:${r.attempts}:${r.last_error}`), ["pending:0:null"]);
  }
  // (43rd review LOW-3: the automations page's «retry» of that one message sends it too)
  await mark(x.g, STALE_QUEUE);
  harness.user = ownerUser();
  const route = loadRoute("app/api/pms/automations/route.ts") as { PATCH: (r: Request) => Promise<Response> };
  const r = await route.PATCH(new Request(`${ORIGIN}/api/pms/automations`, { method: "PATCH", headers: { "Content-Type": "application/json", Origin: ORIGIN, "Sec-Fetch-Site": "same-origin" }, body: JSON.stringify({ id: dx }) }));
  assert.equal(r.status, 200);
  assert.equal(await state(x.g), "pending");
  // (43rd review LOW-1: listed with its note and marked, so no «all» button offers it)
  await mark(x.g, STALE_QUEUE); await mark(y.g, STALE_QUEUE);
  const { automationHealth } = loadModule("lib/journey.ts");
  const listed = (await automationHealth(o)).failedMessages as { stale: boolean; error: string }[];
  assert.deepEqual(listed.map((m) => [m.stale, m.error]), [[true, STALE_QUEUE_NOTE], [true, STALE_QUEUE_NOTE]]);
  const { retryAllType } = loadModule("lib/reliability-retry-all.ts");
  const items = JSON.parse(JSON.stringify(await checkReliability({ pool: { query: q }, owner: o }))) as unknown;
  const found: { action?: { type: string; id?: number }; noAll?: boolean }[] = [];
  const walk = (v: unknown) => { if (!v || typeof v !== "object") return; const o2 = v as Record<string, unknown>; if (typeof o2.key === "string" && o2.key.startsWith("delivery:")) found.push(o2 as never); Object.values(o2).forEach(walk); };
  walk(items);
  assert.equal(found.length, 2);
  assert.equal(retryAllType(found), null, "before the fix: «Επανάληψη όλων» offered — and it sent nothing");
  // (45th review NIT-1/LOW-3: whether «all» has anything to send comes from the server; the texts from helpers)
  assert.equal((await automationHealth(o)).canRetryAll, false, "only stale ones: no «Επανάληψη όλων»");
  assert.match(readFileSync("app/pms/journey/journey-view.tsx", "utf8"), /health\.canRetryAll &&/);
  const { deliveryReason } = loadModule("lib/delivery-reasons.ts");
  assert.ok(String(deliveryReason(STALE_QUEUE)).startsWith(`${STALE_QUEUE_NOTE} · Left stuck`), "the history shows the sentence, not the code");
  // the journey: alerts reception once over two runs, does not resend; its «Επανάληψη» queues it
  await mark(x.g, STALE_QUEUE);
  const alerts = async () => Number((await q(`SELECT count(*) n FROM pms_notifications WHERE owner_id=$1 AND title_el LIKE '%Maria P%'`, [o])).rows[0].n);
  const a0 = await alerts();
  for (let i = 0; i < 2; i++) await runJourney({ pool: { query: q }, owner: o, now: Date.now(), bookingId: x.g, force: true, step: "msg_instructions" });
  assert.equal(await state(x.g), "failed", "not resent by the journey");
  assert.equal(await alerts() - a0, 1, "reception told once");
  await retryJourney(o, x.id, 1);
  assert.equal(await state(x.g), "pending", "«Επανάληψη» — staff decided");
});

test("45th review MED-1/NIT-1: the step's «Επανάληψη» resends what the alert names — a message left waiting for days goes only when it is the one reported", async () => {
  const db = await freshDb();
  const q = db.query;
  await seed(q);
  await q(`INSERT INTO message_automation_settings(owner_id,enabled,events_json,updated_at) VALUES($1,1,'{"pre_arrival":true,"checkin":true}',1) ON CONFLICT (owner_id) DO UPDATE SET enabled=1,events_json=EXCLUDED.events_json`, [o]); // (65th review MED-2: automation on — «Επανάληψη» queues only messages switched on)
  harness.db = db;
  const { retryJourney, automationHealth } = loadModule("lib/journey.ts");
  const x = await arrivalWithFailedInstructions(q, "X");
  const now = Date.now();
  // a real failure (pre-arrival, named in the alert) next to a stale invitation (not named)
  await q(`UPDATE message_deliveries SET status='failed',attempts=5,last_error='SMTP 451',updated_at=$2 WHERE booking_id=$1`, [x.g, now]);
  await q(`INSERT INTO message_deliveries(owner_id,booking_id,event_key,channel,scheduled_at,status,attempts,last_error,created_at,updated_at) VALUES($1,$2,'checkin','email',1,'failed',5,$3,1,$4)`, [o, x.g, STALE_QUEUE, now]);
  assert.equal((await automationHealth(o)).canRetryAll, true, "a real failure: «Επανάληψη όλων» offered");
  await retryJourney(o, x.id, 1);
  const rows = async () => (await q(`SELECT event_key,status FROM message_deliveries WHERE booking_id=$1 ORDER BY event_key`, [x.g])).rows.map((r) => `${r.event_key}:${r.status}`);
  assert.deepEqual(await rows(), ["checkin:failed", "pre_arrival:pending"], "before the fix: the stale invitation went too, unmentioned");
  // only the stale one left: the alert names it — «Επανάληψη» sends it
  // (46th review: the instructions skipped — the step reports the stuck invitation; sent would mean «succeeded», no retry)
  await q(`UPDATE message_deliveries SET status='skipped' WHERE booking_id=$1 AND event_key='pre_arrival'`, [x.g]);
  await retryJourney(o, x.id, 1);
  assert.deepEqual(await rows(), ["checkin:pending", "pre_arrival:skipped"]);
  // (46th review MED-1: a stale one next to a message on its way — the step says «on its way», so nothing stale goes)
  await q(`UPDATE message_deliveries SET status='failed',last_error=$2,updated_at=$3 WHERE booking_id=$1 AND event_key='checkin'`, [x.g, STALE_QUEUE, now]);
  await q(`UPDATE message_deliveries SET status='pending',last_error=NULL WHERE booking_id=$1 AND event_key='pre_arrival'`, [x.g]);
  await retryJourney(o, x.id, 1);
  assert.deepEqual(await rows(), ["checkin:failed", "pre_arrival:pending"], "before the fix: the stale invitation went while the step said «Προγραμματισμένα»");
  // (46th review MED-2: both stuck — the step names the arrival instructions; only that one goes)
  await q(`UPDATE message_deliveries SET status='failed',last_error=$2,updated_at=$3 WHERE booking_id=$1`, [x.g, STALE_QUEUE, now]);
  await retryJourney(o, x.id, 1);
  assert.deepEqual(await rows(), ["checkin:failed", "pre_arrival:pending"], "before the fix: the unmentioned invitation went too");
  // (NIT-1: over all rows «all» would take, not the 100 listed — 100 newer stale rows above one real failure)
  await q(`UPDATE message_deliveries SET status='failed',last_error=$2,updated_at=$3 WHERE booking_id=$1`, [x.g, STALE_QUEUE, now]);
  assert.equal((await automationHealth(o)).canRetryAll, false);
  await q(`UPDATE message_deliveries SET last_error='SMTP 451',updated_at=$2 WHERE booking_id=$1 AND event_key='pre_arrival'`, [x.g, now - 60_000]);
  for (let i = 0; i < 100; i++) await q(`INSERT INTO message_deliveries(owner_id,booking_id,event_key,channel,scheduled_at,status,attempts,last_error,created_at,updated_at) VALUES($1,$2,$3,'email',1,'failed',5,$4,1,$5)`, [o, x.g, `filler_${i}`, STALE_QUEUE, now]);
  const h = await automationHealth(o);
  assert.equal((h.failedMessages as { stale: boolean }[]).every((m) => m.stale), true, "the list shows only stale ones");
  assert.equal(h.canRetryAll, true, "before the fix: the button hid — the real failure was past the 100 listed");
});

test("47th review MED-1/LOW-1/LOW-3/NIT-1: the step's «Επανάληψη» sends exactly what the step reports — table over channels and states", async () => {
  const db = await freshDb();
  const q = db.query;
  await seed(q);
  await q(`INSERT INTO message_automation_settings(owner_id,enabled,events_json,updated_at) VALUES($1,1,'{"pre_arrival":true,"checkin":true}',1) ON CONFLICT (owner_id) DO UPDATE SET enabled=1,events_json=EXCLUDED.events_json`, [o]); // (65th review MED-2: automation on — «Επανάληψη» queues only messages switched on)
  harness.db = db;
  const { retryJourney } = loadModule("lib/journey.ts");
  const x = await arrivalWithFailedInstructions(q, "X");
  type Row = [event: string, channel: string, status: string, error?: string];
  const S = STALE_QUEUE as string;
  // rows → which become «pending» after «Επανάληψη» (event:channel), and what the step tells reception
  const table: { name: string; rows: Row[]; goes: string[]; detail?: RegExp; noContact?: boolean; retries?: number; waits?: boolean }[] = [
    { name: "stale + a copy already sent", rows: [["pre_arrival", "email", "failed", S], ["pre_arrival", "whatsapp", "sent"]], goes: [] },
    { name: "stale + one on its way", rows: [["pre_arrival", "email", "failed", S], ["checkin", "email", "processing"]], goes: [] },
    { name: "stale + same message unknown on another channel", rows: [["pre_arrival", "email", "failed", S], ["pre_arrival", "whatsapp", "uncertain"]], goes: [], detail: /δεν είναι γνωστό αν στάλθηκε\. Ρωτήστε τον πελάτη/ },
    { name: "stale on two channels", rows: [["pre_arrival", "email", "failed", S], ["pre_arrival", "whatsapp", "failed", S]], goes: ["pre_arrival:email", "pre_arrival:whatsapp"] },
    { name: "stale invitation + skipped copy", rows: [["checkin", "email", "failed", S], ["checkin", "whatsapp", "skipped"]], goes: ["checkin:email"] },
    { name: "real failure + stale other message", rows: [["checkin", "email", "failed", "SMTP 451"], ["pre_arrival", "email", "failed", S]], goes: ["checkin:email"] },
    { name: "real failure but a copy sent", rows: [["pre_arrival", "email", "failed", "SMTP 451"], ["pre_arrival", "whatsapp", "sent"]], goes: [] },
    { name: "stale invitation + unknown instructions", rows: [["checkin", "email", "failed", S], ["pre_arrival", "whatsapp", "uncertain"]], goes: ["checkin:email"], detail: /Δεν είναι γνωστό αν στάλθηκαν οι οδηγίες άφιξης/ },
    { name: "no email or phone", rows: [["pre_arrival", "email", "failed", S]], goes: [], noContact: true },
    // (48th review LOW-4)
    { name: "unknown instructions + both stuck", rows: [["pre_arrival", "whatsapp", "uncertain"], ["pre_arrival", "email", "failed", S], ["checkin", "email", "failed", S]], goes: [], detail: /«Το έλαβε — σημείωση ως σταλμένο».*αν ο πελάτης το έλαβε, επιβεβαιώστε το βήμα· αλλιώς στείλτε το χειροκίνητα και μετά επιβεβαιώστε το\.$/ },
    { name: "unknown invitation + both stuck", rows: [["checkin", "whatsapp", "uncertain"], ["pre_arrival", "email", "failed", S], ["checkin", "email", "failed", S]], goes: ["pre_arrival:email"] },
    { name: "real failure + unknown copy of it", rows: [["pre_arrival", "email", "failed", "SMTP 451"], ["pre_arrival", "whatsapp", "uncertain"]], goes: ["pre_arrival:email"], detail: /^Το μήνυμα με τις οδηγίες άφιξης δεν στάλθηκε ούτε μετά από 2 επαναλήψεις \(email: SMTP 451\)\. Ένα άλλο αντίγραφο των οδηγιών άφιξης έχει άγνωστο αποτέλεσμα — δείτε τη σελίδα «Αξιοπιστία»· αν ο πελάτης δεν το έλαβε, στείλτε τις οδηγίες χειροκίνητα\. Αντί να στείλετε χειροκίνητα τις οδηγίες άφιξης \(μόνο αν ο πελάτης δεν τις έλαβε\), μπορείτε να πατήσετε «Επανάληψη» σε αυτό το βήμα\. Μην κάνετε και τα δύο για το ίδιο μήνυμα· ο πελάτης θα το λάμβανε δύο φορές\.$/ },
    // (49th review NIT-1/NIT-2/LOW-1: first tries; the unknown copy is of another message — no note; the invitation named)
    { name: "invitation failed, first try, unknown other message", rows: [["checkin", "email", "failed", "SMTP 451"], ["pre_arrival", "whatsapp", "uncertain"]], goes: ["checkin:email"], retries: 0, detail: /^Η πρόσκληση για online check-in δεν στάλθηκε \(email: SMTP 451\)\. Νέα προσπάθεια 1\/2\.$/ },
    // (50th review MED-1/LOW-1/LOW-3/LOW-5: both failed — both named, both go; the note belongs to the invitation's copy;
    // a copy still on its way is said, and no manual send is advised over it)
    { name: "both failed, unknown invitation copy", rows: [["pre_arrival", "email", "failed", "SMTP 451"], ["checkin", "email", "failed", "SMTP 550"], ["checkin", "whatsapp", "uncertain"]], goes: ["checkin:email", "pre_arrival:email"], detail: /^Το μήνυμα με τις οδηγίες άφιξης δεν στάλθηκε ούτε μετά από 2 επαναλήψεις \(email: SMTP 451\)\. Στείλτε τις οδηγίες χειροκίνητα\. Η πρόσκληση για online check-in δεν στάλθηκε ούτε μετά από 2 επαναλήψεις \(email: SMTP 550\)\. Ένα άλλο αντίγραφο της πρόσκλησης έχει άγνωστο αποτέλεσμα — δείτε τη σελίδα «Αξιοπιστία»· αν ο πελάτης δεν το έλαβε, στείλτε την πρόσκληση χειροκίνητα\. Αντί να στείλετε χειροκίνητα τις οδηγίες άφιξης και την πρόσκληση \(μόνο αν ο πελάτης δεν την έλαβε\), μπορείτε να πατήσετε «Επανάληψη» σε αυτό το βήμα\. Η «Επανάληψη» ξαναστέλνει και τα δύο μηνύματα· αν ο πελάτης έχει ήδη κάποιο από αυτά ή το στείλατε χειροκίνητα, μην την πατήσετε — στείλτε χειροκίνητα μόνο όποιο λείπει \(αλλιώς ο πελάτης θα λάμβανε δύο φορές όποιο έχει ήδη\)\.$/ },
    { name: "failed with a copy still on its way", rows: [["pre_arrival", "email", "failed", "SMTP 451"], ["pre_arrival", "whatsapp", "processing"]], goes: [], detail: /^Το μήνυμα με τις οδηγίες άφιξης δεν στάλθηκε ούτε μετά από 2 επαναλήψεις \(email: SMTP 451\)\. Ένα άλλο αντίγραφο των οδηγιών άφιξης βρίσκεται ακόμη σε αποστολή — περιμένετε να ολοκληρωθεί\.$/, waits: true },
    // (51st review M1/M2/L1/L5: mixed — the copy on its way is waited for, only the other is sent by hand; each channel's
    // own error, email first; the «both» form on a first try)
    // (51st review L3: for the invitation, confirming would stop the arrival instructions — never advised)
    { name: "stale invitation + unknown copy of it", rows: [["checkin", "email", "failed", S], ["checkin", "whatsapp", "uncertain"]], goes: [], detail: /αν ο πελάτης δεν την έλαβε, στείλτε τη χειροκίνητα\. Για τις οδηγίες άφιξης δεν υπάρχει μήνυμα στην ουρά και δεν είναι βέβαιο ότι θα σταλούν αυτόματα\. Αν ο πελάτης τις χρειάζεται, στείλτε τις χειροκίνητα και επιβεβαιώστε το βήμα αμέσως μετά \(η επιβεβαίωση ακυρώνει τυχόν αυτόματη αποστολή\)· αλλιώς επιβεβαιώστε το όταν ο πελάτης έχει την πρόσκληση\.$/ },
    // (52nd review LOW-1: instructions skipped — confirming is allowed; instructions unknown — checked first)
    { name: "stale invitation + unknown copy, instructions skipped", rows: [["checkin", "email", "failed", S], ["checkin", "whatsapp", "uncertain"], ["pre_arrival", "email", "skipped"]], goes: [], detail: /στείλτε τη χειροκίνητα\. Η αποστολή των οδηγιών άφιξης παραλείφθηκε \(δεν πληρούνταν οι προϋποθέσεις\)· όταν ο πελάτης έχει την πρόσκληση, επιβεβαιώστε το βήμα\.$/ },
    { name: "stale invitation + unknown copy, instructions unknown", rows: [["checkin", "email", "failed", S], ["checkin", "whatsapp", "uncertain"], ["pre_arrival", "email", "uncertain"]], goes: [], detail: /στείλτε τη χειροκίνητα\. Δεν είναι γνωστό αν στάλθηκαν οι οδηγίες άφιξης — ελέγξτε κι αυτές στη σελίδα «Αξιοπιστία» \(ή ρωτήστε τον πελάτη\) πριν επιβεβαιώσετε το βήμα\.$/ },
    { name: "mixed: one on its way, one not", rows: [["pre_arrival", "email", "failed", "SMTP 451"], ["pre_arrival", "whatsapp", "processing"], ["checkin", "email", "failed", "SMTP 550"]], goes: ["checkin:email"], detail: /περιμένετε να ολοκληρωθεί\. Η πρόσκληση για online check-in δεν στάλθηκε ούτε μετά από 2 επαναλήψεις \(email: SMTP 550\)\. Στείλτε την πρόσκληση χειροκίνητα\. Αντί να στείλετε χειροκίνητα την πρόσκληση, μπορείτε να πατήσετε «Επανάληψη» σε αυτό το βήμα\. Μην κάνετε/ },
    { name: "two channels, two errors", rows: [["pre_arrival", "whatsapp", "failed", "WA 131047"], ["pre_arrival", "email", "failed", "SMTP 451"]], goes: ["pre_arrival:email", "pre_arrival:whatsapp"], retries: 0, detail: /^Το μήνυμα με τις οδηγίες άφιξης δεν στάλθηκε \(email: SMTP 451· WhatsApp: WA 131047\)\. Νέα προσπάθεια 1\/2\.$/ },
    { name: "invitation failed, retries spent", rows: [["checkin", "email", "failed", "SMTP 451"]], goes: ["checkin:email"], detail: /Στείλτε την πρόσκληση χειροκίνητα/ },
  ];
  // (52nd/53rd review NIT: every text picks its rows by message, channel and time itself, so row order is not asserted)
  const now = Date.now();
  for (const t of table) {
    await q(`DELETE FROM message_deliveries WHERE booking_id=$1`, [x.g]);
    await q(`UPDATE bookings SET guest_email=$2,guest_phone=$3 WHERE id=$1`, [x.g, t.noContact ? "" : "maria@example.com", ""]);
    // (74th review LOW-1: the step's own retries as the text assumes — what is pending after «Επανάληψη» is only what it queued)
    await q(`UPDATE journey_actions SET result_json=$2 WHERE id=$1`, [x.id, JSON.stringify({ retries: t.retries ?? 2 })]);
    for (const [event, channel, status, error] of t.rows) await q(`INSERT INTO message_deliveries(owner_id,booking_id,event_key,channel,scheduled_at,status,attempts,last_error,created_at,updated_at) VALUES($1,$2,$3,$4,1,$5,5,$6,1,$7)`, [o, x.g, event, channel, status, error ?? null, now]);
    const ev = evalInstructions({ booking: { id: x.g, status: "confirmed", checkIn: "2026-12-20", checkOut: "2026-12-22", guestName: "G", lang: "en", roomId: null, email: t.noContact ? "" : "m@example.com", phone: "" }, now: 1_000_000, checkInMs: 2_000_000, today: "2026-12-18", arrivalAutomationOn: true, prev: { status: "pending", detail: "", result: { retries: t.retries ?? 2 } }, deliveries: t.rows.map(([event, channel, status, error]) => ({ event, channel, status, error: error ?? "", sentAt: null })) } as never);
    if (t.detail) assert.match(String(ev.detail), t.detail, t.name);
    if (t.waits) assert.equal(ev.status, "pending", `${t.name}: 66th review LOW-4 — waited for, no alert that only says «wait»`);
    if (t.goes.length && ev.status === "failed") assert.match(String(ev.detail), /Επανάληψη/, `${t.name}: the step offers «Επανάληψη» for what goes`);
    if (!t.goes.length && ev.status === "failed") assert.doesNotMatch(String(ev.detail), /«Επανάληψη»/, `${t.name}: no «Επανάληψη» offered when it sends nothing`);
    // what goes is the message the step names
    if (t.goes.length && ev.status === "failed") {
      const named = (e: string) => e === "checkin" ? "πρόσκληση για online check-in" : "μήνυμα με τις οδηγίες άφιξης";
      for (const e of new Set(t.goes.map((g) => g.split(":")[0]))) assert.ok(String(ev.detail).includes(named(e)), `${t.name}: «${e}» named`);
    }
    const res = await retryJourney(o, x.id, 1) as { requeued?: number; requeuedInvites?: number };
    const pending = (await q(`SELECT event_key,channel FROM message_deliveries WHERE booking_id=$1 AND status='pending' ORDER BY event_key,channel`, [x.g])).rows.map((r) => `${r.event_key}:${r.channel}`);
    assert.deepEqual(pending, t.goes, `before the fix: ${t.name}`);
    // (76th review NIT: on a first try the journey's own retry queues the same rows — the count is «Επανάληψη»'s only when
    // the step's retries are spent)
    if ((t.retries ?? 2) >= 2) assert.equal(res.requeued, t.goes.length, `${t.name}: the count shown is the real one`);
    // (52nd review LOW-2: the invitations among them, counted from the database)
    if ((t.retries ?? 2) >= 2) assert.equal(res.requeuedInvites, t.goes.filter((g) => g.startsWith("checkin")).length, `${t.name}: invitations counted`);
  }
});

test("45th review LOW-1: a stuck check-in invitation says what is known of the arrival instructions", () => {
  const base = { booking: { id: 1, status: "confirmed", checkIn: "2026-12-20", checkOut: "2026-12-22", guestName: "G", lang: "en", roomId: null, email: "g@example.com", phone: "" }, now: 1_000_000, checkInMs: 2_000_000, today: "2026-12-18", arrivalAutomationOn: true, prev: null };
  const stale = { event: "checkin", channel: "email", status: "failed", error: STALE_QUEUE as string, sentAt: null };
  const tail = (deliveries: unknown[], extra = {}) => String(evalInstructions({ ...base, ...extra, deliveries: [stale, ...deliveries] } as never).detail);
  assert.match(tail([{ ...stale, event: "pre_arrival", status: "skipped", error: "" }]), /Η αποστολή των οδηγιών άφιξης παραλείφθηκε \(δεν πληρούνταν οι προϋποθέσεις\)\.$/, "before the fix: «στέλνονται κανονικά» — they never will");
  assert.match(tail([{ ...stale, event: "pre_arrival", status: "uncertain", error: "" }]), /Δεν είναι γνωστό αν στάλθηκαν οι οδηγίες άφιξης/);
  assert.match(tail([], { today: "2026-12-20", now: 3_000_000 }), /Οι οδηγίες άφιξης δεν στάλθηκαν πριν την ώρα check-in\.$/, "arrival day, past check-in: not «on time»");
  assert.match(tail([]), /δεν υπάρχει μήνυμα στην ουρά — ελέγξτε αν χρειάζεται να σταλούν χειροκίνητα\.$/, "46th review LOW-2: no promise it will be sent");
  // (53rd review LOW-1/LOW-2/NIT-5: a stuck invitation with an unknown copy — no queued instructions, on time or late;
  // instructions skipped on one channel and unknown on another — always a way to close the step, never a wait for nothing)
  const unk = { ...stale, channel: "whatsapp", status: "uncertain", error: "" };
  // (54th/55th review: automation on, nothing queued — no promise, no waiting: send then confirm at once, or confirm)
  assert.match(tail([unk]), /δεν υπάρχει μήνυμα στην ουρά και δεν είναι βέβαιο ότι θα σταλούν αυτόματα\. Αν ο πελάτης τις χρειάζεται, στείλτε τις χειροκίνητα και επιβεβαιώστε το βήμα αμέσως μετά \(η επιβεβαίωση ακυρώνει τυχόν αυτόματη αποστολή\)· αλλιώς επιβεβαιώστε το όταν ο πελάτης έχει την πρόσκληση\.$/, "before the fix: «μην επιβεβαιώσετε … πριν σταλούν» with nothing to send them");
  assert.match(tail([unk], { today: "2026-12-20" }), /δεν είναι βέβαιο ότι θα σταλούν αυτόματα/, "54th review NIT-2: arrival day, before check-in — not «late»");
  // (54th review NIT-1: late — always a way forward)
  assert.match(tail([unk], { today: "2026-12-20", now: 3_000_000 }), /Οι οδηγίες άφιξης δεν στάλθηκαν πριν την ώρα check-in· αν ο πελάτης τις χρειάζεται, στείλτε τις χειροκίνητα και επιβεβαιώστε το βήμα αμέσως μετά \(η επιβεβαίωση ακυρώνει τυχόν αυτόματη αποστολή\)· αλλιώς επιβεβαιώστε το όταν ο πελάτης έχει την πρόσκληση\.$/);
  assert.match(tail([unk], { arrivalAutomationOn: false }), /Το αυτόματο μήνυμα με τις οδηγίες άφιξης είναι απενεργοποιημένο· δεν θα σταλούν αυτόματα\. Αν ο πελάτης τις χρειάζεται, στείλτε τις χειροκίνητα και μετά επιβεβαιώστε το βήμα· αλλιώς επιβεβαιώστε το όταν ο πελάτης έχει την πρόσκληση\.$/);
  assert.match(tail([unk, { ...stale, event: "pre_arrival", status: "skipped", error: "" }, { ...stale, event: "pre_arrival", channel: "whatsapp", status: "uncertain", error: "" }]), /Δεν είναι γνωστό αν στάλθηκαν οι οδηγίες άφιξης — ελέγξτε κι αυτές/);
  // (53rd review NIT-4: two copies sent — the first one shown, whatever the row order)
  // (54th review LOW-3: earliest wins whatever the channel; a tie goes to email; a known time beats an unknown one)
  const shown = (rows: [string, number | null][]) => String(evalInstructions({ ...base, deliveries: rows.map(([channel, sentAt]) => ({ event: "pre_arrival", channel, status: "sent", error: "", sentAt })) } as never).detail);
  for (const rows of [[["whatsapp", 1_500_000], ["email", 900_000]], [["email", 900_000], ["whatsapp", 1_500_000]]] as [string, number][][]) assert.match(shown(rows), /^Στάλθηκαν \(email, /);
  for (const rows of [[["email", 1_500_000], ["whatsapp", 900_000]], [["whatsapp", 900_000], ["email", 1_500_000]]] as [string, number][][]) assert.match(shown(rows), /^Στάλθηκαν \(WhatsApp, /);
  assert.match(shown([["whatsapp", 900_000], ["email", 900_000]]), /^Στάλθηκαν \(email, /);
  assert.match(shown([["email", null], ["whatsapp", 900_000]]), /^Στάλθηκαν \(WhatsApp, /);
  // (56th review LOW-2/LOW-3: off is said before late; the instructions' own switch decides, not the invitation's)
  assert.match(tail([unk], { today: "2026-12-20", now: 3_000_000, arrivalAutomationOn: false }), /οδηγίες άφιξης είναι απενεργοποιημένο/);
  assert.match(tail([unk], { preArrivalAutomationOn: false }), /οδηγίες άφιξης είναι απενεργοποιημένο/, "invitation on, instructions off: none can come");
  assert.match(tail([unk], { arrivalAutomationOn: false, preArrivalAutomationOn: true }), /δεν είναι βέβαιο ότι θα σταλούν αυτόματα/);
  assert.match(shown([["whatsapp", null], ["email", null]]), /^Στάλθηκαν \(email\)/, "55th review LOW-3: two unknown times — the channel decides");
  // (55th review LOW-1: «on» exactly as the message cron reads it — a missing key is off; one event on is enough)
  assert.equal(arrivalAutomationFlag(1, {}), false, "before the fix: a legacy settings row without keys counted as on");
  assert.equal(arrivalAutomationFlag(1, { pre_arrival: true }), true);
  assert.equal(arrivalAutomationFlag(1, { pre_arrival: false, checkin: true }), true);
  assert.equal(arrivalAutomationFlag(0, { pre_arrival: true, checkin: true }), false);
  assert.equal(arrivalAutomationFlag(null, { pre_arrival: true }), false);
  assert.equal(arrivalAutomationFlag(1, { pre_arrival: false, checkin: false }), false);
  // (56th review LOW-1: the settings page shows an older row as the cron reads it — a missing message is off)
  const { savedEventFlags } = loadModule("lib/automation-event-flags.ts");
  const flags = savedEventFlags({ checkin: true });
  assert.equal(flags.pre_arrival, false, "before the fix: shown ticked while the cron never sends it");
  assert.equal(flags.checkin, true);
  assert.equal(flags.cancellation, true, "triggered messages stay on unless switched off");
  assert.equal(flags.balance, true, "the balance reminder stays on unless switched off");
  const off = savedEventFlags({ balance: false, cancellation: false });
  assert.equal(off.balance, false);
  assert.equal(off.cancellation, false, "57th review NIT-2: a triggered message switched off stays off");
  // (57th review LOW-1: main switch off — a scheduled message missing from a row made by another page shows its default)
  const defaults = { pre_arrival: true, welcome: true, instay: false } as const;
  const first = savedEventFlags({ confirmation: true, checkin: true, balance: true, review: false }, false, defaults);
  assert.equal(first.pre_arrival, true, "before the fix: unticked on first set-up — the 72-hour instructions never sent");
  assert.equal(first.welcome, true);
  assert.equal(first.instay, false);
  assert.equal(first.review, false, "a saved choice is kept");
  assert.equal(savedEventFlags({ checkin: true }, true, defaults).pre_arrival, false, "main switch on: as the cron reads it");
  assert.match(readFileSync("app/api/pms/automations/route.ts", "utf8"), /events: savedEventFlags\(parse\(s\.events_json, \{\}\), Number\(s\.enabled\) === 1, defaultEvents\)/);
  // (57th review LOW-2: the worker's own switch for the instructions, and its wiring into the evaluator)
  assert.equal(preArrivalFlag(1, { pre_arrival: false, checkin: true }), false);
  assert.equal(preArrivalFlag(1, { pre_arrival: true }), true);
  assert.equal(preArrivalFlag(0, { pre_arrival: true }), false);
  const worker = readFileSync("scripts/journey-worker.mjs", "utf8");
  assert.match(worker, /const preArrivalAutomationOn = preArrivalFlag\(auto\.rows\[0\]\?\.enabled, events\);/);
  assert.match(worker, /preArrivalAutomationOn: c\.preArrivalAutomationOn,/);
  // (64th review MED-2/MED-3: the invitation's own switch and each copy's tries reach the step)
  assert.match(worker, /checkinAutomationOn: c\.checkinAutomationOn,/);
  assert.match(worker, /COALESCE\(last_error,''\) last_error,sent_at,attempts FROM message_deliveries/);
  assert.match(worker, /attempts: d\.attempts == null \? null : Number\(d\.attempts\)/);
  assert.equal(checkinFlag(1, { checkin: true }), true);
  assert.equal(checkinFlag(1, { pre_arrival: true }), false);
  assert.equal(checkinFlag(0, { checkin: true }), false);
  // (57th review LOW-3: invitation on, instructions off, nothing queued — no promise of instructions)
  const offEv = evalInstructions({ ...base, preArrivalAutomationOn: false, deliveries: [] } as never);
  assert.equal(offEv.detail, "Οι οδηγίες άφιξης δεν στέλνονται αυτόματα (το μήνυμα είναι απενεργοποιημένο στα «Αυτόματα μηνύματα») — στείλτε τις χειροκίνητα αν χρειάζονται.", "58th review LOW-1: no promise of an invitation either");
  assert.equal(offEv.status, "pending");
  // (58th review NIT-1: late on arrival day still fails with an alert, before the «off» text)
  const lateOff = evalInstructions({ ...base, today: "2026-12-20", now: 3_000_000, preArrivalAutomationOn: false, deliveries: [] } as never);
  assert.equal(lateOff.status, "failed");
  assert.equal(lateOff.detail, "Δεν στάλθηκαν οδηγίες άφιξης πριν την ώρα check-in. Αν ο πελάτης τις χρειάζεται, στείλτε τις χειροκίνητα και μετά επιβεβαιώστε το βήμα.");
  // (58th review LOW-2: instructions off, only the invitation sent — not «Στάλθηκαν»)
  const inv = { event: "checkin", channel: "email", status: "sent", error: "", sentAt: 900_000 };
  assert.match(String(evalInstructions({ ...base, preArrivalAutomationOn: false, deliveries: [inv] } as never).detail), /^Στάλθηκε η πρόσκληση για online check-in \(email, .*\)· οι οδηγίες άφιξης δεν είχαν προγραμματιστεί να σταλούν αυτόματα — στείλτε τις οδηγίες χειροκίνητα αν χρειάζονται\.$/);
  // (59th review MED-1: instructions sent too — earlier switched on, or marked «Το έλαβε» without a time — shown as sent)
  for (const pre of [{ event: "pre_arrival", channel: "email", status: "sent", error: "", sentAt: 1_000_000 }, { event: "pre_arrival", channel: "whatsapp", status: "sent", error: "", sentAt: null }]) {
    const ev = evalInstructions({ ...base, preArrivalAutomationOn: false, deliveries: [inv, pre] } as never);
    assert.match(String(ev.detail), /^Στάλθηκαν \(/, "before the fix: «οι οδηγίες άφιξης δεν στέλνονται» while they were sent");
    assert.ok(String(ev.detail).includes(pre.channel === "whatsapp" ? "WhatsApp" : "email"), "the instructions' own copy is shown");
  }
  // (59th review: the fallback to the overall flag when the instructions' switch is not passed)
  assert.match(String(evalInstructions({ ...base, arrivalAutomationOn: false, deliveries: [inv] } as never).detail), /^Στάλθηκε η πρόσκληση/);
  // (59th review LOW-3: a copy with an unknown result — not «send them by hand» over it, nor «Θα σταλούν»)
  const preU = { event: "pre_arrival", channel: "email", status: "uncertain", error: "", sentAt: null };
  const invU = { event: "checkin", channel: "whatsapp", status: "uncertain", error: "", sentAt: null };
  const ev2 = (deliveries: unknown[], extra = {}) => evalInstructions({ ...base, ...extra, deliveries } as never);
  const exitPre = " — δείτε τη σελίδα «Αξιοπιστία» (ή ρωτήστε τον πελάτη). Αν οι οδηγίες δεν εμφανίζονται εκεί: αν ο πελάτης τις έλαβε, επιβεβαιώστε το βήμα· αλλιώς στείλτε τις χειροκίνητα και μετά επιβεβαιώστε το.";
  for (const on of [true, false]) {
    const ev = ev2([preU], { preArrivalAutomationOn: on });
    assert.equal(ev.status, "unconfirmed");
    assert.equal(ev.detail, `Δεν είναι γνωστό αν στάλθηκαν οι οδηγίες άφιξης${exitPre}`, "60th review MED-2: no manual send over an unknown copy, whatever the switch");
    // (60th review MED-2: both unknown, whatever the row order — both said)
    for (const rows of [[invU, preU], [preU, invU]]) assert.equal(ev2(rows, { preArrivalAutomationOn: on }).detail, `Δεν είναι γνωστό αν στάλθηκαν οι οδηγίες άφιξης και η πρόσκληση για online check-in${exitPre} Για την πρόσκληση: αν ο πελάτης δεν την έλαβε, στείλτε τη χειροκίνητα.`);
  }
  // (60th review LOW-1: unknown invitation alone — what is known of the instructions, and when the step may be confirmed)
  assert.equal(ev2([invU]).detail, "Δεν είναι γνωστό αν στάλθηκε η πρόσκληση για online check-in — δείτε τη σελίδα «Αξιοπιστία» (ή ρωτήστε τον πελάτη). Για τις οδηγίες άφιξης δεν υπάρχει μήνυμα στην ουρά και δεν είναι βέβαιο ότι θα σταλούν αυτόματα. Αν ο πελάτης τις χρειάζεται, στείλτε τις χειροκίνητα και επιβεβαιώστε το βήμα αμέσως μετά (η επιβεβαίωση ακυρώνει τυχόν αυτόματη αποστολή)· αλλιώς επιβεβαιώστε το όταν ο πελάτης έχει την πρόσκληση.");
  assert.match(String(ev2([invU], { preArrivalAutomationOn: false }).detail), /πρόσκληση για online check-in — δείτε τη σελίδα «Αξιοπιστία» \(ή ρωτήστε τον πελάτη\)\. Το αυτόματο μήνυμα με τις οδηγίες άφιξης είναι απενεργοποιημένο/);
  // (60th review MED-3: past check-in with an unknown instructions copy — told, truthfully)
  const lateU = ev2([preU], { today: "2026-12-20", now: 3_000_000 });
  assert.equal(lateU.status, "failed");
  assert.equal(lateU.detail, "Η ώρα check-in πέρασε και δεν είναι γνωστό αν στάλθηκαν οι οδηγίες άφιξης — ρωτήστε τον πελάτη ή δείτε τη σελίδα «Αξιοπιστία». Αν ο πελάτης τις έλαβε, επιβεβαιώστε το βήμα· αλλιώς στείλτε τις οδηγίες χειροκίνητα και μετά επιβεβαιώστε το.", "before the fix: «Δεν στάλθηκαν» although a copy may have arrived");
  // (61st review MED-1/MED-2/LOW-3/NIT-1: a sent invitation settles the step whatever the other rows or the switch say;
  // the instructions' copy said as it is — never «send by hand» over a queued or unknown copy, never «not sent» for the invitation)
  const head = "Στάλθηκε η πρόσκληση για online check-in (email, ";
  const M = "στείλτε τις οδηγίες χειροκίνητα αν χρειάζονται.";
  const sTail = (e: { detail?: unknown }) => String(e.detail).replace(/^Στάλθηκε η πρόσκληση για online check-in \((email|WhatsApp), [^)]*\)/, "");
  const T = {
    unk: "· δεν είναι γνωστό αν στάλθηκαν και οι οδηγίες άφιξης — δείτε τη σελίδα «Αξιοπιστία»· αν δεν εμφανίζονται εκεί, ρωτήστε τον πελάτη και, αν δεν τις έλαβε, στείλτε τις οδηγίες χειροκίνητα.",
    q: "· οι οδηγίες άφιξης είναι στην ουρά αποστολής.",
    qOff: "· οι οδηγίες άφιξης είναι ακόμη στην ουρά, αν και το αυτόματο μήνυμά τους είναι απενεργοποιημένο — θα ελεγχθεί ξανά.",
    fail: `· το μήνυμα με τις οδηγίες άφιξης δεν στάλθηκε — πατήστε «Επανάληψη» στη σελίδα «Αξιοπιστία» ή ${M}`,
    failOff: `· το μήνυμα με τις οδηγίες άφιξης δεν στάλθηκε — ${M}`,
    skip: `· η αποστολή των οδηγιών άφιξης παραλείφθηκε (δεν πληρούνταν οι προϋποθέσεις) — ${M}`,
    skipOff: `· η αποστολή των οδηγιών άφιξης παραλείφθηκε (το αυτόματο μήνυμά τους είναι απενεργοποιημένο) — ${M}`,
  };
  for (const on of [true, false]) {
    const evS = (rows: unknown[], extra = {}) => ev2(rows, { preArrivalAutomationOn: on, prev: { result: { retries: 2 } }, ...extra });
    for (const st of ["pending", "processing"]) {
      const e = evS([inv, { ...preU, status: st }]);
      // (63rd review MED-1: on — the step stays open while the copy is queued; off — the sender skips it, said so, final)
      // (63rd/64th review: a queued or in-flight copy keeps the step open, on or off — off, the next run skips it and closes it)
      assert.equal(e.status, "pending"); assert.notEqual(e.next, null); assert.equal(sTail(e), on || st === "processing" ? T.q : T.qOff, "66th review NIT-6: a copy being sent goes out whatever the switch");
    }
    assert.equal(sTail(evS([inv, preU])), T.unk);
    // (63rd review LOW-1: off — no «Επανάληψη»: a resent copy would be skipped)
    for (const err of ["SMTP 451", STALE_QUEUE]) assert.equal(sTail(evS([inv, { ...preU, status: "failed", error: err }])), on ? T.fail : T.failOff);
    assert.equal(sTail(evS([inv, { ...preU, status: "skipped" }])), on ? T.skip : T.skipOff, "65th review NIT-1: switched off — the reason said is the switch");
    // (62nd review: order with mixed instructions rows — unknown > queued > failed > skipped)
    // (64th review MED-1: a queued copy beside an unknown one — open, both said)
    assert.equal(evS([inv, { ...preU, status: "pending" }, preU]).status, "pending");
    assert.equal(sTail(evS([inv, { ...preU, status: "pending" }, preU])), (on ? T.q : T.qOff) + " Ένα άλλο αντίγραφό τους έχει άγνωστο αποτέλεσμα — δείτε τη σελίδα «Αξιοπιστία».");
    assert.equal(sTail(evS([inv, { ...preU, status: "failed", error: "x" }, { ...preU, channel: "whatsapp", status: "pending" }])), on ? T.q : T.qOff);
    assert.equal(sTail(evS([inv, { ...preU, status: "skipped" }, { ...preU, channel: "whatsapp", status: "failed", error: "x" }])), on ? T.fail : T.failOff);
    // (MED-1 A/B/C: the invitation sent on one channel, failed / stuck / unknown on another — never «not sent», no alert)
    for (const other of [{ ...invU, status: "failed", error: "x" }, { ...invU, status: "failed", error: STALE_QUEUE }, invU]) {
      const e = evS([inv, other, { ...preU, status: "skipped" }]);
      assert.equal(e.status, "succeeded"); assert.equal(e.alert, undefined);
      assert.ok(String(e.detail).startsWith(head), "before the fix: «Η πρόσκληση … δεν στάλθηκε» although it was sent");
    }
  }
  // (62nd review MED-1, 63rd review MED-2: no instructions row. On, before check-in — open, no «send by hand» while an
  // automatic copy may still go out; on, past check-in (today or an earlier day) — final with the way out; off — final)
  const noRow = ev2([inv]);
  assert.equal(noRow.status, "pending"); assert.notEqual(noRow.next, null);
  assert.equal(sTail(noRow), "· οι οδηγίες άφιξης δεν έχουν μπει ακόμη στην ουρά αποστολής — ο έλεγχος θα επαναληφθεί.");
  for (const extra of [{ today: "2026-12-20", now: 3_000_000 }, { today: "2026-12-21" }]) {
    const e = ev2([inv], extra);
    assert.equal(e.status, "succeeded");
    assert.equal(sTail(e), `· οι οδηγίες άφιξης δεν στάλθηκαν πριν την ώρα check-in — ${M}`);
  }
  assert.equal(ev2([inv], { today: "2026-12-20", now: 1_000_000 }).status, "pending", "arrival day, before check-in — still open");
  assert.equal(sTail(ev2([inv], { preArrivalAutomationOn: false })), `· οι οδηγίες άφιξης δεν είχαν προγραμματιστεί να σταλούν αυτόματα — ${M}`);
  assert.match(String(ev2([{ ...inv, channel: "whatsapp" }], { preArrivalAutomationOn: false }).detail), /^Στάλθηκε η πρόσκληση για online check-in \(WhatsApp, /);
  assert.match(String(ev2([{ ...inv, sentAt: null }], { preArrivalAutomationOn: false }).detail), /^Στάλθηκε η πρόσκληση για online check-in \(email\)· /, "no time — channel only");
  // (63rd review MED-3: automation off — the sender would skip a resend: no automatic retry, no «Επανάληψη», a manual send
  // instead; reception is still alerted — the guest has no instructions)
  const offF = { arrivalAutomationOn: false, preArrivalAutomationOn: false };
  for (const rows of [[{ ...preU, status: "failed", error: STALE_QUEUE }], [{ ...invU, status: "failed", error: STALE_QUEUE }], [{ ...invU, status: "failed", error: STALE_QUEUE }, { ...invU, channel: "email" }]]) {
    const e = ev2(rows, offF);
    assert.equal(e.status, "failed"); assert.equal(e.alert, "reception");
    assert.ok(!String(e.detail).includes("πατήστε «Επανάληψη»") || rows.length === 2);
  }
  assert.match(String(ev2([{ ...preU, status: "failed", error: STALE_QUEUE }], offF).detail), /αν ναι, στείλτε τις οδηγίες χειροκίνητα \(το αυτόματο μήνυμα είναι απενεργοποιημένο\)\.$/);
  assert.match(String(ev2([{ ...invU, status: "failed", error: STALE_QUEUE }], offF).detail), /αν ναι, στείλτε τη χειροκίνητα \(το αυτόματο μήνυμα είναι απενεργοποιημένο\)\./);
  const offFail = ev2([{ ...preU, status: "failed", error: "SMTP 451" }], { ...offF, prev: { result: { retries: 0 } } });
  assert.equal(offFail.status, "failed"); assert.equal(offFail.alert, "reception"); assert.equal(offFail.action, undefined, "before the fix: an automatic retry the sender skips");
  assert.equal(offFail.detail, "Το μήνυμα με τις οδηγίες άφιξης δεν στάλθηκε (email: SMTP 451). Στείλτε τις οδηγίες χειροκίνητα (το αυτόματο μήνυμα είναι απενεργοποιημένο).");
  // instructions' own message off, overall on: no retry, no «Επανάληψη», an alert stays (reception must act)
  const preOffFail = ev2([{ ...preU, status: "failed", error: "SMTP 451" }, { ...preU, channel: "whatsapp", status: "pending" }], { preArrivalAutomationOn: false, prev: { result: { retries: 0 } } });
  assert.equal(preOffFail.status, "failed"); assert.equal(preOffFail.alert, "reception");
  assert.equal(preOffFail.detail, "Το μήνυμα με τις οδηγίες άφιξης δεν στάλθηκε (email: SMTP 451). Στείλτε τις οδηγίες χειροκίνητα (το αυτόματο μήνυμα είναι απενεργοποιημένο).", "a queued copy whose message is off is not «on its way»");
  // (64th review MED-2: a failed copy the cron still claims by itself — the step waits for it, no manual send, no alert)
  const fA = (attempts: number) => ({ ...preU, status: "failed", error: "SMTP 451", attempts });
  const waitAuto = ev2([inv, fA(3)]);
  assert.equal(waitAuto.status, "pending"); assert.equal(sTail(waitAuto), "· το μήνυμα με τις οδηγίες άφιξης απέτυχε και θα ξαναδοκιμαστεί αυτόματα.", "before the fix: final «δεν στάλθηκε … στείλτε»");
  assert.equal(sTail(ev2([inv, fA(5)])), T.fail, "tries used up — final");
  assert.equal(sTail(ev2([inv, { ...fA(3), error: STALE_QUEUE }])), T.fail, "stuck — never claimed again — final");
  assert.equal(sTail(ev2([inv, fA(3)], { preArrivalAutomationOn: false })), T.failOff, "off — the sender skips it — final");
  const spentAuto = ev2([fA(3)], { prev: { result: { retries: 2 } } });
  assert.equal(spentAuto.status, "pending"); assert.equal(spentAuto.alert, undefined);
  assert.equal(spentAuto.detail, "Το μήνυμα με τις οδηγίες άφιξης δεν στάλθηκε ούτε μετά από 2 επαναλήψεις (email: SMTP 451). Θα ξαναδοκιμαστεί αυτόματα — περιμένετε πριν το στείλετε χειροκίνητα.");
  assert.equal(ev2([fA(5)], { prev: { result: { retries: 2 } } }).status, "failed");
  // (64th review MED-3: the invitation's own switch off, the rest on — no retry, no «Επανάληψη», no «wait» over a skipped copy)
  const invOff = { checkinAutomationOn: false };
  const iF = ev2([{ ...invU, status: "failed", error: "SMTP 451" }, { ...invU, channel: "email", status: "pending" }], { ...invOff, prev: { result: { retries: 0 } } });
  assert.equal(iF.action, undefined, "before the fix: a retry the sender skips");
  assert.equal(iF.status, "failed"); assert.equal(iF.alert, "reception");
  assert.equal(iF.detail, "Η πρόσκληση για online check-in δεν στάλθηκε (WhatsApp: SMTP 451). Στείλτε την πρόσκληση χειροκίνητα (το αυτόματο μήνυμα είναι απενεργοποιημένο).");
  assert.match(String(ev2([{ ...invU, status: "failed", error: STALE_QUEUE }], invOff).detail), /αν ναι, στείλτε τη χειροκίνητα \(το αυτόματο μήνυμα είναι απενεργοποιημένο\)\./);
  // (64th review LOW-1: both failed, instructions off, invitation on — retried, the instructions' part told to send by hand)
  const mix = ev2([{ ...preU, status: "failed", error: "a" }, { ...invU, status: "failed", error: "b" }], { preArrivalAutomationOn: false, prev: { result: { retries: 0 } } });
  assert.equal(mix.action?.type, "retry_deliveries");
  assert.equal(mix.detail, "Το μήνυμα με τις οδηγίες άφιξης δεν στάλθηκε (email: a). Στείλτε τις οδηγίες χειροκίνητα (το αυτόματο μήνυμα είναι απενεργοποιημένο). Η πρόσκληση για online check-in δεν στάλθηκε (WhatsApp: b). Νέα προσπάθεια 1/2 για την πρόσκληση.");
  // (65th review MED-2: only the invitation is queued again, and reception is alerted for the instructions at once)
  assert.deepEqual(mix.action?.events, ["checkin"], "before the fix: both requeued — the sender skips the instructions, which vanish");
  assert.equal(mix.status, "failed"); assert.equal(mix.alert, "reception");
  const allOn = ev2([{ ...preU, status: "failed", error: "a" }, { ...invU, status: "failed", error: "b" }], { prev: { result: { retries: 0 } } });
  assert.equal(allOn.status, "pending"); assert.equal(allOn.alert, undefined); assert.deepEqual(allOn.action?.events, ["pre_arrival", "checkin"]);
  assert.match(worker, /event_key=ANY\(\$5::text\[\]\) AND status='failed'/);
  assert.match(worker, /Array\.isArray\(action\.events\) \? action\.events\.map\(String\) : \["pre_arrival", "checkin"\]/);
  const lib = readFileSync("lib/journey.ts", "utf8");
  assert.match(lib, /WHERE m\.id=l\.id AND m\.event_key=ANY\(\$5::text\[\]\)/);
  assert.match(lib, /\[ownerId, a\.booking_id, now, STALE_QUEUE, onEvents\]/);
  // (65th review MED-1: spent, a copy the cron still resends beside an unknown one — no manual send, no alert)
  const autoUnk = ev2([fA(3), { ...preU, channel: "whatsapp" }], { prev: { result: { retries: 2 } } });
  assert.equal(autoUnk.status, "pending"); assert.equal(autoUnk.alert, undefined);
  assert.equal(autoUnk.detail, "Το μήνυμα με τις οδηγίες άφιξης δεν στάλθηκε ούτε μετά από 2 επαναλήψεις (email: SMTP 451). Θα ξαναδοκιμαστεί αυτόματα — περιμένετε πριν το στείλετε χειροκίνητα. Ένα άλλο αντίγραφο των οδηγιών άφιξης έχει άγνωστο αποτέλεσμα — δείτε τη σελίδα «Αξιοπιστία».", "before the fix: «στείλτε τις οδηγίες χειροκίνητα» over a copy the cron resends");
  // (65th review LOW-2: the invitation — feminine pronoun)
  const invAuto = ev2([{ ...invU, status: "failed", error: "x", attempts: 2 }], { prev: { result: { retries: 2 } } });
  assert.equal(invAuto.detail, "Η πρόσκληση για online check-in δεν στάλθηκε ούτε μετά από 2 επαναλήψεις (WhatsApp: x). Θα ξαναδοκιμαστεί αυτόματα — περιμένετε πριν τη στείλετε χειροκίνητα.");
  // (65th review LOW-1: past check-in, still retried by the cron — reception alerted, with a way out)
  const lateAuto = ev2([fA(3)], { prev: { result: { retries: 2 } }, today: "2026-12-20", now: 3_000_000 });
  assert.equal(lateAuto.status, "failed", "before the fix: pending with no alert while the guest may be at the desk"); assert.equal(lateAuto.alert, "reception");
  assert.equal(lateAuto.detail, "Το μήνυμα με τις οδηγίες άφιξης δεν στάλθηκε ούτε μετά από 2 επαναλήψεις (email: SMTP 451). Θα ξαναδοκιμαστεί αυτόματα. Η ώρα check-in πέρασε: ρωτήστε τον πελάτη· αν έλαβε τις οδηγίες, επιβεβαιώστε το βήμα· αν τις χρειάζεται τώρα, στείλτε τις χειροκίνητα και επιβεβαιώστε το βήμα αμέσως μετά (η επιβεβαίωση σταματά την αυτόματη αποστολή των οδηγιών). Αντί να στείλετε χειροκίνητα τις οδηγίες άφιξης, μπορείτε να πατήσετε «Επανάληψη» σε αυτό το βήμα. Μην κάνετε και τα δύο για το ίδιο μήνυμα· ο πελάτης θα το λάμβανε δύο φορές. Αν πατήσετε «Επανάληψη», μην επιβεβαιώσετε το βήμα (η επιβεβαίωση θα σταματούσε την αποστολή των οδηγιών)· θα ολοκληρωθεί αυτόματα μόλις σταλούν οι οδηγίες.", "70th review LOW-1: confirming right after «Επανάληψη» would skip the queued copy");
  assert.equal(ev2([fA(3)], { prev: { result: { retries: 2 } }, today: "2026-12-20", now: 1_000_000 }).status, "pending", "arrival day, before check-in — still waits");
  // (65th review LOW-3: a copy being sent while its message was switched off — wait for it, not «send by hand»)
  const procOff = ev2([{ ...preU, status: "failed", error: "SMTP 451" }, { ...preU, channel: "whatsapp", status: "processing" }], { preArrivalAutomationOn: false, prev: { result: { retries: 0 } } });
  assert.equal(procOff.detail, "Το μήνυμα με τις οδηγίες άφιξης δεν στάλθηκε (email: SMTP 451). Ένα άλλο αντίγραφο των οδηγιών άφιξης βρίσκεται ακόμη σε αποστολή — περιμένετε να ολοκληρωθεί.", "before the fix: «Στείλτε τις οδηγίες χειροκίνητα» over a copy being sent");
  // (66th review LOW-4: waited for — no alert that only says «wait»; once it settles failed, the alert comes with the advice)
  assert.equal(procOff.status, "pending"); assert.equal(procOff.alert, undefined);
  const procOffDone = ev2([{ ...preU, status: "failed", error: "SMTP 451" }, { ...preU, channel: "whatsapp", status: "failed", error: "WA 131" }], { preArrivalAutomationOn: false, prev: { result: { retries: 0 } } });
  assert.equal(procOffDone.status, "failed"); assert.equal(procOffDone.alert, "reception"); assert.match(String(procOffDone.detail), /Στείλτε τις οδηγίες χειροκίνητα \(το αυτόματο μήνυμα είναι απενεργοποιημένο\)\.$/);
  // (66th review MED-1: past check-in, only the invitation retried by the cron — confirming does not stop it, so no such promise)
  const lateInv = ev2([{ ...invU, status: "failed", error: "x", attempts: 2 }], { prev: { result: { retries: 2 } }, today: "2026-12-20", now: 3_000_000 });
  assert.equal(lateInv.status, "failed"); assert.equal(lateInv.alert, "reception");
  assert.equal(lateInv.detail, "Η πρόσκληση για online check-in δεν στάλθηκε ούτε μετά από 2 επαναλήψεις (WhatsApp: x). Θα ξαναδοκιμαστεί αυτόματα. Η ώρα check-in πέρασε: ρωτήστε τον πελάτη· αν έλαβε τις οδηγίες, επιβεβαιώστε το βήμα· αν τις χρειάζεται τώρα, δώστε του τις οδηγίες στη ρεσεψιόν και επιβεβαιώστε το βήμα (η πρόσκληση θα συνεχίσει να ξαναδοκιμάζεται αυτόματα).", "before the fix: «η επιβεβαίωση σταματά την αυτόματη αποστολή» while the invitation goes on");
  const lateBoth = ev2([fA(3), { ...invU, status: "failed", error: "x", attempts: 2 }], { prev: { result: { retries: 2 } }, today: "2026-12-20", now: 3_000_000 });
  assert.match(String(lateBoth.detail), /\(η επιβεβαίωση σταματά την αυτόματη αποστολή των οδηγιών, όχι της πρόσκλησης\)\./);
  // (71st review LOW-1: a manual send advised for a message «Επανάληψη» would resend too — an alternative, never both)
  const spentMan = ev2([fA(5)], { prev: { result: { retries: 2 } } });
  assert.equal(spentMan.detail, "Το μήνυμα με τις οδηγίες άφιξης δεν στάλθηκε ούτε μετά από 2 επαναλήψεις (email: SMTP 451). Στείλτε τις οδηγίες χειροκίνητα. Αντί να στείλετε χειροκίνητα τις οδηγίες άφιξης, μπορείτε να πατήσετε «Επανάληψη» σε αυτό το βήμα. Μην κάνετε και τα δύο για το ίδιο μήνυμα· ο πελάτης θα το λάμβανε δύο φορές.", "before the fix: «Μπορείτε επίσης» — both, and the guest gets it twice");
  // (71st review LOW-2: only the invitation is resent — the button is named, and the switched-off instructions are not offered)
  const partMan = ev2([fA(5), { ...invU, status: "failed", error: "x", attempts: 5 }], { preArrivalAutomationOn: false, prev: { result: { retries: 2 } } });
  assert.match(String(partMan.detail), /Στείλτε τις οδηγίες χειροκίνητα \(το αυτόματο μήνυμα είναι απενεργοποιημένο\)\. .*Αντί να στείλετε χειροκίνητα την πρόσκληση, μπορείτε να πατήσετε «Επανάληψη» σε αυτό το βήμα\. Μην κάνετε και τα δύο/);
  // (72nd review LOW-1: a copy still being sent is waited for — no «Επανάληψη» offered for that message)
  const flightOff = ev2([fA(5), { ...preU, channel: "whatsapp", status: "processing" }, { ...invU, status: "failed", error: "x", attempts: 5 }], { checkinAutomationOn: false, prev: { result: { retries: 2 } } });
  assert.match(String(flightOff.detail), /περιμένετε να ολοκληρωθεί\./);
  assert.ok(!String(flightOff.detail).includes("Επανάληψη"), "before the fix: «Μπορείτε επίσης να πατήσετε «Επανάληψη»» beside «περιμένετε»");
  // (73rd review MED-1: past check-in, the invitation sent by hand too — the footer lists both and says «not both»)
  const lateTwo = ev2([fA(3), { ...invU, status: "failed", error: "x", attempts: 5 }], { prev: { result: { retries: 2 } }, today: "2026-12-20", now: 3_000_000 });
  assert.match(String(lateTwo.detail), /Στείλτε την πρόσκληση χειροκίνητα\..*Αντί να στείλετε χειροκίνητα τις οδηγίες άφιξης και την πρόσκληση, μπορείτε να πατήσετε «Επανάληψη» σε αυτό το βήμα\. Η «Επανάληψη» ξαναστέλνει και τα δύο μηνύματα· αν ο πελάτης έχει ήδη κάποιο από αυτά ή το στείλατε χειροκίνητα, μην την πατήσετε — στείλτε χειροκίνητα μόνο όποιο λείπει \(αλλιώς ο πελάτης θα λάμβανε δύο φορές όποιο έχει ήδη\)\. Αν πατήσετε «Επανάληψη», μην επιβεβαιώσετε το βήμα \(η επιβεβαίωση θα σταματούσε την αποστολή των οδηγιών\)· θα ολοκληρωθεί αυτόματα μόλις σταλούν οι οδηγίες\.$/, "before the fix: no message named and no «not both»");
  // (75th review NIT-2: the manual send of the instructions replaced, the invitation retried by the cron — both listed)
  const mixList = ev2([fA(5), { ...invU, status: "failed", error: "x", attempts: 2 }], { prev: { result: { retries: 2 } } });
  assert.match(String(mixList.detail), /Αντί να στείλετε χειροκίνητα τις οδηγίες άφιξης, μπορείτε να πατήσετε «Επανάληψη» σε αυτό το βήμα — θα ξανασταλούν οι οδηγίες άφιξης και η πρόσκληση\. Η «Επανάληψη» ξαναστέλνει και τα δύο μηνύματα· αν ο πελάτης έχει ήδη κάποιο από αυτά ή το στείλατε χειροκίνητα, μην την πατήσετε — στείλτε χειροκίνητα μόνο τις οδηγίες άφιξης, αν λείπουν \(αλλιώς ο πελάτης θα λάμβανε δύο φορές όποιο έχει ήδη\)\.$/);
  // (79th review NIT-2: the instructions retried by the cron, the invitation spent — only the invitation is sent by hand)
  const mixInv = ev2([fA(3), { ...invU, status: "failed", error: "x", attempts: 5 }], { prev: { result: { retries: 2 } } });
  assert.match(String(mixInv.detail), /Αντί να στείλετε χειροκίνητα την πρόσκληση, μπορείτε να πατήσετε «Επανάληψη» σε αυτό το βήμα — θα ξανασταλούν οι οδηγίες άφιξης και η πρόσκληση\..*στείλτε χειροκίνητα μόνο την πρόσκληση, αν λείπει \(αλλιώς ο πελάτης θα λάμβανε δύο φορές όποιο έχει ήδη\)\.$/);
  // (71st review: nothing to send by hand — «Επανάληψη» stays an extra; named when not every message is resent)
  const extraOnly = ev2([{ ...preU, status: "failed", error: "SMTP 451", attempts: 5 }, { ...invU, status: "failed", error: "x", attempts: 2 }], { preArrivalAutomationOn: false, prev: { result: { retries: 2 } } });
  assert.match(String(extraOnly.detail), /Μπορείτε επίσης να πατήσετε «Επανάληψη» σε αυτό το βήμα — θα ξανασταλεί η πρόσκληση\.$/);
  // (66th review MED-2: an instructions copy being sent — no «send by hand» tail over it; waited for)
  const lateFlight = ev2([{ ...preU, channel: "whatsapp", status: "processing" }, fA(3), { ...invU, status: "failed", error: "x", attempts: 2 }], { prev: { result: { retries: 2 } }, today: "2026-12-20", now: 3_000_000 });
  assert.ok(!String(lateFlight.detail).includes("Η ώρα check-in πέρασε"), "before the fix: «στείλτε τις χειροκίνητα» beside «περιμένετε να ολοκληρωθεί»");
  assert.equal(lateFlight.status, "pending");
  // (67th review LOW-3: a queued instructions copy too — claimed within a minute, so no «send by hand» tail over it)
  const lateQueued = ev2([{ ...preU, channel: "whatsapp", status: "pending" }, fA(2)], { prev: { result: { retries: 2 } }, today: "2026-12-20", now: 3_000_000 });
  assert.ok(!String(lateQueued.detail).includes("Η ώρα check-in πέρασε"), "before the fix: «στείλτε τις χειροκίνητα» beside «περιμένετε να ολοκληρωθεί»"); assert.equal(lateQueued.status, "pending");
  // (67th review LOW-4: «after 2 retries» only for a message the retries included — counted by the worker)
  const invFirst = ev2([{ ...invU, status: "failed", error: "x", attempts: 5 }], { prev: { result: { retries: 2, retriedCounts: { pre_arrival: 2 } } } });
  assert.match(String(invFirst.detail), /^Η πρόσκληση για online check-in δεν στάλθηκε \(WhatsApp: x\)\./, "before the fix: «ούτε μετά από 2 επαναλήψεις» for a message never retried");
  assert.match(String(ev2([{ ...invU, status: "failed", error: "x", attempts: 5 }], { prev: { result: { retries: 2, retriedCounts: { pre_arrival: 2, checkin: 1 } } } }).detail), /δεν στάλθηκε ούτε μετά από 1 επανάληψη \(WhatsApp: x\)/);
  assert.match(String(ev2([fA(5)], { prev: { result: { retries: 2, retriedCounts: { pre_arrival: 2 } } } }).detail), /δεν στάλθηκε ούτε μετά από 2 επαναλήψεις/);
  assert.match(worker, /for \(const e of new Set\(requeued\)\) counts\[e\] = Number\(counts\[e\] \?\? 0\) \+ 1;/);
  assert.match(worker, /WHERE m\.id=l\.id RETURNING m\.event_key`/);
  assert.match(worker, /: Object\.fromEntries\(evs\.map\(\(e\) => \[e, Number\(result\.retries \?\? 0\)\]\)\);/);
  assert.match(worker, /retriedAt: now, retriedCounts: counts \}/);
  // (67th review NIT-5: the switched-off message waits for a copy on its way — the retried one is still named)
  const nameIt = ev2([{ ...preU, status: "failed", error: "a" }, { ...preU, channel: "whatsapp", status: "processing" }, { ...invU, status: "failed", error: "b" }], { preArrivalAutomationOn: false, prev: { result: { retries: 0 } } });
  assert.match(String(nameIt.detail), /Νέα προσπάθεια 1\/2 για την πρόσκληση\.$/);
  // (67th review MED-1/LOW-2: an invitation copy of unknown result — no «Επανάληψη» (it would send nothing), the copy said)
  const stuckU = ev2([{ ...preU, status: "failed", error: STALE_QUEUE }, { ...invU, channel: "email", status: "failed", error: STALE_QUEUE }, invU], { preArrivalAutomationOn: false });
  assert.match(String(stuckU.detail), /Η πρόσκληση για online check-in έμεινε επίσης κολλημένη σε ένα κανάλι, ενώ σε άλλο κανάλι δεν είναι γνωστό αν στάλθηκε — δείτε τη σελίδα «Αξιοπιστία»· αν ο πελάτης δεν την έλαβε, στείλτε τη χειροκίνητα\.$/);
  assert.ok(!String(stuckU.detail).includes("«Επανάληψη»"));
  // the instructions stuck with an unknown copy, the invitation stuck — named, «Επανάληψη» for it (what the button sends)
  const stuckP = ev2([{ ...preU, status: "failed", error: STALE_QUEUE }, { ...preU, channel: "whatsapp" }, { ...invU, status: "failed", error: STALE_QUEUE }], { preArrivalAutomationOn: false });
  // (68th/69th review LOW-1: first — the choices on «Αξιοπιστία» and the confirmation make the button send nothing or hide it)
  assert.match(String(stuckP.detail), /^Η πρόσκληση για online check-in έμεινε κολλημένη στην ουρά· αν χρειάζεται ακόμη, πατήστε πρώτα «Επανάληψη» για να σταλεί \(μετά τις παρακάτω ενέργειες το κουμπί δεν θα τη στέλνει\)\. Το μήνυμα με τις οδηγίες άφιξης έμεινε κολλημένο/, "before the fix: advised last, after steps that remove it");
  assert.ok(!String(stuckP.detail).includes("έμεινε επίσης κολλημένη"), "said once");
  // (69th review LOW-2: the named message switched off — no «νέα αποστολή» (skipped by the sender), a manual send instead)
  assert.match(String(stuckP.detail), /Ρωτήστε τον πελάτη· αν το έλαβε, στη σελίδα «Αξιοπιστία» επιλέξτε «Το έλαβε — σημείωση ως σταλμένο»· αν δεν το έλαβε, στείλτε τις οδηγίες χειροκίνητα \(το αυτόματο μήνυμα είναι απενεργοποιημένο\) και μετά επιβεβαιώστε το βήμα· αν το μήνυμα δεν εμφανίζεται εκεί/, "70th review NIT-B: the manual send ends with the confirmation");
  assert.ok(!String(stuckP.detail).includes("νέα αποστολή"), "before the fix: «Δεν το έλαβε — νέα αποστολή» for a message switched off");
  const invOffU = String(ev2([{ ...invU, status: "failed", error: STALE_QUEUE, channel: "email" }, invU], { checkinAutomationOn: false }).detail);
  assert.match(invOffU, /αν δεν το έλαβε, στείλτε την πρόσκληση χειροκίνητα \(το αυτόματο μήνυμα είναι απενεργοποιημένο\)/); assert.ok(!invOffU.includes("νέα αποστολή"));
  assert.match(String(ev2([{ ...invU, status: "failed", error: STALE_QUEUE, channel: "email" }, invU]).detail), /«Το έλαβε — σημείωση ως σταλμένο» ή «Δεν το έλαβε — νέα αποστολή»/, "switched on — both choices, as before");
  // (68th review: the invitation off too — sent by hand, no button)
  assert.match(String(ev2([{ ...preU, status: "failed", error: STALE_QUEUE }, { ...preU, channel: "whatsapp" }, { ...invU, status: "failed", error: STALE_QUEUE }], { preArrivalAutomationOn: false, checkinAutomationOn: false }).detail), /Η πρόσκληση για online check-in έμεινε επίσης κολλημένη· αν χρειάζεται ακόμη, στείλτε τη χειροκίνητα\.$/);
  // (68th review: retry counts that are not an object — the old reading, no throw)
  for (const bad of [null, [1, 2], "2", 7]) assert.match(String(ev2([fA(5)], { prev: { result: { retries: 2, retriedCounts: bad } } }).detail), /ούτε μετά από 2 επαναλήψεις/);
  // (68th review: past check-in, instructions queued, invitation out of tries — reception alerted to send it, no late tail)
  const lateInv5 = ev2([{ ...preU, channel: "whatsapp", status: "pending" }, { ...invU, status: "failed", error: "x", attempts: 5 }], { prev: { result: { retries: 2 } }, today: "2026-12-20", now: 3_000_000 });
  assert.equal(lateInv5.status, "failed"); assert.equal(lateInv5.alert, "reception"); assert.ok(!String(lateInv5.detail).includes("Η ώρα check-in πέρασε")); assert.match(String(lateInv5.detail), /Στείλτε την πρόσκληση χειροκίνητα/);
  // (66th review LOW-3: a message switched off was never retried — not «ούτε μετά από 2 επαναλήψεις»)
  const mix2 = ev2([{ ...preU, status: "failed", error: "a" }, { ...invU, status: "failed", error: "b" }], { preArrivalAutomationOn: false, prev: { result: { retries: 2 } } });
  assert.match(String(mix2.detail), /^Το μήνυμα με τις οδηγίες άφιξης δεν στάλθηκε \(email: a\)\. Στείλτε τις οδηγίες χειροκίνητα/, "before the fix: «ούτε μετά από 2 επαναλήψεις» for a message never retried");
  assert.match(String(mix2.detail), /Η πρόσκληση για online check-in δεν στάλθηκε ούτε μετά από 2 επαναλήψεις/);
  // (66th review LOW-5: the instructions off and stuck, the invitation stuck too — named, «Επανάληψη» for it)
  const stuck2 = ev2([{ ...preU, status: "failed", error: STALE_QUEUE }, { ...invU, status: "failed", error: STALE_QUEUE }], { preArrivalAutomationOn: false });
  assert.match(String(stuck2.detail), /στείλτε τις οδηγίες χειροκίνητα \(το αυτόματο μήνυμα είναι απενεργοποιημένο\)\. Η πρόσκληση για online check-in έμεινε επίσης κολλημένη· αν χρειάζεται ακόμη, πατήστε «Επανάληψη»\.$/);
  assert.match(String(ev2([{ ...preU, status: "failed", error: STALE_QUEUE }, { ...invU, status: "failed", error: STALE_QUEUE }]).detail), /πατήστε «Επανάληψη» ή στείλτε τις οδηγίες χειροκίνητα\.$/, "instructions on — the invitation waits, as before");
  // (64th review LOW-4: queued copies of messages switched off — not «scheduled»)
  assert.equal(ev2([{ ...preU, status: "pending" }], { preArrivalAutomationOn: false, checkinAutomationOn: false }).detail, "Βρίσκονται ακόμη στην ουρά, αλλά το αυτόματο μήνυμα είναι απενεργοποιημένο — θα ελεγχθεί ξανά.");
  assert.equal(ev2([{ ...preU, status: "pending" }]).detail, "Προγραμματισμένα για αποστολή.");
  // a pre_arrival row stuck while its message is off — manual only
  assert.match(String(ev2([{ ...preU, status: "failed", error: STALE_QUEUE }], { preArrivalAutomationOn: false }).detail), /αν ναι, στείλτε τις οδηγίες χειροκίνητα \(το αυτόματο μήνυμα είναι απενεργοποιημένο\)\.$/);
  // (61st review LOW-2: automation off, an unknown copy — named, with the way out; no alert even past check-in)
  assert.equal(ev2([preU], { arrivalAutomationOn: false }).detail, `Δεν είναι γνωστό αν στάλθηκαν οι οδηγίες άφιξης${exitPre}`);
  assert.equal(ev2([preU], { arrivalAutomationOn: false, today: "2026-12-20", now: 3_000_000 }).status, "unconfirmed");
  assert.match(String(ev2([invU], { arrivalAutomationOn: false }).detail), /^Δεν είναι γνωστό αν στάλθηκε η πρόσκληση/);
  assert.equal(ev2([], { arrivalAutomationOn: false }).detail, "Τα αυτόματα μηνύματα άφιξης είναι απενεργοποιημένα — δεν υπάρχει επιβεβαίωση ότι ο πελάτης έλαβε οδηγίες.");
  // (61st review: past check-in, only the invitation unknown / both unknown)
  // (62nd review HIGH-1: an unknown invitation past check-in — named, never «not sent»)
  assert.equal(ev2([invU], { today: "2026-12-20", now: 3_000_000 }).detail, "Η ώρα check-in πέρασε και δεν είναι γνωστό αν στάλθηκε η πρόσκληση για online check-in (που περιέχει τις οδηγίες) — ρωτήστε τον πελάτη ή δείτε τη σελίδα «Αξιοπιστία». Αν ο πελάτης την έλαβε, επιβεβαιώστε το βήμα· αλλιώς στείλτε τις οδηγίες χειροκίνητα και μετά επιβεβαιώστε το.");
  // (62nd review LOW-1: both unknown past check-in — both named; a future arrival never alerts)
  assert.equal(ev2([invU, preU], { today: "2026-12-20", now: 3_000_000 }).detail, "Η ώρα check-in πέρασε και δεν είναι γνωστό αν στάλθηκαν οι οδηγίες άφιξης και η πρόσκληση για online check-in — ρωτήστε τον πελάτη ή δείτε τη σελίδα «Αξιοπιστία». Αν ο πελάτης έλαβε τις οδηγίες ή την πρόσκληση, επιβεβαιώστε το βήμα· αλλιώς στείλτε τις οδηγίες χειροκίνητα και μετά επιβεβαιώστε το.");
  for (const rows of [[invU], [preU], [invU, preU]]) assert.equal(ev2(rows, { today: "2026-12-19", now: 3_000_000 }).status, "unconfirmed");
  // (61st review LOW-4: both unknown — the invitation's exit too)
  assert.ok(String(ev2([invU, preU]).detail).endsWith(" Για την πρόσκληση: αν ο πελάτης δεν την έλαβε, στείλτε τη χειροκίνητα."));
  assert.equal(String(evalInstructions({ ...base, deliveries: [] } as never).detail), "Θα σταλούν από τα αυτόματα μηνύματα.");
  assert.equal(savedEventFlags([]).pre_arrival, false);
  // (46th review LOW-1: two channels — one skipped, one unknown: never «δεν θα σταλούν»)
  for (const order of [["skipped", "uncertain"], ["uncertain", "skipped"]]) {
    assert.match(tail(order.map((st, i) => ({ ...stale, event: "pre_arrival", channel: i ? "whatsapp" : "email", status: st, error: "" }))), /Δεν είναι γνωστό αν στάλθηκαν/);
  }
});

test("45th review LOW-2/LOW-3/NIT-3: the texts after a resend and in the history are the real ones", () => {
  const { retryResultText } = loadModule("lib/journey-retry-text.ts");
  assert.equal(retryResultText(2, "all", true), "Μπήκαν ξανά σε αποστολή: 2.");
  assert.equal(retryResultText(0, "all", true), "Δεν υπήρχε κάτι για αποστολή.");
  assert.equal(retryResultText(1, "one", true), "Μπήκε ξανά σε αποστολή.");
  assert.match(String(retryResultText(0, "one", true)), /^Δεν μπήκε σε αποστολή/, "before the fix: a per-message resend that did nothing said «Μπήκαν ξανά σε αποστολή.»");
  assert.equal(retryResultText(undefined, "one", true), null, "other actions keep their own text");
  // (48th review NIT-2: the step's «Επανάληψη» that queued nothing says so — not «Έγινε νέα προσπάθεια.»)
  assert.match(String(retryResultText(0, "step", true)), /^Έγινε νέος έλεγχος — δεν μπήκε κάτι σε αποστολή/);
  assert.equal(retryResultText(2, "step", true), "Έγινε νέα προσπάθεια — μπήκαν ξανά σε αποστολή: 2.");
  // (50th review LOW-2/LOW-5: the page's whole message, tested)
  const { journeyActionText } = loadModule("lib/journey-retry-text.ts");
  assert.equal(journeyActionText({ confirmed: true, requeued: 2, requeuedInvites: 0 }, "retry", true, true), "Μπήκαν σε αποστολή: 2. Στο μεταξύ το βήμα επιβεβαιώθηκε χειροκίνητα — οι οδηγίες άφιξης που δεν έχουν αρχίσει να στέλνονται δεν θα σταλούν.", "before the fix: «queued» although the confirmation cancels them");
  // (51st review LOW-2: an invitation still goes)
  assert.equal(journeyActionText({ confirmed: true, requeued: 1, requeuedInvites: 1 }, "retry", true, true), "Μπήκαν σε αποστολή: 1. Στο μεταξύ το βήμα επιβεβαιώθηκε χειροκίνητα — η πρόσκληση για online check-in μπήκε κανονικά σε αποστολή.");
  // (52nd review NIT-2: both — no comma splice)
  assert.equal(journeyActionText({ confirmed: true, requeued: 2, requeuedInvites: 1 }, "retry", true, true), "Μπήκαν σε αποστολή: 2. Στο μεταξύ το βήμα επιβεβαιώθηκε χειροκίνητα — η πρόσκληση για online check-in μπήκε κανονικά σε αποστολή· οι οδηγίες άφιξης που δεν έχουν αρχίσει να στέλνονται δεν θα σταλούν.");
  assert.equal(journeyActionText({ confirmed: true }, "retry", true, true), "Το βήμα έχει ήδη επιβεβαιωθεί χειροκίνητα — δεν έγινε τίποτα.");
  assert.equal(journeyActionText({ requeued: 1 }, "retry_messages", true, true), "Μπήκε ξανά σε αποστολή.");
  assert.equal(journeyActionText({ requeued: 3 }, "retry_messages", false, true), "Μπήκαν ξανά σε αποστολή: 3.");
  assert.equal(journeyActionText(null, "confirm", true, true), null, "confirm keeps its own text");
  assert.equal(journeyActionText({ counts: {} } as never, "run", false, true), null);
  const { deliveryReason } = loadModule("lib/delivery-reasons.ts");
  assert.equal(deliveryReason(null), "—");
  assert.equal(deliveryReason("SMTP 451"), "SMTP 451");
  assert.match(String(deliveryReason("PAYMENT_IN_PROGRESS")), /^Σε αναμονή: πληρωμή σε εξέλιξη/);
  assert.equal(STALE_QUEUE_NOTE, "Έμεινε κολλημένο στην ουρά 3 ημέρες ή περισσότερο και δεν στάλθηκε. Ελέγξτε αν χρειάζεται ακόμη πριν το στείλετε.", "never sent — so not «ξανά»");
});

test("39th review LOW-2: the menu badge leaves out the pre-arrival messages of stays confirmed by hand", async () => {
  const db = await freshDb();
  const q = db.query;
  await seed(q);
  const m = await confirmedMatrix(q);
  await q(`UPDATE message_deliveries SET updated_at=$1`, [Date.now() - H]);
  harness.db = db;
  const { reliabilityBadge } = loadModule("lib/reliability.ts");
  const n0 = Number(await reliabilityBadge(o));
  await q(`UPDATE journey_actions SET confirmed_by=NULL WHERE id=$1`, [m.x.id]);
  assert.equal(Number(await reliabilityBadge(o)) - n0, 1, "before the fix: X's failed pre-arrival counted although no list shows it");
});

test("38th review M1: «Επανάληψη όλων» on the reliability page is only for retries — never a choice made for one item", async () => {
  const { retryAllType } = loadModule("lib/reliability-retry-all.ts");
  const mark = { altAction: { type: "mark_sent", id: 7 } }, uncertain = { action: { type: "resend_uncertain", id: 8 }, altAction: { type: "mark_sent", id: 8 } };
  const stuck = (id: number) => ({ action: { type: "retry_delivery", id } });
  assert.equal(retryAllType([mark, { altAction: { type: "mark_sent", id: 9 } }]), null, "two «mark as sent»: no «all»");
  assert.equal(retryAllType([{ action: { type: "mark_sent", id: 1 } }, { action: { type: "mark_sent", id: 2 } }, stuck(3)]), null, "before the fix: «all» sent mark_sent with no id — failed");
  assert.equal(retryAllType([mark, uncertain, stuck(3), stuck(4)]), "retry_delivery");
  assert.equal(retryAllType([stuck(3)]), null, "one alone: its own button");
  // (39th review: every other area keeps its «all» — and actions with no id never count)
  for (const t of ["retry_outbox", "retry_fiscal", "retry_webhook", "retry_alert"]) assert.equal(retryAllType([{ action: { type: t, id: 1 } }, { action: { type: t, id: 2 } }]), t);
  assert.equal(retryAllType([{ action: { type: "resync_ota" } }, { action: { type: "reconcile_now" } }, { action: { type: "retry_outbox", id: 1 } }]), null);
  assert.match(readFileSync("app/pms/reliability/reliability-view.tsx", "utf8"), /const t = retryAllType\(a\.items\); if \(!t\) return null/, "the page uses it, once");
});

test("23rd review NIT: athensTime (TV messages) is right on the clock-change days too", () => {
  const { athensTime } = loadModule("lib/tv-messages-core.ts");
  assert.equal(athensTime("2026-03-29", "02:30"), Date.UTC(2026, 2, 29, 0, 30));
  assert.equal(athensTime("2026-10-25", "02:00"), Date.UTC(2026, 9, 24, 23, 0));
  assert.equal(athensTime("2026-12-20", "11:00"), Date.UTC(2026, 11, 20, 9, 0));
});

test("22nd review NIT: athensMs is right on the clock-change days for times after midnight", () => {
  assert.equal(athensMs("2026-03-29", "02:30"), Date.UTC(2026, 2, 29, 0, 30), "spring: 02:30 EET (before the fix: 01:30)");
  assert.equal(athensMs("2026-10-25", "02:00"), Date.UTC(2026, 9, 24, 23, 0), "autumn: 02:00 EEST (before the fix: 03:00)");
  assert.equal(athensMs("2026-12-20", "11:00"), Date.UTC(2026, 11, 20, 9, 0));
  assert.equal(athensMs("2026-07-20", "11:00"), Date.UTC(2026, 6, 20, 8, 0));
});

/** The harness DB over a real PostgreSQL pool: db() is the pool, withTransaction a real transaction on one client. */
const realDb = (pool: pg.Pool) => ({ pool, tx: async (work: (c: pg.PoolClient) => Promise<unknown>) => {
  const c = await pool.connect();
  try { await c.query("BEGIN"); const r = await work(c); await c.query("COMMIT"); return r; }
  catch (e) { await c.query("ROLLBACK").catch(() => undefined); throw e; } finally { c.release(); }
} }) as never;
const binDir = (() => {
  const base = "/usr/lib/postgresql";
  if (!existsSync(base)) return null;
  for (const v of readdirSync(base).sort().reverse()) if (existsSync(join(base, v, "bin", "initdb"))) return join(base, v, "bin");
  return null;
})();
const asRoot = process.getuid?.() === 0;
const skip = !binDir ? "no PostgreSQL server binaries" : asRoot && spawnSync("id", ["postgres"]).status !== 0 ? "running as root without a postgres user" : false;

test("12th review MED: on real PostgreSQL, the journey welcome racing an UNCOMMITTED move waits for it — nothing left on the old room", { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "corali-journey-race-"));
  chmodSync(dir, 0o777);
  const run = (cmd: string, args: string[]) => execFileSync(asRoot ? "runuser" : cmd, asRoot ? ["-u", "postgres", "--", cmd, ...args] : args, { stdio: "pipe" });
  const port = String(20000 + Math.floor(Math.random() * 20000));
  run(join(binDir!, "initdb"), ["-D", join(dir, "data"), "-A", "trust", "-U", "postgres", "--no-sync"]);
  run(join(binDir!, "pg_ctl"), ["-D", join(dir, "data"), "-o", `-k ${dir} -c listen_addresses='' -p ${port} -c fsync=off`, "-w", "-l", join(dir, "log"), "start"]);
  const pool = new pg.Pool({ host: dir, port: Number(port), user: "postgres", database: "postgres", max: 5 });
  try {
    await pool.query(readFileSync("server/postgres-schema.sql", "utf8"));
    const q: Q = async (s, p = []) => { const r = await pool.query(s, p); return { rows: r.rows, rowCount: r.rowCount ?? 0 }; };
    const { a, b, g } = await seed(q);
    // reception's move: booking updated and the old room vacated — not yet committed
    const mover = await pool.connect();
    await mover.query("BEGIN");
    await mover.query(`SELECT id FROM bookings WHERE owner_id=$1 AND id=$2 FOR UPDATE`, [o, g]); // like the reservations route
    await mover.query(`UPDATE bookings SET room_id=$2,room_assigned_at=$3 WHERE id=$1`, [g, b, Date.now()]);
    const journey = runJourney({ pool, owner: o, now: Date.now(), bookingId: g, force: true });
    // wait until the journey is blocked on the booking row
    let waiting = false;
    for (let i = 0; i < 100 && !waiting; i++) {
      waiting = (await pool.query(`SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND query ILIKE '%FOR SHARE%'`)).rows.length > 0;
      if (!waiting) await new Promise((r) => setTimeout(r, 50));
    }
    await vacateRoom(mover, o, a, g, Date.now());
    await mover.query("COMMIT");
    mover.release();
    await journey;
    assert.ok(waiting, "the journey waited for the move (before the fix it did not wait and placed the welcome on 101)");
    const left = Number((await pool.query(`SELECT count(*)::int n FROM tv_message_rooms WHERE room_id=$1 AND expires_at>$2`, [a, Date.now()])).rows[0].n);
    assert.equal(left, 0, "no live welcome with the guest's name on 101");
    assert.equal(Number((await pool.query(`SELECT count(*)::int n FROM tv_messages m WHERE NOT EXISTS (SELECT 1 FROM tv_message_rooms t WHERE t.message_id=m.id)`)).rows[0].n), 0, "no orphan message");
  } finally {
    await pool.end();
    try { run(join(binDir!, "pg_ctl"), ["-D", join(dir, "data"), "-m", "immediate", "-w", "stop"]); } catch { /* already stopped */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("12th/13th review coverage: on real PostgreSQL, the journey commits FIRST and the move (older «now») still expires its welcome", { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "corali-journey-race2-"));
  chmodSync(dir, 0o777);
  const run = (cmd: string, args: string[]) => execFileSync(asRoot ? "runuser" : cmd, asRoot ? ["-u", "postgres", "--", cmd, ...args] : args, { stdio: "pipe" });
  const port = String(20000 + Math.floor(Math.random() * 20000));
  run(join(binDir!, "initdb"), ["-D", join(dir, "data"), "-A", "trust", "-U", "postgres", "--no-sync"]);
  run(join(binDir!, "pg_ctl"), ["-D", join(dir, "data"), "-o", `-k ${dir} -c listen_addresses='' -p ${port} -c fsync=off`, "-w", "-l", join(dir, "log"), "start"]);
  const pool = new pg.Pool({ host: dir, port: Number(port), user: "postgres", database: "postgres", max: 5 });
  try {
    await pool.query(readFileSync("server/postgres-schema.sql", "utf8"));
    const q: Q = async (s, p = []) => { const r = await pool.query(s, p); return { rows: r.rows, rowCount: r.rowCount ?? 0 }; };
    const { a, b, g } = await seed(q);
    // the move read its «now», then waited; meanwhile the journey stored and committed the welcome (DB clock, later)
    const moveNow = Date.now();
    await new Promise((r) => setTimeout(r, 30));
    await runJourney({ pool, owner: o, now: Date.now(), bookingId: g, force: true, step: "tv_welcome" });
    assert.equal(Number((await pool.query(`SELECT count(*)::int n FROM tv_message_rooms WHERE room_id=$1`, [a])).rows[0].n), 1, "welcome placed on 101");
    const mover = await pool.connect();
    await mover.query("BEGIN");
    await mover.query(`SELECT id FROM bookings WHERE owner_id=$1 AND id=$2 FOR UPDATE`, [o, g]);
    await mover.query(`UPDATE bookings SET room_id=$2,room_assigned_at=$3 WHERE id=$1`, [g, b, moveNow]);
    await vacateRoom(mover, o, a, g, moveNow);
    await mover.query("COMMIT");
    mover.release();
    const left = Number((await pool.query(`SELECT count(*)::int n FROM tv_message_rooms WHERE room_id=$1 AND expires_at>$2`, [a, Date.now()])).rows[0].n);
    assert.equal(left, 0, "the welcome committed first, with a later «now», is expired with the move");
  } finally {
    await pool.end();
    try { run(join(binDir!, "pg_ctl"), ["-D", join(dir, "data"), "-m", "immediate", "-w", "stop"]); } catch { /* already stopped */ }
    rmSync(dir, { recursive: true, force: true });
  }
});


test("27th/29th review: on real PostgreSQL, journey runs released at once put ONE welcome on the TV (first send, again, and «Επανάληψη» racing runs)", { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "corali-journey-race3-"));
  chmodSync(dir, 0o777);
  const run = (cmd: string, args: string[]) => execFileSync(asRoot ? "runuser" : cmd, asRoot ? ["-u", "postgres", "--", cmd, ...args] : args, { stdio: "pipe" });
  const port = String(20000 + Math.floor(Math.random() * 20000));
  run(join(binDir!, "initdb"), ["-D", join(dir, "data"), "-A", "trust", "-U", "postgres", "--no-sync"]);
  run(join(binDir!, "pg_ctl"), ["-D", join(dir, "data"), "-o", `-k ${dir} -c listen_addresses='' -p ${port} -c fsync=off`, "-w", "-l", join(dir, "log"), "start"]);
  const pool = new pg.Pool({ host: dir, port: Number(port), user: "postgres", database: "postgres", max: 8 });
  try {
    await pool.query(readFileSync("server/postgres-schema.sql", "utf8"));
    const q: Q = async (s2, p = []) => { const r = await pool.query(s2, p); return { rows: r.rows, rowCount: r.rowCount ?? 0 }; };
    const { g } = await seed(q);
    await q(`UPDATE tv_screens SET last_seen_at=$1`, [Date.now() + 10 * 60_000]);
    const messages = async () => Number((await q(`SELECT count(*)::int n FROM tv_messages`)).rows[0].n);
    const together = async (now: number) => {
      // a holder of the booking row makes all three runs read their state and then wait at the send, then lets them go
      const holder = await pool.connect();
      await holder.query("BEGIN");
      await holder.query(`SELECT id FROM bookings WHERE owner_id=$1 AND id=$2 FOR UPDATE`, [o, g]);
      const runs = [0, 1, 2].map(() => runJourney({ pool, owner: o, now, bookingId: g, force: true, step: "tv_welcome" }));
      let waiting = 0;
      for (let i = 0; i < 200 && waiting < 3; i++) {
        waiting = (await pool.query(`SELECT count(*)::int n FROM pg_stat_activity WHERE wait_event_type='Lock' AND query ILIKE '%FOR SHARE%'`)).rows[0].n;
        if (waiting < 3) await new Promise((r) => setTimeout(r, 25));
      }
      await holder.query("COMMIT");
      holder.release();
      await Promise.all(runs);
      return waiting;
    };
    assert.equal(await together(Date.now()), 3, "the three runs really overlapped");
    assert.equal(await messages(), 1, "one welcome — the other runs rolled back");
    // (a retry racing a run that SENDS: «33rd review LOW-4» below; runs that all send: the part above)
    // «Επανάληψη» (the real code) on a failed welcome, racing two journey runs. 33rd review LOW-3: deterministic — the TV
    // is off, so the runs (2 h later) re-save the same failed welcome and send nothing, while «Επανάληψη» waits for the
    // booking row; once it goes, it resets that welcome and sends exactly one new one
    await q(`UPDATE tv_screens SET last_seen_at=$1`, [Date.now() - 3 * H]);
    await q(`UPDATE journey_actions SET status='failed' WHERE booking_id=$1 AND step='tv_welcome'`, [g]);
    const id = Number((await q(`SELECT id FROM journey_actions WHERE booking_id=$1 AND step='tv_welcome'`, [g])).rows[0].id);
    harness.db = realDb(pool);
    const { retryJourney } = loadModule("lib/journey.ts");
    const holder = await pool.connect();
    await holder.query("BEGIN");
    await holder.query(`SELECT id FROM bookings WHERE owner_id=$1 AND id=$2 FOR UPDATE`, [o, g]);
    const blocked = async (n: number) => {
      for (let i = 0; i < 200; i++) {
        if ((await pool.query(`SELECT count(*)::int n FROM pg_stat_activity WHERE wait_event_type='Lock' AND query ILIKE '%FOR SHARE%'`)).rows[0].n >= n) return true;
        await new Promise((r) => setTimeout(r, 25));
      }
      return false;
    };
    const all = [retryJourney(o, id, 1)];
    let released = false;
    try {
      assert.ok(await blocked(1), "«Επανάληψη» waits for the booking row");
      const later = Date.now() + 2 * H;
      const runs = [runJourney({ pool, owner: o, now: later, bookingId: g, force: true, step: "tv_welcome" }), runJourney({ pool, owner: o, now: later, bookingId: g, force: true, step: "tv_welcome" })];
      all.push(...runs);
      await Promise.all(runs);
      assert.ok(await blocked(1), "the two runs finished while «Επανάληψη» was still under way (really overlapping)");
      assert.equal(String((await q(`SELECT status FROM journey_actions WHERE id=$1`, [id])).rows[0].status), "failed", "the runs re-saved the failed welcome");
      await holder.query("COMMIT");
      released = true;
    } finally { if (!released) await holder.query("ROLLBACK").catch(() => undefined); }
    holder.release();
    await Promise.all(all);
    assert.equal(await messages(), 2, "exactly one new welcome — not none (retry did nothing) and not two or three");
    assert.equal(Number((await q(`SELECT count(*)::int n FROM tv_message_rooms WHERE seen_at IS NULL AND expires_at>$1`, [Date.now()])).rows[0].n), 1, "and only the new copy live");
    const newest = Number((await q(`SELECT max(id)::int m FROM tv_messages`)).rows[0].m);
    assert.equal(Number((await q(`SELECT message_id FROM tv_message_rooms WHERE seen_at IS NULL AND expires_at>$1`, [Date.now()])).rows[0].message_id), newest);
  } finally {
    await pool.end();
    try { run(join(binDir!, "pg_ctl"), ["-D", join(dir, "data"), "-m", "immediate", "-w", "stop"]); } catch { /* already stopped */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("32nd review LOW-3: on real PostgreSQL, a staff move and «Επανάληψη» of that guest's welcome at the same moment do not deadlock", { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "corali-journey-dl-"));
  chmodSync(dir, 0o777);
  const run = (cmd: string, args: string[]) => execFileSync(asRoot ? "runuser" : cmd, asRoot ? ["-u", "postgres", "--", cmd, ...args] : args, { stdio: "pipe" });
  const port = String(20000 + Math.floor(Math.random() * 20000));
  run(join(binDir!, "initdb"), ["-D", join(dir, "data"), "-A", "trust", "-U", "postgres", "--no-sync"]);
  run(join(binDir!, "pg_ctl"), ["-D", join(dir, "data"), "-o", `-k ${dir} -c listen_addresses='' -p ${port} -c fsync=off -c deadlock_timeout=200ms`, "-w", "-l", join(dir, "log"), "start"]);
  const pool = new pg.Pool({ host: dir, port: Number(port), user: "postgres", database: "postgres", max: 8 });
  try {
    await pool.query(readFileSync("server/postgres-schema.sql", "utf8"));
    const q: Q = async (s2, p = []) => { const r = await pool.query(s2, p); return { rows: r.rows, rowCount: r.rowCount ?? 0 }; };
    const { a, b, g } = await seed(q);
    // a welcome that failed in room A (TV off), its copy still live there
    let t0 = Date.now() - 3 * H;
    while (quietHour(t0) || quietHour(t0 + 40 * 60_000)) t0 -= 30 * 60_000;
    await q(`UPDATE tv_screens SET last_seen_at=$2 WHERE room_id=$1`, [a, t0 - H]);
    await runJourney({ pool: { query: q }, owner: o, now: t0, bookingId: g, force: true, step: "tv_welcome" });
    await runJourney({ pool: { query: q }, owner: o, now: t0 + 40 * 60_000, bookingId: g, force: true, step: "tv_welcome" });
    const id = Number((await q(`SELECT id FROM journey_actions WHERE booking_id=$1 AND step='tv_welcome' AND status='failed'`, [g])).rows[0].id);
    harness.db = realDb(pool);
    const { retryJourney } = loadModule("lib/journey.ts");
    // the staff move (reservations route): booking row FOR UPDATE, then vacateRoom; «Επανάληψη» starts between the
    // expiry of the TV copy and the re-arm of the welcome row
    const mover = await pool.connect();
    let retry: Promise<unknown> | null = null;
    const moverQ = async (sql: string, p?: unknown[]) => {
      if (!retry && /UPDATE journey_actions a SET result_json/.test(sql)) {
        retry = retryJourney(o, id, 1).then(() => "ok", (e: Error) => e);
        for (let i = 0; i < 200; i++) {
          if ((await pool.query(`SELECT count(*)::int n FROM pg_stat_activity WHERE wait_event_type='Lock'`)).rows[0].n >= 1) break;
          await new Promise((r) => setTimeout(r, 25));
        }
      }
      const r = await mover.query(sql, p); return { rows: r.rows, rowCount: r.rowCount ?? 0 };
    };
    let moved: unknown = "ok";
    try {
      await mover.query("BEGIN");
      await mover.query(`SELECT id FROM bookings WHERE owner_id=$1 AND id=$2 FOR UPDATE`, [o, g]);
      await mover.query(`UPDATE bookings SET room_id=$2 WHERE id=$1`, [g, b]);
      await vacateRoom({ query: moverQ }, o, a, g, Date.now());
      await mover.query("COMMIT");
    } catch (e) { moved = e; await mover.query("ROLLBACK").catch(() => undefined); } finally { mover.release(); }
    assert.ok(retry, "«Επανάληψη» ran during the move");
    const retried = await retry;
    assert.equal(String(moved), "ok", "before the fix: one of the two was aborted (deadlock detected)");
    assert.equal(String(retried), "ok", "before the fix: one of the two was aborted (deadlock detected)");
    assert.deepEqual((await q(`SELECT room_id FROM tv_message_rooms WHERE seen_at IS NULL AND expires_at>$1`, [Date.now()])).rows.map((r) => Number(r.room_id)).filter((r) => r === a), [], "nothing left on room A's TV");
  } finally {
    await pool.end();
    try { run(join(binDir!, "pg_ctl"), ["-D", join(dir, "data"), "-m", "immediate", "-w", "stop"]); } catch { /* already stopped */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("33rd review LOW-4: on real PostgreSQL, «Επανάληψη» and a run re-sending the same welcome to the new room (old copy expired) do not deadlock", { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "corali-journey-dl2-"));
  chmodSync(dir, 0o777);
  const run = (cmd: string, args: string[]) => execFileSync(asRoot ? "runuser" : cmd, asRoot ? ["-u", "postgres", "--", cmd, ...args] : args, { stdio: "pipe" });
  const port = String(20000 + Math.floor(Math.random() * 20000));
  run(join(binDir!, "initdb"), ["-D", join(dir, "data"), "-A", "trust", "-U", "postgres", "--no-sync"]);
  run(join(binDir!, "pg_ctl"), ["-D", join(dir, "data"), "-o", `-k ${dir} -c listen_addresses='' -p ${port} -c fsync=off -c deadlock_timeout=200ms`, "-w", "-l", join(dir, "log"), "start"]);
  const pool = new pg.Pool({ host: dir, port: Number(port), user: "postgres", database: "postgres", max: 8 });
  try {
    await pool.query(readFileSync("server/postgres-schema.sql", "utf8"));
    const q: Q = async (s2, p = []) => { const r = await pool.query(s2, p); return { rows: r.rows, rowCount: r.rowCount ?? 0 }; };
    const { a, b, g } = await seed(q);
    // a welcome that failed in room A (TV off); the guest moved to B by an OTA change (copy in A still live)
    const { id } = await failedThenOtaMove(q, a, b, g);
    harness.db = realDb(pool);
    const { retryJourney } = loadModule("lib/journey.ts");
    // the run sends the welcome to B and expires A's copy in its transaction; «Επανάληψη» starts just before its
    // compare-and-swap and is let run until it finishes or waits for a lock
    let retry: Promise<unknown> | null = null;
    const hooked = {
      query: pool.query.bind(pool),
      connect: async () => {
        const c = await pool.connect();
        return {
          release: () => c.release(),
          query: async (sql: string, p?: unknown[]) => {
            if (!retry && /UPDATE journey_actions SET result_json=\$4/.test(sql)) {
              let settled = false;
              retry = retryJourney(o, id, 1).then(() => "ok", (e: Error) => e).finally(() => { settled = true; });
              for (let i = 0; i < 200 && !settled; i++) {
                if ((await pool.query(`SELECT count(*)::int n FROM pg_stat_activity WHERE wait_event_type='Lock'`)).rows[0].n >= 1) break;
                await new Promise((r) => setTimeout(r, 25));
              }
            }
            return c.query(sql, p);
          },
        };
      },
    };
    const ran = await runJourney({ pool: hooked as never, owner: o, bookingId: g, force: true, step: "tv_welcome" }).then(() => "ok", (e: Error) => e);
    assert.ok(retry, "«Επανάληψη» ran during the send");
    const retried = await retry;
    // (34th review LOW-3: this guards the 32nd review's order in the send — the old room's copies expired AFTER the
    // compare-and-swap; with them expired before it, as up to 24f0a01, this deadlocks)
    assert.equal(String(ran), "ok", "with the send's old order: one of the two was aborted (deadlock detected)");
    assert.equal(String(retried), "ok", "with the send's old order: one of the two was aborted (deadlock detected)");
    const live = (await q(`SELECT room_id FROM tv_message_rooms WHERE seen_at IS NULL AND expires_at>$1`, [Date.now()])).rows.map((r) => Number(r.room_id));
    assert.deepEqual(live, [b], "one welcome live, in the guest's room — nothing left on room A");
  } finally {
    await pool.end();
    try { run(join(binDir!, "pg_ctl"), ["-D", join(dir, "data"), "-m", "immediate", "-w", "stop"]); } catch { /* already stopped */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("65th review MED-2: a failed message switched off is never queued again — not by the journey, not by «Επανάληψη»", async () => {
  const db = await freshDb();
  const q = db.query;
  await seed(q);
  await q(`INSERT INTO message_automation_settings(owner_id,enabled,events_json,updated_at) VALUES($1,1,'{"pre_arrival":false,"checkin":true}',1) ON CONFLICT (owner_id) DO UPDATE SET enabled=1,events_json=EXCLUDED.events_json`, [o]);
  harness.db = db;
  const { retryJourney } = loadModule("lib/journey.ts");
  const x = await arrivalWithFailedInstructions(q, "X");
  const now = Date.now();
  await q(`UPDATE message_deliveries SET status='failed',attempts=5,last_error='SMTP 451',updated_at=$2 WHERE booking_id=$1`, [x.g, now]);
  await q(`INSERT INTO message_deliveries(owner_id,booking_id,event_key,channel,scheduled_at,status,attempts,last_error,created_at,updated_at) VALUES($1,$2,'checkin','whatsapp',1,'failed',5,'WA 131',1,$3)`, [o, x.g, now]);
  const rows = async () => (await q(`SELECT event_key,status FROM message_deliveries WHERE booking_id=$1 ORDER BY event_key`, [x.g])).rows.map((r) => `${r.event_key}:${r.status}`);
  await runJourney({ pool: { query: q }, owner: o, now: Date.now(), bookingId: x.g, force: true, step: "msg_instructions" });
  assert.deepEqual(await rows(), ["checkin:pending", "pre_arrival:failed"], "before the fix: the instructions were queued too — the sender skips them and they vanish");
  const step = (await q(`SELECT status,alerted_at FROM journey_actions WHERE id=$1`, [x.id])).rows[0];
  assert.equal(step.status, "failed"); assert.notEqual(step.alerted_at, null, "reception alerted for the instructions at once");
  // (67th review LOW-4: the worker counts which messages the retry included)
  assert.deepEqual(JSON.parse(String((await q(`SELECT result_json FROM journey_actions WHERE id=$1`, [x.id])).rows[0].result_json)).retriedCounts, { checkin: 1 });
  await q(`UPDATE message_deliveries SET status='failed',attempts=5,last_error='WA 131',updated_at=$2 WHERE booking_id=$1 AND event_key='checkin'`, [x.g, now]);
  const res = await retryJourney(o, x.id, 1) as { requeued?: number };
  assert.deepEqual(await rows(), ["checkin:pending", "pre_arrival:failed"], "before the fix: «Επανάληψη» queued the switched-off instructions");
  assert.equal(res.requeued, 1);
  // a second run: still failed, reception told once, the journey's count goes up
  const notes = async () => Number((await q(`SELECT count(*) n FROM pms_notifications WHERE owner_id=$1 AND title_el LIKE '%Maria P%'`, [o])).rows[0].n);
  const n0 = await notes();
  await q(`UPDATE message_deliveries SET status='failed',attempts=5,last_error='WA 131',updated_at=$2 WHERE booking_id=$1 AND event_key='checkin'`, [x.g, now]);
  await runJourney({ pool: { query: q }, owner: o, now: Date.now(), bookingId: x.g, force: true, step: "msg_instructions" });
  assert.equal((await q(`SELECT status FROM journey_actions WHERE id=$1`, [x.id])).rows[0].status, "failed");
  assert.equal(await notes(), n0, "no second alert");
  // (66th review LOW-5: both stuck, the instructions off — «Επανάληψη» sends the stuck invitation, which the step names)
  await q(`UPDATE message_deliveries SET status='failed',attempts=5,last_error=$2,updated_at=$3 WHERE booking_id=$1`, [x.g, STALE_QUEUE, now]);
  const res2 = await retryJourney(o, x.id, 1) as { requeued?: number };
  assert.deepEqual(await rows(), ["checkin:pending", "pre_arrival:failed"], "before the fix: nothing requeued — the stuck invitation could never be retried");
  assert.equal(res2.requeued, 1);
  // (67th review MED-1: a copy of the invitation of unknown result — «Επανάληψη» sends nothing, as the step says)
  await q(`UPDATE message_deliveries SET status='failed',attempts=5,last_error=$2,updated_at=$3 WHERE booking_id=$1`, [x.g, STALE_QUEUE, now]);
  await q(`INSERT INTO message_deliveries(owner_id,booking_id,event_key,channel,scheduled_at,status,attempts,last_error,created_at,updated_at) VALUES($1,$2,'checkin','email',1,'uncertain',1,NULL,1,$3)`, [o, x.g, now]);
  const res4 = await retryJourney(o, x.id, 1) as { requeued?: number };
  assert.equal(res4.requeued ?? 0, 0);
  await q(`DELETE FROM message_deliveries WHERE booking_id=$1 AND status='uncertain'`, [x.g]);
  // no settings saved (automation off): nothing queued — a resend would be skipped
  await q(`DELETE FROM message_automation_settings WHERE owner_id=$1`, [o]);
  await q(`UPDATE message_deliveries SET status='failed',attempts=5,last_error='SMTP 451',updated_at=$2 WHERE booking_id=$1`, [x.g, now]);
  const res3 = await retryJourney(o, x.id, 1) as { requeued?: number };
  assert.deepEqual(await rows(), ["checkin:failed", "pre_arrival:failed"]); assert.equal(res3.requeued ?? 0, 0);
});

test("71st review NIT-5: a step saved mid-retry by older code (no per-message counts) is seeded from its retries, plus what is queued now", async () => {
  const db = await freshDb();
  const q = db.query;
  await seed(q);
  await q(`INSERT INTO message_automation_settings(owner_id,enabled,events_json,updated_at) VALUES($1,1,'{"pre_arrival":true,"checkin":true}',1) ON CONFLICT (owner_id) DO UPDATE SET enabled=1,events_json=EXCLUDED.events_json`, [o]);
  harness.db = db;
  const x = await arrivalWithFailedInstructions(q, "Y");
  const now = Date.now();
  await q(`UPDATE message_deliveries SET status='failed',attempts=5,last_error='SMTP 451',updated_at=$2 WHERE booking_id=$1`, [x.g, now]);
  await q(`INSERT INTO message_deliveries(owner_id,booking_id,event_key,channel,scheduled_at,status,attempts,last_error,created_at,updated_at) VALUES($1,$2,'checkin','whatsapp',1,'failed',5,'WA 131',1,$3)`, [o, x.g, now]);
  await q(`UPDATE journey_actions SET result_json=$2 WHERE id=$1`, [x.id, JSON.stringify({ retries: 1 })]);
  await runJourney({ pool: { query: q }, owner: o, now: Date.now(), bookingId: x.g, force: true, step: "msg_instructions" });
  const r = JSON.parse(String((await q(`SELECT result_json FROM journey_actions WHERE id=$1`, [x.id])).rows[0].result_json));
  assert.equal(r.retries, 2);
  assert.deepEqual(r.retriedCounts, { pre_arrival: 2, checkin: 2 }, "the earlier retry counted for both, plus this one");
  assert.deepEqual((await q(`SELECT event_key,status FROM message_deliveries WHERE booking_id=$1 ORDER BY event_key`, [x.g])).rows.map((x) => `${x.event_key}:${x.status}`), ["checkin:pending", "pre_arrival:pending"]);
});
