// Social Manager S7 — marketing cron (PMS instance only). cPanel cron:
//   ads cycle, hourly:          cd /home/corali/apps/corali-pms && /usr/bin/node --env-file=runtime.env scripts/run-marketing-cycle.mjs ads
//   weekly review, Monday 07:40: cd /home/corali/apps/corali-pms && /usr/bin/node --env-file=runtime.env scripts/run-marketing-cycle.mjs weekly
// For every owner with marketing state it asks the PMS (signed request, scripts/marketing-cycle-core.mjs) to run:
//   ads    — S4 insights sync + guard: reads spend and PAUSES what breaks a limit or a kill switch. Never activates,
//            creates or raises a budget. Without a connected ad account the fake client is used (no network, no spend).
//   weekly — S7 review of the last complete week: Greek report + proposals in the Approval Center (idempotent per week).
// Exit code 1 when any owner failed (the cron mail shows it). Tests never run this file: they exercise the core.
import process from "node:process";
import pg from "pg";
import { databaseSsl } from "./database-config.mjs";
import { CYCLE_OWNERS_SQL, cycleOwners, runMarketingCycle } from "./marketing-cycle-core.mjs";

const job = process.argv[2] ?? "ads";
if (!process.env.DATABASE_URL || !process.env.PMS_DOCUMENT_KEY || !process.env.PMS_ORIGIN) throw Error("DATABASE_URL, PMS_DOCUMENT_KEY and PMS_ORIGIN are required");
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, ssl: databaseSsl(), max: 1 });
let owners;
try {
  owners = cycleOwners((await pool.query(CYCLE_OWNERS_SQL)).rows, process.env.PMS_OWNER_ID ?? "hotel-corali");
} finally {
  await pool.end();
}
const out = await runMarketingCycle({ fetchImpl: fetch, origin: process.env.PMS_ORIGIN, key: process.env.PMS_DOCUMENT_KEY, owners, job });
for (const r of out.results) console.log(r.ok ? `marketing ${job} ${r.owner}: ok ${JSON.stringify(r.result).slice(0, 300)}` : `marketing ${job} ${r.owner}: FAILED ${r.error}`);
if (out.failed) process.exitCode = 1;
