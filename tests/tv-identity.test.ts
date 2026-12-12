// v206 (Phase 1+2): Corali TV installation identity, room binding and guest-data cleanup verification — on the real
// schema (PGlite). Numbered as in the Phase 1+2 instructions (1–18). HORIZON and Xiaomi go through the same code.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { acknowledgeMismatch, approveInstallation, checkIdentity, enrollOnSetup, identityOverview, identityRisks, rejectInstallation, releaseBinding, MAX_PENDING_PER_SCREEN } from "../scripts/tv-identity.mjs";
import { baselineState, enrollmentAction, identityState, IDENTITY_MIN_APP, mayClear, mayUseScreen, normalizeBinding, normalizeInstallId } from "../scripts/tv-identity-core.mjs";
import { authorizeAgentJob, claimAgentJob, holdsLease, lockComparison, reportAgentJob } from "../scripts/tv-agent-privacy.mjs";
import { agentOutcome, APPROVED_PACKAGES, isProtectedPackage, isRemovableGuestPackage, PROTECTED_PACKAGES, PROTECTED_PREFIXES } from "../scripts/tv-privacy-core.mjs";
import { checkinPrivacyRisk, normalizeCheckinRule, privacyJobVerdict, readyEvidenceGaps, readyUnproven } from "../scripts/tv-privacy-verdict-core.mjs";
import { checkinPrivacy } from "../scripts/tv-privacy-checkin.mjs";
import { checkReliability } from "../scripts/reliability-core.mjs";
import { buildIncidents } from "../scripts/alert-intel-core.mjs";

const o = "hotel-corali", H = 3_600_000, MIN = 60_000;
type Row = Record<string, unknown>;
const A = "1b4e28ba-2fa1-4d2a-9f3c-1a2b3c4d5e6f", B = "7d444840-9dc0-41e2-b0a1-0123456789ab", C = "a0a0a0a0-b1b1-4c2c-8d3d-e4e4e4e4e4e4";

async function fresh() {
  const db = new PGlite();
  await db.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const query = async (sql: string, params: unknown[] = []) => { const r = await db.query<Row>(sql, params); return { rows: r.rows, rowCount: r.affectedRows || r.rows.length }; };
  let chain: Promise<void> = Promise.resolve();
  const connect = async () => { let release!: () => void; const prev = chain; chain = new Promise<void>((r) => { release = r; }); await prev; return { query, release }; };
  return { pool: { query, connect }, query };
}
type Q = Awaited<ReturnType<typeof fresh>>["query"];

