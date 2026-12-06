// v206: isolation checks for the separate TEST environment installer (INSTALL-TEST-ENV.sh). Read-only towards
// production: it may READ the production runtime.env files (to compare values) and never writes or connects there.
//
//   node scripts/test-env-check.mjs preflight  TEST_DB_URL_ENV PROD_PMS_ENV PROD_BOOKING_ENV PMS_ORIGIN BOOKING_ORIGIN OWNER_ID
//   node scripts/test-env-check.mjs database   (DATABASE_URL / PMS_OWNER_ID from --env-file of the TEST runtime.env)
//   node scripts/test-env-check.mjs mark       (after migrations: records the test marker in the TEST database)
//   node scripts/test-env-check.mjs envfile    FILE PROD_PMS_ENV PROD_BOOKING_ENV
//
// Exit code 0 = OK; anything else = refuse (with the reason on stderr; secrets are never printed).
import fs from "node:fs";
import { createHash } from "node:crypto";

const [cmd, ...args] = process.argv.slice(2);
const fail = (m) => { console.error(`REFUSED: ${m}`); process.exit(3); };
const hash = (v) => createHash("sha256").update(String(v)).digest("hex");

/** KEY=VALUE lines of an env file (missing file → null). */
function readEnv(file) {
  if (!file || !fs.existsSync(file)) return null;
  const out = new Map();
  for (const raw of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const i = line.indexOf("=");
    if (i > 0) out.set(line.slice(0, i).trim(), line.slice(i + 1).trim());
  }
  return out;
}
/** Database identity (host, port, database, user) of a PostgreSQL URL. */
function dbIdentity(url) {
  const u = new URL(url);
  if (!/^postgres(ql)?:$/.test(u.protocol)) fail("DATABASE_URL is not a PostgreSQL URL");
  const host = u.searchParams.get("host") || u.hostname || "localhost";
  return { host: host.toLowerCase(), port: u.port || "5432", database: decodeURIComponent(u.pathname.replace(/^\//, "")), user: decodeURIComponent(u.username || "") };
}
/** Settings that would reach a real provider: never in a test runtime.env. */
export const INTEGRATION_KEYS = ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "VIVA_CLIENT_ID", "VIVA_CLIENT_SECRET", "SMTP_HOST", "SMTP_USERNAME", "SMTP_PASSWORD",
  "WHATSAPP_ACCESS_TOKEN", "WHATSAPP_PHONE_NUMBER_ID", "WHATSAPP_VERIFY_TOKEN", "CHANNEL_MANAGER_API_KEY", "MYDATA_PROVIDER_TOKEN", "RATE_SHOPPER_TOKEN",
  "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "TV_PRIVACY_BRIDGE_TOKEN", "SHELLY_AUTH_KEY", "TUYA_ACCESS_ID", "TUYA_ACCESS_SECRET", "OMADA_CLIENT_SECRET", "FLY_HEARTBEAT_URL", "HEARTBEAT_URL"];
const SECRET_KEYS = ["SESSION_SECRET", "PMS_DOCUMENT_KEY", "CRON_SECRET"];

if (cmd === "preflight") {
  const [urlVar, prodPms, prodBooking, pmsOrigin, bookingOrigin, ownerId] = args;
  const url = process.env[urlVar];
  if (!url) fail(`${urlVar} is not set (the TEST database URL; it is read from the environment, never from the command line)`);
  const test = dbIdentity(url);
  if (!/test/i.test(test.database)) fail(`the test database name must contain «test» (got «${test.database}»)`);
  if (!test.user) fail("the test database URL has no user");
  for (const [label, o] of [["PMS", pmsOrigin], ["booking", bookingOrigin]]) {
    const u = new URL(o);
    if (u.protocol !== "https:" || u.pathname !== "/" || u.search) fail(`${label} origin must be a bare https:// origin`);
    if (!/test/i.test(u.hostname)) fail(`${label} origin host must contain «test» (got ${u.hostname})`);
  }
  if (new URL(pmsOrigin).host === new URL(bookingOrigin).host) fail("PMS and booking origins must differ");
  if (!/^[a-z0-9-]{3,40}$/.test(ownerId) || !/test/.test(ownerId)) fail("PMS_OWNER_ID must contain «test» (e.g. hotel-corali-test)");
  for (const f of [prodPms, prodBooking]) {
    const p = readEnv(f);
    if (!p) { console.log(`note: production env not found (${f}) — nothing to compare`); continue; }
    if (p.get("DATABASE_URL")) {
      const prod = dbIdentity(p.get("DATABASE_URL"));
      if (prod.database === test.database && prod.host === test.host && prod.port === test.port) fail("the test DATABASE_URL names the PRODUCTION database");
      if (prod.user && prod.user === test.user) fail("the test database user is the PRODUCTION database user — create a separate user with rights only on the test database");
    }
    for (const k of ["PMS_ORIGIN", "BOOKING_ORIGIN"]) {
      const v = p.get(k);
      if (v && [new URL(pmsOrigin).origin, new URL(bookingOrigin).origin].includes(new URL(v).origin)) fail(`a test origin equals the production ${k}`);
    }
    if ((p.get("PMS_OWNER_ID") || "hotel-corali") === ownerId) fail("PMS_OWNER_ID equals the production owner id");
  }
  console.log(`preflight OK — test database «${test.database}» (user «${test.user}», host ${test.host}:${test.port}), origins ${new URL(pmsOrigin).host} / ${new URL(bookingOrigin).host}, owner ${ownerId}`);
} else if (cmd === "envfile") {
  const [file, prodPms, prodBooking] = args;
  const e = readEnv(file);
  if (!e) fail(`${file} missing`);
  for (const k of INTEGRATION_KEYS) if (e.get(k)) fail(`${k} is set in the test runtime.env — test environments have no external integrations`);
  // Directive 2027 §2: Channex STAGING only — an override host must be the staging host (or absent).
  const cbu = (e.get("CHANNEX_BASE_URL") || "").trim().replace(/\/+$/, "");
  if (cbu && cbu !== "https://staging.channex.io") fail("CHANNEX_BASE_URL in the test runtime.env is not https://staging.channex.io");
  for (const k of SECRET_KEYS) if ((e.get(k) || "").length < 32) fail(`${k} missing or shorter than 32 characters`);
  for (const f of [prodPms, prodBooking]) {
    const p = readEnv(f);
    if (!p) continue;
    for (const k of SECRET_KEYS) if (p.get(k) && hash(p.get(k)) === hash(e.get(k))) fail(`${k} equals the production value`);
  }
  console.log(`runtime.env OK — fresh secrets, no integration keys (${file.split("/").slice(-2).join("/")})`);
} else if (cmd === "database" || cmd === "mark" || cmd === "credentials") {
  const { default: pg } = await import("pg");
  const url = process.env.DATABASE_URL, owner = process.env.PMS_OWNER_ID;
  if (!url || !owner) fail("DATABASE_URL / PMS_OWNER_ID missing");
  const id = dbIdentity(url);
  const client = new pg.Client({ connectionString: url, ssl: process.env.DATABASE_SSL === "true" ? { rejectUnauthorized: true } : false });
  await client.connect();
  try {
    const db = (await client.query("SELECT current_database() AS d, current_user AS u")).rows[0];
    if (db.d !== id.database || !/test/i.test(db.d)) fail(`connected to «${db.d}», expected the test database «${id.database}»`);
    if (cmd === "credentials") {
      // Directive 2027 §2: what the TEST database holds as provider credentials — kinds only, never values.
      const { credentialVerdict, decryptField } = await import("./test-credentials-core.mjs");
      const key = process.env.PMS_DOCUMENT_KEY;
      const rows = (await client.query(`SELECT provider_key,active,settings_json,secrets_encrypted FROM provider_connections WHERE owner_id=$1 ORDER BY provider_key`, [owner])).rows.map((r) => {
        let secrets = null;
        try { secrets = r.secrets_encrypted ? JSON.parse(decryptField(r.secrets_encrypted, key || "")) : {}; } catch { secrets = null; }
        let settings = {};
        try { settings = JSON.parse(r.settings_json || "{}"); } catch { settings = {}; }
        return { provider_key: r.provider_key, active: r.active, settings, secrets };
      });
      const v = credentialVerdict(rows, { CHANNEX_BASE_URL: process.env.CHANNEX_BASE_URL });
      for (const l of v.lines) console.log(l);
      if (!v.ok) fail(v.problems.join("; "));
      console.log(`credentials OK — no production credentials in «${db.d}» (Stripe test / Channex staging only)`);
    } else if (cmd === "database") {
      const tables = Number((await client.query(`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema='public'`)).rows[0].n);
      const marker = tables ? (await client.query(`SELECT to_regclass('public.corali_test_environment') AS t`)).rows[0].t : null;
      if (tables && !marker) fail(`the test database «${db.d}» is not empty (${tables} tables) and is not marked as a Corali TEST environment — refusing (it could be a production copy)`);
      if (marker) {
        const m = (await client.query(`SELECT owner_id FROM corali_test_environment LIMIT 1`)).rows[0];
        if (!m || m.owner_id !== owner) fail(`the test marker belongs to «${m?.owner_id}», not «${owner}»`);
        const other = Number((await client.query(`SELECT count(*)::int AS n FROM rooms WHERE owner_id<>$1`, [owner]).catch(() => ({ rows: [{ n: 0 }] }))).rows[0].n);
        if (other) fail(`the test database holds rooms of another owner (${other}) — refusing`);
        console.log(`test database OK — «${db.d}» as «${db.u}», already a Corali TEST environment of ${owner} (re-run)`);
      } else console.log(`test database OK — «${db.d}» as «${db.u}», empty (first install)`);
    } else {
      await client.query(`CREATE TABLE IF NOT EXISTS corali_test_environment (owner_id TEXT PRIMARY KEY, created_at BIGINT NOT NULL, note TEXT NOT NULL)`);
      // (The marker table exists only in TEST databases — never in the production schema.)
      await client.query(`INSERT INTO corali_test_environment(owner_id,created_at,note) SELECT $1::text,$2::bigint,'Corali TV 1.21 pilot — TEST ONLY, never production' WHERE NOT EXISTS (SELECT 1 FROM corali_test_environment WHERE owner_id=$1::text)`, [owner, Date.now()]);
      console.log(`test marker recorded in «${db.d}»`);
    }
  } finally { await client.end(); }
} else {
  fail("usage: test-env-check.mjs preflight|envfile|database|mark|credentials …");
}
