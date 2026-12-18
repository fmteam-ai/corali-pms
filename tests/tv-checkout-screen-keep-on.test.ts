// 18/12/2026 (owner, TV 112, production): «οταν παταω Δοκιμή καθαρισμού 30 κλεινη η τηλεοραση». The log showed the
// automatic SCREEN_OFF of the check-out (source «auto», power method «android_agent») one minute before the privacy job
// started on the TV. Like the plug path (lib/tv-power.ts syncRoomPower), the agent path must keep the screen on while
// the room still has a privacy clearing to run (check-out job or supervised cleanup trial), and turn it off after.
import { test, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { freshDb, harness, loadModule, owner, OWNER, type DB } from "./helpers/route-harness.ts";
import { room } from "./helpers/tv-fixtures.ts";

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

test("K4. source: the agent path uses the same clearing rule as the plug path", () => {
  const src = readFileSync("lib/tv-commands.ts", "utf8");
  assert.match(src, /import \{ clearingPending \} from "\.\.\/scripts\/room-vacate\.mjs";/);
  assert.match(src, /settings\.onTime\)\s*\n\s*\|\| \(await clearingPending\(db\(\), ownerId, roomId\)\);/);
  assert.match(readFileSync("lib/tv-power.ts", "utf8"), /clearingPending\(db\(\), ownerId, roomId\)/);
});
