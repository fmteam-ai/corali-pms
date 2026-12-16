// v207 account cleanup at check-out (owner directive «CORALI TV — Account UI Cleanup: Next Engineering Phase»):
// the per-device «remove guest Google accounts» switch (off by default), the step names the TV sends to «authorize»,
// the account step's outcome vocabulary and its effect on the honest clearing state, and the guest-facing surface.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { agentOutcome, cleanupState, APPROVED_PACKAGES, ACCOUNT_REMOVAL_STATES } from "../scripts/tv-privacy-core.mjs";
import { ACCOUNT_RUN_MAX_MS, authorizeAgentJob, claimAgentJob, reportAgentJob } from "../scripts/tv-agent-privacy.mjs";

const o = "hotel-corali";
type Row = Record<string, unknown>;
const report = (extra: Record<string, unknown> = {}, prot: Record<string, unknown> = {}) => ({
  jobId: 1, leaseToken: "x", adb: "PASS", baseline: true, baselineState: "VALID",
  results: APPROVED_PACKAGES.map((p) => ({ package: p, status: "CLEARED_LOCAL" })), guestApps: [], guestAppsRead: true, cache: true,
  accounts: 0, profiles: 0, bluetooth: 0, welcome: true, agent: 29, profileRemoval: "NONE", accountRemoval: "NONE", accountsOtherType: 0,
  protected: { hotelAccount: "PRESENT", hotelAccounts: 1, network: "SAME", lock: "SAME", apps: "SAME", protectedGuestApps: 0, ambient: "SAME", internet: "VALIDATED", ...prot },
  ...extra,
});
const outcome = (r: unknown) => agentOutcome(r, { v2: true, identity: "VERIFIED", policy: "NONE", lockState: "LOCKED" });
const asJob = (out: ReturnType<typeof outcome>) => ({ status: out.status, error_code: out.code, checks: { ...out.checks, pending: out.pending } });

test("A1. every status the TV's account step can report is known to the server", () => {
  const java = readFileSync("android-tv/src/gr/hotelcorali/tv/AccountCleanup.java", "utf8");
  const set = new Set([...java.matchAll(/res\.status = "([A-Z_0-9]+)"/g)].map((m) => m[1]));
  for (const m of java.matchAll(/return "([A-Z_]+)";/g)) set.add(m[1]);
  for (const s of set) if (!["VERIFIED", "STILL_PRESENT", "OTHER_ACCOUNT_LOST"].includes(s)) assert.ok(ACCOUNT_REMOVAL_STATES.includes(s), s);
  assert.ok(ACCOUNT_REMOVAL_STATES.includes("ERROR"), "PrivacyAgent's own fallback");
});

test("A2. guest accounts removed one by one and verified (fresh read: none left, hotel account present) → VERIFIED_CLEAN", () => {
  const out = outcome(report({ accounts: 0, accountsDetected: 3, accountsRemoved: 3, accountRemoval: "REMOVED_VERIFIED", accountRelock: "RESTORED", accountUi: "AVAILABLE" }));
  assert.equal(out.status, "READY", JSON.stringify(out));
  assert.deepEqual([out.checks.accountsDetected, out.checks.accountsRemoved, out.checks.accountRelock], [3, 3, "RESTORED"]);
  assert.deepEqual(cleanupState(asJob(out)), { state: "VERIFIED_CLEAN", missing: [] });
});

test("A3. anything short of a verified removal is never VERIFIED_CLEAN and is named for staff", () => {
  for (const st of ["PARTIAL", "NOT_AUTHORIZED", "BLOCKED_LAST_ACCOUNT", "UNSUPPORTED_UI", "INTERRUPTED", "CAPABILITY_REVOKED", "COMPONENT_MISSING", "UNSUPPORTED_FIRMWARE", "FAILED"]) {
    const out = outcome(report({ accounts: 1, accountsDetected: 2, accountsRemoved: st === "PARTIAL" ? 1 : 0, accountRemoval: st }));
    assert.equal(out.status, "NEEDS_STAFF", st);
    assert.ok(out.pending.includes("GUEST_GOOGLE_ACCOUNT"), st);
    const s = cleanupState(asJob(out));
    assert.equal(s.state, "PARTIAL_CLEAN", st);
    assert.ok(s.missing.includes(`ACCOUNT_REMOVAL_${st}`), `${st}: ${s.missing}`);
  }
  // switch off (1.28 meaning) stays ACCOUNT_REMOVAL_UNSUPPORTED
  assert.ok(cleanupState(asJob(outcome(report({ accounts: 1, accountRemoval: "UNSUPPORTED" })))).missing.includes("ACCOUNT_REMOVAL_UNSUPPORTED"));
});

