// Wave 0 staging safety: in a Corali TEST environment only Stripe test keys are used — refused when saved, ignored when
// read — in the PMS, the booking site, the webhook and the cron jobs. Production (no marker table) is unchanged.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { stripeKeyAllowed, stripeKeyMode, testEnvironmentAt } from "../scripts/stripe-mode-core.mjs";

test("key mode by prefix; test environment accepts only test keys; production accepts any", () => {
  assert.equal(stripeKeyMode("sk_test_abc"), "test"); assert.equal(stripeKeyMode("rk_test_abc"), "test");
  assert.equal(stripeKeyMode("sk_live_abc"), "live"); assert.equal(stripeKeyMode(" rk_live_x "), "live");
  assert.equal(stripeKeyMode(""), "unknown"); assert.equal(stripeKeyMode(null), "unknown"); assert.equal(stripeKeyMode("pk_test_x"), "unknown");
  assert.equal(stripeKeyAllowed("sk_test_x", true), true);
  assert.equal(stripeKeyAllowed("sk_live_x", true), false);
  assert.equal(stripeKeyAllowed("garbage", true), false, "unknown keys refused in test too");
  assert.equal(stripeKeyAllowed("sk_live_x", false), true, "production unchanged");
});

test("test-environment marker: absent table = production; marked owner only; errors = false", async () => {
  const d = new PGlite();
  const q = async (sql: string, p: unknown[]) => ({ rows: (await d.query(sql, p)).rows as Record<string, unknown>[] });
  assert.equal(await testEnvironmentAt(q, "hotel-corali"), false);
  await d.exec(`CREATE TABLE corali_test_environment(owner_id TEXT PRIMARY KEY); INSERT INTO corali_test_environment VALUES('hotel-corali-test')`);
  assert.equal(await testEnvironmentAt(q, "hotel-corali-test"), true);
  assert.equal(await testEnvironmentAt(q, "hotel-corali"), false);
  assert.equal(await testEnvironmentAt(async () => { throw new Error("x"); }, "o"), null, "a failed check is «unknown», not «production»");
  assert.equal(stripeKeyAllowed("sk_live_x", null), false, "unknown environment: a live key is refused (fail safe)");
  assert.equal(stripeKeyAllowed("sk_test_x", null), true);
});

test("wiring: every Stripe key read goes through the guard", () => {
  const conn = readFileSync("lib/provider-connections.ts", "utf8");
  assert.match(conn, /export async function stripeCredentials[\s\S]*?stripeKeyAllowed\(found\.secretKey, await testEnvironment\(ownerId\)\)/);
  const route = readFileSync("app/api/pms/provider-connections/route.ts", "utf8");
  assert.equal((route.match(/LIVE_KEY_IN_TEST_ENVIRONMENT"\)/g) ?? []).length, 2, "refused on save and on connection test");
  assert.match(readFileSync("scripts/run-balance-collection.mjs", "utf8"), /stripeKeyAllowed\(key, await testEnvironmentAt/);
  assert.match(readFileSync("scripts/run-message-automations.mjs", "utf8"), /stripeKeyAllowed\(rawKey,await testEnvironmentAt/);
  // every app route that creates a Stripe client gets its key from stripeCredentials (or the guarded connection test)
  for (const f of ["app/api/public/checkout/route.ts", "app/api/public/checkout/session/route.ts", "app/api/public/pay-balance/route.ts", "app/api/webhooks/stripe/route.ts", "app/api/pms/reservations/[id]/stripe/route.ts"]) {
    const s = readFileSync(f, "utf8");
    assert.match(s, /stripeCredentials\(/, f);
    assert.doesNotMatch(s, /STRIPE_SECRET_KEY|secrets\.secretKey/, `${f} reads no key directly`);
  }
});
