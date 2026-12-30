// The owner's check-in preference fields (scripts/checkin-prefs-core.mjs), one row per hotel owner.
import type { PoolClient } from "pg";
import { normalizeCheckinPrefsConfig, type CheckinPrefsConfig } from "../scripts/checkin-prefs-core.mjs";

type Queryable = Pick<PoolClient, "query">;

/** No row yet = the default (today's form). */
export async function loadCheckinPrefsConfig(client: Queryable, ownerId: string): Promise<CheckinPrefsConfig> {
  // (a database not migrated yet has no table: today's form, never a failed check-in)
  const r = await client.query(`SELECT config_json FROM checkin_form_settings WHERE owner_id=$1`, [ownerId])
    .catch((e: { code?: string }) => (e?.code === "42P01" ? { rows: [] } : Promise.reject(e)));
  return normalizeCheckinPrefsConfig(r.rows[0]?.config_json ?? null);
}

export async function saveCheckinPrefsConfig(client: Queryable, ownerId: string, config: CheckinPrefsConfig, userId: number | string): Promise<void> {
  await client.query(
    `INSERT INTO checkin_form_settings(owner_id,config_json,updated_by,updated_at) VALUES($1,$2,$3,$4)
     ON CONFLICT(owner_id) DO UPDATE SET config_json=$2,updated_by=$3,updated_at=$4`,
    [ownerId, JSON.stringify(config), Number(userId) || null, Date.now()],
  );
}
