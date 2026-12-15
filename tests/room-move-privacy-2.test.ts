// 2nd independent review 15/12/2026 of the room-move clearing (bd547d0): a move-out clearing job must actually run
// (H1), a guest back in the room is never wiped, a re-queued job always has someone to run it (M1), the TV plug stays
// on while there is data to clear (M2), a move to «no room» leaves the room (M3), an upgrade is a move (M4), and a run
// in progress is restarted when the guest leaves again (L1).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { clearingPending, enqueueMoveOutClearing, requeueEarlierClearing } from "../scripts/room-vacate.mjs";
import { newGuestInRoom, stillRegistered } from "../scripts/tv-agent-privacy.mjs";
import { learnBaselineIdentities, ROOM_OCCUPIED_AT } from "../scripts/tv-account-registry.mjs";
import { runTvPlugs } from "../scripts/tv-plug-worker.mjs";

const o = "hotel-corali";
type Row = Record<string, unknown>;
async function setup() {
  const db = new PGlite();
  await db.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const q = (s: string, p: unknown[] = []) => db.query<Row>(s, p);
  const cl = { query: async (s: string, p: unknown[] = []) => { const r = await db.query<Row>(s, p); return { rows: r.rows, rowCount: Math.max(r.rows.length, r.affectedRows ?? 0) }; } };
  const room = async (code: string, executor = "tv_agent") => {
    const id = Number((await q(`INSERT INTO rooms(owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,$2,'qa',2,1,10000,'clean') RETURNING id`, [o, code])).rows[0].id);
    await q(`INSERT INTO tv_screens(owner_id,room_id,token,created_at,active,privacy_clear,privacy_executor) VALUES($1,$2,$3,1,1,1,$4)`, [o, id, `tok-${code}`, executor]);
    return id;
  };
  const bk = async (ref: string, status: string, roomId: number | null) => Number((await q(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,$2,'QA','2026-12-15','2026-12-18',$3,$4,1,0,1,1000) RETURNING id`, [o, ref, status, roomId])).rows[0].id);
  const move = (b: number, from: number, to: number | null, at: number) => q(`INSERT INTO reservation_audit(owner_id,booking_id,actor_id,action,before_json,after_json,created_at) VALUES($1,$2,'1','move',$3,$4,$5)`, [o, b, JSON.stringify({ status: "checked_in", room_id: from }), JSON.stringify({ status: "checked_in", room_id: to }), at]);
  const job = async (b: number, r: number) => (await q(`SELECT * FROM tv_privacy_jobs WHERE owner_id=$1 AND booking_id=$2 AND room_id=$3`, [o, b, r])).rows[0];
  return { db, cl, q, room, bk, move, job };
}

test("H1: a move-out clearing job is runnable (stillRegistered) — and blocked once the same guest is back in that room", async () => {
  const { db, cl, q, room, bk, move, job } = await setup();
  const r112 = await room("112"), r113 = await room("113");
  const a = await bk("A", "checked_in", r113); // moved 112 → 113
  await move(a, r112, r113, 5000);
  await enqueueMoveOutClearing(cl, o, a, r112, 5000);
  const j = await job(a, r112);
  // before the fix: the booking is not «checked_out in 112» → BLOCKED_UNREGISTERED, the TV never clears
  assert.equal(await stillRegistered(cl, j as never), true);
  assert.equal(await newGuestInRoom(cl, j as never), false);
  // without the move record (a forged / stray job) it is not runnable
  await q(`DELETE FROM reservation_audit WHERE booking_id=$1`, [a]);
  assert.equal(await stillRegistered(cl, j as never), false);
  await move(a, r112, r113, 5000);
  // the guest comes back to 112 (checked in): their own stay is never wiped
  await q(`UPDATE bookings SET room_id=$1 WHERE id=$2`, [r112, a]);
  assert.equal(await newGuestInRoom(cl, j as never), true);
  assert.equal(await stillRegistered(cl, j as never), false);
  // a normal check-out job is unchanged: checked out of the room → runnable, not a «new guest»
  const b = await bk("B", "checked_out", r113);
  await q(`INSERT INTO tv_privacy_jobs(owner_id,booking_id,room_id,tv_screen_id,checkout_at_ms,created_at_ms,executor) SELECT $1,$2,$3,id,9000,9000,'tv_agent' FROM tv_screens WHERE room_id=$3`, [o, b, r113]);
  const jb = await job(b, r113);
  assert.equal(await stillRegistered(cl, jb as never), true);
  await q(`UPDATE bookings SET room_id=NULL,status='checked_in' WHERE id=$1`, [a]);
  assert.equal(await newGuestInRoom(cl, jb as never), false);
  await db.close();
});

test("M1: a re-queued clearing takes the room's TV and executor now; with clearing switched off nothing is queued", async () => {
  const { db, cl, q, room, bk, job } = await setup();
  const r112 = await room("112", "tv_agent");
  const a = await bk("A", "checked_in", r112);
  await q(`INSERT INTO tv_privacy_jobs(owner_id,booking_id,room_id,tv_screen_id,checkout_at_ms,created_at_ms,status,executor,staff_checked_at_ms) SELECT $1,$2,$3,id,100,100,'STAFF_CHECK','staff',150 FROM tv_screens WHERE room_id=$3`, [o, a, r112]);
  await requeueEarlierClearing(cl, o, a, r112, 7000, 7000);
  const j = await job(a, r112);
  assert.deepEqual([j.status, j.executor, Number(j.checkout_at_ms), j.staff_checked_at_ms], ["QUEUED", "tv_agent", 7000, null]);
  // clearing switched off on the TV: nothing to run it → not re-queued, and (3rd review LOW-3) the old result is dropped
  await q(`UPDATE tv_privacy_jobs SET status='READY',created_at_ms=100 WHERE booking_id=$1`, [a]);
  await q(`UPDATE tv_screens SET privacy_clear=0 WHERE room_id=$1`, [r112]);
  await requeueEarlierClearing(cl, o, a, r112, 8000, 8000);
  assert.equal(await job(a, r112), undefined);
  await db.close();
});

test("L1: leaving again while the earlier clearing still runs restarts it (lease dropped, account runs gone)", async () => {
  const { db, cl, q, room, bk, job } = await setup();
  const r112 = await room("112");
  const a = await bk("A", "checked_in", r112);
  await enqueueMoveOutClearing(cl, o, a, r112, 1000);
  const id = Number((await job(a, r112)).id);
  await q(`UPDATE tv_privacy_jobs SET status='RUNNING',claim_hash='h',lease_until_ms=99999999999999 WHERE id=$1`, [id]);
  await q(`INSERT INTO tv_privacy_account_runs(owner_id,job_id,run,state,updated_at_ms) VALUES($1,$2,'r1','STARTED',1)`, [o, id]);
  await enqueueMoveOutClearing(cl, o, a, r112, 9000);
  const j = await job(a, r112);
  assert.deepEqual([j.status, j.claim_hash, Number(j.checkout_at_ms)], ["QUEUED", null, 9000]);
  assert.equal((await q(`SELECT 1 FROM tv_privacy_account_runs WHERE job_id=$1`, [id])).rows.length, 0);
  await db.close();
});

test("M2: the TV plug stays on while its TV has a guest's data to clear; an old or settled job does not", async () => {
  const { db, cl, q, room, bk } = await setup();
  const r112 = await room("112");
  const a = await bk("A", "checked_out", r112);
  const now = Date.UTC(2026, 11, 15, 12);
  assert.equal(await clearingPending(cl, o, r112, now), false);
  await q(`INSERT INTO tv_privacy_jobs(owner_id,booking_id,room_id,tv_screen_id,checkout_at_ms,created_at_ms,executor) SELECT $1,$2,$3,id,$4,$4,'tv_agent' FROM tv_screens WHERE room_id=$3`, [o, a, r112, now - 60_000]);
  assert.equal(await clearingPending(cl, o, r112, now), true);
  assert.equal(await clearingPending(cl, o, r112, now + 25 * 3600_000), false); // a day-old stuck job never keeps it on
  // the plug worker: plug was on (auto), no stay → «off», but clearing is pending → nothing is switched
  await q(`UPDATE tv_screens SET power_device_id='dev112',power_method='shelly',power_auto_state=1 WHERE room_id=$1`, [r112]);
  await q(`INSERT INTO tv_power_settings(owner_id,settings_json,auth_key_encrypted) VALUES($1,$2,'k')`, [o, JSON.stringify({ enabled: true, server: "shelly-1-eu.shelly.cloud" })]);
  const calls: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (u: string) => { calls.push(String(u)); return new Response(JSON.stringify({ isok: true }), { status: 200 }); }) as typeof fetch;
  try {
    const pool = { query: (s: string, p: unknown[] = []) => db.query<Row>(s, p) };
    let res = await runTvPlugs({ pool, owner: o, unseal: (x: string) => x, now: new Date(now) });
    assert.equal(res.switched, 0);
    assert.deepEqual(calls, []);
    // before the fix the plug was switched off here; once the clearing is done it is
    await q(`UPDATE tv_privacy_jobs SET status='READY' WHERE booking_id=$1`, [a]);
    res = await runTvPlugs({ pool, owner: o, unseal: (x: string) => x, now: new Date(now) });
    assert.equal(calls.length, 1);
  } finally { globalThis.fetch = realFetch; }
  await db.close();
});

test("M2 / M4 wiring: syncRoomPower keeps the plug on for pending clearing; an upgrade of a checked-in guest is a move", () => {
  const power = readFileSync("lib/tv-power.ts", "utf8");
  assert.match(power, /\|\| \(settings\.plugUse !== "fridge" && \(await clearingPending\(db\(\), ownerId, roomId\)\)\)/);
  const orders = readFileSync("lib/guest-orders.ts", "utf8");
  assert.match(orders, /INSERT INTO reservation_audit\(owner_id,booking_id,actor_id,action,before_json,after_json,created_at\) VALUES\(\$1,\$2,\$3,'move',\$4,\$5,\$6\)/);
  assert.match(orders, /if \(!\(await otherGuestIn\(c, ownerId, oldRoom, Number\(b\.id\)\)\)\) \{\s*await vacateRoom\(c, ownerId, oldRoom, Number\(b\.id\), now\);\s*await enqueueMoveOutClearing\(c, ownerId, Number\(b\.id\), oldRoom, now\);/);
  assert.match(orders, /for \(const r of \[movedOutOf, movedInto\]\.filter\(\(x\) => x > 0\)\) \{\s*void syncRoomPower\(ownerId, r\)/);
});

test("MED-1 / LOW-5: the stay window of a clearing is the stay IN THAT ROOM (moved out: until the move; moved in: from the move)", async () => {
  const { db, cl, q, room, bk, move, job } = await setup();
  const { stayWindow } = await import("../scripts/tv-agent-privacy.mjs");
  const r112 = await room("112"), r113 = await room("113");
  const a = await bk("A", "checked_in", r113); // checked in at 1000 in 112, moved to 113 at 5000
  await move(a, r112, r113, 5000);
  await enqueueMoveOutClearing(cl, o, a, r112, 5000);
  // before the fix: to = checked_out_at = 0 (still checked in) → no stay → nothing classified as the guest's
  assert.deepEqual(await stayWindow(cl, o, await job(a, r112)), { from: 1000, to: 5000 });
  // they check out of 113 at 9000: 113's window starts at the move, not at the check-in in 112
  await q(`UPDATE bookings SET status='checked_out',checked_out_at=9000 WHERE id=$1`, [a]);
  await q(`UPDATE tv_privacy_jobs SET checkout_at_ms=9000 WHERE booking_id=$1 AND room_id=$2`, [a, r113]); // (made by the check-out trigger)
  assert.deepEqual(await stayWindow(cl, o, await job(a, r113)), { from: 5000, to: 9000 });
  // and 112's window still ends at the move, not at the later check-out
  assert.deepEqual(await stayWindow(cl, o, await job(a, r112)), { from: 1000, to: 5000 });
  const src = readFileSync("scripts/tv-agent-privacy.mjs", "utf8");
  assert.match(src, /const \{ from: ci, to: co \} = await stayWindow\(client, owner, j\);/);
  assert.match(src, /const \{ from: stayFrom, to: stayTo \} = await stayWindow\(client, owner, j\);/);
  await db.close();
});

test("LOW-3: with clearing switched off on the TV, an earlier result of the same guest/room is dropped (not shown as cleared)", async () => {
  const { db, cl, q, room, bk, job } = await setup();
  const r112 = await room("112");
  const a = await bk("A", "checked_in", r112);
  await q(`INSERT INTO tv_privacy_jobs(owner_id,booking_id,room_id,tv_screen_id,checkout_at_ms,created_at_ms,status,executor,staff_checked_at_ms) SELECT $1,$2,$3,id,100,100,'STAFF_CHECK','staff',150 FROM tv_screens WHERE room_id=$3`, [o, a, r112]);
  await q(`UPDATE tv_screens SET privacy_clear=0 WHERE room_id=$1`, [r112]);
  await requeueEarlierClearing(cl, o, a, r112, 7000, 7000);
  assert.equal(await job(a, r112), undefined);
  await q(`INSERT INTO tv_privacy_jobs(owner_id,booking_id,room_id,tv_screen_id,checkout_at_ms,created_at_ms,status,executor) SELECT $1,$2,$3,id,100,100,'READY','tv_agent' FROM tv_screens WHERE room_id=$3`, [o, a, r112]);
  await enqueueMoveOutClearing(cl, o, a, r112, 8000);
  assert.equal(await job(a, r112), undefined);
  await db.close();
});

test("LOW-4 / LOW-1 / LOW-2: a job back to staff with an automatic retry keeps the plug on; locks of an upgrade / a move to no room", async () => {
  const { db, cl, q, room, bk } = await setup();
  const r112 = await room("112");
  const a = await bk("A", "checked_out", r112);
  const now = 50_000_000;
  await q(`INSERT INTO tv_privacy_jobs(owner_id,booking_id,room_id,tv_screen_id,checkout_at_ms,created_at_ms,status,executor,next_retry_ms) SELECT $1,$2,$3,id,$4,$4,'NEEDS_STAFF','tv_agent',$5 FROM tv_screens WHERE room_id=$3`, [o, a, r112, now - 1000, now + 60_000]);
  assert.equal(await clearingPending(cl, o, r112, now), true);
  // (4th review L2) staff checked it («Ελέγχθηκε») → nothing will run on the TV → the plug follows the stays again
  await q(`UPDATE tv_privacy_jobs SET staff_checked_at_ms=$2 WHERE booking_id=$1`, [a, now - 500]);
  assert.equal(await clearingPending(cl, o, r112, now), false);
  await q(`UPDATE tv_privacy_jobs SET staff_checked_at_ms=NULL,status='QUEUED',executor='staff' WHERE booking_id=$1`, [a]);
  assert.equal(await clearingPending(cl, o, r112, now), false, "a job run by staff by hand");
  const orders = readFileSync("lib/guest-orders.ts", "utf8");
  assert.match(orders, /await lockRooms\(c, \[\.\.\.cands\.map\(\(x\) => Number\(x\.id\)\), \.\.\.leaving\]\);\s*for \(const cand of cands\) \{/);
  assert.doesNotMatch(orders, /await lockRooms\(c, \[oldRoom\]\)/);
  const route = readFileSync("app/api/pms/reservations/[id]/route.ts", "utf8");
  assert.match(route, /const lockRooms=\[\.\.\.new Set\(\[Number\(next\.roomId\|\|0\),[^\n]*\n\s*for\(const r of lockRooms\) await client\.query\("SELECT pg_advisory_xact_lock\(\$1\)", \[r\]\);\n\s*if \(next\.roomId\) \{/);
  await db.close();
});

test("4th review M1 / L1: multi-hop moves — each room's window is the time the guest was in THAT room (A→B→C, A→B→A); inconsistent → none", async () => {
  const { db, cl, q, room, bk, move, job } = await setup();
  const { stayWindow } = await import("../scripts/tv-agent-privacy.mjs");
  const A = await room("201"), B = await room("202"), C = await room("203");
  const g = await bk("G", "checked_in", C); // checked in to A at 1000, A→B at 3000, B→C at 6000
  await move(g, A, B, 3000); await move(g, B, C, 6000);
  await enqueueMoveOutClearing(cl, o, g, A, 3000);
  await enqueueMoveOutClearing(cl, o, g, B, 6000);
  assert.deepEqual(await stayWindow(cl, o, await job(g, A)), { from: 1000, to: 3000 });
  // before the fix B's window started at the check-in in A (1000): staff changes on B's TV in [1000, 3000) were «the guest's»
  assert.deepEqual(await stayWindow(cl, o, await job(g, B)), { from: 3000, to: 6000 });
  // back to A at 8000 and checked out of A at 9000: A's window is the second stay (fail-safe: never wider than the time in A)
  await move(g, C, A, 8000);
  await q(`UPDATE bookings SET room_id=$2,status='checked_out',checked_out_at=9000 WHERE id=$1`, [g, A]);
  assert.deepEqual(await stayWindow(cl, o, await job(g, A)), { from: 8000, to: 9000 });
  // inconsistent: check-out before check-in / no check-in → nothing is the guest's
  await q(`UPDATE bookings SET checked_out_at=500 WHERE id=$1`, [g]);
  assert.deepEqual(await stayWindow(cl, o, await job(g, A)), { from: 0, to: 0 });
  await q(`UPDATE bookings SET checked_out_at=9000,checked_in_at=NULL WHERE id=$1`, [g]);
  assert.deepEqual(await stayWindow(cl, o, await job(g, A)), { from: 0, to: 0 });
  await db.close();
});

test("4th review L4: claim and authorize of a moved-out guest's clearing use the stay in that room (not «unknown», not the whole stay)", async () => {
  const { claimAgentJob, authorizeAgentJob } = await import("../scripts/tv-agent-privacy.mjs");
  const db = new PGlite();
  await db.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const query = async (sql: string, params: unknown[] = []) => { const r = await db.query<Row>(sql, params); return { rows: r.rows, rowCount: r.affectedRows || r.rows.length }; };
  const client = { query, release: () => undefined };
  const now = Date.now();
  const roomA = Number((await query(`INSERT INTO rooms(owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,'MA','qa',2,1,10000,'clean') RETURNING id`, [o])).rows[0].id);
  const roomB = Number((await query(`INSERT INTO rooms(owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,'MB','qa',2,1,10000,'clean') RETURNING id`, [o])).rows[0].id);
  const screen = Number((await query(`INSERT INTO tv_screens(owner_id,room_id,token,created_at,active,privacy_clear,privacy_executor,install_id,binding_version,privacy_baseline_binding) VALUES($1,$2,'tok-ma-abcdefghijklmnop',$3,1,1,'tv_agent','tv2:devA',3,3) RETURNING id`, [o, roomA, now])).rows[0].id);
  await query(`INSERT INTO tv_devices(owner_id,device_id,public_key_spki,status,tv_screen_id,binding_version,created_at,last_seen_at,privacy_remove_profiles) VALUES($1,'devA','k','ACTIVE',$2,3,$3,$3,1)`, [o, screen, now]);
  const checkIn = now - 3 * 86_400_000, movedAt = now - 60_000;
  const g = Number((await query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,'MV','QA','2026-07-01','2026-07-05','checked_in',$2,1,0,$3,$4) RETURNING id`, [o, roomB, now, checkIn])).rows[0].id);
  await query(`INSERT INTO reservation_audit(owner_id,booking_id,actor_id,action,before_json,after_json,created_at) VALUES($1,$2,'1','move',$3,$4,$5)`, [o, g, JSON.stringify({ status: "checked_in", room_id: String(roomA) }), JSON.stringify({ status: "checked_in", room_id: String(roomB) }), movedAt]);
  await enqueueMoveOutClearing(client, o, g, roomA, movedAt);
  const identity = { state: "VERIFIED" as const, code: "", screenId: screen, installId: "tv2:devA", binding: 3, roomCode: "MA" };
  const task = await claimAgentJob(client, { owner: o, roomId: roomA, version: 33, identity, now });
  assert.ok(task, "before the fix: BLOCKED_UNREGISTERED (the guest is not «checked out» of A)");
  const t = task as unknown as Record<string, unknown>;
  assert.deepEqual([t.removeGuestApps, t.guestAppsFrom, t.guestAppsTo], [true, checkIn, movedAt]);
  const data = { op: "authorize", jobId: task!.id, leaseToken: task!.leaseToken, installId: "tv2:devA", bindingVersion: 3 };
  const a = await authorizeAgentJob(client, { owner: o, roomId: roomA, data, identity, now: now + 1000 });
  // before the fix: -1 / -1 (no check-out time) → no profile / account was ever the guest's
  assert.deepEqual([a.allowed, a.guestStayMs, a.checkoutAgoMs], [true, now + 1000 - checkIn, now + 1000 - movedAt], JSON.stringify(a));
  await db.close();
});

