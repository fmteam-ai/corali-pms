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
  // 5th review (LOW 3): the monotonic end, with a Settings detour's cap applied (setupEffectiveEnd → setupElapsedEnd)
  assert.match(prefs, /long end = setupEffectiveEnd\(\), now = android\.os\.SystemClock\.elapsedRealtime\(\);/);
  assert.match(prefs, /long setupEffectiveEnd\(\) \{\s*return TvGuard\.cappedWindowEnd\(setupElapsedEnd\(\), setupBoot\(\), /);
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
  // 5th review (LOW 2): a maintenance window allows only what a technician needs in an occupied room
  assert.match(guard, /case PMS_MAINTENANCE: return a == Action\.CONNECT_CODE \|\| a == Action\.INFO_BASIC \|\| a == Action\.ADB_CHECK \|\| a == Action\.OPEN_ON_WAKE;/);
});

// ───────────── 4th independent review of 1.30 (14/12/2026) ─────────────

test("4th review MED 1a: a finishing set-up screen that is destroyed ends the window (MainActivity singleTask cleared it during a Settings detour)", () => {
  const s = src(`${APP}/SetupActivity.java`);
  const onDestroy = s.slice(s.indexOf("protected void onDestroy()"), s.indexOf("protected void onResume()"));
  assert.match(onDestroy, /if \(TvGuard\.destroyEndsWindow\(isFinishing\(\), isChangingConfigurations\(\)\)\) leaveWindow\("set-up screen closed"\);/);
  assert.ok(onDestroy.indexOf("destroyEndsWindow") < onDestroy.indexOf("super.onDestroy()"), "before super.onDestroy()");
});

