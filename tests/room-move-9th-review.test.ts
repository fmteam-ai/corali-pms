// 9th independent review 15/12/2026: older code that took «booking.room_id = the room» as «the guest who was in the
// room» — after a mid-stay move (reception or upgrade) the room left behind and the new room must both be right.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { vacateRoom } from "../scripts/room-vacate.mjs";
import { runJourney } from "../scripts/journey-worker.mjs";
import { loadActionRows } from "../scripts/action-center-load.mjs";
import { turnoverBoard } from "../scripts/turnover-core.mjs";
import { staffInRoom } from "../scripts/tv-account-registry.mjs";

const o = "hotel-corali", H = 3_600_000;
type Row = Record<string, unknown>;
const athens = (ms: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Athens", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));

async function setup() {
  const db = new PGlite();
  await db.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const q = async (s: string, p: unknown[] = []) => { const r = await db.query<Row>(s, p); return { rows: r.rows, rowCount: Math.max(r.rows.length, r.affectedRows ?? 0) }; };
  const pool = { query: q };
  const room = async (code: string, privacy = 1) => {
    const id = Number((await q(`INSERT INTO rooms(owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,$2,'qa',2,1,10000,'clean') RETURNING id`, [o, code])).rows[0].id);
    const screen = Number((await q(`INSERT INTO tv_screens(owner_id,room_id,token,created_at,active,privacy_clear,privacy_executor,last_seen_at) VALUES($1,$2,$3,1,1,$4,'tv_agent',$5) RETURNING id`, [o, id, `tok-${code}-abcdefghijklmnop`, privacy, Date.now()])).rows[0].id);
    return { id, screen };
  };
  const bk = async (ref: string, status: string, roomId: number, x: { inAt?: number; outAt?: number | null; assignedAt?: number; ci?: string; co?: string } = {}) => Number((await q(
    `INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at,checked_out_at,room_assigned_at) VALUES($1,$2,'John Smith',$3,$4,$5,$6,1,0,1,$7,$8,$9) RETURNING id`,
    [o, ref, x.ci ?? athens(Date.now()), x.co ?? athens(Date.now() + 48 * H), status, roomId, x.inAt ?? Date.now() - 2 * H, x.outAt ?? null, x.assignedAt ?? 0])).rows[0].id);
  const move = (b: number, from: number, to: number | null, at: number) => q(`INSERT INTO reservation_audit(owner_id,booking_id,actor_id,action,before_json,after_json,created_at) VALUES($1,$2,'1','move',$3,$4,$5)`, [o, b, JSON.stringify({ status: "checked_in", room_id: from }), JSON.stringify({ status: "checked_in", room_id: to }), at]);
  return { q, pool, room, bk, move };
}

test("MED-1: vacating a room expires the unseen TV messages sent to it (welcome, «until check-out» notes) — seen ones and later ones are untouched", async () => {
  const { q, room, bk } = await setup();
  const a = await room("101");
  const g = await bk("G", "checked_in", a.id);
  const now = Date.now();
  const msg = async (createdAt: number, expires: number, seen: number | null) => {
    const m = Number((await q(`INSERT INTO tv_messages(owner_id,body_json,urgent,created_at) VALUES($1,'{}',0,$2) RETURNING id`, [o, createdAt])).rows[0].id);
    await q(`INSERT INTO tv_message_rooms(message_id,owner_id,room_id,expires_at,seen_at) VALUES($1,$2,$3,$4,$5)`, [m, o, a.id, expires, seen]);
    return m;
  };
  const welcome = await msg(now - H, now + 12 * H, null);          // «Welcome, John!» never seen
  const note = await msg(now - 30 * 60_000, now + 3 * 24 * H, null); // «until check-out» = the BOOKING's check-out
  const seen = await msg(now - 2 * H, now + 5 * H, now - H);
  const later = await msg(now + 60_000, now + 5 * H, null);         // sent after the move (to the next guest)
  await vacateRoom({ query: q }, o, a.id, g, now);
  const exp = async (m: number) => Number((await q(`SELECT expires_at FROM tv_message_rooms WHERE message_id=$1`, [m])).rows[0].expires_at);
  // before the fix: both stayed live on the room's TV for the next guest (the note for 3 days)
  assert.equal(await exp(welcome), now);
  assert.equal(await exp(note), now);
  assert.equal(await exp(seen), now + 5 * H);
  assert.equal(await exp(later), now + 5 * H);
});

test("MED-1: the journey welcome follows a guest moved before seeing it — sent again to the new room's TV", async () => {
  const { q, pool, room, bk } = await setup();
  const a = await room("101"), b = await room("102");
  const g = await bk("G", "checked_in", a.id, { inAt: Date.now() - H });
  const now = Date.now();
  await runJourney({ pool, owner: o, now, bookingId: g, force: true });
  const sent = (await q(`SELECT t.room_id FROM tv_message_rooms t JOIN tv_messages m ON m.id=t.message_id WHERE m.owner_id=$1`, [o])).rows.map((r) => Number(r.room_id));
  assert.deepEqual(sent, [a.id], "welcome sent to 101");
  await q(`UPDATE bookings SET room_id=$2,room_assigned_at=$3 WHERE id=$1`, [g, b.id, now + 60_000]); // moved to 102, unseen
  await q(`UPDATE tv_screens SET last_seen_at=$2 WHERE room_id=$1`, [b.id, now + 6 * 60_000]);
  await runJourney({ pool, owner: o, now: now + 6 * 60_000, bookingId: g, force: true });
  const rooms = (await q(`SELECT t.room_id FROM tv_message_rooms t JOIN tv_messages m ON m.id=t.message_id WHERE m.owner_id=$1 ORDER BY t.room_id`, [o])).rows.map((r) => Number(r.room_id));
  // before the fix: never re-sent (and «seen» was looked up in 102, so it never confirmed)
  assert.deepEqual(rooms, [a.id, b.id]);
});

test("LOW-1: the Action Center lists a move-out of a TV room with no clearing record, like the privacy panel", async () => {
  const { q, room, bk, move } = await setup();
  const a = await room("101", 0), b = await room("102", 0);
  const g = await bk("G", "checked_in", b.id);
  await move(g, a.id, b.id, Date.now() - 10 * 60_000);
  const rows = await loadActionRows(q, o, Date.now()) as { input: { uncovered: Row[] }; failed: string[] };
  assert.deepEqual(rows.failed, [], "no query failed");
  const unc = rows.input.uncovered;
  // before the fix: only check-outs were departures — the move-out of 101 never appeared
  assert.deepEqual(unc.map((r) => [r.bookingId, r.room]), [[g, "101"]]);
});

test("LOW-2: the turnover board sees a guest moved INTO the room after the check-out as «occupied»", async () => {
  const { pool, room, bk } = await setup();
  const a = await room("101");
  await room("103"); // Y's first room
  const now = Date.now();
  const out = await bk("OUT", "checked_out", a.id, { inAt: now - 30 * H, outAt: now - 3 * H, ci: athens(now - 30 * H), co: athens(now) });
  // Y checked in to 103 yesterday, moved into 101 an hour ago (keeps the check-in time of 103)
  await bk("Y", "checked_in", a.id, { inAt: now - 20 * H, assignedAt: now - H });
  const board = await turnoverBoard({ pool, owner: o, now });
  const t = (board.turnovers as Row[]).find((x) => Number(x.bookingId) === out)!;
  // before the fix: Y's check-in (before the check-out) was not «after», so the room looked empty
  assert.equal((t.current as Row).state, "occupied");
});

test("NIT: staffInRoom counts an old service row with no room for the room the guest was in BEFORE moving", async () => {
  const { q, room, bk, move } = await setup();
  const a = await room("101"), b = await room("102");
  const now = Date.now();
  const g = await bk("G", "checked_in", b.id, { inAt: now - 10 * H });
  await move(g, a.id, b.id, now - 2 * H);
  await q(`INSERT INTO housekeeping_service_done(owner_id,booking_id,service,date,room_id,done_at) VALUES($1,$2,'towels',$3,NULL,$4)`, [o, g, athens(now), now - 5 * H]);
  // before the fix: the row was taken for 102 (the booking's room now) — staff presence in 101 was missed
  assert.equal(await staffInRoom({ query: q }, { owner: o, screenId: a.screen, from: now - 6 * H, to: now - 4 * H, now }), true);
});

test("NIT: root causes attribute a maintenance notice to the guest in the room WHEN it was reported (moved-in later: no; moved-out later: yes)", async () => {
  const { q, room, bk, move } = await setup();
  const src = readFileSync("scripts/root-cause-core.mjs", "utf8");
  const sql = /soft\("maintenance", `(SELECT m\.id[\s\S]*?)`/.exec(src)![1];
  const a = await room("101"), b = await room("102");
  const now = Date.now();
  const leaver = await bk("LEAVER", "checked_in", b.id, { inAt: now - 10 * H });
  await move(leaver, a.id, b.id, now - 2 * H); // was in 101 until 2 h ago
  await q(`INSERT INTO maintenance_notices(owner_id,room_id,description,reported_at) VALUES($1,$2,'AC noisy',$3)`, [o, a.id, now - 4 * H]);
  const at = async () => (await q(sql, [o, now - 24 * H])).rows.map((r) => r.booking_id === null ? null : Number(r.booking_id));
  assert.deepEqual(await at(), [leaver], "the guest who was in 101 then");
  // a guest moved INTO 101 after the report is not the one who reported it
  await bk("NEWCOMER", "checked_in", a.id, { inAt: now - 20 * H, assignedAt: now - H });
  assert.deepEqual(await at(), [leaver]);
});

test("NIT: room climate «A/C on since» starts when the guest got THIS room", () => {
  assert.match(readFileSync("scripts/room-climate-worker.mjs", "utf8"), /SELECT GREATEST\(b\.checked_in_at,COALESCE\(b\.room_assigned_at,0\)\) FROM bookings b WHERE b\.owner_id=c\.owner_id AND b\.room_id=c\.room_id AND b\.status='checked_in'/);
});

test("10th review MED-1/2: check-out keeps another checked-in guest's messages, hotel-wide notices, and messages from before the leaving guest arrived", async () => {
  const { q, room, bk, move } = await setup();
  const a = await room("101"), b = await room("102"), c = await room("103");
  const now = Date.now();
  const send = async (createdAt: number, rooms: number[], toAll = 0) => {
    const m = Number((await q(`INSERT INTO tv_messages(owner_id,body_json,urgent,created_at,to_all) VALUES($1,'{}',0,$2,$3) RETURNING id`, [o, createdAt, toAll])).rows[0].id);
    for (const r of rooms) await q(`INSERT INTO tv_message_rooms(message_id,owner_id,room_id,expires_at) VALUES($1,$2,$3,$4)`, [m, o, r, now + 5 * H]);
    return m;
  };
  const exp = async (m: number, r: number) => Number((await q(`SELECT expires_at FROM tv_message_rooms WHERE message_id=$1 AND room_id=$2`, [m, r])).rows[0].expires_at);
  // X leaves 101 (checked in 10 h ago); a message for X, a notice to all rooms, one sent before X arrived
  const x = await bk("X", "checked_out", a.id, { inAt: now - 10 * H, outAt: now });
  const forX = await send(now - 2 * H, [a.id]);
  const pool = await send(now - H, [a.id, b.id, c.id], 1); // sent to ALL rooms
  const family = await send(now - H, [a.id, b.id]);          // «taxi at 10:00» to the family's two rooms (11th review)
  const before = await send(now - 12 * H, [a.id]);
  await vacateRoom({ query: q }, o, a.id, x, now);
  assert.equal(await exp(forX, a.id), now, "X's own message expires");
  assert.equal(await exp(pool, a.id), now + 5 * H, "a notice to ALL rooms is the hotel's — kept for the arriving guest");
  assert.equal(await exp(family, a.id), now, "a note to the family's chosen rooms is theirs — it leaves with them");
  assert.equal(await exp(before, a.id), now + 5 * H, "sent before X was in the room — not X's");
  // a forgotten check-out corrected: Z is still checked in to 102 when W (who stayed past their date) is checked out
  const w = await bk("W", "checked_out", b.id, { inAt: now - 40 * H, outAt: now });
  await bk("Z", "checked_in", b.id, { inAt: now - 3 * H });
  const forZ = await send(now - H, [b.id]);
  await vacateRoom({ query: q }, o, b.id, w, now);
  assert.equal(await exp(forZ, b.id), now + 5 * H, "Z (in the room now) keeps their messages");
  // a guest moved INTO 103 an hour ago and out now: only what was sent since they came in
  const y = await bk("Y", "checked_in", a.id, { inAt: now - 20 * H });
  await move(y, b.id, c.id, now - H); // into 103 an hour ago …
  await move(y, c.id, a.id, now);     // … and out of 103 to 101 now
  const toY = await send(now - 30 * 60_000, [c.id]), older = await send(now - 2 * H, [c.id]);
  await vacateRoom({ query: q }, o, c.id, y, now);
  assert.equal(await exp(toY, c.id), now);
  assert.equal(await exp(older, c.id), now + 5 * H, "before Y moved in");
});

test("10th review LOW-1: a notice is not blamed on a guest who moved into the room only after it was reported", async () => {
  const { q, room, bk, move } = await setup();
  const src = readFileSync("scripts/root-cause-core.mjs", "utf8");
  const sql = /soft\("maintenance", `(SELECT m\.id[\s\S]*?)`/.exec(src)![1];
  const s = await room("201"), r = await room("202"), t = await room("203");
  const now = Date.now();
  // in S from 50 h ago, moved into R 30 h ago, out of R to T 5 h ago
  const g = await bk("G", "checked_in", t.id, { inAt: now - 50 * H });
  await move(g, s.id, r.id, now - 30 * H);
  await q(`UPDATE reservation_audit SET created_at=$2 WHERE booking_id=$1`, [g, now - 30 * H]);
  await q(`INSERT INTO reservation_audit(owner_id,booking_id,actor_id,action,before_json,after_json,created_at) VALUES($1,$2,'1','move',$3,$4,$5)`, [o, g, JSON.stringify({ status: "checked_in", room_id: r.id, room_assigned_at: now - 30 * H }), JSON.stringify({ status: "checked_in", room_id: t.id }), now - 5 * H]);
  await q(`INSERT INTO maintenance_notices(owner_id,room_id,description,reported_at) VALUES($1,$2,'AC noisy',$3)`, [o, r.id, now - 40 * H]); // before G was in R
  await q(`INSERT INTO maintenance_notices(owner_id,room_id,description,reported_at) VALUES($1,$2,'TV broken',$3)`, [o, r.id, now - 10 * H]); // while G was in R
  const rows = (await q(sql + " ORDER BY m.reported_at", [o, now - 72 * H])).rows.map((x) => x.booking_id === null ? null : Number(x.booking_id));
  assert.deepEqual(rows, [null, g]);
});

test("10th review NIT: a forced journey re-run never re-sends a welcome the guest already saw in their old room", async () => {
  const { q, pool, room, bk } = await setup();
  const a = await room("101"), b = await room("102");
  const g = await bk("G", "checked_in", a.id, { inAt: Date.now() - H });
  const now = Date.now();
  await runJourney({ pool, owner: o, now, bookingId: g, force: true });
  await q(`UPDATE tv_message_rooms SET seen_at=$1`, [now + 60_000]); // seen in 101
  await q(`UPDATE bookings SET room_id=$2,room_assigned_at=$3 WHERE id=$1`, [g, b.id, now + 120_000]);
  await runJourney({ pool, owner: o, now: now + 6 * 60_000, bookingId: g, force: true });
  assert.equal(Number((await q(`SELECT count(*)::int n FROM tv_messages WHERE owner_id=$1`, [o])).rows[0].n), 1);
});

test("11th review NIT: the journey never leaves the welcome (with the guest's name) on a room the guest was moved out of meanwhile", async () => {
  const { q, room, bk } = await setup();
  const a = await room("101"), b = await room("102");
  const g = await bk("G", "checked_in", a.id, { inAt: Date.now() - H });
  // the move commits between the journey's read of the booking and its locked re-check before the welcome is stored
  // (12th review: the re-check takes the row lock, so a move still in progress is waited for — real-PG test in
  // room-move-12th-review.test.ts)
  const racing = { query: async (s: string, p: unknown[] = []) => {
    if (s.includes("FOR SHARE")) await q(`UPDATE bookings SET room_id=$2,room_assigned_at=$3 WHERE id=$1`, [g, b.id, Date.now()]);
    return q(s, p);
  } };
  await runJourney({ pool: racing, owner: o, now: Date.now(), bookingId: g, force: true });
  assert.equal(Number((await q(`SELECT count(*)::int n FROM tv_message_rooms WHERE room_id=$1`, [a.id])).rows[0].n), 0, "nothing left on 101");
  assert.equal(Number((await q(`SELECT count(*)::int n FROM tv_messages`)).rows[0].n), 0, "no orphan message");
});

test("11th review: a reception message to ALL rooms is stored as the hotel's (to_all), to chosen rooms as the guests'", () => {
  assert.match(readFileSync("lib/tv-messages.ts", "utf8"), /wake,to_all\) VALUES\([^)]*\$11\) RETURNING id`, \[[^\]]*roomIds === "all" \? 1 : 0\]/);
});
