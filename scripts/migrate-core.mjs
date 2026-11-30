// v206 (Red Team RT-02): the database migration as ONE explicit transaction on ONE client.
//
// Before v206, init-postgres.mjs sent the schema (one implicit transaction) and then nine more statements, each in its
// own transaction on whatever pooled connection was free: a failure half-way left the schema committed and the rest
// not, and two installers could migrate at the same time. Some of those statements also rewrote hotel settings on
// EVERY install (extra / fee names, the climate fee mode, the check-in time in policy texts and message templates, the
// shared birthday coupon). Now:
//   • BEGIN → advisory lock (one migration at a time) → schema → columns → defaults → one-time data changes → COMMIT;
//     any error → ROLLBACK: nothing of this run stays, the database is exactly as before.
//   • Every run is recorded in migration_runs (version, package, start, end, PASS / FAILED and the error).
//   • One-time data changes run once per database (schema_data_migrations). A database that existed before v206 has
//     had them applied by every earlier install, so they are recorded as applied WITHOUT running again — an owner's
//     later edit is never overwritten. Defaults are only inserted where missing (ON CONFLICT DO NOTHING) and empty
//     values only filled, never replaced.
// PostgreSQL 10 compatible (no PROCEDURE, no transaction control inside DO, ON CONFLICT ≥ 9.5, to_regclass ≥ 9.4).

export const MIGRATION_LOCK = 206_0001; // pg_advisory_xact_lock key shared by every Corali migration
export const ONE_TIME_INIT = ["init:extras-brand-names", "init:charge-brand-names", "init:birthday10-retired"];

const RUNS_TABLE = `CREATE TABLE IF NOT EXISTS migration_runs (
 id BIGSERIAL PRIMARY KEY,
 version TEXT NOT NULL,
 package_sha256 TEXT NOT NULL DEFAULT '',
 started_at BIGINT NOT NULL,
 finished_at BIGINT,
 result TEXT NOT NULL CHECK (result IN ('RUNNING','PASS','FAILED')),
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
  // The run log lives outside the migration transaction, so a failed run is still recorded.
  await client.query(RUNS_TABLE);
  const run = Number((await client.query(
    `INSERT INTO migration_runs(version,package_sha256,started_at,result,stage) VALUES($1,$2,$3,'RUNNING','begin') RETURNING id`,
    [o.version, o.packageSha ?? "", now])).rows[0].id);
  let stage = "begin";
  try {
    await client.query("BEGIN");
    await client.query(`SELECT pg_advisory_xact_lock(${MIGRATION_LOCK})`);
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
    await once(client, "init:extras-brand-names", `UPDATE extras SET
        name_en=CASE WHEN code='AIRPORT_TRANSFER' THEN 'One-way airport transfer' WHEN code='BREAKFAST' THEN 'Breakfast' ELSE name_en END,
        name_el=CASE WHEN code='AIRPORT_TRANSFER' THEN 'Μεταφορά μίας διαδρομής από το αεροδρόμιο' WHEN code='BREAKFAST' THEN 'Πρωινό' ELSE name_el END
      WHERE owner_id=$1 AND code IN ('AIRPORT_TRANSFER','BREAKFAST')`, [o.ownerId], now);
    await once(client, "init:charge-brand-names", `UPDATE mandatory_charges SET
        name_en=CASE WHEN category IN ('climate_resilience','climate_tax') OR name ILIKE '%κλιματ%' THEN 'Climate Crisis Resilience Fee' ELSE name_en END,
        name_el=CASE WHEN category IN ('climate_resilience','climate_tax') OR name ILIKE '%climate%' THEN 'Τέλος ανθεκτικότητας στην κλιματική κρίση' ELSE name_el END
      WHERE owner_id=$1`, [o.ownerId], now);
    // Birthday offers are personal single-use codes issued by scripts/run-birthday-automation.mjs; the former shared code is retired.
    await once(client, "init:birthday10-retired", `UPDATE coupons SET active=0 WHERE owner_id=$1 AND code='BIRTHDAY10' AND purpose='birthday'`, [o.ownerId], now);
    inject("final");
    stage = "commit";
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    const msg = (e instanceof Error ? e.message : String(e)).slice(0, 1000);
    await client.query(`UPDATE migration_runs SET result='FAILED',finished_at=$2,stage=$3,error=$4 WHERE id=$1`, [run, Date.now(), stage, msg]).catch(() => {});
    throw e;
  }
  await client.query(`UPDATE migration_runs SET result='PASS',finished_at=$2,stage='done' WHERE id=$1`, [run, Date.now()]);
  return { run };
}
