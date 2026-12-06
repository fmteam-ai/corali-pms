// Directive 2027 §3 — the 2025–2026 economics baseline on a PROTECTED COPY of the PMS database, never production.
//   ANALYSIS_DATABASE_URL=postgres://… node --experimental-strip-types scripts/run-economics-baseline.ts out.json
// Reads only ANALYSIS_DATABASE_URL (DATABASE_URL is deliberately ignored); the connection is opened read-only
// (default_transaction_read_only), so not even the snapshot tables can be written. Output: aggregates per month only
// (no guest names, e-mails or phones).
import { writeFileSync } from "node:fs";
import process from "node:process";
import pg from "pg";
import { baselineMonths } from "../lib/economics-ledger-core.ts";

const url = process.env.ANALYSIS_DATABASE_URL;
if (!url) throw Error("ANALYSIS_DATABASE_URL is required (protected copy; DATABASE_URL is deliberately not used)");
if (process.env.DATABASE_URL && process.env.DATABASE_URL === url) throw Error("ANALYSIS_DATABASE_URL equals DATABASE_URL — refusing (use a protected copy)");
const target = process.argv[2] ?? "economics-baseline.json";
const months: string[] = [];
for (const y of [2025, 2026]) for (let m = 1; m <= 12; m++) months.push(`${y}-${String(m).padStart(2, "0")}`);
const pool = new pg.Pool({ connectionString: url, max: 1, options: "-c default_transaction_read_only=on", ssl: process.env.ANALYSIS_DATABASE_SSL === "1" ? { rejectUnauthorized: true } : undefined });
try {
  const q = (sql: string, params: unknown[]) => pool.query(sql, params) as Promise<{ rows: Record<string, unknown>[] }>;
  const result = await baselineMonths(q, process.env.PMS_OWNER_ID ?? "hotel-corali", months);
  writeFileSync(target, JSON.stringify({ generatedAt: new Date().toISOString(), ...result }, null, 2));
  console.log(`Economics baseline written to ${target}: ${result.months.length} months, params ${result.paramsHash.slice(0, 12)}`);
} finally {
  await pool.end();
}
