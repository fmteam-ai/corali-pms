// Directive 2027 §2 — "no production credentials in pms-test": decide, from the provider connections stored in the TEST
// database, whether anything could reach a real provider. Only the kind of each credential is reported (test / live /
// set / not set) — never a value. Used by `test-env-check.mjs credentials`.
import { createDecipheriv, createHash } from "node:crypto";
import { stripeKeyMode } from "./stripe-mode-core.mjs";

/** Same format as lib/security/encryption.ts (v1.iv.tag.data, AES-256-GCM, key = sha256(secret)). */
export function decryptField(value, secret) {
  const [version, iv, tag, data] = String(value).split(".");
  if (version !== "v1" || !iv || !tag || !data) throw Error("INVALID_CIPHERTEXT");
  const d = createDecipheriv("aes-256-gcm", createHash("sha256").update(secret).digest(), Buffer.from(iv, "base64url"));
  d.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([d.update(Buffer.from(data, "base64url")), d.final()]).toString("utf8");
}

/** Providers that are allowed in pms-test only in their sandbox form; anything else active is refused. */
const SANDBOXED = new Set(["stripe", "channelManager"]);

/**
 * rows: [{ provider_key, active, settings: {...}, secrets: {...} | null }] (secrets null = could not be decrypted).
 * env: { CHANNEX_BASE_URL?: string }. Returns { ok, lines: [string], problems: [string] }.
 */
export function credentialVerdict(rows, env = {}) {
  const lines = [], problems = [];
  for (const r of rows) {
    const key = String(r.provider_key), active = Boolean(Number(r.active));
    if (r.secrets === null) { problems.push(`${key}: stored secrets cannot be read with this PMS_DOCUMENT_KEY`); continue; }
    const s = r.secrets ?? {}, set = (k) => (s[k] ? "set" : "not set");
    if (key === "stripe") {
      const mode = s.secretKey ? stripeKeyMode(s.secretKey) : "none";
      const pk = String(r.settings?.publishableKey ?? ""), pub = pk ? (/^pk_test_/.test(pk) ? "test" : /^pk_live_/.test(pk) ? "live" : "unknown") : "none";
      lines.push(`stripe: secret key ${mode}, publishable key ${pub}, webhook secret ${set("webhookSecret")}, ${active ? "active" : "inactive"}`);
      if (mode === "live" || pub === "live") problems.push("stripe: a LIVE key is stored in the test database");
      if (mode === "unknown") problems.push("stripe: the secret key is not a recognisable test key");
    } else if (key === "channelManager") {
      const environment = String(r.settings?.environment ?? "production");
      lines.push(`${key}: environment ${environment}, api key ${set("apiKey")}, ${active ? "active" : "inactive"}`);
      if (s.apiKey && environment !== "staging") problems.push(`${key}: an API key is stored with environment «${environment}» — pms-test must use Channex STAGING`);
    } else {
      const any = Object.values(s).some(Boolean);
      lines.push(`${key}: ${any ? "credentials set" : "no credentials"}, ${active ? "active" : "inactive"}`);
      if (any && !SANDBOXED.has(key)) problems.push(`${key}: credentials are stored — the test environment has no external integrations except Stripe test and Channex staging`);
    }
  }
  const base = String(env.CHANNEX_BASE_URL ?? "").trim();
  if (base && base.replace(/\/+$/, "") !== "https://staging.channex.io") problems.push(`CHANNEX_BASE_URL points to ${new URL(base).host} — in pms-test it must be empty or https://staging.channex.io`);
  if (!rows.length) lines.push("no provider connections stored");
  return { ok: problems.length === 0, lines, problems };
}
