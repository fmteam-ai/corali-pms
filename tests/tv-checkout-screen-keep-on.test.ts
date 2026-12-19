// 18/12/2026 (owner, TV 112, production): «οταν παταω Δοκιμή καθαρισμού 30 κλεινη η τηλεοραση». The log showed the
// automatic SCREEN_OFF of the check-out (source «auto», power method «android_agent») one minute before the privacy job
// started on the TV. Like the plug path (lib/tv-power.ts syncRoomPower), the agent path must keep the screen on while
// the room still has a privacy clearing to run (check-out job or supervised cleanup trial), and turn it off after.
import { test, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { freshDb, harness, loadModule, loadRoute, post, owner, OWNER, type DB } from "./helpers/route-harness.ts";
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
test("K4. reviews 18/12: only clearings the TV will run keep an empty room's screen lit", async () => {
  const { db, r } = await setup();
  const commands = await loadModule("lib/tv-commands.ts");
  const pending = () => commands.agentClearingPending(OWNER, r.id);
  const b = await out(db, r.id, "K4");
  await db.query(`UPDATE bookings SET status='checked_out',checked_out_at=$2 WHERE id=$1`, [b, Date.now()]);
  assert.equal(await pending(), false, "no job");
  const H = 3600_000, now = Date.now();
  const ins = async (x: { status: string; code?: string; retry?: number | null; lease?: number | null; created?: number; executor?: string }) => {
    await db.query(`INSERT INTO tv_privacy_jobs(owner_id,booking_id,room_id,tv_screen_id,checkout_at_ms,created_at_ms,executor,status,error_code,next_retry_ms,lease_until_ms) VALUES($1,$2,$3,$4,$5,$5,$6,$7,$8,$9,$10)`,
      [OWNER, b, r.id, r.screen, x.created ?? Date.now(), x.executor ?? "tv_agent", x.status, x.code ?? "", x.retry ?? null, x.lease ?? null]);
  };
  const cases: [Parameters<typeof ins>[0], boolean, string][] = [
    [{ status: "QUEUED" }, true, "queued, fresh"],
    [{ status: "RUNNING", lease: now + 60_000 }, true, "running, fresh"],
    [{ status: "RETRY_PENDING", retry: now + 120_000 }, true, "retry, fresh"],
    [{ status: "NEEDS_STAFF", code: "AGENT_RETRY", retry: now + 300_000 }, true, "back to staff with a TV retry, fresh"],
    [{ status: "NEEDS_STAFF" }, false, "back to staff, no retry"],
    [{ status: "NEEDS_STAFF", code: "CLEANUP_TRIAL", retry: 0 }, false, "trial record, no trial running"],
    [{ status: "NEEDS_STAFF", code: "CLEANUP_TRIAL_RESULT", retry: now + 300_000 }, false, "trial finished"],
    [{ status: "NEEDS_STAFF", code: "CAPABILITY_NOT_VERIFIED", retry: now + 300_000 }, false, "stopped by the capability gate (2nd review, finding 3)"],
    [{ status: "QUEUED", created: now - 2 * H - 1000 }, false, "older than the window, never taken (old TV / not verified)"],
    [{ status: "QUEUED", created: now - 2 * H + 60_000 }, true, "inside the window"],
    [{ status: "RETRY_PENDING", retry: now + 30 * 60_000, created: now - 5 * H }, false, "automatic retry later than the window: off between runs"],
    [{ status: "RUNNING", lease: now + 5 * 60_000, created: now - 5 * H }, true, "a run in progress, whatever its age (2nd review, finding 1)"],
    [{ status: "RUNNING", lease: now - 1000, created: now - 5 * H }, false, "a run whose lease ran out"],
    [{ status: "RETRY_PENDING", retry: 0, code: "GUEST_APP_REMOVAL", created: now - 5 * H }, false, "re-queued by staff, but no enrolled TV that can take it (3rd review; enrolled: K4b)"],
    [{ status: "NEEDS_STAFF", code: "CAPABILITY_CHANGED", retry: now + 300_000 }, false, "stopped: capability changed"],
    [{ status: "NEEDS_STAFF", code: "CAPABILITY_REVOKED", retry: 0 }, false, "stopped: capability revoked, even after a staff retry"],
    [{ status: "NEEDS_STAFF", code: "DEVICE_UNBOUND", retry: 0 }, false, "stopped: TV unbound"],
    [{ status: "RETRY_PENDING", retry: 0, created: now - 25 * H }, false, "older than a day"],
    [{ status: "QUEUED", executor: "gateway" }, false, "gateway job"],
  ];
  for (const [x, want, why] of cases) {
    await ins(x);
    assert.equal(await pending(), want, why);
    await db.query(`DELETE FROM tv_privacy_jobs WHERE owner_id=$1`, [OWNER]);
  }
});

test("K4b. a staff «Επανάληψη» (real route) of a morning check-out, in the afternoon, on an enrolled TV: the screen wakes, then goes off after the run; a gated TV's job never keeps it lit", async () => {
  const db = await freshDb(); dbs.push(db);
  harness.db = db; harness.user = owner();
  await db.query(`INSERT INTO tv_power_settings(owner_id,settings_json,auth_key_encrypted,updated_by,updated_at) VALUES($1,$2,'',1,1)`, [OWNER, JSON.stringify({ enabled: true, autoOn: true, autoOff: true })]);
  const { r } = await enrolled(db, "112");
  await db.query(`UPDATE tv_screens SET power_method='android_agent' WHERE id=$1`, [r.screen]);
  const commands = await loadModule("lib/tv-commands.ts");
  const check = () => commands.agentCheck(OWNER, r.id, { interactive: true, version: 30, admin: true });
  const retry = async (jobId: number) => assert.equal((await post(loadRoute("app/api/pms/tv-privacy/route.ts"), "/api/pms/tv-privacy", { action: "retry", jobId })).status, 200);
  const b = await out(db, r.id, "K4b");
  await check();
  await db.query(`UPDATE bookings SET status='checked_out',checked_out_at=$2 WHERE id=$1`, [b, Date.now()]);
  const j = Number((await db.query(`INSERT INTO tv_privacy_jobs(owner_id,booking_id,room_id,tv_screen_id,checkout_at_ms,created_at_ms,executor,status,error_code) VALUES($1,$2,$3,$4,$5,$5,'tv_agent','NEEDS_STAFF','ACCOUNT_REMOVAL_FAILED') RETURNING id`, [OWNER, b, r.id, r.screen, Date.now() - 5 * 3600_000])).rows[0].id);
  await check();
  assert.deepEqual(await autoCmds(db, r.id), ["SCREEN_OFF"]);
  await retry(j);
  assert.equal(Number((await db.query(`SELECT next_retry_ms FROM tv_privacy_jobs WHERE id=$1`, [j])).rows[0].next_retry_ms), 0, "the route's retry");
  await check();
  assert.deepEqual(await autoCmds(db, r.id), ["SCREEN_OFF", "SCREEN_ON"], "woken for the re-run");
  // the claim (scripts/tv-agent-privacy.mjs) keeps next_retry_ms: RUNNING with a live lease
  await db.query(`UPDATE tv_privacy_jobs SET status='RUNNING',lease_until_ms=$2 WHERE id=$1`, [j, Date.now() + 600_000]);
  await check();
  assert.deepEqual(await autoCmds(db, r.id), ["SCREEN_OFF", "SCREEN_ON"], "kept on during the run");
  await db.query(`UPDATE tv_privacy_jobs SET status='READY',lease_until_ms=NULL,next_retry_ms=NULL,finished_at_ms=$2 WHERE id=$1`, [j, Date.now()]);
  await check();
  assert.deepEqual(await autoCmds(db, r.id), ["SCREEN_OFF", "SCREEN_ON", "SCREEN_OFF"], "off after it");
  // 3rd review: a job stopped by the capability gate, retried by staff, keeps next_retry_ms=0 but nothing will run it
  await db.query(`UPDATE tv_privacy_jobs SET status='NEEDS_STAFF',error_code='CAPABILITY_CHANGED',next_retry_ms=NULL,finished_at_ms=NULL WHERE id=$1`, [j]);
  await retry(j);
  assert.equal(await commands.agentClearingPending(OWNER, r.id), false, "gated job after a retry");
  await db.query(`UPDATE tv_privacy_jobs SET error_code='ACCOUNT_REMOVAL_FAILED' WHERE id=$1`, [j]);
  assert.equal(await commands.agentClearingPending(OWNER, r.id), true, "fixture: same job, not gated");
  // 4th review: the capability is not verified on this TV (fixture: nothing verified) — the TV's next poll
  // (agentPrivacyClaim) settles the staff-retried NEEDS_STAFF job as CAPABILITY_NOT_VERIFIED, so it stops counting
  const privacy = await loadModule("lib/tv-privacy.ts");
  const installId = String((await db.query(`SELECT install_id FROM tv_screens WHERE id=$1`, [r.screen])).rows[0].install_id);
  assert.equal(await privacy.agentPrivacyClaim(OWNER, r.id, 30, { installId } as never), null, "not verified: no clearing");
  assert.equal(String((await db.query(`SELECT error_code FROM tv_privacy_jobs WHERE id=$1`, [j])).rows[0].error_code), "CAPABILITY_NOT_VERIFIED");
  assert.equal(await commands.agentClearingPending(OWNER, r.id), false, "settled by the gate");
  await db.query(`UPDATE tv_privacy_jobs SET error_code='ACCOUNT_REMOVAL_FAILED' WHERE id=$1`, [j]);
  await db.query(`UPDATE tv_screens SET binding_version=binding_version+1 WHERE id=$1`, [r.screen]);
  assert.equal(await commands.agentClearingPending(OWNER, r.id), false, "stale binding: the TV cannot take it");
  await db.query(`UPDATE tv_screens SET binding_version=binding_version-1 WHERE id=$1`, [r.screen]);
  assert.equal(await commands.agentClearingPending(OWNER, r.id), true, "fixture: binding restored");
  await db.query(`UPDATE tv_devices SET status='REVOKED' WHERE owner_id=$1`, [OWNER]);
  assert.equal(await commands.agentClearingPending(OWNER, r.id), false, "no ACTIVE enrolled TV to take it");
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
  // through the real poll: the screen (recorded off) wakes for the trial on a job older than the 2 h window
  await db.query(`UPDATE tv_screens SET screen_auto_state='off' WHERE id=$1`, [r.screen]);
  await commands.agentCheck(OWNER, r.id, { interactive: false, version: Number(d.app_version), admin: true });
  assert.deepEqual(await autoCmds(db, r.id), ["SCREEN_ON"], "the trial wakes the screen");
  assert.equal(await pending(until + 1000), false, "trial expired");
  await db.query(`UPDATE tv_privacy_jobs SET status='NEEDS_STAFF',error_code='CLEANUP_TRIAL_RESULT',next_retry_ms=$2 WHERE id=$1`, [j, Date.now() + 3600_000]);
  assert.equal(await pending(), false, "trial finished: waiting for the owner's approval does not keep the screen on");
});

test("K6. source: the agent path uses agentClearingPending; the plug path keeps clearingPending", () => {
  const src = readFileSync("lib/tv-commands.ts", "utf8");
  assert.match(src, /const clearing = await agentClearingPending\(ownerId, roomId, now\);\s*const room = stays\.length \? await roomPrepared\(ownerId, roomId\) : null;\s*const pick = agentScreenTarget\([^;]*, clearing, room\);/);
  assert.match(readFileSync("lib/tv-power.ts", "utf8"), /clearingPending\(db\(\), ownerId, roomId\)/);
});