/** A room with an active, protected Corali TV that clears itself (tv_agent). */
async function room(q: Q, code = "Q1") {
  const now = Date.now();
  const id = Number((await q(`INSERT INTO rooms(owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,$2,'qa',2,1,10000,'clean') RETURNING id`, [o, code])).rows[0].id);
  const screen = Number((await q(`INSERT INTO tv_screens(owner_id,room_id,token,created_at,active,privacy_clear,privacy_executor) VALUES($1,$2,$3,$4,1,1,'tv_agent') RETURNING id`, [o, id, `tok-${code}-${now}`, now])).rows[0].id);
  return { id, screen, code };
}
async function booking(q: Q, roomId: number, ref: string, status: string, extra: Row = {}) {
  const now = Date.now();
  return Number((await q(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at,checked_out_at) VALUES($1,$2,'QA',$3,$4,$5,$6,1,0,$7,$8,$9) RETURNING id`,
    [o, ref, "2026-07-01", "2026-07-03", status, roomId, now, extra.inAt ?? null, extra.outAt ?? null])).rows[0].id);
}
/** A checked-out guest and the clearing job the check-out trigger creates. */
async function checkout(q: Q, r: { id: number }, ref = "PREV") {
  const now = Date.now();
  const b = await booking(q, r.id, ref, "checked_in", { inAt: now - 30 * H });
  await q(`UPDATE bookings SET status='checked_out',checked_out_at=$2 WHERE id=$1`, [b, now - MIN]);
  const j = (await q(`SELECT id,status,executor FROM tv_privacy_jobs WHERE owner_id=$1 AND booking_id=$2`, [o, b])).rows[0];
  assert.ok(j, "the check-out trigger created a job");
  assert.deepEqual([j.status, j.executor], ["QUEUED", "tv_agent"]);
  return { booking: b, job: Number(j.id) };
}
/** Each test installation's device key (v206 security decision): fixed per installation id. */
const keyOf = (iid: string | null) => (iid ? createHash("sha256").update(`key:${iid}`).digest("hex") : null);
const enroll = async (pool: Awaited<ReturnType<typeof fresh>>["pool"], screenId: number, installId: string | null, version: number | null = 22) => {
  const c = await pool.connect();
  try { await c.query("BEGIN"); const r = await enrollOnSetup(c, { owner: o, screenId, installId, version, deviceKey: keyOf(installId) }); await c.query("COMMIT"); return r; } finally { c.release(); }
};
/** The TV's 20-second check reported the binding of its saved baseline (bb=). */
const baselineSeen = (q: Q, screenId: number) => q(`UPDATE tv_screens SET privacy_baseline_at=$2,privacy_baseline_binding=binding_version WHERE id=$1`, [screenId, Date.now()]);
const LOCKED = "s3a1h1p3g0e0", UNLOCKED = "s0a1h1p0g0e0";
const ident = (pool: { query: Q }, screenId: number, installId: string | null, binding: number | null, version: number | null = 22) => checkIdentity(pool, { owner: o, screenId, installId, binding, version, deviceKey: keyOf(installId) });
/** A complete, successful report from Corali TV 1.21 (evidence v2). */
const goodReport = (job: number, lease: string, id: { installId: string | null; binding: number | null; screenId: number | null; roomCode: string | null }) => ({
  jobId: job, leaseToken: lease, installId: id.installId, bindingVersion: id.binding, adb: "PASS", baseline: true, baselineState: "VALID", // (the server recomputes it)
  baselineBinding: { installId: id.installId, bindingVersion: id.binding, screenId: id.screenId, room: id.roomCode },
  results: APPROVED_PACKAGES.map((p) => ({ package: p, status: "CLEARED_LOCAL" })), guestApps: [], guestAppsRead: true, cache: true,
  accounts: 0, profiles: 0, bluetooth: 0, welcome: true, protected: { hotelAccount: "PRESENT", hotelAccounts: 1, network: "SAME", lock: "SAME", lockNow: LOCKED, lockBase: LOCKED, apps: "SAME", protectedGuestApps: 0 },
});
const v2Ready = () => { const out = agentOutcome(goodReport(1, "x", { installId: A, binding: 1, screenId: 1, roomCode: "Q1" }), { v2: true, identity: "VERIFIED", policy: "NONE", lockState: "LOCKED" }); assert.equal(out.status, "READY", JSON.stringify(out)); const c = out.checks as Row;
  // certification review: a fully proven READY also checked Ambient Mode (app ≥ 1.29) and the internet after the clean-up
  return { ...c, agent: 29, protected: { ...(c.protected as Row), ambient: "SAME", internet: "VALIDATED" }, pending: out.pending }; };

test("1. enrollment: a staff setup code enrolls the installation (binding 1), the TV is VERIFIED and may clear", async () => {
  const { pool, query } = await fresh();
  const r = await room(query);
  const e = await enroll(pool, r.screen, A);
  assert.deepEqual([e.state, e.action, e.bindingVersion], ["VERIFIED", "ENROLL", 1]);
  const id = await ident(pool, r.screen, A, 1);
  assert.deepEqual([id.state, id.binding, id.screenId, id.roomCode], ["VERIFIED", 1, r.screen, "Q1"]);
  assert.ok(mayClear(id) && mayUseScreen(id));
  const row = (await query(`SELECT status,binding_version,enrolled_via FROM tv_installations WHERE install_id=$1`, [A])).rows[0];
  assert.deepEqual([row.status, Number(row.binding_version), row.enrolled_via], ["APPROVED", 1, "setup_code"]);
  // The same code again on the same installation: nothing changes (no new binding version).
  assert.deepEqual([(await enroll(pool, r.screen, A)).action, Number((await query(`SELECT binding_version FROM tv_screens WHERE id=$1`, [r.screen])).rows[0].binding_version)], ["CONFIRM", 1]);
  // A held binding older than the current one: the same installation, but not verified for clearing until it syncs.
  assert.equal((await ident(pool, r.screen, A, 0)).state, "STALE_BINDING");
  assert.equal(mayClear(await ident(pool, r.screen, A, 0)), false);
  // Installation ids: random UUIDs only; case-insensitive; anything else is no id at all.
  assert.equal(normalizeInstallId(A.toUpperCase()), A);
  for (const bad of ["", "abc", "00000000-0000-0000-0000-000000000000", `${A}x`, 42, null, "1b4e28ba-2fa1-1d2a-9f3c-1a2b3c4d5e6f"]) assert.equal(normalizeInstallId(bad), null, String(bad));
  assert.deepEqual([normalizeBinding("3"), normalizeBinding("-1"), normalizeBinding("x"), normalizeBinding(5)], [3, null, null, 5]);
});

test("2. duplicate installation / shared token: a second installation with the same token is a MISMATCH — gets nothing, raises DEVICE_IDENTITY_MISMATCH; the verified TV keeps working", async () => {
  const { pool, query } = await fresh();
  const r = await room(query);
  await enroll(pool, r.screen, A);
  const { job } = await checkout(query, r);
  const clone = await ident(pool, r.screen, B, 1);
  assert.deepEqual([clone.state, clone.code], ["MISMATCH", "OTHER_INSTALLATION"]);
  assert.equal(mayUseScreen(clone), false, "no commands / policy / screen state for the clone");
  const c0 = await pool.connect();
  try { assert.equal(await claimAgentJob(c0, { owner: o, roomId: r.id, version: 22, identity: clone }), null, "no clearing for the clone"); } finally { c0.release(); }
  const s = (await query(`SELECT install_id,identity_mismatch_code,identity_mismatch_count FROM tv_screens WHERE id=$1`, [r.screen])).rows[0];
  assert.deepEqual([s.install_id, s.identity_mismatch_code, Number(s.identity_mismatch_count)], [A, "OTHER_INSTALLATION", 1], "binding unchanged, mismatch recorded");
  assert.equal((await query(`SELECT status FROM tv_installations WHERE install_id=$1`, [B])).rows[0].status, "PENDING", "recorded, never approved by itself");
  // Staff-visible, high priority.
  const rel = await checkReliability({ pool, owner: o, now: Date.now() });
  const item = rel.areas.find((a: Row) => a.key === "turnover")?.items.find((i: Row) => i.key === `tv-identity:${r.screen}`);
  assert.equal(item?.level, "fail");
  assert.match(String(item?.text), /DEVICE_IDENTITY_MISMATCH · Δωμάτιο Q1/);
  assert.equal(buildIncidents(rel, Date.now()).find((i: Row) => i.key === `tv-identity:${r.screen}`)?.priority, "high");
  // The verified installation still gets its run; nothing was deleted.
  const id = await ident(pool, r.screen, A, 1);
  const c = await pool.connect();
  try { assert.equal((await claimAgentJob(c, { owner: o, roomId: r.id, version: 22, identity: id }))?.id, job); } finally { c.release(); }
  // Staff checked the TV: the alert closes (and comes back with the next mismatch).
  assert.equal((await acknowledgeMismatch(pool, { owner: o, screenId: r.screen })).ok, true);
  assert.equal((await identityRisks(pool, o)).mismatch.length, 0);
  await ident(pool, r.screen, B, 1);
  assert.equal((await identityRisks(pool, o)).mismatch.length, 1);
  // A token holder cannot flood the registry with invented installations.
  for (let i = 0; i < 10; i++) await ident(pool, r.screen, `${String(i).padStart(8, "0")}-1111-4111-8111-111111111111`, 1);
  assert.ok(Number((await query(`SELECT count(*)::int AS n FROM tv_installations WHERE tv_screen_id=$1 AND status='PENDING'`, [r.screen])).rows[0].n) <= MAX_PENDING_PER_SCREEN);
});

test("3. wrong identity: an app ≥ 1.21 without an installation id, or an old client on an enrolled TV, is a MISMATCH", async () => {
  const { pool, query } = await fresh();
  const r = await room(query);
  assert.deepEqual([(await ident(pool, r.screen, null, null, IDENTITY_MIN_APP)).state, (await ident(pool, r.screen, null, null, IDENTITY_MIN_APP)).code], ["MISMATCH", "INSTALL_ID_MISSING"]);
  assert.equal((await ident(pool, r.screen, "not-a-uuid", 1, IDENTITY_MIN_APP)).state, "MISMATCH", "an invalid id is no id");
  await enroll(pool, r.screen, A);
  const legacy = await ident(pool, r.screen, null, null, 21);
  assert.deepEqual([legacy.state, legacy.code], ["MISMATCH", "LEGACY_CLIENT_ON_ENROLLED_TV"], "an old client cannot bypass the identity check");
  assert.equal(mayClear(legacy) || mayUseScreen(legacy), false);
});

test("4. wrong room: an installation verified for room A using room B's token is a MISMATCH (WRONG_ROOM) — no clearing in either room", async () => {
  const { pool, query } = await fresh();
  const a = await room(query, "A1"), b = await room(query, "B1");
  await enroll(pool, a.screen, A);
  await checkout(query, b, "PB");
  const x = await ident(pool, b.screen, A, 1);
  assert.deepEqual([x.state, x.code], ["MISMATCH", "WRONG_ROOM"]);
  const c = await pool.connect();
  try { assert.equal(await claimAgentJob(c, { owner: o, roomId: b.id, version: 22, identity: x }), null); } finally { c.release(); }
  // Even a forged VERIFIED identity cannot claim another room's job: the claim re-checks the binding in SQL.
  const forged = { ...(await ident(pool, a.screen, A, 1)), screenId: b.screen };
  const c2 = await pool.connect();
  try { assert.equal(await claimAgentJob(c2, { owner: o, roomId: b.id, version: 22, identity: forged }), null); } finally { c2.release(); }
  assert.equal((await query(`SELECT status FROM tv_privacy_jobs WHERE room_id=$1`, [b.id])).rows[0].status, "QUEUED", "untouched");
});

test("5. reassignment: a staff code of an empty room moves the installation there — the old room keeps its token and pending jobs, without a verified TV", async () => {
  const { pool, query } = await fresh();
  const a = await room(query, "A1"), b = await room(query, "B1");
  await enroll(pool, a.screen, A);
  // (Room A is empty and has no clearing waiting — otherwise the move is a request for staff, see «full review».)
  const e = await enroll(pool, b.screen, A);
  assert.deepEqual([e.state, e.action, e.bindingVersion], ["VERIFIED", "REASSIGN", 1]);
  const { job } = await checkout(query, a, "PA");
  const sa = (await query(`SELECT install_id,binding_version,token FROM tv_screens WHERE id=$1`, [a.screen])).rows[0];
  assert.deepEqual([sa.install_id, Number(sa.binding_version)], [null, 2], "room A: no verified TV, binding changed (old baselines invalid)");
  assert.ok(sa.token, "the token of room A is not revoked");
  assert.equal((await query(`SELECT status FROM tv_privacy_jobs WHERE id=$1`, [job])).rows[0].status, "QUEUED", "room A's clearing waits (staff) — nothing deleted");
  assert.equal((await ident(pool, b.screen, A, 1)).state, "VERIFIED");
  assert.equal((await ident(pool, a.screen, A, 1)).state, "MISMATCH", "the moved TV no longer speaks for room A");
  // The unique index: one installation can never be the verified TV of two rooms.
  await assert.rejects(query(`UPDATE tv_screens SET install_id=$2 WHERE id=$1`, [a.screen, A]));
  // An occupied room (another verified installation) is never taken over by a code alone.
  await enroll(pool, a.screen, C);
  assert.equal((await enroll(pool, a.screen, A)).state, "PENDING");
  assert.equal((await query(`SELECT install_id FROM tv_screens WHERE id=$1`, [a.screen])).rows[0].install_id, C);
});

test("6. reinstall needs enrollment: a new installation for an enrolled room waits for staff; approval supersedes (never deletes) the old one", async () => {
  const { pool, query } = await fresh();
  const r = await room(query);
  await enroll(pool, r.screen, A);
  const e = await enroll(pool, r.screen, B); // the app was reinstalled / its data cleared → new id, same room code
  assert.deepEqual([e.state, e.action, e.bindingVersion], ["PENDING", "PENDING", null]);
  // v206 review: a staff enrollment waiting for approval is «pending» (not a 🔴 device-identity mismatch alert).
  const risks = await identityRisks(pool, o);
  assert.deepEqual([risks.mismatch.length, risks.pending], [0, ["Q1"]], "staff see it at once, as waiting for approval");
  assert.equal((await ident(pool, r.screen, B, 1)).state, "MISMATCH", "not verified before approval");
  assert.equal((await ident(pool, r.screen, A, 1)).state, "VERIFIED", "the old one is untouched");
  const pending = Number((await query(`SELECT id FROM tv_installations WHERE install_id=$1`, [B])).rows[0].id);
  const c = await pool.connect();
  let res;
  try { await c.query("BEGIN"); res = await approveInstallation(c, { owner: o, installationId: pending, staffId: "7" }); await c.query("COMMIT"); } finally { c.release(); }
  assert.deepEqual([res.ok, res.bindingVersion], [true, 2]);
  assert.equal((await ident(pool, r.screen, B, 2)).state, "VERIFIED");
  assert.equal((await ident(pool, r.screen, A, 1)).state, "MISMATCH");
  const rows = (await query(`SELECT install_id,status,decided_by FROM tv_installations WHERE owner_id=$1 ORDER BY id`, [o])).rows;
  assert.deepEqual(rows.map((x) => [x.install_id, x.status]), [[A, "SUPERSEDED"], [B, "APPROVED"]], "kept, with the staff decision");
  assert.equal(rows[1].decided_by, "7");
  assert.equal((await identityRisks(pool, o)).mismatch.length, 1, "the old installation still knocking is still a mismatch");
  // Rejecting: only a pending one; it stays recorded and never becomes verified.
  await enroll(pool, r.screen, C);
  const cid = Number((await query(`SELECT id FROM tv_installations WHERE install_id=$1`, [C])).rows[0].id);
  assert.equal((await rejectInstallation(pool, { owner: o, installationId: cid, staffId: "7" })).ok, true);
  assert.equal((await rejectInstallation(pool, { owner: o, installationId: cid, staffId: "7" })).ok, false);
  assert.equal((await ident(pool, r.screen, C, 2)).state, "MISMATCH");
  const c2 = await pool.connect();
  try { assert.equal((await approveInstallation(c2, { owner: o, installationId: cid, staffId: "7" })).ok, false, "a rejected one needs a new staff code"); } finally { c2.release(); }
  const ov = await identityOverview(pool, o);
  assert.equal(ov.screens[0].installShort, B.slice(0, 8));
  assert.equal(ov.installations.length, 3);
});

test("7. protected packages: one list for inventory, guest-app detection and clearing — HORIZON and Xiaomi system apps, Netflix token manager, MediaTek browser service; the app uses the same list", () => {
  for (const p of ["gr.hotelcorali.tv", "com.xiaomi.mitv.settings", "com.xiaomi.tv.appstore", "com.mitv.tvhome", "com.mitv.videoplayer", "com.netflix.tokenmanager", "com.mediatek.browservice",
    "com.mediatek.wwtv.tvcenter", "com.realtek.tv", "com.expressluck.tvfactory", "com.amlogic.tvservice", "com.google.android.gms", "com.google.android.katniss", "com.android.vending", "android"]) {
    assert.equal(isProtectedPackage(p), true, p);
    assert.equal(isRemovableGuestPackage(p), false, p);
  }
  for (const p of ["com.spotify.tv.android", "tv.twitch.android.app", "com.plexapp.android"]) assert.equal(isRemovableGuestPackage(p), true, p);
  // Not in the clearing allowlist without evidence.
  for (const p of ["com.netflix.tokenmanager", "com.mediatek.browservice"]) assert.equal(APPROVED_PACKAGES.includes(p), false, p);
  assert.deepEqual([...APPROVED_PACKAGES].sort(), ["com.amazon.amazonvideo.livingroom", "com.disney.disneyplus", "com.google.android.youtube.tv", "com.google.android.youtube.tvmusic", "com.netflix.ninja"]);
  // The Android app (SelfAdbProbe) has exactly the same prefixes, and its exact list covers the PMS one.
  const java = readFileSync("android-tv/src/gr/hotelcorali/tv/SelfAdbProbe.java", "utf8");
  const javaFlat = java.replace(/\s+/g, " ");
  const grab = (name: string) => JSON.parse(`[${new RegExp(`static final String\\[\\] ${name} = \\{([^}]*)\\}`).exec(javaFlat)![1]}]`) as string[];
  assert.deepEqual(grab("PROTECTED_PREFIXES"), [...PROTECTED_PREFIXES]);
  for (const p of PROTECTED_PACKAGES) assert.ok(grab("PROTECTED_EXACT").includes(p) || PROTECTED_PREFIXES.some((x) => p.startsWith(x)), p);
  // 1.28: profile removal only as «pm remove-user <10..999>» (never 0-9), only through ProfileCleaner (guest
  // classification + the room's switch, off by default); Bluetooth is never removed; v207: Google accounts
  // never through an AccountManager call — only through the separate cleanup component (AccountCleanup, its own switch).
  const removeUser = [...java.matchAll(/Pattern\.compile\("shell:pm remove-user([^"]*)"\)/g)].map((m) => m[1]);
  assert.deepEqual(removeUser, [" [1-9][0-9]{1,2}"]);
  assert.doesNotMatch(readFileSync("android-tv/src/gr/hotelcorali/tv/PrivacyAgent.java", "utf8"), /remove-user|\.removeAccount(Explicitly)?\(|removeBond/);
  assert.match(readFileSync("android-tv/src/gr/hotelcorali/tv/ProfileCleaner.java", "utf8"), /pm remove-user /);
  assert.doesNotMatch(readFileSync("android-tv/src/gr/hotelcorali/tv/ProfileCleaner.java", "utf8"), /removeAccount|removeBond|wipe|factory/i);
  // The gateway kit keeps its byte-identical copy.
  assert.equal(readFileSync("tools/tv-privacy-gateway/shared/privacy-core.mjs", "utf8"), readFileSync("scripts/tv-privacy-core.mjs", "utf8"));
});

test("8. hotel account preservation: the hotel's Google account missing or unconfirmed is never READY — staff check", () => {
  const base = goodReport(1, "x", { installId: A, binding: 1, screenId: 1, roomCode: "Q1" });
  for (const [hotelAccount, code] of [["MISSING", "HOTEL_ACCOUNT_MISSING"], ["UNKNOWN", "HOTEL_ACCOUNT_UNKNOWN"], [undefined, "HOTEL_ACCOUNT_UNKNOWN"]] as const) {
    const out = agentOutcome({ ...base, protected: { ...base.protected, hotelAccount } }, { v2: true, identity: "VERIFIED", policy: "NONE", lockState: "LOCKED" });
    assert.deepEqual([out.status, out.code], ["NEEDS_STAFF", code], String(hotelAccount));
    assert.ok(readyEvidenceGaps(out.checks).includes("HOTEL_ACCOUNT"));
  }
  // The TV never names accounts: only hashes / counts are stored.
  const c = v2Ready();
  assert.equal(JSON.stringify(c).includes("@"), false);
  assert.equal((c.protected as Row).hotelAccounts, 1);
});

test("9. Bluetooth unreadable = UNKNOWN (not 0): never READY; read-empty / read-with-entries / unreadable are told apart", () => {
  const base = goodReport(1, "x", { installId: A, binding: 1, screenId: 1, roomCode: "Q1" });
  const opts = { v2: true, identity: "VERIFIED", policy: "NONE", lockState: "LOCKED" } as const;
  const unknown = agentOutcome({ ...base, bluetooth: undefined }, opts);
  assert.deepEqual([unknown.status, unknown.code, unknown.checks.bluetoothState], ["NEEDS_STAFF", "BLUETOOTH_UNKNOWN", "UNKNOWN"]);
  const entries = agentOutcome({ ...base, bluetooth: 1 }, opts);
  assert.deepEqual([entries.status, entries.code, entries.checks.bluetoothState], ["NEEDS_STAFF", "GUEST_BLUETOOTH", "ENTRIES"]);
  assert.equal(agentOutcome(base, opts).checks.bluetoothState, "EMPTY");
  const forged = { ...v2Ready(), bluetooth: 0, bluetoothState: "UNKNOWN" };
  assert.ok(readyEvidenceGaps(forged).includes("UNKNOWN_OR_ENTRIES"), "a stored UNKNOWN can never pass as READY");
  // The app reports «unknown» for no adapter / Bluetooth off / no permission (Android lists nothing then).
  const agent = readFileSync("android-tv/src/gr/hotelcorali/tv/PrivacyAgent.java", "utf8");
  assert.match(agent, /if \(!a\.isEnabled\(\)\) return null;/);
  assert.match(agent, /if \(bt != null\) report\.put\("bluetooth"/);
});

test("10. accounts / profiles unreadable = UNKNOWN: never READY; v1 history keeps the v205 rule (RETRY_PENDING)", () => {
  const base = goodReport(1, "x", { installId: A, binding: 1, screenId: 1, roomCode: "Q1" });
  const opts = { v2: true, identity: "VERIFIED", policy: "NONE", lockState: "LOCKED" } as const;
  const a = agentOutcome({ ...base, accounts: null }, opts);
  assert.deepEqual([a.status, a.checks.accountsState], ["NEEDS_STAFF", "UNKNOWN"]);
  assert.ok(a.pending.includes("ACCOUNTS_UNKNOWN"));
  const p = agentOutcome({ ...base, profiles: undefined }, opts);
  assert.deepEqual([p.status, p.code], ["NEEDS_STAFF", "PROFILES_UNKNOWN"]);
  assert.deepEqual([agentOutcome({ ...base, accounts: 2 }, opts).code, agentOutcome({ ...base, profiles: 1 }, opts).code], ["GUEST_GOOGLE_ACCOUNT", "GUEST_PROFILE"]);
  assert.equal(agentOutcome({ ...base, accounts: null }).status, "RETRY_PENDING", "without v2 (older evidence): the v205 behaviour");
  assert.match(privacyJobVerdict({ status: "NEEDS_STAFF", checks: a.checks && { ...a.checks, pending: a.pending } }).detail, /λογαριασμοί της TV δεν διαβάστηκαν/);
});

test("11. success evidence: claim → authorize → report by the verified installation, with a baseline of this binding → READY, and the verdict agrees", async () => {
  const { pool, query } = await fresh();
  const r = await room(query);
  await enroll(pool, r.screen, A);
  await baselineSeen(query, r.screen);
  const { job } = await checkout(query, r);
  const id = await ident(pool, r.screen, A, 1);
  const c = await pool.connect();
  try {
    const task = await claimAgentJob(c, { owner: o, roomId: r.id, version: 22, identity: id });
    assert.deepEqual([task?.id, task?.installId, task?.bindingVersion, task?.roomCode], [job, A, 1, "Q1"], "the TV can check the run is its own");
    { const a = await authorizeAgentJob(c, { owner: o, roomId: r.id, data: { jobId: job, leaseToken: task!.leaseToken }, identity: id }); assert.deepEqual([a.allowed, a.removeProfiles], [true, false]); }
    const res = await reportAgentJob(c, { owner: o, roomId: r.id, data: goodReport(job, task!.leaseToken, id), identity: id, policy: "SAME" });
    assert.deepEqual(res, { ok: true, status: "READY" });
  } finally { c.release(); }
  const j = (await query(`SELECT status,checks,ready_at_ms,install_id,binding_version FROM tv_privacy_jobs WHERE id=$1`, [job])).rows[0];
  assert.deepEqual([j.install_id, Number(j.binding_version)], [A, 1]);
  assert.deepEqual(readyEvidenceGaps(j.checks), []);
  // certification review: an app 1.22 run cannot check Ambient Mode nor report the internet → READY, but Room Turnover
  // shows it as «cleaned, not everything confirmed» (the same rule as cleanupState's PARTIAL_CLEAN) until staff check it
  assert.deepEqual(readyUnproven(j.checks), ["AMBIENT_NOT_CHECKED", "INTERNET_NOT_CHECKED"]);
  assert.deepEqual(Object.values(privacyJobVerdict({ status: String(j.status), checks: j.checks, readyAt: Number(j.ready_at_ms) })).slice(0, 2), ["pending", "READY_PARTIAL"]);
  assert.equal(privacyJobVerdict({ status: String(j.status), checks: j.checks, readyAt: Number(j.ready_at_ms), staffCheckedAt: 1 }).code, "STAFF_VERIFIED");
  assert.equal(privacyJobVerdict({ status: String(j.status), checks: v2Ready(), readyAt: 1 }).code, "READY", "a fully proven run");
  assert.equal((j.checks as Row).identity, "VERIFIED");
  assert.equal(((j.checks as Row).protected as Row).policy, "SAME", "the sound policy state is the server's, not the TV's");
});

test("12. incomplete or contradictory evidence is never READY (baseline of another binding / room / installation, changed settings, unread guest apps, forged identity)", async () => {
  const base = goodReport(1, "x", { installId: A, binding: 1, screenId: 1, roomCode: "Q1" });
  const opts = { v2: true, identity: "VERIFIED", policy: "NONE", lockState: "LOCKED" } as const;
  for (const [patch, code] of [
    [{ protected: { ...base.protected, network: "CHANGED" } }, "PROTECTED_SETTINGS"],
    [{ protected: { ...base.protected, lock: "UNKNOWN" } }, "PROTECTED_SETTINGS"],
    [{ protected: { ...base.protected, apps: "CHANGED" } }, "PROTECTED_SETTINGS"],
    [{ protected: undefined }, "HOTEL_ACCOUNT_UNKNOWN"],
  ] as const) assert.equal(agentOutcome({ ...base, ...patch }, opts).code, code, JSON.stringify(patch));
  assert.equal(agentOutcome(base, { ...opts, policy: "CHANGED" as never }).code, "PROTECTED_SETTINGS");
  assert.equal(agentOutcome({ ...base, guestAppsRead: false }, opts).status, "RETRY_PENDING", "guest apps not read");
  assert.equal(agentOutcome(base, { v2: true, identity: "UNVERIFIED" } as never).code, "DEVICE_IDENTITY_MISMATCH");
  for (const bs of ["OUTDATED", "WRONG_ROOM", "WRONG_INSTALLATION"]) assert.equal(agentOutcome({ ...base, baselineState: bs }, opts).code, `BASELINE_${bs}`);
  // The server computes the baseline state itself.
  const screen = { id: 5, installId: A, binding: 2, roomCode: "Q1" };
  assert.equal(baselineState({ screen, baseline: { installId: A, bindingVersion: 2, screenId: 5, room: "Q1" } }), "VALID");
  assert.equal(baselineState({ screen, baseline: { installId: A, bindingVersion: 1, screenId: 5, room: "Q1" } }), "OUTDATED");
  assert.equal(baselineState({ screen, baseline: { installId: B, bindingVersion: 2, screenId: 5, room: "Q1" } }), "WRONG_INSTALLATION");
  assert.equal(baselineState({ screen, baseline: { installId: A, bindingVersion: 2, screenId: 6, room: "Q1" } }), "WRONG_ROOM");
  assert.equal(baselineState({ screen, baseline: { installId: A, bindingVersion: 2, screenId: 5, room: "Q2" } }), "WRONG_ROOM");
  assert.equal(baselineState({ screen, baseline: null }), "MISSING");
  // Stored v2 evidence with any of these gaps is READY_UNCONFIRMED, not READY.
  for (const mutate of [(c: Row) => { c.identity = "UNVERIFIED"; }, (c: Row) => { c.baselineState = "OUTDATED"; }, (c: Row) => { (c.protected as Row).network = "UNKNOWN"; }, (c: Row) => { c.accountsState = "UNKNOWN"; }, (c: Row) => { c.guestAppsRead = false; }]) {
    const c = JSON.parse(JSON.stringify(v2Ready())); mutate(c);
    assert.equal(privacyJobVerdict({ status: "READY", checks: c, readyAt: Date.now() }).code, "READY_UNCONFIRMED");
  }
  // Through the database: a baseline saved for the previous binding → NEEDS_STAFF, nothing READY.
  const { pool, query } = await fresh();
  const r = await room(query);
  await enroll(pool, r.screen, A);
  const { job } = await checkout(query, r);
  const id = await ident(pool, r.screen, A, 1);
  const c = await pool.connect();
  try {
    const task = (await claimAgentJob(c, { owner: o, roomId: r.id, version: 22, identity: id }))!;
    const report = { ...goodReport(job, task.leaseToken, id), baselineBinding: { installId: A, bindingVersion: 0, screenId: r.screen, room: "Q1" } };
    assert.deepEqual(await reportAgentJob(c, { owner: o, roomId: r.id, data: report, identity: id }), { ok: true, status: "NEEDS_STAFF" });
  } finally { c.release(); }
  assert.equal((await query(`SELECT error_code FROM tv_privacy_jobs WHERE id=$1`, [job])).rows[0].error_code, "BASELINE_OUTDATED");
});

test("13. a new check-in while the clearing is pending: authorize says NEW_GUEST before anything is cleared; the stale job never touches the new guest's data", async () => {
  const { pool, query } = await fresh();
  const r = await room(query);
  await enroll(pool, r.screen, A);
  const { job } = await checkout(query, r);
  const id = await ident(pool, r.screen, A, 1);
  const c = await pool.connect();
  try {
    const task = (await claimAgentJob(c, { owner: o, roomId: r.id, version: 22, identity: id }))!;
    await booking(query, r.id, "NEW", "checked_in", { inAt: Date.now() });
    assert.deepEqual(await authorizeAgentJob(c, { owner: o, roomId: r.id, data: { jobId: job, leaseToken: task.leaseToken }, identity: id }), { allowed: false, error: "NEW_GUEST" });
    assert.equal((await query(`SELECT status FROM tv_privacy_jobs WHERE id=$1`, [job])).rows[0].status, "BLOCKED_NEW_GUEST");
    assert.deepEqual(await reportAgentJob(c, { owner: o, roomId: r.id, data: goodReport(job, task.leaseToken, id), identity: id }), { ok: false, error: "NO_VALID_LEASE" }, "no late evidence either");
    assert.equal(await claimAgentJob(c, { owner: o, roomId: r.id, version: 22, identity: id }), null);
  } finally { c.release(); }
  // The TV runs nothing unless the PMS said «allowed» right before (and only for its own installation / binding / room).
  const agent = readFileSync("android-tv/src/gr/hotelcorali/tv/PrivacyAgent.java", "utf8");
  const authAt = agent.indexOf('put("op", "authorize")'), firstClear = agent.indexOf('"shell:pm clear " + p');
  assert.ok(authAt > 0 && firstClear > authAt, "authorize comes before the first pm clear");
  assert.match(agent, /if \(auth == null \|\| !auth\.optBoolean\("allowed"\)\)/);
  assert.match(agent, /!iid\.equals\(task\.optString\("installId"\)\)/);
});

test("14. manual staff verification still settles a job held for identity (STAFF_CHECK path unchanged), and a newer automatic result replaces it", async () => {
  const { pool, query } = await fresh();
  const r = await room(query);
  await enroll(pool, r.screen, A);
  const { job } = await checkout(query, r);
  const id = await ident(pool, r.screen, A, 1);
  const c = await pool.connect();
  try {
    const task = (await claimAgentJob(c, { owner: o, roomId: r.id, version: 22, identity: id }))!;
    // Staff approve another installation meanwhile → the running one's evidence is refused and the job waits.
    await c.query("BEGIN"); await enrollOnSetup(c, { owner: o, screenId: r.screen, installId: B, version: 22, deviceKey: keyOf(B) }); await c.query("COMMIT");
    const pend = Number((await query(`SELECT id FROM tv_installations WHERE install_id=$1`, [B])).rows[0].id);
    await c.query("BEGIN"); await approveInstallation(c, { owner: o, installationId: pend, staffId: "1" }); await c.query("COMMIT");
    const stale = await ident({ query: c.query }, r.screen, A, 1);
    assert.deepEqual(await reportAgentJob(c, { owner: o, roomId: r.id, data: goodReport(job, task.leaseToken, stale), identity: stale }), { ok: false, error: "DEVICE_IDENTITY_MISMATCH", status: "NEEDS_STAFF" });
  } finally { c.release(); }
  const j = (await query(`SELECT status,error_code,checks,ready_at_ms FROM tv_privacy_jobs WHERE id=$1`, [job])).rows[0];
  assert.deepEqual([j.status, j.error_code, (j.checks as Row).pending], ["NEEDS_STAFF", "DEVICE_IDENTITY_MISMATCH", ["IDENTITY"]]);
  assert.equal(j.ready_at_ms, null, "no evidence stored, never READY");
  assert.equal(privacyJobVerdict({ status: String(j.status), checks: j.checks }).state, "pending");
  // Reception checks the TV by hand («Ελέγχθηκε»): settled, with the reason kept.
  await query(`UPDATE tv_privacy_jobs SET staff_checked_at_ms=$2,staff_checked_by=1 WHERE id=$1`, [job, Date.now()]);
  const v = privacyJobVerdict({ status: "NEEDS_STAFF", checks: j.checks, staffCheckedAt: Date.now() });
  assert.deepEqual([v.state, v.code], ["done", "STAFF_VERIFIED"]);
  assert.equal(await checkinPrivacy({ query }, o, r.id).then((x) => x.risk), null);
});

test("15. backward compatibility: Corali TV ≤ 1.20 keeps its non-destructive functions (LEGACY) but never clears; v205 history is judged as before", async () => {
  const { pool, query } = await fresh();
  const r = await room(query);
  const e = await enroll(pool, r.screen, null, null);
  assert.deepEqual([e.state, e.action], ["LEGACY", "LEGACY"], "the setup code still hands out the link");
  const legacy = await ident(pool, r.screen, null, null, 21);
  assert.equal(legacy.state, "LEGACY");
  assert.equal(mayUseScreen(legacy), true, "welcome screen, messages, sound, commands as before");
  assert.equal(mayClear(legacy), false, "no destructive clearing without enrollment");
  await checkout(query, r);
  const c = await pool.connect();
  try { assert.equal(await claimAgentJob(c, { owner: o, roomId: r.id, version: 21, identity: legacy }), null); } finally { c.release(); }
  // A 1.21 app not yet enrolled (e.g. updated from 1.20): non-destructive only, recorded for staff approval.
  const un = await ident(pool, r.screen, A, 0);
  assert.deepEqual([un.state, mayUseScreen(un), mayClear(un)], ["UNENROLLED", true, false]);
  assert.equal((await identityRisks(pool, o)).pending.join(), "Q1", "a grouped warning, not a mismatch alert");
  // v1 (v205) READY evidence keeps its verdict; the v2 rules apply to evidence v2 only.
  const v1 = agentOutcome({ adb: "PASS", baseline: true, results: APPROVED_PACKAGES.map((p) => ({ package: p, status: "CLEARED_LOCAL" })), guestApps: [], cache: true, accounts: 0, profiles: 0, bluetooth: 0, welcome: true });
  assert.equal(privacyJobVerdict({ status: "READY", checks: { ...v1.checks, pending: [] }, readyAt: 1 }).code, "READY");
  // The pure rules.
  assert.deepEqual(identityState({ screen: { installId: null, binding: 0 }, installId: null, version: 14 }), { state: "LEGACY", code: "NOT_ENROLLED_LEGACY_APP" });
  assert.equal(enrollmentAction({ screen: { id: 1, installId: null }, installId: null }).action, "LEGACY");
  // The routes: an identity mismatch gets no command / policy and changes no screen state; the report needs the identity.
  const urgent = readFileSync("app/api/public/tv/[token]/urgent/route.ts", "utf8");
  assert.match(urgent, /const room = found && mayUseScreen\(identity\) \? found : null;/);
  assert.match(urgent, /if \(mayClear\(identity\)\) privacy = await agentPrivacyClaim/);
  assert.match(readFileSync("app/api/public/tv/[token]/privacy/route.ts", "utf8"), /tvIdentity\(room\.ownerId, room\.screenId, dh\.installId \?\? data\.installId, data\.bindingVersion, null, dh\.deviceKey\)/);
  assert.match(readFileSync("app/api/public/tv/setup/route.ts", "utf8"), /installId: z\.string\(\)\.max\(64\)\.optional\(\)/);
});

test("16. concurrent / repeated jobs: one lease at a time, oldest job first, a repeated report is refused, an expired lease is handed out again with a new token", async () => {
  const { pool, query } = await fresh();
  const r = await room(query);
  await enroll(pool, r.screen, A);
  await baselineSeen(query, r.screen);
  const first = await checkout(query, r, "P1");
  const id = await ident(pool, r.screen, A, 1);
  const c = await pool.connect();
  try {
    const t1 = (await claimAgentJob(c, { owner: o, roomId: r.id, version: 22, identity: id }))!;
    assert.equal(t1.id, first.job);
    assert.equal(await claimAgentJob(c, { owner: o, roomId: r.id, version: 22, identity: id }), null, "the running job is not handed out twice");
    { const a = await authorizeAgentJob(c, { owner: o, roomId: r.id, data: { jobId: first.job, leaseToken: t1.leaseToken }, identity: id }); assert.deepEqual([a.allowed, a.removeProfiles], [true, false]); }
    assert.deepEqual(await reportAgentJob(c, { owner: o, roomId: r.id, data: goodReport(first.job, t1.leaseToken, id), identity: id, policy: "NONE" }), { ok: true, status: "READY" });
    assert.deepEqual(await reportAgentJob(c, { owner: o, roomId: r.id, data: goodReport(first.job, t1.leaseToken, id), identity: id }), { ok: false, error: "NO_VALID_LEASE" }, "repeated report");
    // A second departure: its job; an expired lease is re-issued, the old token no longer works.
    const second = await checkout(query, r, "P2");
    const t2 = (await claimAgentJob(c, { owner: o, roomId: r.id, version: 22, identity: id }))!;
    assert.equal(t2.id, second.job);
    await query(`UPDATE tv_privacy_jobs SET lease_until_ms=$2 WHERE id=$1`, [second.job, Date.now() - 1]);
    const t3 = (await claimAgentJob(c, { owner: o, roomId: r.id, version: 22, identity: id }))!;
    assert.equal(t3.id, second.job);
    assert.notEqual(t3.leaseToken, t2.leaseToken);
    assert.deepEqual(await authorizeAgentJob(c, { owner: o, roomId: r.id, data: { jobId: second.job, leaseToken: t2.leaseToken }, identity: id }), { allowed: false, error: "NO_VALID_LEASE" });
    { const a = await authorizeAgentJob(c, { owner: o, roomId: r.id, data: { jobId: second.job, leaseToken: t3.leaseToken }, identity: id }); assert.deepEqual([a.allowed, a.removeProfiles], [true, false]); }
  } finally { c.release(); }
  // The app runs one clearing at a time.
  assert.match(readFileSync("android-tv/src/gr/hotelcorali/tv/PrivacyAgent.java", "utf8"), /RUNNING\.compareAndSet\(false, true\)/);
});

test("17. invalid / expired / foreign claims: bad lease, expired lease, another room's job, another installation's evidence — refused, nothing READY", async () => {
  const { pool, query } = await fresh();
  const r = await room(query), other = await room(query, "Q2");
  await enroll(pool, r.screen, A);
  const { job } = await checkout(query, r);
  const id = await ident(pool, r.screen, A, 1);
  const c = await pool.connect();
  try {
    assert.deepEqual(await authorizeAgentJob(c, { owner: o, roomId: r.id, data: { jobId: job, leaseToken: "zz" }, identity: id }), { allowed: false, error: "INVALID_LEASE" });
    assert.deepEqual(await reportAgentJob(c, { owner: o, roomId: r.id, data: { jobId: -1, leaseToken: "a".repeat(64) }, identity: id }), { ok: false, error: "INVALID_LEASE" });
    const t = (await claimAgentJob(c, { owner: o, roomId: r.id, version: 22, identity: id }))!;
    assert.deepEqual(await reportAgentJob(c, { owner: o, roomId: other.id, data: goodReport(job, t.leaseToken, id), identity: id }), { ok: false, error: "NO_VALID_LEASE" }, "another room's token");
    const clone = await ident(pool, r.screen, B, 1);
    assert.deepEqual(await authorizeAgentJob(c, { owner: o, roomId: r.id, data: { jobId: job, leaseToken: t.leaseToken }, identity: clone }), { allowed: false, error: "DEVICE_IDENTITY_MISMATCH" });
    assert.equal((await query(`SELECT status,error_code FROM tv_privacy_jobs WHERE id=$1`, [job])).rows[0].error_code, "DEVICE_IDENTITY_MISMATCH");
    // Waits for the verified installation (re-check in 5 min), and then works for it.
    await query(`UPDATE tv_privacy_jobs SET next_retry_ms=0 WHERE id=$1`, [job]);
    const t2 = (await claimAgentJob(c, { owner: o, roomId: r.id, version: 22, identity: id }))!;
    await query(`UPDATE tv_privacy_jobs SET lease_until_ms=$2 WHERE id=$1`, [job, Date.now() - 1]);
    assert.deepEqual(await reportAgentJob(c, { owner: o, roomId: r.id, data: goodReport(job, t2.leaseToken, id), identity: id }), { ok: false, error: "NO_VALID_LEASE" }, "expired lease");
    assert.equal(await claimAgentJob(c, { owner: o, roomId: r.id, version: 13, identity: id }), null, "app too old");
  } finally { c.release(); }
  assert.notEqual((await query(`SELECT status FROM tv_privacy_jobs WHERE id=$1`, [job])).rows[0].status, "READY");
});

test("18. v205 check-in rule and alerts unchanged: warn (default) / block / off; unproven → high alert; READY v2 → no risk; settings unlock refused with a guest in the room", async () => {
  assert.equal(normalizeCheckinRule(undefined), "warn");
  assert.deepEqual(["off", "warn", "block"].map(normalizeCheckinRule), ["off", "warn", "block"]);
  assert.equal(checkinPrivacyRisk({ hasTv: true, lastJob: { status: "READY", checks: v2Ready(), readyAt: 1 } }), null);
  assert.equal(checkinPrivacyRisk({ hasTv: true, lastJob: { status: "NEEDS_STAFF", checks: { pending: ["IDENTITY"] } } })?.kind, "unproven");
  const { pool, query } = await fresh();
  const r = await room(query);
  await enroll(pool, r.screen, A);
  const { job } = await checkout(query, r);
  await booking(query, r.id, "NEXT", "checked_in", { inAt: Date.now() });
  const risk = await checkinPrivacy({ query }, o, r.id);
  assert.deepEqual([risk.rule, risk.risk?.code], ["warn", "QUEUED"]);
  const rel = await checkReliability({ pool, owner: o, now: Date.now() });
  const item = rel.areas.find((a: Row) => a.key === "turnover")?.items.find((i: Row) => i.key === `tv-privacy-risk:${job}`);
  assert.equal(item?.level, "fail", "the v205 high-priority alert");
  // Settings lock: unlock only in an empty room (owner / admin); the TV-side lock check reports changes as evidence.
  const sound = readFileSync("app/api/pms/tv/sound/route.ts", "utf8");
  assert.match(sound, /if \(!x\.lock && occupied\.has\(roomId\)\) \{\s*if \(!x\.maintenance\) \{ results\[roomId\] = \{ queued: false, error: "ROOM_OCCUPIED" \}; continue; \}/);
  assert.match(sound, /u\.role !== "owner" && u\.role !== "admin"/);
  await query(`UPDATE tv_screens SET menu_lock_state='UNLOCKED' WHERE id=$1`, [r.screen]);
  const rel2 = await checkReliability({ pool, owner: o, now: Date.now() });
  assert.equal(rel2.areas.find((a: Row) => a.key === "turnover")?.items.find((i: Row) => i.key === "tv-settings-unlocked-occupied")?.level, "warn");
  // The guest-facing notice (approved wording) is on the TV welcome screen.
  const screen = readFileSync("app/tv/[token]/tv-screen.tsx", "utf8");
  assert.ok(screen.includes("Before checkout, please sign out of your personal accounts. You can also remove this TV from your account's device list."));
  assert.ok(screen.includes("Πριν από την αναχώρησή σας, αποσυνδεθείτε από τους προσωπικούς σας λογαριασμούς. Μπορείτε επίσης να αφαιρέσετε την τηλεόραση από τη λίστα συσκευών του λογαριασμού σας."));
});

test("review: a READY needs the «authorize» of the same lease, the TV-reported baseline binding and an unchanged lock STATE (not the raw string)", async () => {
  assert.equal(lockComparison({ lockNow: LOCKED, lockBase: LOCKED }), "SAME");
  assert.equal(lockComparison({ lockNow: "s3a1h1p3g1e0", lockBase: LOCKED }), "SAME", "a flag outside the lock itself is not a change");
  assert.equal(lockComparison({ lockNow: UNLOCKED, lockBase: LOCKED }), "CHANGED");
  assert.equal(lockComparison({ lockNow: "sxa1h1p3g0e0", lockBase: LOCKED }), "UNKNOWN");
  assert.equal(lockComparison({}), "UNKNOWN");
  const { pool, query } = await fresh();
  const r = await room(query);
  await enroll(pool, r.screen, A);
  const { job } = await checkout(query, r);
  const id = await ident(pool, r.screen, A, 1);
  const c = await pool.connect();
  try {
    // Without the bb= report the server refuses BEFORE anything is cleared (its own baseline check at authorize).
    let t = (await claimAgentJob(c, { owner: o, roomId: r.id, version: 22, identity: id }))!;
    assert.deepEqual(await authorizeAgentJob(c, { owner: o, roomId: r.id, data: { jobId: job, leaseToken: t.leaseToken }, identity: id }), { allowed: false, error: "BASELINE_OUTDATED" });
    const held = (await query(`SELECT status,error_code,checks FROM tv_privacy_jobs WHERE id=$1`, [job])).rows[0];
    assert.deepEqual([held.status, held.error_code, (held.checks as Row).pending], ["NEEDS_STAFF", "BASELINE_OUTDATED", ["BASELINE_BINDING"]]);
    assert.equal((await query(`SELECT identity_mismatch_at FROM tv_screens WHERE id=$1`, [r.screen])).rows[0].identity_mismatch_at, null, "not an identity incident");
    await baselineSeen(query, r.screen);
    // No «authorize» in this lease (a new claim clears the earlier one) → never READY.
    await query(`UPDATE tv_privacy_jobs SET next_retry_ms=0 WHERE id=$1`, [job]);
    t = (await claimAgentJob(c, { owner: o, roomId: r.id, version: 22, identity: id }))!;
    assert.deepEqual(await reportAgentJob(c, { owner: o, roomId: r.id, data: goodReport(job, t.leaseToken, id), identity: id }), { ok: true, status: "NEEDS_STAFF" });
    assert.equal((await query(`SELECT error_code FROM tv_privacy_jobs WHERE id=$1`, [job])).rows[0].error_code, "NOT_AUTHORIZED");
    // Lock changed (unlocked since the baseline) → staff.
    await query(`UPDATE tv_privacy_jobs SET next_retry_ms=0 WHERE id=$1`, [job]);
    t = (await claimAgentJob(c, { owner: o, roomId: r.id, version: 22, identity: id }))!;
    await authorizeAgentJob(c, { owner: o, roomId: r.id, data: { jobId: job, leaseToken: t.leaseToken }, identity: id });
    const rep = goodReport(job, t.leaseToken, id);
    assert.deepEqual(await reportAgentJob(c, { owner: o, roomId: r.id, data: { ...rep, protected: { ...rep.protected, lock: "SAME", lockNow: UNLOCKED } }, identity: id }), { ok: true, status: "NEEDS_STAFF" }, "the TV's own «lock: SAME» is ignored");
    // Everything right → READY.
    await query(`UPDATE tv_privacy_jobs SET next_retry_ms=0 WHERE id=$1`, [job]);
    t = (await claimAgentJob(c, { owner: o, roomId: r.id, version: 22, identity: id }))!;
    await authorizeAgentJob(c, { owner: o, roomId: r.id, data: { jobId: job, leaseToken: t.leaseToken }, identity: id });
    assert.deepEqual(await reportAgentJob(c, { owner: o, roomId: r.id, data: goodReport(job, t.leaseToken, id), identity: id }), { ok: true, status: "READY" });
  } finally { c.release(); }
});

test("review: a move request keeps the verified record; staff code enrollment ignores the pending cap; staff can release a binding; rooms that cannot clear are flagged", async () => {
  const { pool, query } = await fresh();
  const a = await room(query, "A1"), b = await room(query, "B1");
  await enroll(pool, a.screen, A);
  await enroll(pool, b.screen, B);
  // A asks (with B's code) to move into the occupied room B.
  assert.equal((await enroll(pool, b.screen, A)).state, "PENDING");
  let rowA = (await query(`SELECT id,status,tv_screen_id,requested_screen_id FROM tv_installations WHERE install_id=$1`, [A])).rows[0];
  assert.deepEqual([rowA.status, Number(rowA.tv_screen_id), Number(rowA.requested_screen_id)], ["APPROVED", a.screen, b.screen], "still room A's TV, with a request for B");
  assert.equal((await identityOverview(pool, o)).installations.find((i) => i.installShort === A.slice(0, 8))?.requestedRoom, "B1");
  // Rejecting the move leaves A's binding and record intact.
  assert.equal((await rejectInstallation(pool, { owner: o, installationId: Number(rowA.id), staffId: "3" })).ok, true);
  rowA = (await query(`SELECT status,requested_screen_id FROM tv_installations WHERE install_id=$1`, [A])).rows[0];
  assert.deepEqual([rowA.status, rowA.requested_screen_id], ["APPROVED", null]);
  assert.equal((await ident(pool, a.screen, A, 1)).state, "VERIFIED");
  // Ask again and approve: A moves to B (B's old TV superseded, room A left without a verified TV).
  await enroll(pool, b.screen, A);
  const c = await pool.connect();
  try { await c.query("BEGIN"); assert.equal((await approveInstallation(c, { owner: o, installationId: Number(rowA.id ?? (await query(`SELECT id FROM tv_installations WHERE install_id=$1`, [A])).rows[0].id), staffId: "3" })).ok, true); await c.query("COMMIT"); } finally { c.release(); }
  assert.equal((await query(`SELECT install_id FROM tv_screens WHERE id=$1`, [b.screen])).rows[0].install_id, A);
  assert.equal((await query(`SELECT install_id FROM tv_screens WHERE id=$1`, [a.screen])).rows[0].install_id, null);
  assert.equal((await query(`SELECT status FROM tv_installations WHERE install_id=$1`, [B])).rows[0].status, "SUPERSEDED");
  // A token holder fills the pending slots; a real reinstall with a staff code is still recorded for approval.
  for (let i = 0; i < MAX_PENDING_PER_SCREEN + 2; i++) await ident(pool, b.screen, `${String(i).padStart(8, "0")}-2222-4222-8222-222222222222`, 1);
  assert.equal((await enroll(pool, b.screen, C)).state, "PENDING");
  assert.equal((await query(`SELECT status,enrolled_via FROM tv_installations WHERE install_id=$1`, [C])).rows[0]?.enrolled_via, "setup_code");
  // Release: the room has no verified TV any more; nothing deleted.
  const c2 = await pool.connect();
  try { await c2.query("BEGIN"); assert.equal((await releaseBinding(c2, { owner: o, screenId: b.screen, staffId: "3" })).ok, true); await c2.query("COMMIT"); } finally { c2.release(); }
  const sb = (await query(`SELECT install_id,binding_version,identity_mismatch_at FROM tv_screens WHERE id=$1`, [b.screen])).rows[0];
  assert.deepEqual([sb.install_id, sb.identity_mismatch_at], [null, null]);
  assert.equal((await query(`SELECT status,status_code FROM tv_installations WHERE install_id=$1`, [A])).rows[0].status_code, "STAFF_RELEASED");
  assert.equal((await releaseBinding(pool, { owner: o, screenId: b.screen, staffId: "3" })).ok, false);
  // A TV that clears itself, without a verified installation, with a clearing waiting → flagged (it cannot run).
  await checkout(query, b, "PB");
  assert.deepEqual((await identityRisks(pool, o)).unbound, ["B1"]);
  const rel = await checkReliability({ pool, owner: o, now: Date.now() });
  assert.equal(rel.areas.find((x: Row) => x.key === "turnover")?.items.find((i: Row) => i.key === "tv-identity-unbound")?.level, "warn");
  // An app ≥ 1.21 without an id at setup is recorded at once.
  await enroll(pool, a.screen, null, 22);
  assert.equal((await query(`SELECT identity_mismatch_code FROM tv_screens WHERE id=$1`, [a.screen])).rows[0].identity_mismatch_code, "INSTALL_ID_MISSING");
});

test("review: command results and queued unlocks respect identity and occupancy; the TV shows its installation id and reports a refused run", () => {
  const cmd = readFileSync("app/api/public/tv/[token]/command/route.ts", "utf8");
  assert.match(cmd, /if \(!mayUseScreen\(identity\)\) return Response\.json\(\{ ok: false, error: "DEVICE_IDENTITY_MISMATCH" \}, \{ status: 409/);
  assert.equal((readFileSync("android-tv/src/gr/hotelcorali/tv/WakeService.java", "utf8").match(/prefs\.sign\(http\);/g) ?? []).length, 2, "heartbeat and command results carry the identity headers");
  assert.match(readFileSync("lib/tv-commands.ts", "utf8"), /status='FAILED',error='ROOM_OCCUPIED'[\s\S]*command='MENU_UNLOCK'[\s\S]*b\.status='checked_in'/);
  const setup = readFileSync("android-tv/src/gr/hotelcorali/tv/SetupActivity.java", "utf8");
  assert.match(setup, /prefs\.installId\(\)\.substring\(0, 8\)/);
  const agent = readFileSync("android-tv/src/gr/hotelcorali/tv/PrivacyAgent.java", "utf8");
  assert.match(agent, /report\.put\("adb", "REFUSED_IDENTITY"\);/);
  assert.match(readFileSync("android-tv/src/gr/hotelcorali/tv/Prefs.java", "utf8"), /private static final Object ID_LOCK/);
  assert.equal(agentOutcome({ adb: "REFUSED_IDENTITY" }, { v2: true, identity: "VERIFIED" }).status, "NEEDS_STAFF");
});

test("review 2: a superseded installation's or a confirmed one's open move request is dropped with its notice", async () => {
  const { pool, query } = await fresh();
  const a = await room(query, "A1"), b = await room(query, "B1");
  await enroll(pool, a.screen, A);
  await enroll(pool, b.screen, B);
  await enroll(pool, b.screen, A); // A asks to move to B
  assert.equal((await query(`SELECT identity_mismatch_code FROM tv_screens WHERE id=$1`, [b.screen])).rows[0].identity_mismatch_code, "ENROLLMENT_NEEDS_APPROVAL");
  assert.equal((await enroll(pool, a.screen, A)).action, "CONFIRM", "back in its own room");
  assert.equal((await query(`SELECT requested_screen_id FROM tv_installations WHERE install_id=$1`, [A])).rows[0].requested_screen_id, null);
  assert.equal((await query(`SELECT identity_mismatch_at FROM tv_screens WHERE id=$1`, [b.screen])).rows[0].identity_mismatch_at, null);
  // Asks again; then room A's TV is replaced (C approved there): A is superseded and its request no longer listed.
  await enroll(pool, b.screen, A);
  await enroll(pool, a.screen, C);
  const cid = Number((await query(`SELECT id FROM tv_installations WHERE install_id=$1`, [C])).rows[0].id);
  const c = await pool.connect();
  try { await c.query("BEGIN"); assert.equal((await approveInstallation(c, { owner: o, installationId: cid, staffId: "2" })).ok, true); await c.query("COMMIT"); } finally { c.release(); }
  const ra = (await query(`SELECT status,requested_screen_id FROM tv_installations WHERE install_id=$1`, [A])).rows[0];
  assert.deepEqual([ra.status, ra.requested_screen_id], ["SUPERSEDED", null]);
  assert.equal((await identityOverview(pool, o)).installations.some((i) => i.requestedRoom), false);
});

test("full review: protected-prefix guest apps, unlocked settings, no Bluetooth hardware, a pre-v206 run and the unlock delivery rule", async () => {
  const base = goodReport(1, "x", { installId: A, binding: 1, screenId: 1, roomCode: "Q1" });
  const opts = { v2: true, identity: "VERIFIED", policy: "NONE", lockState: "LOCKED" } as const;
  // A guest installed com.google.* / com.xiaomi.* from the store: never cleared automatically, never READY.
  for (const n of [1, undefined]) {
    const out = agentOutcome({ ...base, protected: { ...base.protected, protectedGuestApps: n } }, opts);
    assert.deepEqual([out.status, out.pending.includes("PROTECTED_GUEST_APP")], ["NEEDS_STAFF", true], String(n));
  }
  // The settings must be LOCKED for the next guest — the same unlocked state as the baseline is not enough.
  for (const ls of ["UNLOCKED", "PARTIAL", "UNKNOWN", undefined]) assert.ok(agentOutcome(base, { ...opts, lockState: ls as never }).pending.includes("SETTINGS_NOT_LOCKED"), String(ls));
  for (const mutate of [(c: Row) => { (c.protected as Row).lockState = "UNLOCKED"; }, (c: Row) => { (c.protected as Row).protectedGuestApps = 2; }]) {
    const c = JSON.parse(JSON.stringify(v2Ready())); mutate(c);
    assert.equal(privacyJobVerdict({ status: "READY", checks: c, readyAt: 1 }).code, "READY_UNCONFIRMED");
  }
  // The TV refused the run (not its installation / binding / room) → an identity reason, not «ADB».
  const ref = agentOutcome({ adb: "REFUSED_IDENTITY" }, opts);
  assert.deepEqual([ref.status, ref.code, ref.pending], ["NEEDS_STAFF", "DEVICE_IDENTITY_MISMATCH", ["IDENTITY"]]);
  // Android: no adapter = read-empty, Bluetooth off = unknown; the baseline needs the settings locked.
  const agent = readFileSync("android-tv/src/gr/hotelcorali/tv/PrivacyAgent.java", "utf8");
  assert.match(agent, /if \(a == null\) return out;/);
  assert.match(agent, /if \(!a\.isEnabled\(\)\) return null;/);
  assert.match(agent, /if \(lock == null \|\| !MenuLock\.locked\(lock\)\) return/);
  assert.match(agent, /if \(SelfAdbProbe\.protectedPackage\(p\)\) protectedGuest\+\+; else guest\.add\(p\);/);
  // A run handed out by v205 to a 1.20 TV (no installation on the job), reported after the update: held, no alert.
  const { pool, query } = await fresh();
  const r = await room(query);
  const { job } = await checkout(query, r);
  const lease = "b".repeat(64);
  const crypto = await import("node:crypto");
  await query(`UPDATE tv_privacy_jobs SET status='RUNNING',claim_hash=$2,lease_until_ms=$3 WHERE id=$1`, [job, crypto.createHash("sha256").update(lease).digest("hex"), Date.now() + 60_000]);
  const legacy = await ident(pool, r.screen, null, null, 21);
  const c = await pool.connect();
  try { assert.deepEqual(await reportAgentJob(c, { owner: o, roomId: r.id, data: { ...goodReport(job, lease, legacy) }, identity: legacy }), { ok: false, error: "DEVICE_IDENTITY_MISMATCH", status: "NEEDS_STAFF" }); } finally { c.release(); }
  assert.equal((await query(`SELECT error_code FROM tv_privacy_jobs WHERE id=$1`, [job])).rows[0].error_code, "LEGACY_RUN");
  assert.equal((await query(`SELECT identity_mismatch_at FROM tv_screens WHERE id=$1`, [r.screen])).rows[0].identity_mismatch_at, null);
  // The delivery rule for a queued unlock, run on the real schema (the exact SQL of lib/tv-commands.ts deliver()).
  const sql = /`(UPDATE tv_screen_commands SET status='FAILED',error='ROOM_OCCUPIED'[\s\S]*?)`/.exec(readFileSync("lib/tv-commands.ts", "utf8"))![1];
  const now = Date.now();
  const cmd = async (command: string) => Number((await query(`INSERT INTO tv_screen_commands(owner_id,room_id,command,status,created_at,expires_at) VALUES($1,$2,$3,'PENDING',$4,$5) RETURNING id`, [o, r.id, command, now, now + 300_000])).rows[0].id);
  const u1 = await cmd("MENU_UNLOCK"), l1 = await cmd("MENU_LOCK");
  await query(sql, [o, r.id, now]);
  assert.equal((await query(`SELECT status FROM tv_screen_commands WHERE id=$1`, [u1])).rows[0].status, "PENDING", "empty room: delivered as before");
  await booking(query, r.id, "IN", "checked_in", { inAt: now });
  await query(sql, [o, r.id, now]);
  const rows = (await query(`SELECT id,status,error FROM tv_screen_commands WHERE id IN ($1,$2) ORDER BY id`, [u1, l1])).rows;
  assert.deepEqual(rows.map((x) => [x.status, x.error]), [["FAILED", "ROOM_OCCUPIED"], ["PENDING", ""]], "only the unlock, only with a guest in");
  // v206 amendment: a MAINTENANCE unlock (owner / admin, reason, scheduled re-lock) is handed out with the guest in.
  const m1 = Number((await query(`INSERT INTO tv_screen_commands(owner_id,room_id,command,source,status,created_at,expires_at) VALUES($1,$2,'MENU_UNLOCK','maintenance','PENDING',$3,$4) RETURNING id`, [o, r.id, now, now + 300_000])).rows[0].id);
  await query(sql, [o, r.id, now]);
  assert.equal((await query(`SELECT status FROM tv_screen_commands WHERE id=$1`, [m1])).rows[0].status, "PENDING", "maintenance unlock not failed");
});

test("v206 amendment: maintenance unlock with a guest in — owner / admin, one room, reason, automatic re-lock that other commands never cancel", async () => {
  const core = await import("../scripts/tv-command-core.mjs");
  assert.equal(core.MAINTENANCE_UNLOCK_MS, 15 * 60_000);
  assert.equal(core.maintenanceReason("  ακουστικά\n επισκέπτη "), "ακουστικά επισκέπτη");
  for (const bad of ["", "ab", " \n ", 42, null, undefined, "x".repeat(201)]) assert.equal(core.maintenanceReason(bad as never), null);
  const route = readFileSync("app/api/pms/tv/sound/route.ts", "utf8");
  assert.match(route, /u\.role !== "owner" && u\.role !== "admin"/, "owner / admin only (the whole menu_lock action)");
  assert.match(route, /x\.roomIds\.length !== 1[\s\S]*ONE_ROOM_ONLY/);
  assert.match(route, /!maintenanceReason\(x\.reason\)[\s\S]*REASON_REQUIRED/);
  assert.match(route, /queueCommand\(u\.ownerId, roomId, "MENU_UNLOCK", "maintenance"[\s\S]*queueCommand\(u\.ownerId, roomId, "MENU_LOCK", "relock", u\.id, null, \{ supersede: false, notBefore: now \+ MAINTENANCE_UNLOCK_MS, ttlMs: RELOCK_TTL_MS \}\)/);
  assert.match(route, /export const POST = audited\("tv_sound", handlePOST\)/, "the request (with the reason) is in the audit history");
  // On the real schema: the supersede rule of queueCommand keeps the scheduled re-lock; the delivery picks it up only
  // when due; the «last command» list ignores it until then.
  const lib = readFileSync("lib/tv-commands.ts", "utf8");
  const supersede = /`(UPDATE tv_screen_commands SET status='CANCELLED',error='SUPERSEDED'[^`]*source<>'relock' AND command<>'MENU_LOCK' AND COALESCE\(not_before,0\)<=\$3[^`]*)`/.exec(lib)![1];
  const pick = /SELECT id FROM tv_screen_commands WHERE owner_id=\$1 AND room_id=\$2 AND status='PENDING' AND COALESCE\(not_before,0\)<=\$3 /.test(lib);
  assert.ok(pick, "delivery waits for not_before");
  const latest = /`(SELECT DISTINCT ON \(room_id\) \* FROM tv_screen_commands WHERE owner_id=\$1 AND NOT \(status='PENDING' AND COALESCE\(not_before,0\)>\$2\) ORDER BY room_id, id DESC)`/.exec(lib)![1];
  const { query } = await fresh();
  const r = await room(query);
  const now = Date.now();
  const ins = async (command: string, source: string, notBefore: number | null) => Number((await query(`INSERT INTO tv_screen_commands(owner_id,room_id,command,source,status,created_at,expires_at,not_before) VALUES($1,$2,$3,$4,'PENDING',$5,$6,$7) RETURNING id`, [o, r.id, command, source, now, now + 86_400_000, notBefore])).rows[0].id);
  const unlock = await ins("MENU_UNLOCK", "maintenance", null), relock = await ins("MENU_LOCK", "relock", now + core.MAINTENANCE_UNLOCK_MS);
  // 2/12: the wake of «Σβήσιμο → άναμμα» (SCREEN_ON scheduled for later) is not cancelled by a later volume press
  const wake = await ins("SCREEN_ON", "manual", now + 60 * 60_000);
  const latestRows = (await query(latest, [o, now])).rows;
  assert.equal(Number(latestRows[0].id), unlock, "the scheduled re-lock is not shown as the last command");
  await query(supersede, [o, r.id, now]);
  const st = Object.fromEntries((await query(`SELECT id,status FROM tv_screen_commands WHERE id IN ($1,$2)`, [unlock, relock])).rows.map((x) => [Number(x.id), x.status]));
  assert.deepEqual([st[unlock], st[relock]], ["CANCELLED", "PENDING"], "a new command (e.g. volume) never cancels the re-lock");
  assert.equal((await query(`SELECT status FROM tv_screen_commands WHERE id=$1`, [wake])).rows[0].status, "PENDING", "nor a wake scheduled for later");
  // UI: the refusal offers the maintenance unlock with a reason prompt and shows the re-lock time.
  const ui = readFileSync("app/pms/tv/sound-manager.tsx", "utf8");
  assert.match(ui, /error === "ROOM_OCCUPIED"[\s\S]*window\.prompt\(T\.maintPrompt[\s\S]*maintenance: true, reason/);
  assert.match(ui, /T\.relockAt\.replace/);
});

test("full review: reassignment from a room with a guest or a waiting clearing is a move request; approve / reject keep an unrelated clearing alert", async () => {
  const { pool, query } = await fresh();
  const a = await room(query, "A1"), b = await room(query, "B1");
  await enroll(pool, a.screen, A);
  await checkout(query, a, "PA"); // room A has a clearing waiting
  const e = await enroll(pool, b.screen, A);
  assert.equal(e.state, "PENDING", "not moved by a code alone");
  assert.equal((await query(`SELECT install_id FROM tv_screens WHERE id=$1`, [a.screen])).rows[0].install_id, A);
  assert.equal(Number((await query(`SELECT requested_screen_id FROM tv_installations WHERE install_id=$1`, [A])).rows[0].requested_screen_id), b.screen);
  // A clearing-identity alert on room A is not closed by a decision about another installation.
  await query(`UPDATE tv_screens SET identity_mismatch_at=$2,identity_mismatch_code='CLEARING_IDENTITY_CHANGED' WHERE id=$1`, [a.screen, Date.now()]);
  await enroll(pool, a.screen, C);
  const cid = Number((await query(`SELECT id FROM tv_installations WHERE install_id=$1`, [C])).rows[0].id);
  assert.equal((await rejectInstallation(pool, { owner: o, installationId: cid, staffId: "1" })).ok, true);
  assert.equal((await query(`SELECT identity_mismatch_code FROM tv_screens WHERE id=$1`, [a.screen])).rows[0].identity_mismatch_code, "CLEARING_IDENTITY_CHANGED");
});

test("full review: a clearing reception settled by hand is not re-run (the staff check is not wiped, the room is not blocked again); no lease → nothing evaluated", async () => {
  const { pool, query } = await fresh();
  const r = await room(query);
  await enroll(pool, r.screen, A);
  await baselineSeen(query, r.screen);
  const { job } = await checkout(query, r);
  await query(`UPDATE tv_privacy_jobs SET status='NEEDS_STAFF',error_code='HOTEL_ACCOUNT_UNKNOWN',next_retry_ms=0 WHERE id=$1`, [job]);
  await query(`UPDATE tv_privacy_jobs SET staff_checked_at_ms=$2,staff_checked_by=1 WHERE id=$1`, [job, Date.now()]);
  const id = await ident(pool, r.screen, A, 1);
  const c = await pool.connect();
  try {
    assert.equal(await claimAgentJob(c, { owner: o, roomId: r.id, version: 22, identity: id, now: Date.now() + 3600_000 }), null, "a staff-settled job is not handed out again");
    assert.equal(await holdsLease(c, { owner: o, roomId: r.id, data: { jobId: job, leaseToken: "x".repeat(64) } }), false, "a copied link without the run's lease");
  } finally { c.release(); }
  const j = (await query(`SELECT status,staff_checked_at_ms FROM tv_privacy_jobs WHERE id=$1`, [job])).rows[0];
  assert.equal(j.status, "NEEDS_STAFF");
  assert.ok(Number(j.staff_checked_at_ms) > 0, "the staff check stays");
  assert.equal(await checkinPrivacy({ query }, o, r.id).then((x) => x.risk), null, "the room is not blocked again");
  // Re-queued by an admin («Επανάληψη» clears the staff check): handed out again, with a lease that holdsLease accepts.
  await query(`UPDATE tv_privacy_jobs SET status='QUEUED',staff_checked_at_ms=NULL,staff_checked_by=NULL WHERE id=$1`, [job]);
  const c2 = await pool.connect();
  try {
    const task = (await claimAgentJob(c2, { owner: o, roomId: r.id, version: 22, identity: id }))!;
    assert.ok(task);
    assert.equal(await holdsLease(c2, { owner: o, roomId: r.id, data: { jobId: job, leaseToken: task.leaseToken } }), true);
  } finally { c2.release(); }
  assert.match(readFileSync("app/api/public/tv/[token]/privacy/route.ts", "utf8"), /agentPrivacyLeaseHeld\(room\.ownerId, room\.roomId, data\)\)\) return [\s\S]*tvIdentity\(/, "the lease is checked before the identity");
});

test("v207: a firmware change of an ACTIVE 1.22 TV is a warning in the reliability centre (room, from → to) until «Ελέγχθηκε»", async () => {
  const { pool, query } = await fresh();
  const r = await room(query, "F1"), now = Date.now(), dev = "abcdefghijklmnopqrst";
  await query(`UPDATE tv_screens SET install_id=$2,binding_version=1 WHERE id=$1`, [r.screen, `tv2:${dev}`]);
  await query(`INSERT INTO tv_devices(owner_id,device_id,public_key_spki,status,tv_screen_id,binding_version,created_at,last_seen_at) VALUES($1,$2,'x','ACTIVE',$3,1,$4,$4)`, [o, dev, r.screen, now]);
  await query(`INSERT INTO tv_device_events(owner_id,device_id,kind,detail_json,at) VALUES($1,$2,'device.firmware_changed',$3,$4)`, [o, dev, JSON.stringify({ from: "xiaomi/fw:11/100", to: "xiaomi/fw:12/OTA", model: "Xiaomi TV A Pro 43" }), now - MIN]);
  const item = (await checkReliability({ pool, owner: o, now })).areas.find((a: Row) => a.key === "turnover")?.items.find((i: Row) => String(i.key).startsWith(`tv-firmware:${dev}`));
  assert.equal(item?.level, "warn");
  assert.match(String(item?.text), /Δωμάτιο F1: η TV \(Xiaomi TV A Pro 43\) άλλαξε firmware .*xiaomi\/fw:11\/100 → xiaomi\/fw:12\/OTA/);
  await query(`INSERT INTO tv_device_events(owner_id,device_id,kind,detail_json,at,by_user) VALUES($1,$2,'device.firmware_ack','{}',$3,'1')`, [o, dev, now]);
  const after = (await checkReliability({ pool, owner: o, now })).areas.find((a: Row) => a.key === "turnover")?.items.find((i: Row) => String(i.key).startsWith(`tv-firmware:${dev}`));
  assert.equal(after, undefined, "closed by «Ελέγχθηκε»");
});
