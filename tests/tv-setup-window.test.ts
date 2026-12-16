// Security review 14/12/2026 (Corali TV 1.30): a guest must not be able to open the TV's setup screen and bind the TV to
// their own server. The PMS opens a short set-up window (SETUP_WINDOW, ≤ 15′) for one TV — owner only (like the
// emergency unlock; independent review 14/12, finding 4), password + 2FA, a written reason, audit + notification, rate limit, only to an app that knows the command (≥ 1.30). Real route
// + real schema (PGlite) + the sources of the app / page parts that close the hole.
import { test, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { freshDb, harness, loadRoute, loadModule, owner, admin, post, OWNER, type DB, type TestUser } from "./helpers/route-harness.ts";
import { room, cmds, drifted } from "./helpers/tv-fixtures.ts";
import { ALL_COMMANDS, parseSetupWindowValue, setupWindowOffered, reportStatus, setupWindowMinutes, setupWindowValue, SETUP_WINDOW_APP, SETUP_WINDOW_CLOSE, SETUP_WINDOW_MAINTENANCE_OFFSET, SETUP_WINDOW_MAX_MINUTES, SETUP_WINDOW_MINUTES } from "../scripts/tv-command-core.mjs";
import { COMMAND_CAPABILITY, commandAllowed } from "../scripts/tv2-core.mjs";

const src = (p: string) => readFileSync(p, "utf8");
const dbs: DB[] = [];
// Each test's databases are closed when it ends: kept open to the end of the file, the 40-odd PGlite instances grew past
// the memory limit and the file was killed (SIGKILL) under a full test run. A short wait first for the hooks a route runs
// after its answer, then one query that queues behind PGlite's lock (no query is running when the close starts), and
// harness.db cleared so stray work fails clearly («harness.db not set», caught). The staff push timer (1.5 s,
// lib/staff-push.ts) may still fire after this — it reads harness.db at that time and is caught; it only touches
// push_subscriptions, which these tests never fill.
afterEach(async () => {
  if (!dbs.length) return;
  await new Promise((r) => setTimeout(r, 100));
  for (const d of dbs.splice(0)) { await d.pg.query("SELECT 1"); await d.pg.close(); }
  harness.db = null;
});
after(async () => { for (const d of dbs.splice(0)) await d.pg.close(); });
async function setup(user: TestUser = owner()) {
  const db = await freshDb(); dbs.push(db);
  harness.db = db; harness.user = user; harness.stepUpCalls.length = 0;
  return db;
}
const sound = () => loadRoute("app/api/pms/tv/sound/route.ts");
const today = (d = new Date()) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Athens", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
const dayOff = (n: number) => today(new Date(Date.now() + n * 86_400_000));
const appRoom = async (db: DB, code: string, version: number | null = 31) => {
  const r = await room(db.query, code);
  await db.query(`UPDATE tv_screens SET app_version=$2, screen_seen_at=$3 WHERE id=$1`, [r.screen, version, Date.now()]);
  return r;
};
const checkIn = (db: DB, roomId: number) => db.query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,$2,'G',$3,$4,'checked_in',$5,1,0,$6,$6)`, [OWNER, `IN-${roomId}-${Math.random()}`, today(), dayOff(2), roomId, Date.now()]);
const PW = { password: "pw", code: "123456" };
const open = (roomId: number, extra: Record<string, unknown> = {}) => post(sound(), "/api/pms/tv/sound", { action: "setup_window", roomId, reason: "αλλαγή Wi-Fi δωματίου", stepUp: PW, ...extra });

test("S1. the command: in the list, minutes 1..15 (default 10), app ≥ 1.30 (versionCode 31), no capability needed at the tv2 gate", () => {
  assert.ok(ALL_COMMANDS.includes("SETUP_WINDOW"));
  assert.deepEqual([SETUP_WINDOW_APP, SETUP_WINDOW_MINUTES, SETUP_WINDOW_MAX_MINUTES], [31, 10, 15]);
  assert.deepEqual([setupWindowMinutes(), setupWindowMinutes(1), setupWindowMinutes(15), setupWindowMinutes(16), setupWindowMinutes(0), setupWindowMinutes(2.5), setupWindowMinutes("x" as never)], [10, 1, 15, null, null, null, null]);
  assert.equal(COMMAND_CAPABILITY.SETUP_WINDOW, null);
  assert.equal(commandAllowed("SETUP_WINDOW", {}), true, "gated at queue time (owner + 2FA) and by version at delivery");
});

test("S2. EXECUTED only when the TV reports the window it opened (SETUP_WINDOW:<minutes>)", () => {
  const d = { status: "DELIVERED", command: "SETUP_WINDOW", value: 10, cap: null };
  assert.equal(reportStatus(d, { status: "EXECUTED", detail: "SETUP_WINDOW:10" }), "EXECUTED");
  assert.equal(reportStatus(d, { status: "EXECUTED", detail: "SETUP_WINDOW:15" }), "UNVERIFIED", "another window than the one asked");
  assert.equal(reportStatus(d, { status: "EXECUTED" }), "UNVERIFIED", "no proof");
  assert.equal(reportStatus(d, { status: "FAILED", error: "BAD_VALUE" }), "FAILED");
});

test("S3. owner only (parity with the emergency unlock): admin and reception (integrations.write) are refused", async () => {
  await setup({ id: 9, ownerId: OWNER, username: "mgr", role: "manager", permissions: { "integrations.write": true } });
  const r = await appRoom(harness.db!, "301");
  const res = await open(r.id);
  assert.ok([403].includes(res.status), JSON.stringify(res.body));
  assert.ok(["OWNER_ONLY", "FORBIDDEN"].includes(res.body.error), res.body.error);
  assert.equal((await cmds(harness.db!, r.id)).length, 0);
  // independent review 14/12, finding 4a: an admin is refused too — before the password / 2FA is even asked
  const db = await setup(admin());
  const r2 = await appRoom(db, "309");
  const res2 = await open(r2.id);
  assert.equal(res2.status, 403, JSON.stringify(res2.body));
  assert.equal(res2.body.error, "OWNER_ONLY");
  assert.equal(harness.stepUpCalls.length, 0, "no step-up for a refused role");
  assert.equal((await cmds(db, r2.id)).length, 0);
});

test("S4. password + 2FA (second factor required) and a written reason; nothing queued without them", async () => {
  const db = await setup();
  const r = await appRoom(db, "302");
  const noStep = await post(sound(), "/api/pms/tv/sound", { action: "setup_window", roomId: r.id, reason: "αλλαγή Wi-Fi δωματίου" });
  assert.equal(noStep.status, 401);
  assert.equal(noStep.body.error, "STEP_UP_REQUIRED");
  assert.deepEqual(harness.stepUpCalls.at(-1), { what: "tv.setup_window", requireSecondFactor: true });
  const short = await open(r.id, { reason: "x" });
  assert.equal(short.status, 400);
  const tooLong = await open(r.id, { minutes: 16 });
  assert.equal(tooLong.status, 400, "never more than 15′");
  assert.equal((await cmds(db, r.id)).length, 0);
});

test("S5. app older than 1.30 → APP_TOO_OLD (nothing queued); no TV → NO_SCREEN", async () => {
  const db = await setup();
  const old = await appRoom(db, "303", 30);
  const res = await open(old.id);
  assert.equal(res.status, 409);
  assert.equal(res.body.error, "APP_TOO_OLD");
  assert.equal((await cmds(db, old.id)).length, 0);
  const res2 = await open(999999);
  assert.equal(res2.body.error, "NO_SCREEN");
});

test("S6. app 1.30: queued (10′, manual), audit row with the reason, staff notification", async () => {
  const db = await setup();
  const r = await appRoom(db, "304");
  const res = await open(r.id);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.ok, true);
  assert.equal(res.body.minutes, 10);
  const c = (await db.query(`SELECT command,value,source,status FROM tv_screen_commands WHERE room_id=$1`, [r.id])).rows;
  assert.deepEqual(c.map((x) => [x.command, Number(x.value), x.source, x.status]), [["SETUP_WINDOW", 10, "manual", "PENDING"]]);
  const a = (await db.query(`SELECT user_id,payload_after FROM audit_logs WHERE action='tv.setup_window'`)).rows;
  assert.equal(a.length, 1);
  const after = a[0].payload_after as Record<string, unknown>;
  assert.equal(after.reason, "αλλαγή Wi-Fi δωματίου");
  assert.equal(after.minutes, 10);
  assert.equal(Number(a[0].user_id), 1);
  const n = (await db.query(`SELECT * FROM pms_notifications`)).rows;
  assert.ok(n.some((x) => JSON.stringify(x).includes("304")), "a notification names the room");
  // a 5′ window is allowed too
  const five = await open(r.id, { minutes: 5 });
  assert.equal(five.body.minutes, 5);
});

test("S7. a guest in the room: asks for confirmation first; confirmed → source maintenance (handed out while occupied)", async () => {
  const db = await setup();
  const r = await appRoom(db, "305");
  await checkIn(db, r.id);
  const ask = await open(r.id);
  assert.equal(ask.status, 409);
  assert.equal(ask.body.error, "ROOM_OCCUPIED_CONFIRM");
  assert.equal((await cmds(db, r.id)).length, 0);
  const ok = await open(r.id, { confirmOccupied: true });
  assert.equal(ok.body.ok, true);
  assert.equal((await db.query(`SELECT source FROM tv_screen_commands WHERE room_id=$1`, [r.id])).rows[0].source, "maintenance");
  const commands = loadModule("lib/tv-commands.ts");
  const ans = await commands.agentCheck(OWNER, r.id, { interactive: true, version: 31, admin: true });
  assert.equal(ans.command?.command, "SETUP_WINDOW");
  // 3rd review 1c: a window for an occupied room is a MAINTENANCE window (100 + minutes: everything but Save baseline)
  assert.equal(Number(ans.command?.value), 110);
  // the TV reports the window it opened → EXECUTED
  assert.equal(await commands.agentReport(OWNER, r.id, Number(ans.command.id), { status: "EXECUTED", interactive: true, detail: "SETUP_WINDOW:110" }), "EXECUTED");
});

test("S8. delivery: an older app never gets it (APP_TOO_OLD); a plain window is not handed out once a guest checked in", async () => {
  const db = await setup();
  const commands = loadModule("lib/tv-commands.ts");
  const a = await appRoom(db, "306"), b = await appRoom(db, "307");
  await commands.queueCommand(OWNER, a.id, "SETUP_WINDOW", "manual", 1, 10);
  // the TV went back to 1.29 (or a stale screen row): the server does not hand out a command it doesn't understand
  assert.equal((await commands.agentCheck(OWNER, a.id, { interactive: true, version: 30, admin: true })).command, null);
  assert.deepEqual((await db.query(`SELECT status,error FROM tv_screen_commands WHERE room_id=$1`, [a.id])).rows.map((x) => [x.status, x.error]), [["FAILED", "APP_TOO_OLD"]]);
  await commands.queueCommand(OWNER, b.id, "SETUP_WINDOW", "manual", 1, 10);
  await checkIn(db, b.id);
  assert.equal((await commands.agentCheck(OWNER, b.id, { interactive: true, version: 31, admin: true })).command, null);
  assert.deepEqual((await db.query(`SELECT status,error FROM tv_screen_commands WHERE room_id=$1`, [b.id])).rows.map((x) => [x.status, x.error]), [["FAILED", "ROOM_OCCUPIED"]]);
});

test("S6b. the command is queued in the SAME transaction as the audit row and the notification: a failed audit leaves nothing queued (finding 4b)", async () => {
  const db = await setup();
  const r = await appRoom(db, "310");
  // the audit row of this action cannot be written (e.g. the audit table refuses it)
  await db.query(`ALTER TABLE audit_logs ADD CONSTRAINT test_no_setup_audit CHECK (action <> 'tv.setup_window')`);
  let status = 0;
  try { status = (await open(r.id)).status; } catch { status = 500; }
  assert.ok(status >= 400, `not a success (${status})`);
  assert.equal((await cmds(db, r.id)).length, 0, "no SETUP_WINDOW command without its audit row");
  assert.equal((await db.query(`SELECT 1 FROM pms_notifications`)).rows.length, 0, "no notification either");
  // the route passes its transaction client to queueCommand (a pooled db() query would commit on its own connection)
  const route = src("app/api/pms/tv/sound/route.ts");
  const block = route.slice(route.indexOf(`if (x.action === "setup_window")`), route.indexOf(`if (x.action === "language")`));
  assert.match(block, /withTransaction\(async \(c\) => \{[\s\S]*queueCommand\([^)]*\{[^}]*client: c[\s\S]*recordAudit\([\s\S]*pushNotification\(c,/, "queue → audit → notification, one transaction");
  assert.match(block, /if \(u\.role !== "owner"\) return Response\.json\(\{ ok: false, error: "OWNER_ONLY" \}/);
});

test("S9. rate limit: at most 10 windows an hour per user", async () => {
  const db = await setup();
  const r = await appRoom(db, "308");
  for (let i = 0; i < 10; i++) assert.equal((await open(r.id)).body.ok, true, `#${i + 1}`);
  const res = await open(r.id);
  assert.equal(res.status, 429);
  assert.equal(res.body.error, "TOO_MANY_ATTEMPTS");
});

