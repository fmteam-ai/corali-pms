// CORALI TV — Post-Certification Final Quality Gate, item 1: the automatic check-out cleanup is certified for ONE exact
// scope — model, firmware, Corali TV version, account-cleanup APK (version + SHA-256), PMS environment. Any change
// invalidates the certification until a new supervised trial; the 4/12 Xiaomi 113 certification (recorded before the
// APK was reported) stays valid exactly as it is.
import { test } from "node:test";
import assert from "node:assert/strict";
import { capabilityRelevantChange, componentKey, effectiveCapabilities, parseReportedCaps, scopeDiff } from "../scripts/tv2-core.mjs";

const FW = "Xiaomi/river/river:14/UKN1.240806.017/V816.0.26.6.4.7.URTMIXM:user/release-keys";
const SHA = "702b16c5af94389cf6ab1aaf4fbe5ed96760e81fe35ef550c624d54961dfd27c";
const OTHER = "f".repeat(64);
const caps = (component?: unknown) => ({ privacy_cleanup: { mechanisms: ["self_adb"], permission: true, ...(component === undefined ? {} : { component }) } });
const row = (x: Record<string, unknown>) => ({ capability: "privacy_cleanup", mechanism: "self_adb", build_fingerprint: FW, result: "PASS", approved_at: 2, approved_by: "1", by_user: "1", approval_mode: "owner_verified", at: 1, id: 1, evidence_json: JSON.stringify(x) });
// the evidence the 4/12 approval wrote (confirmCleanupTrial before the quality gate): no component, no environment
const LEGACY = row({ deviceId: "d", appVersion: 29, measuredProof: true, proof: { kind: "cleanup_trial", jobId: 7 } });
const state = (e: unknown[], device: Record<string, unknown>) => effectiveCapabilities({ device: { caps: undefined, buildFingerprint: FW, ...device }, profileMatched: true, evidence: e as Record<string, unknown>[] }).privacy_cleanup;

test("Q1. component key: versionCode + SHA-256 (lower-case hex) or none; anything else is «not reported»", () => {
  assert.equal(componentKey({ versionCode: 1, sha256: SHA }), `v1:${SHA}`);
  assert.equal(componentKey("none"), "none");
  assert.equal(componentKey(`v1:${SHA}`), `v1:${SHA}`, "the stored form reads back");
  for (const bad of [{ versionCode: 0, sha256: SHA }, { versionCode: 1, sha256: SHA.toUpperCase() }, { versionCode: 1, sha256: "ab" }, "v1:x", 5, null, {}]) assert.equal(componentKey(bad), undefined, JSON.stringify(bad));
  assert.equal(parseReportedCaps(caps({ versionCode: 3, sha256: SHA })).privacy_cleanup.component, `v3:${SHA}`);
  assert.equal("component" in parseReportedCaps(caps()).privacy_cleanup, false, "an app older than 1.29 reports none");
});

test("Q2. the 4/12 Xiaomi 113 certification is undisturbed: same app 29, no APK report, test environment → VERIFIED", () => {
  assert.equal(scopeDiff(LEGACY, { appVersion: 29, environment: "test" }, parseReportedCaps(caps()).privacy_cleanup), "");
  assert.equal(state([LEGACY], { caps: caps(), appVersion: 29, environment: "test" }).state, "SUPPORTED_VERIFIED");
});

test("Q3. every change of scope invalidates it (until a new supervised trial), each with its own reason", () => {
  const cases: [string, Record<string, unknown>, RegExp][] = [
    ["APP", { caps: caps(), appVersion: 30, environment: "test" }, /άλλη έκδοση Corali TV/],
    ["COMPONENT", { caps: caps({ versionCode: 1, sha256: SHA }), appVersion: 29, environment: "test" }, /άλλο πρόσθετο λογαριασμών/],
    ["ENV", { caps: caps(), appVersion: 29, environment: "production" }, /άλλο περιβάλλον PMS/],
  ];
  for (const [code, device, reason] of cases) {
    assert.equal(scopeDiff(LEGACY, device, parseReportedCaps(device.caps).privacy_cleanup), code);
    const s = state([LEGACY], device);
    assert.notEqual(s.state, "SUPPORTED_VERIFIED", code);
    assert.match(s.reason, reason, code);
  }
});

test("Q4. a 1.29+ certification names its APK: another version, another SHA-256, the APK removed, or no report → not verified", () => {
  const ev = row({ appVersion: 30, measuredProof: true, proof: { kind: "cleanup_trial" }, component: `v1:${SHA}`, environment: "test" });
  const dev = (component?: unknown) => ({ caps: caps(component), appVersion: 30, environment: "test" });
  assert.equal(state([ev], dev({ versionCode: 1, sha256: SHA })).state, "SUPPORTED_VERIFIED");
  for (const c of [{ versionCode: 2, sha256: SHA }, { versionCode: 1, sha256: OTHER }, "none", undefined]) assert.notEqual(state([ev], dev(c)).state, "SUPPORTED_VERIFIED", JSON.stringify(c));
  // a trial run with NO component (accounts switch off) certifies only «no component»: installing one later invalidates it
  const none = row({ appVersion: 30, measuredProof: true, proof: { kind: "cleanup_trial" }, component: "none", environment: "test" });
  assert.equal(state([none], dev("none")).state, "SUPPORTED_VERIFIED");
  assert.notEqual(state([none], dev({ versionCode: 1, sha256: SHA })).state, "SUPPORTED_VERIFIED");
});

test("Q5. a typed record naming the scope never certifies (only the PMS-recorded, TV-measured trial does)", () => {
  const typed = row({ appVersion: 29, proof: { kind: "cleanup_trial" } });
  assert.notEqual(state([typed], { caps: caps(), appVersion: 29, environment: "test" }).state, "SUPPORTED_VERIFIED");
});

test("Q6. another APK (or none) reported is a relevant change: pending clearing is re-checked at once", () => {
  const p = { buildFingerprint: FW, model: "m", manufacturer: "x" };
  assert.equal(capabilityRelevantChange({ ...p, caps: caps({ versionCode: 1, sha256: SHA }) }, { ...p, caps: caps({ versionCode: 1, sha256: OTHER }) }), true);
  assert.equal(capabilityRelevantChange({ ...p, caps: caps({ versionCode: 1, sha256: SHA }) }, { ...p, caps: caps("none") }), true);
  assert.equal(capabilityRelevantChange({ ...p, caps: caps({ versionCode: 1, sha256: SHA }) }, { ...p, caps: caps({ versionCode: 1, sha256: SHA }) }), false);
  assert.equal(capabilityRelevantChange({ ...p, caps: caps() }, { ...p, caps: caps() }), false, "the legacy TV: nothing changes");
});
