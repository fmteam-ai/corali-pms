// Independent review 13/12/2026 of the TV sound / simple page work (6ba849f..762d7ea): one test per fix, through the
// real routes and the real schema (tests/helpers/route-harness.ts, PGlite) wherever a route or the database is involved.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { freshDb, harness, loadRoute, loadModule, owner, post, get, OWNER, type DB } from "./helpers/route-harness.ts";
import { drifted, enrolled, room, cmds, dev } from "./helpers/tv-fixtures.ts";
import * as tv2 from "../scripts/tv2.mjs";
import { limitVolumeCommand, selfCheckVolumes } from "../scripts/tv-command-core.mjs";
import { soundPolicyInput } from "../lib/tv-sound-input.ts";
import { bulkMinimums, bulkResult, keepOrder, policyProblem, quickLockDone, roomStatus, volumeAsk, type SDevice, type SScreen } from "../app/pms/tv/room-status.ts";

const dbs: DB[] = [];
after(async () => { for (const d of dbs) await d.pg.close(); });
async function setup() {
  const db = await freshDb(); dbs.push(db);
  harness.db = db; harness.user = owner(); harness.stepUpCalls.length = 0;
  return db;
}
const sound = () => loadRoute("app/api/pms/tv/sound/route.ts");
const tvRoute = () => loadRoute("app/api/pms/tv/route.ts");
const today = (d = new Date()) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Athens", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
const dayOff = (n: number) => today(new Date(Date.now() + n * 86_400_000));
const nowHHMM = () => new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Athens", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date());
// These tests build bookings from «today» (Athens) and the route works out «today» again on its own. If a run crosses
// midnight in between, the fixtures describe yesterday and a correct route gives a different answer. Only then is the
// failure discarded (skipped and named); any failure on one calendar day is reported as it is.
async function sameDay(t: { skip: (m: string) => void }, body: () => Promise<void>) {
  const day = today();
  try { await body(); } catch (e) {
    if (today() !== day) { t.skip(`the run crossed midnight (Athens) ${day} → ${today()}: the fixtures no longer describe today`); return; }
    throw e;
  }
}
const stay = (db: DB, roomId: number, status: string, checkIn: string, checkOut: string) =>
  db.query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at) VALUES($1,$2,'G',$3,$4,$5,$6,1,0,$7) RETURNING id`, [OWNER, `R-${roomId}-${Math.random()}`, checkIn, checkOut, status, roomId, Date.now()]);
const onTime = (db: DB, t: string) => db.query(`INSERT INTO tv_power_settings(owner_id,settings_json) VALUES($1,$2) ON CONFLICT(owner_id) DO UPDATE SET settings_json=$2`, [OWNER, JSON.stringify({ onTime: t })]);
const policy = (roomIds: number[], p: Record<string, unknown>) => post(sound(), "/api/pms/tv/sound", { action: "policy", roomIds, policy: p });
const appRoom = async (db: DB, code: string, method = "android_agent") => {
  const r = await room(db.query, code);
  await db.query(`UPDATE tv_screens SET app_version=30, volume_percent=40, power_method=$2, screen_seen_at=$3 WHERE id=$1`, [r.screen, method, Date.now()]);
  return r;
};

// ───────────── #2: «in use» = the power automation's rule (desiredPower), for the bulk actions and at delivery ─────────────
test("#2 screenOffEmpty: a confirmed stay covering today and a confirmed arrival today after the switch-on time are «in use»", async (t) => sameDay(t, async () => {
  const db = await setup();
  await onTime(db, "00:00"); // the arrival day counts from 00:00 → an arrival today is already «in use»
  const empty = await appRoom(db, "201"), staying = await appRoom(db, "202"), arriving = await appRoom(db, "203"), tomorrow = await appRoom(db, "204"), inHouse = await appRoom(db, "205");
  await stay(db, staying.id, "confirmed", dayOff(-1), dayOff(2));
  await stay(db, arriving.id, "confirmed", today(), dayOff(3));
  await stay(db, tomorrow.id, "confirmed", dayOff(1), dayOff(3));
  await stay(db, inHouse.id, "checked_in", dayOff(-3), dayOff(-1)); // overstaying: still checked in
  const r = await post(tvRoute(), "/api/pms/tv", { action: "screenOffEmpty", roomIds: [empty.id, staying.id, arriving.id, tomorrow.id, inHouse.id], confirm: true });
  assert.equal(r.body.ok, true);
  const got = Object.fromEntries([empty, staying, arriving, tomorrow, inHouse].map((x) => [x.code, r.body.results[x.id].queued ? "queued" : r.body.results[x.id].error]));
  assert.deepEqual(got, { 201: "queued", 202: "ROOM_OCCUPIED", 203: "ROOM_OCCUPIED", 204: "queued", 205: "ROOM_OCCUPIED" });
  // the queued ones are marked as «for an empty room» (re-checked when the TV collects them)
  assert.deepEqual((await cmds(db, empty.id)).map((c) => [c.command, c.source]), [["SCREEN_OFF", "empty_room"]]);
}));

test("#2 an arrival today BEFORE the switch-on time is still an empty room", async (t) => {
  if (nowHHMM() >= "23:59") return t.skip("the last minute of the day");
  await sameDay(t, async () => {
    const db = await setup();
    await onTime(db, "23:59");
    const arriving = await appRoom(db, "211");
    await stay(db, arriving.id, "confirmed", today(), dayOff(2));
    const r = await post(tvRoute(), "/api/pms/tv", { action: "screenOffEmpty", roomIds: [arriving.id], confirm: true });
    assert.equal(r.body.results[arriving.id].queued, true);
  });
});

test("#2 deliver: a SCREEN_OFF queued for an empty room is not handed out once a guest checked in (FAILED · ROOM_OCCUPIED)", async () => {
  const db = await setup();
  const commands = loadModule("lib/tv-commands.ts");
  const a = await appRoom(db, "221"), b = await appRoom(db, "222");
  const r = await post(tvRoute(), "/api/pms/tv", { action: "screenOffEmpty", roomIds: [a.id, b.id], confirm: true });
  assert.deepEqual([r.body.results[a.id].queued, r.body.results[b.id].queued], [true, true]);
  await db.query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,'IN-221','G',$2,$3,'checked_in',$4,1,0,$5,$5)`, [OWNER, today(), dayOff(2), a.id, Date.now()]);
  const ansA = await commands.agentCheck(OWNER, a.id, { interactive: true, version: 30, admin: true });
  assert.equal(ansA.command, null, "the guest's TV is not switched off");
  assert.deepEqual((await cmds(db, a.id)).map((c) => [c.command, c.status]), [["SCREEN_OFF", "FAILED"]]);
  assert.equal((await db.query(`SELECT error FROM tv_screen_commands WHERE room_id=$1`, [a.id])).rows[0].error, "ROOM_OCCUPIED");
  // the room still empty gets it
  const ansB = await commands.agentCheck(OWNER, b.id, { interactive: true, version: 30, admin: true });
  assert.equal(ansB.command?.command, "SCREEN_OFF");
  // a manual SCREEN_OFF from the room's card (the person chose that room) is not affected
  await commands.queueCommand(OWNER, a.id, "SCREEN_OFF", "manual", 1);
  assert.equal((await commands.agentCheck(OWNER, a.id, { interactive: true, version: 30, admin: true })).command?.command, "SCREEN_OFF");
});

