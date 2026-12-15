// owner 15/12/2026: at check-out the TV leaves no guest data and no guest app — apps the guest installed are removed
// automatically (Corali TV 1.32), never an app of the baseline, never a protected-prefix one (staff).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { agentOutcome, cleanupState, APPROVED_PACKAGES } from "../scripts/tv-privacy-core.mjs";

const report = (guestApps: unknown[], prot: Record<string, unknown> = {}) => ({
  jobId: 1, leaseToken: "x", adb: "PASS", baseline: true, baselineState: "VALID",
  results: APPROVED_PACKAGES.map((p) => ({ package: p, status: "CLEARED_LOCAL" })), guestApps, guestAppsRead: true, cache: true,
  accounts: 0, profiles: 0, bluetooth: 0, welcome: true, agent: 29, profileRemoval: "NONE", accountRemoval: "NONE",
  protected: { hotelAccount: "PRESENT", hotelAccounts: 1, network: "SAME", lock: "SAME", lockNow: "LOCKED", lockBase: "LOCKED", apps: "SAME", protectedGuestApps: 0, ambient: "SAME", internet: "VALIDATED", ...prot },
});
const outcome = (r: unknown) => agentOutcome(r, { v2: true, identity: "VERIFIED", policy: "NONE", lockState: "LOCKED" });

test("a guest app REMOVED by the TV is kept as REMOVED and the room is READY (verified clean)", () => {
  const out = outcome(report([{ package: "com.spotify.tv.android", status: "REMOVED" }]));
  assert.equal(out.status, "READY", JSON.stringify(out));
  assert.deepEqual(out.checks.guestApps, [{ package: "com.spotify.tv.android", status: "REMOVED" }]);
  assert.equal(cleanupState({ status: out.status, error_code: out.code, checks: { ...out.checks, pending: out.pending } }).state, "VERIFIED_CLEAN");
});

test("removal failed but data cleared → still READY (no guest data); nothing done → retried; protected-prefix app → staff", () => {
  assert.equal(outcome(report([{ package: "com.spotify.tv.android", status: "CLEARED_LOCAL" }])).status, "READY");
  const failed = outcome(report([{ package: "com.spotify.tv.android", status: "FAILED" }]));
  assert.equal(failed.status, "RETRY_PENDING");
  assert.ok(failed.pending.includes("GUEST_APPS"));
  assert.equal(outcome(report([{ package: "com.spotify.tv.android", status: "SOMETHING" }])).status, "RETRY_PENDING"); // unknown → FAILED
  const prot = outcome(report([], { protectedGuestApps: 1 }));
  assert.equal(prot.status, "NEEDS_STAFF");
  assert.ok(prot.pending.includes("PROTECTED_GUEST_APP"));
});

test("TV 1.32: data cleared first, then the app removed — only when the PMS asks; only non-baseline, non-protected apps", () => {
  const src = readFileSync("android-tv/src/gr/hotelcorali/tv/PrivacyAgent.java", "utf8");
  assert.match(src, /boolean removeGuestApps = task\.optBoolean\("removeGuestApps", false\);/);
  const clear = src.indexOf('boolean cleared = PrivacyParse.success(run(dir, "shell:pm clear " + p));');
  const rm = src.indexOf('boolean removed = removeGuestApps && duringStay && PrivacyParse.success(run(dir, "shell:pm uninstall --user 0 " + p));');
  assert.ok(clear > 0 && rm > clear, "clear, then uninstall");
  assert.match(src, /for \(String p : PrivacyParse\.minus\(third, strings\(base\.optJSONArray\("packages"\)\)\)\) \{\s*if \(APPS\.contains\(p\)\) continue;\s*if \(SelfAdbProbe\.protectedPackage\(p\)\) protectedGuest\+\+; else guest\.add\(p\);/);
  assert.match(readFileSync("scripts/tv-agent-privacy.mjs", "utf8"), /uninstall: un, \.\.\.guestAppsWindow, installId:/);
  const ui = readFileSync("app/pms/tv/privacy-manager.tsx", "utf8");
  assert.match(ui, /if \(!u && auto\?\.status === "REMOVED"\) return <li key=\{p\}><code>\{p\}<\/code> <small className="credit">\{T\.autoRemoved\}<\/small><\/li>;/);
});
