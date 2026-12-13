// Social Manager S5 — AI Content Studio & Content Calendar: database layer. Alias-free (tests run it on PGlite with a
// fake AI and no network): every function takes a query function and the owner, and every row is scoped by owner_id.
//  • brand profile (the one source of official facts) — read by the guest assistant, the studio and the truth check;
//  • content items (platform × format × language), generated through the AI gateway (injected `ai`) with the safe
//    non-AI fallback; checks = truth check + per-platform checks + kill switch, stored with the item;
//  • approval: only items whose checks pass go to «pending_approval»; the owner approves the exact canonical content
//    (Approval Center source «marketing_content», one by one or as a weekly / monthly batch: decideBatch); any edit
//    after approval loses that item's approval only (its scheduled post is cancelled);
//  • an approved Graph item becomes a social_posts row in status 'scheduled' with account / asset / format; TikTok
//    stays a manual package (the «Δημοσιεύτηκε» button stores the post URL);
//  • kill switches per channel / campaign: engaging cancels what waits; only the owner releases.
import { extractClaims } from "../ai-grounding-core.ts";
import { getAsset, publicAssetFile } from "./assets.ts";
import { type BrandProfile, type Lang } from "./brand-core.ts";
import { loadBrand, saveBrand } from "./brand.ts";
import {
  FORMAT_SPECS, buildPrompt, canonicalItem, fallbackContent, imageDimensions, itemHash, itemText, normalizeHashtags, parseGenerated, platformChecks, publishText, truthCheck,
  type Format, type Generated, type ItemContent, type LinkFacts, type MediaInfo, type Platform, type PlatformProblem, type Topic, type TruthProblem,
} from "./content-core.ts";
import { blockPostsWithUnusableAsset } from "./post-blocks.ts";
import { videoNotSupportedYet } from "./studio-labels.ts";

