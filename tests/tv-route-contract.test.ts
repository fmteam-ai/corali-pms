// Route ↔ UI contract of the simple Corali TV page (owner 13/12/2026: «τέτοια λάθη δεν είναι αποδεκτά»). The bug: the
// confirm_selfcheck / start_trials / confirm_tests answers lacked `results`, the card read r.results and showed «0 από 0»;
// each side's unit tests passed, nothing ran the route and the UI's reads together.
//
// Here every route the page calls runs for real (the exported GET / POST, a real Request, PGlite with the real schema,
// only auth / step-up / env stubbed — tests/helpers/route-harness.ts), and its answer must carry every field the UI
// reads (tests/helpers/tv-ui-contract.ts). A static guard fails when a UI file reads a field the contract does not list,
// or calls a route / action the contract does not cover. The answers also keep tests/fixtures/tv-contract/*.json (used
// by the browser smoke test, npm run test:e2e) in step: same fields, same types. UPDATE_TV_FIXTURES=1 rewrites them.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { freshDb, harness, loadRoute, owner, post, get, OWNER, type DB, type TestUser } from "./helpers/route-harness.ts";
import { drifted, verifiedTv, checkoutJob, selfCheckPassed, screenExecuted, room } from "./helpers/tv-fixtures.ts";
import { SHORT, ACTION_ERR } from "../app/pms/tv/room-status.ts";
const hasText = (code: string) => code in SHORT || code in ACTION_ERR;
import { REGIONS, SITES, TYPES, UI_ERROR_CODES, type SiteKey } from "./helpers/tv-ui-contract.ts";

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const dbs: DB[] = [];
after(async () => { for (const d of dbs) await d.pg.close(); });
async function setup(user: TestUser = owner()) {
  const db = await freshDb(); dbs.push(db);
  harness.db = db; harness.user = user; harness.stepUpCalls.length = 0;
  return db;
}
const routes = {
  profiles: () => loadRoute("app/api/pms/tv-profiles/route.ts"),
  devices: () => loadRoute("app/api/pms/tv-devices/route.ts"),
  sound: () => loadRoute("app/api/pms/tv/sound/route.ts"),
  privacy: () => loadRoute("app/api/pms/tv-privacy/route.ts"),
  tv: () => loadRoute("app/api/pms/tv/route.ts"),
};
const STEP = { password: "correct horse", code: "123456" };
const guest = (db: DB, roomId: number) => db.query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,$2,'G','2026-12-01','2026-12-05','checked_in',$3,1,0,$4,$4) RETURNING id`, [OWNER, `G-${roomId}-${Math.random()}`, roomId, Date.now()]);
const later = () => new Promise((r) => setTimeout(r, 5));

// ───────────────────────────── the contract walker ─────────────────────────────
type Step = { key: string } | { arr: true } | { map: true };
function parsePath(path: string): { steps: Step[]; optional: boolean } {
  const optional = path.endsWith("?");
  const steps: Step[] = [];
  for (const part of (optional ? path.slice(0, -1) : path).split(".")) {
    const m = /^(\w+)((?:\[\]|\{\})*)$/.exec(part);
    if (!m) throw new Error(`bad contract path ${path}`);
    steps.push({ key: m[1] });
    for (const t of m[2].match(/\[\]|\{\}/g) ?? []) steps.push(t === "[]" ? { arr: true } : { map: true });
  }
  return { steps, optional };
}
/** Every container on the path has the leaf key (null values allowed); `seen` counts the leaves found. */
function walk(v: unknown, steps: Step[], where: string, errors: string[], leaves: unknown[], optional: boolean) {
  if (!steps.length) { leaves.push(v); return; }
  const [s, ...rest] = steps;
  if (v === null || v === undefined) return; // a nullable object (selfCheck: null) — checked where it is not null
  if ("key" in s) {
    if (typeof v !== "object" || Array.isArray(v)) { errors.push(`${where}: expected an object, got ${Array.isArray(v) ? "array" : typeof v}`); return; }
    if (!(s.key in (v as object))) { if (!(optional && !rest.some((x) => "key" in x))) errors.push(`${where}.${s.key} is missing`); return; }
    walk((v as Record<string, unknown>)[s.key], rest, `${where}.${s.key}`, errors, leaves, optional);
  } else if ("arr" in s) {
    if (!Array.isArray(v)) { errors.push(`${where}: expected an array, got ${typeof v}`); return; }
    v.forEach((x, i) => walk(x, rest, `${where}[${i}]`, errors, leaves, optional));
  } else {
    if (typeof v !== "object" || Array.isArray(v)) { errors.push(`${where}: expected a map, got ${typeof v}`); return; }
    for (const [k, x] of Object.entries(v as object)) walk(x, rest, `${where}{${k}}`, errors, leaves, optional);
  }
}
function leavesOf(body: unknown, path: string) {
  const { steps, optional } = parsePath(path); const errors: string[] = []; const leaves: unknown[] = [];
  walk(body, steps, "$", errors, leaves, optional);
  return { errors, leaves };
}
/** The answer carries every field the UI reads for this site (ok or fail variant). */
function assertContract(site: SiteKey, res: { status: number; body: Any }, variant: "ok" | "fail") {
  const def = SITES[site];
  assert.equal(typeof res.body, "object", `${site}: a JSON object`);
  if (variant === "ok") assert.equal(res.body.ok, true, `${site}: ok (got ${res.status} ${JSON.stringify(res.body).slice(0, 200)})`);
  else { assert.equal(res.body.ok, false, `${site}: refused`); assert.equal(typeof res.body.error, "string", `${site}: error code`); }
  const absentOptional = def[variant].filter((p) => p.endsWith("?") && leavesOf(res.body, p).leaves.length === 0).map(norm);
  for (const path of def[variant]) {
    const { optional } = parsePath(path);
    // below an optional parent the answer does not have (a device-wide refusal carries no `results`)
    if (absentOptional.some((q) => path !== `${q}?` && /^[[{.]/.test(path.slice(q.length)) && path.startsWith(q))) continue;
    const { errors, leaves } = leavesOf(res.body, path);
    assert.deepEqual(errors, [], `${site} (${variant}): ${path}\n${JSON.stringify(res.body).slice(0, 600)}`);
    if (!optional) assert.ok(leaves.length > 0, `${site} (${variant}): ${path} never present — the scenario must produce it (no empty array / null parent)`);
  }
}
const norm = (p: string) => p.replace(/\?$/, "");
const typeOf = (v: unknown) => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v);
/** Fixtures for the browser smoke test: written on UPDATE_TV_FIXTURES=1, else checked — same contract fields and types. */
function fixture(site: SiteKey, body: unknown, variant: "ok" | "fail" = "ok") {
  const dir = "tests/fixtures/tv-contract", file = `${dir}/${site}${variant === "fail" ? ".fail" : ""}.json`;
  if (process.env.UPDATE_TV_FIXTURES === "1" || !existsSync(file)) { mkdirSync(dir, { recursive: true }); writeFileSync(file, `${JSON.stringify(body, null, 1)}\n`); return; }
  const fx = JSON.parse(readFileSync(file, "utf8"));
  for (const path of SITES[site][variant]) {
    const a = leavesOf(body, path), b = leavesOf(fx, path);
    assert.deepEqual(b.errors, [], `${file}: ${path} (UPDATE_TV_FIXTURES=1 npm test to refresh)`);
    const ta = new Set(a.leaves.map(typeOf).filter((t) => t !== "null")), tb = new Set(b.leaves.map(typeOf).filter((t) => t !== "null"));
    for (const t of tb) assert.ok(ta.size === 0 || ta.has(t), `${file}: ${path} is ${t} in the fixture, ${[...ta].join("/")} from the route (UPDATE_TV_FIXTURES=1 npm test)`);
  }
}

// ───────────────────────────── GET: what the room cards load ─────────────────────────────
test("contract: GET sound / tv-devices / tv-privacy carry every field the room card and the wizard read", async () => {
  const db = await setup();
  const x = await drifted(db);
  await selfCheckPassed(db, x);
  // a saved policy (the «⚙ Ένταση» panel reads policies[roomId]) and a finished check-out cleaning (the card's «Ελέγχθηκε»)
  assert.equal((await post(routes.sound(), "/api/pms/tv/sound", { action: "policy", roomIds: [x.r.id], policy: { defaultVolume: 20, minVolume: 10, maxVolume: 60, enforceMax: true } })).body.ok, true);
  const job = await checkoutJob(db, x.r.id, x.r.screen);
  const s = await get(routes.sound(), "/api/pms/tv/sound");
  assertContract("sound.GET", s, "ok");
  assert.equal(s.body.policies[x.r.id].minVolume, 10, "the policy's minimum reaches the page");
  assert.equal(s.body.screens[0].power_method, "manual", "the room's power method (screen on/off only with android_agent)");
  assert.ok(Array.isArray(s.body.history[x.r.id]), "history keyed by the room id the card looks up");
  const d = await get(routes.devices(), "/api/pms/tv-devices");
  assertContract("devices.GET", d, "ok");
  const dev = d.body.devices.find((v: Any) => v.deviceId === x.tv.deviceId);
  assert.equal(dev.room, s.body.screens[0].room_code, "the card pairs device ↔ screen by room code");
  assert.deepEqual([dev.selfCheck.status, dev.selfCheck.confirmed, [...dev.selfCheck.passed].sort()], ["PASSED", false, ["language", "settings_lock", "volume_control"]]);
  assert.equal(typeof dev.allow.MENU_LOCK, "boolean", "allow: the server's own command gate per button");
  // a guest account the TV reported (the cleaning guide reads rooms[].accounts[].tag / cls)
  const inst = String((await db.query(`SELECT install_id FROM tv_screens WHERE id=$1`, [x.r.screen])).rows[0].install_id);
  await db.query(`INSERT INTO tv_account_registry(owner_id,install_id,acct,class,first_seen_ms,last_seen_ms) SELECT owner_id,$2,'00000000000000aa','UNKNOWN',$3,$3 FROM tv_screens WHERE id=$1`, [x.r.screen, inst, Date.now()]);
  const p = await get(routes.privacy(), "/api/pms/tv-privacy");
  assertContract("privacy.GET", p, "ok");
  assert.deepEqual(p.body.rooms.find((r: Any) => r.room_id === x.r.id).accounts.map((a: Any) => [a.tag, a.cls]), [["00000000000000aa", "UNKNOWN"]]);
  assert.deepEqual(p.body.jobs.map((j: Any) => [j.id, j.room_id, j.staff_checked_at_ms]), [[job, x.r.id, null]]);
  fixture("sound.GET", s.body); fixture("devices.GET", d.body); fixture("privacy.GET", p.body);
  // «Ελέγχθηκε» on the cleaning: ok once, then refused (nothing left to check)
  const rv = await post(routes.privacy(), "/api/pms/tv-privacy", { action: "review", jobId: job });
  assertContract("privacy.review", rv, "ok");
  const rv2 = await post(routes.privacy(), "/api/pms/tv-privacy", { action: "review", jobId: job });
  assertContract("privacy.review", rv2, "fail");
  assert.ok(hasText(rv2.body.error), `${rv2.body.error} has its own text`);
});

// ───────────────────────────── the cleaning guide: classify an account, «Καθαρισμός τώρα», «Ναι, όλα σωστά» ─────────────────────────────
test("contract: the cleaning guide's calls — classifyAccount ok / refused, start / confirm cleanup trial refused with the codes the guide branches on", async () => {
  const db = await setup();
  const x = await drifted(db);
  const inst = String((await db.query(`SELECT install_id FROM tv_screens WHERE id=$1`, [x.r.screen])).rows[0].install_id);
  await db.query(`INSERT INTO tv_account_registry(owner_id,install_id,acct,class,first_seen_ms,last_seen_ms) SELECT owner_id,$2,'00000000000000bb','UNKNOWN',$3,$3 FROM tv_screens WHERE id=$1`, [x.r.screen, inst, Date.now()]);
  const privacy = routes.privacy(), profiles = routes.profiles();
  const cls = await post(privacy, "/api/pms/tv-privacy", { action: "classifyAccount", roomId: x.r.id, tag: "00000000000000bb", cls: "GUEST", stepUp: STEP });
  assertContract("privacy.classifyAccount", cls, "ok");
  assert.equal((await db.query(`SELECT class FROM tv_account_registry WHERE acct='00000000000000bb'`)).rows[0].class, "GUEST");
  const none = await post(privacy, "/api/pms/tv-privacy", { action: "classifyAccount", roomId: x.r.id, tag: "00000000000000cc", cls: "HOTEL", stepUp: STEP });
  assertContract("privacy.classifyAccount", none, "fail");
  const noStep = await post(privacy, "/api/pms/tv-privacy", { action: "classifyAccount", roomId: x.r.id, tag: "00000000000000bb", cls: "HOTEL" });
  assertContract("privacy.classifyAccount", noStep, "fail");
  // no check-out waiting → «Καθαρισμός τώρα» is refused (NO_JOB or an earlier gate), «Ναι, όλα σωστά» has no result to approve
  const st = await post(profiles, "/api/pms/tv-profiles", { action: "start_cleanup_trial", roomId: x.r.id, stepUp: STEP });
  assertContract("profiles.start_cleanup_trial", st, "fail");
  assert.ok(hasText(st.body.error), `${st.body.error} has its own text`);
  const cf = await post(profiles, "/api/pms/tv-profiles", { action: "confirm_cleanup_trial", roomId: x.r.id, stepUp: STEP });
  assertContract("profiles.confirm_cleanup_trial", cf, "fail");
  assert.ok(hasText(cf.body.error), `${cf.body.error} has its own text`);
});

// ───────────────────────────── the power method: screen on/off only with «Εφαρμογή Corali TV» ─────────────────────────────
test("allow: SCREEN_ON / SCREEN_OFF follow the room's power method (manual → false, android_agent → true)", async () => {
  const db = await setup();
  const x = await verifiedTv(db);
  const devices = routes.devices();
  const dev = async () => (await get(devices, "/api/pms/tv-devices")).body.devices.find((v: Any) => v.deviceId === x.tv.deviceId);
  const a = await dev();
  assert.deepEqual([a.allow.SCREEN_OFF, a.allow.SCREEN_ON, a.allow.MENU_LOCK], [false, false, true], "manual: the server itself refuses screen commands (NOT_ANDROID_AGENT)");
  await db.query(`UPDATE tv_screens SET power_method='android_agent' WHERE id=$1`, [x.r.screen]);
  const b = await dev();
  assert.deepEqual([b.allow.SCREEN_OFF, b.allow.SCREEN_ON], [true, true]);
});

// ───────────────────────────── tv-profiles: confirm_selfcheck (the bug) ─────────────────────────────
test("contract: confirm_selfcheck answers with the per-capability results — the card shows «3 από 3», not «0 από 0»", async () => {
  const db = await setup();
  const x = await drifted(db);
  await selfCheckPassed(db, x);
  const r = await post(routes.profiles(), "/api/pms/tv-profiles", { action: "confirm_selfcheck", deviceId: x.tv.deviceId, stepUp: STEP });
  assertContract("profiles.confirm_selfcheck", r, "ok");
  assert.deepEqual(harness.stepUpCalls.at(-1), { what: "tv_profiles.confirm_selfcheck", requireSecondFactor: true });
  assert.deepEqual(r.body.results.map((v: Any) => [v.capability, v.ok]).sort(), [["language", true], ["settings_lock", true], ["volume_control", true]]);
  assert.equal(r.body.confirmed, 3);
  // exactly what room-tv-simple.tsx computes for its message
  const ok = (r.body.results ?? []).filter((v: { ok: boolean }) => v.ok).length;
  assert.equal(`✓ Επιβεβαιώθηκε: ${ok} από ${(r.body.results ?? []).length} λειτουργίες εντάξει.`, "✓ Επιβεβαιώθηκε: 3 από 3 λειτουργίες εντάξει.");
  // and the cards still get the overview (devices) with the same answer
  assert.ok(Array.isArray(r.body.devices));
  fixture("profiles.confirm_selfcheck", r.body);
  const again = await post(routes.profiles(), "/api/pms/tv-profiles", { action: "confirm_selfcheck", deviceId: x.tv.deviceId, stepUp: STEP });
  assertContract("profiles.confirm_selfcheck", again, "fail");
  assert.deepEqual([again.status, again.body.error], [409, "ALREADY_CONFIRMED"]);
  const bad = await post(routes.profiles(), "/api/pms/tv-profiles", { action: "confirm_selfcheck", deviceId: x.tv.deviceId });
  assertContract("profiles.confirm_selfcheck", bad, "fail");
  assert.deepEqual([bad.status, bad.body.error], [401, "STEP_UP_REQUIRED"]);
});

// ───────────────────────────── tv-profiles: the «Έλεγχος τηλεόρασης» wizard ─────────────────────────────
test("contract: start_trials / confirm_tests answer with results[].capability / ok / error — what the wizard steps on", async () => {
  const db = await setup();
  const x = await drifted(db);
  const profiles = routes.profiles();
  // refusals the wizard shows: a guest in the room (device-wide), nothing startable (per-capability results)
  const b = await guest(db, x.r.id);
  const occ = await post(profiles, "/api/pms/tv-profiles", { action: "start_trials", deviceId: x.tv.deviceId, capabilities: ["standby", "wake"], stepUp: STEP });
  assertContract("profiles.start_trials", occ, "fail");
  assert.equal(occ.body.error, "ROOM_OCCUPIED");
  await db.query(`DELETE FROM bookings WHERE id=$1`, [b.rows[0].id]);
  const none = await post(profiles, "/api/pms/tv-profiles", { action: "start_trials", deviceId: x.tv.deviceId, capabilities: ["factory_menu"], stepUp: STEP });
  assertContract("profiles.start_trials", none, "fail");
  assert.deepEqual(none.body.results.map((v: Any) => [v.capability, v.ok]), [["factory_menu", false]]);
  assert.equal(typeof none.body.results[0].error, "string");
  fixture("profiles.start_trials", none.body, "fail");

  const st = await post(profiles, "/api/pms/tv-profiles", { action: "start_trials", deviceId: x.tv.deviceId, capabilities: ["standby", "wake"], stepUp: STEP });
  assertContract("profiles.start_trials", st, "ok");
  assert.deepEqual(harness.stepUpCalls.at(-1), { what: "tv_profiles.start_trials", requireSecondFactor: true });
  assert.deepEqual(st.body.results.map((v: Any) => [v.capability, v.ok]), [["standby", true], ["wake", true]], "the wizard runs the steps whose trial started");
  fixture("profiles.start_trials", st.body);

  // «Καταχώριση» before the TV did anything: refused, but with each capability's reason (the wizard lists them)
  const early = await post(profiles, "/api/pms/tv-profiles", { action: "confirm_tests", deviceId: x.tv.deviceId, capabilities: ["standby", "wake"], note: "Έλεγχος τηλεόρασης", stepUp: STEP });
  assertContract("profiles.confirm_tests", early, "fail");
  assert.deepEqual(early.body.results.map((v: Any) => [v.capability, v.ok, v.error]), [["standby", false, "NO_EXECUTED_COMMAND"], ["wake", false, "NO_EXECUTED_COMMAND"]]);
  fixture("profiles.confirm_tests", early.body, "fail");

  await later();
  await screenExecuted(db, x.r.id, "SCREEN_OFF");
  await screenExecuted(db, x.r.id, "SCREEN_ON");
  await later();
  const ok = await post(profiles, "/api/pms/tv-profiles", { action: "confirm_tests", deviceId: x.tv.deviceId, capabilities: ["standby", "wake"], note: "Έλεγχος τηλεόρασης", stepUp: STEP });
  assertContract("profiles.confirm_tests", ok, "ok");
  assert.deepEqual(ok.body.results.map((v: Any) => [v.capability, v.ok]), [["standby", true], ["wake", true]]);
  assert.equal(ok.body.confirmed, 2);
  fixture("profiles.confirm_tests", ok.body);
});

// ───────────────────────────── tv-devices: «Ξανά έλεγχος», «Ελέγχθηκε» ─────────────────────────────
test("contract: tv-devices selfcheck_rerun / ack_firmware — ok, and the error codes the card branches on", async () => {
  const db = await setup();
  const x = await drifted(db);
  const devices = routes.devices();
  // a run that unlocks the TV without password + 2FA: the card opens the step-up panel on exactly this code
  const need = await post(devices, "/api/pms/tv-devices", { action: "selfcheck_rerun", deviceId: x.tv.deviceId });
  assertContract("devices.selfcheck_rerun", need, "fail");
  assert.deepEqual([need.status, need.body.error], [401, "STEP_UP_REQUIRED"]);
  const run = await post(devices, "/api/pms/tv-devices", { action: "selfcheck_rerun", deviceId: x.tv.deviceId, stepUp: STEP });
  assertContract("devices.selfcheck_rerun", run, "ok");
  assert.deepEqual(harness.stepUpCalls.at(-1), { what: "tv.selfcheck_rerun", requireSecondFactor: true });
  const ack = await post(devices, "/api/pms/tv-devices", { action: "ack_firmware", deviceId: x.tv.deviceId });
  assertContract("devices.ack_firmware", ack, "ok");
  assert.equal(ack.body.devices.find((v: Any) => v.deviceId === x.tv.deviceId).firmwareChange, null, "the notice closes");
  const twice = await post(devices, "/api/pms/tv-devices", { action: "ack_firmware", deviceId: x.tv.deviceId });
  assertContract("devices.ack_firmware", twice, "fail");
  assert.equal(twice.body.error, "NOTHING_TO_ACK");
});

// ───────────────────────────── tv/sound + tv: the room controls ─────────────────────────────
test("contract: tv/sound command / menu_lock / emergency_unlock / emergency_lock / language / policy and tv screenCommand", async () => {
  const db = await setup();
  const x = await drifted(db);
  const other = await room(db.query, "114");
  const sound = routes.sound(), id = x.r.id;
  const cmd = await post(sound, "/api/pms/tv/sound", { action: "command", roomIds: [id, other.id, 999], command: "VOLUME_UP" });
  assertContract("sound.command", cmd, "ok");
  assert.equal(cmd.body.results[id].queued, true, "results keyed by the room id the card reads");
  assert.deepEqual([cmd.body.results[other.id].error, cmd.body.results[999].error], ["APP_TOO_OLD", "NO_SCREEN"]);
  const noValue = await post(sound, "/api/pms/tv/sound", { action: "command", roomIds: [id], command: "SET_VOLUME" });
  assertContract("sound.command", noValue, "fail");

  const lock = await post(sound, "/api/pms/tv/sound", { action: "menu_lock", roomIds: [id], lock: true, confirm: true });
  assertContract("sound.menu_lock", lock, "ok");
  const b = await guest(db, id);
  const unlock = await post(sound, "/api/pms/tv/sound", { action: "menu_lock", roomIds: [id], lock: false, confirm: true });
  assertContract("sound.menu_lock", unlock, "ok");
  assert.equal(unlock.body.results[id].error, "ROOM_OCCUPIED", "the card then asks for the maintenance reason");

  const warn = await post(sound, "/api/pms/tv/sound", { action: "emergency_unlock", roomId: id, reason: "guest locked out of HDMI", stepUp: STEP });
  assertContract("sound.emergency_unlock", warn, "fail");
  assert.equal(warn.body.error, "ROOM_OCCUPIED_CONFIRM", "the panel turns into «Ναι, ξεκλείδωμα με επισκέπτη» on this code");
  const em = await post(sound, "/api/pms/tv/sound", { action: "emergency_unlock", roomId: id, reason: "guest locked out of HDMI", confirmOccupied: true, stepUp: STEP });
  assertContract("sound.emergency_unlock", em, "ok");
  assert.deepEqual(harness.stepUpCalls.at(-1), { what: "tv.emergency_unlock", requireSecondFactor: true });
  await db.query(`DELETE FROM bookings WHERE id=$1`, [b.rows[0].id]);
  const lk = await post(sound, "/api/pms/tv/sound", { action: "emergency_lock", roomId: id });
  assertContract("sound.emergency_lock", lk, "ok");
  const lkBad = await post(sound, "/api/pms/tv/sound", { action: "emergency_lock", roomId: 999 });
  assertContract("sound.emergency_lock", lkBad, "fail");

  const lang = await post(sound, "/api/pms/tv/sound", { action: "language", roomId: id, lang: "en" });
  assertContract("sound.language", lang, "ok");
  const langBad = await post(sound, "/api/pms/tv/sound", { action: "language", roomId: other.id, lang: "en" });
  assertContract("sound.language", langBad, "fail");

  const pol = await post(sound, "/api/pms/tv/sound", { action: "policy", roomIds: [id], policy: { defaultVolume: 20, maxVolume: 60, enforceMax: true } });
  assertContract("sound.policy", pol, "ok");
  assert.deepEqual(pol.body.saved, [id]);
  harness.user = { ...owner(), id: 3, role: "reception" };
  const polBad = await post(sound, "/api/pms/tv/sound", { action: "policy", roomIds: [id], policy: { defaultVolume: 20, maxVolume: 60, enforceMax: true } });
  assertContract("sound.policy", polBad, "fail");
  harness.user = owner();
  // owner 13/12/2026: the minimum (the «⚙ Ένταση» panel); min > default is refused, never reordered
  const polMin = await post(sound, "/api/pms/tv/sound", { action: "policy", roomIds: [id], policy: { defaultVolume: 20, minVolume: 10, maxVolume: 60, enforceMax: true } });
  assertContract("sound.policy", polMin, "ok");
  assert.equal(polMin.body.policies[id].minVolume, 10);
  fixture("sound.policy", polMin.body);
  const polOrder = await post(sound, "/api/pms/tv/sound", { action: "policy", roomIds: [id], policy: { defaultVolume: 20, minVolume: 30, maxVolume: 60, enforceMax: true } });
  assertContract("sound.policy", polOrder, "fail");
  assert.equal(polOrder.body.error, "INVALID_INPUT");

  // screen on / off (the room card and the wizard's «Σβήσιμο» / «Άναμμα»)
  const tv = routes.tv();
  const notAgent = await post(tv, "/api/pms/tv", { action: "screenCommand", roomId: id, command: "SCREEN_OFF" });
  assertContract("tv.screenCommand", notAgent, "fail");
  await db.query(`UPDATE tv_screens SET power_method='android_agent' WHERE room_id=$1`, [id]);
  const scr = await post(tv, "/api/pms/tv", { action: "screenCommand", roomId: id, command: "SCREEN_OFF" });
  assertContract("tv.screenCommand", scr, "ok");
  fixture("tv.screenCommand", scr.body);
});

// ───────────────────────────── the compact list: bulk lock / volume / screen off ─────────────────────────────
test("contract: the list's bulk actions — menu_lock and SET_VOLUME for many rooms, screenOffEmpty per room", async () => {
  const db = await setup();
  const x = await drifted(db);
  const manual = await room(db.query, "114"), busy = await room(db.query, "115");
  const sound = routes.sound(), tv = routes.tv(), id = x.r.id;
  const lock = await post(sound, "/api/pms/tv/sound", { action: "menu_lock", roomIds: [id, manual.id], lock: true, confirm: true });
  assertContract("sound.menu_lock", lock, "ok");
  assert.equal(lock.body.results[id].queued, true);
  assert.equal(typeof lock.body.results[manual.id].error, "string");
  await post(sound, "/api/pms/tv/sound", { action: "policy", roomIds: [id], policy: { defaultVolume: 20, minVolume: 10, maxVolume: 25, enforceMax: true } });
  const vol = await post(sound, "/api/pms/tv/sound", { action: "command", roomIds: [id, manual.id], command: "SET_VOLUME", value: 30 });
  assertContract("sound.command", vol, "ok");
  assert.deepEqual([vol.body.results[id].queued, vol.body.results[id].command, vol.body.results[id].value], [true, "SET_VOLUME", 25], "kept inside the room's maximum — the list says so");
  fixture("sound.command", vol.body);

  await db.query(`UPDATE tv_screens SET power_method='android_agent' WHERE room_id = ANY($1::bigint[])`, [[id, busy.id]]);
  await guest(db, busy.id);
  const off = await post(tv, "/api/pms/tv", { action: "screenOffEmpty", roomIds: [id, manual.id, busy.id, 999], confirm: true });
  assertContract("tv.screenOffEmpty", off, "ok");
  assert.deepEqual([id, manual.id, busy.id, 999].map((r) => [off.body.results[r].queued, off.body.results[r].error ?? null]), [[true, null], [false, "NOT_ANDROID_AGENT"], [false, "ROOM_OCCUPIED"], [false, "NOT_FOUND"]]);
  fixture("tv.screenOffEmpty", off.body);
  for (const r of [lock, vol, off]) for (const v of Object.values(r.body.results) as { error?: string }[]) if (v.error) assert.ok(hasText(v.error), `${v.error}: a plain text in the list`);
  const noConfirm = await post(tv, "/api/pms/tv", { action: "screenOffEmpty", roomIds: [id] });
  assertContract("tv.screenOffEmpty", noConfirm, "fail");
});

// ───────────────────────────── static guard: the UI reads nothing the contract misses ─────────────────────────────
function covered(site: SiteKey, read: string): boolean {
  const all = [...SITES[site].ok, ...SITES[site].fail];
  if (all.some((p) => norm(p) === read)) return true;
  // under an optional parent (`results?`): the UI reads it with ?. and the site may not have it at all
  return all.some((p) => p.endsWith("?") && read.startsWith(`${norm(p)}{}`)) || all.some((p) => p.endsWith("?") && read.startsWith(`${norm(p)}[]`));
}
const keysOf = (typeBody: string) => [...typeBody.matchAll(/(\w+)\??\s*:/g)].map((m) => m[1]);
/** Reads of the answer variable `v` in a code region: v.a, v.a?.[id]?.b (map), and element types written inline for v.a. */
function readsIn(code: string, v: string): string[] {
  const out = new Set<string>();
  for (const m of code.matchAll(new RegExp(`(?<![\\w.])${v}\\??\\.(\\w+)`, "g"))) out.add(m[1]);
  for (const m of code.matchAll(new RegExp(`(?<![\\w.])${v}\\??\\.(\\w+)\\??\\.?\\[\\w+\\]\\??\\.(\\w+)`, "g"))) out.add(`${m[1]}{}.${m[2]}`);
  for (const m of code.matchAll(new RegExp(`(?<![\\w.])${v}\\??\\.(\\w+) \\?\\? \\[\\]\\)(?:\\s*as\\s*\\{([^}]*)\\}\\[\\]|\\.\\w+\\(\\(\\w+: [^{)]*\\{([^}]*)\\}\\))`, "g"))) {
    for (const k of keysOf(m[2] ?? m[3] ?? "")) out.add(`${m[1]}[].${k}`);
  }
  return [...out];
}

test("guard: every response field the TV page reads (room-status types + the known call sites) is in the contract", () => {
  const missing: string[] = [];
  // 1) the response types the cards are written against
  const status = readFileSync("app/pms/tv/room-status.ts", "utf8");
  for (const [name, { site, prefix, file }] of Object.entries(TYPES)) {
    const m = new RegExp(`(?:export )?type ${name} = \\{([\\s\\S]*?)\\};`).exec(file ? readFileSync(file, "utf8") : status);
    assert.ok(m, `${file ?? "room-status.ts"}: type ${name}`);
    const body = m[1].replace(/\{[^{}]*\}/g, "X").replace(/\{[^{}]*\}/g, "X"); // drop nested object types (their own entries)
    for (const k of keysOf(body)) if (!covered(site, `${prefix}${k}`)) missing.push(`${name}.${k} → ${site} ${prefix}${k}`);
  }
  // 2) the reads after each fetch / post
  for (const r of REGIONS) {
    const src = readFileSync(r.file, "utf8");
    const a = src.indexOf(r.from);
    assert.ok(a >= 0, `${r.file}: call site «${r.from}» not found — update tests/helpers/tv-ui-contract.ts REGIONS`);
    const b = src.indexOf(r.to, a);
    assert.ok(b > a, `${r.file}: end «${r.to}» of «${r.from}» not found`);
    const reads = readsIn(src.slice(a, b + r.to.length), r.v);
    assert.ok(reads.length > 0, `${r.file}: no reads of ${r.v} found after «${r.from}»`);
    for (const site of r.sites) for (const read of reads) if (!covered(site, read)) missing.push(`${r.file} «${r.from}»: ${r.v}.${read} → ${site}`);
  }
  assert.deepEqual(missing, [], "the UI reads response fields the contract (and so the route tests) does not cover");
});

test("guard: every route / action the simple TV page calls is a contract site (or exempt with a reason)", () => {
  const EXEMPT: Record<string, string> = {};
  const known = new Set(Object.values(SITES).map((s) => `${s.method} ${s.url}${"action" in s && s.action ? ` ${s.action}` : ""}`));
  const found: string[] = [];
  for (const f of ["app/pms/tv/room-tv-simple.tsx", "app/pms/tv/tv-check-wizard.tsx"]) {
    const src = readFileSync(f, "utf8");
    for (const m of src.matchAll(/"(\/api\/pms\/[\w/-]+)",\s*\{\s*action:\s*"(\w+)"/g)) found.push(`POST ${m[1]} ${m[2]}`);
    for (const m of src.matchAll(/fetch\("(\/api\/pms\/[\w/-]+)",\s*\{\s*cache/g)) found.push(`GET ${m[1]}`);
  }
  assert.ok(found.length >= 15, `call sites found: ${found.length}`);
  const uncovered = [...new Set(found)].filter((c) => !known.has(c) && !EXEMPT[c]);
  assert.deepEqual(uncovered, [], "a new call site: add it to tests/helpers/tv-ui-contract.ts SITES / REGIONS and to the route tests");
});

test("guard: the error codes the UI branches on by name are codes the server really returns", () => {
  for (const e of UI_ERROR_CODES) {
    assert.match(readFileSync(e.file, "utf8"), new RegExp(`"${e.code}"`), `${e.file} still uses ${e.code}`);
    assert.ok(e.sources.some((s) => new RegExp(`["'(]${e.code}["')]`).test(readFileSync(s, "utf8"))), `${e.code}: returned by ${e.sources.join(" / ")}`);
  }
  // and every "XYZ" compared to r.error / err in the page is in that list
  const listed = new Set(UI_ERROR_CODES.map((e) => `${e.file}:${e.code}`));
  for (const f of ["app/pms/tv/room-tv-simple.tsx", "app/pms/tv/tv-check-wizard.tsx"]) {
    for (const m of readFileSync(f, "utf8").matchAll(/(?:\.error|(?<![\w.])(?:error|err|e))\s*[!=]==\s*"([A-Z_]+)"/g)) assert.ok(listed.has(`${f}:${m[1]}`), `${f}: branches on ${m[1]} — add it to UI_ERROR_CODES`);
  }
});

