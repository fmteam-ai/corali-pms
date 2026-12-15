import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// owner 15/12/2026: the guest account must be removed automatically whatever language the TV is in. The account-screen
// packs read Greek and English; a TV left in fr/de/it/es is put back to English before the account step.
test("PrivacyAgent: a non el/en TV goes to English (read back) before the account cleanup, only when removal is on", () => {
  const src = readFileSync("android-tv/src/gr/hotelcorali/tv/PrivacyAgent.java", "utf8");
  const call = src.indexOf('if (task.optBoolean("removeAccounts", false) && fwGuard.isEmpty() && !android.os.Build.FINGERPRINT.equals(prefs.accountUiRevoked())) {');
  assert.match(src, /packLanguage\(ctx, accDir\);\s*String langAfter = WakeService\.systemLocale\(\);\s*if \(!langAfter\.equals\(langBefore\)\) report\.put\("accountLanguage", langBefore \+ "->" \+ langAfter\);/);
  assert.ok(call > 0);
  assert.ok(call < src.indexOf("ar = AccountCleanup.run("), "before the account step");
  assert.match(src, /return l\.startsWith\("el"\) \|\| l\.startsWith\("en"\);/);
  assert.match(src, /SelfAdbProbe\.setLocale\(apk, "en-US"\)/); // the allow-listed LocaleTool command, nothing else
  assert.match(src, /while \(!packLanguageOk\(WakeService\.systemLocale\(\)\) && android\.os\.SystemClock\.elapsedRealtime\(\) < until\)/);
  assert.match(src, /if \(packLanguageOk\(now\)\) return;/); // a Greek / English TV is not touched
});