test("A4. the guest account gone but a protected account lost / Settings not relocked / unverified → never READY", () => {
  for (const [extra, code] of [
    [{ accountRemoval: "PROTECTED_LOST" }, "ACCOUNT_REMOVAL_PROTECTED_LOST"],
    [{ accountRemoval: "RELOCK_FAILED", accountRelock: "FAILED" }, "ACCOUNT_REMOVAL_RELOCK_FAILED"],
    [{ accountRemoval: "REMOVED_VERIFIED", accountRelock: "FAILED" }, "ACCOUNT_REMOVAL_RELOCK_FAILED"],
    [{ accountRemoval: "UNVERIFIED" }, "ACCOUNT_REMOVAL_UNVERIFIED"],
    [{ accountRemoval: "rm -rf /" }, "ACCOUNT_REMOVAL_UNKNOWN"],
    [{ accountRemoval: "PARTIAL" }, "ACCOUNT_REMOVAL_PARTIAL"],
    [{ accountRemoval: "UNREADABLE" }, "ACCOUNT_REMOVAL_UNREADABLE"],
    [{ accountRemoval: "REMOVED_VERIFIED", accountsOtherType: 1 }, "ACCOUNT_OTHER_TYPE"],
    // review: unread values are never «clean»
    [{ accountsDetected: 1, accountsOtherType: undefined }, "ACCOUNT_OTHER_TYPE_UNKNOWN"],
    [{ accountRemoval: undefined }, "ACCOUNT_REMOVAL_UNKNOWN"],
  ] as const) {
    const out = outcome(report({ accounts: 0, ...extra }));
    assert.equal(out.status, "NEEDS_STAFF", JSON.stringify(extra));
    assert.ok(out.pending.includes(code), `${JSON.stringify(extra)}: ${out.pending}`);
    assert.notEqual(cleanupState(asJob(out)).state, "VERIFIED_CLEAN");
  }
  assert.equal(outcome(report({ accountError: "ABORT x<script>; rm" })).checks.accountError, "ABORT xscript rm");
});