test("4th review MED 1b: the set-up screen marks «entered» for the open window; MainActivity in front ends that window", () => {
  const s = src(`${APP}/SetupActivity.java`);
  const gate = s.slice(s.indexOf("private void applyGate()"), s.indexOf("private void closeGate()"));
  assert.match(gate, /if \(TvGuard\.pmsWindow\(m\)\) prefs\.markSetupEntered\(\);/, "every gate check inside a PMS window ties the marker to it");
  const main = src(`${APP}/MainActivity.java`);
  const onResume = main.slice(main.indexOf("protected void onResume()"), main.indexOf("protected void onPause()"));
  assert.match(onResume, /if \(prefs\.endWindowAfterSetup\(\)\) BootLog\.add\(this, "set-up window ended: welcome screen in front"\);/);
  assert.ok(onResume.indexOf("endWindowAfterSetup") < onResume.indexOf("if (prefs.boundElsewhere())"), "first, before any early return");
  const prefs = src(`${APP}/Prefs.java`);
  assert.match(prefs, /void markSetupEntered\(\) \{[\s\S]{0,300}putLong\("setup_entered_end", setupElapsedEnd\(\)\)\.putInt\("setup_entered_boot", setupBoot\(\)\)/);
  assert.match(prefs, /boolean endWindowAfterSetup\(\) \{[\s\S]{0,300}TvGuard\.enteredThisWindow\(p\.getLong\("setup_entered_end", 0\), p\.getInt\("setup_entered_boot", -1\), setupElapsedEnd\(\), setupBoot\(\)\)/);
  assert.match(prefs, /void openSetupWindow\(long elapsedEnd, int boot, boolean maintenance\) \{[\s\S]{0,300}\.putLong\("setup_entered_end", keepEnteredMark\(\) \? elapsedEnd : 0\)\.putInt\("setup_entered_boot", keepEnteredMark\(\) \? boot : -1\)\.commit\(\);/, "a re-opened window keeps the marker only if it extends an open, entered one");
  assert.match(prefs, /private boolean keepEnteredMark\(\) \{\s*return TvGuard\.keepEnteredMark\(p\.getLong\("setup_entered_end", 0\), p\.getInt\("setup_entered_boot", -1\),\s*setupElapsedEnd\(\), setupBoot\(\), android\.os\.SystemClock\.elapsedRealtime\(\), bootCount\(\)\);/);
  // every way a window ends drops the markers too
  assert.match(prefs, /void endSetupWindow\(\) \{ p\.edit\(\)[^\n]*\.remove\("setup_entered_end"\)\.remove\("setup_entered_boot"\)\.remove\("setup_detour_at"\)\.remove\("setup_detour_boot"\)/);
  const clear = prefs.slice(prefs.indexOf("void clearTv2()"), prefs.indexOf("long tv2ReportedAt()"));
  assert.match(clear, /\.remove\("setup_entered_end"\)\.remove\("setup_entered_boot"\)\.remove\("setup_detour_at"\)\.remove\("setup_detour_boot"\)/);
});

test("4th review MED 1c: the Settings detour is capped at 5 minutes — checked on every guard evaluation", () => {
  const s = src(`${APP}/SetupActivity.java`);
  // 6th review (LOW): the cap is written only once the Settings screen really opened (startActivity returned)
  assert.match(s, /private void startOwn\(Intent i\) \{\s*ownScreenInFront = true;\s*try \{\s*startActivity\(i\);\s*\} catch \(RuntimeException e\) \{\s*ownScreenInFront = false;\s*throw e;\s*\}\s*(?:\/\/[^\n]*\n\s*)*prefs\.markSetupDetour\(\);\s*\}/);
  assert.match(s, /protected void onResume\(\) \{\s*super\.onResume\(\);\s*applyGate\(\);[^\n]*\n\s*ownScreenInFront = false;[^\n]*\n\s*if \(prefs != null\) prefs\.endSetupDetour\(\);/, "back in time: the detour ends (after the gate saw an expired one)");
  const prefs = src(`${APP}/Prefs.java`);
  const open = prefs.slice(prefs.indexOf("boolean setupWindowOpen()"), prefs.indexOf("long setupWindowLeftMs()"));
  assert.match(open, /TvGuard\.detourExpired\(p\.getLong\("setup_detour_at", 0\), p\.getInt\("setup_detour_boot", -1\), now, cur\)/);
  assert.match(prefs, /void markSetupDetour\(\) \{[\s\S]{0,300}putLong\("setup_detour_at", android\.os\.SystemClock\.elapsedRealtime\(\)\)\.putInt\("setup_detour_boot", bootCount\(\)\)/);
  assert.match(src(`${APP}/TvGuard.java`), /static final long DETOUR_MAX_MS = 5 \* 60_000L;/);
});

test("4th review LOW 1: the offline recovery's note follows Outage.SERVICE.rejected() (a refused link is not «the server does not answer»)", () => {
  const s = src(`${APP}/SetupActivity.java`);
  const gate = s.slice(s.indexOf("private void applyGate()"), s.indexOf("private void closeGate()"));
  assert.match(gate, /if \(m == TvGuard\.Mode\.OFFLINE_RECOVERY\) \{\s*(?:\/\/[^\n]*\s*)*String\[\] n = TvGuard\.offlineRecoveryNote\(Outage\.SERVICE\.rejected\(\)\);\s*modeNote\.setText\(Prefs\.t\(n\[0\], n\[1\]\)\);/);
  assert.doesNotMatch(gate, /Ο server του ξενοδοχείου δεν απαντά/, "the text lives in TvGuard (JVM-tested), not hard-coded here");
  const o = src(`${APP}/Outage.java`);
  assert.match(o, /refused\.clear\(\);\s*unreachable\.add\(elapsed\);\s*rejected = false;/, "an unreachable check clears «rejected»");
});

// ───────────── 5th independent review of 1.30 (14/12/2026) ─────────────

test("5th review LOW 2: a maintenance window (guest in the room) — no restore, no Android Settings, no host switch, no diagnostics", () => {
  const guard = src(`${APP}/TvGuard.java`);
  assert.match(guard, /case PMS_MAINTENANCE: return a == Action\.CONNECT_CODE \|\| a == Action\.INFO_BASIC \|\| a == Action\.ADB_CHECK \|\| a == Action\.OPEN_ON_WAKE;/);
  assert.doesNotMatch(guard, /case PMS_MAINTENANCE: return a != Action\.SAVE_BASELINE;/);
  // the code only for the host of the last binding, and the server field locked to it (like the offline recovery)
  const connect = guard.slice(guard.indexOf("static boolean connectAllowed("), guard.indexOf("static String lockedServer("));
  assert.match(connect, /case PMS_WINDOW: return true;/);
  assert.match(connect, /case PMS_MAINTENANCE:\s*case OFFLINE_RECOVERY:\s*case REVOKED: return h\.equals\(lockedHost\(boundHost\)\);/);
  assert.match(guard, /static String lockedServer\(Mode mode, String boundHost\) \{\s*return mode == Mode\.PMS_MAINTENANCE \|\| mode == Mode\.OFFLINE_RECOVERY \|\| mode == Mode\.REVOKED \? "https:\/\/" \+ lockedHost\(boundHost\) : null;/);
  // the restore runs only if the mode allows it (re-checked in Prefs, not only by the disabled button)
  assert.match(src(`${APP}/Prefs.java`), /if \(!setupAction\(TvGuard\.Action\.RESTORE\)\) return false;/);
});

test("5th review LOW 3: a Settings detour caps the window at its start + 5′ (persisted with the boot) — coming back in time does not restore the rest", () => {
  const prefs = src(`${APP}/Prefs.java`);
  const mark = prefs.slice(prefs.indexOf("void markSetupDetour()"), prefs.indexOf("void endSetupDetour()"));
  assert.match(mark, /TvGuard\.detourCap\(/, "the cap is set when the detour starts");
  assert.match(mark, /putLong\("setup_cap_end", /);
  assert.match(mark, /putInt\("setup_cap_boot", /);
  const end = prefs.slice(prefs.indexOf("void endSetupDetour()"), prefs.indexOf("boolean setupWindowOpen()"));
  assert.doesNotMatch(end, /setup_cap_/, "coming back clears the detour, never the cap");
  assert.match(prefs, /long setupEffectiveEnd\(\) \{\s*return TvGuard\.cappedWindowEnd\(setupElapsedEnd\(\), setupBoot\(\), p\.getLong\("setup_cap_end", 0\), p\.getInt\("setup_cap_boot", -1\)\);/);
  const open = prefs.slice(prefs.indexOf("boolean setupWindowOpen()"), prefs.indexOf("long setupWindowLeftMs()"));
  assert.match(open, /long end = setupEffectiveEnd\(\)/, "every guard evaluation uses the capped end");
  assert.match(prefs, /long setupWindowLeftMs\(\) \{\s*return setupWindowOpen\(\) \? Math\.max\(0, setupEffectiveEnd\(\) - /);
  // every way a window ends drops the cap too
  assert.match(prefs, /void endSetupWindow\(\) \{ p\.edit\(\)[^\n]*\.remove\("setup_cap_end"\)\.remove\("setup_cap_boot"\)/);
  const clear = prefs.slice(prefs.indexOf("void clearTv2()"), prefs.indexOf("long tv2ReportedAt()"));
  assert.match(clear, /\.remove\("setup_cap_end"\)\.remove\("setup_cap_boot"\)/);
  const openWin = prefs.slice(prefs.indexOf("void openSetupWindow("), prefs.indexOf("private boolean keepEnteredMark()"));
  assert.match(openWin, /p\.edit\(\)\.remove\("setup_cap_end"\)\.remove\("setup_cap_boot"\)\.commit\(\);/, "a new window from the PMS starts without the old cap");
});

test("5th review NIT 5: the REVOKED note follows boundElsewhere() (an unknown server is not «revoked by the PMS»)", () => {
  const s = src(`${APP}/SetupActivity.java`);
  const gate = s.slice(s.indexOf("private void applyGate()"), s.indexOf("private void closeGate()"));
  assert.match(gate, /\} else if \(m == TvGuard\.Mode\.REVOKED\) \{\s*(?:\/\/[^\n]*\s*)*String\[\] n = TvGuard\.revokedNote\(prefs\.boundElsewhere\(\)\);\s*modeNote\.setText\(Prefs\.t\(n\[0\], n\[1\]\)\);/);
  assert.doesNotMatch(gate, /ακυρώθηκε από το PMS/, "the text lives in TvGuard (JVM-tested)");
  assert.match(src(`${APP}/TvGuard.java`), /Η TV είχε συνδεθεί σε άγνωστο server — χρειάζεται νέος κωδικός από το PMS του ξενοδοχείου\./);
});

test("5th review NIT 7: in a PMS window the note says that leaving the screen closes it (a new opening from the PMS is needed)", () => {
  const s = src(`${APP}/SetupActivity.java`);
  const gate = s.slice(s.indexOf("private void applyGate()"), s.indexOf("private void closeGate()"));
  assert.match(gate, /String\[\] n = TvGuard\.pmsWindowNote\(m == TvGuard\.Mode\.PMS_MAINTENANCE\);\s*modeNote\.setText\(Prefs\.t\(n\[0\], n\[1\]\)\);/);
  assert.doesNotMatch(gate, /"Η ρύθμιση άνοιξε από το PMS\."/, "no bare note without the leave line");
  const guard = src(`${APP}/TvGuard.java`);
  assert.match(guard, /Αν βγείτε από εδώ, η ρύθμιση κλείνει· για να ξανανοίξει χρειάζεται νέο άνοιγμα από το PMS\./);
});

test("6th review: a Settings button whose screen does not exist never caps the window; the README and the TV note match the rules", () => {
  const s = src(`${APP}/SetupActivity.java`);
  const own = s.slice(s.indexOf("private void startOwn(Intent i)"), s.indexOf("private void redeem()"));
  assert.ok(own.indexOf("startActivity(i)") < own.indexOf("prefs.markSetupDetour()"), "markSetupDetour after a successful startActivity");
  assert.doesNotMatch(own.slice(0, own.indexOf("startActivity(i)")), /markSetupDetour/, "nothing is written before the screen opened");
  const readme = src("android-tv/README.md");
  assert.doesNotMatch(readme, /everything but «Save baseline»/, "the README no longer describes the old maintenance rules");
  assert.match(readme, /maintenance window[^.]*only a new code on the bound host/i);
  assert.match(readme, /5′ cap|5-minute cap|5 minutes/);
  assert.match(src(`${APP}/TvGuard.java`), /Από τη στιγμή που ανοίγει οθόνη ρυθμίσεων Android, η ρύθμιση κλείνει το πολύ σε 5′ — ακόμη κι αν επιστρέψετε νωρίτερα\./);
});
