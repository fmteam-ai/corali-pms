// v206 (Red Team RT-02): the database migration as ONE explicit transaction on ONE client.
//
// Before v206, init-postgres.mjs sent the schema (one implicit transaction) and then nine more statements, each in its
// own transaction on whatever pooled connection was free: a failure half-way left the schema committed and the rest
// not, and two installers could migrate at the same time. Some of those statements also rewrote hotel settings on
// EVERY install (extra / fee names, the climate fee mode, the check-in time in policy texts and message templates, the
// shared birthday coupon). Now:
//   • advisory lock (one migration at a time) → BEGIN → lock/statement time limits → schema → columns → defaults → one-time data changes → COMMIT;
//     any error → ROLLBACK: nothing of this run stays, the database is exactly as before.
//   • Every run is recorded in migration_runs (version, package, start, end, PASS / FAILED and the error).
//   • One-time data changes run once per database (schema_data_migrations). A database that existed before v206 has
//     had them applied by every earlier install, so they are recorded as applied WITHOUT running again — an owner's
//     later edit is never overwritten. Defaults are only inserted where missing (ON CONFLICT DO NOTHING) and empty
//     values only filled, never replaced.
// PostgreSQL 10 compatible (no PROCEDURE, no transaction control inside DO, ON CONFLICT ≥ 9.5, to_regclass ≥ 9.4).

export const MIGRATION_LOCK = 206_0001; // advisory lock key shared by every Corali migration
export const ONE_TIME_INIT = ["init:extras-brand-names", "init:charge-brand-names", "init:birthday10-retired"];
/** Waits at most this long for a table lock (the live PMS keeps running during an install), then fails cleanly. */
export const LOCK_TIMEOUT = "10s";
export const STATEMENT_TIMEOUT = "600s";

const RUNS_TABLE = `CREATE TABLE IF NOT EXISTS migration_runs (
 id BIGSERIAL PRIMARY KEY,
 version TEXT NOT NULL,
 package_sha256 TEXT NOT NULL DEFAULT '',
 started_at BIGINT NOT NULL,
 finished_at BIGINT,
 result TEXT NOT NULL CHECK (result IN ('RUNNING','PASS','FAILED','ABORTED')),
 stage TEXT NOT NULL DEFAULT '',
 error TEXT NOT NULL DEFAULT ''
)`;

/** Runs a one-time data change unless already recorded; records it in the same transaction. */
async function once(client, key, sql, params, now) {
  const done = await client.query(`SELECT 1 FROM schema_data_migrations WHERE key=$1`, [key]);
  if (done.rows.length) return false;
  await client.query(sql, params);
  await client.query(`INSERT INTO schema_data_migrations(key,applied_at,how) VALUES($1,$2,'applied') ON CONFLICT (key) DO NOTHING`, [key, now]);
  return true;
}

/**
 * @param {{ query: (sql: string, params?: unknown[]) => Promise<{rows: any[]}> }} client one dedicated connection
 * @param {{ schema: string, ownerId: string, version: string, packageSha?: string, now?: number,
 *           failAt?: "early"|"middle"|"final"|null }} o  failAt: test-only failure injection
 */
export async function migrate(client, o) {
  const now = o.now ?? Date.now();
  const inject = (stage) => { if (o.failAt === stage) throw Error(`INJECTED_FAILURE_${stage.toUpperCase()}`); };
  // One migration at a time for the whole session (also covers creating the run log the first time).
  await client.query(`SELECT pg_advisory_lock(${MIGRATION_LOCK})`);
  try {
    return await migrateLocked(client, o, now, inject);
  } finally {
    await client.query(`SELECT pg_advisory_unlock(${MIGRATION_LOCK})`).catch(() => {});
  }
}

