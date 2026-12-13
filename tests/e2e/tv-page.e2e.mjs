// Browser smoke test of the simple Corali TV page (npm run test:e2e). The REAL components (app/pms/tv/room-tv-simple.tsx
// with the wizard) are bundled on the fly and rendered in Chromium; the API answers are the fixtures that
// tests/tv-route-contract.test.ts checks against the real routes (tests/fixtures/tv-contract/*.json), served with
// page.route — no build, no database. It clicks what the owner clicks and reads what the owner reads:
//   1. «Επιβεβαίωση αυτόματου ελέγχου» → «✓ Επιβεβαιώθηκε: 3 από 3 λειτουργίες εντάξει.» (13/12/2026: it said «0 από 0»)
//   2. «Έλεγχος τηλεόρασης» → start_trials → Σβήσιμο / Άναμμα (the TV's result by polling) → confirm_tests → «2 από 2».
//   3. The compact list of 25 rooms: the summary line, the «Χρειάζονται προσοχή» filter (default) and «Όλα», one row
//      opened, «⚙ Ένταση» → Ελάχιστη + → Αποθήκευση (the policy POST with minVolume) → «✓ Αποθηκεύτηκε…».
//   4. «+ Ένταση» near the maximum: the server queues SET_VOLUME (the maximum) → the card still shows «✓ Έγινε».
// Uses the pre-installed Playwright (no `playwright install`).
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import assert from "node:assert/strict";
import ts from "typescript";

const require = createRequire(import.meta.url);
// Playwright is a devDependency (package.json, pinned to the version pre-installed in this environment). Its browser
// is NOT downloaded by `pnpm install`. Without a browser (or without playwright) this test FAILS by default (exit 1),
// so a broken setup is never mistaken for a pass. E2E_OPTIONAL=1 turns that into a SKIP with exit 0 (for a machine
// that knowingly has no browser). To get one once: `npx playwright install chromium`.
function skip(why) {
  const optional = process.env.E2E_OPTIONAL === "1";
  console.log(`# ${optional ? "SKIP" : "FAIL"} tv-page e2e: ${why}`);
  console.log("# (install a browser once with `npx playwright install chromium`, or run where one is pre-installed;");
  console.log("#  E2E_OPTIONAL=1 skips instead of failing)");
  process.exit(optional ? 0 : 1);
}
let chromium;
try { ({ chromium } = require("playwright")); } catch (e) { skip(`playwright is not installed (${String(e.message).split("\n")[0]}) — run pnpm install`); }
const ROOT = resolve(dirname(new URL(import.meta.url).pathname), "../..");
const fx = (name) => JSON.parse(readFileSync(resolve(ROOT, "tests/fixtures/tv-contract", `${name}.json`), "utf8"));