// ───────────────────────────── guard: every error code a TV route can return has a short Greek text ─────────────────────────────
// The routes the TV page calls, and the code they call that produces the codes they return (fail("…"), error: "…",
// skip: "…" — a command result the card shows through plainError). Each code must have a text in room-status.ts
// (SHORT / ACTION_ERR) or be listed here as internal, with the reason it never reaches the page.
const ERROR_SOURCES = [
  "app/api/pms/tv/route.ts", "app/api/pms/tv/sound/route.ts", "app/api/pms/tv/standby/route.ts", "app/api/pms/tv-devices/route.ts",
  "app/api/pms/tv-profiles/route.ts", "app/api/pms/tv-privacy/route.ts", "lib/auth.ts", "lib/tv2-admin.ts", "lib/tv-commands.ts",
  "lib/tv-power.ts", "lib/tv-pilot.ts", "lib/tv-privacy-owner-actions.ts", "lib/tv.ts",
  "scripts/tv2.mjs", "scripts/tv-identity.mjs", "scripts/tv-device-auth.mjs", "scripts/tv-command-core.mjs",
];
const DEVICE_PROTOCOL = "returned to the TV itself (register / session / report / upgrade / identify-ack), never to a PMS route";
const INTERNAL: Record<string, string> = {
  DEVICE_CLOSED: DEVICE_PROTOCOL, DEVICE_EXISTS: DEVICE_PROTOCOL, EXPIRED: DEVICE_PROTOCOL, INSTALL_WINDOW_FULL: DEVICE_PROTOCOL,
  INVALID_DEVICE: DEVICE_PROTOCOL, INVALID_KEY: DEVICE_PROTOCOL, OLD_IDENTITY_INVALID: DEVICE_PROTOCOL, PENDING: DEVICE_PROTOCOL,
  PROOF_FAILED: DEVICE_PROTOCOL, TOO_MANY_PENDING: DEVICE_PROTOCOL,
};
test("guard: every error code the TV routes (and the code they call) return has a short text, or is listed as internal", () => {
  const codes = new Map<string, string>();
  for (const f of ERROR_SOURCES) {
    const src = readFileSync(f, "utf8");
    for (const m of src.matchAll(/(?:\bfail\(|\berror:\s*|\bskip:\s*)\s*["'`]([A-Z][A-Z0-9_]{2,})["'`]/g)) if (!codes.has(m[1])) codes.set(m[1], f);
  }
  // lib/step-up.ts answers with the code itself (the routes pass it on as `error`)
  for (const m of readFileSync("lib/step-up.ts", "utf8").matchAll(/return "([A-Z][A-Z0-9_]{2,})"/g)) codes.set(m[1], "lib/step-up.ts");
  assert.ok(codes.size > 60, `codes found: ${codes.size}`);
  for (const c of ["NOT_ANDROID_AGENT", "NOT_FOUND", "REASON_REQUIRED", "ONE_ROOM_ONLY", "ROOM_OCCUPIED", "STEP_UP_REQUIRED"]) assert.ok(codes.has(c), `the sweep sees ${c}`);
  const missing = [...codes].filter(([c]) => !hasText(c) && !INTERNAL[c]).map(([c, f]) => `${c} (${f})`);
  assert.deepEqual(missing, [], "add a short plain Greek text to SHORT in app/pms/tv/room-status.ts (or list the code in INTERNAL with the reason)");
  for (const c of Object.keys(INTERNAL)) assert.ok(!hasText(c), `${c} has a text now — drop it from INTERNAL`);
  // short: one plain line, no codes / English jargon
  for (const [c, t] of Object.entries(SHORT)) {
    assert.ok(t.length <= 110, `SHORT.${c} is ${t.length} characters`);
    assert.doesNotMatch(t, /[A-Z]{2,}_[A-Z]/, `SHORT.${c}: no codes in the text`);
  }
});

test("guard: the static reader finds the reads of the 13/12/2026 bug (r.results / x.ok after confirm_selfcheck)", () => {
  const code = `const r = await act(1, "/api/pms/tv-profiles", { action: "confirm_selfcheck" }); if (r.ok) { const ok = (r.results ?? []).filter((x: { ok: boolean }) => x.ok).length; }`;
  assert.deepEqual(readsIn(code, "r").sort(), ["ok", "results", "results[].ok"]);
  const wiz = `const res = ((r.results ?? []) as { capability: string; ok: boolean; error?: string }[]); r.results?.[roomId]?.error; r.error`;
  assert.deepEqual(readsIn(wiz, "r").sort(), ["error", "results", "results[].capability", "results[].error", "results[].ok", "results{}.error"]);
  // a contract without results would have failed the guard
  assert.equal(covered("profiles.confirm_selfcheck", "results[].ok"), true);
  assert.equal(covered("devices.ack_firmware", "results[].ok"), false);
});
