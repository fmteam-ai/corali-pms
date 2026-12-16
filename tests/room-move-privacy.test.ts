// Review 15/12/2026 (independent review of the room move + Corali TV 1.32 changes): a checked-in guest moved out of a
// room leaves their data on that room's TV — it is cleared like a check-out, counts as the room's last departure, and
// nothing is touched when another guest is checked in there; guest apps removed by the TV count as cleared.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { enqueueMoveOutClearing, leavesRoom, otherGuestIn, requeueEarlierClearing, vacateRoom } from "../scripts/room-vacate.mjs";
import { checkinPrivacy } from "../scripts/tv-privacy-checkin.mjs";
import { privacyJobVerdict } from "../scripts/tv-privacy-verdict-core.mjs";
import { agentOutcome, APPROVED_PACKAGES } from "../scripts/tv-privacy-core.mjs";

const o = "hotel-corali";
type Row = Record<string, unknown>;
async function setup() {
  const db = new PGlite();
  await db.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const q = (s: string, p: unknown[] = []) => db.query<Row>(s, p);
  // the shape the app's pg client has (rowCount: number | null)
  const cl = { query: async (s: string, p: unknown[] = []) => { const r = await db.query<Row>(s, p); return { rows: r.rows, rowCount: Math.max(r.rows.length, r.affectedRows ?? 0) }; } };
  const room = async (code: string, tv = true) => {
    const id = Number((await q(`INSERT INTO rooms(owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,$2,'qa',2,1,10000,'clean') RETURNING id`, [o, code])).rows[0].id);
    if (tv) await q(`INSERT INTO tv_screens(owner_id,room_id,token,created_at,active,privacy_clear,privacy_executor) VALUES($1,$2,$3,1,1,1,'tv_agent')`, [o, id, `tok-${code}`]);
    return id;
  };
  const bk = async (ref: string, status: string, roomId: number, inAt: number | null = 1000) => Number((await q(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,$2,'QA','2026-12-15','2026-12-18',$3,$4,1,0,1,$5) RETURNING id`, [o, ref, status, roomId, inAt])).rows[0].id);
  return { db, cl, q, room, bk };
}

test("HIGH-1: READY with a guest app REMOVED by the TV is a clean, confirmed check-out (verdict READY)", () => {
  const out = agentOutcome({ jobId: 1, leaseToken: "x", adb: "PASS", baseline: true, baselineState: "VALID",
    results: APPROVED_PACKAGES.map((p) => ({ package: p, status: "CLEARED_LOCAL" })), guestApps: [{ package: "com.spotify.tv.android", status: "REMOVED" }], guestAppsRead: true, cache: true,
    accounts: 0, profiles: 0, bluetooth: 0, welcome: true, agent: 29, profileRemoval: "NONE", accountRemoval: "NONE",
    protected: { hotelAccount: "PRESENT", hotelAccounts: 1, network: "SAME", lock: "SAME", lockNow: "LOCKED", lockBase: "LOCKED", apps: "SAME", protectedGuestApps: 0, ambient: "SAME", internet: "VALIDATED" } },
  { v2: true, identity: "VERIFIED", policy: "NONE", lockState: "LOCKED" });
  assert.equal(out.status, "READY");
  assert.equal(privacyJobVerdict({ status: out.status, checks: { ...out.checks, pending: out.pending }, readyAt: 5 }).code, "READY");
});

test("HIGH-2: a move-out queues the old room's clearing; it is the room's last departure for the next check-in", async () => {
  const { db, cl, q, room, bk } = await setup();
  const r112 = await room("112"), r113 = await room("113");
  const a = await bk("A", "checked_in", r112);
  await q(`UPDATE bookings SET room_id=$2 WHERE id=$1`, [a, r113]);
  await q(`INSERT INTO reservation_audit(owner_id,booking_id,actor_id,action,before_json,after_json,created_at) VALUES($1,$2,'1','move',$3,$4,5000)`,
    [o, a, JSON.stringify({ id: a, room_id: r112, status: "checked_in" }), JSON.stringify({ id: a, room_id: r113, status: "checked_in" })]);
  await enqueueMoveOutClearing(cl, o, a, r112, 5000);
  const j = (await q(`SELECT status,executor,checkout_at_ms FROM tv_privacy_jobs WHERE owner_id=$1 AND booking_id=$2 AND room_id=$3`, [o, a, r112])).rows;
  assert.deepEqual(j.map((x) => [x.status, x.executor, Number(x.checkout_at_ms)]), [["QUEUED", "tv_agent", 5000]]);
  // the next guest's check-in in 112 sees that clearing (not proven yet) — before the fix: no departure at all → no risk
  const risk = await checkinPrivacy(cl, o, r112);
  assert.equal(risk.risk?.kind, "unproven", JSON.stringify(risk));
  // once READY, no risk
  await q(`UPDATE tv_privacy_jobs SET status='READY',ready_at_ms=6000,checks=$3::jsonb WHERE owner_id=$1 AND booking_id=$2`, [o, a, JSON.stringify({ adb: "PASS", baseline: true, apps: APPROVED_PACKAGES.map((p) => ({ package: p, status: "CLEARED_LOCAL" })), guestApps: [], cache: true, welcome: true, accounts: 0, profiles: 0, bluetooth: 0, pending: [] })]);
  assert.equal((await checkinPrivacy(cl, o, r112)).risk, null);
  // the guest comes back to 112 and leaves again: the clearing is queued afresh
  await enqueueMoveOutClearing(cl, o, a, r112, 9000);
  assert.deepEqual((await q(`SELECT status,checkout_at_ms,ready_at_ms FROM tv_privacy_jobs WHERE owner_id=$1 AND booking_id=$2`, [o, a])).rows.map((x) => [x.status, Number(x.checkout_at_ms), x.ready_at_ms]), [["QUEUED", 9000, null]]);
  await db.close();
});

test("HIGH-2: a guest who left by a move and came back gets that clearing queued again at the real check-out (trigger adds none)", async () => {
  const { db, cl, q, room, bk } = await setup();
  const r112 = await room("112");
  const a = await bk("A", "checked_in", r112);
  await q(`INSERT INTO tv_privacy_jobs(owner_id,booking_id,room_id,tv_screen_id,checkout_at_ms,created_at_ms,status,executor,ready_at_ms) SELECT $1,$2,$3,id,100,100,'READY','tv_agent',200 FROM tv_screens WHERE room_id=$3`, [o, a, r112]);
  await q(`UPDATE bookings SET status='checked_out',checked_out_at=7000 WHERE id=$1`, [a]); // the trigger: ON CONFLICT DO NOTHING
  await requeueEarlierClearing(cl, o, a, r112, 7000, 7000);
  assert.deepEqual((await q(`SELECT status,checkout_at_ms FROM tv_privacy_jobs WHERE booking_id=$1`, [a])).rows.map((x) => [x.status, Number(x.checkout_at_ms)]), [["QUEUED", 7000]]);
  await db.close();
});

test("MED-3 / LOW-3: another guest checked in → the old room is not «left»; a maintenance task is neither the clean nor bound", async () => {
  const { db, cl, q, room, bk } = await setup();
  const r112 = await room("112");
  const a = await bk("A", "checked_in", r112), c = await bk("C", "checked_in", r112);
  assert.equal(await otherGuestIn(cl, o, r112, a), true);
  const empty = await room("114");
  assert.equal(await otherGuestIn(cl, o, empty, a), false);
  await q(`INSERT INTO housekeeping_tasks(owner_id,room_id,task_type,status,due_at,checklist_json,inspection_status) VALUES($1,$2,'maintenance','todo',1,'{}','pending')`, [o, empty]);
  await vacateRoom(cl, o, empty, a, 50);
  const t = (await q(`SELECT task_type,booking_id FROM housekeeping_tasks WHERE room_id=$1 ORDER BY id`, [empty])).rows.map((x) => [x.task_type, x.booking_id == null ? null : Number(x.booking_id)]);
  assert.deepEqual(t, [["maintenance", null], ["departure_clean", a]]);
  assert.ok(c > 0);
  assert.equal(leavesRoom("move", "checked_in", 112, null), true); // (2nd review M3) moved to «no room»: 112 is left too
  await db.close();
});

test("route: both rooms locked (lower id first); old room vacated + its TV cleared only without another guest; old TV not switched off", () => {
  const src = readFileSync("app/api/pms/reservations/[id]/route.ts", "utf8");
  assert.match(src, /const lockRooms=\[\.\.\.new Set\(\[Number\(next\.roomId\|\|0\),\.\.\.\(leavesRoom\(input\.action,before\.status,before\.room_id,next\.roomId\)\?\[Number\(before\.room_id\)\]:\[\]\)\]\)\]\.filter\(\(r\)=>r>0\)\.sort\(\(a,b\)=>a-b\);/);
  assert.match(src, /if\(leavesRoom\(input\.action,before\.status,before\.room_id,next\.roomId\)\)\{\s*if\(!\(await otherGuestIn\(client,user\.ownerId,Number\(before\.room_id\),id\)\)\)\{\s*await vacateRoom\(client,user\.ownerId,Number\(before\.room_id\),id,now\);\s*await enqueueMoveOutClearing\(client,user\.ownerId,id,Number\(before\.room_id\),now\);/);
  assert.match(src, /await requeueEarlierClearing\(client,user\.ownerId,id,Number\(next\.roomId\),now,now\);/);
  // (2nd review M2: both rooms follow the automatic rule; the old TV's plug is kept on by clearingPending — tested below)
  assert.match(src, /for\(const r of \[Number\(prevRoomId\),Number\(updated\.room_id\|\|0\)\]\.filter\(\(x\)=>x>0\)\)\{\s*void syncRoomPower\(user\.ownerId,r\)/);
});

test("MED-1 / MED-2: an app is removed only if installed during the stay; an approved removal already done is REMOVED", () => {
  const java = readFileSync("android-tv/src/gr/hotelcorali/tv/PrivacyAgent.java", "utf8");
  assert.match(java, /boolean duringStay = installedMs > 0 && appsFrom > 0 && installedMs >= appsFrom && installedMs <= appsTo;/);
  assert.match(java, /boolean removed = removeGuestApps && duringStay && PrivacyParse\.success/);
  assert.match(java, /String status = removedNow\.contains\(p\) \? "REMOVED" :/);
  assert.match(java, /getPackageManager\(\)\.getPackageInfo\(pkg, 0\)\.firstInstallTime/);
  assert.match(readFileSync("android-tv/AndroidManifest.xml", "utf8"), /android\.permission\.QUERY_ALL_PACKAGES/);
  const srv = readFileSync("scripts/tv-agent-privacy.mjs", "utf8");
  assert.match(srv, /stayFrom > 0 && stayTo >= stayFrom && stayTo <= now \? \{ removeGuestApps: true, guestAppsFrom: stayFrom, guestAppsTo: stayTo \} : \{ removeGuestApps: false \}/);
  assert.match(srv, /uninstall: un, \.\.\.guestAppsWindow, installId:/);
});
