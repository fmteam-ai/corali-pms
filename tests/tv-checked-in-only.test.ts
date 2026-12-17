// Owner 17/12/2026: «αυτό το βγάζει χωρίς check in, το βγάζει μόλις γίνει η κράτηση» — the room TV serves a guest only
// once checked in. One rule (lib/tv-stay) for the screen, requests, in-stay answers, messages to rooms and the staff
// room picker; at a same-day turnover the departing checked-in guest until check-out time, never the arriving guest
// who is only booked. Real schema (PGlite) + the shipped modules.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { roomStay } from "../lib/tv-stay.ts";
import { vacateRoom } from "../scripts/room-vacate.mjs";
import { messageExpiry } from "../lib/tv-messages-core.ts";
import { freshDb, harness, loadModule, OWNER as o, type Q } from "./helpers/route-harness.ts";

const D = 86_400_000;
const athens = (ms: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Athens", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
const today = athens(Date.now()), yesterday = athens(Date.now() - D), tomorrow = athens(Date.now() + D), later = athens(Date.now() + 3 * D);

async function seed(q: Q, checkOutTime = "11:00") {
  const room = Number((await q(`INSERT INTO rooms(owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,'112','qa',2,1,10000,'clean') RETURNING id`, [o])).rows[0].id);
  const token = "tok-112-abcdefghijklmnopqrst";
  await q(`INSERT INTO tv_screens(owner_id,room_id,token,created_at,active,last_seen_at) VALUES($1,$2,$3,1,1,$4)`, [o, room, token, Date.now()]);
  await q(`INSERT INTO tv_settings(owner_id,settings_json,updated_at) VALUES($1,$2,1)`, [o, JSON.stringify({ checkOutTime })]);
  const bk = async (ref: string, status: string, ci: string, co: string, email: string) => Number((await q(
    `INSERT INTO bookings(owner_id,reference,guest_name,guest_email,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,1,0,1,$9) RETURNING id`,
    [o, ref, `Guest ${ref}`, email, ci, co, status, room, status === "checked_in" ? Date.now() - D : null])).rows[0].id);
  const A = await bk("A", "checked_in", yesterday, today, "a@example.test"); // leaving today
  const B = await bk("B", "confirmed", today, later, "b@example.test"); // arriving today, not checked in yet
  return { room, token, A, B };
}

test("roomStay: the departing checked-in guest until check-out time; then nobody while the next guest is only booked; then the next guest once checked in", async () => {
  const db = await freshDb();
  const { room, A, B } = await seed(db.query);
  assert.equal(Number((await roomStay(db.c, o, room, today, "09:30"))?.id), A);
  assert.equal(await roomStay(db.c, o, room, today, "11:30"), null, "a confirmed booking is not welcomed");
  assert.equal(await roomStay(db.c, o, room, tomorrow, "15:00"), null, "not mid-stay either, until check-in");
  await db.query(`UPDATE bookings SET status='checked_in' WHERE id=$1`, [B]);
  assert.equal(Number((await roomStay(db.c, o, room, today, "11:30"))?.id), B);
  assert.equal(Number((await roomStay(db.c, o, room, today, "09:30"))?.id), A, "both checked in: the departing guest first, until check-out time");
  await db.pg.close();
});

test("TV request at a same-day turnover belongs to the departing checked-in guest, never to the booked arriving guest (name, booking, guest preferences)", async () => {
  const db = await freshDb(); harness.db = db;
  const { token, A, B } = await seed(db.query, "23:59"); // before check-out time all day: A is shown
  const { createTvRequest } = loadModule("lib/tv-requests.ts");
  assert.deepEqual(await createTvRequest(token, "pillows"), { recorded: true, dnd: false });
  const r = (await db.query(`SELECT booking_id FROM tv_requests WHERE owner_id=$1`, [o])).rows;
  assert.deepEqual(r.map((x) => Number(x.booking_id)), [A]);
  const note = String((await db.query(`SELECT title_el FROM pms_notifications WHERE owner_id=$1 ORDER BY id DESC LIMIT 1`, [o])).rows[0]?.title_el ?? "");
  assert.match(note, /Guest A/); assert.doesNotMatch(note, /Guest B/);
  const prefs = (await db.query(`SELECT email FROM guest_preferences WHERE owner_id=$1 ORDER BY email`, [o])).rows.map((x) => String(x.email));
  assert.deepEqual(prefs, ["a@example.test"], "the pillows go to the departing guest's profile, not the arriving guest's");
  void B;
  await db.pg.close();
});

test("after check-out time with the next guest only booked, the TV accepts no request (nobody is in house)", async () => {
  const db = await freshDb(); harness.db = db;
  const { token } = await seed(db.query, "00:00"); // check-out time already passed today
  const { createTvRequest } = loadModule("lib/tv-requests.ts");
  assert.equal(await createTvRequest(token, "towels"), null);
  assert.equal((await db.query(`SELECT count(*)::int n FROM tv_requests WHERE owner_id=$1`, [o])).rows[0].n, 0);
  await db.pg.close();
});

test("«until check-out» message to a room: the check-out of the guest the TV shows (departing guest), not of another checked-in or booked guest", async () => {
  const db = await freshDb(); harness.db = db;
  const { room, B } = await seed(db.query, "23:59");
  await db.query(`UPDATE bookings SET status='checked_in' WHERE id=$1`, [B]); // the next guest checked in early
  const { sendTvMessage } = loadModule("lib/tv-messages.ts");
  const before = Date.now();
  const m = await sendTvMessage(o, 1, { el: "Σημείωμα" }, [room], "checkout", false);
  const exp = Number((await db.query(`SELECT expires_at FROM tv_message_rooms WHERE message_id=$1`, [m.id])).rows[0].expires_at);
  const wantA = messageExpiry("checkout", before, today, today, "23:59"), wantB = messageExpiry("checkout", before, today, later, "23:59");
  assert.ok(Math.abs(exp - wantA) < 5_000, `expires at the departing guest's check-out (${exp} vs ${wantA})`);
  assert.ok(exp < wantB, "never runs into the next guest's stay");
  await db.pg.close();
});

test("«Do not disturb»: a late check-out of the previous guest keeps the DND of the guest already checked in; a room left empty is cleared", async () => {
  const db = await freshDb();
  const { room, A, B } = await seed(db.query);
  await db.query(`UPDATE bookings SET status='checked_in' WHERE id=$1`, [B]);
  await db.query(`UPDATE tv_screens SET dnd_since=123 WHERE owner_id=$1 AND room_id=$2`, [o, room]);
  await vacateRoom(db.c, o, room, A, Date.now());
  assert.equal(Number((await db.query(`SELECT dnd_since FROM tv_screens WHERE room_id=$1`, [room])).rows[0].dnd_since), 123, "B's DND stays");
  await db.query(`UPDATE bookings SET status='checked_out' WHERE id IN ($1,$2)`, [A, B]);
  await vacateRoom(db.c, o, room, B, Date.now());
  assert.equal((await db.query(`SELECT dnd_since FROM tv_screens WHERE room_id=$1`, [room])).rows[0].dnd_since, null);
  await db.pg.close();
});

test("source contract: every TV guest path uses the one rule (lib/tv-stay); none reads not-yet-arrived bookings; check-in clears the previous DND", () => {
  const src = (f: string) => readFileSync(f, "utf8");
  for (const f of ["lib/tv.ts", "lib/tv-requests.ts", "lib/tv-messages.ts", "app/pms/tv-messages/page.tsx", "app/api/public/tv/[token]/instay/route.ts"]) {
    assert.match(src(f), /roomStays?\(/, `${f} uses lib/tv-stay`);
    assert.ok(!/'confirmed'/.test(src(f)), `${f} reads confirmed bookings`);
  }
  assert.ok(!/status IN \(/.test(src("lib/tv-assistant.ts")) || !/'confirmed'/.test(src("lib/tv-assistant.ts")), "assistant: checked-in only");
  assert.match(src("app/api/pms/reservations/[id]/route.ts"), /input\.action==="check_in" && next\.roomId\) await client\.query\(`UPDATE tv_screens SET dnd_since=NULL/);
});