async function fresh() {
  const db = new PGlite();
  await db.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const query = async (sql: string, params: unknown[] = []) => { const r = await db.query<Row>(sql, params); return { rows: r.rows, rowCount: r.affectedRows || r.rows.length }; };
  return { query, client: { query, release: () => undefined } };
}
const T = "0123456789abcdef";
const routeSql = () => /x\.action === "removeAccounts"\) \{[\s\S]*?db\(\)\.query\(`([^`]+)`/.exec(readFileSync("app/api/pms/tv-privacy/route.ts", "utf8"))![1];

test("A5. the switch: OFF by default, only the room's ACTIVE paired device, «authorize» returns it as it is NOW, step names validated", async () => {
  const { query, client } = await fresh();
  const now = Date.now();
  const room = Number((await query(`INSERT INTO rooms(owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,'Q1','qa',2,1,10000,'clean') RETURNING id`, [o])).rows[0].id);
  const screen = Number((await query(`INSERT INTO tv_screens(owner_id,room_id,token,created_at,active,privacy_clear,privacy_executor,install_id,binding_version,privacy_baseline_binding) VALUES($1,$2,'tok-q1-abcdefghijklmnop',$3,1,1,'tv_agent','tv2:dev1',3,3) RETURNING id`, [o, room, now])).rows[0].id);
  await query(`INSERT INTO tv_devices(owner_id,device_id,public_key_spki,status,tv_screen_id,binding_version,created_at,last_seen_at) VALUES($1,'dev1','k','ACTIVE',$2,3,$3,$3),($1,'old','k','REPLACED',$2,2,$3,$3)`, [o, screen, now]);
  const b = Number((await query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,'P','QA','2026-07-01','2026-07-03','checked_in',$2,1,0,$3,$3) RETURNING id`, [o, room, now - 86_400_000])).rows[0].id);
  await query(`UPDATE bookings SET status='checked_out',checked_out_at=$2 WHERE id=$1`, [b, now]);
  const identity = { state: "VERIFIED" as const, code: "", screenId: screen, installId: "tv2:dev1", binding: 3, roomCode: "Q1" };
  await query(`INSERT INTO tv_account_registry(owner_id,install_id,acct,class,first_seen_ms,last_seen_ms,classified_by) VALUES($1,'tv2:dev1',$2,'GUEST',$3,$3,'staff:test')`, [o, T, now]);
  assert.equal(Number((await query(`SELECT privacy_remove_accounts AS x FROM tv_devices WHERE device_id='dev1'`)).rows[0].x), 0, "column default 0");
  const task = await claimAgentJob(client, { owner: o, roomId: room, version: 29, identity, now });
  assert.ok(task);
  assert.equal(task!.removeAccounts, false, "off by default");
  const data = { op: "authorize", jobId: task!.id, leaseToken: task!.leaseToken, installId: "tv2:dev1", bindingVersion: 3 };
  const auth = (extra: Record<string, unknown> = {}, t = now + 1000) => authorizeAgentJob(client, { owner: o, roomId: room, data: { ...data, ...extra }, identity, now: t });
  assert.deepEqual([(await auth({ step: "accounts" })).allowed, (await auth({ step: "accounts" })).removeAccounts], [true, false]);
  // the REPLACED device's switch never counts
  await query(`UPDATE tv_devices SET privacy_remove_accounts=1 WHERE device_id='old'`);
  assert.equal((await auth({ step: "accounts" })).removeAccounts, false);
  // the admin switch (the route's own SQL): only the room's ACTIVE paired device
  assert.equal((await query(routeSql(), [o, room, 1])).rowCount, 1);
  assert.equal((await query(routeSql(), [o, room + 99, 1])).rowCount, 0);
  const run1 = "a".repeat(32), run2 = "b".repeat(32);
  assert.deepEqual([(await auth({ step: "accounts" })).allowed, (await auth({ step: "accounts" })).removeAccounts], [true, true]);
  // malformed steps / runs are refused before anything else
  for (const step of ["", "ACCOUNTS", "account-", "account-other", "account-confirm; rm", "profiles", 7, null]) assert.deepEqual(await auth({ step, run: run1 }), { allowed: false, error: "INVALID_STEP" }, String(step));
  for (const run of [undefined, "", "A".repeat(32), "a".repeat(31), 5]) assert.deepEqual(await auth({ step: "account-first", target: T, run }), { allowed: false, error: "INVALID_RUN" }, String(run));
  // red team: «account-confirm» only for the run that got «account-first», exactly once
  assert.deepEqual(await auth({ step: "account-confirm", target: T, run: run1 }), { allowed: false, error: "RUN_NOT_FIRST" }, "confirm before first");
  assert.deepEqual([(await auth({ step: "account-first", target: T, run: run1 })).allowed], [true]);
  assert.deepEqual(await auth({ step: "account-confirm", target: T, run: run2 }), { allowed: false, error: "RUN_NOT_FIRST" }, "another run's confirm");
  { const a = await auth({ step: "account-confirm", target: T, run: run1 }); assert.deepEqual([a.allowed, a.removeAccounts], [true, true]); }
  assert.deepEqual(await auth({ step: "account-confirm", target: T, run: run1 }), { allowed: false, error: "RUN_ALREADY_CONFIRMED" }, "a second confirmation of the same run");
  assert.deepEqual(await auth({ step: "account-first", target: T, run: run1 }), { allowed: false, error: "RUN_ALREADY_CONFIRMED" }, "a confirmed run cannot start again");
  // the next account = a new run; review: an older confirmed run can never be replayed after a newer one
  assert.equal((await auth({ step: "account-first", target: T, run: run2 })).allowed, true);
  assert.deepEqual(await auth({ step: "account-first", target: T, run: run1 }), { allowed: false, error: "RUN_ALREADY_CONFIRMED" }, "replay of the older run after a newer «first»");
  // review: a «first» for a newer run abandons the previous unconfirmed one (only the latest can be confirmed)
  const run3 = "c".repeat(32);
  assert.equal((await auth({ step: "account-first", target: T, run: run3 })).allowed, true);
  assert.deepEqual(await auth({ step: "account-confirm", target: T, run: run2 }), { allowed: false, error: "RUN_NOT_FIRST" }, "an abandoned run cannot be confirmed");
  // red team: an authorize naming a step extends the lease (the account step can outlast the first 10 minutes) …
  const lease = async () => Number((await query(`SELECT lease_until_ms AS l FROM tv_privacy_jobs WHERE id=$1`, [task!.id])).rows[0].l);
  const l0 = await lease();
  await auth({ step: "accounts" }, l0 - 1000);
  const l1 = await lease();
  assert.ok(l1 > l0, "lease extended");
  // … review: never beyond ACCOUNT_RUN_MAX_MS after the claim (a looping TV cannot hold the job forever)
  for (let t = l1 - 1000, k = 0; k < 12; k++) { await auth({ step: "accounts" }, t); t = (await lease()) - 1000; }
  assert.ok((await lease()) <= now + ACCOUNT_RUN_MAX_MS, "lease capped from the claim");
  // review: the admin turns it off during the run → the very next destructive step is REFUSED by the server itself
  await query(`UPDATE tv_privacy_jobs SET lease_until_ms=$2 WHERE id=$1`, [task!.id, now + 60_000]);
  await query(routeSql(), [o, room, 0]);
  assert.deepEqual(await auth({ step: "account-confirm", target: T, run: run3 }), { allowed: false, error: "ACCOUNTS_DISABLED", removeAccounts: false });
  assert.deepEqual(await auth({ step: "account-first", target: T, run: "d".repeat(32) }), { allowed: false, error: "ACCOUNTS_DISABLED", removeAccounts: false });
  { const a = await auth({ step: "accounts" }); assert.deepEqual([a.allowed, a.removeAccounts], [true, false]); }
  // a new guest in the room → refused (no removal for the next guest's stay)
  await query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,'N','QA2','2026-07-03','2026-07-05','checked_in',$2,1,0,$3,$4)`, [o, room, now, now + 500]);
  await query(routeSql(), [o, room, 1]);
  const ng = await auth({ step: "accounts" }, now + 3000);
  assert.equal(ng.allowed, false, JSON.stringify(ng));
});

test("A5b. review: the report must match what the PMS confirmed — a removal without «account-confirm» goes to staff; run rows are dropped", async () => {
  const { query, client } = await fresh();
  const now = Date.now();
  const room = Number((await query(`INSERT INTO rooms(owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,'Q1','qa',2,1,10000,'clean') RETURNING id`, [o])).rows[0].id);
  const screen = Number((await query(`INSERT INTO tv_screens(owner_id,room_id,token,created_at,active,privacy_clear,privacy_executor,install_id,binding_version,privacy_baseline_binding) VALUES($1,$2,'tok-q1-abcdefghijklmnop',$3,1,1,'tv_agent','tv2:dev1',3,3) RETURNING id`, [o, room, now])).rows[0].id);
  await query(`INSERT INTO tv_devices(owner_id,device_id,public_key_spki,status,tv_screen_id,binding_version,created_at,last_seen_at) VALUES($1,'dev1','k','ACTIVE',$2,3,$3,$3),($1,'old','k','REPLACED',$2,2,$3,$3)`, [o, screen, now]);
  const b = Number((await query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,'P','QA','2026-07-01','2026-07-03','checked_in',$2,1,0,$3,$3) RETURNING id`, [o, room, now - 86_400_000])).rows[0].id);
  await query(`UPDATE bookings SET status='checked_out',checked_out_at=$2 WHERE id=$1`, [b, now]);
  const identity = { state: "VERIFIED" as const, code: "", screenId: screen, installId: "tv2:dev1", binding: 3, roomCode: "Q1" };
  await query(`INSERT INTO tv_account_registry(owner_id,install_id,acct,class,first_seen_ms,last_seen_ms,classified_by) VALUES($1,'tv2:dev1',$2,'GUEST',$3,$3,'staff:test')`, [o, T, now]);
  await query(`UPDATE tv_devices SET privacy_remove_accounts=1 WHERE device_id='dev1'`);
  const task = await claimAgentJob(client, { owner: o, roomId: room, version: 29, identity, now });
  const data = { jobId: task!.id, leaseToken: task!.leaseToken, installId: "tv2:dev1", bindingVersion: 3 };
  const auth = (extra: Record<string, unknown>) => authorizeAgentJob(client, { owner: o, roomId: room, data: { ...data, ...extra }, identity, now: now + 1000 });
  assert.equal((await auth({ step: "account-first", target: T, run: "a".repeat(32) })).allowed, true);
  assert.equal((await auth({ step: "account-confirm", target: T, run: "a".repeat(32) })).allowed, true);
  // v207 final: a Settings unlock no longer blocks every removal (the registry decides per account, test R1);
  // an account staff classified GUEST stays removable, any other target is refused
  await query(`INSERT INTO tv_screen_commands(owner_id,room_id,command,source,status,created_at,expires_at,delivered_at) VALUES($1,$2,'MENU_UNLOCK','manual','DONE',$3,$3,$3)`, [o, room, now]);
  assert.equal((await auth({ step: "account-first", target: T, run: "b".repeat(32) })).allowed, true, "staff-classified GUEST after an unlock");
  for (const target of [undefined, "", "fedcba9876543210", "0123456789ABCDEF", T + "0"]) assert.deepEqual(await auth({ step: "account-first", target, run: "c".repeat(32) }), { allowed: false, error: "TARGET_NOT_GUEST", removeAccounts: true }, String(target));
  // review: the confirmation must name the run's own account, and it must STILL be GUEST
  const T2 = "0123456789abcde0";
  await query(`INSERT INTO tv_account_registry(owner_id,install_id,acct,class,first_seen_ms,last_seen_ms,classified_by) VALUES($1,'tv2:dev1',$2,'GUEST',$3,$3,'staff:test')`, [o, T2, now]);
  assert.equal((await auth({ step: "account-first", target: T, run: "e".repeat(32) })).allowed, true);
  assert.deepEqual(await auth({ step: "account-confirm", target: T2, run: "e".repeat(32) }), { allowed: false, error: "TARGET_NOT_GUEST", removeAccounts: true }, "another (even GUEST) account at confirm");
  await query(`UPDATE tv_account_registry SET class='HOTEL' WHERE acct=$1`, [T]);
  assert.deepEqual(await auth({ step: "account-confirm", target: T, run: "e".repeat(32) }), { allowed: false, error: "TARGET_NOT_GUEST", removeAccounts: true }, "staff marked it HOTEL between first and confirm");
  await query(`UPDATE tv_account_registry SET class='GUEST' WHERE acct=$1`, [T]);
  // ONE confirmation, the TV claims TWO removals
  const r = await reportAgentJob(client, { owner: o, roomId: room, data: { ...report({ accountRemoval: "REMOVED_VERIFIED", accountsDetected: 2, accountsRemoved: 2 }), ...data }, identity, now: now + 2000 });
  assert.equal(r.status, "NEEDS_STAFF", JSON.stringify(r));
  const j = (await query(`SELECT error_code,checks FROM tv_privacy_jobs WHERE id=$1`, [task!.id])).rows[0];
  assert.equal(j.error_code, "ACCOUNT_REMOVAL_UNAUTHORIZED");
  assert.ok((j.checks as { pending: string[] }).pending.includes("ACCOUNT_REMOVAL_UNAUTHORIZED"));
  assert.equal(Number((await query(`SELECT count(*)::int AS n FROM tv_privacy_account_runs WHERE job_id=$1`, [task!.id])).rows[0].n), 0, "rows dropped when the job ends");
});

