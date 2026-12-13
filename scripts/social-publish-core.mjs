// v201 Social publisher core — at most one publication per post and platform, even with overlapping cron runs.
//
//  1. Atomic claim: approved + due posts move to «processing» in ONE statement (UPDATE … WHERE id IN (SELECT … FOR
//     UPDATE SKIP LOCKED)), with this run's worker id and a lease. A second run never sees them as «approved».
//  2. Per platform, write-ahead: before calling Meta the platform is recorded as «sending» (under the lease — a run
//     that lost its lease sends nothing). The answer is recorded immediately after.
//  3. Outcome per platform: published (with the post id) · failed (Meta answered with an error: nothing was posted —
//     retried on a later run, at most 3 attempts) · UNCERTAIN (no answer: timeout, network, 5xx — Meta may have posted
//     it). UNCERTAIN is never retried automatically: a person checks Facebook / Instagram and resolves it.
//  4. A run that died mid-way: its lease expires; platforms left «sending» become UNCERTAIN (not re-sent).
//  5. A platform already published / manual / uncertain is never sent again by a retry of the same post.
// S5 (Social Manager · Content Studio) additions — all fail closed, all without network in tests (send / reconcile are
// injected; the real Graph calls live only in run-social-publisher.mjs, behind its guards):
//  6. States 'scheduled' (an S5 item the owner approved, with its account / asset / format) and 'cancelled'. A due
//     'scheduled' post is claimed like an 'approved' one; a retry returns it to its own state.
//  7. Before claiming: posts whose S2 asset is no longer usable (assetUsableRow mirrors lib/marketing/assets-core
//     isAssetUsable — tests check both agree), whose price content expired, or that touch a channel / campaign with an
//     active kill switch are blocked or cancelled — never sent. S5 posts are claimed only when the caller allows it
//     (run-social-publisher.mjs: only for the connected TEST page until the owner enables live publishing).
//  8. Reconciliation before ANY retry: a platform that was attempted before is first looked up on the platform
//     (`reconcile` → recent posts); found → recorded as published, not sent again; lookup failed → UNCERTAIN.
//  9. Rate limit per account (social_publish_log): over the limit → the post waits for a later run (no attempt used).
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";

export const SOCIAL_LEASE_MS = 10 * 60_000;
export const SOCIAL_MAX_ATTEMPTS = 3;
/** S5: at most this many sends per account (or per channel for posts without an account) in any rolling hour. */
export const SOCIAL_RATE_PER_HOUR = 10;
const DONE = new Set(["published", "manual", "uncertain"]);
/** The state a post returns to when it may be retried: S5 posts keep 'scheduled', the others 'approved'. */
export const retryStatus = (post) => (post?.content_item_id ? "scheduled" : "approved");
const rateKey = (post, channel) => String(post.account_key || channel);

/** An error from Meta: `rejected` = Meta answered and refused (nothing posted); `uncertain` = no reliable answer. */
export class GraphError extends Error {
  constructor(message, kind) { super(message); this.kind = kind; }
}