export type Q = (sql: string, params: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;

export class StudioError extends Error {
  code: string;
  details: string[];
  constructor(code: string, details: string[] = []) { super(code); this.code = code; this.details = details; }
}

/**
 * Review fix S2: formats on VIDEO_SOON_FORMATS are refused up front (generate, submit, calendar seed) with
 * VIDEO_NOT_SUPPORTED_YET. Since the server-side video editor (VIDEO-REELS-EL.md) the list is empty — every video
 * format is enabled — but the gate is kept so a format can be switched off again in one place.
 */
export function refuseVideoFormats(formats: readonly string[]): void {
  const video = formats.filter(videoNotSupportedYet);
  if (video.length) throw new StudioError("VIDEO_NOT_SUPPORTED_YET", video);
}

/** How long content that states a price / availability may wait between approval and publishing (then: cancelled). */
export const PRICE_CONTENT_TTL_MS = 24 * 3_600_000;

export type StudioDeps = {
  now?: number;
  /** The AI gateway call (system, user) → model text; null / undefined → the safe fallback only. */
  ai?: ((p: { system: string; user: string }) => Promise<string>) | null;
  /** Media facts for an asset id (default: from the database, S2 gate + dimensions from the bytes). */
  media?: (assetId: number) => Promise<MediaInfo | null>;
  /** Live S3 re-check of a booking link at approval time (url → facts); missing → the stored check is used. */
  recheckLink?: (url: string) => Promise<LinkFacts | null>;
  /** Signed public URL for an asset, valid until `until` (ms) — what Meta fetches. */
  mediaUrl?: (assetId: number, until: number) => string;
  /** Runs `work` in ONE database transaction (the app passes withTransaction); missing → runs on `q` as is (tests). */
  tx?: <T>(work: (q: Q) => Promise<T>) => Promise<T>;
};

const inTx = <T,>(q: Q, deps: StudioDeps, work: (t: Q) => Promise<T>) => (deps.tx ? deps.tx(work) : work(q));
/** Lock the item row for the rest of the transaction (concurrent edit / decision wait for this one). */
const lockItem = (t: Q, ownerId: string, id: number) => t(`SELECT id FROM content_items WHERE owner_id=$1 AND id=$2 FOR UPDATE`, [ownerId, id]);

export { loadBrand, saveBrand };

// ───────────────────────────── kill switches ─────────────────────────────

// S7: the one source of truth for «stop» (lib/marketing/kill-switches.ts): 'all' also stops ads and inbox auto-send,
// 'ads' is mirrored to ads_settings.kill_switch, 'inbox' stops every automatic inbox reply.
export const KILL_CHANNELS = ["all", "facebook", "instagram", "tiktok", "email", "whatsapp", "ads", "inbox"] as const;
export type KillSwitch = { scope: "channel" | "campaign"; key: string; active: boolean; reason: string; engagedAt: number; engagedBy: number | null; releasedAt: number | null };

export async function listKillSwitches(q: Q, ownerId: string): Promise<KillSwitch[]> {
  return (await q(`SELECT scope,scope_key,active,reason,engaged_at,engaged_by,released_at FROM marketing_kill_switches WHERE owner_id=$1 ORDER BY scope,scope_key`, [ownerId])).rows.map((r) => ({
    scope: String(r.scope) as KillSwitch["scope"], key: String(r.scope_key), active: r.active === true, reason: String(r.reason ?? ""), engagedAt: Number(r.engaged_at),
    engagedBy: r.engaged_by === null ? null : Number(r.engaged_by), releasedAt: r.released_at === null ? null : Number(r.released_at),
  }));
}

/** Is anything for this platform / campaign stopped? (Used by the studio, the calendar and S4 / S6 for their channels.) */
export const isKilled = (switches: KillSwitch[], channel: string, campaignKey = "") =>
  switches.some((k) => k.active && ((k.scope === "channel" && (k.key === "all" || k.key === channel)) || (k.scope === "campaign" && !!campaignKey && k.key === campaignKey)));

/**
 * Stop a channel or a campaign (marketing.killswitch). Everything that waits is cancelled: scheduled / approved social
 * posts of that channel / campaign and the Content Studio items behind them, plus items waiting for approval. Nothing
 * restarts by itself: releasing is the owner's, and cancelled items need a new approval.
 */
export async function engageKillSwitch(q: Q, ownerId: string, scope: "channel" | "campaign", key: string, reason: string, actorId: number, now = Date.now()) {
  const k = String(key).trim().slice(0, 100);
  if (!k || (scope === "channel" && !(KILL_CHANNELS as readonly string[]).includes(k))) throw new StudioError("INVALID_SCOPE");
  await q(`INSERT INTO marketing_kill_switches(owner_id,scope,scope_key,active,reason,engaged_by,engaged_at) VALUES($1,$2,$3,true,$4,$5,$6)
    ON CONFLICT (owner_id,scope,scope_key) DO UPDATE SET active=true,reason=EXCLUDED.reason,engaged_by=EXCLUDED.engaged_by,engaged_at=EXCLUDED.engaged_at,released_by=NULL,released_at=NULL`, [ownerId, scope, k, reason.slice(0, 300), actorId, now]);
  const postWhere = scope === "campaign" ? `campaign_key=$2` : k === "all" ? `$2<>''` : `position('"' || $2 || '"' in channels)>0`;
  const posts = (await q(`UPDATE social_posts SET status='cancelled',cancelled_at=$3,blocked_reason='KILL_SWITCH',updated_at=$3 WHERE owner_id=$1 AND status IN ('approved','scheduled','pending_approval') AND ${postWhere} RETURNING id`, [ownerId, k, now])).rows.map((r) => Number(r.id));
  const itemWhere = scope === "campaign" ? `campaign_key=$2` : k === "all" ? `$2<>''` : `platform=$2`;
  // Only what still waits: an item whose post is being sent / was sent / is uncertain is not «cancelled» (it went out).
  const items = (await q(`UPDATE content_items x SET status='cancelled',blocked_reason='KILL_SWITCH',updated_at=$3 WHERE x.owner_id=$1 AND x.status IN ('pending_approval','approved','scheduled') AND ${itemWhere}
      AND NOT EXISTS (SELECT 1 FROM social_posts p WHERE p.owner_id=x.owner_id AND p.id=x.social_post_id AND p.status IN ('processing','published','partially_published','uncertain')) RETURNING x.id`, [ownerId, k, now])).rows.map((r) => Number(r.id));
  // S7: the S4 flag is a mirror of the 'ads' channel row (the master table stays the source of truth).
  if (scope === "channel" && k === "ads") await mirrorAdsFlag(q, ownerId, true, reason, actorId, now);
  return { cancelledPosts: posts, cancelledItems: items };
}

/** Release (owner only — the caller passes whether the actor holds marketing.approve). */
export async function releaseKillSwitch(q: Q, ownerId: string, scope: "channel" | "campaign", key: string, actor: { id: number; isOwner: boolean }, now = Date.now()) {
  if (!actor.isOwner) throw new StudioError("OWNER_ONLY");
  const r = await q(`UPDATE marketing_kill_switches SET active=false,released_by=$4,released_at=$5 WHERE owner_id=$1 AND scope=$2 AND scope_key=$3 AND active RETURNING id`, [ownerId, scope, key, actor.id, now]);
  if (!r.rows.length) throw new StudioError("NOT_ACTIVE");
  if (scope === "channel" && key === "ads") await mirrorAdsFlag(q, ownerId, false, "", actor.id, now);
}

/** S7: keep ads_settings.kill_switch equal to the master 'ads' row (S4 code paths that read the flag stay consistent). */
async function mirrorAdsFlag(q: Q, ownerId: string, on: boolean, reason: string, actorId: number, now: number) {
  await q(`INSERT INTO ads_settings(owner_id,kill_switch,kill_switch_at,kill_switch_by,kill_switch_reason,updated_by,updated_at) VALUES($1,$2,$3,$4,$5,$4,$3)
    ON CONFLICT (owner_id) DO UPDATE SET kill_switch=EXCLUDED.kill_switch,kill_switch_at=EXCLUDED.kill_switch_at,kill_switch_by=EXCLUDED.kill_switch_by,kill_switch_reason=EXCLUDED.kill_switch_reason,updated_by=EXCLUDED.updated_by,updated_at=EXCLUDED.updated_at`,
  [ownerId, on, now, actorId, String(reason ?? "").slice(0, 300)]);
}

// ───────────────────────────── accounts ─────────────────────────────

/** The accounts a post can go to: the connected Meta page / Instagram account (ids only, no secrets) and TikTok (manual). */
export async function connectedAccounts(q: Q, ownerId: string): Promise<{ facebook: string | null; instagram: string | null; tiktok: string; testPage: boolean }> {
  const r = (await q(`SELECT active,settings_json FROM provider_connections WHERE owner_id=$1 AND provider_key='meta'`, [ownerId])).rows[0];
  let s: Record<string, unknown> = {};
  try { s = r && Number(r.active) ? JSON.parse(String(r.settings_json ?? "{}")) : {}; } catch { s = {}; }
  return { facebook: s.pageId ? `facebook:${s.pageId}` : null, instagram: s.instagramAccountId ? `instagram:${s.instagramAccountId}` : null, tiktok: "tiktok:manual", testPage: s.testPage === true };
}

// ───────────────────────────── items ─────────────────────────────

export type Checks = { truth: { ok: boolean; problems: TruthProblem[] }; platform: PlatformProblem[]; killed: boolean; schedule: string | null; checkedAt: number };
export type ItemView = ItemContent & {
  id: number; platform: Platform; brief: string; videoScript: string; staffBrief: string; link: LinkFacts | null; opportunityId: string | null;
  status: string; generatedBy: string; checks: Checks; ready: boolean; hash: string; approved: boolean; approvedAt: number | null; socialPostId: number | null;
  postStatus: string | null; postResults: Record<string, unknown> | null; manualUrl: string | null; blockedReason: string | null; expiresAt: number | null; decisionReason: string; createdAt: number; updatedAt: number;
};

const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const json = <T,>(v: unknown, fallback: T): T => { try { const x = JSON.parse(String(v ?? "")); return (x ?? fallback) as T; } catch { return fallback; } };

function contentOf(r: Record<string, unknown>): ItemContent {
  return {
    format: String(r.format) as Format, language: String(r.language) as Lang, market: String(r.market), topic: String(r.topic) as Topic,
    caption: String(r.caption ?? ""), hashtags: json<string[]>(r.hashtags_json, []), cta: String(r.cta ?? ""), linkUrl: String(r.link_url ?? ""),
    assetId: num(r.asset_id), accountKey: String(r.account_key ?? ""), scheduledAt: num(r.scheduled_at), campaignKey: String(r.campaign_key ?? ""),
    ...fingerprintOf(r.canonical_content),
  };
}

/** Video & Reels: the media fingerprint recorded in the stored canonical content (part of the approved hash). */
function fingerprintOf(canonical: unknown): { mediaFingerprint?: string } {
  const c = json<Record<string, unknown>>(canonical, {});
  return typeof c.mediaFingerprint === "string" && c.mediaFingerprint ? { mediaFingerprint: c.mediaFingerprint } : {};
}

/**
 * Video & Reels: what exactly a video asset is — for a render, its recipe hash (which covers the recipe AND the exact
 * version / file hash of every source at render time) + the output file's SHA-256; for an uploaded video, its SHA-256.
 * Images / no asset → "" (their hash stays as before). Approving binds to this, so «approve A, publish B» is impossible.
 * (Rights changes are not part of it: usability is re-checked at approval, at claim time and by the hourly sweep.)
 */
export async function mediaFingerprint(q: Q, ownerId: string, assetId: number | null): Promise<string> {
  if (!assetId) return "";
  const a = (await q(`SELECT a.kind,a.sha256,m.recipe_hash FROM marketing_assets a LEFT JOIN marketing_media_files m ON m.owner_id=a.owner_id AND m.asset_id=a.id WHERE a.owner_id=$1 AND a.id=$2`, [ownerId, assetId])).rows[0];
  if (!a || String(a.kind) !== "video") return "";
  return `video:${a.recipe_hash ? `recipe=${a.recipe_hash};` : ""}sha256=${a.sha256}`;
}

function view(r: Record<string, unknown>): ItemView {
  const c = contentOf(r);
  const checks = json<Checks>(r.checks_json, { truth: { ok: false, problems: [] }, platform: [], killed: false, schedule: null, checkedAt: 0 });
  return {
    ...c, id: Number(r.id), platform: String(r.platform) as Platform, brief: String(r.brief ?? ""), videoScript: String(r.video_script ?? ""), staffBrief: String(r.staff_brief ?? ""),
    link: r.link_check_json ? json<LinkFacts | null>(r.link_check_json, null) : null, opportunityId: r.opportunity_id ? String(r.opportunity_id) : null,
    status: String(r.status), generatedBy: String(r.written_by), checks, ready: r.ready === true, hash: String(r.content_hash ?? ""),
    approved: !!r.approved_hash && r.approved_hash === r.content_hash, approvedAt: num(r.approved_at), socialPostId: num(r.social_post_id),
    postStatus: r.post_status ? String(r.post_status) : null, postResults: r.post_results ? json<Record<string, unknown> | null>(r.post_results, null) : null,
    manualUrl: r.manual_url ? String(r.manual_url) : null, blockedReason: r.blocked_reason ? String(r.blocked_reason) : null, expiresAt: num(r.expires_at),
    decisionReason: String(r.decision_reason ?? ""), createdAt: Number(r.created_at), updatedAt: Number(r.updated_at),
  };
}

const SELECT = `SELECT x.*,p.status AS post_status,p.results_json AS post_results FROM content_items x LEFT JOIN social_posts p ON p.owner_id=x.owner_id AND p.id=x.social_post_id`;

export async function getItem(q: Q, ownerId: string, id: number): Promise<ItemView | null> {
  const r = (await q(`${SELECT} WHERE x.owner_id=$1 AND x.id=$2`, [ownerId, id])).rows[0];
  return r ? view(r) : null;
}

/** Items of the owner, optionally scheduled in [from, to) (unscheduled drafts are included when no range is given). */
export async function listItems(q: Q, ownerId: string, range?: { from: number; to: number }, limit = 300): Promise<ItemView[]> {
  const rows = range
    ? (await q(`${SELECT} WHERE x.owner_id=$1 AND x.scheduled_at>=$2 AND x.scheduled_at<$3 ORDER BY x.scheduled_at,x.id LIMIT ${Number(limit)}`, [ownerId, range.from, range.to])).rows
    : (await q(`${SELECT} WHERE x.owner_id=$1 ORDER BY x.updated_at DESC,x.id DESC LIMIT ${Number(limit)}`, [ownerId])).rows;
  return rows.map(view);
}

/** Media facts from the database: S2 gate fields, kind / mime, dimensions read from the bytes (only when usable). */
export async function mediaInfoFromDb(q: Q, ownerId: string, assetId: number, now = Date.now()): Promise<MediaInfo | null> {
  const a = await getAsset(q, ownerId, assetId, now);
  if (!a) return { assetId, asset: null, kind: "image", mime: "", width: null, height: null, durationSec: null };
  let width: number | null = null, height: number | null = null, durationSec: number | null = null;
  if (a.kind === "image" && a.usable) {
    const f = await publicAssetFile(q, ownerId, assetId, now);
    const d = f ? imageDimensions(f.bytes) : null;
    if (d) ({ width, height } = d);
  }
  // Video & Reels: facts probed at upload / render time (ffprobe), and the music attribution a render needs.
  let attribution: string[] = [];
  if (a.kind === "video" && a.media) {
    ({ width, height, durationSec } = a.media);
    if (a.media.isRender) {
      const m = (await q(`SELECT j.recipe_json FROM marketing_media_files f JOIN video_render_jobs j ON j.owner_id=f.owner_id AND j.id=f.render_job_id WHERE f.owner_id=$1 AND f.asset_id=$2`, [ownerId, assetId])).rows[0];
      const musicId = Number(json<{ music?: { assetId?: number } }>(m?.recipe_json, {}).music?.assetId ?? 0);
      if (musicId > 0) attribution = (await q(`SELECT attribution_text FROM marketing_media_files WHERE owner_id=$1 AND asset_id=$2 AND attribution_required`, [ownerId, musicId])).rows.map((x) => String(x.attribution_text ?? "")).filter(Boolean);
    }
  }
  return {
    assetId, kind: a.kind === "video" ? "video" : a.kind === "audio" ? "audio" : "image", mime: a.mime, width, height, durationSec, attribution,
    asset: { status: a.status, licenceExpiresAt: a.licenceExpiresAt, needsLocationStrip: a.needsLocationStrip, confirmedBy: a.confirmedBy, sources: a.unusableReason === "SOURCE_NOT_USABLE" ? [null] : null },
  };
}

/** All checks for an item's content right now. `ready` = may be submitted / approved. */
export async function computeChecks(q: Q, ownerId: string, c: ItemContent, link: LinkFacts | null, brand: BrandProfile, deps: StudioDeps = {}): Promise<{ checks: Checks; ready: boolean }> {
  const now = deps.now ?? Date.now();
  const spec = FORMAT_SPECS[c.format];
  const truth = truthCheck(itemText(c), brand, { topic: c.topic, link });
  const media = c.assetId ? await (deps.media ?? ((id: number) => mediaInfoFromDb(q, ownerId, id, now)))(c.assetId) : null;
  const platform = platformChecks(c.format, c, media, now);
  if (spec.publish === "graph" && !c.accountKey.startsWith(`${spec.platform}:`)) platform.push({ code: "NO_ACCOUNT", blocking: true });
  const switches = await listKillSwitches(q, ownerId);
  const killed = isKilled(switches, spec.platform, c.campaignKey);
  let schedule: string | null = null;
  if (c.scheduledAt === null) schedule = spec.publish === "graph" ? "NO_SCHEDULE" : null;
  else if (c.scheduledAt < now) schedule = "IN_PAST";
  const ready = truth.ok && !platform.some((p) => p.blocking) && !killed && schedule === null;
  return { checks: { truth, platform, killed, schedule, checkedAt: now }, ready };
}

export type NewItemsRequest = {
  formats: Format[]; languages: Lang[]; market: string; topic: Topic; staffBrief: string; guestQuotes?: string[];
  link?: LinkFacts | null; assetId: number | null; scheduledAt: number | null; campaignKey: string; opportunityId?: string | null;
  suggestionKey?: string | null; accounts: { facebook: string | null; instagram: string | null; tiktok: string };
  mode?: "ai" | "fallback";
};

/** Generate one variant: the AI (validated) or, on any problem, the safe fallback. */
export async function generateVariant(brand: BrandProfile, x: { format: Format; language: Lang; market: string; topic: Topic; brief: string; guestQuotes?: string[]; link?: LinkFacts | null }, ai: StudioDeps["ai"], mode: "ai" | "fallback" = "ai"): Promise<Generated> {
  const input = { ...x, brief: x.brief, link: x.link ?? null };
  if (ai && mode === "ai") {
    try {
      const p = buildPrompt(brand, input);
      const g = parseGenerated(await ai(p), x.format);
      if (g) return g;
    } catch { /* fall back */ }
  }
  return fallbackContent(brand, input);
}

async function writeItem(q: Q, ownerId: string, id: number | null, c: ItemContent, extra: { brief: string; videoScript: string; staffBrief: string; link: LinkFacts | null; generatedBy: string; opportunityId: string | null; suggestionKey: string | null }, brand: BrandProfile, actorId: number | null, deps: StudioDeps): Promise<number> {
  const now = deps.now ?? Date.now();
  // Video & Reels: the exact video file is part of what the owner approves.
  const fp = await mediaFingerprint(q, ownerId, c.assetId);
  c = { ...c, mediaFingerprint: fp || undefined };
  if (!fp) delete c.mediaFingerprint;
  const { checks, ready } = await computeChecks(q, ownerId, c, extra.link, brand, deps);
  const canonical = canonicalItem(c), hash = itemHash(c);
  const vals = [ownerId, c.format, FORMAT_SPECS[c.format].platform, c.language, c.market, c.topic, c.caption, JSON.stringify(c.hashtags), c.cta, extra.brief, extra.videoScript, extra.staffBrief,
    c.linkUrl, extra.link ? JSON.stringify(extra.link) : null, c.assetId, c.accountKey, c.campaignKey, extra.opportunityId, c.scheduledAt, extra.generatedBy, JSON.stringify(checks), ready, canonical, hash, now];
  if (id === null) {
    const r = await q(`INSERT INTO content_items(owner_id,format,platform,language,market,topic,caption,hashtags_json,cta,brief,video_script,staff_brief,link_url,link_check_json,asset_id,account_key,campaign_key,opportunity_id,scheduled_at,written_by,checks_json,ready,canonical_content,content_hash,created_at,updated_at,suggestion_key,created_by)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$25,$26,$27) RETURNING id`, [...vals, extra.suggestionKey, actorId]);
    return Number(r.rows[0].id);
  }
  await q(`UPDATE content_items SET format=$2,platform=$3,language=$4,market=$5,topic=$6,caption=$7,hashtags_json=$8,cta=$9,brief=$10,video_script=$11,staff_brief=$12,link_url=$13,link_check_json=$14,asset_id=$15,account_key=$16,campaign_key=$17,opportunity_id=$18,scheduled_at=$19,written_by=$20,checks_json=$21,ready=$22,canonical_content=$23,content_hash=$24,updated_at=$25
    WHERE owner_id=$1 AND id=$26`, [...vals, id]);
  return id;
}

/** Create drafts: one per format × language. Returns the new ids. Nothing is submitted, approved or posted. */
export async function createItems(q: Q, ownerId: string, req: NewItemsRequest, actorId: number | null, deps: StudioDeps = {}): Promise<number[]> {
  const brand = await loadBrand(q, ownerId);
  const ids: number[] = [];
  for (const format of [...new Set(req.formats)]) {
    const spec = FORMAT_SPECS[format];
    for (const language of [...new Set(req.languages)]) {
      const g = await generateVariant(brand, { format, language, market: req.market, topic: req.topic, brief: req.staffBrief, guestQuotes: req.guestQuotes, link: req.link }, deps.ai, req.mode);
      const c: ItemContent = {
        format, language, market: req.market, topic: req.topic, caption: g.caption.slice(0, Math.max(spec.captionMax, 150)), hashtags: normalizeHashtags(g.hashtags, spec.hashtagsMax), cta: g.cta,
        linkUrl: req.link?.ok ? req.link.url : "", assetId: req.assetId, accountKey: (spec.platform === "tiktok" ? req.accounts.tiktok : req.accounts[spec.platform]) ?? "",
        scheduledAt: req.scheduledAt, campaignKey: req.campaignKey.slice(0, 100),
      };
      const suggestionKey = req.suggestionKey ? `${req.suggestionKey}${req.formats.length * req.languages.length > 1 ? `:${format}:${language}` : ""}` : null;
      ids.push(await writeItem(q, ownerId, null, c, { brief: g.brief, videoScript: g.videoScript, staffBrief: req.staffBrief.slice(0, 1500), link: req.link?.ok ? req.link : null, generatedBy: g.source, opportunityId: req.opportunityId ?? null, suggestionKey }, brand, actorId, deps));
    }
  }
  return ids;
}

export type ItemPatch = Partial<Pick<ItemContent, "caption" | "hashtags" | "cta" | "assetId" | "scheduledAt" | "accountKey" | "topic" | "campaignKey">> & { link?: LinkFacts | null; regenerate?: "ai" | "fallback" };

const LIVE_POST = new Set(["processing", "published", "partially_published", "uncertain"]);

/** Cancel an item's scheduled post (before it is sent). A post already sending / sent / uncertain → refused. */
async function cancelPostOf(q: Q, ownerId: string, item: ItemView, reason: string, now: number) {
  if (!item.socialPostId) return;
  if (item.postStatus && LIVE_POST.has(item.postStatus)) throw new StudioError("ALREADY_PUBLISHING");
  const r = await q(`UPDATE social_posts SET status='cancelled',cancelled_at=$3,blocked_reason=$4,updated_at=$3 WHERE owner_id=$1 AND id=$2 AND status IN ('approved','scheduled','draft','pending_approval','failed','cancelled') RETURNING id`, [ownerId, item.socialPostId, now, reason]);
  if (!r.rows.length) throw new StudioError("ALREADY_PUBLISHING");
}

/**
 * Edit an item. A change of anything the owner approves resets ONLY this item to draft (approval lost, its scheduled
 * post cancelled); other items of the same plan keep their approval.
 */
export async function editItem(q: Q, ownerId: string, id: number, patch: ItemPatch, actorId: number, deps: StudioDeps = {}): Promise<ItemView> {
  const now = deps.now ?? Date.now();
  // The (slow) AI call happens before the transaction, on the content read now; inside, under the row lock, the item
  // must still be exactly that content (else CONCURRENT_CHANGE) — then post cancel + reset + write are one unit.
  const seen = await getItem(q, ownerId, id);
  if (!seen) throw new StudioError("NOT_FOUND");
  const brand0 = await loadBrand(q, ownerId);
  const link0 = patch.link !== undefined ? (patch.link?.ok ? patch.link : null) : seen.link;
  const gen0 = patch.regenerate ? await generateVariant(brand0, { format: seen.format, language: seen.language, market: seen.market, topic: patch.topic ?? seen.topic, brief: seen.staffBrief, link: link0 }, deps.ai, patch.regenerate) : null;
  return inTx(q, deps, async (t) => {
    await lockItem(t, ownerId, id);
    const cur = await getItem(t, ownerId, id);
    if (cur && (cur.hash !== seen.hash || cur.status !== seen.status || cur.socialPostId !== seen.socialPostId)) throw new StudioError("CONCURRENT_CHANGE");
    return editLocked(t, ownerId, id, cur, patch, actorId, { ...deps, now }, brand0, gen0);
  });
}

async function editLocked(q: Q, ownerId: string, id: number, cur: ItemView | null, patch: ItemPatch, actorId: number, deps: StudioDeps & { now: number }, brand: BrandProfile, gen: Generated | null): Promise<ItemView> {
  const now = deps.now;
  if (!cur) throw new StudioError("NOT_FOUND");
  if (cur.status === "published" || cur.status === "cancelled" || cur.status === "uncertain") throw new StudioError("INVALID_TRANSITION");
  const spec = FORMAT_SPECS[cur.format];
  const link = patch.link !== undefined ? (patch.link?.ok ? patch.link : null) : cur.link;
  const next: ItemContent = {
    ...cur, caption: gen ? gen.caption.slice(0, Math.max(spec.captionMax, 150)) : patch.caption ?? cur.caption,
    hashtags: normalizeHashtags(gen ? gen.hashtags : patch.hashtags ?? cur.hashtags, spec.hashtagsMax), cta: gen ? gen.cta : patch.cta ?? cur.cta,
    assetId: patch.assetId !== undefined ? patch.assetId : cur.assetId, scheduledAt: patch.scheduledAt !== undefined ? patch.scheduledAt : cur.scheduledAt,
    accountKey: patch.accountKey ?? cur.accountKey, topic: patch.topic ?? cur.topic, campaignKey: (patch.campaignKey ?? cur.campaignKey).slice(0, 100), linkUrl: link ? link.url : "",
  };
  const changed = itemHash(next) !== cur.hash;
  if (changed && (cur.status === "approved" || cur.status === "scheduled" || cur.status === "failed")) await cancelPostOf(q, ownerId, cur, "EDITED_AFTER_APPROVAL", now);
  // The approval is lost first (the approved hash must never disagree with the content of an approved item).
  if (changed) await q(`UPDATE content_items SET status='draft',approved_hash=NULL,approved_by=NULL,approved_at=NULL,social_post_id=NULL,expires_at=NULL,blocked_reason=NULL,updated_at=$3 WHERE owner_id=$1 AND id=$2 AND status IN ('draft','pending_approval','approved','scheduled','rejected','failed')`, [ownerId, id, now]);
  await writeItem(q, ownerId, id, next, { brief: gen ? gen.brief : cur.brief, videoScript: gen ? gen.videoScript : cur.videoScript, staffBrief: cur.staffBrief, link, generatedBy: gen ? gen.source : patch.caption !== undefined ? "staff" : cur.generatedBy, opportunityId: cur.opportunityId, suggestionKey: null }, brand, actorId, { ...deps, now });
  return (await getItem(q, ownerId, id))!;
}

/** Recompute the checks of an item (the content is unchanged, so its approval state is too). */
export async function recheckItem(q: Q, ownerId: string, id: number, deps: StudioDeps = {}): Promise<ItemView> {
  const cur = await getItem(q, ownerId, id);
  if (!cur) throw new StudioError("NOT_FOUND");
  const { checks, ready } = await computeChecks(q, ownerId, cur, cur.link, await loadBrand(q, ownerId), deps);
  await q(`UPDATE content_items SET checks_json=$3,ready=$4 WHERE owner_id=$1 AND id=$2`, [ownerId, id, JSON.stringify(checks), ready]);
  return (await getItem(q, ownerId, id))!;
}

/** Send for the owner's approval — only when every check passes right now (truth, platform, kill switch, schedule). */
export async function submitItem(q: Q, ownerId: string, id: number, deps: StudioDeps = {}): Promise<ItemView> {
  const it = await recheckItem(q, ownerId, id, deps);
  if (it.status !== "draft" && it.status !== "rejected") throw new StudioError("INVALID_TRANSITION");
  if (!it.ready) throw new StudioError("CHECKS_FAILED", problemCodes(it.checks));
  await q(`UPDATE content_items SET status='pending_approval',blocked_reason=NULL,decision_reason='',updated_at=$3 WHERE owner_id=$1 AND id=$2 AND status IN ('draft','rejected')`, [ownerId, id, deps.now ?? Date.now()]);
  return (await getItem(q, ownerId, id))!;
}

export const problemCodes = (c: Checks) => [...c.truth.problems.map((p) => p.code), ...c.platform.filter((p) => p.blocking).map((p) => p.code), ...(c.killed ? ["KILL_SWITCH"] : []), ...(c.schedule ? [c.schedule] : [])];

/** Does the content state a price, discount or availability (then it may wait at most PRICE_CONTENT_TTL_MS)? */
export const statesPrice = (c: ItemContent) => extractClaims(itemText(c)).some((x) => x.unit === "EUR" || x.unit === "%" || x.unit === "rooms");

/**
 * The owner's decision on one item — the Approval Center executor for source «marketing_content» (the center already
 * checked permission marketing.approve, freshness and the exact content hash). Approve re-runs every check (with a live
 * re-check of the booking link when the item states prices / availability); then a Graph item becomes a scheduled
 * social post (account, asset, format, signed media URL), a TikTok item becomes a ready manual package.
 */
export async function decideItem(q: Q, ownerId: string, id: number, approve: boolean, reason: string, actorId: number, deps: StudioDeps = {}, approvedHash?: string): Promise<void> {
  const now = deps.now ?? Date.now();
  // One transaction under the item's row lock: every check happens BEFORE the status changes, and the status change,
  // the social post and the link between them commit together (no scheduled item without its post, no orphan post).
  const out = await inTx(q, deps, async (t) => {
    await lockItem(t, ownerId, id);
    const cur = await getItem(t, ownerId, id);
    if (!cur || cur.status !== "pending_approval") throw new Error("NOT_PENDING");
    // The decision is bound to the exact content the owner saw (Approval Center hash), not to whatever is stored now.
    const hash = approvedHash ?? cur.hash;
    if (cur.hash !== hash) throw new Error("CONTENT_CHANGED");
    // Video & Reels: the video behind the item must still be exactly the one in the approved content.
    if ((await mediaFingerprint(t, ownerId, cur.assetId)) !== (cur.mediaFingerprint ?? "")) throw new Error("CONTENT_CHANGED");
    if (!approve) {
      const r = await t(`UPDATE content_items SET status='rejected',decision_reason=$3,updated_at=$4 WHERE owner_id=$1 AND id=$2 AND status='pending_approval' AND content_hash=$5 RETURNING id`, [ownerId, id, reason.slice(0, 300), now, hash]);
      if (!r.rows.length) throw new Error("NOT_PENDING");
      return null;
    }
    let link = cur.link;
    if (cur.linkUrl && deps.recheckLink) {
      link = await deps.recheckLink(cur.linkUrl).catch(() => null);
      if (!link || !link.ok || (cur.link?.priceFromCents ?? null) !== (link.priceFromCents ?? null)) throw new Error("PRICE_CHANGED");
    }
    const { checks, ready } = await computeChecks(t, ownerId, cur, link, await loadBrand(t, ownerId), { ...deps, now });
    if (!ready) return { checksFailed: { checks, ready } };
    await t(`UPDATE content_items SET checks_json=$3,ready=$4 WHERE owner_id=$1 AND id=$2`, [ownerId, id, JSON.stringify(checks), ready]);
    const spec = FORMAT_SPECS[cur.format];
    const expiresAt = statesPrice(cur) ? now + PRICE_CONTENT_TTL_MS : null;
    if (expiresAt !== null && cur.scheduledAt !== null && cur.scheduledAt > expiresAt) throw new Error("PRICE_CONTENT_TOO_EARLY");
    const until = (cur.scheduledAt ?? now) + 7 * 86_400_000;
    const mediaUrl = spec.publish === "graph" && cur.assetId && deps.mediaUrl ? deps.mediaUrl(cur.assetId, until) : "";
    if (spec.publish === "graph" && cur.assetId && !mediaUrl) throw new Error("MEDIA_URL_UNAVAILABLE");
    const r = await t(`UPDATE content_items SET status=$3,approved_hash=content_hash,approved_by=$4,approved_at=$5,expires_at=$6,decision_reason=$7,updated_at=$5 WHERE owner_id=$1 AND id=$2 AND status='pending_approval' AND content_hash=$8 RETURNING id`,
      [ownerId, id, spec.publish === "graph" ? "scheduled" : "approved", actorId, now, expiresAt, reason.slice(0, 300), hash]);
    if (!r.rows.length) throw new Error("NOT_PENDING");
    if (spec.publish !== "graph") return null;
    const post = await t(`INSERT INTO social_posts(owner_id,channels,caption,image_url,link_url,scheduled_at,status,created_by,approved_by,approved_at,created_at,updated_at,content_item_id,asset_id,account_key,format,campaign_key,expires_at)
      VALUES($1,$2,$3,$4,$5,$6,'scheduled',$7,$7,$8,$8,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
      [ownerId, JSON.stringify([spec.platform]), publishText(cur), mediaUrl, cur.format === "facebook_feed" ? cur.linkUrl : "", cur.scheduledAt, actorId, now, id, cur.assetId, cur.accountKey, cur.format, cur.campaignKey || null, expiresAt]);
    await t(`UPDATE content_items SET social_post_id=$3 WHERE owner_id=$1 AND id=$2`, [ownerId, id, Number(post.rows[0].id)]);
    return null;
  });
  if (out?.checksFailed) {
    // Kept for the page (outside the transaction, which changed nothing).
    await q(`UPDATE content_items SET checks_json=$3,ready=$4 WHERE owner_id=$1 AND id=$2 AND status='pending_approval'`, [ownerId, id, JSON.stringify(out.checksFailed.checks), out.checksFailed.ready]);
    throw new Error("CHECKS_FAILED");
  }
}

/** Cancel an item (and its scheduled post, if not already sending). */
export async function cancelItem(q: Q, ownerId: string, id: number, now = Date.now()): Promise<void> {
  const cur = await getItem(q, ownerId, id);
  if (!cur) throw new StudioError("NOT_FOUND");
  if (cur.status === "published" || cur.status === "cancelled") throw new StudioError("INVALID_TRANSITION");
  await cancelPostOf(q, ownerId, cur, "CANCELLED", now);
  await q(`UPDATE content_items SET status='cancelled',updated_at=$3 WHERE owner_id=$1 AND id=$2 AND status<>'published'`, [ownerId, id, now]);
}

export const TIKTOK_URL = /^https:\/\/(www\.|m\.|vm\.|vt\.)?tiktok\.com\/[A-Za-z0-9@._\-/?=&%]+$/;

/** TikTok manual package: staff posted it in the TikTok app — «Δημοσιεύτηκε» stores the post URL. */
export async function markManualPublished(q: Q, ownerId: string, id: number, url: string, actorId: number, now = Date.now()): Promise<void> {
  const u = String(url).trim();
  if (!TIKTOK_URL.test(u) || u.length > 500) throw new StudioError("INVALID_URL");
  const cur = await getItem(q, ownerId, id);
  if (!cur) throw new StudioError("NOT_FOUND");
  if (FORMAT_SPECS[cur.format].publish !== "manual") throw new StudioError("NOT_MANUAL");
  if (cur.status !== "approved" || !cur.approved) throw new StudioError("NOT_APPROVED");
  if (isKilled(await listKillSwitches(q, ownerId), cur.platform, cur.campaignKey)) throw new StudioError("KILL_SWITCH");
  const r = await q(`UPDATE content_items SET status='published',manual_url=$3,manual_published_by=$4,manual_published_at=$5,updated_at=$5 WHERE owner_id=$1 AND id=$2 AND status='approved' AND approved_hash=content_hash RETURNING id`, [ownerId, id, u, actorId, now]);
  if (!r.rows.length) throw new StudioError("NOT_APPROVED");
}

/** The TikTok manual posting package (video ref, caption, hashtags, suggested time) — shown only for an approved item. */
export function manualPackage(it: ItemView) {
  if (FORMAT_SPECS[it.format].publish !== "manual") return null;
  return { itemId: it.id, videoAssetId: it.assetId, caption: it.caption, hashtags: it.hashtags, text: publishText(it), suggestedAt: it.scheduledAt, videoScript: it.videoScript, ready: it.status === "approved" && it.approved, publishedUrl: it.manualUrl };
}

// ───────────────────────────── batch approval (weekly / monthly plan) ─────────────────────────────

export type BatchItem = { id: number; hash: string };
export type BatchResult = { id: number; outcome: string; code: string };

/**
 * Approve a plan: each item is decided on its own through the Approval Center procedure (`decideOne` = decide() of
 * lib/approval-center-core with source «marketing_content»), with its own hash and idempotency key. An item changed
 * since the owner looked at the plan is refused (CONTENT_CHANGED) — only that item; the others are approved.
 */
export async function decideBatch(decideOne: (x: { itemId: number; hash: string; idempotencyKey: string }) => Promise<{ outcome: string; code: string }>, items: BatchItem[], batchKey: string): Promise<BatchResult[]> {
  if (!/^[A-Za-z0-9_-]{16,60}$/.test(batchKey)) throw new StudioError("INVALID_KEY");
  const out: BatchResult[] = [];
  for (const i of items.slice(0, 200)) {
    const r = await decideOne({ itemId: i.id, hash: i.hash, idempotencyKey: `${batchKey}-${i.id}` });
    out.push({ id: i.id, outcome: r.outcome, code: r.code });
  }
  return out;
}

// ───────────────────────────── page state ─────────────────────────────

/** Studio / calendar state: blocks posts whose asset is unusable first, then lists. */
export async function studioState(q: Q, ownerId: string, range?: { from: number; to: number }, now = Date.now()) {
  await blockPostsWithUnusableAsset(q, ownerId, now);
  const [brand, items, killSwitches, accounts] = await Promise.all([loadBrand(q, ownerId), listItems(q, ownerId, range), listKillSwitches(q, ownerId), connectedAccounts(q, ownerId)]);
  return { brand, items, killSwitches, accounts, viewedAt: now };
}

