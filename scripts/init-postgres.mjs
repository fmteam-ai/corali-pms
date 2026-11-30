// Database migration: schema, columns, defaults and one-time data changes in ONE transaction (scripts/migrate-core.mjs).
import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import { databaseSsl } from "./database-config.mjs";
import { migrate } from "./migrate-core.mjs";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required.");

const root = path.resolve(import.meta.dirname, "..");
const schema = fs.readFileSync(path.join(root, "server/postgres-schema.sql"), "utf8");
const ownerId = process.env.PMS_OWNER_ID || "hotel-corali";
const read = (f) => { try { return fs.readFileSync(path.join(root, f), "utf8"); } catch { return ""; } };
const version = read("DEPLOY_VERSION.txt").trim() || "dev";
let packageSha = "";
try { packageSha = String(JSON.parse(read("RELEASE-EVIDENCE.json")).contentHash ?? ""); } catch { /* not a packaged release */ }
// Test-only failure injection (tests/migrate-transaction.test.ts, scripts/rehearse-upgrade.sh drills): early | middle | final.
const failAt = ["early", "middle", "final"].includes(process.env.CORALI_MIGRATION_FAIL_AT ?? "") ? process.env.CORALI_MIGRATION_FAIL_AT : null;

const client = new pg.Client({ connectionString: databaseUrl, ssl: databaseSsl() });
await client.connect();
try {
  const { run } = await migrate(client, { schema, ownerId, version, packageSha, failAt });
  console.log(`PostgreSQL schema and Hotel Corali defaults are ready for ${ownerId} (migration run ${run}, ${version}).`);
} catch (e) {
  console.error(`MIGRATION FAILED — rolled back, the database is unchanged: ${e instanceof Error ? e.message : e}`);
  process.exitCode = 1;
} finally {
  await client.end();
}
