// v207 final validation plan (owner 4/12/2026), item 4: the switches that let a TV remove guest accounts / profiles and
// the hotel's protected / classified Google accounts change only with the OWNER's fresh password + 2FA code. The
// normal automatic check-out never asks for any verification.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { OWNER_2FA_ACTIONS, needsOwner2fa } from "../lib/tv-privacy-owner-actions.ts";

const route = readFileSync("app/api/pms/tv-privacy/route.ts", "utf8");

test("O2FA-1: exactly the removal switches and the hotel-account actions need the owner's 2FA", () => {
  assert.deepEqual([...OWNER_2FA_ACTIONS].sort(), ["classifyAccount", "protectIdentity", "removeAccounts", "removeProfiles", "unprotectIdentity"]);
  for (const a of OWNER_2FA_ACTIONS) assert.equal(needsOwner2fa(a), true, a);
  // reception / housekeeping work and the general clearing switch stay as they were
  for (const a of ["room", "rooms", "review", "review_departure", "retry", "ack_identity"]) assert.equal(needsOwner2fa(a), false, a);
});

test("O2FA-2: the route checks owner + step-up (2FA required) BEFORE any of these actions changes anything", () => {
  const guard = route.indexOf("if (needsOwner2fa(x.action)) {");
  assert.ok(guard > 0);
  assert.match(route.slice(guard, guard + 600), /if \(u\.role !== "owner"\) return Response\.json\(\{ ok: false, error: "OWNER_VERIFICATION_REQUIRED" \}, \{ status: 403 \}\);\s*const why = await verifyStepUp\([\s\S]*?\{ requireSecondFactor: true \}\);\s*if \(why\) return/);
  for (const sql of ["privacy_remove_profiles=$3", "privacy_remove_accounts=$3", "addProtectedIdentity(db()", "removeProtectedIdentity(db()", "classifyRoomAccount(u.ownerId"]) {
    const at = route.indexOf(sql);
    assert.ok(at > guard, `${sql} runs only after the owner check`);
  }
  // every one of them accepts the step-up field (else zod would strip it)
  for (const a of OWNER_2FA_ACTIONS) assert.match(route, new RegExp(`z\\.object\\(\\{ stepUp, action: z\\.literal\\("${a}"\\)`));
});

test("O2FA-3: a password alone never passes when 2FA is required; the step-up is never logged", () => {
  const step = readFileSync("lib/step-up.ts", "utf8");
  assert.match(step, /if \(ok && !u\.totp_confirmed_at && opts\.requireSecondFactor\) \{ ok = false; reason = "SECOND_FACTOR_NOT_ENABLED"; \}/);
  const redact = readFileSync("lib/audit-redact.ts", "utf8");
  assert.match(redact, /step_\?up/);
});

test("O2FA-4: the automatic check-out path (TV ↔ PMS) has no owner verification anywhere", () => {
  for (const f of ["scripts/tv-agent-privacy.mjs", "scripts/tv-privacy-core.mjs", "scripts/tv-privacy-checkin.mjs"]) {
    const s = readFileSync(f, "utf8");
    assert.doesNotMatch(s, /verifyStepUp|ownerVerified|OWNER_VERIFICATION|stepUp/, f);
  }
});

test("O2FA-5: the PMS page sends the step-up only with these actions and clears it after each call", () => {
  const ui = readFileSync("app/pms/tv/privacy-manager.tsx", "utf8");
  assert.match(ui, /const sensitive = needsOwner2fa\(/);
  assert.match(ui, /JSON\.stringify\(sensitive \? \{ \.\.\.\(body as object\), stepUp: step \} : body\)/);
  assert.match(ui, /finally \{ setBusy\(false\); if \(sensitive\) setStep\(\{ password: "", code: "" \}\); \}/);
});