test("A6. re-pairing, replacement, revocation and any firmware / capability change turn the switch OFF", () => {
  const tv2 = readFileSync("scripts/tv2.mjs", "utf8");
  for (const st of ["ACTIVE", "REPLACED", "REVOKED"]) {
    const upd = [...tv2.matchAll(new RegExp(`UPDATE tv_devices SET status='${st}'[^\`]*`, "g"))].map((m) => m[0]);
    assert.ok(upd.length > 0 && upd.every((u) => u.includes("privacy_remove_accounts=0")), st);
  }
  assert.match(tv2, /UPDATE tv_devices SET privacy_remove_profiles=0,privacy_remove_accounts=0 WHERE owner_id=\$1 AND device_id=\$2/);
});

test("A7. TV side: the step runs only inside the check-out job, only with the switch; no guest-facing trigger; signature-only provider", () => {
  const agent = readFileSync("android-tv/src/gr/hotelcorali/tv/PrivacyAgent.java", "utf8");
  assert.match(agent, /task\.optBoolean\("removeAccounts", false\)/);
  assert.match(agent, /a\.optBoolean\("removeAccounts", false\)/);
  // order: accounts before profiles, apps and the final verification
  const iAcc = agent.indexOf("AccountCleanup.run("), iProf = agent.indexOf("ProfileCleaner.run("), iFinal = agent.indexOf("4. FINAL VERIFICATION");
  assert.ok(iAcc > 0 && iProf > iAcc && iFinal > iProf, `${iAcc} ${iProf} ${iFinal}`);
  // AccountCleanup.run is called from PrivacyAgent only (never from an activity / the guest UI)
  for (const f of readdirSync("android-tv/src/gr/hotelcorali/tv")) {
    if (f === "PrivacyAgent.java" || f === "AccountCleanup.java") continue;
    assert.doesNotMatch(readFileSync(`android-tv/src/gr/hotelcorali/tv/${f}`, "utf8"), /AccountCleanup\.run\(/, f);
  }
  const man = readFileSync("android-tv/AndroidManifest.xml", "utf8");
  assert.match(man, /<permission[^>]*ACCOUNT_CLEANUP"[^>]*protectionLevel="signature"/);
  assert.match(man, /<provider[^>]*\.CleanupProvider"[^>]*android:permission="gr\.hotelcorali\.tv\.permission\.ACCOUNT_CLEANUP"/);
  assert.doesNotMatch(man, /TestRunReceiver/);
  // the component has no activity / service / receiver / provider: only instrumentation
  const cm = readFileSync("android-tv/accountcleanup/AndroidManifest.xml", "utf8");
  assert.doesNotMatch(cm, /<(activity|service|receiver|provider)\b/);
  assert.match(cm, /<instrumentation[^>]*\.AccountUiCleanup"/);
  // never the whole-device options
  const sel = readFileSync("android-tv/accountcleanup/src/gr/hotelcorali/tv/accountcleanup/Selectors.java", "utf8");
  for (const w of ["reset", "erase", "factory", "offline", "basic mode"]) assert.ok(sel.toLowerCase().includes(`"${w}"`), w);
});

test("A8. review: no test-only receiver or fixture account type in the shipped sources", () => {
  const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(`${d}/${e.name}`) : [`${d}/${e.name}`]));
  for (const f of [...walk("android-tv/src"), ...walk("android-tv/accountcleanup"), "android-tv/AndroidManifest.xml"]) {
    const t = readFileSync(f, "utf8");
    assert.ok(!/TestRunReceiver|gr\.hotelcorali\.poc/.test(t), f);
  }
});

test("A9. coverage: a verified Google-account removal ALONE is never a complete privacy clean-up", () => {
  const ok = { accounts: 0, accountsDetected: 1, accountsRemoved: 1, accountRemoval: "REMOVED_VERIFIED", accountRelock: "RESTORED" };
  assert.equal(cleanupState(asJob(outcome(report(ok)))).state, "VERIFIED_CLEAN", "control: everything else verified");
  for (const [what, extra, prot] of [
    ["a streaming app not cleared", { results: APPROVED_PACKAGES.map((p, i) => ({ package: p, status: i === 0 ? "FAILED" : "CLEARED_LOCAL" })) }, {}],
    ["guest-installed app not cleared", { guestApps: [{ package: "com.example.guestapp", status: "FAILED" }] }, {}],
    ["guest apps unreadable", { guestAppsRead: false }, {}],
    ["a guest TV profile left", { profiles: 1, profileRemoval: "NONE" }, {}],
    ["profiles unread", { profiles: null }, {}],
    ["welcome screen not confirmed", { welcome: false }, {}],
    ["an unclassified account alone", { accountsUnclassified: 1 }, {}],
    ["another account type left", { accountsOtherType: 1 }, {}],
    ["an unclassified account left", { accountRemoval: "PARTIAL", accountError: "UNCLASSIFIED", accountsUnclassified: 1, accounts: 1 }, {}],
    ["Bluetooth device left", { bluetooth: 1 }, {}],
    ["cache not cleared", { cache: false }, {}],
    ["Ambient / Google Photos changed", {}, { ambient: "CHANGED" }],
    ["hotel account missing", {}, { hotelAccount: "MISSING" }],
    ["Settings lock changed", {}, { lock: "CHANGED" }],
    ["internet not validated", {}, { internet: "NOT_VALIDATED" }],
    ["Settings relock not restored", { accountRelock: "FAILED" }, {}],
  ] as const) {
    const out = outcome(report({ ...ok, ...extra }, prot));
    assert.notEqual(out.status, "READY", what);
    assert.notEqual(cleanupState(asJob(out)).state, "VERIFIED_CLEAN", `${what}: ${JSON.stringify(out.pending)}`);
  }
  // the internet after the clean-up not checked (UNKNOWN, or an older TV that sends nothing): never «verified clean»
  for (const internet of ["UNKNOWN", undefined]) {
    const st = cleanupState(asJob(outcome(report(ok, { internet }))));
    assert.equal(st.state, "PARTIAL_CLEAN", String(internet));
    assert.ok(st.missing.includes("INTERNET_NOT_CHECKED"), String(internet));
  }
});

test("A5c. a NEW check-in between «account-first» and «account-confirm» → refused, job blocked (no removal for the next guest's stay)", async () => {
  const { query, client } = await fresh();
  const now = Date.now();
  const room = Number((await query(`INSERT INTO rooms(owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,'Q1','qa',2,1,10000,'clean') RETURNING id`, [o])).rows[0].id);
  const screen = Number((await query(`INSERT INTO tv_screens(owner_id,room_id,token,created_at,active,privacy_clear,privacy_executor,install_id,binding_version,privacy_baseline_binding) VALUES($1,$2,'tok-q1-abcdefghijklmnop',$3,1,1,'tv_agent','tv2:dev1',3,3) RETURNING id`, [o, room, now])).rows[0].id);
  await query(`INSERT INTO tv_devices(owner_id,device_id,public_key_spki,status,tv_screen_id,binding_version,created_at,last_seen_at,privacy_remove_accounts) VALUES($1,'dev1','k','ACTIVE',$2,3,$3,$3,1)`, [o, screen, now]);
  const b = Number((await query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,'P','QA','2026-07-01','2026-07-03','checked_in',$2,1,0,$3,$3) RETURNING id`, [o, room, now - 86_400_000])).rows[0].id);
  await query(`UPDATE bookings SET status='checked_out',checked_out_at=$2 WHERE id=$1`, [b, now]);
  const identity = { state: "VERIFIED" as const, code: "", screenId: screen, installId: "tv2:dev1", binding: 3, roomCode: "Q1" };
  await query(`INSERT INTO tv_account_registry(owner_id,install_id,acct,class,first_seen_ms,last_seen_ms,classified_by) VALUES($1,'tv2:dev1',$2,'GUEST',$3,$3,'staff:test')`, [o, T, now]);
  const task = await claimAgentJob(client, { owner: o, roomId: room, version: 29, identity, now });
  const data = { jobId: task!.id, leaseToken: task!.leaseToken, installId: "tv2:dev1", bindingVersion: 3 };
  const auth = (extra: Record<string, unknown>, t: number) => authorizeAgentJob(client, { owner: o, roomId: room, data: { ...data, ...extra }, identity, now: t });
  assert.equal((await auth({ step: "account-first", target: T, run: "a".repeat(32) }, now + 1000)).allowed, true);
  await query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,'N','QA2','2026-07-03','2026-07-05','checked_in',$2,1,0,$3,$3)`, [o, room, now + 1500]);
  const c = await auth({ step: "account-confirm", target: T, run: "a".repeat(32) }, now + 2000);
  assert.deepEqual([c.allowed, c.error], [false, "NEW_GUEST"], JSON.stringify(c));
  const j = (await query(`SELECT status FROM tv_privacy_jobs WHERE id=$1`, [task!.id])).rows[0];
  assert.match(String(j.status), /BLOCKED/, String(j.status));
  assert.equal(Number((await query(`SELECT count(*)::int AS n FROM tv_privacy_account_runs WHERE job_id=$1`, [task!.id])).rows[0].n), 0, "runs dropped");
});

test("A12. (review 16/12/2026, MEDIUM-2) guest-account removal on: the job waits while the automatic check-out language is still on its way to the TV (≤ 15′); switch off or no such command → claimed at once", async () => {
  const { query, client } = await fresh();
  const now = Date.now();
  const room = Number((await query(`INSERT INTO rooms(owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,'Q1','qa',2,1,10000,'clean') RETURNING id`, [o])).rows[0].id);
  const screen = Number((await query(`INSERT INTO tv_screens(owner_id,room_id,token,created_at,active,privacy_clear,privacy_executor,install_id,binding_version,privacy_baseline_binding) VALUES($1,$2,'tok-q1-abcdefghijklmnop',$3,1,1,'tv_agent','tv2:dev1',3,3) RETURNING id`, [o, room, now])).rows[0].id);
  await query(`INSERT INTO tv_devices(owner_id,device_id,public_key_spki,status,tv_screen_id,binding_version,created_at,last_seen_at) VALUES($1,'dev1','k','ACTIVE',$2,3,$3,$3)`, [o, screen, now]);
  const b = Number((await query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,'P','QA','2026-07-01','2026-07-03','checked_in',$2,1,0,$3,$3) RETURNING id`, [o, room, now - 86_400_000])).rows[0].id);
  await query(`UPDATE bookings SET status='checked_out',checked_out_at=$2 WHERE id=$1`, [b, now]);
  const identity = { state: "VERIFIED" as const, code: "", screenId: screen, installId: "tv2:dev1", binding: 3, roomCode: "Q1" };
  const cmd = async (status: string, createdAt: number, source = "auto", command = "SET_LANGUAGE") => {
    await query(`DELETE FROM tv_screen_commands`);
    await query(`INSERT INTO tv_screen_commands(owner_id,room_id,command,source,status,created_at,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7)`, [o, room, command, source, status, createdAt, createdAt + 3_600_000]);
  };
  const claim = async (t = now) => { const r = await claimAgentJob(client, { owner: o, roomId: room, version: 29, identity, now: t }); if (r) await query(`UPDATE tv_privacy_jobs SET status='QUEUED',lease_until_ms=NULL,claim_hash=NULL`); return r; };
  // switch off: the language does not matter (no account step)
  await cmd("PENDING", now);
  assert.ok(await claim(), "switch off → claimed");
  await query(`UPDATE tv_devices SET privacy_remove_accounts=1`);
  assert.equal(await claim(), null, "switch on + automatic language waiting → wait");
  await cmd("DELIVERED", now);
  assert.equal(await claim(), null, "delivered, not yet reported → wait");
  for (const st of ["EXECUTED", "FAILED", "CANCELLED", "UNVERIFIED"]) { await cmd(st, now); assert.ok(await claim(), `${st} → claimed`); }
  await cmd("PENDING", now, "manual");
  assert.ok(await claim(), "a staff language command does not hold the job");
  await cmd("PENDING", now, "auto", "MENU_LOCK");
  assert.ok(await claim(), "another automatic command does not hold the job");
  // full review (test gap): another room's automatic language command does not hold this room's job
  const other = Number((await query(`INSERT INTO rooms(owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,'Q2','qa',2,1,10000,'clean') RETURNING id`, [o])).rows[0].id);
  await query(`DELETE FROM tv_screen_commands`);
  await query(`INSERT INTO tv_screen_commands(owner_id,room_id,command,source,status,created_at,expires_at) VALUES($1,$2,'SET_LANGUAGE','auto','PENDING',$3,$4)`, [o, other, now, now + 3_600_000]);
  assert.ok(await claim(), "another room's language command does not hold the job");
  await cmd("PENDING", now - 16 * 60_000);
  assert.ok(await claim(), "never more than 15′: an old command no longer holds the job");
  // an expired command never holds the job; a wait leaves the job untouched (no attempt counted, no run row)
  await query(`DELETE FROM tv_screen_commands`);
  await query(`INSERT INTO tv_screen_commands(owner_id,room_id,command,source,status,created_at,expires_at) VALUES($1,$2,'SET_LANGUAGE','auto','PENDING',$3,$4)`, [o, room, now - 60_000, now - 1]);
  assert.ok(await claim(), "expired → claimed");
  const before = (await query(`SELECT status,attempt_count FROM tv_privacy_jobs`)).rows[0];
  await query(`DELETE FROM tv_privacy_account_runs`);
  await cmd("PENDING", now);
  assert.equal(await claim(), null);
  assert.deepEqual((await query(`SELECT status,attempt_count FROM tv_privacy_jobs`)).rows[0], before, "the wait changes nothing");
  assert.equal((await query(`SELECT count(*)::int AS n FROM tv_privacy_account_runs`)).rows[0].n, 0);
  // a new guest checked in meanwhile: blocked at once (their own language command does not delay it)
  await query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,'P2','QB','2026-07-03','2026-07-05','checked_in',$2,1,0,$3,$3)`, [o, room, now + 1000]);
  assert.equal(await claim(now + 2000), null);
  assert.equal((await query(`SELECT error_code FROM tv_privacy_jobs`)).rows[0].error_code, "NEW_GUEST");
});

test("A13. (owner 16/12/2026, returning guest) a GUEST account removed AND verified gone is forgotten by the registry; HOTEL / UNKNOWN rows and an unconfirmed removal are kept", async () => {
  const H = "a00000000000000a", U = "a00000000000000b", T2 = "a00000000000000c";
  const run = async (claimed: number, removal = "REMOVED_VERIFIED", twice = false) => {
    const { query, client } = await fresh();
    const now = Date.now();
    const room = Number((await query(`INSERT INTO rooms(owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,'Q13','qa',2,1,10000,'clean') RETURNING id`, [o])).rows[0].id);
    const screen = Number((await query(`INSERT INTO tv_screens(owner_id,room_id,token,created_at,active,privacy_clear,privacy_executor,install_id,binding_version,privacy_baseline_binding) VALUES($1,$2,'tok-q13-abcdefghijklmno',$3,1,1,'tv_agent','tv2:dev13',3,3) RETURNING id`, [o, room, now])).rows[0].id);
    await query(`INSERT INTO tv_devices(owner_id,device_id,public_key_spki,status,tv_screen_id,binding_version,created_at,last_seen_at,privacy_remove_accounts) VALUES($1,'dev13','k','ACTIVE',$2,3,$3,$3,1)`, [o, screen, now]);
    const identity = { state: "VERIFIED" as const, code: "", screenId: screen, installId: "tv2:dev13", binding: 3, roomCode: "Q13" };
    await query(`INSERT INTO tv_account_sight(owner_id,install_id,last_report_ms,last_locked) VALUES($1,'tv2:dev13',$2,1)`, [o, now - 60_000]); // the TV has reported (registry rows exist)
    for (const [acct, cls] of [[T, "GUEST"], [T2, "GUEST"], [H, "HOTEL"], [U, "UNKNOWN"]]) await query(`INSERT INTO tv_account_registry(owner_id,install_id,acct,class,first_seen_ms,last_seen_ms,classified_by) VALUES($1,'tv2:dev13',$2,$3,$4,$4,'staff:test')`, [o, acct, cls, now]);
    const b = Number((await query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,'Q13','QA','2026-07-01','2026-07-03','checked_in',$2,1,0,$3,$3) RETURNING id`, [o, room, now - 86_400_000])).rows[0].id);
    await query(`UPDATE bookings SET status='checked_out',checked_out_at=$2 WHERE id=$1`, [b, now]);
    const task = await claimAgentJob(client, { owner: o, roomId: room, version: 29, identity, now });
    const d = { jobId: task!.id, leaseToken: task!.leaseToken, installId: "tv2:dev13", bindingVersion: 3 };
    const auth = (x: Record<string, unknown>) => authorizeAgentJob(client, { owner: o, roomId: room, data: { ...d, ...x }, identity, now: now + 1000 });
    assert.equal((await auth({ step: "account-first", target: T, run: "a".repeat(32) })).allowed, true);
    assert.equal((await auth({ step: "account-confirm", target: T, run: "a".repeat(32) })).allowed, true);
    if (twice) {
      assert.equal((await auth({ step: "account-first", target: T, run: "b".repeat(32) })).allowed, true);
      assert.equal((await auth({ step: "account-confirm", target: T, run: "b".repeat(32) })).allowed, true);
    }
    const r = await reportAgentJob(client, { owner: o, roomId: room, data: { ...report({ accounts: 0, accountRemoval: removal, accountsDetected: claimed, accountsRemoved: claimed }), ...d }, identity, now: now + 2000 });
    const live = (await query(`SELECT acct FROM tv_account_registry WHERE owner_id=$1 AND install_id='tv2:dev13' AND gone_at_ms IS NULL ORDER BY acct`, [o])).rows.map((x) => String(x.acct));
    const tomb = (await query(`SELECT acct,classified_by,gone_at_ms FROM tv_account_registry WHERE owner_id=$1 AND install_id='tv2:dev13' AND classified_by LIKE 'removed:%'`, [o])).rows.map((x) => [String(x.acct), String(x.classified_by), Number(x.gone_at_ms)]);
    const code = String((await query(`SELECT error_code FROM tv_privacy_jobs WHERE id=$1`, [task!.id])).rows[0].error_code ?? "");
    return { status: r.status, code, rows: live, tomb, job: task!.id, at: now + 2000 };
  };
  // the TV claims 2 removals, the PMS confirmed only T → staff; nothing forgotten
  const bad = await run(2);
  assert.equal(bad.code, "ACCOUNT_REMOVAL_UNAUTHORIZED");
  assert.deepEqual([bad.rows, bad.tomb], [[H, U, T2, T].sort(), []], "unconfirmed evidence: the registry is untouched");
  // review (L4): the SAME account confirmed in two runs is one confirmed removal, not two
  const dup = await run(2, "REMOVED_VERIFIED", true);
  assert.equal(dup.code, "ACCOUNT_REMOVAL_UNAUTHORIZED");
  assert.deepEqual(dup.tomb, [], "two runs for one account never cover a claim of two removals");
  // a removal that was not verified (PARTIAL / FAILED / UNVERIFIED) keeps the registry as it is
  for (const st of ["PARTIAL", "FAILED", "UNVERIFIED"]) assert.deepEqual((await run(1, st)).tomb, [], st);
  // T confirmed and verified removed → removal tombstone for T (audit kept); T2 (GUEST, not this run's), HOTEL, UNKNOWN untouched
  const ok = await run(1);
  assert.notEqual(ok.code, "ACCOUNT_REMOVAL_UNAUTHORIZED");
  assert.deepEqual(ok.rows, [H, U, T2].sort());
  assert.deepEqual(ok.tomb, [[T, `removed:job${ok.job}`, ok.at]], "only the verified-removed GUEST account gets the tombstone");
});

test("A14. (full review 16/12/2026, test gap) the TV poll queues and delivers the automatic language BEFORE it claims the clearing — the wait applies from the first poll after check-out", () => {
  const route = readFileSync("app/api/public/tv/[token]/urgent/route.ts", "utf8");
  const lang = route.indexOf("await tvAutoLanguage("), deliver = route.indexOf("await agentCheck("), claim = route.indexOf("await agentPrivacyClaim(");
  assert.ok(lang > 0 && claim > 0 && lang < claim, `${lang} ${claim}`);
  assert.ok(deliver > 0 && deliver < claim, `${deliver} ${claim}`);
});
