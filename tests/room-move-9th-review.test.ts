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
