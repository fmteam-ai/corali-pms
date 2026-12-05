// C0.7: run the read-only commercial analysis against the TEST database or a protected copy — never production.
//   ANALYSIS_DATABASE_URL=postgres://… node scripts/run-commercial-analysis.mjs out.json
// It reads only ANALYSIS_DATABASE_URL (never DATABASE_URL), opens every query READ ONLY and writes aggregates only.
import { writeFileSync } from "node:fs";
import process from "node:process";
import pg from "pg";
import { databaseSsl } from "./database-config.mjs";
import { runCommercialAnalysis } from "./commercial-analysis-core.mjs";

const url = process.env.ANALYSIS_DATABASE_URL;
if (!url) throw Error("ANALYSIS_DATABASE_URL is required (test database or protected copy; DATABASE_URL is deliberately not used)");
const target = process.argv[2] ?? "commercial-analysis.json";
const pool = new pg.Pool({ connectionString: url, ssl: databaseSsl(), max: 1, options: "-c default_transaction_read_only=on" });
try {
  const result = await runCommercialAnalysis({ connect: () => pool.connect(), owner: process.env.PMS_OWNER_ID ?? "hotel-corali", from: process.env.ANALYSIS_FROM ?? "2025-01-01", to: process.env.ANALYSIS_TO ?? "2026-12-31" });
  writeFileSync(target, JSON.stringify(result, null, 2));
  console.log(`Commercial analysis written to ${target} (${Object.keys(result.results).length} sections, ${Object.keys(result.unknown).length} unknown)`);
} finally {
  await pool.end();
}
