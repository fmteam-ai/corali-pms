// Social publisher (PMS instance only). cPanel cron every 5 minutes:
//   cd /home/corali/apps/corali-pms && /usr/bin/node --env-file=runtime.env scripts/run-social-publisher.mjs
// Publishes only posts a person has APPROVED whose time has come. Facebook Page and Instagram via the Meta Graph API;
// TikTok requires a video upload through TikTok's reviewed Content Posting API and is marked for manual posting.
// S5 (Content Studio): posts made from an approved content item carry their account, asset and format (feed / Story /
// Reel). They are claimed ONLY when allowed: SOCIAL_S5_LIVE=1 (the owner switched live publishing on), or the
// connected Meta account is the owner's TEST page / test Instagram account (settings.testPage === true, or
// SOCIAL_S5_TEST_PAGE_ID / SOCIAL_S5_TEST_IG_ID equal to the connected ids) — plan §S5: no test post ever goes to
// Corali's real channels. Before any retry the recent posts are read back (reconciliation) so nothing is posted twice.
// Tests never run this file (no network, no real posts): they exercise scripts/social-publish-core.mjs with fakes.
import process from "node:process";
import { createDecipheriv, createHash } from "node:crypto";
import pg from "pg";
import { databaseSsl } from "./database-config.mjs";
import { GraphError, graphCall, matchRecentPost, publishDue, ruploadFromUrl, s5Gate, s5Route } from "./social-publish-core.mjs";
import { META_GRAPH_VERSION } from "./meta-graph-version.mjs";

if (!process.env.DATABASE_URL || !process.env.PMS_DOCUMENT_KEY) throw Error("DATABASE_URL and PMS_DOCUMENT_KEY are required");
const owner = process.env.PMS_OWNER_ID ?? "hotel-corali";
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, ssl: databaseSsl() });

function unseal(value) {
  const key = createHash("sha256").update(process.env.PMS_DOCUMENT_KEY).digest();
  const [version, iv, tag, data] = value.split(".");
  if (version !== "v1") throw Error("INVALID_CIPHERTEXT");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(data, "base64url")), decipher.final()]).toString("utf8");
}

