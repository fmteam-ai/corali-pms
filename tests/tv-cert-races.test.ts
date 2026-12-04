// v207 certification gate 2 (owner directive «CORALI TV — Final Account Cleanup Certification Gates»): stale check-out and
// new check-in races around the account-removal steps, against the real server functions on the real schema (PGlite).
// The TV side of the same races (agent crash / adbd restart mid-run, Settings relock after restart) runs on the CI
// emulator: android-tv/test/accountcleanup/emulator-account-cleanup.sh, cases F1–F3.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { ACCOUNT_RUN_MAX_MS, authorizeAgentJob, claimAgentJob } from "../scripts/tv-agent-privacy.mjs";

const o = "hotel-corali";
type Row = Record<string, unknown>;
const T = "0123456789abcdef";
const RUN_A = "a".repeat(32), RUN_B = "b".repeat(32);

async function setup() {
  const db = new PGlite();
  await db.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const query = async (sql: string, params: unknown[] = []) => { const r = await db.query<Row>(sql, params); return { rows: r.rows, rowCount: r.affectedRows || r.rows.length }; };
  const client = { query, release: () => undefined };
  const now = Date.now();
  const room = Number((await query(`INSERT INTO rooms(owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,'Q1','qa',2,1,10000,'clean') RETURNING id`, [o])).rows[0].id);
  const screen = Number((await query(`INSERT INTO tv_screens(owner_id,room_id,token,created_at,active,privacy_clear,privacy_executor,install_id,binding_version,privacy_baseline_binding) VALUES($1,$2,'tok-q1-abcdefghijklmnop',$3,1,1,'tv_agent','tv2:dev1',3,3) RETURNING id`, [o, room, now])).rows[0].id);
  await query(`INSERT INTO tv_devices(owner_id,device_id,public_key_spki,status,tv_screen_id,binding_version,created_at,last_seen_at,privacy_remove_accounts) VALUES($1,'dev1','k','ACTIVE',$2,3,$3,$3,1)`, [o, screen, now]);
  const booking = Number((await query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,'P','QA','2026-07-01','2026-07-03','checked_in',$2,1,0,$3,$3) RETURNING id`, [o, room, now - 86_400_000])).rows[0].id);
  await query(`UPDATE bookings SET status='checked_out',checked_out_at=$2 WHERE id=$1`, [booking, now]);
  await query(`INSERT INTO tv_account_registry(owner_id,install_id,acct,class,first_seen_ms,last_seen_ms,classified_by) VALUES($1,'tv2:dev1',$2,'GUEST',$3,$3,'staff:test')`, [o, T, now]);
  const identity = { state: "VERIFIED" as const, code: "", screenId: screen, installId: "tv2:dev1", binding: 3, roomCode: "Q1" };
  const claim = async (t: number) => (await claimAgentJob(client, { owner: o, roomId: room, version: 29, identity, now: t }))!;
  const auth = (task: { id: number; leaseToken: string }, extra: Record<string, unknown>, t: number) =>
    authorizeAgentJob(client, { owner: o, roomId: room, data: { jobId: task.id, leaseToken: task.leaseToken, installId: "tv2:dev1", bindingVersion: 3, ...extra }, identity, now: t });
  const job = async (id: number) => (await query(`SELECT status,error_code,lease_until_ms FROM tv_privacy_jobs WHERE id=$1`, [id])).rows[0];
  const newGuest = (t: number) => query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,'N','QA2','2026-07-03','2026-07-05','checked_in',$2,1,0,$3,$3)`, [o, room, t]);
  return { query, now, booking, claim, auth, job, newGuest };
}

test("G2-R1. the TV's agent dies mid-run and its lease expires: the old lease can never confirm; the re-claimed job must start the account again («first» before «confirm»)", async () => {
  const s = await setup();
  const t1 = await s.claim(s.now);
  assert.equal((await s.auth(t1, { step: "account-first", target: T, run: RUN_A }, s.now + 1000)).allowed, true);
  // the agent process is killed here; nothing renews the lease
  await s.query(`UPDATE tv_privacy_jobs SET lease_until_ms=$2 WHERE id=$1`, [t1.id, s.now + 2000]);
  const t2 = await s.claim(s.now + 3000);
  assert.equal(t2.id, t1.id, "the same check-out job is handed out again");
  assert.notEqual(t2.leaseToken, t1.leaseToken);
  const late = await s.auth(t1, { step: "account-confirm", target: T, run: RUN_A }, s.now + 3500);
  assert.deepEqual([late.allowed, late.error], [false, "NO_VALID_LEASE"], "the dead agent's late confirmation");
  const skip = await s.auth(t2, { step: "account-confirm", target: T, run: RUN_A }, s.now + 4000);
  assert.deepEqual([skip.allowed, skip.error], [false, "RUN_NOT_FIRST"], "the new lease cannot reuse the dead run's «first»");
  assert.equal((await s.auth(t2, { step: "account-first", target: T, run: RUN_B }, s.now + 5000)).allowed, true);
  assert.equal((await s.auth(t2, { step: "account-confirm", target: T, run: RUN_B }, s.now + 6000)).allowed, true);
  const replay = await s.auth(t2, { step: "account-confirm", target: T, run: RUN_B }, s.now + 7000);
  assert.deepEqual([replay.allowed, replay.error], [false, "RUN_ALREADY_CONFIRMED"], "a confirmed run is never confirmed twice");
});

