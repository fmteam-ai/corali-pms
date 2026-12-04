// v207 validation plan, Φ0-Γ — ISOLATED restore rehearsal of one encrypted pms-test backup, before the 1.29 upgrade:
//   node --env-file=runtime.env --env-file=/home/corali/apps-test/rehearsal.env \
//        scripts/run-isolated-restore-rehearsal.mjs /home/corali/backups-test/db/corali-db-….dump.enc
// Unlike the weekly run-restore-rehearsal.mjs, it NEVER writes to the active database (DATABASE_URL): that connection
// is opened read-only (default_transaction_read_only=on, checked) and used only to recognise it and count rows. No
// backup_runs row, no rehearsal_guard nonce, no notification. The whole backup is restored, in ONE transaction, into
// the separate, empty REHEARSAL_DATABASE_URL; every table's row count there must EQUAL the count in the archive itself;
// the key tables are compared with the active database; the rehearsal database is then emptied and that is verified.
// The decrypted copy lives in a private temporary folder that is always removed. Prints OK/FAIL lines and
// «ISOLATED RESTORE REHEARSAL: PASS|FAIL»; exit 1 on FAIL. Output: table names and counts only (no row content).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import readline from "node:readline";
import { spawn, spawnSync } from "node:child_process";
import pg from "pg";
import { databaseSsl } from "./database-config.mjs";
import { decryptBuffer } from "./db-backup-core.mjs";
import { CRITICAL_TABLES, REHEARSAL_MARKER, backupTime, sameDatabase, targetDecision } from "./restore-rehearsal-core.mjs";

const TV_TABLES = ["tv_devices", "tv_screens", "tv_protected_identities", "tv_capability_evidence", "tv_profiles"];
const KEY_TABLES = [...CRITICAL_TABLES, ...TV_TABLES];

const live = process.env.DATABASE_URL, key = process.env.PMS_DOCUMENT_KEY, target = process.env.REHEARSAL_DATABASE_URL?.trim() || "";
const file = process.argv[2] ? path.resolve(process.argv[2]) : "";
if (!live || !key) throw Error("DATABASE_URL and PMS_DOCUMENT_KEY are required");
if (!target) throw Error("REHEARSAL_DATABASE_URL is required (a separate, empty database)");
if (!/^corali-db-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}\.dump\.enc$/.test(path.basename(file)) || !fs.statSync(file, { throwIfNoEntry: false })?.isFile()) throw Error("Usage: run-isolated-restore-rehearsal.mjs /path/corali-db-YYYY-MM-DD-HH-MM-SS.dump.enc");
const restoreBin = process.env.PG_RESTORE_BIN?.trim() || (process.env.PG_DUMP_BIN?.trim() ? path.join(path.dirname(process.env.PG_DUMP_BIN.trim()), "pg_restore") : "pg_restore");

const checks = [];
const check = (name, ok, detail = "") => { checks.push({ name, ok: Boolean(ok), detail }); console.log(` ${ok ? "OK  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`); };
const pgEnv = (url) => { const u = new URL(url); return { ...process.env, PGPASSWORD: decodeURIComponent(u.password), PGSSLMODE: process.env.DATABASE_SSL === "true" ? "verify-full" : "disable" }; };
const conn = (url) => { const u = new URL(url); return [`--host=${u.hostname}`, `--port=${u.port || "5432"}`, `--username=${decodeURIComponent(u.username)}`, `--dbname=${decodeURIComponent(u.pathname.replace(/^\//, ""))}`]; };
const IDENTITY = `SELECT current_database() db, d.oid::text oid, pg_postmaster_start_time()::text started FROM pg_database d WHERE d.datname=current_database()`;
const publicTables = async (c) => (await c.query(`SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE'`)).rows.map((r) => String(r.table_name));
const quote = (t) => `public."${t.replaceAll('"', '""')}"`;

/** Rows per table inside the archive itself: the COPY blocks of «pg_restore --data-only -f -», counted as they stream. */
async function archiveCounts(plain) {
  const p = spawn(restoreBin, ["--data-only", "-f", "-", plain], { stdio: ["ignore", "pipe", "pipe"] });
  let err = "";
  p.stderr.on("data", (d) => { err = (err + d).slice(-2000); });
  const done = new Promise((resolve, reject) => { p.on("error", reject); p.on("close", resolve); });
  const out = new Map();
  let table = null;
  for await (const line of readline.createInterface({ input: p.stdout, crlfDelay: Infinity })) {
    if (table === null) {
      const m = /^COPY public\.("(?:[^"]|"")+"|[^\s(]+) /.exec(line);
      if (m) { table = m[1].startsWith('"') ? m[1].slice(1, -1).replaceAll('""', '"') : m[1]; out.set(table, 0); }
    } else if (line === "\\.") table = null;
    else out.set(table, out.get(table) + 1);
  }
  const status = await done.catch((e) => { throw e.code === "ENOENT" ? Error("pg_restore not found (set PG_RESTORE_BIN)") : e; });
  if (status !== 0) throw Error(`pg_restore --data-only: ${err}`);
  return out;
}