try {
  const row = (await pool.query(`SELECT active,settings_json,secrets_encrypted FROM provider_connections WHERE owner_id=$1 AND provider_key='meta'`, [owner])).rows[0];
  const meta = row && Number(row.active) ? { settings: JSON.parse(row.settings_json), secrets: JSON.parse(unseal(row.secrets_encrypted)) } : null;
  // v201: atomic claim + lease + write-ahead per platform (scripts/social-publish-core.mjs). A Meta call without a
  // reliable answer is UNCERTAIN — never published a second time automatically.
  const version = meta?.settings.graphVersion || META_GRAPH_VERSION, token = meta?.secrets.pageAccessToken;
  const graphGet = async (path, params) => {
    const r = await fetch(`https://graph.facebook.com/${version}/${path}?${new URLSearchParams(params)}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20_000) });
    const body = await r.json().catch(() => null);
    if (!r.ok || !body || body.error) throw Error(String(body?.error?.message ?? `HTTP ${r.status}`).slice(0, 200));
    return body;
  };
  // Is the connected account a test account (or did the owner switch live on)? Only then are S5 posts claimed.
  const allowS5 = !!meta && (process.env.SOCIAL_S5_LIVE === "1" || meta.settings.testPage === true
    || (!!process.env.SOCIAL_S5_TEST_PAGE_ID && process.env.SOCIAL_S5_TEST_PAGE_ID === String(meta.settings.pageId))
    || (!!process.env.SOCIAL_S5_TEST_IG_ID && process.env.SOCIAL_S5_TEST_IG_ID === String(meta.settings.instagramAccountId)));
  // Reconciliation before a retry: the page's / account's most recent posts (read only).
  const reconcile = async (channel, post, since) => {
    const caption = post.link_url && channel === "facebook" && post.image_url ? `${post.caption}\n\n${post.link_url}` : post.caption;
    if (channel === "facebook") {
      const r = await graphGet(`${meta.settings.pageId}/published_posts`, { fields: "id,message,created_time", limit: "25" });
      return matchRecentPost((r.data ?? []).map((x) => ({ id: x.id, text: x.message ?? "", at: Date.parse(x.created_time) })), caption, since);
    }
    if (channel === "instagram") {
      const r = await graphGet(`${meta.settings.instagramAccountId}/media`, { fields: "id,caption,timestamp", limit: "25" });
      return matchRecentPost((r.data ?? []).map((x) => ({ id: x.id, text: x.caption ?? "", at: Date.parse(x.timestamp) })), caption, since);
    }
    return null;
  };
  // Instagram video containers must finish processing before media_publish (status_code FINISHED).
  const waitContainer = async (id, keepAlive) => {
    for (let i = 0; i < 60; i++) {
      if (i % 6 === 0) await keepAlive?.(); // every 30 s: this run's other claimed posts keep their lease
      const r = await graphGet(id, { fields: "status_code" });
      if (r.status_code === "FINISHED") return;
      if (r.status_code === "ERROR" || r.status_code === "EXPIRED") throw new GraphError(`Instagram container ${r.status_code}`, "rejected");
      await new Promise((ok) => setTimeout(ok, 5_000));
    }
    throw new GraphError("Instagram container not ready", "rejected");
  };
  // Video & Reels: the asset kind decides the flow (a signed video URL has no file extension).
  const assetKind = async (post) => (post.asset_id ? String((await pool.query(`SELECT kind FROM marketing_assets WHERE owner_id=$1 AND id=$2`, [owner, post.asset_id])).rows[0]?.kind ?? "") : "");
  // Facebook Reels / video Stories: start (publishes nothing) → Meta fetches the file from our signed URL → finish.
  const fbResumable = async (edge, post, finishParams, keepAlive) => {
    let started;
    try {
      started = await graphCall({ version, path: `${meta.settings.pageId}/${edge}`, token, params: { upload_phase: "start" } });
      await keepAlive?.();
      await ruploadFromUrl({ uploadUrl: started.upload_url, token, fileUrl: post.image_url });
    } catch (e) { throw new GraphError(`Facebook ${edge} upload: ${e.message}`, "rejected"); }
    await keepAlive?.();
    const r = await graphCall({ version, path: `${meta.settings.pageId}/${edge}`, token, params: { upload_phase: "finish", video_id: started.video_id, ...finishParams } });
    return { id: r.post_id ?? r.id ?? started.video_id };
  };
  const s5Send = async (channel, post, keepAlive) => {
    const gate = s5Gate(post, channel, meta.settings, process.env);
    if (!gate.ok) throw new GraphError(`S5 ${gate.code}`, "rejected");
    const route = s5Route(post, channel, (await assetKind(post)) === "video");
    const caption = post.caption;
    if (route === "fb_photo_story") {
      // Stories: an unpublished photo first (publishes nothing), then the story.
      let photo;
      try { photo = await graphCall({ version, path: `${meta.settings.pageId}/photos`, token, params: { url: post.image_url, published: "false" } }); }
      catch (e) { throw new GraphError(`Facebook story photo: ${e.message}`, "rejected"); }
      const r = await graphCall({ version, path: `${meta.settings.pageId}/photo_stories`, token, params: { photo_id: photo.id } });
      return { id: r.post_id ?? r.id };
    }
    if (route === "fb_video_story") return fbResumable("video_stories", post, {}, keepAlive);
    if (route === "fb_reel") return fbResumable("video_reels", post, { video_state: "PUBLISHED", description: caption }, keepAlive);
    if (route === "fb_video") {
      const r = await graphCall({ version, path: `${meta.settings.pageId}/videos`, token, params: { file_url: post.image_url, description: caption } });
      return { id: r.id };
    }
    if (route && route.startsWith("ig_")) {
      // A Reel shared to the feed is Instagram's feed video.
      const params = route === "ig_reel" ? { media_type: "REELS", video_url: post.image_url, caption, share_to_feed: "true" }
        : route === "ig_story_video" ? { media_type: "STORIES", video_url: post.image_url }
        : route === "ig_story_image" ? { media_type: "STORIES", image_url: post.image_url }
        : { image_url: post.image_url, caption };
      let container;
      // Creating the container and waiting for it (status_code FINISHED) publish nothing.
      try { container = await graphCall({ version, path: `${meta.settings.instagramAccountId}/media`, token, params }); if (params.video_url) await waitContainer(container.id, keepAlive); }
      catch (e) { throw new GraphError(`Instagram container: ${e.message}`, "rejected"); }
      const r = await graphCall({ version, path: `${meta.settings.instagramAccountId}/media_publish`, token, params: { creation_id: container.id } });
      return { id: r.id };
    }
    // A Reel needs a video: never fall back to a photo post. Anything else (e.g. a Facebook feed photo) takes the
    // common path below.
    if (/reel/.test(String(post.format))) throw new GraphError(`S5 ${post.format}: the asset is not a video`, "rejected");
    return null;
  };
  const send = async (channel, post, ctx = {}) => {
    if (!meta?.secrets.pageAccessToken) throw new GraphError("Meta is not configured", "rejected");
    if (post.content_item_id) { const r = await s5Send(channel, post, ctx.keepAlive); if (r) return r; }
    const text = post.link_url ? `${post.caption}\n\n${post.link_url}` : post.caption;
    if (channel === "facebook") {
      const r = post.image_url
        ? await graphCall({ version, path: `${meta.settings.pageId}/photos`, token, params: { url: post.image_url, caption: text } })
        : await graphCall({ version, path: `${meta.settings.pageId}/feed`, token, params: { message: post.caption, ...(post.link_url ? { link: post.link_url } : {}) } });
      return { id: r.post_id ?? r.id };
    }
    if (channel === "instagram") {
      // Creating the container publishes nothing: any failure there is a plain failure (safe to retry).
      let container;
      try { container = await graphCall({ version, path: `${meta.settings.instagramAccountId}/media`, token, params: { image_url: post.image_url, caption: text } }); }
      catch (e) { throw new GraphError(`Instagram container: ${e.message}`, "rejected"); }
      const r = await graphCall({ version, path: `${meta.settings.instagramAccountId}/media_publish`, token, params: { creation_id: container.id } });
      return { id: r.id };
    }
    throw new GraphError(`unknown channel ${channel}`, "rejected");
  };
  const run = await publishDue({ pool, owner, send, reconcile: meta?.secrets.pageAccessToken ? reconcile : null, allowS5 });
  console.log(`Social publisher: ${run.claimed} claimed by ${run.workerId.slice(0, 8)} · ${run.results.map((r) => `#${r.id} ${r.status}`).join(", ") || "nothing due"}`);
} finally {
  await pool.end();
}
