import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { ACK_TIMEOUT_MS, APP_UPDATE_ACK_MS, expiredStatus, reportStatus, TV_APP_LATEST, TV_APP_PILOT } from "../scripts/tv-command-core.mjs";

test("the latest Corali TV build named by the PMS is the file in public/downloads (hash)", () => {
  const sha = createHash("sha256").update(readFileSync(`public/downloads/${TV_APP_LATEST.file}`)).digest("hex");
  assert.equal(TV_APP_LATEST.sha256, sha);
});

test("v207 PILOT 1.25: a test update of 1.24 only (26 from 25); no hash and no file until the hotel-signed build is approved; never TV_APP_LATEST", () => {
  assert.deepEqual({ v: TV_APP_PILOT.versionCode, from: TV_APP_PILOT.fromVersion, name: TV_APP_PILOT.name }, { v: 26, from: 25, name: "1.25" });
  if (TV_APP_PILOT.sha256 === "") {
    assert.equal(existsSync(`public/downloads/${TV_APP_PILOT.file}`), false, "no unsigned / unapproved pilot file is published");
  } else {
    assert.equal(createHash("sha256").update(readFileSync(`public/downloads/${TV_APP_PILOT.file}`)).digest("hex"), TV_APP_PILOT.sha256, "the file has exactly the pinned hash");
  }
  assert.equal(existsSync("public/downloads/corali-tv-1.23.apk"), false, "the 1.23 (path install, fails on Android 11) is no longer published");
  assert.notEqual(TV_APP_LATEST.file, TV_APP_PILOT.file);
  assert.equal(TV_APP_LATEST.versionCode, 21);
});

test("APP_UPDATE is EXECUTED only when the restarted app reports the target versionCode", () => {
  const cmd = { status: "DELIVERED", command: "APP_UPDATE", value: 21 };
  assert.equal(reportStatus(cmd, { status: "EXECUTED", version: 21 }), "EXECUTED");
  assert.equal(reportStatus(cmd, { status: "EXECUTED", version: 22 }), "EXECUTED");
  assert.equal(reportStatus(cmd, { status: "EXECUTED", version: 20 }), "FAILED");
  assert.equal(reportStatus(cmd, { status: "EXECUTED" }), "FAILED");
  assert.equal(reportStatus(cmd, { status: "FAILED", version: 21, error: "HASH_MISMATCH" }), "FAILED");
  assert.equal(reportStatus({ ...cmd, status: "EXECUTED" }, { status: "EXECUTED", version: 21 }), null);
});

test("APP_UPDATE waits APP_UPDATE_ACK_MS (60 minutes) for its report; screen commands keep 2 minutes", () => {
  const at = 1_000_000;
  const later = at + ACK_TIMEOUT_MS + 1;
  assert.equal(expiredStatus({ status: "DELIVERED", expires_at: at * 10, delivered_at: at, command: "APP_UPDATE" }, later), "DELIVERED");
  assert.equal(expiredStatus({ status: "DELIVERED", expires_at: at * 10, delivered_at: at, command: "APP_UPDATE" }, at + APP_UPDATE_ACK_MS), "UNVERIFIED");
  assert.equal(expiredStatus({ status: "DELIVERED", expires_at: at * 10, delivered_at: at, command: "SCREEN_ON" }, later), "UNVERIFIED");
});