async function countsIn(client, tables, beforeMs = null) {
  const out = {};
  for (const t of tables) {
    const x = (await client.query(`SELECT to_regclass($1) IS NOT NULL ok, EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name=$2 AND column_name='created_at') dated`, [quote(t), t])).rows[0];
    if (!x.ok) { out[t] = null; continue; }
    const dated = beforeMs !== null && x.dated;
    out[t] = Number((await client.query(`SELECT count(*)::bigint n FROM ${quote(t)}${dated ? " WHERE created_at<=$1" : ""}`, dated ? [beforeMs] : [])).rows[0].n);
  }
  return out;
}

/** Empties the rehearsal database: the whole public schema when allowed, otherwise every object the rehearsal login owns. */
async function emptyTarget(c) {
  try {
    await c.query("BEGIN"); await c.query("DROP SCHEMA public CASCADE"); await c.query("CREATE SCHEMA public"); await c.query("COMMIT");
  } catch {
    await c.query("ROLLBACK").catch(() => {});
    await c.query(`DO $$ DECLARE r record; BEGIN
      FOR r IN SELECT format('public.%I', c.relname) AS n, CASE c.relkind WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'MATERIALIZED VIEW' ELSE 'TABLE' END AS k FROM pg_class c JOIN pg_namespace s ON s.oid=c.relnamespace WHERE s.nspname='public' AND c.relkind IN ('r','p','v','m') AND pg_get_userbyid(c.relowner)=current_user AND NOT c.relispartition LOOP EXECUTE format('DROP %s IF EXISTS %s CASCADE', r.k, r.n); END LOOP;
      FOR r IN SELECT format('public.%I', c.relname) AS n FROM pg_class c JOIN pg_namespace s ON s.oid=c.relnamespace WHERE s.nspname='public' AND c.relkind='S' AND pg_get_userbyid(c.relowner)=current_user LOOP EXECUTE format('DROP SEQUENCE IF EXISTS %s CASCADE', r.n); END LOOP;
      FOR r IN SELECT p.oid::regprocedure::text AS n FROM pg_proc p JOIN pg_namespace s ON s.oid=p.pronamespace WHERE s.nspname='public' AND pg_get_userbyid(p.proowner)=current_user LOOP EXECUTE format('DROP ROUTINE IF EXISTS %s CASCADE', r.n); END LOOP;
      FOR r IN SELECT t.oid::regtype::text AS n FROM pg_type t JOIN pg_namespace s ON s.oid=t.typnamespace WHERE s.nspname='public' AND t.typtype IN ('c','e','d') AND pg_get_userbyid(t.typowner)=current_user AND NOT EXISTS (SELECT 1 FROM pg_class c WHERE c.reltype=t.oid) LOOP EXECUTE format('DROP TYPE IF EXISTS %s CASCADE', r.n); END LOOP;
    END $$`);
  }
  await c.query(`CREATE TABLE IF NOT EXISTS ${REHEARSAL_MARKER}(created_at BIGINT NOT NULL)`);
  await c.query(`INSERT INTO ${REHEARSAL_MARKER}(created_at) VALUES($1)`, [Date.now()]);
  return (await publicTables(c)).filter((t) => t !== REHEARSAL_MARKER);
}