/** One Graph API call, with the outcome classified. */
export async function graphCall({ fetchImpl = fetch, version, path, token, params, timeoutMs = 30_000 }) {
  let response;
  try {
    response = await fetchImpl(`https://graph.facebook.com/${version}/${path}`, { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: new URLSearchParams(params), signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    throw new GraphError(`χωρίς απάντηση από το Meta (${e?.name === "TimeoutError" ? "λήξη χρόνου" : "σύνδεση"})`, "uncertain");
  }
  const body = await response.json().catch(() => null);
  if (response.status >= 500 || body === null) throw new GraphError(`Meta HTTP ${response.status} χωρίς αξιόπιστη απάντηση`, "uncertain");
  if (!response.ok || body.error) throw new GraphError(String(body.error?.message ?? `HTTP ${response.status}`).slice(0, 300), "rejected");
  return body;
}

const parse = (s) => { try { return JSON.parse(String(s || "{}")) ?? {}; } catch { return {}; } };

/** Posts left «processing» by a run whose lease expired: «sending» platforms → UNCERTAIN; never re-sent. */
export async function recoverExpired({ pool, owner, now = Date.now() }) {
  const rows = (await pool.query(`SELECT id,results_json,attempts,content_item_id FROM social_posts WHERE owner_id=$1 AND status='processing' AND lease_until<$2 FOR UPDATE SKIP LOCKED`, [owner, now])).rows;
  for (const r of rows) {
    const results = parse(r.results_json);
    let uncertain = false;
    for (const [ch, v] of Object.entries(results)) if (v?.status === "sending") { results[ch] = { ...v, status: "uncertain", reason: "η εκτέλεση διακόπηκε κατά την αποστολή — άγνωστο αν δημοσιεύτηκε" }; uncertain = true; }
    const status = uncertain ? "uncertain" : Number(r.attempts) >= SOCIAL_MAX_ATTEMPTS ? "failed" : retryStatus(r);
    await pool.query(`UPDATE social_posts SET status=$1,results_json=$2,lease_owner=NULL,lease_until=NULL,updated_at=$3 WHERE id=$4 AND status='processing' AND lease_until<$3`, [status, JSON.stringify(results), now, r.id]);
    await reportToItem(pool, owner, r, status, now);
    if (uncertain) await notify(pool, owner, r.id, "uncertain", now);
  }
  return rows.length;
}

/** The atomic claim. */
export async function claimDue({ pool, owner, workerId, now = Date.now(), leaseMs = SOCIAL_LEASE_MS, limit = 20, allowS5 = false }) {
  return (await pool.query(
    `UPDATE social_posts SET status='processing',lease_owner=$3,lease_until=$4,attempts=attempts+1,updated_at=$2
     WHERE id IN (SELECT p.id FROM social_posts p WHERE p.owner_id=$1 AND p.status IN ('approved','scheduled') AND p.approved_by IS NOT NULL AND p.scheduled_at<=$2 AND p.attempts<${SOCIAL_MAX_ATTEMPTS}
       AND (p.content_item_id IS NULL OR $5::boolean) AND (p.expires_at IS NULL OR p.expires_at>$2)
       AND NOT EXISTS (${KILLED_SQL}) AND (p.asset_id IS NULL OR EXISTS (${USABLE_ASSET_SQL}))
       ORDER BY p.scheduled_at LIMIT ${Number(limit)} FOR UPDATE SKIP LOCKED)
     RETURNING *`,
    [owner, now, workerId, now + leaseMs, allowS5 === true],
  )).rows;
}

// ───────────── S5 guards (SQL mirrors; `p` = social_posts, `$2` = now) ─────────────
/** An active kill switch for any channel of the post, for all channels, or for its campaign. */
const KILLED_SQL = `SELECT 1 FROM marketing_kill_switches k WHERE k.owner_id=p.owner_id AND k.active AND ((k.scope='channel' AND (k.scope_key='all' OR position('"' || k.scope_key || '"' in p.channels)>0)) OR (k.scope='campaign' AND k.scope_key<>'' AND k.scope_key=p.campaign_key))`;
/** Mirror of lib/marketing/assets-core.ts isAssetUsable: APPROVED, confirmed by a person, licence not ended, location removed. */
// Video & Reels: a rendered video (marketing_asset_sources) is usable only while every one of its sources is.
const USABLE_ASSET_SQL = `SELECT 1 FROM marketing_assets a WHERE a.owner_id=p.owner_id AND a.id=p.asset_id AND a.status='APPROVED' AND a.confirmed_by IS NOT NULL AND a.confirmed_by>0 AND (a.licence_expires_at IS NULL OR a.licence_expires_at>$2) AND a.needs_location_strip=false
  AND NOT EXISTS (SELECT 1 FROM marketing_asset_sources s LEFT JOIN marketing_assets b ON b.owner_id=s.owner_id AND b.id=s.source_asset_id WHERE s.owner_id=a.owner_id AND s.asset_id=a.id
    AND NOT (b.id IS NOT NULL AND b.status='APPROVED' AND b.confirmed_by IS NOT NULL AND b.confirmed_by>0 AND (b.licence_expires_at IS NULL OR b.licence_expires_at>$2) AND b.needs_location_strip=false))`;

/** JS mirror of isAssetUsable for one marketing_assets row (snake_case) — kept identical by tests/marketing-s5.test.ts. */
export function assetUsableRow(a, now) {
  if (!a || a.status !== "APPROVED") return false;
  if (!(Number(a.confirmed_by) > 0)) return false;
  if (a.licence_expires_at !== null && a.licence_expires_at !== undefined && !(Number(a.licence_expires_at) > now)) return false;
  if (a.needs_location_strip !== false) return false;
  // Video & Reels: `sources` (rows of the render's sources, null = missing) must all be usable.
  return !Array.isArray(a.sources) || a.sources.every((s) => !!s && assetUsableRow({ ...s, sources: null }, now));
}

/**
 * Before a run claims anything: posts that wait (approved / scheduled) but may no longer go out are taken out of the
 * queue — asset not usable → blocked (S5 post cancelled; older post back to draft, approval cleared); price content
 * expired → cancelled; kill switch active → cancelled. Content Studio items follow (back to draft / cancelled).
 */
export async function blockUnsendable({ pool, owner, now = Date.now() }) {
  const out = { assetBlocked: [], expired: [], killed: [] };
  const take = async (sql, reason, list) => {
    const rows = (await pool.query(sql, [owner, now])).rows;
    for (const r of rows) {
      list.push(Number(r.id));
      if (r.content_item_id) await pool.query(`UPDATE content_items SET status=CASE WHEN $4='KILL_SWITCH' THEN 'cancelled' ELSE 'draft' END,approved_hash=CASE WHEN $4='KILL_SWITCH' THEN approved_hash ELSE NULL END,approved_by=CASE WHEN $4='KILL_SWITCH' THEN approved_by ELSE NULL END,approved_at=CASE WHEN $4='KILL_SWITCH' THEN approved_at ELSE NULL END,blocked_reason=$4,updated_at=$3 WHERE owner_id=$1 AND id=$2 AND status IN ('approved','scheduled')`, [owner, r.content_item_id, now, reason]);
    }
  };
  await take(`UPDATE social_posts p SET status=CASE WHEN p.content_item_id IS NULL THEN 'draft' ELSE 'cancelled' END,approved_by=CASE WHEN p.content_item_id IS NULL THEN NULL ELSE p.approved_by END,approved_at=CASE WHEN p.content_item_id IS NULL THEN NULL ELSE p.approved_at END,
      cancelled_at=CASE WHEN p.content_item_id IS NULL THEN p.cancelled_at ELSE $2 END,blocked_reason='ASSET_NOT_USABLE',updated_at=$2
    WHERE p.owner_id=$1 AND p.status IN ('approved','scheduled') AND p.asset_id IS NOT NULL AND NOT EXISTS (${USABLE_ASSET_SQL}) RETURNING p.id,p.content_item_id`, "ASSET_NOT_USABLE", out.assetBlocked);
  await take(`UPDATE social_posts p SET status='cancelled',cancelled_at=$2,blocked_reason='CONTENT_EXPIRED',updated_at=$2 WHERE p.owner_id=$1 AND p.status IN ('approved','scheduled') AND p.expires_at IS NOT NULL AND p.expires_at<=$2 RETURNING p.id,p.content_item_id`, "CONTENT_EXPIRED", out.expired);
  await take(`UPDATE social_posts p SET status='cancelled',cancelled_at=$2,blocked_reason='KILL_SWITCH',updated_at=$2 WHERE p.owner_id=$1 AND p.status IN ('approved','scheduled') AND EXISTS (${KILLED_SQL}) RETURNING p.id,p.content_item_id`, "KILL_SWITCH", out.killed);
  return out;
}

/** Sends to this account in the last hour (rate limit). */
export async function sendsLastHour({ pool, owner, accountKey, now = Date.now() }) {
  return Number((await pool.query(`SELECT count(*)::int AS n FROM social_publish_log WHERE owner_id=$1 AND account_key=$2 AND at>$3`, [owner, accountKey, now - 3_600_000])).rows[0]?.n ?? 0);
}

const normCaption = (s) => String(s ?? "").replace(/\s+/g, " ").trim().toLowerCase();
/**
 * Reconciliation (pure): among the platform's recent posts ({ id, text, at }), the one that is this post — same
 * caption (whitespace-insensitive; the platform may append nothing or trim) — created at or after `since` (first
 * attempt, minus 10 minutes of clock skew). Returns its id or null.
 */
export function matchRecentPost(recent, caption, since) {
  const want = normCaption(caption);
  if (!want) return null;
  const hit = (recent ?? []).find((r) => r && r.id && Number(r.at) >= Number(since) - 600_000 && (normCaption(r.text) === want || normCaption(r.text).startsWith(want)));
  return hit ? String(hit.id) : null;
}

/**
 * Signed, expiring URL token for the public S5 media route (/api/public/marketing-asset/<id>?e=<exp>&t=<token>), so
 * Meta can fetch an approved asset without the asset library being enumerable. Key = PMS_DOCUMENT_KEY.
 */
export function assetMediaToken(key, owner, assetId, expiresAt) {
  return createHmac("sha256", `s5-media:${key}`).update(`${owner}:${Number(assetId)}:${Number(expiresAt)}`).digest("base64url");
}
export function validAssetMediaToken(key, owner, assetId, expiresAt, token, now = Date.now()) {
  if (!key || !token || !(Number(expiresAt) > now)) return false;
  const want = Buffer.from(assetMediaToken(key, owner, assetId, expiresAt)), got = Buffer.from(String(token));
  return want.length === got.length && timingSafeEqual(want, got);
}

/**
 * The publisher's own gate for an S5 post (pure): published only through the Graph API to the account the post names,
 * and only while that account is the owner's connected TEST page / test Instagram account (settings.testPage or the
 * SOCIAL_S5_TEST_* ids), unless the owner switched live publishing on (SOCIAL_S5_LIVE=1). Legacy posts: unchanged.
 */
export function s5Gate(post, channel, settings, env = {}) {
  if (!post?.content_item_id) return { ok: true };
  const account = channel === "facebook" ? `facebook:${settings?.pageId ?? ""}` : channel === "instagram" ? `instagram:${settings?.instagramAccountId ?? ""}` : "";
  if (!account || post.account_key !== account) return { ok: false, code: "ACCOUNT_MISMATCH" };
  const live = env.SOCIAL_S5_LIVE === "1";
  const testIds = channel === "facebook" ? env.SOCIAL_S5_TEST_PAGE_ID : env.SOCIAL_S5_TEST_IG_ID;
  const isTest = settings?.testPage === true || (!!testIds && account === `${channel}:${testIds}`);
  return live || isTest ? { ok: true } : { ok: false, code: "NOT_TEST_ACCOUNT" };
}

/**
 * Video & Reels: which Graph flow an S5 post takes (pure). `isVideo` = the post's asset is a video. Returns one of
 * fb_photo_story · fb_video_story · fb_reel · fb_video · fb_photo · ig_reel · ig_story_video · ig_story_image · ig_image,
 * or null (legacy path / not an S5 post / unknown combination → refused by the caller).
 */
export function s5Route(post, channel, isVideo) {
  const f = String(post?.format ?? "");
  if (channel === "facebook") {
    if (f === "facebook_story") return isVideo ? "fb_video_story" : "fb_photo_story";
    if (f === "facebook_reel") return isVideo ? "fb_reel" : null;
    if (f === "facebook_feed") return isVideo ? "fb_video" : null;
    return null;
  }
  if (channel === "instagram") {
    if (f === "instagram_reel") return isVideo ? "ig_reel" : null;
    if (f === "instagram_story") return isVideo ? "ig_story_video" : "ig_story_image";
    if (f === "instagram_feed") return isVideo ? null : "ig_image";
    return null;
  }
  return null;
}

/**
 * Video & Reels: the hosted-file step of Meta's resumable upload (Facebook Reels / video Stories): Meta fetches the
 * file from `fileUrl` (our signed public route). Publishes nothing: every failure is «rejected» (safe to retry).
 */
export async function ruploadFromUrl({ fetchImpl = fetch, uploadUrl, token, fileUrl, timeoutMs = 120_000 }) {
  let u;
  try { u = new URL(String(uploadUrl)); } catch { throw new GraphError("upload url invalid", "rejected"); }
  if (u.protocol !== "https:" || !/(^|\.)facebook\.com$/.test(u.hostname)) throw new GraphError("upload url not Meta", "rejected");
  let r;
  try { r = await fetchImpl(u.toString(), { method: "POST", headers: { Authorization: `OAuth ${token}`, file_url: String(fileUrl) }, signal: AbortSignal.timeout(timeoutMs) }); }
  catch (e) { throw new GraphError(`upload: ${e?.name === "TimeoutError" ? "λήξη χρόνου" : "σύνδεση"}`, "rejected"); }
  const body = await r.json().catch(() => null);
  if (!r.ok || !body || body.error || body.success === false) throw new GraphError(String(body?.error?.message ?? body?.debug_info?.message ?? `upload HTTP ${r.status}`).slice(0, 300), "rejected");
  return body;
}

async function notify(pool, owner, id, status, now) {
  const el = status === "uncertain" ? `Ανάρτηση social #${id}: ΑΒΕΒΑΙΟ αν δημοσιεύτηκε — ελέγξτε στο Facebook / Instagram` : `Ανάρτηση social #${id}: ${status}`;
  await pool.query(`INSERT INTO pms_notifications(owner_id,kind,title_el,title_en,link,created_at) VALUES($1,'system',$2,$3,'/pms/social',$4)`, [owner, el, `Social post #${id}: ${status}`, now]).catch(() => undefined);
}

/**
 * Publishes one claimed post. `send(channel, post)` performs the platform call and returns { id }; it throws a
 * GraphError (rejected / uncertain) or anything else (= uncertain). Returns the final status.
 */
export async function publishPost({ pool, owner, post, send, workerId, now = () => Date.now(), leaseMs = SOCIAL_LEASE_MS, reconcile = null, ratePerHour = SOCIAL_RATE_PER_HOUR, keepAlive = null }) {
  const results = parse(post.results_json);
  let deferred = false, sentAny = false;
  const save = async (extra = "") => (await pool.query(
    `UPDATE social_posts SET results_json=$1,lease_until=$2,updated_at=$3${extra} WHERE id=$4 AND lease_owner=$5 AND status='processing' RETURNING id`,
    [JSON.stringify(results), now() + leaseMs, now(), post.id, workerId],
  )).rows.length > 0;
  for (const channel of JSON.parse(post.channels)) {
    if (DONE.has(results[channel]?.status) || results[channel]?.id) continue;
    if (channel === "tiktok") { results.tiktok = { status: "manual", note: "Upload the video in the TikTok app" }; if (!(await save())) return "lease_lost"; continue; }
    // S5 §8 — reconciliation before ANY retry: a platform attempted before is looked up first (never sent twice).
    const prior = results[channel];
    if (reconcile && (prior || Number(post.attempts) > 1)) {
      let found;
      try { found = await reconcile(channel, post, Number(prior?.firstAt ?? prior?.at ?? post.scheduled_at)); }
      catch (e) {
        results[channel] = { status: "uncertain", reason: `έλεγχος πριν την επανάληψη απέτυχε: ${String(e?.message ?? e).slice(0, 200)}`, at: now() };
        if (!(await save())) return "lease_lost";
        continue;
      }
      if (found) { results[channel] = { status: "published", id: String(found), reconciled: true, at: now() }; if (!(await save())) return "lease_lost"; continue; }
    }
    // S5 §9 — rate limit per account: over it → wait for a later run (no attempt used, nothing sent).
    if (ratePerHour > 0 && (await sendsLastHour({ pool, owner, accountKey: rateKey(post, channel), now: now() })) >= ratePerHour) { deferred = true; continue; }
    // Write-ahead under the lease: no lease → nothing is sent.
    results[channel] = { status: "sending", workerId, at: now(), firstAt: prior?.firstAt ?? prior?.at ?? now() };
    if (!(await save())) return "lease_lost";
    sentAny = true;
    await pool.query(`INSERT INTO social_publish_log(owner_id,account_key,channel,post_id,at) VALUES($1,$2,$3,$4,$5)`, [owner, rateKey(post, channel), channel, post.id, now()]);
    try {
      // keepAlive: long video waits (Instagram processing, Meta fetching the file) renew this run's leases.
      const r = await send(channel, post, { keepAlive: keepAlive ?? (async () => { await save(); }) });
      results[channel] = { status: "published", id: r?.id ?? null, at: now() };
    } catch (e) {
      const kind = e instanceof GraphError ? e.kind : "uncertain";
      const firstAt = results[channel]?.firstAt;
      results[channel] = kind === "rejected" ? { status: "failed", error: String(e.message).slice(0, 300), at: now(), firstAt } : { status: "uncertain", reason: String(e?.message ?? e).slice(0, 300), at: now() };
    }
    if (!(await save())) return "lease_lost";
  }
  const states = JSON.parse(post.channels).map((c) => results[c]?.status);
  // A run that only waited for the rate limit gives its attempt back.
  const attempts = Number(post.attempts);
  const giveBack = deferred && !sentAny ? 1 : 0;
  const status = states.some((s) => s === "uncertain") ? "uncertain"
    : states.every((s) => s === "published" || s === "manual") ? "published"
    : deferred || attempts < SOCIAL_MAX_ATTEMPTS ? retryStatus(post)
    : states.some((s) => s === "published") ? "partially_published" : "failed";
  const ok = (await pool.query(
    `UPDATE social_posts SET status=$1,results_json=$2,lease_owner=NULL,lease_until=NULL,attempts=attempts-$6::int,published_at=CASE WHEN $1 IN ('published','partially_published') THEN $3::bigint ELSE published_at END,updated_at=$3 WHERE id=$4 AND lease_owner=$5 AND status='processing' RETURNING id`,
    [status, JSON.stringify(results), now(), post.id, workerId, giveBack],
  )).rows.length;
  if (!ok) return "lease_lost";
  await reportToItem(pool, owner, post, status, now());
  if (status !== retryStatus(post)) await notify(pool, owner, post.id, status, now());
  return deferred && status === retryStatus(post) ? "rate_limited" : status;
}

/**
 * Review fix C3: the final outcome of a Content Studio post goes back to its item — published (also partially),
 * failed, uncertain — so a later kill switch / cancel never treats an item that already went out as «waiting».
 * A post going back to its retry state leaves the item as it is ('scheduled').
 */
export const ITEM_STATUS_OF_POST = Object.freeze({ published: "published", partially_published: "published", failed: "failed", uncertain: "uncertain" });
// Second review N3: a database built before 'failed' / 'uncertain' joined the content_items status CHECK refuses them
// (check_violation 23514). The schema stays additive-only, so such a database needs the migration noted in
// docs/social-manager/C0-MIGRATION-NOTE-EL.md; until then those two statuses are skipped quietly (logged once per process).
const itemStatusRefused = new Set();
export async function reportToItem(pool, owner, post, postStatus, now = Date.now()) {
  const itemStatus = ITEM_STATUS_OF_POST[postStatus];
  if (!post?.content_item_id || !itemStatus || itemStatusRefused.has(itemStatus)) return false;
  // Never lets the item update undo the post's outcome (already committed): a failure is logged, not thrown.
  try {
    const r = await pool.query(`UPDATE content_items SET status=$3,updated_at=$4 WHERE owner_id=$1 AND id=$2 AND status IN ('scheduled','approved','uncertain','failed') RETURNING id`, [owner, post.content_item_id, itemStatus, now]);
    return (r.rowCount ?? r.rows?.length ?? 0) > 0;
  } catch (e) {
    if (e?.code === "23514" && itemStatus !== "published") {
      itemStatusRefused.add(itemStatus);
      console.warn(`social publisher: content_items does not accept status '${itemStatus}' yet (older schema) — skipped from now on; see docs/social-manager/C0-MIGRATION-NOTE-EL.md`);
      return false;
    }
    console.error("social publisher: item status not updated", post.content_item_id, e?.message ?? e);
    return false;
  }
}

/** Extends the lease of posts this worker still holds (never one another run took over). */
export async function renewLeases({ pool, owner, workerId, ids, until }) {
  if (!ids.length) return 0;
  return (await pool.query(`UPDATE social_posts SET lease_until=$4 WHERE owner_id=$1 AND lease_owner=$2 AND status='processing' AND id=ANY($3::bigint[]) AND lease_until<$4 RETURNING id`, [owner, workerId, ids, until])).rows.length;
}

/** One run: recover expired leases, claim, publish. */
export async function publishDue({ pool, owner, send, workerId = randomUUID(), now = () => Date.now(), leaseMs = SOCIAL_LEASE_MS, reconcile = null, allowS5 = false, ratePerHour = SOCIAL_RATE_PER_HOUR }) {
  await recoverExpired({ pool, owner, now: now() });
  const blocked = await blockUnsendable({ pool, owner, now: now() });
  const claimed = await claimDue({ pool, owner, workerId, now: now(), leaseMs, allowS5 });
  const out = [];
  // Video posts can take minutes each (container processing, resumable upload): the posts still waiting in this run
  // keep their lease — renewed before each post and on every keepAlive during a long wait — so a later run's
  // recoverExpired never takes them (lease_lost would burn an attempt for nothing).
  const waiting = claimed.map((p) => Number(p.id));
  const keepAlive = async () => { await renewLeases({ pool, owner, workerId, ids: waiting, until: now() + leaseMs }); };
  for (const post of claimed) {
    await keepAlive();
    out.push({ id: Number(post.id), status: await publishPost({ pool, owner, post, send, workerId, now, leaseMs, reconcile, ratePerHour, keepAlive }) });
    waiting.splice(waiting.indexOf(Number(post.id)), 1);
  }
  return { workerId, claimed: claimed.length, results: out, blocked };
}

/**
 * A person resolves an UNCERTAIN platform after checking Facebook / Instagram: `published` (optionally with the post
 * id) or `not_published` (it may then be sent again — only that platform).
 */
export async function resolveUncertain({ pool, owner, id, channel, outcome, externalId = null, by, now = Date.now() }) {
  const row = (await pool.query(`SELECT status,results_json,channels,attempts,content_item_id FROM social_posts WHERE owner_id=$1 AND id=$2`, [owner, id])).rows[0];
  if (!row) return { ok: false, error: "NOT_FOUND" };
  const results = parse(row.results_json);
  if (results[channel]?.status !== "uncertain") return { ok: false, error: "NOT_UNCERTAIN" };
  results[channel] = outcome === "published" ? { status: "published", id: externalId, confirmedBy: by, at: now } : { status: "failed", error: `δεν δημοσιεύτηκε (επιβεβαίωσε ${by})`, at: now, firstAt: results[channel]?.firstAt ?? results[channel]?.at };
  const states = JSON.parse(row.channels).map((c) => results[c]?.status);
  const status = states.some((s) => s === "uncertain") ? "uncertain" : states.every((s) => s === "published" || s === "manual") ? "published" : Number(row.attempts) < SOCIAL_MAX_ATTEMPTS ? retryStatus(row) : states.some((s) => s === "published") ? "partially_published" : "failed";
  const r = await pool.query(`UPDATE social_posts SET status=$1,results_json=$2,published_at=CASE WHEN $1 IN ('published','partially_published') THEN $3::bigint ELSE published_at END,updated_at=$3 WHERE owner_id=$4 AND id=$5 AND status='uncertain'`, [status, JSON.stringify(results), now, owner, id]);
  if (!r.rowCount) return { ok: false, error: "NOT_UNCERTAIN" };
  // A post that may be retried puts its item back in the queue ('scheduled'); a final outcome is reported as such.
  if (row.content_item_id && status === retryStatus(row)) await pool.query(`UPDATE content_items SET status='scheduled',updated_at=$3 WHERE owner_id=$1 AND id=$2 AND status='uncertain' AND approved_hash=content_hash`, [owner, row.content_item_id, now]);
  else await reportToItem(pool, owner, row, status, now);
  return { ok: true, status };
}
