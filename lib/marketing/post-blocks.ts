// Social Manager S5 — taking social posts out of the queue when their asset may no longer be used (S2 expiry sweep,
// withdrawal) — the ids S2's runExpirySweep returns are actually blocked here. A Content Studio post (content_item_id)
// is cancelled and its item goes back to draft (a new approval creates a new post); an older post goes back to draft
// with its approval cleared. Published / processing / uncertain posts are never touched. Alias-free (PGlite tests).
import { isAssetUsable } from "./assets-core.ts";

export type Q = (sql: string, params: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;

export async function blockSocialPosts(q: Q, ownerId: string, ids: number[], reason: string, now = Date.now()): Promise<number[]> {
  const list = [...new Set(ids.map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))];
  if (!list.length) return [];
  const rows = (await q(
    `UPDATE social_posts SET status=CASE WHEN content_item_id IS NULL THEN 'draft' ELSE 'cancelled' END,
       approved_by=CASE WHEN content_item_id IS NULL THEN NULL ELSE approved_by END,approved_at=CASE WHEN content_item_id IS NULL THEN NULL ELSE approved_at END,
       cancelled_at=CASE WHEN content_item_id IS NULL THEN cancelled_at ELSE $4 END,blocked_reason=$3,updated_at=$4
     WHERE owner_id=$1 AND id=ANY($2::bigint[]) AND status IN ('draft','pending_approval','approved','scheduled') AND NOT (status='draft' AND blocked_reason IS NOT DISTINCT FROM $3) RETURNING id,content_item_id`,
    [ownerId, list, reason.slice(0, 100), now])).rows;
  for (const r of rows) {
    if (r.content_item_id === null || r.content_item_id === undefined) continue;
    await q(`UPDATE content_items SET status='draft',approved_hash=NULL,approved_by=NULL,approved_at=NULL,social_post_id=NULL,blocked_reason=$3,updated_at=$4 WHERE owner_id=$1 AND id=$2 AND status IN ('approved','scheduled','pending_approval')`, [ownerId, Number(r.content_item_id), reason.slice(0, 100), now]);
  }
  return rows.map((r) => Number(r.id));
}

/** Posts that name an S2 asset (asset_id) which isUsable no longer allows → blocked (same rule as the publisher). */
export async function blockPostsWithUnusableAsset(q: Q, ownerId: string, now = Date.now()): Promise<number[]> {
  const rows = (await q(`SELECT p.id,a.id AS aid,a.status,a.licence_expires_at,a.needs_location_strip,a.confirmed_by FROM social_posts p
    LEFT JOIN marketing_assets a ON a.owner_id=p.owner_id AND a.id=p.asset_id
    WHERE p.owner_id=$1 AND p.asset_id IS NOT NULL AND p.status IN ('draft','pending_approval','approved','scheduled')`, [ownerId])).rows;
  // Video & Reels: a rendered video is usable only while every source is (marketing_asset_sources).
  const assetIds = [...new Set(rows.filter((r) => r.aid !== null && r.aid !== undefined).map((r) => Number(r.aid)))];
  const src = assetIds.length ? (await q(`SELECT s.asset_id,b.id AS bid,b.status,b.licence_expires_at,b.needs_location_strip,b.confirmed_by FROM marketing_asset_sources s
    LEFT JOIN marketing_assets b ON b.owner_id=s.owner_id AND b.id=s.source_asset_id WHERE s.owner_id=$1 AND s.asset_id=ANY($2::bigint[])`, [ownerId, assetIds])).rows : [];
  const usable = (r: Record<string, unknown>) => ({ status: String(r.status), licenceExpiresAt: r.licence_expires_at === null || r.licence_expires_at === undefined ? null : Number(r.licence_expires_at), needsLocationStrip: r.needs_location_strip !== false, confirmedBy: r.confirmed_by === null || r.confirmed_by === undefined ? null : Number(r.confirmed_by) });
  const bad = rows.filter((r) => {
    if (r.aid === null || r.aid === undefined) return true;
    const sources = src.filter((s) => Number(s.asset_id) === Number(r.aid)).map((s) => (s.bid === null || s.bid === undefined ? null : usable(s)));
    return !isAssetUsable({ ...usable(r), sources: sources.length ? sources : null }, now);
  }).map((r) => Number(r.id));
  return blockSocialPosts(q, ownerId, bad, "ASSET_NOT_USABLE", now);
}

/**
 * Second review N2: cancel a social post only if it is still cancellable at this instant (one conditional UPDATE), and
 * cancel its Content Studio item only when the post was actually cancelled — never when the publisher claimed it in
 * the meantime. Run inside the caller's transaction. False = not cancelled (claimed / sent / already final).
 */
export async function cancelSocialPost(q: Q, ownerId: string, id: number, now = Date.now()): Promise<boolean> {
  const r = (await q(`UPDATE social_posts SET status='cancelled',cancelled_at=$1,updated_at=$1 WHERE owner_id=$2 AND id=$3 AND status IN ('draft','pending_approval','approved','scheduled','failed','rejected') RETURNING content_item_id`, [now, ownerId, id])).rows[0];
  if (!r) return false;
  if (r.content_item_id !== null && r.content_item_id !== undefined) await q(`UPDATE content_items SET status='cancelled',updated_at=$1 WHERE owner_id=$2 AND id=$3 AND status NOT IN ('published','partially_published','uncertain')`, [now, ownerId, Number(r.content_item_id)]);
  return true;
}