// ───────────── the app and the page (sources) ─────────────

test("S10. app: allow-listed hotel servers only; the setup screen behind the gate; the window command; 1.30", () => {
  const guard = src("android-tv/src/gr/hotelcorali/tv/TvGuard.java");
  assert.match(guard, /ALLOWED_HOSTS = \{\s*"booking\.hotelcorali\.gr",\s*"booking-test\.hotelcorali\.gr"\s*\}/);
  const main = src("android-tv/src/gr/hotelcorali/tv/MainActivity.java");
  assert.match(main, /setupAllowed\(/, "Back 3 s opens the setup screen only through the gate");
  const setupAct = src("android-tv/src/gr/hotelcorali/tv/SetupActivity.java");
  assert.match(setupAct, /if \(!prefs\.setupAllowed\(/, "the setup screen itself refuses to open when the gate is closed");
  assert.match(setupAct, /TvGuard\.redeemLinkAllowed\(r\.optString\("url"\), origin\)/, "the returned link must be a hotel link on the redeem host (3rd review finding 5)");
  const prefs = src("android-tv/src/gr/hotelcorali/tv/Prefs.java");
  assert.match(prefs, /LinkHistory\.restoreAllowed\(/);
  assert.match(prefs, /LinkHistory\.saveAllowed\(/);
  const wake = src("android-tv/src/gr/hotelcorali/tv/WakeService.java");
  assert.match(wake, /"SETUP_WINDOW"\.equals\(type\)/);
  assert.match(wake, /prefs\.screenOrigin\(\)/, "commands only from an allowed origin");
  assert.match(src("android-tv/AndroidManifest.xml"), /android:versionCode="33"[\s\S]*android:versionName="1\.32"/, "1.32 keeps the set-up window of 1.30");
});

test("S11. bridges: no global JS interface (iframes can't reach them); the page takes the port only from the app (source null)", () => {
  const main = src("android-tv/src/gr/hotelcorali/tv/MainActivity.java");
  assert.doesNotMatch(main, /\.addJavascriptInterface\(/);
  for (const f of ["AppBridge", "VoiceBridge"]) assert.doesNotMatch(src(`android-tv/src/gr/hotelcorali/tv/${f}.java`), /@JavascriptInterface/, f);
  const pb = src("android-tv/src/gr/hotelcorali/tv/PageBridge.java");
  assert.match(pb, /postWebMessage\(/);
  assert.match(pb, /Uri\.parse\(origin\)/, "the port goes only to a main frame of the hotel's origin");
});

test("S12. page shim: accepts the port only from the app (source null, origin \"\", the exact hello, one port); old globals as a fallback", async () => {
  const shim = src("app/tv/[token]/tv-bridge.ts");
  assert.match(shim, /window\.CoraliTVApp/, "a 1.29 app still works");
  assert.match(shim, /window\.CoraliTVVoice/);
  const { acceptBridgeMessage, BRIDGE_HELLO } = loadModule("app/tv/[token]/tv-bridge.ts");
  const port = { postMessage() {} };
  assert.equal(acceptBridgeMessage({ data: BRIDGE_HELLO, source: null, origin: "", ports: [port] }), port, "the app (postWebMessage: no source window)");
  assert.equal(acceptBridgeMessage({ data: BRIDGE_HELLO, source: {}, origin: "", ports: [port] }), null, "an iframe's postMessage always has a source window");
  assert.equal(acceptBridgeMessage({ data: "other", source: null, origin: "", ports: [port] }), null);
  assert.equal(acceptBridgeMessage({ data: BRIDGE_HELLO, source: null, origin: "", ports: [] }), null);
  assert.equal(acceptBridgeMessage({ data: BRIDGE_HELLO, source: null, origin: "", ports: [port, port] }), null);
  for (const p of ["app/tv/[token]/tv-screen.tsx", "app/tv/[token]/tv-assistant.tsx"]) assert.doesNotMatch(src(p), /window\.CoraliTV(App|Voice)/, `${p} goes through the shim`);
});

test("S13. PMS card: the button, owner only (like the emergency unlock), for apps 1.30+", () => {
  const ui = src("app/pms/tv/room-tv-cards.tsx");
  assert.match(ui, /Άνοιγμα ρύθμισης TV \(10′\)/);
  assert.match(ui, /isOwner && setupWindowOffered\(s\.app_version\)/, "4th review MED 2: gated on tv_screens.app_version (what the route checks)");
  assert.doesNotMatch(ui, /canLock && d && \(d\.app \?\? 0\) >= 31/, "not for admins any more");
  assert.match(ui, /action: "setup_window"/);
  assert.match(ui, /ROOM_OCCUPIED_CONFIRM/);
});

// ───────────── 2nd independent review of 1.30 (14/12/2026) ─────────────

/** verifyStepUp as the real one behaves for the TOTP: each code verifies ONCE (a second use → TOTP_REPLAYED). */
function consumingStepUp() {
  const used = new Set<string>();
  const prev = harness.stepUp;
  harness.stepUp = (_what, s) => {
    const x = s as { password?: string; code?: string } | undefined;
    if (!x?.password) return "STEP_UP_REQUIRED";
    if (!x.code) return "SECOND_FACTOR_REQUIRED";
    if (used.has(x.code)) return "TOTP_REPLAYED";
    used.add(x.code);
    return null;
  };
  return { used, restore: () => { harness.stepUp = prev; } };
}

test("2nd review finding 2: occupied room — the occupancy question comes BEFORE the password + 2FA (the code is not consumed), then ONE send with confirmOccupied queues it", async () => {
  const db = await setup();
  const r = await appRoom(db, "311");
  await checkIn(db, r.id);
  const totp = consumingStepUp();
  try {
    const ask = await open(r.id);
    assert.equal(ask.status, 409, JSON.stringify(ask.body));
    assert.equal(ask.body.error, "ROOM_OCCUPIED_CONFIRM");
    assert.equal(harness.stepUpCalls.length, 0, "no step-up verification yet");
    assert.equal(totp.used.size, 0, "the 2FA code was NOT consumed");
    assert.equal((await cmds(db, r.id)).length, 0);
    // the card shows the confirm and sends once more with the SAME code (as room-tv-cards.tsx does)
    const ok = await open(r.id, { confirmOccupied: true });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.ok, true);
    assert.equal(harness.stepUpCalls.length, 1, "verified exactly once");
    assert.deepEqual((await db.query(`SELECT command,source,status FROM tv_screen_commands WHERE room_id=$1`, [r.id])).rows.map((x) => [x.command, x.source, x.status]), [["SETUP_WINDOW", "maintenance", "PENDING"]]);
    // an empty room is not asked at all
    const r2 = await appRoom(db, "312");
    const plain = await open(r2.id, { stepUp: { password: "pw", code: "654321" } });
    assert.equal(plain.body.ok, true, JSON.stringify(plain.body));
  } finally { totp.restore(); }
});

test("2nd review finding 2: the occupancy check does not bypass the role / step-up — wrong password with confirmOccupied queues nothing", async () => {
  const db = await setup();
  const r = await appRoom(db, "313");
  await checkIn(db, r.id);
  const bad = await open(r.id, { confirmOccupied: true, stepUp: { password: "" } });
  assert.equal(bad.status, 401);
  assert.equal((await cmds(db, r.id)).length, 0);
  // a non-owner is refused before anything is revealed or asked
  const db2 = await setup(admin());
  const r2 = await appRoom(db2, "314");
  await checkIn(db2, r2.id);
  const res = await open(r2.id);
  assert.equal(res.body.error, "OWNER_ONLY");
});

test("2nd review finding 2: the emergency unlock had the same bug — occupancy asked before the step-up, the code survives for the confirmed send", async () => {
  const db = await setup();
  const x = await drifted(db, "315", false);
  await checkIn(db, x.r.id);
  const totp = consumingStepUp();
  try {
    const body = { action: "emergency_unlock", roomId: x.r.id, reason: "guest locked out of HDMI", stepUp: PW };
    const warn = await post(sound(), "/api/pms/tv/sound", body);
    assert.equal(warn.body.error, "ROOM_OCCUPIED_CONFIRM", JSON.stringify(warn.body));
    assert.equal(harness.stepUpCalls.length, 0, "no step-up yet");
    assert.equal(totp.used.size, 0, "the 2FA code was NOT consumed");
    const em = await post(sound(), "/api/pms/tv/sound", { ...body, confirmOccupied: true });
    assert.equal(em.body.ok, true, JSON.stringify(em.body));
    assert.equal(harness.stepUpCalls.length, 1);
    assert.ok((await cmds(db, x.r.id)).some((c) => c.command === "MENU_UNLOCK"));
  } finally { totp.restore(); }
});

test("2nd review finding 6: SETUP_WINDOW neither supersedes nor is superseded by other commands — only another SETUP_WINDOW replaces it", async () => {
  const db = await setup();
  const commands = loadModule("lib/tv-commands.ts");
  const r = await appRoom(db, "316");
  const state = async () => (await db.query(`SELECT id,command,source,status,error FROM tv_screen_commands WHERE room_id=$1 ORDER BY id`, [r.id])).rows.map((x) => `${x.command}/${x.source}:${x.status}${x.error ? `(${x.error})` : ""}`);
  // a pending maintenance unlock and an app update are not cancelled by a set-up window
  await commands.queueCommand(OWNER, r.id, "MENU_UNLOCK", "maintenance", 1, 60);
  await commands.queueCommand(OWNER, r.id, "APP_UPDATE", "manual", 1, 31, { supersede: false });
  await commands.queueCommand(OWNER, r.id, "SETUP_WINDOW", "manual", 1, 10, { ttlMs: 5 * 60_000 });
  assert.deepEqual(await state(), ["MENU_UNLOCK/maintenance:PENDING", "APP_UPDATE/manual:PENDING", "SETUP_WINDOW/manual:PENDING"]);
  // a later manual command (volume) within the window's TTL does not cancel it (it cancels only what it always did)
  await commands.queueCommand(OWNER, r.id, "VOLUME_UP", "manual", 1, null);
  const s1 = await state();
  assert.ok(s1.includes("SETUP_WINDOW/manual:PENDING"), s1.join(" | "));
  assert.ok(s1.includes("VOLUME_UP/manual:PENDING"));
  // another SETUP_WINDOW replaces it (one window waits per room)
  await commands.queueCommand(OWNER, r.id, "SETUP_WINDOW", "manual", 1, 5, { ttlMs: 5 * 60_000 });
  const s2 = await state();
  assert.equal(s2.filter((x) => x === "SETUP_WINDOW/manual:PENDING").length, 1, s2.join(" | "));
  assert.ok(s2.includes("SETUP_WINDOW/manual:CANCELLED(SUPERSEDED)"));
  assert.ok(s2.includes("VOLUME_UP/manual:PENDING"), "the window did not cancel the volume press either");
  assert.ok(s2.includes("MENU_UNLOCK/maintenance:PENDING") || s2.some((x) => x.startsWith("MENU_UNLOCK/maintenance:CANCELLED")), "unchanged by the window");
  assert.equal(s2.filter((x) => x.startsWith("SETUP_WINDOW/") && x.endsWith(":PENDING"))[0], "SETUP_WINDOW/manual:PENDING");
  const pendingWindow = (await db.query(`SELECT value FROM tv_screen_commands WHERE room_id=$1 AND command='SETUP_WINDOW' AND status='PENDING'`, [r.id])).rows;
  assert.deepEqual(pendingWindow.map((x) => Number(x.value)), [5], "the newest window wins");
});

// ───────────── 3rd independent review of 1.30 (14/12/2026) ─────────────

const close = (roomId: number, extra: Record<string, unknown> = {}) => post(sound(), "/api/pms/tv/sound", { action: "setup_window_close", roomId, ...extra });

test("3rd review 1b/1c: the SETUP_WINDOW value — 0 closes, 1–15 a window, 101–115 a MAINTENANCE window (no baseline); anything else refused", () => {
  assert.equal(SETUP_WINDOW_CLOSE, 0);
  assert.equal(SETUP_WINDOW_MAINTENANCE_OFFSET, 100);
  assert.deepEqual([setupWindowValue(10), setupWindowValue(10, { maintenance: true }), setupWindowValue(15, { maintenance: true }), setupWindowValue(16), setupWindowValue(0, { maintenance: true })], [10, 110, 115, null, null]);
  assert.deepEqual(parseSetupWindowValue(0), { close: true });
  assert.deepEqual(parseSetupWindowValue(10), { close: false, minutes: 10, maintenance: false });
  assert.deepEqual(parseSetupWindowValue(110), { close: false, minutes: 10, maintenance: true });
  for (const bad of [-1, 16, 100, 116, 2.5, null, "10"]) assert.equal(parseSetupWindowValue(bad as never), null, String(bad));
  // EXECUTED only with the exact value echoed: «SETUP_WINDOW:0» for a close, «SETUP_WINDOW:110» for a maintenance window
  assert.equal(reportStatus({ status: "DELIVERED", command: "SETUP_WINDOW", value: 0, cap: null }, { status: "EXECUTED", detail: "SETUP_WINDOW:0" }), "EXECUTED");
  assert.equal(reportStatus({ status: "DELIVERED", command: "SETUP_WINDOW", value: 110, cap: null }, { status: "EXECUTED", detail: "SETUP_WINDOW:110" }), "EXECUTED");
  assert.equal(reportStatus({ status: "DELIVERED", command: "SETUP_WINDOW", value: 110, cap: null }, { status: "EXECUTED", detail: "SETUP_WINDOW:10" }), "UNVERIFIED", "a plain window opened where a maintenance one was asked is not proof");
  // finding 2: a TV without BOOT_COUNT reports FAILED NO_BOOT_COUNT — never EXECUTED
  assert.equal(reportStatus({ status: "DELIVERED", command: "SETUP_WINDOW", value: 10, cap: null }, { status: "FAILED", error: "NO_BOOT_COUNT" }), "FAILED");
});

test("3rd review 1c: a window sent to an OCCUPIED room (confirmed) carries the maintenance encoding (value 100 + minutes)", async () => {
  const db = await setup();
  const r = await appRoom(db, "320");
  await checkIn(db, r.id);
  const ok = await open(r.id, { confirmOccupied: true });
  assert.equal(ok.body.ok, true, JSON.stringify(ok.body));
  assert.equal(ok.body.minutes, 10);
  assert.deepEqual((await db.query(`SELECT value,source FROM tv_screen_commands WHERE room_id=$1`, [r.id])).rows.map((x) => [Number(x.value), x.source]), [[110, "maintenance"]]);
  const r2 = await appRoom(db, "321");
  await open(r2.id, { stepUp: { password: "pw", code: "222222" } });
  assert.deepEqual((await db.query(`SELECT value FROM tv_screen_commands WHERE room_id=$1`, [r2.id])).rows.map((x) => Number(x.value)), [10], "an empty room: a plain window");
});

test("3rd review 1b: «Κλείσιμο ρύθμισης TV» — owner only, no 2FA (it only reduces rights), audited; replaces a pending open; delivered also to an occupied room", async () => {
  const db = await setup();
  const commands = loadModule("lib/tv-commands.ts");
  const r = await appRoom(db, "322");
  assert.equal((await open(r.id)).body.ok, true);
  harness.stepUpCalls.length = 0;
  const res = await close(r.id);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.ok, true);
  assert.equal(harness.stepUpCalls.length, 0, "no step-up for a close");
  const rows = (await db.query(`SELECT command,value,source,status,error FROM tv_screen_commands WHERE room_id=$1 ORDER BY id`, [r.id])).rows.map((x) => [x.command, Number(x.value), x.source, x.status, x.error || ""]);
  assert.deepEqual(rows, [["SETUP_WINDOW", 10, "manual", "CANCELLED", "SUPERSEDED"], ["SETUP_WINDOW", 0, "manual", "PENDING", ""]], "the close replaces the waiting open");
  const a = (await db.query(`SELECT user_id,payload_after FROM audit_logs WHERE action='tv.setup_window_close'`)).rows;
  assert.equal(a.length, 1, "audited");
  assert.equal((a[0].payload_after as Record<string, unknown>).roomId, r.id);
  // a guest checked in meanwhile: a close is still handed out (it only takes rights away)
  await checkIn(db, r.id);
  const ans = await commands.agentCheck(OWNER, r.id, { interactive: true, version: 31, admin: true });
  assert.equal(ans.command?.command, "SETUP_WINDOW");
  assert.equal(Number(ans.command?.value), 0);
  assert.equal(await commands.agentReport(OWNER, r.id, Number(ans.command.id), { status: "EXECUTED", interactive: true, detail: "SETUP_WINDOW:0" }), "EXECUTED");
  // an admin / manager may not
  const db2 = await setup(admin());
  const r2 = await appRoom(db2, "323");
  const no = await close(r2.id);
  assert.equal(no.status, 403);
  assert.equal(no.body.error, "OWNER_ONLY");
  assert.equal((await cmds(db2, r2.id)).length, 0);
  // an app older than 1.30 cannot have a window
  const db3 = await setup();
  const old = await appRoom(db3, "324", 30);
  assert.equal((await close(old.id)).body.error, "APP_TOO_OLD");
});

test("3rd review 1b: check-in closes a window opened in the last 20′ (SETUP_WINDOW 0, auto); nothing otherwise; a failure never throws", async () => {
  const db = await setup();
  const commands = loadModule("lib/tv-commands.ts");
  const rows = async (roomId: number) => (await db.query(`SELECT value,source,status FROM tv_screen_commands WHERE room_id=$1 AND command='SETUP_WINDOW' ORDER BY id`, [roomId])).rows.map((x) => `${Number(x.value)}/${x.source}:${x.status}`);
  // a window the TV opened 5′ ago → a close is queued
  const a = await appRoom(db, "330");
  await db.query(`INSERT INTO tv_screen_commands(owner_id,room_id,command,source,status,created_at,expires_at,value) VALUES($1,$2,'SETUP_WINDOW','manual','EXECUTED',$3,$4,10)`, [OWNER, a.id, Date.now() - 5 * 60_000, Date.now() + 60_000]);
  assert.equal(await commands.closeSetupWindowAtCheckIn(OWNER, a.id), true);
  assert.deepEqual(await rows(a.id), ["10/manual:EXECUTED", "0/auto:PENDING"]);
  // still waiting (never delivered) → cancelled by the close
  const b = await appRoom(db, "331");
  await commands.queueCommand(OWNER, b.id, "SETUP_WINDOW", "manual", 1, 10, { ttlMs: 5 * 60_000 });
  assert.equal(await commands.closeSetupWindowAtCheckIn(OWNER, b.id), true);
  assert.deepEqual(await rows(b.id), ["10/manual:CANCELLED", "0/auto:PENDING"]);
  // opened 30′ ago (longer than any window) / never / cancelled / failed → nothing
  const c = await appRoom(db, "332");
  await db.query(`INSERT INTO tv_screen_commands(owner_id,room_id,command,source,status,created_at,expires_at,value) VALUES($1,$2,'SETUP_WINDOW','manual','EXECUTED',$3,$3,10),($1,$2,'SETUP_WINDOW','manual','CANCELLED',$4,$4,10),($1,$2,'SETUP_WINDOW','manual','FAILED',$4,$4,10)`, [OWNER, c.id, Date.now() - 30 * 60_000, Date.now() - 60_000]);
  assert.equal(await commands.closeSetupWindowAtCheckIn(OWNER, c.id), false);
  assert.equal((await rows(c.id)).filter((x) => x.startsWith("0/")).length, 0);
  const d = await appRoom(db, "333");
  assert.equal(await commands.closeSetupWindowAtCheckIn(OWNER, d.id), false);
  assert.equal((await rows(d.id)).length, 0);
  // already closed after the open → not queued again
  const e = await appRoom(db, "334");
  await db.query(`INSERT INTO tv_screen_commands(owner_id,room_id,command,source,status,created_at,expires_at,value) VALUES($1,$2,'SETUP_WINDOW','manual','EXECUTED',$3,$3,10),($1,$2,'SETUP_WINDOW','manual','EXECUTED',$4,$4,0)`, [OWNER, e.id, Date.now() - 6 * 60_000, Date.now() - 60_000]);
  assert.equal(await commands.closeSetupWindowAtCheckIn(OWNER, e.id), false);
  // a failure (the table refuses the insert) is caught and logged — the check-in is never broken by it
  const f = await appRoom(db, "335");
  await db.query(`INSERT INTO tv_screen_commands(owner_id,room_id,command,source,status,created_at,expires_at,value) VALUES($1,$2,'SETUP_WINDOW','manual','EXECUTED',$3,$3,10)`, [OWNER, f.id, Date.now() - 60_000]);
  await db.query(`ALTER TABLE tv_screen_commands ADD CONSTRAINT test_no_close CHECK (NOT (command='SETUP_WINDOW' AND value=0)) NOT VALID`);
  const errs: unknown[] = []; const prevErr = console.error; console.error = (...x: unknown[]) => { errs.push(x); };
  try { assert.equal(await commands.closeSetupWindowAtCheckIn(OWNER, f.id), false); } finally { console.error = prevErr; }
  assert.equal(errs.length, 1, "logged");
  // the reservation route calls it after the check-in transaction, never awaited into the response, failures caught
  const route = src("app/api/pms/reservations/[id]/route.ts");
  assert.match(route, /if\(\(input\.action==="check_in"\|\|[^\n]*\)&&updated\?\.room_id\)void closeSetupWindowAtCheckIn\(user\.ownerId,Number\(updated\.room_id\)\)\.catch\(/);
});

test("3rd review 7: the set-up window's rate limit runs BEFORE the step-up — a 429 never burns a valid 2FA code", async () => {
  const db = await setup();
  const r = await appRoom(db, "340");
  for (let i = 0; i < 10; i++) assert.equal((await open(r.id)).body.ok, true, `#${i + 1}`);
  const totp = consumingStepUp();
  try {
    harness.stepUpCalls.length = 0;
    const res = await open(r.id, { stepUp: { password: "pw", code: "999999" } });
    assert.equal(res.status, 429);
    assert.equal(res.body.error, "TOO_MANY_ATTEMPTS");
    assert.equal(harness.stepUpCalls.length, 0, "the step-up was not run");
    assert.equal(totp.used.size, 0, "the 2FA code is still unused");
  } finally { totp.restore(); }
  const route = src("app/api/pms/tv/sound/route.ts");
  const block = route.slice(route.indexOf(`if (x.action === "setup_window")`), route.indexOf(`if (x.action === "setup_window_close")`));
  assert.ok(block.indexOf("allowAttempt(") > 0 && block.indexOf("allowAttempt(") < block.indexOf("verifyStepUp("), "allowAttempt before verifyStepUp");
});

test("3rd review 7: the emergency unlock — the refusals that need no 2FA (daily limit, TV offline) are answered BEFORE the step-up", async () => {
  const db = await setup();
  const x = await drifted(db, "341", false);
  const totp = consumingStepUp();
  try {
    const t = Date.now();
    for (let i = 0; i < 3; i++) await db.query(`INSERT INTO tv_screen_commands(owner_id,room_id,command,source,status,created_at,expires_at,value) VALUES($1,$2,'MENU_UNLOCK','emergency','EXECUTED',$3,$3,15)`, [OWNER, x.r.id, t - (i + 1) * 60_000]);
    harness.stepUpCalls.length = 0;
    const res = await post(sound(), "/api/pms/tv/sound", { action: "emergency_unlock", roomId: x.r.id, reason: "guest locked out of HDMI", stepUp: PW });
    assert.equal(res.body.error, "EMERGENCY_LIMIT", JSON.stringify(res.body));
    assert.equal(res.status, 429);
    assert.equal(harness.stepUpCalls.length, 0, "no step-up for a refusal known in advance");
    assert.equal(totp.used.size, 0, "the 2FA code is still unused");
    const y = await drifted(db, "342", false);
    await db.query(`UPDATE tv_screens SET screen_seen_at=$2 WHERE id=$1`, [y.r.screen, Date.now() - 10 * 60_000]);
    const off = await post(sound(), "/api/pms/tv/sound", { action: "emergency_unlock", roomId: y.r.id, reason: "guest locked out of HDMI", stepUp: PW });
    assert.equal(off.body.error, "TV_OFFLINE", JSON.stringify(off.body));
    assert.equal(harness.stepUpCalls.length, 0);
  } finally { totp.restore(); }
});

test("3rd review 1b / 2 / 7: the card — close button, NO_BOOT_COUNT explained, a declined «guest in the room» keeps the fields and says so (also the emergency panel)", () => {
  const ui = src("app/pms/tv/room-tv-cards.tsx");
  assert.match(ui, /Κλείσιμο ρύθμισης TV/);
  assert.match(ui, /action: "setup_window_close"/);
  assert.match(ui, /NO_BOOT_COUNT: "[^"]+"/, "the TV's NO_BOOT_COUNT has a Greek explanation");
  assert.match(ui, /Ακυρώθηκε — η TV δεν άλλαξε/);
  const fn = ui.slice(ui.indexOf("async function setupWindow("), ui.indexOf("/** Start / confirm a physical test"));
  assert.doesNotMatch(fn, /if \(!again\) setStep\(\{ key: "", password: "", code: "" \}\)/, "the fields are not cleared when the confirm is declined");
  assert.match(fn, /declined/);
  const simple = src("app/pms/tv/room-tv-simple.tsx");
  const panel = simple.slice(simple.indexOf("function EmergencyPanel("));
  assert.match(panel, /Ακυρώθηκε — η TV δεν άλλαξε/, "the emergency panel says so too");
});

// ───────────── 4th independent review of 1.30 (14/12/2026) ─────────────

test("4th review MED 2: the card offers open / close exactly when the route accepts them — the screen's app_version, also for a TV without a v207 identity", async () => {
  const db = await setup();
  for (const [code, version] of [["401", null], ["402", 30], ["403", 31], ["404", 32]] as const) {
    const r = await appRoom(db, code, version); // a legacy-paired TV: tv_screens only, no tv2 device
    const accepted = (await open(r.id)).body.ok === true;
    const closed = (await close(r.id)).body.ok === true;
    assert.equal(setupWindowOffered(version), accepted, `app ${version}: card ${setupWindowOffered(version)} = route ${accepted}`);
    assert.equal(closed, accepted, `app ${version}: close follows the same gate`);
  }
  assert.equal(setupWindowOffered(undefined), false);
  const ui = src("app/pms/tv/room-tv-cards.tsx");
  assert.doesNotMatch(ui, /isOwner && d && \(d\.app/, "no gate on the tv2 device (null for a legacy-paired TV)");
  const block = ui.slice(ui.indexOf("isOwner && setupWindowOffered(s.app_version)"), ui.indexOf("Αναφορές εντολών και επιβεβαιώσεις"));
  assert.match(block, /setupClose\(s\.room_id\)/, "the close button is inside the same gate");
  assert.doesNotMatch(block, /\bd\.|\bd\?\./, "nothing in the block needs the tv2 device");
});

test("4th review NIT 1: TOO_MANY_ATTEMPTS on «Κλείσιμο» has its own message (30 per 15′), not «ξανά σε 1 ώρα»", () => {
  const ui = src("app/pms/tv/room-tv-cards.tsx");
  assert.match(ui, /const CLOSE_TOO_MANY = "Πολλές προσπάθειες — δοκιμάστε ξανά σε λίγα λεπτά\.";/);
  const fn = ui.slice(ui.indexOf("async function setupClose("), ui.indexOf("async function cleanupTrial("));
  assert.match(fn, /r\.error === "TOO_MANY_ATTEMPTS" \? CLOSE_TOO_MANY : TRIAL_ERR\[String\(r\.error\)\]/);
  // the route's close limit is the one the message describes (minutes, not an hour)
  const route = src("app/api/pms/tv/sound/route.ts");
  assert.match(route, /allowAttempt\(`tv-setup-window-close:\$\{u\.ownerId\}:\$\{u\.id\}`, 30, 15 \* 60_000, 15 \* 60_000\)/);
});

/** A booking in a room (checked in by default). */
const stay = async (db: DB, roomId: number, status = "checked_in") => Number((await db.query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at,version,adults) VALUES($1,$2,'G',$3,$4,$5,$6,1,0,$7,$8,1,1) RETURNING id`, [OWNER, `MV-${roomId}-${Math.random()}`, today(), dayOff(2), status, roomId, Date.now(), status === "checked_in" ? Date.now() : null])).rows[0].id);
/** A set-up window the TV opened 5′ ago (EXECUTED). */
const openedWindow = (db: DB, roomId: number) => db.query(`INSERT INTO tv_screen_commands(owner_id,room_id,command,source,status,created_at,expires_at,value) VALUES($1,$2,'SETUP_WINDOW','manual','EXECUTED',$3,$4,10)`, [OWNER, roomId, Date.now() - 5 * 60_000, Date.now() + 60_000]);
const closes = async (db: DB, roomId: number) => (await db.query(`SELECT source,status FROM tv_screen_commands WHERE room_id=$1 AND command='SETUP_WINDOW' AND value=0`, [roomId])).rows.map((x) => `${x.source}:${x.status}`);
/**
 * 5th independent review (NIT 4): records every closeSetupWindowAtCheckIn call the route / confirmOrder makes (the real
 * function still runs). The route and confirmOrder call it synchronously before they answer, so once the request has
 * been awaited the list is final and awaiting its promises is deterministic — no sleeping.
 */
async function spyCloses(run: (calls: { roomId: number; done: Promise<unknown> }[]) => Promise<void>): Promise<void> {
  const mod = loadModule("lib/tv-commands.ts") as { closeSetupWindowAtCheckIn: (ownerId: string, roomId: number, now?: number) => Promise<boolean> };
  const real = mod.closeSetupWindowAtCheckIn;
  const calls: { roomId: number; done: Promise<unknown> }[] = [];
  mod.closeSetupWindowAtCheckIn = (ownerId, roomId, now) => { const done = real(ownerId, roomId, now); calls.push({ roomId, done }); return done; };
  try { await run(calls); } finally { mod.closeSetupWindowAtCheckIn = real; }
}
const reservation = () => loadRoute("app/api/pms/reservations/[id]/route.ts") as unknown as { PATCH: (req: Request, ctx: unknown) => Promise<Response> };
const patch = async (id: number, body: unknown) => {
  const req = new Request(`https://pms.example/api/pms/reservations/${id}`, { method: "PATCH", headers: { "Content-Type": "application/json", Origin: "https://pms.example", "Sec-Fetch-Site": "same-origin" }, body: JSON.stringify(body) });
  const res = await reservation().PATCH(req, { params: Promise.resolve({ id: String(id) }) });
  return { status: res.status, body: await res.json() as Record<string, unknown> };
};

test("4th review LOW 2: moving a CHECKED-IN guest to another room closes a set-up window opened there (as a check-in does); a confirmed booking's move does not", async () => {
  const db = await setup();
  const a = await appRoom(db, "410"), b = await appRoom(db, "411"), c = await appRoom(db, "412"), d = await appRoom(db, "413");
  await openedWindow(db, b.id);
  await openedWindow(db, d.id);
  const guest = await stay(db, a.id);
  // 7th review NIT 2: deterministic — await the hook's own promise, no polling with a time limit
  await spyCloses(async (calls) => {
    const res = await patch(guest, { version: 1, action: "move", roomId: b.id });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(calls.map((x) => x.roomId), [b.id], "the hook was called for the new room before the answer");
    await Promise.all(calls.map((x) => x.done));
  });
  assert.deepEqual(await closes(db, b.id), ["auto:PENDING"], "the new room's window is closed (SETUP_WINDOW 0, auto)");
  assert.deepEqual(await closes(db, a.id), [], "nothing for the room left behind");
  // a confirmed (not yet arrived) booking moved into a room with a window: no close — nobody is in the room yet
  // (5th review NIT 4: deterministic — the route would call the hook before answering; no call was made at all)
  const future = await stay(db, c.id, "confirmed");
  await spyCloses(async (calls) => {
    assert.equal((await patch(future, { version: 1, action: "move", roomId: d.id })).status, 200);
    await Promise.all(calls.map((x) => x.done));
    assert.deepEqual(calls.map((x) => x.roomId), [], "the hook was never called");
  });
  assert.deepEqual(await closes(db, d.id), []);
  const route = src("app/api/pms/reservations/[id]/route.ts");
  // (5th review LOW 1: and only when the room changed — see the 5th-review test below)
  assert.match(route, /if\(\(input\.action==="check_in"\|\|\(input\.action==="move"&&updated\?\.status==="checked_in"&&Number\(updated\.room_id\)!==Number\(prevRoomId\)\)\)&&updated\?\.room_id\)void closeSetupWindowAtCheckIn\(user\.ownerId,Number\(updated\.room_id\)\)\.catch\(/, "after the transaction, never awaited, failures caught");
});

test("4th review LOW 2: an upgrade confirmed for a guest already CHECKED IN moves them — the new room's set-up window is closed too", async () => {
  const db = await setup();
  const orders = loadModule("lib/guest-orders.ts");
  const a = await appRoom(db, "420");
  const b = await room(db.query, "421");
  await db.query(`UPDATE rooms SET room_type='suite' WHERE id=$1`, [b.id]);
  await db.query(`UPDATE tv_screens SET app_version=31, screen_seen_at=$2 WHERE id=$1`, [b.screen, Date.now()]);
  await openedWindow(db, b.id);
  const guest = await stay(db, a.id);
  const order = Number((await db.query(`INSERT INTO guest_orders(owner_id,booking_id,kind,room_type,title_el,title_guest,amount_cents,created_at) VALUES($1,$2,'upgrade','suite','Αναβάθμιση','Upgrade',5000,$3) RETURNING id`, [OWNER, guest, Date.now()])).rows[0].id);
  await spyCloses(async (calls) => { // 7th review NIT 2: deterministic
    await orders.confirmOrder(OWNER, order, 1);
    assert.deepEqual(calls.map((x) => x.roomId), [b.id]);
    await Promise.all(calls.map((x) => x.done));
  });
  assert.equal(Number((await db.query(`SELECT room_id FROM bookings WHERE id=$1`, [guest])).rows[0].room_id), b.id, "moved to the suite");
  assert.deepEqual(await closes(db, b.id), ["auto:PENDING"]);
  const lib = src("lib/guest-orders.ts");
  assert.match(lib, /if \(movedInto\) void closeSetupWindowAtCheckIn\(ownerId, movedInto\)\.catch\(/, "after the transaction, never awaited");
});

// ───────────── 5th independent review of 1.30 (14/12/2026) ─────────────

test("5th review LOW 1: a CHECKED-IN guest's date change in the same room does not close the room's set-up window; a room change does", async () => {
  const db = await setup();
  const a = await appRoom(db, "510"), b = await appRoom(db, "511");
  await openedWindow(db, a.id);
  await openedWindow(db, b.id);
  const guest = await stay(db, a.id);
  // date-only change (same room, roomId given or left out): the technician's window stays open
  await spyCloses(async (calls) => {
    const res = await patch(guest, { version: 1, action: "move", roomId: a.id, checkOut: dayOff(3) });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    await Promise.all(calls.map((x) => x.done));
    assert.deepEqual(calls.map((x) => x.roomId), [], "no close for a same-room date change");
    const res2 = await patch(guest, { version: Number((res.body.booking as { version: number }).version), action: "move", checkOut: dayOff(4) });
    assert.equal(res2.status, 200, JSON.stringify(res2.body));
    await Promise.all(calls.map((x) => x.done));
    assert.deepEqual(calls.map((x) => x.roomId), [], "nor when the room is left out");
  });
  assert.deepEqual(await closes(db, a.id), [], "the window of the guest's own room is not closed");
  // the same guest moved to room b: b's window closes
  const v = Number((await db.query(`SELECT version FROM bookings WHERE id=$1`, [guest])).rows[0].version);
  await spyCloses(async (calls) => {
    const res = await patch(guest, { version: v, action: "move", roomId: b.id });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    await Promise.all(calls.map((x) => x.done));
    assert.deepEqual(calls.map((x) => x.roomId), [b.id], "one close, for the new room");
  });
  assert.deepEqual(await closes(db, b.id), ["auto:PENDING"]);
  assert.deepEqual(await closes(db, a.id), []);
  const route = src("app/api/pms/reservations/[id]/route.ts");
  assert.match(route, /input\.action==="move"&&updated\?\.status==="checked_in"&&Number\(updated\.room_id\)!==Number\(prevRoomId\)/, "only when the room changed");
});

test("5th review LOW 1: an upgrade that leaves a CHECKED-IN guest in the same room does not close its set-up window", async () => {
  const db = await setup();
  const orders = loadModule("lib/guest-orders.ts");
  const b = await room(db.query, "521");
  await db.query(`UPDATE rooms SET room_type='suite' WHERE id=$1`, [b.id]);
  await db.query(`UPDATE tv_screens SET app_version=31, screen_seen_at=$2 WHERE id=$1`, [b.screen, Date.now()]);
  await openedWindow(db, b.id);
  const guest = await stay(db, b.id); // already in the only suite
  const order = Number((await db.query(`INSERT INTO guest_orders(owner_id,booking_id,kind,room_type,title_el,title_guest,amount_cents,created_at) VALUES($1,$2,'upgrade','suite','Αναβάθμιση','Upgrade',5000,$3) RETURNING id`, [OWNER, guest, Date.now()])).rows[0].id);
  await spyCloses(async (calls) => {
    await orders.confirmOrder(OWNER, order, 1);
    await Promise.all(calls.map((x) => x.done));
    assert.deepEqual(calls.map((x) => x.roomId), [], "no close: the guest did not change room");
  });
  assert.equal(Number((await db.query(`SELECT room_id FROM bookings WHERE id=$1`, [guest])).rows[0].room_id), b.id, "still in the suite");
  assert.deepEqual(await closes(db, b.id), []);
  assert.match(src("lib/guest-orders.ts"), /if \(String\(b\.status\) === "checked_in" && Number\(free\.id\) !== Number\(b\.room_id\)\) \{\s*movedInto = Number\(free\.id\);/);
});

test("5th review LOW 2: the «guest in the room» confirmation says plainly that the guest could open the TV setup too", () => {
  const ui = src("app/pms/tv/room-tv-cards.tsx");
  const fn = ui.slice(ui.indexOf("async function setupWindow("), ui.indexOf("async function setupClose("));
  assert.match(fn, /window\.confirm\(`[^`]*Όσο είναι ανοιχτή, και ο επισκέπτης μπορεί να ανοίξει τη ρύθμιση της TV \(χωρίς επαναφορά ή ρυθμίσεις Android\)\.[^`]*`\)/);
});

test("5th review NIT 6: BAD_VALUE explains an old test build — no «παλιότερη έκδοση 1.30» against «1.30+ required»", () => {
  const ui = src("app/pms/tv/room-tv-cards.tsx");
  const m = ui.match(/\n\s*BAD_VALUE: "([^"]+)"/);
  assert.ok(m, "BAD_VALUE has a text");
  assert.match(m![1], /παλιά δοκιμαστική έκδοση της εφαρμογής — χρειάζεται ενημέρωση/);
  assert.doesNotMatch(m![1], /1\.30/);
});


// ───────────── room move clearing, end to end (3rd review 15/12/2026 of the room-move clearing) ─────────────
const protect = (db: DB, roomId: number) => db.query(`UPDATE tv_screens SET privacy_clear=1,privacy_executor='tv_agent' WHERE room_id=$1`, [roomId]);
const leftRoom = async (db: DB, guest: number, roomId: number) => ({
  status: String((await db.query(`SELECT operational_status FROM rooms WHERE id=$1`, [roomId])).rows[0].operational_status),
  clean: (await db.query(`SELECT 1 FROM housekeeping_tasks WHERE room_id=$1 AND task_type='departure_clean' AND booking_id=$2`, [roomId, guest])).rows.length,
  job: (await db.query(`SELECT status FROM tv_privacy_jobs WHERE booking_id=$1 AND room_id=$2`, [guest, roomId])).rows.map((x) => String(x.status)),
  moves: (await db.query(`SELECT 1 FROM reservation_audit WHERE booking_id=$1 AND action='move' AND (CASE WHEN before_json LIKE '{%}' THEN before_json::jsonb->>'room_id' END)=($2::bigint)::text`, [guest, roomId])).rows.length,
});

test("room move (route): a checked-in guest moved to another room — or to «no room» — leaves the old room dirty, cleaned and its TV cleared", async () => {
  const db = await setup();
  const { stillRegistered } = await import("../scripts/tv-agent-privacy.mjs");
  const a = await appRoom(db, "610"), b = await appRoom(db, "611"), c = await appRoom(db, "612");
  await protect(db, a.id); await protect(db, c.id);
  const g1 = await stay(db, a.id);
  const res = await patch(g1, { version: 1, action: "move", roomId: b.id });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(await leftRoom(db, g1, a.id), { status: "dirty", clean: 1, job: ["QUEUED"], moves: 1 });
  // the job the TV of the old room gets is runnable (the route writes room_id as pg returns it: a string)
  const j = (await db.query(`SELECT * FROM tv_privacy_jobs WHERE booking_id=$1 AND room_id=$2`, [g1, a.id])).rows[0];
  assert.equal(await stillRegistered({ query: (s: string, p?: unknown[]) => db.query(s, p) } as never, j as never), true);
  // moved to «no room» (3rd review LOW-2 / 2nd review M3)
  const g2 = await stay(db, c.id);
  const res2 = await patch(g2, { version: 1, action: "move", roomId: null });
  assert.equal(res2.status, 200, JSON.stringify(res2.body));
  assert.deepEqual(await leftRoom(db, g2, c.id), { status: "dirty", clean: 1, job: ["QUEUED"], moves: 1 });
});

test("room move (upgrade): confirming an upgrade of a checked-in guest records the move, leaves the old room dirty and clears its TV", async () => {
  const db = await setup();
  const orders = loadModule("lib/guest-orders.ts");
  const a = await appRoom(db, "620");
  const b = await room(db.query, "621");
  await db.query(`UPDATE rooms SET room_type='suite' WHERE id=$1`, [b.id]);
  await protect(db, a.id);
  const guest = await stay(db, a.id);
  const order = Number((await db.query(`INSERT INTO guest_orders(owner_id,booking_id,kind,room_type,title_el,title_guest,amount_cents,created_at) VALUES($1,$2,'upgrade','suite','Αναβάθμιση','Upgrade',5000,$3) RETURNING id`, [OWNER, guest, Date.now()])).rows[0].id);
  await orders.confirmOrder(OWNER, order, 1);
  assert.equal(Number((await db.query(`SELECT room_id FROM bookings WHERE id=$1`, [guest])).rows[0].room_id), b.id);
  // before the fix: the old room stayed «clean», no clean, no clearing, no move record
  assert.deepEqual(await leftRoom(db, guest, a.id), { status: "dirty", clean: 1, job: ["QUEUED"], moves: 1 });
});

// 5th review 15/12/2026 (LOW-3): a checked-in guest moved / upgraded into a room uses its TV — the check-in TV-privacy rule applies
const previousGuestNotCleared = async (db: DB, roomId: number) => {
  await protect(db, roomId);
  const prev = Number((await db.query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at,checked_out_at,version,adults) VALUES($1,$2,'P',$3,$3,'checked_out',$4,1,0,1,1,$5,1,1) RETURNING id`, [OWNER, `PV-${roomId}`, dayOff(-2), roomId, Date.now() - 3600_000])).rows[0].id);
  await db.query(`INSERT INTO tv_privacy_jobs(owner_id,booking_id,room_id,tv_screen_id,checkout_at_ms,created_at_ms,executor) SELECT $1,$2,$3,id,$4,$4,'tv_agent' FROM tv_screens WHERE room_id=$3`, [OWNER, prev, roomId, Date.now() - 3600_000]);
};
const privacyRule = (db: DB, rule: string) => db.query(`INSERT INTO room_readiness_settings(owner_id,tv_privacy_checkin) VALUES($1,$2) ON CONFLICT (owner_id) DO UPDATE SET tv_privacy_checkin=EXCLUDED.tv_privacy_checkin`, [OWNER, rule]);

test("5th review LOW-3: moving a checked-in guest into a room whose TV still holds the previous guest's data is warned — refused with «block»", async () => {
  const db = await setup();
  const a = await appRoom(db, "630"), b = await appRoom(db, "631");
  await previousGuestNotCleared(db, b.id);
  const guest = await stay(db, a.id);
  await privacyRule(db, "block");
  const refused = await patch(guest, { version: 1, action: "move", roomId: b.id });
  assert.equal(refused.body.error, "TV_PRIVACY_PENDING", JSON.stringify(refused.body)); // before the fix: moved, no check
  assert.equal(Number((await db.query(`SELECT room_id FROM bookings WHERE id=$1`, [guest])).rows[0].room_id), a.id);
  await privacyRule(db, "warn");
  const warned = await patch(guest, { version: 1, action: "move", roomId: b.id });
  assert.equal(warned.status, 200, JSON.stringify(warned.body));
  assert.equal(warned.body.warning, "TV_PRIVACY_PENDING");
  // a confirmed (not yet arrived) booking's move is not a check-in: no check
  const c = await appRoom(db, "632"), d = await appRoom(db, "633");
  await previousGuestNotCleared(db, d.id);
  await privacyRule(db, "block");
  const future = await stay(db, c.id, "confirmed");
  assert.equal((await patch(future, { version: 1, action: "move", roomId: d.id })).status, 200);
});

test("5th review LOW-3: an upgrade of a checked-in guest skips a room whose TV may hold the previous guest's data when the rule is «block»", async () => {
  const db = await setup();
  const orders = loadModule("lib/guest-orders.ts");
  const a = await appRoom(db, "640");
  const b = await room(db.query, "641");
  await db.query(`UPDATE rooms SET room_type='suite' WHERE id=$1`, [b.id]);
  await previousGuestNotCleared(db, b.id);
  await privacyRule(db, "block");
  const guest = await stay(db, a.id);
  const order = Number((await db.query(`INSERT INTO guest_orders(owner_id,booking_id,kind,room_type,title_el,title_guest,amount_cents,created_at) VALUES($1,$2,'upgrade','suite','Αναβάθμιση','Upgrade',5000,$3) RETURNING id`, [OWNER, guest, Date.now()])).rows[0].id);
  // (6th review L1: the error says why — not «no free room»)
  await assert.rejects(() => orders.confirmOrder(OWNER, order, 1), /TV_PRIVACY_PENDING/);
  assert.equal(Number((await db.query(`SELECT room_id FROM bookings WHERE id=$1`, [guest])).rows[0].room_id), a.id, "still in the old room");
  await privacyRule(db, "warn");
  // «warn»: upgraded, and reception is told (answer + PMS notification, also when confirmed from the Approval Center)
  assert.deepEqual(await orders.confirmOrder(OWNER, order, 1), { warning: "TV_PRIVACY_PENDING" });
  assert.equal(Number((await db.query(`SELECT room_id FROM bookings WHERE id=$1`, [guest])).rows[0].room_id), b.id, "«warn»: upgraded");
  assert.equal((await db.query(`SELECT 1 FROM pms_notifications WHERE link='/pms/tv' AND title_el LIKE '%641%εκκαθάριση%'`)).rows.length, 1);
});

test("6th review MED-1: a guest moved back into the room they just left is not warned / blocked about their own data", async () => {
  const db = await setup();
  const a = await appRoom(db, "650"), b = await appRoom(db, "651");
  await protect(db, a.id); await protect(db, b.id);
  await privacyRule(db, "block");
  const guest = await stay(db, a.id);
  const out = await patch(guest, { version: 1, action: "move", roomId: b.id }); // by mistake
  assert.equal(out.status, 200, JSON.stringify(out.body));
  assert.deepEqual((await db.query(`SELECT status FROM tv_privacy_jobs WHERE booking_id=$1 AND room_id=$2`, [guest, a.id])).rows.map((x) => x.status), ["QUEUED"]);
  // straight back: before the fix «TV_PRIVACY_PENDING» (their own move-out clearing is still queued)
  const back = await patch(guest, { version: 2, action: "move", roomId: a.id });
  assert.equal(back.status, 200, JSON.stringify(back.body));
  assert.equal(back.body.warning, undefined);
  // another guest's unproven departure from that room still counts
  const c = await appRoom(db, "652");
  await previousGuestNotCleared(db, c.id);
  const other = await stay(db, b.id);
  assert.equal((await patch(other, { version: 1, action: "move", roomId: c.id })).body.error, "TV_PRIVACY_PENDING");
});

test("6th review L2: staff checking a job nothing ran for settles it (STAFF_CHECK), so it is never left «queued»", () => {
  const route = src("app/api/pms/tv-privacy/route.ts");
  assert.match(route, /status=CASE WHEN status IN \('QUEUED','RETRY_PENDING'\) THEN 'STAFF_CHECK' ELSE status END,\s*finished_at_ms=CASE WHEN status IN \('QUEUED','RETRY_PENDING'\) THEN \$3 ELSE finished_at_ms END/);
});

test("7th review L2: an upgrade whose TV-privacy read fails is not skipped when that room has no TV (rule «block»); a room with a TV still is", async () => {
  const db = await setup();
  const orders = loadModule("lib/guest-orders.ts");
  const failing = (fn: (c: { query: (s: string, p?: unknown[]) => Promise<unknown> }) => Promise<unknown>) => db.tx((c) => fn({ query: async (s: string, p?: unknown[]) => {
    if (/SELECT privacy_clear FROM tv_screens/.test(s)) throw new Error("transient read error");
    return c.query(s, p as never);
  } }));
  harness.db = { ...db, tx: failing as never };
  const a = await appRoom(db, "650");
  const b = await room(db.query, "651");
  await db.query(`UPDATE rooms SET room_type='suite' WHERE id=$1`, [b.id]);
  await db.query(`DELETE FROM tv_screens WHERE room_id=$1`, [b.id]); // the suite has no TV
  await privacyRule(db, "block");
  const guest = await stay(db, a.id);
  const mk = async (g: number) => Number((await db.query(`INSERT INTO guest_orders(owner_id,booking_id,kind,room_type,title_el,title_guest,amount_cents,created_at) VALUES($1,$2,'upgrade','suite','Αναβάθμιση','Upgrade',5000,$3) RETURNING id`, [OWNER, g, Date.now()])).rows[0].id);
  // before the fix: the failed read skipped the room → TV_PRIVACY_PENDING
  const r = await orders.confirmOrder(OWNER, await mk(guest), 1);
  assert.equal(Number((await db.query(`SELECT room_id FROM bookings WHERE id=$1`, [guest])).rows[0].room_id), b.id);
  assert.equal(r.warning, null);
  // a room WITH a TV whose read fails stays skipped under «block» (fail-safe)
  const c = await appRoom(db, "652"), d = await appRoom(db, "653");
  await db.query(`UPDATE rooms SET room_type='villa' WHERE id=$1`, [d.id]);
  const g2 = await stay(db, c.id);
  const o2 = Number((await db.query(`INSERT INTO guest_orders(owner_id,booking_id,kind,room_type,title_el,title_guest,amount_cents,created_at) VALUES($1,$2,'upgrade','villa','Αναβάθμιση','Upgrade',5000,$3) RETURNING id`, [OWNER, g2, Date.now()])).rows[0].id);
  await assert.rejects(() => orders.confirmOrder(OWNER, o2, 1), /TV_PRIVACY_PENDING/);
  harness.db = db;
});

test("9th review LOW-3: a move of a checked-in guest runs the IR A/C stay hook for BOTH rooms (old: off, new: on), as check-out / check-in do", async () => {
  const db = await setup();
  const a = await appRoom(db, "660"), b = await appRoom(db, "661");
  for (const r of [a.id, b.id]) await db.query(`INSERT INTO room_ir(owner_id,room_id,limit_at,limit_count,updated_at) VALUES($1,$2,$3,5,$3)`, [OWNER, r, Date.now()]);
  const guest = await stay(db, a.id);
  const moved = await patch(guest, { version: 1, action: "move", roomId: b.id });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  const lim = async (r: number) => Number((await db.query(`SELECT limit_count FROM room_ir WHERE room_id=$1`, [r])).rows[0].limit_count);
  // the hooks run after the answer (never delay it): wait for them, up to 5 s (11th review: no fixed sleep)
  for (let i = 0; i < 100 && ((await lim(a.id)) !== 0 || (await lim(b.id)) !== 0); i++) await new Promise((r) => setTimeout(r, 50));
  // before the fix: irAutoOnStay ran only on check-in / check-out — both rooms kept the old stay's state
  assert.equal(await lim(a.id), 0, "the room left: a new (empty) stay state");
  assert.equal(await lim(b.id), 0, "the new room: the guest's stay starts");
});

test("16th review LOW 1: moving a guest out of a room another guest is (wrongly) checked in to still expires «Welcome, <name>» there — nothing else of that room is touched", async () => {
  const db = await setup();
  const a = await appRoom(db, "420"), b = await appRoom(db, "421");
  const guest = await stay(db, a.id), other = await stay(db, a.id);
  const now = Date.now();
  const msg = async (bookingId: number | null) => {
    const m = Number((await db.query(`INSERT INTO tv_messages(owner_id,body_json,urgent,created_by,created_at,to_all,booking_id) VALUES($1,'{}',0,$2,$3,0,$4) RETURNING id`, [OWNER, bookingId ? null : 1, now - 60_000, bookingId])).rows[0].id);
    await db.query(`INSERT INTO tv_message_rooms(message_id,owner_id,room_id,expires_at) VALUES($1,$2,$3,$4)`, [m, OWNER, a.id, now + 12 * 3_600_000]);
    return m;
  };
  const mine = await msg(guest), theirs = await msg(other), note = await msg(null);
  const res = await patch(guest, { version: 1, action: "move", roomId: b.id });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const live = async (m: number) => Number((await db.query(`SELECT expires_at FROM tv_message_rooms WHERE message_id=$1`, [m])).rows[0].expires_at) > Date.now();
  assert.equal(await live(mine), false, "before the fix: the moved guest's welcome stayed on the other guest's TV");
  assert.equal(await live(theirs), true);
  assert.equal(await live(note), true);
  assert.equal((await db.query(`SELECT operational_status FROM rooms WHERE id=$1`, [a.id])).rows[0].operational_status, "clean", "the room is not «left»");
});

test("16th/17th review: the paid upgrade (confirmOrder) of a guest out of a room another guest is in expires the moving guest's welcome there only", async () => {
  const db = await setup();
  const orders = loadModule("lib/guest-orders.ts");
  const a = await appRoom(db, "430");
  const b = await room(db.query, "431");
  await db.query(`UPDATE rooms SET room_type='suite' WHERE id=$1`, [b.id]);
  const guest = await stay(db, a.id), other = await stay(db, a.id);
  const now = Date.now();
  const msg = async (bookingId: number) => {
    const m = Number((await db.query(`INSERT INTO tv_messages(owner_id,body_json,urgent,created_at,to_all,booking_id) VALUES($1,'{}',0,$2,0,$3) RETURNING id`, [OWNER, now - 60_000, bookingId])).rows[0].id);
    await db.query(`INSERT INTO tv_message_rooms(message_id,owner_id,room_id,expires_at) VALUES($1,$2,$3,$4)`, [m, OWNER, a.id, now + 12 * 3_600_000]);
    return m;
  };
  const mine = await msg(guest), theirs = await msg(other);
  const order = Number((await db.query(`INSERT INTO guest_orders(owner_id,booking_id,kind,room_type,title_el,title_guest,amount_cents,created_at) VALUES($1,$2,'upgrade','suite','Αναβάθμιση','Upgrade',5000,$3) RETURNING id`, [OWNER, guest, now])).rows[0].id);
  await orders.confirmOrder(OWNER, order, 1);
  assert.equal(Number((await db.query(`SELECT room_id FROM bookings WHERE id=$1`, [guest])).rows[0].room_id), b.id, "moved to the suite");
  const live = async (m: number) => Number((await db.query(`SELECT expires_at FROM tv_message_rooms WHERE message_id=$1`, [m])).rows[0].expires_at) > Date.now();
  assert.equal(await live(mine), false, "before the fix: «Welcome, <name>» stayed on the other guest's TV");
  assert.equal(await live(theirs), true);
});