// ───────────── #1: «Ένταση όλων» skips rooms in use, on the server; the confirm and the result line are true ─────────────
test("#1 bulk volume (emptyOnly): rooms in use are skipped by the server; limits clamp; the result line names both", async () => {
  const db = await setup();
  await onTime(db, "00:00");
  const free = await appRoom(db, "231"), limited = await appRoom(db, "232"), guest = await appRoom(db, "233"), arrival = await appRoom(db, "234");
  await stay(db, guest.id, "checked_in", dayOff(-1), dayOff(2));
  await stay(db, arrival.id, "confirmed", today(), dayOff(2));
  assert.equal((await policy([limited.id], { defaultVolume: 20, minVolume: 10, maxVolume: 25, enforceMax: true })).body.ok, true);
  const ids = [free.id, limited.id, guest.id, arrival.id];
  const r = await post(sound(), "/api/pms/tv/sound", { action: "command", roomIds: ids, command: "SET_VOLUME", value: 30, emptyOnly: true });
  assert.equal(r.body.ok, true);
  assert.deepEqual(ids.map((id) => [r.body.results[id].queued, r.body.results[id].value ?? null, r.body.results[id].error ?? null]),
    [[true, 30, null], [true, 25, null], [false, null, "ROOM_OCCUPIED"], [false, null, "ROOM_OCCUPIED"]]);
  assert.equal((await cmds(db, guest.id)).length, 0, "nothing queued for the guest's TV");
  const code = (id: number) => ({ [free.id]: "231", [limited.id]: "232", [guest.id]: "233", [arrival.id]: "234" })[id];
  assert.equal(bulkResult(r.body.results, code, 30).text, "✓ Στάλθηκε σε 2 δωμάτια. Μέσα στα όριά τους: 232 → 25%. Δεν στάλθηκε: 233 (υπάρχει επισκέπτης στο δωμάτιο), 234 (υπάρχει επισκέπτης στο δωμάτιο).");
  // without the flag (a room's own card) a room in use still gets it
  const one = await post(sound(), "/api/pms/tv/sound", { action: "command", roomIds: [guest.id], command: "SET_VOLUME", value: 30 });
  assert.equal(one.body.results[guest.id].queued, true);
  // the confirm says exactly that
  const s = (await get(sound(), "/api/pms/tv/sound")).body;
  assert.equal(volumeAsk(30, ids, s.policies), "Ένταση 30% στις τηλεοράσεις των άδειων δωματίων;\n\nΤα δωμάτια με επισκέπτη (ή με άφιξη σήμερα) δεν αλλάζουν.\n\n3 δωμάτια παίρνουν ακριβώς 30%.\n\n1 δωμάτιο έχει όρια που δεν το επιτρέπουν: παίρνει την πιο κοντινή ένταση μέσα στα όριά του.");
  // and the page sends the flag
  const page = readFileSync("app/pms/tv/room-tv-simple.tsx", "utf8");
  assert.match(page, /command: "SET_VOLUME", value: bulkVol, emptyOnly: true \}/);
  assert.match(page, /volumeAsk\(bulkVol, ids, policies\)/);
});

