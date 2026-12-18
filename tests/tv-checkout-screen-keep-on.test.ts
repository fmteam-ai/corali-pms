// 18/12/2026 (owner, TV 112, production): «οταν παταω Δοκιμή καθαρισμού 30 κλεινη η τηλεοραση». The log showed the
// automatic SCREEN_OFF of the check-out (source «auto», power method «android_agent») one minute before the privacy job
// started on the TV. Like the plug path (lib/tv-power.ts syncRoomPower), the agent path must keep the screen on while
// the room still has a privacy clearing to run (check-out job or supervised cleanup trial), and turn it off after.
import { test, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { freshDb, harness, loadModule, owner, OWNER, type DB } from "./helpers/route-harness.ts";
import { room, enrolled, dev } from "./helpers/tv-fixtures.ts";
import * as tv2 from "../scripts/tv2.mjs";

const dbs: DB[] = [];
afterEach(async () => {
  if (!dbs.length) return;
  await new Promise((r) => setTimeout(r, 100));
  for (const d of dbs.splice(0)) { await d.pg.query("SELECT 1"); await d.pg.close(); }
  harness.db = null;
});
after(async () => { for (const d of dbs.splice(0)) await d.pg.close(); });

async function setup() {
  const db = await freshDb(); dbs.push(db);
  harness.db = db; harness.user = owner();
  await db.query(`INSERT INTO tv_power_settings(owner_id,settings_json,auth_key_encrypted,updated_by,updated_at) VALUES($1,$2,'',1,1)`, [OWNER, JSON.stringify({ enabled: true, autoOn: true, autoOff: true })]);
  const r = await room(db.query, "112");
  await db.query(`UPDATE tv_screens SET app_version=33, power_method='android_agent', screen_seen_at=$2 WHERE id=$1`, [r.screen, Date.now()]);
  return { db, r };
}
const today = (d = new Date()) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Athens", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
const dayOff = (n: number) => today(new Date(Date.now() + n * 86_400_000));
const autoCmds = async (db: DB, roomId: number) => (await db.query(`SELECT command FROM tv_screen_commands WHERE owner_id=$1 AND room_id=$2 AND source='auto' ORDER BY id`, [OWNER, roomId])).rows.map((x) => String(x.command));

test("K1. check-out with a privacy job pending: no automatic SCREEN_OFF until the job has ended, then SCREEN_OFF once", async () => {
  const { db, r } = await setup();
  const commands = await loadModule("lib/tv-commands.ts");
  const check = () => commands.agentCheck(OWNER, r.id, { interactive: true, version: 33, admin: true });
  const b = Number((await db.query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,'K1','G',$2,$3,'checked_in',$4,1,0,$5,$5) RETURNING id`, [OWNER, dayOff(-1), dayOff(1), r.id, Date.now()])).rows[0].id);
  await check(); // records «on» (first decision only records)
  assert.deepEqual(await autoCmds(db, r.id), []);
  // check-out: booking leaves, the privacy job is queued
  await db.query(`UPDATE bookings SET status='checked_out',checked_out_at=$2 WHERE id=$1`, [b, Date.now()]);
  const job = Number((await db.query(`INSERT INTO tv_privacy_jobs(owner_id,booking_id,room_id,tv_screen_id,checkout_at_ms,created_at_ms,executor) VALUES($1,$2,$3,$4,$5,$5,'tv_agent') RETURNING id`, [OWNER, b, r.id, r.screen, Date.now()])).rows[0].id);
  await check();
  assert.deepEqual(await autoCmds(db, r.id), [], "the screen stays on while the clearing is pending");
  await db.query(`UPDATE tv_privacy_jobs SET status='RUNNING' WHERE id=$1`, [job]);
  await check();
  assert.deepEqual(await autoCmds(db, r.id), [], "still on while the TV runs the job");
  await db.query(`UPDATE tv_privacy_jobs SET status='READY',finished_at_ms=$2 WHERE id=$1`, [job, Date.now()]);
  await check();
  assert.deepEqual(await autoCmds(db, r.id), ["SCREEN_OFF"], "off once the job has ended");
  await check();
  assert.deepEqual(await autoCmds(db, r.id), ["SCREEN_OFF"], "only once");
});

test("K2. empty room, no job: the automatic off is unchanged; a job queued later (cleanup trial) turns the screen back on", async () => {
  const { db, r } = await setup();
  const commands = await loadModule("lib/tv-commands.ts");
  const check = () => commands.agentCheck(OWNER, r.id, { interactive: true, version: 33, admin: true });
  const b = Number((await db.query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,'K2','G',$2,$3,'checked_in',$4,1,0,$5,$5) RETURNING id`, [OWNER, dayOff(-1), dayOff(1), r.id, Date.now()])).rows[0].id);
  await check();
  await db.query(`UPDATE bookings SET status='checked_out',checked_out_at=$2 WHERE id=$1`, [b, Date.now()]);
  await check();
  assert.deepEqual(await autoCmds(db, r.id), ["SCREEN_OFF"], "no clearing to run: the hotel's rule applies as before");
  await db.query(`INSERT INTO tv_privacy_jobs(owner_id,booking_id,room_id,tv_screen_id,checkout_at_ms,created_at_ms,executor) VALUES($1,$2,$3,$4,$5,$5,'tv_agent')`, [OWNER, b, r.id, r.screen, Date.now()]);
  await check();
  assert.deepEqual(await autoCmds(db, r.id), ["SCREEN_OFF", "SCREEN_ON"], "a clearing to run wakes the screen");
});

