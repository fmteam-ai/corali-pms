// Corali TV 1.28 (owner directive 3/12/2026): automatic check-out privacy cleanup — honest status vocabulary,
// gated guest-profile removal (per paired device, off by default), Google accounts UNSUPPORTED, Ambient Mode check.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { agentOutcome, cleanupState, APPROVED_PACKAGES } from "../scripts/tv-privacy-core.mjs";
import { authorizeAgentJob, claimAgentJob } from "../scripts/tv-agent-privacy.mjs";

const o = "hotel-corali";
type Row = Record<string, unknown>;
const LOCKED = "LOCKED";
const report = (extra: Record<string, unknown> = {}, prot: Record<string, unknown> = {}) => ({
  jobId: 1, leaseToken: "x", adb: "PASS", baseline: true, baselineState: "VALID",
  results: APPROVED_PACKAGES.map((p) => ({ package: p, status: "CLEARED_LOCAL" })), guestApps: [], guestAppsRead: true, cache: true,
  accounts: 0, profiles: 0, bluetooth: 0, welcome: true, agent: 29, profileRemoval: "NONE", accountRemoval: "NONE",
  protected: { hotelAccount: "PRESENT", hotelAccounts: 1, network: "SAME", lock: "SAME", lockNow: LOCKED, lockBase: LOCKED, apps: "SAME", protectedGuestApps: 0, ambient: "SAME", internet: "VALIDATED", ...prot },
  ...extra,
});
const outcome = (r: unknown) => agentOutcome(r, { v2: true, identity: "VERIFIED", policy: "NONE", lockState: "LOCKED" });
const asJob = (out: ReturnType<typeof outcome>) => ({ status: out.status, error_code: out.code, checks: { ...out.checks, pending: out.pending } });

test("1. VERIFIED_CLEAN only when every item is proven: apps cleared, no guest profile / account / Bluetooth, hotel account present, Ambient unchanged", () => {
  const out = outcome(report());
  assert.equal(out.status, "READY", JSON.stringify(out));
  assert.deepEqual(cleanupState(asJob(out)), { state: "VERIFIED_CLEAN", missing: [] });
});

test("2. a guest Google account left on the TV (no removal mechanism without Device Owner) is never VERIFIED_CLEAN: PARTIAL_CLEAN + ACCOUNT_REMOVAL_UNSUPPORTED", () => {
  const out = outcome(report({ accounts: 1, accountRemoval: "UNSUPPORTED" }));
  assert.equal(out.status, "NEEDS_STAFF");
  assert.ok(out.pending.includes("GUEST_GOOGLE_ACCOUNT"));
  const s = cleanupState(asJob(out));
  assert.equal(s.state, "PARTIAL_CLEAN");
  assert.ok(s.missing.includes("GUEST_GOOGLE_ACCOUNT") && s.missing.includes("ACCOUNT_REMOVAL_UNSUPPORTED"), JSON.stringify(s));
});

test("3. guest profile: switch off → PARTIAL_CLEAN with PROFILE_REMOVAL_DISABLED; removed → VERIFIED_CLEAN; Android refused / partial / unreadable → staff", () => {
  const off = cleanupState(asJob(outcome(report({ profiles: 1, profilesDetected: 1, profileRemoval: "DISABLED" }))));
  assert.equal(off.state, "PARTIAL_CLEAN");
  assert.ok(off.missing.includes("GUEST_PROFILE") && off.missing.includes("PROFILE_REMOVAL_DISABLED"));
  const done = outcome(report({ profiles: 0, profilesDetected: 1, profilesRemoved: 1, profileRemoval: "DONE" }));
  assert.equal(done.status, "READY");
  assert.deepEqual([done.checks.profilesDetected, done.checks.profilesRemoved], [1, 1]);
  assert.equal(cleanupState(asJob(done)).state, "VERIFIED_CLEAN");
  for (const st of ["FAILED", "PARTIAL", "UNREADABLE"]) {
    const out = outcome(report({ profiles: st === "UNREADABLE" ? null : 1, profilesDetected: 1, profileRemoval: st, profileError: "ANDROID_REFUSED" }));
    assert.equal(out.status, "NEEDS_STAFF", st);
    assert.ok(out.pending.includes(`PROFILE_REMOVAL_${st}`), `${st}: ${out.pending}`);
    assert.notEqual(cleanupState(asJob(out)).state, "VERIFIED_CLEAN");
  }
  // anything the TV sends is reduced to the known codes
  assert.equal(outcome(report({ profileRemoval: "rm -rf", profileError: "x; y<script>" })).checks.profileRemoval, "UNKNOWN");
});