console.log(`Isolated restore rehearsal: ${path.basename(file)}`);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "corali-isolated-rehearsal-"));
fs.chmodSync(tmp, 0o700);
const active = new pg.Client({ connectionString: live, ssl: databaseSsl(), options: "-c default_transaction_read_only=on", statement_timeout: 60_000 });
const rehearsal = new pg.Client({ connectionString: target, ssl: databaseSsl() });
let error = "", touched = false;
try {
  await active.connect();
  check("Ενεργή βάση: σύνδεση μόνο για ανάγνωση", (await active.query("SHOW transaction_read_only")).rows[0].transaction_read_only === "on");
  await rehearsal.connect();
  const [a, b] = [(await active.query(IDENTITY)).rows[0], (await rehearsal.query(IDENTITY)).rows[0]];
  const tables = await publicTables(rehearsal);
  const decision = targetDecision({ sameUrl: sameDatabase(target, live), nonceSeen: a.oid === b.oid && a.started === b.started, tables, marker: tables.includes(REHEARSAL_MARKER) });
  check("Βάση δοκιμής: χωριστή από την ενεργή και άδεια", decision.ok, decision.ok ? `«${b.db}» ≠ «${a.db}»` : decision.reason);
  if (!decision.ok) throw Error(decision.reason);
  const canLive = await rehearsal.query(`SELECT has_database_privilege(current_user,$1,'CONNECT') ok`, [a.db]).then((r) => Boolean(r.rows[0]?.ok), () => false);
  if (canLive) console.log(` NOTE ο χρήστης της βάσης δοκιμής μπορεί να συνδεθεί και στην «${a.db}» (δεν γράφει εκεί· συνιστάται χωριστός χρήστης)`);

  const plain = path.join(tmp, "backup.dump");
  try { fs.writeFileSync(plain, decryptBuffer(fs.readFileSync(file), key), { mode: 0o600 }); } catch (e) { check("Αποκρυπτογράφηση", false, String(e instanceof Error ? e.message : e)); throw e; }
  check("Αποκρυπτογράφηση", true);
  const inArchive = await archiveCounts(plain);
  check("Πίνακες με δεδομένα στο αρχείο", inArchive.size > 0, `${inArchive.size} πίνακες, ${[...inArchive.values()].reduce((x, y) => x + y, 0)} εγγραφές`);
  const at = backupTime(path.basename(file));
  const liveKey = await countsIn(active, KEY_TABLES, at);

  touched = true;
  const r = spawnSync(restoreBin, ["--single-transaction", "--exit-on-error", "--no-owner", "--no-privileges", ...conn(target), plain], { env: pgEnv(target), encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 20 * 60_000 });
  if (r.error) throw r.error.code === "ENOENT" ? Error("pg_restore not found (set PG_RESTORE_BIN)") : r.error;
  check("Πλήρης επαναφορά σε μία συναλλαγή", r.status === 0, r.status === 0 ? "" : String(r.stderr).slice(-400));
  if (r.status !== 0) throw Error("restore failed");

  const restored = await countsIn(rehearsal, [...inArchive.keys()]);
  const diff = [...inArchive].filter(([t, n]) => restored[t] !== n).map(([t, n]) => `${t} ${restored[t] ?? "—"}≠${n}`);
  check("Κάθε πίνακας: εγγραφές επαναφοράς = εγγραφές αρχείου", diff.length === 0, diff.length ? diff.slice(0, 8).join(", ") : `${inArchive.size} / ${inArchive.size} πίνακες ίδιοι`);
  const restoredKey = await countsIn(rehearsal, KEY_TABLES);
  for (const t of KEY_TABLES) {
    const want = liveKey[t], got = restoredKey[t];
    if (want === null || want === undefined) { check(`Εγγραφές ${t}`, got === null || got === 0, "δεν υπάρχει στην ενεργή βάση"); continue; }
    const ok = got !== null && got >= Math.floor(want * 0.95) && got <= want + Math.max(2, Math.ceil(want * 0.05));
    check(`Εγγραφές ${t}`, ok, `επαναφορά ${got ?? "—"} · ενεργή ≈${want}`);
  }
  const fns = (await rehearsal.query(`SELECT count(*)::int n FROM pg_trigger WHERE NOT tgisinternal AND tgname IN ('trg_tv_privacy_checkout','trg_bookings_cancelled_at')`)).rows[0].n;
  check("Triggers check-out / ακύρωσης επανήλθαν", fns === 2, `${fns} / 2`);
} catch (e) {
  error = e instanceof Error ? e.message : String(e);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
  check("Το αποκρυπτογραφημένο αντίγραφο σβήστηκε", !fs.existsSync(tmp));
  if (touched) {
    const left = await emptyTarget(rehearsal).catch((e) => [`(σφάλμα: ${e instanceof Error ? e.message : e})`]);
    check("Η βάση δοκιμής άδειασε", left.length === 0, left.length ? `έμειναν: ${left.slice(0, 5).join(", ")} — αδειάστε την από cPanel → PostgreSQL (μπορεί να έχει δεδομένα πελατών)` : "");
  }
  await rehearsal.end().catch(() => {});
  await active.end().catch(() => {});
}
if (error && !checks.some((c) => !c.ok)) check("Σφάλμα", false, error);
const pass = !error && checks.length > 0 && checks.every((c) => c.ok);
console.log(`ISOLATED RESTORE REHEARSAL: ${pass ? "PASS" : "FAIL"}`);
if (!pass) process.exitCode = 1;