test("K3. a job staff settled (or run by staff) does not keep the screen on", async () => {
  const { db, r } = await setup();
  const commands = await loadModule("lib/tv-commands.ts");
  const check = () => commands.agentCheck(OWNER, r.id, { interactive: true, version: 33, admin: true });
  const b = Number((await db.query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,'K3','G',$2,$3,'checked_in',$4,1,0,$5,$5) RETURNING id`, [OWNER, dayOff(-1), dayOff(1), r.id, Date.now()])).rows[0].id);
  await check();
  await db.query(`UPDATE bookings SET status='checked_out',checked_out_at=$2 WHERE id=$1`, [b, Date.now()]);
  await db.query(`INSERT INTO tv_privacy_jobs(owner_id,booking_id,room_id,tv_screen_id,checkout_at_ms,created_at_ms,executor,staff_checked_at_ms) VALUES($1,$2,$3,$4,$5,$5,'tv_agent',$5)`, [OWNER, b, r.id, r.screen, Date.now()]);
  await check();
  assert.deepEqual(await autoCmds(db, r.id), ["SCREEN_OFF"]);
});

const out = async (db: DB, roomId: number, ref: string) => {
  const b = Number((await db.query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,$2,'G',$3,$4,'checked_in',$5,1,0,$6,$6) RETURNING id`, [OWNER, ref, dayOff(-1), dayOff(1), roomId, Date.now()])).rows[0].id);
  return b;
};
test("K4. review 18/12 (finding 1): jobs nothing will run never keep an empty room's screen lit", async () => {
  const { db, r } = await setup();
  const commands = await loadModule("lib/tv-commands.ts");
  const pending = () => commands.agentClearingPending(OWNER, r.id);
  const b = await out(db, r.id, "K4");
  await db.query(`UPDATE bookings SET status='checked_out',checked_out_at=$2 WHERE id=$1`, [b, Date.now()]);
  assert.equal(await pending(), false, "no job");
  const ins = (status: string, extra = "", created = Date.now()) => db.query(`INSERT INTO tv_privacy_jobs(owner_id,booking_id,room_id,tv_screen_id,checkout_at_ms,created_at_ms,executor,status${extra ? ",error_code,next_retry_ms" : ""}) VALUES($1,$2,$3,$4,$5,$5,'tv_agent',$6${extra ? ",$7,0" : ""}) RETURNING id`, extra ? [OWNER, b, r.id, r.screen, created, status, extra] : [OWNER, b, r.id, r.screen, created, status]);
  const clear = () => db.query(`DELETE FROM tv_privacy_jobs WHERE owner_id=$1`, [OWNER]);
  for (const st of ["QUEUED", "RUNNING", "RETRY_PENDING"]) { await ins(st); assert.equal(await pending(), true, st); await clear(); }
  await ins("NEEDS_STAFF", "AGENT_RETRY"); assert.equal(await pending(), true, "back to staff with a TV retry"); await clear();
  await ins("NEEDS_STAFF"); assert.equal(await pending(), false, "back to staff, no retry"); await clear();
  // a trial record counts only while the trial runs (none here: expired / finished / never started)
  for (const code of ["CLEANUP_TRIAL", "CLEANUP_TRIAL_RESULT"]) { await ins("NEEDS_STAFF", code); assert.equal(await pending(), false, code); await clear(); }
  // a job older than the keep-on window (an old TV that never claims it, a gateway offline)
  await ins("QUEUED", "", Date.now() - commands.AGENT_CLEARING_KEEP_ON_MS - 1000); assert.equal(await pending(), false, "older than the window"); await clear();
  await ins("QUEUED", "", Date.now() - commands.AGENT_CLEARING_KEEP_ON_MS + 60_000); assert.equal(await pending(), true, "inside the window"); await clear();
  // other executors never count on the agent path
  await db.query(`INSERT INTO tv_privacy_jobs(owner_id,booking_id,room_id,tv_screen_id,checkout_at_ms,created_at_ms,executor) VALUES($1,$2,$3,$4,$5,$5,'gateway')`, [OWNER, b, r.id, r.screen, Date.now()]);
  assert.equal(await pending(), false, "gateway job");
});