test("4. Ambient Mode (Google Photos screensaver): CHANGED is never READY; UNKNOWN from a 1.28 app is never READY; older apps that cannot report it are unaffected", () => {
  assert.ok(outcome(report({}, { ambient: "CHANGED" })).pending.includes("AMBIENT_CHANGED"));
  assert.ok(outcome(report({}, { ambient: undefined })).pending.includes("AMBIENT_UNKNOWN"));
  assert.equal(outcome(report({ agent: 28 }, { ambient: undefined })).status, "READY");
  assert.equal(outcome(report({ agent: undefined }, { ambient: undefined })).status, "READY");
  // red team: such a READY is not «verified clean» — Ambient was not checked
  for (const r of [report({ agent: 28 }, { ambient: undefined }), report({ agent: undefined }, { ambient: undefined })]) {
    const s = cleanupState(asJob(outcome(r)));
    assert.deepEqual([s.state, s.missing], ["PARTIAL_CLEAN", ["AMBIENT_NOT_CHECKED"]]);
  }
});

test("4b. red team: profiles not proven to be the guest's (UNPROVEN), or an unknown removal result from a 1.28 app, always go to staff", () => {
  const un = outcome(report({ profiles: 1, profilesDetected: 1, profilesKept: 1, profileRemoval: "UNPROVEN", profileError: "NOT_CREATED_IN_STAY" }));
  assert.equal(un.status, "NEEDS_STAFF");
  assert.ok(un.pending.includes("PROFILE_REMOVAL_UNPROVEN"));
  assert.equal(un.checks.profilesKept, 1);
  assert.ok(outcome(report({ profileRemoval: "WHATEVER" })).pending.includes("PROFILE_REMOVAL_UNKNOWN"));
  assert.ok(outcome(report({ profileRemoval: undefined })).pending.includes("PROFILE_REMOVAL_UNKNOWN"));
  assert.equal(outcome(report({ agent: 28, profileRemoval: undefined })).status, "READY", "older apps do not report it");
});

test("5. hotel account missing / unknown → never clean; streaming app not cleared → retry, state UNKNOWN", () => {
  for (const h of ["MISSING", undefined]) {
    const out = outcome(report({}, { hotelAccount: h }));
    assert.equal(out.status, "NEEDS_STAFF");
    assert.notEqual(cleanupState(asJob(out)).state, "VERIFIED_CLEAN");
  }
  const r = report(); (r.results as { status: string }[])[0].status = "FAILED";
  const out = outcome(r);
  assert.equal(out.status, "RETRY_PENDING");
  assert.equal(cleanupState(asJob(out)).state, "UNKNOWN");
});

test("6. status vocabulary: capability not verified → UNSUPPORTED; TV could not run → MANUAL_ACTION_REQUIRED; failed → FAILED; pending → UNKNOWN", () => {
  for (const code of ["CAPABILITY_NOT_VERIFIED", "CAPABILITY_CHANGED", "CAPABILITY_REVOKED"]) assert.deepEqual(cleanupState({ status: "NEEDS_STAFF", error_code: code, checks: {} }), { state: "UNSUPPORTED", missing: ["PRIVACY_CLEANUP_NOT_VERIFIED"] }, code);
  assert.equal(cleanupState({ status: "NEEDS_STAFF", error_code: "BASELINE_MISSING", checks: { adb: "PASS", baseline: false, pending: ["BASELINE"] } }).state, "MANUAL_ACTION_REQUIRED");
  assert.equal(cleanupState({ status: "NEEDS_STAFF", error_code: "DEVICE_IDENTITY_MISMATCH", checks: {} }).state, "MANUAL_ACTION_REQUIRED");
  assert.equal(cleanupState({ status: "FAILED", error_code: "X", checks: {} }).state, "FAILED");
  assert.equal(cleanupState({ status: "BLOCKED_SECURITY", error_code: "X", checks: {} }).state, "FAILED");
  for (const s of ["QUEUED", "RUNNING", "RETRY_PENDING"]) assert.equal(cleanupState({ status: s, error_code: "", checks: {} }).state, "UNKNOWN");
  assert.equal(cleanupState(null).state, "UNKNOWN");
  // READY with a leftover item (a forged / inconsistent row) is still not VERIFIED_CLEAN
  assert.equal(cleanupState({ status: "READY", error_code: "", checks: { accountRemoval: "UNSUPPORTED", pending: [] } }).state, "PARTIAL_CLEAN");
});