// ───────────── #8 + #10: the queue path never crosses a limit (DB) ─────────────
test("#8 VOLUME_DOWN / VOLUME_UP become SET_VOLUME that cannot cross the limits; AT_MIN / AT_MAX; the profile's step", async () => {
  const db = await setup();
  const x = await enrolled(db, "241");
  const id = x.r.id, commands = loadModule("lib/tv-commands.ts");
  assert.equal((await policy([id], { defaultVolume: 40, minVolume: 35, maxVolume: 60, enforceMax: true })).body.ok, true);
  const press = async (volume: number, command: string, value?: number) => {
    // the TV ran what was waiting, then sent a fresh report (newer than any command it executed)
    const t = Date.now();
    await db.query(`UPDATE tv_screen_commands SET status='EXECUTED', finished_at=$2 WHERE room_id=$1 AND status IN ('PENDING','DELIVERED')`, [id, t]);
    await db.query(`UPDATE tv_screens SET volume_percent=$2, screen_seen_at=$3 WHERE room_id=$1`, [id, volume, t + 1]);
    const r = await post(sound(), "/api/pms/tv/sound", { action: "command", roomIds: [id], command, value });
    const res = r.body.results[id];
    return res.queued ? `${res.command} ${res.value ?? ""}`.trim() : res.error;
  };
  assert.equal(await press(50, "VOLUME_DOWN"), "SET_VOLUME 43", "a step down (7 %) as an exact volume");
  assert.equal(await press(38, "VOLUME_DOWN"), "SET_VOLUME 35", "near the minimum → exactly the minimum");
  assert.equal(await press(35, "VOLUME_DOWN"), "AT_MIN");
  assert.equal(await press(30, "VOLUME_DOWN"), "AT_MIN", "below it (remote) → not lower");
  assert.equal(await press(50, "VOLUME_UP"), "VOLUME_UP", "far from the maximum → the TV's own step");
  assert.equal(await press(57, "VOLUME_UP"), "SET_VOLUME 60", "less than a step below the maximum → exactly the maximum");
  assert.equal(await press(60, "VOLUME_UP"), "AT_MAX");
  assert.equal(await press(50, "SET_VOLUME", 90), "SET_VOLUME 60");
  assert.equal(await press(50, "SET_VOLUME", 5), "SET_VOLUME 35");
  // what was queued is what the route answered (the queue path applies the same limit)
  const last = (await cmds(db, id)).at(-1)!;
  assert.deepEqual([last.command, last.value], ["SET_VOLUME", 35]);
  // queueCommand itself (any caller): a VOLUME_DOWN at the minimum is not queued
  await db.query(`UPDATE tv_screens SET volume_percent=35 WHERE room_id=$1`, [id]);
  assert.equal(await commands.queueCommand(OWNER, id, "VOLUME_DOWN", "manual", 1), null);
  // the TV model's own step (profile limits.volume.step) instead of the 7 % guess
  const p = await tv2.profileFor(db.c, OWNER, await dev(db, x.tv));
  await db.query(`UPDATE tv_profiles SET limits_json=$2 WHERE id=$1`, [p!.id, JSON.stringify({ volume: { min: 5, max: 60, defaultOn: 20, step: 3 } })]);
  assert.equal(await press(50, "VOLUME_DOWN"), "SET_VOLUME 47");
  assert.equal(await press(56, "VOLUME_UP"), "VOLUME_UP", "56 + 3 ≤ 60: the TV's own step");
  assert.equal(await press(58, "VOLUME_UP"), "SET_VOLUME 60", "58 + 3 > 60: exactly the maximum");
});

