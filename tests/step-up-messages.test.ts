// Review 2, finding 4: every screen that sends a step-up (password + 2FA) shows Greek text for every answer
// verifyStepUp can give — never the raw code (TOTP_REPLAYED was shown raw / lost in the marketing inbox).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const REASONS = ["STEP_UP_REQUIRED", "STEP_UP_FAILED", "STEP_UP_LOCKED", "SECOND_FACTOR_REQUIRED", "SECOND_FACTOR_NOT_ENABLED", "TOTP_REPLAYED"];
const read = (p: string) => readFileSync(p, "utf8");

test("verifyStepUp's answers are the ones this test checks", () => {
  const src = read("lib/step-up.ts");
  for (const r of REASONS) assert.ok(src.includes(`"${r}"`), r);
});

test("each step-up screen maps every answer to a Greek message", () => {
  // The TV screens that go through room-status.ts actionError (room-tv-simple, tv-check-wizard) are covered by it.
  for (const file of ["app/pms/marketing/inbox/inbox-client.tsx", "app/pms/tv/room-status.ts", "app/pms/tv/room-tv-cards.tsx", "app/pms/tv/tv-devices-manager.tsx", "app/pms/tv/privacy-manager.tsx"]) {
    const src = read(file);
    for (const r of REASONS) {
      const m = new RegExp(`\\b(?:e_)?${r}\\s*:\\s*\\[?\\s*"([^"]+)"`).exec(src);
      assert.ok(m, `${file}: no text for ${r}`);
      assert.match(m![1], /[Α-Ωα-ωάέήίόύώ]/, `${file}: ${r} is not Greek`);
    }
  }
  for (const file of ["app/pms/tv/room-tv-simple.tsx", "app/pms/tv/tv-check-wizard.tsx"]) assert.ok(read(file).includes("actionError"), file);
});

test("marketing inbox route passes the specific step-up answer on (not a bare STEP_UP_REQUIRED)", () => {
  const src = read("app/api/pms/marketing/inbox/route.ts");
  assert.match(src, /why && why !== "STEP_UP_REQUIRED"\) return Response\.json\(\{ ok: false, error: why \}/);
});