// ───────── the per-device switch on the real schema (PGlite) ─────────
async function fresh() {
  const db = new PGlite();
  await db.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const query = async (sql: string, params: unknown[] = []) => { const r = await db.query<Row>(sql, params); return { rows: r.rows, rowCount: r.affectedRows || r.rows.length }; };
  return { query, client: { query, release: () => undefined } };
}
const routeSql = () => {
  const src = readFileSync("app/api/pms/tv-privacy/route.ts", "utf8");
  return /x\.action === "removeProfiles"\) \{[\s\S]*?db\(\)\.query\(`([^`]+)`/.exec(src)![1];
};

test("7. «remove guest profiles» switch: off by default, bound to the room's ACTIVE paired device; a re-paired / replaced TV starts with it off; only the room's own TV gets it", async () => {
  const { query, client } = await fresh();
  const now = Date.now();
  const room = Number((await query(`INSERT INTO rooms(owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,'Q1','qa',2,1,10000,'clean') RETURNING id`, [o])).rows[0].id);
  const screen = Number((await query(`INSERT INTO tv_screens(owner_id,room_id,token,created_at,active,privacy_clear,privacy_executor,install_id,binding_version) VALUES($1,$2,'tok-q1-abcdefghijklmnop',$3,1,1,'tv_agent','tv2:dev1',3) RETURNING id`, [o, room, now])).rows[0].id);
  await query(`INSERT INTO tv_devices(owner_id,device_id,public_key_spki,status,tv_screen_id,binding_version,created_at,last_seen_at) VALUES($1,'dev1','k','ACTIVE',$2,3,$3,$3),($1,'old','k','REPLACED',$2,2,$3,$3)`, [o, screen, now]);
  const b = Number((await query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,'P','QA','2026-07-01','2026-07-03','checked_in',$2,1,0,$3,$3) RETURNING id`, [o, room, now])).rows[0].id);
  await query(`UPDATE bookings SET status='checked_out',checked_out_at=$2 WHERE id=$1`, [b, now]);
  const identity = { state: "VERIFIED" as const, code: "", screenId: screen, installId: "tv2:dev1", binding: 3, roomCode: "Q1" };
  const claim = async () => {
    await query(`UPDATE tv_privacy_jobs SET status='QUEUED',claim_hash=NULL,lease_until_ms=NULL WHERE owner_id=$1`, [o]);
    return claimAgentJob(client, { owner: o, roomId: room, version: 29, identity });
  };
  assert.equal((await claim())?.removeProfiles, false, "off by default");
  // the REPLACED device's switch does not count
  await query(`UPDATE tv_devices SET privacy_remove_profiles=1 WHERE device_id='old'`);
  assert.equal((await claim())?.removeProfiles, false, "an old device's switch is ignored");
  // the admin switch (the route's own SQL) sets it only on the room's ACTIVE paired device
  const sql = routeSql();
  assert.equal((await query(sql, [o, room, 1])).rowCount, 1);
  assert.equal((await claim())?.removeProfiles, true);
  assert.deepEqual((await query(`SELECT device_id,privacy_remove_profiles FROM tv_devices ORDER BY device_id`)).rows.map((r) => [r.device_id, Number(r.privacy_remove_profiles)]), [["dev1", 1], ["old", 1]]);
  // another room id changes nothing
  assert.equal((await query(sql, [o, room + 99, 0])).rowCount, 0);
  // re-paired: a new ACTIVE device, the old one REPLACED → the switch is off again
  await query(`UPDATE tv_devices SET status='REPLACED' WHERE device_id='dev1'`);
  await query(`INSERT INTO tv_devices(owner_id,device_id,public_key_spki,status,tv_screen_id,binding_version,created_at,last_seen_at) VALUES($1,'dev2','k','ACTIVE',$2,4,$3,$3)`, [o, screen, now]);
  await query(`UPDATE tv_screens SET install_id='tv2:dev2',binding_version=4 WHERE id=$1`, [screen]);
  Object.assign(identity, { installId: "tv2:dev2", binding: 4 });
  assert.equal((await claim())?.removeProfiles, false, "a re-paired TV starts with the switch off");
  // a v206-style installation (not a tv2 device) never gets it
  await query(`UPDATE tv_screens SET install_id='1b4e28ba-2fa1-4d2a-9f3c-1a2b3c4d5e6f' WHERE id=$1`, [screen]);
  await query(`UPDATE tv_devices SET privacy_remove_profiles=1`);
  Object.assign(identity, { installId: "1b4e28ba-2fa1-4d2a-9f3c-1a2b3c4d5e6f" });
  assert.equal((await claim())?.removeProfiles, false);
});