test("5th review LOW-1 / NIT-1 / LOW-2 / NIT-2 / NIT-3: assignment without a move record; old approved removals; gateway; history order; apps margin", async () => {
  const { db, cl, q, room, bk, job } = await setup();
  const { stayWindow } = await import("../scripts/tv-agent-privacy.mjs");
  const X = await room("301");
  const g = await bk("G", "checked_out", X); // checked in at 1000 with no room, given room X at 4000, out at 9000
  await q(`UPDATE bookings SET room_assigned_at=4000,checked_out_at=9000 WHERE id=$1`, [g]);
  await q(`INSERT INTO tv_privacy_jobs(owner_id,booking_id,room_id,tv_screen_id,checkout_at_ms,created_at_ms,executor) SELECT $1,$2,$3,id,9000,9000,'tv_agent' FROM tv_screens WHERE room_id=$3`, [o, g, X]);
  // before the fix: from = 1000 (the hotel's time on X's TV counted as the guest's)
  assert.deepEqual(await stayWindow(cl, o, await job(g, X)), { from: 4000, to: 9000 });
  await q(`UPDATE bookings SET room_assigned_at=9500 WHERE id=$1`, [g]);
  assert.deepEqual(await stayWindow(cl, o, await job(g, X)), { from: 0, to: 0 }, "assigned after the end: inconsistent");
  // NIT-1: a clearing queued afresh drops the removals approved for the earlier run
  const id = Number((await job(g, X)).id);
  await q(`INSERT INTO tv_privacy_uninstalls(owner_id,job_id,room_id,package,approved_by,approved_at_ms) VALUES($1,$2,$3,'com.x.app',1,1)`, [o, id, X]);
  await enqueueMoveOutClearing(cl, o, g, X, 20_000);
  assert.equal((await q(`SELECT 1 FROM tv_privacy_uninstalls WHERE job_id=$1`, [id])).rows.length, 0);
  assert.match(readFileSync("lib/tv-privacy.ts", "utf8"), /executor='gateway' AND staff_checked_at_ms IS NULL/);
  assert.match(readFileSync("app/api/pms/tv-privacy/route.ts", "utf8"), /ORDER BY d\.out_at DESC LIMIT 1\s*ON CONFLICT/);
  assert.match(readFileSync("android-tv/src/gr/hotelcorali/tv/PrivacyAgent.java", "utf8"), /long appsFrom = task\.optLong\("guestAppsFrom", 0\), appsTo = task\.optLong\("guestAppsTo", 0\) \+ 120_000L;/);
  await db.close();
});