test("G2-R2. a NEW check-in before the «accounts» step: refused, the job is blocked and nothing is classified for removal", async () => {
  const s = await setup();
  const t1 = await s.claim(s.now);
  await s.newGuest(s.now + 500);
  const a = await s.auth(t1, { step: "accounts", seen: [T] }, s.now + 1000);
  assert.deepEqual([a.allowed, a.error], [false, "NEW_GUEST"]);
  assert.equal("guestAccounts" in a, false, "no removal list goes to the TV");
  assert.match(String((await s.job(t1.id)).status), /BLOCKED_NEW_GUEST/);
  const f = await s.auth(t1, { step: "account-first", target: T, run: RUN_A }, s.now + 2000);
  assert.equal(f.allowed, false, "the blocked job's lease is gone");
});

test("G2-R3. a STALE check-out (the departure undone: the booking is checked in again): refused before any account step, job blocked", async () => {
  const s = await setup();
  const t1 = await s.claim(s.now);
  await s.query(`UPDATE bookings SET status='checked_in' WHERE id=$1`, [s.booking]);
  for (const step of [{ step: "accounts", seen: [T] }, { step: "account-first", target: T, run: RUN_A }]) {
    const a = await s.auth(t1, step, s.now + 1000);
    assert.equal(a.allowed, false, JSON.stringify(step));
  }
  assert.match(String((await s.job(t1.id)).status), /BLOCKED/);
  assert.equal(await s.claim(s.now + 2000), null, "nothing is handed out again for the undone departure");
});

test("G2-R4. a new check-in in the seconds between «account-confirm» and the click: the TV's last ask is the confirmation (documented residual window ≤ 5 s); any ask after it is refused", async () => {
  const s = await setup();
  const t1 = await s.claim(s.now);
  assert.equal((await s.auth(t1, { step: "account-first", target: T, run: RUN_A }, s.now + 1000)).allowed, true);
  assert.equal((await s.auth(t1, { step: "account-confirm", target: T, run: RUN_A }, s.now + 2000)).allowed, true);
  await s.newGuest(s.now + 2500);
  const next = await s.auth(t1, { step: "account-first", target: T, run: RUN_B }, s.now + 3000);
  assert.deepEqual([next.allowed, next.error], [false, "NEW_GUEST"], "the next account of the same run is never removed");
});

test("G2-R5. a looping or stuck agent cannot hold the job: account steps never extend the lease beyond ACCOUNT_RUN_MAX_MS after the claim", async () => {
  const s = await setup();
  const t1 = await s.claim(s.now);
  let t = s.now;
  for (let i = 0; t < s.now + ACCOUNT_RUN_MAX_MS - 60_000; i++) {
    t += 4 * 60_000;
    const a = await s.auth(t1, { step: "account-first", target: T, run: (i % 2 ? RUN_A : RUN_B) }, Math.min(t, s.now + ACCOUNT_RUN_MAX_MS - 1));
    if (!a.allowed) break;
    assert.ok(Number((await s.job(t1.id)).lease_until_ms) <= s.now + ACCOUNT_RUN_MAX_MS, "lease capped");
  }
  const after = await s.auth(t1, { step: "account-first", target: T, run: RUN_A }, s.now + ACCOUNT_RUN_MAX_MS + 1);
  assert.deepEqual([after.allowed, after.error], [false, "NO_VALID_LEASE"]);
});

test("G2-R6. certification review: the staff route never writes the protected address into the audit log", () => {
  const route = readFileSync("app/api/pms/tv-privacy/route.ts", "utf8");
  assert.match(route, /audited\("tv_privacy", handlePOST, \{ redact: /);
  assert.match(route, /email: "\[protected identity — not stored\]"/);
  const audit = readFileSync("lib/audit.ts", "utf8");
  assert.match(audit, /after: options\.redact \? options\.redact\(body\) : body/);
  // a full list is told as such (not «invalid address»)
  assert.match(route, /identityCount\(db\(\), u\.ownerId\)\) >= MAX_IDENTS\) return Response\.json\(\{ ok: false, error: "IDENTITIES_FULL" \}/);
});

test("G2-R7. final quality gate (review 2): from 1.29 every account step names the account-cleanup APK installed now — another, unreadable or unnamed APK than the last report stops the step", async () => {
  const s = await setup();
  const SHA = "702b16c5af94389cf6ab1aaf4fbe5ed96760e81fe35ef550c624d54961dfd27c";
  await s.query(`UPDATE tv_devices SET app_version=30,caps_json=$1`, [JSON.stringify({ privacy_cleanup: { mechanisms: ["self_adb"], permission: true, component: `v2:${SHA}` } })]);
  const t1 = await s.claim(s.now);
  for (const [component, why] of [[{ versionCode: 2, sha256: "e".repeat(64) }, "another SHA-256"], [{ versionCode: 3, sha256: SHA }, "another version"], ["unreadable", "unreadable"], ["none", "removed"], [undefined, "not named"]] as const) {
    for (const step of [{ step: "accounts", seen: [T] }, { step: "account-first", target: T, run: RUN_A }]) {
      const a = await s.auth(t1, { ...step, ...(component === undefined ? {} : { component }) }, s.now + 1000);
      assert.deepEqual([a.allowed, a.error], [false, "COMPONENT_CHANGED"], `${why} · ${step.step}`);
    }
  }
  const ok = await s.auth(t1, { step: "account-first", target: T, run: RUN_A, component: { versionCode: 2, sha256: SHA } }, s.now + 2000);
  assert.equal(ok.allowed, true, "the reported APK, still installed");
  // a pre-1.29 TV (the certified 1.28 on the Xiaomi 113) names none and is not asked to
  await s.query(`UPDATE tv_devices SET app_version=29,caps_json='{}'`);
  assert.equal((await s.auth(t1, { step: "account-confirm", target: T, run: RUN_A }, s.now + 3000)).allowed, true);
});
