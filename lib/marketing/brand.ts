// Social Manager S5 — brand profile storage (one row per owner). Alias-free (PGlite tests). Read by the guest assistant,
// the Content Studio and its truth check, and S6 (inbox answers about the hotel). Writes: the owner (marketing.approve).
import { DEFAULT_BRAND, parseBrand, type BrandProfile } from "./brand-core.ts";

export type Q = (sql: string, params: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;

/** The owner's profile, or the defaults (also when the table cannot be read yet — e.g. before the S5 migration). */
export async function loadBrand(q: Q, ownerId: string): Promise<BrandProfile & { version: number }> {
  try {
    const r = (await q(`SELECT profile_json,version FROM brand_profiles WHERE owner_id=$1`, [ownerId])).rows[0];
    return r ? { ...parseBrand(r.profile_json), version: Number(r.version) } : { ...DEFAULT_BRAND, version: 0 };
  } catch {
    return { ...DEFAULT_BRAND, version: 0 };
  }
}

export async function saveBrand(q: Q, ownerId: string, raw: unknown, actorId: number, now = Date.now()): Promise<BrandProfile & { version: number }> {
  const b = parseBrand(raw);
  await q(`INSERT INTO brand_profiles(owner_id,profile_json,version,updated_by,updated_at) VALUES($1,$2,1,$3,$4)
    ON CONFLICT (owner_id) DO UPDATE SET profile_json=EXCLUDED.profile_json,version=brand_profiles.version+1,updated_by=EXCLUDED.updated_by,updated_at=EXCLUDED.updated_at`, [ownerId, JSON.stringify(b), actorId, now]);
  return loadBrand(q, ownerId);
}
