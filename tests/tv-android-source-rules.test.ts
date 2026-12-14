// Independent review 14/12/2026 of Corali TV 1.30 — source-level rules of the Android app (android-tv/src), checked by
// reading the Java sources (the JVM tests in android-tv/test cover the pure rules: GuardTest → TvGuard / Outage /
// LinkHistory).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const javaFiles = (dir: string): string[] => readdirSync(dir).flatMap((f) => {
  const p = join(dir, f);
  return statSync(p).isDirectory() ? javaFiles(p) : p.endsWith(".java") ? [p] : [];
});
const src = (p: string) => readFileSync(p, "utf8");
const APP = "android-tv/src/gr/hotelcorali/tv";

test("finding 3: every HttpURLConnection the app opens is followed at once by setInstanceFollowRedirects(false)", () => {
  let n = 0;
  for (const f of javaFiles("android-tv/src")) {
    const lines = src(f).split("\n");
    lines.forEach((line, i) => {
      if (!/\.openConnection\(\)/.test(line)) return;
      n++;
      const next = lines.slice(i + 1).find((l) => l.trim() !== "" && !l.trim().startsWith("//")) ?? "";
      assert.match(next, /\bhttp\.setInstanceFollowRedirects\(false\);/, `${f}:${i + 1} — the statement after openConnection() must turn redirects off`);
    });
  }
  assert.ok(n >= 7, `all connections found (${n})`);
  assert.doesNotMatch(javaFiles("android-tv/src").map(src).join("\n"), /setInstanceFollowRedirects\(true\)|HttpURLConnection\.setFollowRedirects\(/);
});

test("finding 3: a 3xx is a failure, never read as the hotel server's answer", () => {
  assert.match(src(`${APP}/SetupActivity.java`), /if \(code >= 300 && code < 400\) throw new java\.io\.IOException/);
  assert.match(src(`${APP}/Tv2Client.java`), /if \(code >= 300 && code < 400\) return new Answer\(code/);
  assert.match(src(`${APP}/PrivacyAgent.java`), /if \(code >= 300 && code < 400\) return null;/);
  assert.match(src(`${APP}/DeviceSession.java`), /if \(code != 200\)/);
  assert.match(src(`${APP}/AppUpdater.java`), /getResponseCode\(\) != 200/);
  const wake = src(`${APP}/WakeService.java`);
  assert.match(wake, /observe\(Outage\.classify\(code, Outage\.looksLikeJson\(errorBody\(http\)\)\)\)/, "the 20-second check classifies a 3xx as «not reached»");
});

test("finding 1: a revoked / replaced TV forgets its previous link; Restore only inside the PMS window", () => {
  const prefs = src(`${APP}/Prefs.java`);
  const clear = prefs.slice(prefs.indexOf("void clearTv2()"), prefs.indexOf("long tv2ReportedAt()"));
  assert.match(clear, /LinkHistory\.revoke\(m\)/, "clearTv2 drops prev_* (LinkHistory.revoke)");
  assert.match(clear, /putLinks\(e, m\)/, "and writes the link keys exactly (removed keys are removed)");
  assert.match(clear, /\.remove\("setup_elapsed_end"\)\.remove\("setup_boot"\)/, "and ends any set-up window");
  const restore = prefs.slice(prefs.indexOf("boolean restorePreviousScreen("), prefs.indexOf("private java.util.Map<String, String> links()"));
  assert.match(restore, /^boolean restorePreviousScreen\(\) \{(?:\s*\/\/[^\n]*)*\s*if \(!setupAction\(TvGuard\.Action\.RESTORE\)\) return false;/, "the mode is checked first");
  assert.doesNotMatch(prefs, /last_ok_at|lastOkAt/, "no wall-clock «last contact» any more (finding 2)");
});

test("findings 2 + 5: SetupActivity gates every button / field on the mode and re-checks the gate", () => {
  const s = src(`${APP}/SetupActivity.java`);
  // every interactive view created on the screen is registered with gate(...)
  const views = [...s.matchAll(/(?:final )?(?:Button|CheckBox) (\w+) = (?:button\(|new CheckBox\()/g)].map((m) => m[1]);
  views.push("connect", "code", "server");
  assert.ok(views.length >= 10, views.join(","));
  for (const v of views) assert.match(s, new RegExp(`gate\\(TvGuard\\.Action\\.\\w+, (?:[\\w, ]*\\b)?${v}\\b`), `${v} is gated`);
  const expect: Record<string, string> = { restore: "RESTORE", baseline: "SAVE_BASELINE", wake: "OPEN_ON_WAKE", allow: "SETTINGS_INTENTS", admin: "SETTINGS_INTENTS", battery: "SETTINGS_INTENTS", adb: "ADB_CHECK", connect: "CONNECT_CODE", code: "CONNECT_CODE", server: "CONNECT_CODE", back: "INFO_BASIC" };
  for (const [v, a] of Object.entries(expect)) assert.match(s, new RegExp(`gate\\(TvGuard\\.Action\\.${a}, (?:[\\w, ]*\\b)?${v}\\b`), `${v} → ${a}`);
  // checked again at the moment of use (a window may end while a dialog is open)
  for (const a of ["RESTORE", "SAVE_BASELINE", "OPEN_ON_WAKE", "SETTINGS_INTENTS", "ADB_CHECK", "CONNECT_CODE"]) assert.match(s, new RegExp(`allowed\\(TvGuard\\.Action\\.${a}\\)`), `${a} re-checked on use`);
  assert.doesNotMatch(s, /staffWindow|final boolean staff\b/, "no gate computed once in onCreate");
  // finding 5: re-check on resume, at the window's end, and close when the gate closes; a connect ends the window
  assert.match(s, /protected void onResume\(\) \{\s*super\.onResume\(\);\s*applyGate\(\);/);
  assert.match(s, /main\.postDelayed\(recheck, /);
  assert.match(s, /next = Math\.min\(next, left \+ 100\)/, "next re-check at the end of the PMS window");
  assert.match(s, /if \(m == TvGuard\.Mode\.CLOSED\) \{ closeGate\(\); return; \}/);
  assert.match(s, /prefs\.endSetupWindow\(\); \/\/ 1\.30 \(finding 5\)/, "the window ends after a successful connect");
  assert.match(src(`${APP}/Tv2Client.java`), /if \(!before\.equals\(prefs\.screenUrl\(\)\)\) prefs\.endSetupWindow\(\);/, "and after a tv2 bind to another link");
});

test("finding 2: the offline recovery is fed by the running service only (monotonic clock, network state, reset on wake / boot)", () => {
  const w = src(`${APP}/WakeService.java`);
  assert.match(w, /Outage\.SERVICE\.observe\(r, r != Outage\.Result\.UNREACHABLE \|\| networkUp\(\), android\.os\.SystemClock\.elapsedRealtime\(\)\)/);
  assert.match(w, /NET_CAPABILITY_INTERNET/);
  assert.ok((w.match(/Outage\.SERVICE\.reset\(\)/g) ?? []).length >= 3, "screen-on, service start, boot");
  assert.match(w, /observe\(r\.optBoolean\("ok"\) \? Outage\.Result\.OK : Outage\.Result\.REJECTED\)/);
  assert.match(src(`${APP}/Prefs.java`), /Outage\.SERVICE\.recovery\(android\.os\.SystemClock\.elapsedRealtime\(\)\)/);
});

test("User-Agent: CoraliTV2/<installed versionName> (nothing on the server parses it); CoraliTV/1.15 unchanged (legacy pairing display)", () => {
  const m = src(`${APP}/MainActivity.java`);
  assert.match(m, /" CoraliTV\/1\.15 CoraliTV2\/" \+ appVersion\(\)/);
  assert.doesNotMatch(m, /CoraliTV2\/1\.28/);
});

test("follow-up decision 2: «ever bound» — set on every bind, migrated from a 1.29 link, never cleared; a revoked TV is REVOKED (a new code only)", () => {
  const prefs = src(`${APP}/Prefs.java`);
  const save = prefs.slice(prefs.indexOf("boolean saveScreen("), prefs.indexOf("boolean hasPreviousScreen()"));
  assert.match(save, /storeLinks\(m\);(?:\s*\/\/[^\n]*)*\s*p\.edit\(\)\.putBoolean\("ever_bound", true\)\.putString\("bound_host", TvGuard\.host\(url\)\)\.commit\(\);/, "every bind (redeem, tv2 bind) sets it — and the bound host");
  assert.match(prefs, /boolean stored = p\.getBoolean\("ever_bound", false\);[\s\S]{0,900}boolean bound = TvGuard\.everBound\(e\);\s*if \(bound && !stored\) p\.edit\(\)\.putBoolean\("ever_bound", true\)\.commit\(\);/, "migration: any trace of a binding → stored");
  const clear = prefs.slice(prefs.indexOf("void clearTv2()"), prefs.indexOf("long tv2ReportedAt()"));
  assert.match(clear, /everBound\(\);[^\n]*\n\s*boundHost\(\);[^\n]*\n\s*java\.util\.Map<String, String> m = links\(\);\s*LinkHistory\.revoke\(m\);/, "migrated BEFORE the link is dropped");
  assert.doesNotMatch(clear, /ever_bound/, "clearTv2 never clears it");
  assert.equal((prefs.match(/remove\("ever_bound"\)|putBoolean\("ever_bound", false\)/g) ?? []).length, 0, "nothing clears it");
  assert.match(prefs, /TvGuard\.setupMode\(configured\(\), everBound\(\), setupWindowOpen\(\), setupMaintenance\(\), /);
  assert.match(src(`${APP}/WakeService.java`), /started\.everBound\(\);[^\n]*\n\s*started\.boundHost\(\);/, "migrated at every service start (1.29 → 1.30), with the bound host");
  const guard = src(`${APP}/TvGuard.java`);
  assert.match(guard, /enum Mode \{ CLOSED, UNCONFIGURED, REVOKED, PMS_WINDOW, PMS_MAINTENANCE, OFFLINE_RECOVERY \}/);
  assert.match(guard, /case OFFLINE_RECOVERY:\s*case REVOKED: return a == Action\.CONNECT_CODE \|\| a == Action\.INFO_BASIC;/);
  assert.match(src(`${APP}/SetupActivity.java`), /m == TvGuard\.Mode\.REVOKED/, "the screen says why only a code is possible");
});

test("follow-up decision 1: an observed run of rejected checks (4xx) opens the recovery too — tracked separately from unreachable", () => {
  const o = src(`${APP}/Outage.java`);
  assert.match(o, /private final Run unreachable = new Run\(\), refused = new Run\(\);/);
  assert.match(o, /return unreachable\.ready\(elapsedNow\) \|\| refused\.ready\(elapsedNow\);/);
});

// ───────────── 2nd independent review of 1.30 (14/12/2026) ─────────────

test("2nd review finding 1: the PMS window is kept on the monotonic clock + boot identity (never the wall clock), cleared once passed", () => {
  const prefs = src(`${APP}/Prefs.java`);
  assert.doesNotMatch(prefs, /getLong\("setup_until"/, "no wall-clock window is read any more");
  assert.match(prefs, /void openSetupWindow\(long elapsedEnd, int boot, boolean maintenance\) \{\s*p\.edit\(\)\.putLong\("setup_elapsed_end", elapsedEnd\)\.putInt\("setup_boot", boot\)/);
  assert.match(prefs, /if \(TvGuard\.windowStale\(end, now, boot, cur\)[^\n]*\) endSetupWindow\(\);\s*return TvGuard\.windowOpen\(end, now, boot, cur\);/, "a passed / other-boot window is cleared");
  assert.match(prefs, /long end = setupElapsedEnd\(\), now = android\.os\.SystemClock\.elapsedRealtime\(\);/);
  assert.match(prefs, /Settings\.Global\.BOOT_COUNT/);
  const wake = src(`${APP}/WakeService.java`);
  assert.match(wake, /prefs\.openSetupWindow\(TvGuard\.setupWindowEnd\(TvGuard\.setupWindowMinutes\(value\), mono\(\)\), bootCount\(\), /);
  for (const f of javaFiles("android-tv/src")) assert.doesNotMatch(src(f), /setSetupUntil|setupUntil\(\)/, `${f}: no wall-clock window API left`);
  const guard = src(`${APP}/TvGuard.java`);
  assert.match(guard, /static boolean windowOpen\(long elapsedEnd, long elapsedNow, int windowBoot, int currentBoot\)/);
});

test("2nd review finding 3: the set-up POST is signed only for the TV's own server", () => {
  const s = src(`${APP}/SetupActivity.java`);
  assert.match(s, /final Prefs sign = origin\.equals\(prefs\.tv2Server\(\)\) \? prefs : null;/);
  assert.match(s, /post\(origin \+ "\/api\/public\/tv\/setup", sign, /);
  assert.match(s, /private static JSONObject post\(String address, Prefs signer, String body\)/);
  assert.doesNotMatch(s, /private static Prefs signer|signer = prefs/, "no static signer left over from another request");
});

test("2nd review finding 4: a TV bound before switches host only with a PMS window — checked before the request AND before saveScreen", () => {
  const s = src(`${APP}/SetupActivity.java`);
  const redeem = s.slice(s.indexOf("private void redeem()"), s.indexOf("private static String hostLocked()"));
  const before = redeem.indexOf("if (!prefs.connectAllowed(origin))"), request = redeem.indexOf("new Thread("), save = redeem.indexOf("prefs.saveScreen(");
  assert.ok(before > 0 && before < request, "checked before the request");
  const again = redeem.lastIndexOf("if (!prefs.connectAllowed(origin))");
  const mode = redeem.indexOf("if (!allowed(TvGuard.Action.CONNECT_CODE)) return;", request);
  assert.ok(again > request && again < save && mode > request && mode < save, "the mode and the host are checked again before the answer is saved (independent review NIT)");
  assert.match(s, /String locked = TvGuard\.lockedServer\(m, prefs\.boundHost\(\)\);[\s\S]{0,200}server\.setEnabled\(false\);/, "the server field is locked to the bound host");
  const prefs = src(`${APP}/Prefs.java`);
  assert.match(prefs, /boolean connectAllowed\(String server\) \{ return TvGuard\.connectAllowed\(setupMode\(\), boundHost\(\), server\); \}/);
  assert.equal((prefs.match(/remove\("bound_host"\)/g) ?? []).length, 0, "nothing clears bound_host (a revocation keeps it)");
  const clear = prefs.slice(prefs.indexOf("void clearTv2()"), prefs.indexOf("long tv2ReportedAt()"));
  assert.match(clear, /boundHost\(\);[^\n]*\n\s*java\.util\.Map<String, String> m = links\(\);\s*LinkHistory\.revoke\(m\);/, "migrated BEFORE the link is dropped");
});

test("2nd review NIT: the WebView compares host names case-insensitively", () => {
  assert.match(src(`${APP}/MainActivity.java`), /!target\.getHost\(\)\.equalsIgnoreCase\(home\.getHost\(\)\)/);
});

// ───────────── 3rd independent review of 1.30 (14/12/2026) ─────────────

test("3rd review 1a: leaving the set-up screen ends the PMS window — «Back to the screen», Back, and onStop (not a rotation, not its own Settings screen)", () => {
  const s = src(`${APP}/SetupActivity.java`);
  assert.match(s, /back\.setOnClickListener\([\s\S]{0,200}public void onClick\(View v\) \{ leaveWindow\("back button"\); finish\(\); \}/, "«Back to the screen» ends the window, then finishes");
  const onBack = s.slice(s.indexOf("public void onBackPressed()"), s.indexOf("private void redeem()"));
  assert.match(onBack, /leaveWindow\("back"\);/, "the Back key ends it");
  const onStop = s.slice(s.indexOf("protected void onStop()"));
  assert.match(onStop, /if \(TvGuard\.leaveEndsWindow\(isFinishing\(\), isChangingConfigurations\(\), ownScreenInFront\)\) leaveWindow\("left the set-up screen"\);/);
  assert.match(s, /private void leaveWindow\(String why\) \{[\s\S]{0,400}prefs\.endSetupWindow\(\);/);
  // the Settings screens the activity opens itself mark «own screen in front» (back in onResume)
  assert.match(s, /protected void onResume\(\) \{\s*super\.onResume\(\);\s*applyGate\(\);[^\n]*\n\s*ownScreenInFront = false;/);
  assert.ok((s.match(/startOwn\(/g) ?? []).length >= 5, "the permission / battery / device-admin screens go through startOwn");
  assert.doesNotMatch(s.replace(/private void startOwn\(Intent i\) \{[\s\S]*?\n {4}\}/, ""), /startActivity\(new Intent\((?:Settings|android\.provider\.Settings)\.ACTION/, "no Settings screen is opened without startOwn");
});

test("3rd review 1b / 1c / 2: SETUP_WINDOW on the TV — 0 closes now (SETUP_WINDOW:0), maintenance stored with the window, NO_BOOT_COUNT reported FAILED", () => {
  const w = src(`${APP}/WakeService.java`);
  const block = w.slice(w.indexOf(`if ("SETUP_WINDOW".equals(type))`), w.indexOf(`if ("SET_LANGUAGE".equals(type))`));
  assert.match(block, /final long value = c\.optLong\("value", -1\);/);
  assert.match(block, /String err = TvGuard\.setupWindowError\(value, bootCount\(\)\);\s*if \(err != null\) \{ report\(id, false, pm\.isInteractive\(\), err\); return; \}/, "BAD_VALUE / NO_BOOT_COUNT → FAILED, nothing stored");
  assert.match(block, /if \(TvGuard\.setupWindowClose\(value\)\) \{\s*prefs\.endSetupWindow\(\);/, "value 0 ends the window");
  assert.match(block, /prefs\.openSetupWindow\(TvGuard\.setupWindowEnd\(TvGuard\.setupWindowMinutes\(value\), mono\(\)\), bootCount\(\), TvGuard\.setupWindowMaintenance\(value\)\);/);
  assert.match(block, /"SETUP_WINDOW:" \+ value/, "the exact value is echoed (the PMS's proof)");
  const prefs = src(`${APP}/Prefs.java`);
  assert.match(prefs, /void openSetupWindow\(long elapsedEnd, int boot, boolean maintenance\) \{\s*p\.edit\(\)\.putLong\("setup_elapsed_end", elapsedEnd\)\.putInt\("setup_boot", boot\)\.putBoolean\("setup_maintenance", maintenance\)/);
  assert.match(prefs, /void endSetupWindow\(\) \{ p\.edit\(\)\.remove\("setup_elapsed_end"\)\.remove\("setup_boot"\)\.remove\("setup_maintenance"\)/);
  assert.match(prefs, /TvGuard\.setupMode\(configured\(\), everBound\(\), setupWindowOpen\(\), setupMaintenance\(\), /);
  const clear = prefs.slice(prefs.indexOf("void clearTv2()"), prefs.indexOf("long tv2ReportedAt()"));
  assert.match(clear, /\.remove\("setup_maintenance"\)/);
});

test("3rd review 3: every boot ends a stored window (BOOT_COUNT may be stuck) — receiver and the service's boot start", () => {
  const b = src(`${APP}/BootReceiver.java`);
  assert.match(b, /if \(!Intent\.ACTION_MY_PACKAGE_REPLACED\.equals\(action\)\) prefs\.endSetupWindow\(\);/, "before the not-set-up early return");
  assert.ok(b.indexOf("prefs.endSetupWindow()") < b.indexOf("if (!prefs.configured())"));
  const w = src(`${APP}/WakeService.java`);
  assert.match(w, /if \(intent != null && intent\.getBooleanExtra\("boot", false\)\) \{[\s\S]{0,300}new Prefs\(this\)\.endSetupWindow\(\);/);
});

test("3rd review 4: «network up» needs a VALIDATED internet network; a 429 / a 403 without the server's JSON is «not reached»", () => {
  const w = src(`${APP}/WakeService.java`);
  assert.match(w, /nc\.hasCapability\(android\.net\.NetworkCapabilities\.NET_CAPABILITY_INTERNET\)\s*&& nc\.hasCapability\(android\.net\.NetworkCapabilities\.NET_CAPABILITY_VALIDATED\)/);
  assert.match(w, /observe\(Outage\.classify\(code, Outage\.looksLikeJson\(errorBody\(http\)\)\)\)/);
  assert.match(src(`${APP}/Outage.java`), /if \(httpCode == 429\) return Result\.UNREACHABLE;/);
});

test("3rd review 5: a redeem saves only a link on the host the code was redeemed at (bound_host can never follow another host)", () => {
  const s = src(`${APP}/SetupActivity.java`);
  assert.match(s, /if \(r\.optBoolean\("ok"\) && TvGuard\.redeemLinkAllowed\(r\.optString\("url"\), origin\)\)/);
  assert.match(src(`${APP}/LinkHistory.java`), /TvGuard\.redeemLinkAllowed\(url, origin\)/, "saveScreen (every bind) refuses a cross-host link too");
});

test("3rd review 6: the start-up log only in a PMS window, the installation id prefix only on a fresh install / in a PMS window", () => {
  const s = src(`${APP}/SetupActivity.java`);
  assert.match(s, /gate\(TvGuard\.Action\.INFO_DIAG, bootLogTitle, bootLog\);/);
  assert.match(s, /gate\(TvGuard\.Action\.INFO_INSTALL, installLine\);/);
  // their text is filled only while allowed (never left in a hidden view)
  assert.match(s, /bootLog\.setText\(diag \? /);
  assert.match(s, /installLine\.setText\(inst \? /);
  assert.doesNotMatch(s.slice(s.indexOf("protected void onCreate("), s.indexOf("private void gate(")), /BootLog\.tail\(|installId\(\)\.substring/, "nothing read into the screen in onCreate");
  const guard = src(`${APP}/TvGuard.java`);
  assert.match(guard, /case OFFLINE_RECOVERY:\s*case REVOKED: return a == Action\.CONNECT_CODE \|\| a == Action\.INFO_BASIC;/);
  assert.match(guard, /case UNCONFIGURED: return a != Action\.RESTORE && a != Action\.SAVE_BASELINE && a != Action\.INFO_DIAG;/);
  assert.match(guard, /case PMS_MAINTENANCE: return a != Action\.SAVE_BASELINE;/);
});