async function migrateLocked(client, o, now, inject) {
  // The run log lives outside the migration transaction, so a failed run is still recorded. A RUNNING row left by a
  // run whose process died (we hold the lock now, so it is not running) becomes ABORTED.
  await client.query(RUNS_TABLE);
  await client.query(`UPDATE migration_runs SET result='ABORTED',finished_at=$1,error='the process ended before the run finished' WHERE result='RUNNING'`, [now]);
  const run = Number((await client.query(
    `INSERT INTO migration_runs(version,package_sha256,started_at,result,stage) VALUES($1,$2,$3,'RUNNING','begin') RETURNING id`,
    [o.version, o.packageSha ?? "", now])).rows[0].id);
  let stage = "begin";
  try {
    await client.query("BEGIN");
    await client.query(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`);
    await client.query(`SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT}'`);
    // Was this owner's hotel already set up before this run? Then the one-time defaults ran in earlier installs.
    const hadOwner = (await client.query(`SELECT to_regclass('public.rooms') IS NOT NULL AS t`)).rows[0]?.t === true
      && (await client.query(`SELECT EXISTS (SELECT 1 FROM rooms WHERE owner_id=$1) AS e`, [o.ownerId])).rows[0]?.e === true;
    inject("early");
    stage = "schema";
    await client.query(o.schema);
    stage = "columns";
    await client.query(`ALTER TABLE guest_checkins ADD COLUMN IF NOT EXISTS travel_details TEXT NOT NULL DEFAULT ''`);
    await client.query(`ALTER TABLE guest_checkins ADD COLUMN IF NOT EXISTS special_requests TEXT NOT NULL DEFAULT ''`);
    await client.query(`ALTER TABLE guest_checkins ADD COLUMN IF NOT EXISTS luggage_assistance BIGINT NOT NULL DEFAULT 0`);
    inject("middle");
    stage = "defaults";
    // Inserted only when missing (NOT EXISTS: unlike ON CONFLICT DO NOTHING, no sequence number is used up when the
    // row is already there, so a repeated run changes nothing at all).
    await client.query(
      `INSERT INTO payment_policies (owner_id, full_payment, deposit_percent, balance_due_days, reminder_channels, active, updated_at)
       SELECT $1, 0, 30, 5, 'email', 1, $2 WHERE NOT EXISTS (SELECT 1 FROM payment_policies WHERE owner_id=$1)
       ON CONFLICT (owner_id) DO NOTHING`, [o.ownerId, now]);
    await client.query(`INSERT INTO extras (owner_id, code, name, description, price_cents, pricing_mode, active, sort_order, created_at)
      SELECT $1, 'BREAKFAST', 'Breakfast', 'Future breakfast upsell — activate only when service becomes available.', 0, 'per_person', 0, 98, $2
      WHERE NOT EXISTS (SELECT 1 FROM extras WHERE owner_id=$1 AND code='BREAKFAST')
      ON CONFLICT (owner_id, code) DO NOTHING`, [o.ownerId, now]);
    await client.query(`INSERT INTO rate_widget_settings (owner_id, active, position, updated_at)
      SELECT $1, 1, 'right', $2 WHERE NOT EXISTS (SELECT 1 FROM rate_widget_settings WHERE owner_id=$1)
      ON CONFLICT (owner_id) DO NOTHING`, [o.ownerId, now]);
    // Empty translations are filled from the base text — a value already there is never replaced.
    await client.query(`UPDATE extras SET name_en=COALESCE(NULLIF(name_en,''),name), name_el=COALESCE(NULLIF(name_el,''),name),
        description_en=COALESCE(NULLIF(description_en,''),description), description_el=COALESCE(NULLIF(description_el,''),description)
      WHERE owner_id=$1 AND (COALESCE(name_en,'')='' OR COALESCE(name_el,'')='' OR (COALESCE(description_en,'')='' AND COALESCE(description,'')<>'') OR (COALESCE(description_el,'')='' AND COALESCE(description,'')<>''))`, [o.ownerId]);
    await client.query(`UPDATE mandatory_charges SET name_en=COALESCE(NULLIF(name_en,''),name), name_el=COALESCE(NULLIF(name_el,''),name)
      WHERE owner_id=$1 AND (COALESCE(name_en,'')='' OR COALESCE(name_el,'')='')`, [o.ownerId]);
    stage = "one-time";
    const key = (k) => `${k}:${o.ownerId}`;
    if (hadOwner) for (const k of ONE_TIME_INIT) {
      await client.query(`INSERT INTO schema_data_migrations(key,applied_at,how) VALUES($1,$2,'baseline: applied by the installs before v206') ON CONFLICT (key) DO NOTHING`, [key(k), now]);
    }
    await once(client, key("init:extras-brand-names"), `UPDATE extras SET
        name_en=CASE WHEN code='AIRPORT_TRANSFER' THEN 'One-way airport transfer' WHEN code='BREAKFAST' THEN 'Breakfast' ELSE name_en END,
        name_el=CASE WHEN code='AIRPORT_TRANSFER' THEN 'Μεταφορά μίας διαδρομής από το αεροδρόμιο' WHEN code='BREAKFAST' THEN 'Πρωινό' ELSE name_el END
      WHERE owner_id=$1 AND code IN ('AIRPORT_TRANSFER','BREAKFAST')`, [o.ownerId], now);
    // R23 L1: positive stems of the climate fee only (as lib/climate-fee.ts) — a bare «κλιματ» / "climate" also matched
    // «Κλιματισμός», «Κλιματιστικό» and "Climate control". Edited in place: a database where this key ran never re-runs it.
    // Greek capitals are listed too: ILIKE does not fold Greek case under a C collation.
    // (No second pass for databases where this key already ran: an install with data records it as a baseline and never
    // runs it, so no existing record is rewritten — RT-02 / the v206→v207 compatibility check depend on that.)
    await once(client, key("init:charge-brand-names"), `UPDATE mandatory_charges SET
        name_en='Climate Crisis Resilience Fee', name_el='Τέλος ανθεκτικότητας στην κλιματική κρίση'
      WHERE owner_id=$1 AND (category IN ('climate_resilience','climate_tax')
        OR name ILIKE ANY (ARRAY['%κλιματικ%','%Κλιματικ%','%ΚΛΙΜΑΤΙΚ%','%ανθεκτικότητ%','%ανθεκτικοτητ%','%Ανθεκτικότητ%','%Ανθεκτικοτητ%','%ΑΝΘΕΚΤΙΚΟΤΗΤ%','%ΑΝΘΕΚΤΙΚΌΤΗΤ%','%climate crisis%','%climate resilien%']))`, [o.ownerId], now);
    // Birthday offers are personal single-use codes issued by scripts/run-birthday-automation.mjs; the former shared code is retired.
    await once(client, key("init:birthday10-retired"), `UPDATE coupons SET active=0 WHERE owner_id=$1 AND code='BIRTHDAY10' AND purpose='birthday'`, [o.ownerId], now);
    // Stripe refunds are booked on the folio from this install on (lib/stripe-refunds): the moment is recorded once, at
    // the first install that has the feature, before the new code runs — a refund Stripe made earlier (staff typed it
    // on the folio by hand) is recorded `before_live`, never booked a second time. Later installs leave it alone.
    await client.query(`INSERT INTO schema_data_migrations(key,applied_at,how) VALUES($1,$2,'applied') ON CONFLICT (key) DO NOTHING`, [`feature:stripe-refunds-live:${o.ownerId}`, now]);
    inject("final");
    stage = "commit";
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    const msg = (e instanceof Error ? e.message : String(e)).slice(0, 1000);
    await client.query(`UPDATE migration_runs SET result='FAILED',finished_at=$2,stage=$3,error=$4 WHERE id=$1`, [run, Date.now(), stage, msg]).catch(() => {});
    throw e;
  }
  // Committed: from here on a problem is only with the run log, never «rolled back».
  try {
    await client.query(`UPDATE migration_runs SET result='PASS',finished_at=$2,stage='done' WHERE id=$1`, [run, Date.now()]);
    return { run, recorded: true };
  } catch {
    return { run, recorded: false };
  }
}