test("#8 pure: never crosses a limit for any volume and step", () => {
  const p = { defaultVolume: 30, minVolume: 20, maxVolume: 50, enforceMax: true };
  for (let cur = 0; cur <= 100; cur++) for (const step of [1, 3, 7, 12]) {
    const d = limitVolumeCommand(p, "VOLUME_DOWN", null, cur, step);
    if (!d.skip && d.command === "SET_VOLUME") assert.ok(d.value! >= 20 && d.value! < Math.max(cur, 21), `down ${cur}/${step} → ${d.value}`);
    if (!d.skip) assert.equal(d.command, "SET_VOLUME", "with a minimum and a known volume a step down is always exact");
    const u = limitVolumeCommand(p, "VOLUME_UP", null, cur, step);
    if (!u.skip && u.command === "SET_VOLUME") assert.equal(u.value, 50);
    if (!u.skip && u.command === "VOLUME_UP") assert.ok(cur + step <= 50, `up ${cur}/${step} stays a step only when it cannot pass 50`);
  }
});

// ───────────── #7: the self-check's volume steps when the TV is outside its limits ─────────────
test("#7 self-check: a TV found above its maximum is still checked — from the volume inside the limits, back = that volume", async () => {
  assert.deepEqual(selfCheckVolumes(80, { minVolume: 10, maxVolume: 30, enforceMax: true }), [20, 30]);
  assert.deepEqual(selfCheckVolumes(5, { minVolume: 10, maxVolume: 30, enforceMax: true }), [20, 10]);
  assert.equal(selfCheckVolumes(30, { minVolume: 30, maxVolume: 30, enforceMax: true }), null);
  const db = await setup();
  const x = await drifted(db, "251");
  await db.query(`UPDATE tv_screens SET volume_percent=80 WHERE room_id=$1`, [x.r.id]);
  assert.equal((await policy([x.r.id], { defaultVolume: 20, minVolume: 10, maxVolume: 30, enforceMax: true })).body.ok, true);
  const started = await db.tx((c) => tv2.selfCheckTick(c, { owner: OWNER, deviceId: x.tv.deviceId, now: Date.now() }));
  assert.ok(started.started, "self-check started");
  const steps = (await cmds(db, x.r.id)).filter((c) => c.source === "selfcheck" && c.command === "SET_VOLUME").map((c) => c.value);
  assert.deepEqual(steps, [20, 30], "the volume is checked (it used to be dropped silently)");
});