test("7b. red team: «authorize» returns the switch as it is NOW and the stay length; re-pairing / replacing / revoking a device resets the switch", async () => {
  const { query, client } = await fresh();
  const now = Date.now();
  const room = Number((await query(`INSERT INTO rooms(owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,'Q1','qa',2,1,10000,'clean') RETURNING id`, [o])).rows[0].id);
  const screen = Number((await query(`INSERT INTO tv_screens(owner_id,room_id,token,created_at,active,privacy_clear,privacy_executor,install_id,binding_version,privacy_baseline_binding) VALUES($1,$2,'tok-q1-abcdefghijklmnop',$3,1,1,'tv_agent','tv2:dev1',3,3) RETURNING id`, [o, room, now])).rows[0].id);
  await query(`INSERT INTO tv_devices(owner_id,device_id,public_key_spki,status,tv_screen_id,binding_version,created_at,last_seen_at,privacy_remove_profiles) VALUES($1,'dev1','k','ACTIVE',$2,3,$3,$3,1)`, [o, screen, now]);
  const checkIn = now - 3 * 86_400_000;
  const b = Number((await query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,'P','QA','2026-07-01','2026-07-03','checked_in',$2,1,0,$3,$4) RETURNING id`, [o, room, now, checkIn])).rows[0].id);
  await query(`UPDATE bookings SET status='checked_out',checked_out_at=$2 WHERE id=$1`, [b, now]);
  const identity = { state: "VERIFIED" as const, code: "", screenId: screen, installId: "tv2:dev1", binding: 3, roomCode: "Q1" };
  const task = await claimAgentJob(client, { owner: o, roomId: room, version: 29, identity, now });
  assert.ok(task);
  const data = { op: "authorize", jobId: task!.id, leaseToken: task!.leaseToken, installId: "tv2:dev1", bindingVersion: 3 };
  const a1 = await authorizeAgentJob(client, { owner: o, roomId: room, data, identity, now: now + 1000 });
  assert.deepEqual([a1.allowed, a1.removeProfiles, a1.guestStayMs, a1.checkoutAgoMs], [true, true, now + 1000 - checkIn, 1000], JSON.stringify(a1));
  // final review (red team): the window ends at the check-out; unknown / inconsistent times → -1 (the TV removes nothing)
  await query(`UPDATE bookings SET checked_out_at=NULL WHERE id=$1`, [b]);
  const n1 = await authorizeAgentJob(client, { owner: o, roomId: room, data, identity, now: now + 1500 });
  assert.deepEqual([n1.allowed, n1.guestStayMs, n1.checkoutAgoMs], [true, -1, -1], "no check-out time");
  await query(`UPDATE bookings SET checked_out_at=$2 WHERE id=$1`, [b, checkIn - 1]);
  const n2 = await authorizeAgentJob(client, { owner: o, roomId: room, data, identity, now: now + 1600 });
  assert.deepEqual([n2.guestStayMs, n2.checkoutAgoMs], [-1, -1], "check-out before check-in");
  await query(`UPDATE bookings SET checked_out_at=$2 WHERE id=$1`, [b, now]);
  // the admin turns it off during the run: the next authorize (right before the profiles step) says so
  await query(`UPDATE tv_devices SET privacy_remove_profiles=0`);
  const a2 = await authorizeAgentJob(client, { owner: o, roomId: room, data, identity, now: now + 2000 });
  assert.deepEqual([a2.allowed, a2.removeProfiles], [true, false]);
  // every re-binding / replacement / revocation of a device writes the switch back to 0
  const tv2 = readFileSync("scripts/tv2.mjs", "utf8");
  for (const st of ["ACTIVE", "REPLACED", "REVOKED"]) {
    const upd = [...tv2.matchAll(new RegExp(`UPDATE tv_devices SET status='${st}'[^\`]*`, "g"))].map((m) => m[0]);
    assert.ok(upd.length > 0 && upd.every((u) => u.includes("privacy_remove_profiles=0")), st);
  }
  // the TV asks again right before any profile is removed, with the switch and the stay from that answer
  const agent = readFileSync("android-tv/src/gr/hotelcorali/tv/PrivacyAgent.java", "utf8");
  assert.match(agent, /auth2\.optBoolean\("removeProfiles", false\)/);
  assert.match(agent, /auth2\.optLong\("guestStayMs", -1\)/);
});

test("8. the switch is admin-only, audited, explicit-confirm in the panel; the TV app removes nothing without it", () => {
  const route = readFileSync("app/api/pms/tv-privacy/route.ts", "utf8");
  assert.match(route, /action: z\.literal\("removeProfiles"\)/);
  const ui = readFileSync("app/pms/tv/privacy-manager.tsx", "utf8");
  assert.match(ui, /rp_confirm/);
  const agent = readFileSync("android-tv/src/gr/hotelcorali/tv/PrivacyAgent.java", "utf8");
  assert.match(agent, /optBoolean\("removeProfiles", false\)/);
});
