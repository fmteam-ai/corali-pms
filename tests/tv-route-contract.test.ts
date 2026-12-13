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
import { drifted, selfCheckPassed, screenExecuted, room } from "./helpers/tv-fixtures.ts";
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
  const s = await get(routes.sound(), "/api/pms/tv/sound");
  assertContract("sound.GET", s, "ok");
  assert.ok(Array.isArray(s.body.history[x.r.id]), "history keyed by the room id the card looks up");
  const d = await get(routes.devices(), "/api/pms/tv-devices");
  assertContract("devices.GET", d, "ok");
  const dev = d.body.devices.find((v: Any) => v.deviceId === x.tv.deviceId);
  assert.equal(dev.room, s.body.screens[0].room_code, "the card pairs device ↔ screen by room code");
  assert.deepEqual([dev.selfCheck.status, dev.selfCheck.confirmed, [...dev.selfCheck.passed].sort()], ["PASSED", false, ["language", "settings_lock", "volume_control"]]);
  assert.equal(typeof dev.allow.MENU_LOCK, "boolean", "allow: the server's own command gate per button");
  const p = await get(routes.privacy(), "/api/pms/tv-privacy");
  assertContract("privacy.GET", p, "ok");
  fixture("sound.GET", s.body); fixture("devices.GET", d.body); fixture("privacy.GET", p.body);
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

  // screen on / off (the room card and the wizard's «Σβήσιμο» / «Άναμμα»)
  const tv = routes.tv();
  const notAgent = await post(tv, "/api/pms/tv", { action: "screenCommand", roomId: id, command: "SCREEN_OFF" });
  assertContract("tv.screenCommand", notAgent, "fail");
  await db.query(`UPDATE tv_screens SET power_method='android_agent' WHERE room_id=$1`, [id]);
  const scr = await post(tv, "/api/pms/tv", { action: "screenCommand", roomId: id, command: "SCREEN_OFF" });
  assertContract("tv.screenCommand", scr, "ok");
  fixture("tv.screenCommand", scr.body);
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
  for (const [name, { site, prefix }] of Object.entries(TYPES)) {
    const m = new RegExp(`export type ${name} = \\{([\\s\\S]*?)\\};`).exec(status);
    assert.ok(m, `room-status.ts: type ${name}`);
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
  const EXEMPT: Record<string, string> = { "POST /api/pms/tv-privacy review": "needs a check-out cleaning job; tests/tv-privacy*.test.ts" };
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

test("guard: the static reader finds the reads of the 13/12/2026 bug (r.results / x.ok after confirm_selfcheck)", () => {
  const code = `const r = await act(1, "/api/pms/tv-profiles", { action: "confirm_selfcheck" }); if (r.ok) { const ok = (r.results ?? []).filter((x: { ok: boolean }) => x.ok).length; }`;
  assert.deepEqual(readsIn(code, "r").sort(), ["ok", "results", "results[].ok"]);
  const wiz = `const res = ((r.results ?? []) as { capability: string; ok: boolean; error?: string }[]); r.results?.[roomId]?.error; r.error`;
  assert.deepEqual(readsIn(wiz, "r").sort(), ["error", "results", "results[].capability", "results[].error", "results[].ok", "results{}.error"]);
  // a contract without results would have failed the guard
  assert.equal(covered("profiles.confirm_selfcheck", "results[].ok"), true);
  assert.equal(covered("devices.ack_firmware", "results[].ok"), false);
});