// ───────────── a minimal CommonJS bundler: the app's .tsx / .ts / .mjs (transpiled) + react / react-dom from node_modules ─────────────
function bundle(entrySource) {
  const mods = new Map(); // id → { code, deps: { spec: id } }
  const fromRoot = createRequire(resolve(ROOT, "package.json"));
  const resolveSpec = (from, spec) => {
    if (spec.startsWith(".")) {
      const base = resolve(dirname(from), spec);
      for (const c of [base, `${base}.tsx`, `${base}.ts`, `${base}.mjs`, `${base}.js`]) { try { if (readFileSync(c)) return c; } catch { /* next */ } }
      throw new Error(`cannot resolve ${spec} from ${from}`);
    }
    return createRequire(from.startsWith("<") ? resolve(ROOT, "package.json") : from).resolve(spec);
  };
  const add = (id, source) => {
    if (mods.has(id)) return;
    const own = /\.(tsx?|mjs)$/.test(id) || id.startsWith("<");
    const code = own ? ts.transpileModule(source ?? readFileSync(id, "utf8"), { fileName: id.startsWith("<") ? "entry.tsx" : id.replace(/\.mjs$/, ".js"), compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText : readFileSync(id, "utf8");
    const entry = { code, deps: {} };
    mods.set(id, entry);
    for (const m of code.matchAll(/\brequire\((["'])([^"']+)\1\)/g)) {
      const spec = m[2];
      const target = id.startsWith("<") && !spec.startsWith(".") ? fromRoot.resolve(spec) : resolveSpec(id.startsWith("<") ? resolve(ROOT, "entry.tsx") : id, spec);
      entry.deps[spec] = target;
      add(target);
    }
  };
  add("<entry>", entrySource);
  const ids = [...mods.keys()];
  const idx = new Map(ids.map((id, i) => [id, i]));
  const parts = ids.map((id) => {
    const m = mods.get(id);
    const deps = Object.fromEntries(Object.entries(m.deps).map(([k, v]) => [k, idx.get(v)]));
    return `[function (require, module, exports) {\n${m.code}\n}, ${JSON.stringify(deps)}]`;
  });
  return `(function () { var process = { env: { NODE_ENV: "development" } }; window.process = process;
var defs = [${parts.join(",\n")}]; var cache = {};
function load(i) { if (cache[i]) return cache[i].exports; var module = { exports: {} }; cache[i] = module;
  defs[i][0](function (spec) { var j = defs[i][1][spec]; if (j === undefined) throw new Error("not bundled: " + spec); return load(j); }, module, module.exports); return module.exports; }
load(0); })();`;
}

const ENTRY = `
import { createRoot } from "react-dom/client";
import { SimpleRoomCards } from "./app/pms/tv/room-tv-simple";
createRoot(document.getElementById("root")!).render(<SimpleRoomCards canSound canScreen canLock canAdmin canReview isOwner canPolicy={location.search.includes("policy")} />);
`;
const HTML = `<!doctype html><html lang="el"><head><meta charset="utf-8"><title>tv</title></head><body><main id="root"></main><script src="/bundle.js"></script></body></html>`;

// ───────────── the API, from the contract fixtures ─────────────
/** `state` decides what the routes answer; the fixtures' shape is the real routes' (tests/tv-route-contract.test.ts). */
function api(page, state) {
  const sent = [];
  return page.route("http://tv.test/**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const json = (body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: HTML });
    if (url.pathname === "/bundle.js") return route.fulfill({ contentType: "text/javascript", body: state.bundle });
    if (req.method() === "GET") {
      if (url.pathname === "/api/pms/tv/sound") {
        const s = structuredClone(state.sound);
        for (const x of s.screens) x.screen_seen_at = state.offline?.has(x.room_code) ? Date.now() - 86_400_000 : Date.now(); // online
        return json(s);
      }
      if (url.pathname === "/api/pms/tv-devices") return json(state.devices);
      if (url.pathname === "/api/pms/tv-privacy") return json(state.privacy);
      return json({ ok: false, error: "NOT_MOCKED" }, 404);
    }
    const body = JSON.parse(req.postData() ?? "{}");
    sent.push({ path: url.pathname, body });
    const answer = state.post?.(url.pathname, body);
    if (answer) return json(answer.body, answer.status ?? 200);
    return json({ ok: false, error: "NOT_MOCKED" }, 404);
  }).then(() => sent);
}
const roomOf = (sound) => sound.screens[0];
/** The compact list (606b459): a room's full card opens under its row. */
async function openRoom(page, code) {
  await page.locator(".tvsSummary").waitFor({ timeout: 10_000 });
  await page.locator(".tvsRowMain", { hasText: code }).click();
  await page.locator("article.tvsCard").waitFor();
}

async function scenarioConfirm(browser, bundled) {
  const page = await browser.newPage();
  const errors = []; page.on("pageerror", (e) => { errors.push(String(e)); console.error("page error:", String(e)); });
  page.on("console", (m) => { if (m.type() === "error") console.error("console:", m.text()); });
  const state = { bundle: bundled, sound: fx("sound.GET"), devices: fx("devices.GET"), privacy: fx("privacy.GET"),
    post: (path, b) => (path === "/api/pms/tv-profiles" && b.action === "confirm_selfcheck" ? { body: fx("profiles.confirm_selfcheck") } : null) };
  const dev = state.devices.devices.find((d) => d.room === roomOf(state.sound).room_code);
  assert.ok(dev?.selfCheck?.status === "PASSED" && !dev.selfCheck.confirmed, "fixture: a passed self-check waiting for the owner");
  const sent = await api(page, state);
  await page.goto("http://tv.test/");
  await openRoom(page, roomOf(state.sound).room_code);
  await page.getByRole("button", { name: "Επιβεβαίωση αυτόματου ελέγχου" }).click({ timeout: 10_000 });
  const panel = page.locator(".tvsPanel");
  await panel.getByPlaceholder("Κωδικός σύνδεσης").fill("correct horse");
  await panel.getByPlaceholder("Κωδικός 2FA").fill("123456");
  await panel.getByRole("button", { name: "Επιβεβαίωση", exact: true }).click();
  const expected = fx("profiles.confirm_selfcheck").results;
  const want = `✓ Επιβεβαιώθηκε: ${expected.filter((r) => r.ok).length} από ${expected.length} λειτουργίες εντάξει.`;
  assert.equal(want, "✓ Επιβεβαιώθηκε: 3 από 3 λειτουργίες εντάξει.");
  await page.getByText(want).waitFor({ timeout: 5000 });
  const call = sent.find((s) => s.body.action === "confirm_selfcheck");
  assert.deepEqual([call.body.deviceId, call.body.stepUp], [dev.deviceId, { password: "correct horse", code: "123456" }]);
  assert.deepEqual(errors, []);
  await page.close();
  console.log(`ok 1 - confirm_selfcheck: «${want}»`);
}

async function scenarioWizard(browser, bundled) {
  const page = await browser.newPage();
  const errors = []; page.on("pageerror", (e) => { errors.push(String(e)); console.error("page error:", String(e)); });
  page.on("console", (m) => { if (m.type() === "error") console.error("console:", m.text()); });
  const sound = fx("sound.GET"), devices = fx("devices.GET");
  const scr = roomOf(sound);
  // the same answers, one step later: the automatic check is confirmed (volume / language / lock verified) and only the
  // screen off / on is left — what the owner sees after a firmware update (status action «Έλεγχος τηλεόρασης»)
  const dev = devices.devices.find((d) => d.room === scr.room_code);
  dev.selfCheck.confirmed = true;
  // a room run by the app (power method «Εφαρμογή Corali TV»): only there the screen turns off / on from the PMS
  scr.power_method = "android_agent";
  for (const k of ["SCREEN_ON", "SCREEN_OFF"]) dev.allow[k] = true;
  for (const c of dev.caps) if (["volume_control", "language", "settings_lock"].includes(c.name)) { c.state = "SUPPORTED_VERIFIED"; c.reason = "PASS"; }
  for (const c of dev.caps) if (["standby", "wake"].includes(c.name)) assert.match(c.reason, /^επαληθευμένο μόνο σε άλλο firmware/, "fixture: screen off / on to check again");
  const history = sound.history[scr.room_id];
  const template = history[0];
  let nextId = Math.max(...history.map((h) => h.id)) + 1;
  const state = { bundle: bundled, sound, devices, privacy: fx("privacy.GET"),
    post: (path, b) => {
      if (path === "/api/pms/tv-profiles" && b.action === "start_trials") return { body: fx("profiles.start_trials") };
      if (path === "/api/pms/tv-profiles" && b.action === "confirm_tests") return { body: fx("profiles.confirm_tests") };
      if (path === "/api/pms/tv" && b.action === "screenCommand") {
        // the TV executes it: the room's history gets the command, EXECUTED (what the wizard polls for)
        history.unshift({ ...template, id: nextId++, command: b.command, status: "EXECUTED", error: "", source: "manual", value: null, created_at: Date.now() });
        return { body: fx("tv.screenCommand") };
      }
      return null;
    } };
  const sent = await api(page, state);
  await page.goto("http://tv.test/");
  await openRoom(page, scr.room_code);
  await page.getByRole("button", { name: "Έλεγχος τηλεόρασης" }).click();
  const wiz = page.locator(".tvsWizard");
  await wiz.getByPlaceholder("Κωδικός σύνδεσης").fill("correct horse");
  await wiz.getByPlaceholder("Κωδικός 2FA").fill("123456");
  await wiz.getByRole("button", { name: "Ξεκινάμε" }).click();
  await wiz.getByText("Βήμα 1 από 2 · σβήσιμο οθόνης").waitFor({ timeout: 5000 });
  await wiz.getByRole("button", { name: "🌙 Σβήσιμο" }).click();
  await wiz.getByText("Κοιτάξτε την τηλεόραση: έσβησε η οθόνη;").waitFor({ timeout: 8000 });
  await wiz.getByRole("button", { name: "Ναι" }).click();
  await wiz.getByText("Βήμα 2 από 2 · άναμμα οθόνης").waitFor();
  await wiz.getByRole("button", { name: "🔆 Άναμμα" }).click();
  await wiz.getByText("Κοιτάξτε την τηλεόραση: άναψε η οθόνη;").waitFor({ timeout: 8000 });
  await wiz.getByRole("button", { name: "Ναι" }).click();
  await wiz.getByPlaceholder("Κωδικός σύνδεσης").fill("correct horse");
  await wiz.getByPlaceholder("Κωδικός 2FA").fill("123456");
  await wiz.getByRole("button", { name: "Καταχώριση" }).click();
  await wiz.getByText("Τελείωσε: 2 από 2 λειτουργίες εντάξει.").waitFor({ timeout: 5000 });
  assert.deepEqual(await wiz.locator(".tvsList li").allTextContents(), ["✓ σβήσιμο οθόνης", "✓ άναμμα οθόνης"]);
  assert.deepEqual(sent.filter((s) => s.path === "/api/pms/tv-profiles").map((s) => [s.body.action, s.body.capabilities]), [["start_trials", ["standby", "wake"]], ["confirm_tests", ["standby", "wake"]]]);
  assert.deepEqual(errors, []);
  await page.close();
  console.log("ok 2 - wizard: start_trials → Σβήσιμο / Άναμμα → confirm_tests: «Τελείωσε: 2 από 2 λειτουργίες εντάξει.»");
}

async function scenarioList(browser, bundled) {
  const page = await browser.newPage();
  const errors = []; page.on("pageerror", (e) => { errors.push(String(e)); console.error("page error:", String(e)); });
  page.on("console", (m) => { if (m.type() === "error") console.error("console:", m.text()); });
  const sound = fx("sound.GET"), devices = fx("devices.GET");
  const base = roomOf(sound), baseDev = devices.devices.find((d) => d.room === base.room_code);
  // 25 rooms: the fixture's room (its firmware changed → needs attention) + 24 copies that are fine, except two TVs
  // offline and one with its settings unlocked
  const fine = structuredClone(baseDev);
  fine.firmwareChange = null; fine.selfCheck = null;
  for (const c of fine.caps) { c.state = "SUPPORTED_VERIFIED"; c.reason = "PASS"; }
  for (const k of Object.keys(fine.allow)) fine.allow[k] = !["SCREEN_ON", "SCREEN_OFF"].includes(k); // power method «manual»
  const codes = Array.from({ length: 25 }, (_, i) => String(101 + i)).filter((c) => c !== base.room_code).slice(0, 24);
  codes.forEach((code, i) => {
    sound.screens.push({ ...base, room_id: 9000 + i, room_code: code, menu_lock_state: code === "105" ? "UNLOCKED" : "LOCKED" });
    devices.devices.push({ ...structuredClone(fine), deviceId: `dev-${code}`, room: code });
  });
  const policySaved = fx("sound.policy");
  const state = { bundle: bundled, sound, devices, privacy: fx("privacy.GET"), offline: new Set(["120", "121"]),
    post: (path, b) => (path === "/api/pms/tv/sound" && b.action === "policy" ? { body: policySaved } : null) };
  const sent = await api(page, state);
  await page.goto("http://tv.test/?policy");
  const summary = page.locator(".tvsSummary");
  await summary.waitFor({ timeout: 10_000 });
  const line = await summary.textContent();
  assert.equal(line, "25 τηλεοράσεις · 21 εντάξει · 2 χρειάζονται προσοχή · 2 εκτός σύνδεσης", `summary: ${line}`);
  // default filter: only the rooms that need attention (the drifted TV, the unlocked one, the two offline)
  const rowRooms = async () => (await page.locator(".tvsRowRoom").allTextContents()).sort();
  assert.equal(await page.getByRole("button", { name: "Χρειάζονται προσοχή" }).getAttribute("aria-pressed"), "true");
  assert.deepEqual(await rowRooms(), ["105", base.room_code, "120", "121"].sort());
  await page.getByRole("button", { name: "Όλα", exact: true }).click();
  assert.equal((await rowRooms()).length, 25);
  // one row open at a time: its full controls under it
  const row = page.locator(".tvsRowMain", { hasText: "102" });
  await row.click();
  assert.equal(await row.getAttribute("aria-expanded"), "true");
  assert.equal(await page.locator("article.tvsCard").count(), 1);
  const card = page.locator("article.tvsCard");
  // power method «manual»: screen on / off disabled with the plain reason (not a button that fails with a code)
  assert.equal(await card.getByRole("button", { name: "🌙 Σβήσιμο" }).isDisabled(), true);
  await card.getByText("σβήνει / ανάβει από εδώ μόνο με τη μέθοδο «Εφαρμογή Corali TV»").first().waitFor();
  await card.getByRole("button", { name: "⚙ Ένταση" }).click();
  const panel = card.locator(".tvsVolPanel");
  const minOut = panel.locator("output").nth(1);
  const before = Number((await minOut.textContent()).replace("%", ""));
  await panel.getByRole("button", { name: "Ελάχιστη +" }).click();
  assert.equal(await minOut.textContent(), `${before + 1}%`);
  await panel.getByRole("button", { name: "Αποθήκευση" }).click();
  await page.locator(".tvsItem.open").getByText("✓ Αποθηκεύτηκε. Η τηλεόραση το παίρνει σε λίγα δευτερόλεπτα.").waitFor({ timeout: 5000 });
  const call = sent.find((x) => x.body.action === "policy");
  assert.deepEqual(call.body.roomIds, [9000 + codes.indexOf("102")]);
  assert.equal(call.body.policy.minVolume, before + 1, "the minimum goes to the server");
  assert.deepEqual(Object.keys(call.body.policy).sort(), ["defaultVolume", "enforceMax", "maxVolume", "minVolume"]);
  assert.equal(await panel.count(), 0, "the panel closes after saving");
  assert.deepEqual(errors, []);
  await page.close();
  console.log(`ok 3 - 25-room list: «${line}», attention filter → Όλα, row 102 opened, ⚙ Ένταση min ${before}→${before + 1}% saved`);
}

async function scenarioVolumeUpAtMax(browser, bundled) {
  const page = await browser.newPage();
  const errors = []; page.on("pageerror", (e) => { errors.push(String(e)); console.error("page error:", String(e)); });
  page.on("console", (m) => { if (m.type() === "error") console.error("console:", m.text()); });
  const sound = fx("sound.GET"), devices = fx("devices.GET");
  const scr = roomOf(sound);
  const dev = devices.devices.find((d) => d.room === scr.room_code);
  dev.firmwareChange = null; dev.selfCheck = null;
  for (const c of dev.caps) { c.state = "SUPPORTED_VERIFIED"; c.reason = "PASS"; }
  dev.allow.VOLUME_UP = true; dev.allow.VOLUME_DOWN = true;
  const history = sound.history[scr.room_id];
  const template = history[0];
  let nextId = Math.max(...history.map((h) => h.id)) + 1;
  // the route's real answer shape (tests/tv-route-contract.test.ts): «+ Ένταση» near the maximum is queued as
  // SET_VOLUME = the maximum, not as VOLUME_UP — the card must follow THAT command to «✓ Έγινε»
  const answer = fx("sound.command");
  const ok = Object.values(answer.results).find((r) => r.queued);
  assert.equal(ok.command, "SET_VOLUME", "fixture: the server turned the press into an exact volume");
  const state = { bundle: bundled, sound, devices, privacy: fx("privacy.GET"),
    post: (path, b) => {
      if (path !== "/api/pms/tv/sound" || b.action !== "command") return null;
      assert.equal(b.command, "VOLUME_UP");
      const id = nextId++;
      history.unshift({ ...template, id, command: "SET_VOLUME", status: "EXECUTED", error: "", source: "manual", value: ok.value, created_at: Date.now() });
      return { body: { ...answer, results: { [scr.room_id]: { ...ok, id } } } };
    } };
  await api(page, state);
  await page.goto("http://tv.test/");
  await page.locator(".tvsSummary").waitFor({ timeout: 10_000 });
  await page.getByRole("button", { name: "Όλα", exact: true }).click();
  await openRoom(page, scr.room_code);
  const card = page.locator("article.tvsCard");
  await card.getByRole("button", { name: "+ Ένταση" }).click();
  await page.locator(".tvsItem.open").getByText("✓ Έγινε").waitFor({ timeout: 8000 });
  assert.deepEqual(errors, []);
  await page.close();
  console.log(`ok 4 - «+ Ένταση» near the maximum: the server sends SET_VOLUME ${ok.value} → «✓ Έγινε»`);
}

const bundled = bundle(ENTRY);
let browser;
try { browser = await chromium.launch(); } catch (e) { skip(`no Chromium for Playwright (${String(e.message).split("\n")[0]})`); }
try {
  await scenarioConfirm(browser, bundled);
  await scenarioWizard(browser, bundled);
  await scenarioList(browser, bundled);
  await scenarioVolumeUpAtMax(browser, bundled);
  console.log("# e2e: 4 passed");
} finally {
  await browser.close();
}
