// Directive 2027 §2 — pms-test must hold no production credentials: Stripe test keys and Channex staging only, reported
// by kind (never by value); a production Channex override host in the test runtime.env is refused.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { credentialVerdict, decryptField } from "../scripts/test-credentials-core.mjs";
import { encryptField } from "../lib/security/encryption.ts";

test("decrypt: the script reads the same ciphertext as the PMS", () => {
  const c = encryptField(JSON.stringify({ secretKey: "sk_test_x" }), "k".repeat(40));
  assert.equal(JSON.parse(decryptField(c, "k".repeat(40))).secretKey, "sk_test_x");
  assert.throws(() => decryptField(c, "z".repeat(40)));
});

test("verdict: test / staging pass; live, production, other providers and unreadable secrets fail — values never printed", () => {
  const ok = credentialVerdict([
    { provider_key: "stripe", active: 1, settings: { publishableKey: "pk_test_abc" }, secrets: { secretKey: "sk_test_SECRETVALUE", webhookSecret: "whsec_SECRETVALUE" } },
    { provider_key: "channelManager", active: 1, settings: { environment: "staging" }, secrets: { apiKey: "SECRETVALUE" } },
    { provider_key: "smtp", active: 0, settings: {}, secrets: {} },
  ]);
  assert.equal(ok.ok, true, ok.problems.join());
  assert.doesNotMatch(ok.lines.join("\n"), /SECRETVALUE/);
  const bad = (rows: Parameters<typeof credentialVerdict>[0], env = {}) => credentialVerdict(rows, env).problems.join(" | ");
  assert.match(bad([{ provider_key: "stripe", active: 1, settings: {}, secrets: { secretKey: "sk_live_SECRETVALUE" } }]), /LIVE key/);
  assert.match(bad([{ provider_key: "stripe", active: 0, settings: { publishableKey: "pk_live_x" }, secrets: {} }]), /LIVE key/);
  assert.match(bad([{ provider_key: "channelManager", active: 0, settings: { environment: "production" }, secrets: { apiKey: "x" } }]), /STAGING/);
  assert.match(bad([{ provider_key: "channelManager", active: 0, settings: {}, secrets: { apiKey: "x" } }]), /STAGING/, "no environment = production");
  assert.match(bad([{ provider_key: "mydata", active: 0, settings: {}, secrets: { username: "u" } }]), /no external integrations/);
  assert.match(bad([{ provider_key: "stripe", active: 1, settings: {}, secrets: null }]), /cannot be read/);
  assert.match(bad([], { CHANNEX_BASE_URL: "https://secure.channex.io" }), /secure\.channex\.io/);
  assert.equal(credentialVerdict([], { CHANNEX_BASE_URL: "https://staging.channex.io/" }).ok, true);
  assert.doesNotMatch(bad([{ provider_key: "stripe", active: 1, settings: {}, secrets: { secretKey: "sk_live_SECRETVALUE" } }]), /SECRETVALUE/);
});

test("envfile: a production Channex host in the test runtime.env is refused", () => {
  const dir = mkdtempSync(join(tmpdir(), "corali-env-"));
  const f = join(dir, "runtime.env");
  const base = `SESSION_SECRET=${"a".repeat(40)}\nPMS_DOCUMENT_KEY=${"b".repeat(40)}\nCRON_SECRET=${"c".repeat(40)}\n`;
  writeFileSync(f, `${base}CHANNEX_BASE_URL=https://secure.channex.io\n`);
  assert.throws(() => execFileSync("node", ["scripts/test-env-check.mjs", "envfile", f, join(dir, "none1"), join(dir, "none2")], { stdio: "pipe" }), /CHANNEX_BASE_URL/);
  writeFileSync(f, `${base}CHANNEX_BASE_URL=https://staging.channex.io\n`);
  assert.match(execFileSync("node", ["scripts/test-env-check.mjs", "envfile", f, join(dir, "none1"), join(dir, "none2")], { encoding: "utf8" }), /runtime.env OK/);
  assert.match(readFileSync("scripts/test-env-check.mjs", "utf8"), /cmd === "credentials"/);
});