test("K5. a running supervised cleanup trial keeps the screen on (whatever the job's age); it ends with the trial", async () => {
  const db = await freshDb(); dbs.push(db);
  harness.db = db; harness.user = owner();
  await db.query(`INSERT INTO tv_power_settings(owner_id,settings_json,auth_key_encrypted,updated_by,updated_at) VALUES($1,$2,'',1,1)`, [OWNER, JSON.stringify({ enabled: true, autoOn: true, autoOff: true })]);
  const { r, tv } = await enrolled(db, "112");
  await db.query(`UPDATE tv_screens SET power_method='android_agent' WHERE id=$1`, [r.screen]);
  const commands = await loadModule("lib/tv-commands.ts");
  const d = await dev(db, tv);
  const b = await out(db, r.id, "K5");
  await db.query(`UPDATE bookings SET status='checked_out',checked_out_at=$2 WHERE id=$1`, [b, Date.now()]);
  const old = Date.now() - 3 * commands.AGENT_CLEARING_KEEP_ON_MS;
  const j = Number((await db.query(`INSERT INTO tv_privacy_jobs(owner_id,booking_id,room_id,tv_screen_id,checkout_at_ms,created_at_ms,executor,status,error_code,next_retry_ms) VALUES($1,$2,$3,$4,$5,$5,'tv_agent','NEEDS_STAFF','CLEANUP_TRIAL',0) RETURNING id`, [OWNER, b, r.id, r.screen, old])).rows[0].id);
  const pending = (now = Date.now()) => commands.agentClearingPending(OWNER, r.id, now);
  assert.equal(await pending(), false, "no trial running");
  const until = Date.now() + tv2.CLEANUP_TRIAL_MS;
  await db.query(`INSERT INTO tv_device_events(owner_id,device_id,kind,detail_json,at) VALUES($1,$2,'capability.cleanup_trial',$3,$4)`, [OWNER, d.device_id, JSON.stringify({ capability: "privacy_cleanup", mechanism: "self_adb", until, firmware: String(d.build_fingerprint), screenId: Number(d.tv_screen_id), binding: Number(d.binding_version), jobId: j, appVersion: Number(d.app_version), component: null, environment: "production" }), Date.now()]);
  assert.ok(await tv2.activeCleanupTrial(db.c, OWNER, d), "fixture: the trial is running");
  assert.equal(await pending(), true, "running trial");
  assert.equal(await pending(until + 1000), false, "trial expired");
  await db.query(`UPDATE tv_privacy_jobs SET status='NEEDS_STAFF',error_code='CLEANUP_TRIAL_RESULT',next_retry_ms=$2 WHERE id=$1`, [j, Date.now() + 3600_000]);
  assert.equal(await pending(), false, "trial finished: waiting for the owner's approval does not keep the screen on");
});

test("K6. source: the agent path uses agentClearingPending; the plug path keeps clearingPending", () => {
  const src = readFileSync("lib/tv-commands.ts", "utf8");
  assert.match(src, /\|\| \(await agentClearingPending\(ownerId, roomId, now\)\)/);
  assert.match(readFileSync("lib/tv-power.ts", "utf8"), /clearingPending\(db\(\), ownerId, roomId\)/);
});
