// Browser smoke test of the simple Corali TV page (npm run test:e2e). The REAL components (app/pms/tv/room-tv-simple.tsx
// with the wizard) are bundled on the fly and rendered in Chromium; the API answers are the fixtures that
// tests/tv-route-contract.test.ts checks against the real routes (tests/fixtures/tv-contract/*.json), served with
// page.route — no build, no database. It clicks what the owner clicks and reads what the owner reads:
//   1. «Επιβεβαίωση αυτόματου ελέγχου» → «✓ Επιβεβαιώθηκε: 3 από 3 λειτουργίες εντάξει.» (13/12/2026: it said «0 από 0»)
//   2. «Έλεγχος τηλεόρασης» → start_trials → Σβήσιμο / Άναμμα (the TV's result by polling) → confirm_tests → «2 από 2».
// Uses the pre-installed Playwright (no `playwright install`).
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import assert from "node:assert/strict";
import ts from "typescript";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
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
createRoot(document.getElementById("root")!).render(<SimpleRoomCards canSound canScreen canLock canAdmin canReview isOwner />);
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
        for (const x of s.screens) x.screen_seen_at = Date.now(); // online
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

const bundled = bundle(ENTRY);
const browser = await chromium.launch();
try {
  await scenarioConfirm(browser, bundled);
  await scenarioWizard(browser, bundled);
  console.log("# e2e: 2 passed");
} finally {
  await browser.close();
}