// ───────────── #3 / #4: the API stays strict, the editors keep the order; one switch for both limits ─────────────
test("#3/#4 API: a minimum without a maximum and a wrong order are refused (INVALID_INPUT); the editors never send either", async () => {
  await setup();
  const r = await room(harness.db!.query, "261");
  const refused = await policy([r.id], { defaultVolume: 20, minVolume: 10, maxVolume: null, enforceMax: true });
  assert.deepEqual([refused.status, refused.body.error], [400, "INVALID_INPUT"]);
  assert.equal((await policy([r.id], { defaultVolume: 20, minVolume: 30, maxVolume: 60, enforceMax: true })).body.error, "INVALID_INPUT");
  assert.equal((await policy([r.id], { defaultVolume: 20, minVolume: 10, maxVolume: 60, enforceMax: false })).body.ok, true, "limits stored, switched off");
  // policyProblem (the editors' check before saving) agrees with the API on every combination
  const vals = [null, 0, 10, 20, 50, 100];
  for (const d of vals) for (const lo of vals) for (const hi of vals) {
    const p = { defaultVolume: d, minVolume: lo, maxVolume: hi, enforceMax: true };
    assert.equal(policyProblem(p) === null, soundPolicyInput.safeParse(p).success, JSON.stringify(p));
  }
  // keepOrder: whatever is edited, the result is accepted
  for (const d of vals) for (const lo of vals) for (const hi of vals) for (const k of ["defaultVolume", "minVolume", "maxVolume"] as const) {
    const start = keepOrder({ defaultVolume: 20, minVolume: hi === null ? null : 10, maxVolume: hi === null ? null : 60, enforceMax: true }, "defaultVolume");
    const next = keepOrder({ ...start, [k]: k === "defaultVolume" ? d : k === "minVolume" ? lo : hi }, k);
    if (next.minVolume !== null && next.maxVolume === null) continue; // «min needs max» is said in words, not changed
    assert.equal(policyProblem(next), null, `${k}: ${JSON.stringify(next)}`);
  }
});

test("#3/#4/#5/#10 sound-manager: plain texts for the route's codes (EL + EN), ordered editors, a minimum per room", () => {
  const src = readFileSync("app/pms/tv/sound-manager.tsx", "utf8");
  const block = (name: string) => src.slice(src.indexOf(`const ${name}`), src.indexOf("\n};", src.indexOf(`const ${name}`)));
  const el = new Set([...block("EL").matchAll(/\b([A-Za-z_]+):\s*"/g)].map((m) => m[1])), en = new Set([...block("EN: typeof EL").matchAll(/\b([A-Za-z_]+):\s*"/g)].map((m) => m[1]));
  // every code the sound route (and the volume limit) can return → a text in both languages
  const route = readFileSync("app/api/pms/tv/sound/route.ts", "utf8") + readFileSync("scripts/tv-command-core.mjs", "utf8").slice(readFileSync("scripts/tv-command-core.mjs", "utf8").indexOf("export function limitVolumeCommand"), readFileSync("scripts/tv-command-core.mjs", "utf8").indexOf("export function selfCheckVolumes"));
  const codes = new Set([...route.matchAll(/(?:error|skip):\s*"([A-Z][A-Z0-9_]+)"/g)].map((m) => m[1]));
  for (const c of ["UNAUTHENTICATED", "FORBIDDEN", "MIN_NEEDS_MAX"]) codes.add(c);
  for (const c of ["AT_MIN", "AT_MAX", "INVALID_INPUT"]) assert.ok(codes.has(c), c);
  for (const c of codes) { assert.ok(el.has(c), `EL.${c}`); assert.ok(en.has(c), `EN.${c}`); }
  // the error is shown in words, never as the raw code
  assert.match(src, /setMsg\(`\$\{T\.failed\}\$\{d\.error \? ` \$\{tx\(String\(d\.error\)\)\}` : ""\}`\)/);
  assert.match(src, /const problem = policyProblem\(\{ \.\.\.p, minVolume \}\);/);
  // both per-room editors (room screen + table) have the minimum, and every field keeps the order
  assert.equal((src.match(/\{T\.min\} \{pctInput\(p\.minVolume \?\? null, \(n\) => setEdit\(\{ \.\.\.edit, \[s\.room_id\]: keepOrder\(\{ \.\.\.p, minVolume: n \}, "minVolume"\) \}\)/g) ?? []).length, 2);
  assert.equal((src.match(/keepOrder\(/g) ?? []).length, 9);
  assert.match(src, /enforce: "Να ισχύουν τα όρια \(ελάχιστη \/ μέγιστη\)"/);
});

test("#4 simple page panel: one switch for both limits; off → min / max not editable, «χωρίς όρια»; the text says what applies", () => {
  const src = readFileSync("app/pms/tv/room-tv-simple.tsx", "utf8");
  assert.ok(src.includes("Να ισχύουν τα όρια (ελάχιστη / μέγιστη)"));
  assert.ok(!src.includes("Να μην ξεπερνά τη μέγιστη"));
  assert.match(src, /const off = busy \|\| \(k !== "defaultVolume" && !v\.enforceMax\);/);
  assert.match(src, /!v\.enforceMax \? "χωρίς όρια" : help/);
  assert.ok(!src.includes("Η ελάχιστη ισχύει για τα κουμπιά εδώ."), "the old text claimed the minimum always applies");
});

// ───────────── #6 / #9: status of rooms not run by the app; the quick lock while the status asks for it ─────────────
const scr = (x: Partial<SScreen> = {}): SScreen => ({ room_id: 1, room_code: "101", active: 1, screen_seen_at: Date.now(), screen_interactive: 1, app_version: 30, volume_percent: 20, volume_muted: 0, menu_lock_state: "LOCKED", lock_security_state: "PROTECTED", power_method: "manual", ...x } as SScreen);
const devWith = (states: Record<string, string>): SDevice => ({ deviceId: "d", status: "ACTIVE", room: "101", model: "m", firmware: "f", app: 30, caps: Object.entries(states).map(([name, state]) => ({ name, state, reason: state === "SUPPORTED_VERIFIED" ? "PASS" : "επαληθευμένο μόνο σε άλλο firmware", reported: true, mechanism: "x" })), allow: {}, trials: [], trialCaps: [], firmwareChange: null, selfCheck: null, profile: null } as unknown as SDevice);

test("#6 a room on another power method never waits for the screen test (not stuck in «Χρειάζονται προσοχή»)", () => {
  const d = devWith({ volume_control: "SUPPORTED_VERIFIED", language: "SUPPORTED_VERIFIED", settings_lock: "SUPPORTED_VERIFIED", standby: "SUPPORTED_UNVERIFIED", wake: "SUPPORTED_UNVERIFIED" });
  const base = { d, now: Date.now(), isOwner: true, canAdmin: true, canLock: true, relockAt: null };
  assert.equal(roomStatus({ ...base, s: scr({ power_method: "manual" }) }).tone, "ok");
  assert.equal(roomStatus({ ...base, s: scr({ power_method: "android_agent" }) }).action?.kind, "wizard", "run by the app: the screen test is still asked");
});

test("#9 the row's quick 🔒 stays enabled while the status asks for a lock (LOCKED + SECURITY_DEGRADED)", () => {
  const d = devWith({ volume_control: "SUPPORTED_VERIFIED", language: "SUPPORTED_VERIFIED", settings_lock: "SUPPORTED_VERIFIED" });
  const base = { d, now: Date.now(), isOwner: true, canAdmin: true, canLock: true, relockAt: null };
  const degraded = scr({ menu_lock_state: "LOCKED", lock_security_state: "SECURITY_DEGRADED" });
  const st = roomStatus({ ...base, s: degraded });
  assert.equal(st.action?.kind, "lock");
  assert.equal(quickLockDone(degraded, st), false);
  const fine = scr();
  assert.equal(quickLockDone(fine, roomStatus({ ...base, s: fine })), true);
  assert.match(readFileSync("app/pms/tv/room-tv-simple.tsx", "utf8"), /lock: true, confirm: true \}\), quickLockDone\(s, st\)\)\}/);
});

