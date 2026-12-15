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

test("M1: a re-queued clearing takes the room's TV and executor now; with clearing switched off it is left as it was", async () => {
  const { db, cl, q, room, bk, job } = await setup();
  const r112 = await room("112", "tv_agent");
  const a = await bk("A", "checked_in", r112);
  await q(`INSERT INTO tv_privacy_jobs(owner_id,booking_id,room_id,tv_screen_id,checkout_at_ms,created_at_ms,status,executor,staff_checked_at_ms) SELECT $1,$2,$3,id,100,100,'STAFF_CHECK','staff',150 FROM tv_screens WHERE room_id=$3`, [o, a, r112]);
  await requeueEarlierClearing(cl, o, a, r112, 7000, 7000);
  const j = await job(a, r112);
  assert.deepEqual([j.status, j.executor, Number(j.checkout_at_ms), j.staff_checked_at_ms], ["QUEUED", "tv_agent", 7000, null]);
  // clearing switched off on the TV: nothing to run it → the job is not re-queued
  await q(`UPDATE tv_privacy_jobs SET status='READY',created_at_ms=100 WHERE booking_id=$1`, [a]);
  await q(`UPDATE tv_screens SET privacy_clear=0 WHERE room_id=$1`, [r112]);
  await requeueEarlierClearing(cl, o, a, r112, 8000, 8000);
  assert.equal((await job(a, r112)).status, "READY");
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

test("M2: the TV plug stays on while its TV has a guest's data to clear; a fridge plug and an old/settled job do not", async () => {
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