test("7th review MED-1: a baseline saved while a guest (moved out later) was in the room is NOT the hotel's — the move-out is seen as occupancy", async () => {
  const { q, room, bk, move } = await setup();
  // the shared rule, used by agentAccountsSeen (baseline tags) and learnBaselineIdentities (8th review)
  const lib = readFileSync("lib/tv-privacy.ts", "utf8");
  assert.match(lib.slice(lib.indexOf("export async function agentAccountsSeen")), /const occupied = okBinding \? \(await client\.query\(\s*\/\/[^\n]*\n\s*ROOM_OCCUPIED_AT,/);
  const occupied = async (roomId: number, bl: number) => (await q(ROOM_OCCUPIED_AT, [o, roomId, bl])).rows.length > 0;
  const r112 = await room("112"), r113 = await room("113");
  const a = await bk("A", "checked_in", r113); // checked in at 1000 (in 112), moved 112 → 113 at 5000
  await q(`UPDATE bookings SET checked_in_at=1000 WHERE id=$1`, [a]);
  await move(a, r112, r113, 5000);
  // before the fix: A's booking names 113 now, so a baseline of 112 taken at 3000 (during A's stay) counted as «empty»
  assert.equal(await occupied(r112, 3000), true, "A was in 112 at 3000");
  assert.equal(await occupied(r112, 6000), false, "after the move 112 is empty");
  assert.equal(await occupied(r112, 500), false, "before A arrived 112 was empty");
  assert.equal(await occupied(r113, 6000), true, "A is in 113 now");
});

test("8th review MED: learnBaselineIdentities never protects the accounts of a baseline saved while a guest (moved out later) was in the room", async () => {
  const { q, cl, room, bk, move } = await setup();
  const r112 = await room("112"), r113 = await room("113");
  const screen = Number((await q(`SELECT id FROM tv_screens WHERE owner_id=$1 AND room_id=$2`, [o, r112])).rows[0].id);
  const ident = "b".repeat(64);
  const baselineAt = async (at: number) => q(`UPDATE tv_screens SET binding_version=1,privacy_baseline_binding=1,privacy_baseline_at=$2 WHERE id=$1`, [screen, at]);
  const a = await bk("A", "checked_in", r113); // in 112 from 1000, moved 112 → 113 at 5000
  await move(a, r112, r113, 5000);
  await baselineAt(3000); // saved while A was in 112
  // before the fix: A's booking names 113, the room «was empty» → A's account protected hotel-wide
  assert.equal(await learnBaselineIdentities(cl, { owner: o, screenId: screen, idents: [ident], now: 9000 }), 0);
  assert.equal((await q(`SELECT count(*)::int n FROM tv_protected_identities WHERE owner_id=$1`, [o])).rows[0].n, 0);
  await baselineAt(6000); // saved after the move: the room was empty → learnt
  assert.equal(await learnBaselineIdentities(cl, { owner: o, screenId: screen, idents: [ident], now: 9000 }), 1);
});