// ───────────── #10: e2e on a clean checkout; manifest table count ─────────────
test("#10 / N4 test:e2e: playwright is a pinned devDependency; without a browser it fails unless E2E_OPTIONAL=1", () => {
  const pkg = JSON.parse(readFileSync("package.json", "utf8"));
  assert.match(pkg.devDependencies.playwright, /^\d+\.\d+\.\d+$/, "pinned");
  assert.match(readFileSync("pnpm-lock.yaml", "utf8"), new RegExp(`playwright@${pkg.devDependencies.playwright.replace(/\./g, "\\.")}:`));
  const e2e = readFileSync("tests/e2e/tv-page.e2e.mjs", "utf8");
  // N4: no browser → FAIL by default; a SKIP (exit 0) only with E2E_OPTIONAL=1
  assert.match(e2e, /process\.env\.E2E_OPTIONAL === "1"/);
  assert.match(e2e, /process\.exit\(optional \? 0 : 1\)/);
  assert.doesNotMatch(e2e, /E2E_REQUIRED/);
  assert.ok(!/execSync\([^)]*playwright install/.test(e2e), "never installs a browser itself");
});

test("#10 manifest: 245 tables in the schema file, 246 in the database (+ migration_runs) — both stated, as QA F01 counts", () => {
  const schema = readFileSync("server/postgres-schema.sql", "utf8");
  assert.match(readFileSync("scripts/migrate-core.mjs", "utf8"), /CREATE TABLE IF NOT EXISTS migration_runs/);
  assert.doesNotMatch(schema, /CREATE TABLE IF NOT EXISTS migration_runs/);
  const m = readFileSync("docs/commercial-2027/16-RELEASE-MANIFEST.md", "utf8");
  assert.match(m, /schema 245 πίνακες OK \(`server\/postgres-schema\.sql`· στη βάση 246 = \+ `migration_runs`/);
  // the current QA report (regenerated by every package) counts the schema's tables + migration_runs in the database —
  // derived from the schema, not a fixed number, so a release that adds tables does not break this check
  const inDb = (schema.match(/CREATE TABLE IF NOT EXISTS /g) ?? []).length + 1;
  assert.match(readFileSync("docs/qa/QA-REPORT-v207.md", "utf8"), new RegExp(`${inDb} πίνακες`));
});


// ───────────── re-verification N1–N4 ─────────────
test("N1 every volume control of the card also follows the SET_VOLUME the server may turn it into", () => {
  const src = readFileSync("app/pms/tv/room-tv-simple.tsx", "utf8");
  for (const c of ["VOLUME_UP", "VOLUME_DOWN"]) {
    const calls = [...src.matchAll(new RegExp(`command\\(s\\.room_id, (\\[[^\\]]*\\]), "/api/pms/tv/sound", \\{ action: "command", roomIds: \\[s\\.room_id\\], command: "${c}"`, "g"))];
    assert.equal(calls.length, 1, c);
    assert.deepEqual(JSON.parse(calls[0][1]), [c, "SET_VOLUME"], `${c} waits for ${c} or SET_VOLUME`);
  }
  // the browser test clicks «+ Ένταση» near the maximum with the route's real answer (SET_VOLUME) → «✓ Έγινε»
  assert.match(readFileSync("tests/e2e/tv-page.e2e.mjs", "utf8"), /await scenarioVolumeUpAtMax\(browser, bundled\)/);
});

test("N2 two quick «−» presses near the minimum are two steps (the second steps from the first, not from the old report)", async () => {
  const db = await setup();
  const x = await enrolled(db, "251");
  const id = x.r.id;
  assert.equal((await policy([id], { defaultVolume: 30, minVolume: 10, maxVolume: 60, enforceMax: true })).body.ok, true);
  await db.query(`UPDATE tv_screens SET volume_percent=40, screen_seen_at=$2 WHERE room_id=$1`, [id, Date.now() - 1000]);
  const down = async () => {
    const r = await post(sound(), "/api/pms/tv/sound", { action: "command", roomIds: [id], command: "VOLUME_DOWN" });
    const res = r.body.results[id];
    return res.queued ? `${res.command} ${res.value}` : res.error;
  };
  assert.equal(await down(), "SET_VOLUME 33");
  assert.equal(await down(), "SET_VOLUME 26", "from the waiting 33, not again from the reported 40");
  assert.equal(await down(), "SET_VOLUME 19");
  assert.equal(await down(), "SET_VOLUME 12");
  assert.equal(await down(), "SET_VOLUME 10", "never below the minimum");
  assert.equal(await down(), "AT_MIN");
  // only the newest waits (the older are superseded), and it is the last step
  const waiting = (await cmds(db, id)).filter((c) => c.status === "PENDING");
  assert.deepEqual(waiting.map((c) => [c.command, c.value]), [["SET_VOLUME", 10]]);
  const commands = loadModule("lib/tv-commands.ts");
  // re-verification 13/12: the TV collected the waiting 10 (DELIVERED) and its check refreshed screen_seen_at with
  // the volume from BEFORE it ran — the delivered value still counts (no lost step)
  const t0 = Date.now() + 5;
  await db.query(`UPDATE tv_screen_commands SET status='DELIVERED', delivered_at=$2 WHERE room_id=$1 AND status='PENDING'`, [id, t0]);
  await db.query(`UPDATE tv_screens SET volume_percent=40, screen_seen_at=$2 WHERE room_id=$1`, [id, t0]);
  assert.equal(await commands.expectedVolume(OWNER, id), 10, "a delivered SET_VOLUME is the expected volume");
  // executed, then a newer report from the TV (the guest used the remote): the report wins
  await db.query(`UPDATE tv_screen_commands SET status='EXECUTED', result_volume=10, finished_at=$2 WHERE room_id=$1 AND status='DELIVERED'`, [id, t0 + 1]);
  assert.equal(await commands.expectedVolume(OWNER, id), 10, "executed and newer than the last report");
  await db.query(`UPDATE tv_screens SET volume_percent=50, screen_seen_at=$2 WHERE room_id=$1`, [id, t0 + 10]);
  assert.equal(await commands.expectedVolume(OWNER, id), 50, "a newer report wins over an executed command");
  assert.equal(await down(), "SET_VOLUME 43");
  await db.query(`UPDATE tv_screen_commands SET status='FAILED' WHERE room_id=$1 AND status='PENDING'`, [id]);
  assert.equal(await commands.expectedVolume(OWNER, id), 50, "a failed command does not count");
});

test("N3 technician bulk policy: «χωρίς ελάχιστη» and limits switched off clear the minimums (never refused), named in the confirm", async () => {
  const cur = { 1: { minVolume: 10 }, 2: { minVolume: null }, 3: { minVolume: 15 } };
  const p = { defaultVolume: 20, minVolume: null, maxVolume: 50, enforceMax: true };
  // empty = each keeps its own
  let plan = bulkMinimums(p, false, [1, 2, 3], cur);
  assert.deepEqual([...plan.groups], [[10, [1]], [null, [2]], [15, [3]]]);
  assert.deepEqual(plan.cleared, []);
  // «χωρίς ελάχιστη»: none for anyone; the rooms that had one are named
  plan = bulkMinimums(p, true, [1, 2, 3], cur);
  assert.deepEqual([...plan.groups], [[null, [1, 2, 3]]]);
  assert.deepEqual(plan.cleared, [1, 3]);
  // limits off, even with no maximum: cleared, and what the API accepts (no MIN_NEEDS_MAX refusal)
  const off = { defaultVolume: 20, minVolume: 12, maxVolume: null, enforceMax: false };
  plan = bulkMinimums(off, false, [1, 2, 3], cur);
  assert.deepEqual([...plan.groups], [[null, [1, 2, 3]]]);
  assert.deepEqual(plan.cleared, [1, 3]);
  for (const [minVolume] of plan.groups) assert.equal(policyProblem({ ...off, minVolume }), null);
  // a typed minimum, lowered to the new start
  plan = bulkMinimums({ ...p, minVolume: 25 }, false, [1, 2], cur);
  assert.deepEqual([...plan.groups], [[20, [1, 2]]]);
  // the API side (DB): the saves sound-manager sends for «limits off» clear the stored minimums
  const db = await setup();
  const a = await appRoom(db, "261"), b = await appRoom(db, "262");
  assert.equal((await policy([a.id, b.id], { defaultVolume: 20, minVolume: 10, maxVolume: 50, enforceMax: true })).body.ok, true);
  const r = await policy([a.id, b.id], { defaultVolume: 20, minVolume: null, maxVolume: null, enforceMax: false });
  assert.equal(r.body.ok, true, JSON.stringify(r.body));
  assert.deepEqual([r.body.policies[a.id].minVolume, r.body.policies[b.id].minVolume], [null, null]);
  // the UI: the choice, the plan used by the bulk save, the confirm naming the cleared rooms (EL + EN)
  const src = readFileSync("app/pms/tv/sound-manager.tsx", "utf8");
  assert.match(src, /bulkMinimums\(p, bulkNoMin, roomIds, data\?\.policies \?\? \{\}\)/);
  assert.match(src, /checked=\{bulkNoMin \|\| !bulkPolicy\.enforceMax\}.*\/> \{T\.noMin\}/);
  assert.match(src, /if \(plan\.cleared\.length\) lines\.push\(T\.minCleared/);
  assert.match(src, /if \(!p\.enforceMax\) lines\.push\(T\.limitsOffNote\)/);
  assert.match(src, /if \(!window\.confirm\(lines\.join/);
  assert.match(src, /noMin: "χωρίς ελάχιστη"/);
  assert.match(src, /minCleared: "Η ελάχιστη ένταση καταργείται σε \{n\} δωμάτια: \{r\}\."/);
  assert.match(src, /minCleared: "The minimum volume is removed in \{n\} rooms: \{r\}\."/);
});
