// Review fixes on the Social Manager (S2/S5/legacy social): approval bound to the hash the owner saw (C1), decide /
// edit as one transaction with every check before the status change (C2), the publisher's outcome fed back to the
// Content Studio item and the kill switch never cancelling what already went out (C3), the legacy /pms/social route:
// owner-only approval and images only from usable S2 assets (C4). PGlite, no network.
/* eslint-disable @typescript-eslint/no-explicit-any -- PGlite rows */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { createItems, connectedAccounts, decideItem, refuseVideoFormats, StudioError, editItem, engageKillSwitch, getItem, submitItem, type StudioDeps, type Q } from "../lib/marketing/studio.ts";
import { decide, loadDecidableItems, type Executor } from "../lib/approval-center-core.ts";
import { blockLegacyImagePosts, legacyImageAsset, sweepAndBlock } from "../lib/marketing/assets.ts";
import { cancelSocialPost } from "../lib/marketing/post-blocks.ts";
import { staffSendKilled } from "../lib/marketing/kill-switches.ts";
import { can } from "../lib/security/permissions.ts";
import { FORMATS, FORMAT_SPECS } from "../lib/marketing/content-core.ts";
import { ERROR_LABEL, VIDEO_SOON_FORMATS, VIDEO_SOON_TEXT } from "../lib/marketing/studio-labels.ts";
import { GraphError, assetMediaToken, publishDue, reportToItem, resolveUncertain, validAssetMediaToken } from "../scripts/social-publish-core.mjs";

const O = "hotel-corali";
const H = 3_600_000, DAY = 86_400_000;
const NOW = Date.parse("2027-05-10T08:00:00Z");
type Row = Record<string, any>;

async function db() {
  const d = new PGlite();
  await d.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const q = async (sql: string, p: unknown[] = []) => ({ rows: (await d.query(sql, p)).rows as Row[] });
  const pool = { query: async (sql: string, p: unknown[] = []) => { const r = await d.query<Row>(sql, p); return { rows: r.rows, rowCount: r.affectedRows || r.rows.length }; } };
  // The app's tx runner, on PGlite.
  const tx = <T,>(work: (t: Q) => Promise<T>) => d.transaction((t) => work(async (sql, p) => ({ rows: (await t.query(sql, p)).rows as Row[] })));
  return { d, q, pool, tx };
}
async function connectMeta(q: (s: string, p?: unknown[]) => Promise<unknown>) {
  await q(`INSERT INTO provider_connections(owner_id,provider_key,active,settings_json,secrets_encrypted,updated_by,updated_at) VALUES($1,'meta',1,$2,'','test',$3)`, [O, JSON.stringify({ pageId: "111", instagramAccountId: "222", testPage: true }), NOW]);
}
async function asset(q: (s: string, p?: unknown[]) => Promise<{ rows: Row[] }>, x: { origin?: string; ref?: string; status?: string; licenceExpiresAt?: number | null } = {}) {
  const r = await q(`INSERT INTO marketing_assets(owner_id,origin,origin_ref,mime,status,needs_location_strip,creator,source,licence,licence_expires_at,people_pictured,confirmed_by,confirmed_at,created_at,updated_at)
    VALUES($1,$2,$3,'image/jpeg',$4,false,'Owner','own','own',$5,'no',1,$6,$6,$6) RETURNING id`, [O, x.origin ?? "upload", x.ref ?? `r${Math.random()}`, x.status ?? "APPROVED", x.licenceExpiresAt ?? null, NOW - DAY]);
  return Number(r.rows[0].id);
}
async function fbItem(q: Q, deps: StudioDeps, assetId: number | null = null) {
  const accounts = await connectedAccounts(q, O);
  const [id] = await createItems(q, O, { formats: ["facebook_feed"], languages: ["en"], market: "INTL", topic: "beach", staffBrief: "", assetId, scheduledAt: NOW + DAY, campaignKey: "c1", accounts }, 7, deps);
  return id;
}
const imageMedia = (assetId: number) => ({ assetId, asset: { status: "APPROVED", licenceExpiresAt: null, needsLocationStrip: false, confirmedBy: 1 }, kind: "image" as const, mime: "image/jpeg", width: 1080, height: 1080, durationSec: null });

test("C1 Content Studio approval is bound to the hash the owner approved (not the hash stored at execution time)", async () => {
  const { d, q } = await db();
  try {
    await connectMeta(q);
    const deps: StudioDeps = { now: NOW };
    const id = await fbItem(q, deps);
    await submitItem(q, O, id, deps);
    const seen = (await getItem(q, O, id))!.hash;
    // The content changes after the owner looked at it (the center re-check passed a moment before).
    await q(`UPDATE content_items SET caption='Changed text',content_hash='0000000000000000000000000000000000000000000000000000000000000000' WHERE id=$1`, [id]);
    await assert.rejects(decideItem(q, O, id, true, "", 1, deps, seen), /CONTENT_CHANGED/);
    let it = (await getItem(q, O, id))!;
    assert.equal(it.status, "pending_approval");
    assert.equal((await q(`SELECT count(*)::int n FROM social_posts`)).rows[0].n, 0);
    // The center passes the hash the person approved to the executor.
    const items = (await loadDecidableItems(q, O, (p) => can("owner", p as never), "el")).items.filter((i) => i.source === "marketing_content");
    let got = "";
    const ex: Executor = async (x) => { got = x.hash; };
    const r = await decide(q, { ownerId: O, source: "marketing_content", itemId: id, approve: true, reason: "", hash: items[0].hash, viewedAt: Date.now(), idempotencyKey: "c1-key-0000000000001", actor: { id: 1, may: (p) => can("owner", p as never) } }, { marketing_content: ex });
    assert.equal(r.outcome, "approved"); assert.equal(got, items[0].hash);
    it = (await getItem(q, O, id))!;
    assert.equal(it.status, "pending_approval", "the fake executor changed nothing");
  } finally { await d.close(); }
});

test("C2 decide: every check before the status change (MEDIA_URL_UNAVAILABLE leaves it pending, no orphan post); one transaction", async () => {
  const { d, q, tx } = await db();
  try {
    await connectMeta(q);
    const a = await asset(q);
    const deps: StudioDeps = { now: NOW, media: async (id) => imageMedia(id), mediaUrl: () => "" };
    const id = await fbItem(q, deps, a);
    await submitItem(q, O, id, deps);
    await assert.rejects(decideItem(q, O, id, true, "", 1, deps), /MEDIA_URL_UNAVAILABLE/);
    assert.equal((await getItem(q, O, id))!.status, "pending_approval");
    assert.equal((await q(`SELECT count(*)::int n FROM social_posts`)).rows[0].n, 0);
    // A failure while inserting the post rolls the approval back too (transaction).
    const failing: StudioDeps = { ...deps, mediaUrl: (x, until) => `https://pms.example/api/public/marketing-asset/${x}?e=${until}&t=x`, tx: (work) => tx((t) => work(async (sql, p) => { if (/INSERT INTO social_posts/.test(sql)) throw new Error("BOOM"); return t(sql, p); })) };
    await assert.rejects(decideItem(q, O, id, true, "", 1, failing), /BOOM/);
    let it = (await getItem(q, O, id))!;
    assert.deepEqual([it.status, it.approved, it.socialPostId], ["pending_approval", false, null]);
    await decideItem(q, O, id, true, "", 1, { ...failing, tx });
    it = (await getItem(q, O, id))!;
    assert.equal(it.status, "scheduled"); assert.ok(it.socialPostId);
    // editItem under the row lock: a change after approval cancels the post and resets the item in the same unit.
    const edited = await editItem(q, O, id, { caption: "A new caption about the beach in Piso Livadi." }, 7, { ...deps, tx });
    assert.deepEqual([edited.status, edited.socialPostId], ["draft", null]);
    assert.equal((await q(`SELECT status FROM social_posts WHERE id=$1`, [it.socialPostId])).rows[0].status, "cancelled");
    const src = readFileSync("lib/marketing/studio.ts", "utf8");
    assert.match(src, /FOR UPDATE/);
    assert.match(readFileSync("lib/marketing/studio-app.ts", "utf8"), /tx: \(work\) => withTransaction/);
  } finally { await d.close(); }
});

test("C3 publisher feeds the outcome back to the item; the kill switch never cancels an item that was published", async () => {
  const { d, q, pool } = await db();
  try {
    await connectMeta(q);
    const deps: StudioDeps = { now: NOW };
    const ids = [await fbItem(q, deps), await fbItem(q, deps), await fbItem(q, deps)];
    for (const id of ids) { await submitItem(q, O, id, deps); await decideItem(q, O, id, true, "", 1, deps); }
    let n = 0;
    const send = async () => {
      n++;
      if (n === 1) return { id: "fb_1" };
      if (n === 2) throw new GraphError("no answer", "uncertain");
      throw new GraphError("refused", "rejected");
    };
    await q(`UPDATE social_posts SET attempts=2 WHERE content_item_id=$1`, [ids[2]]); // last attempt → final failure
    const run = await publishDue({ pool, owner: O, send, workerId: "w1", now: () => NOW + DAY + H, allowS5: true, ratePerHour: 0 });
    assert.equal(run.claimed, 3);
    const st = async (id: number) => (await getItem(q, O, id))!.status;
    assert.deepEqual([await st(ids[0]), await st(ids[1]), await st(ids[2])], ["published", "uncertain", "failed"]);
    const r = await engageKillSwitch(q, O, "channel", "all", "stop", 1, NOW + DAY + 2 * H);
    assert.deepEqual(r.cancelledItems, [], "nothing that went out (or may have) is marked cancelled");
    assert.deepEqual([await st(ids[0]), await st(ids[1])], ["published", "uncertain"]);
    // A person confirms the uncertain one was published.
    const post = Number((await getItem(q, O, ids[1]))!.socialPostId);
    const res = await resolveUncertain({ pool, owner: O, id: post, channel: "facebook", outcome: "published", externalId: "fb_2", by: "owner" });
    assert.equal(res.ok, true);
    assert.equal(await st(ids[1]), "published");
  } finally { await d.close(); }
});

test("C4 legacy /pms/social: approval needs marketing.approve; the image must be a usable S2 asset of ours", async () => {
  const { d, q } = await db();
  try {
    const KEY = "k".repeat(40);
    const opts = (validUntil = NOW + DAY) => ({ origins: ["https://pms.example", "https://book.example"], validUntil, now: NOW, validToken: (id: number, e: number, t: string) => validAssetMediaToken(KEY, O, id, e, t, NOW) });
    assert.deepEqual(await legacyImageAsset(q, O, "https://evil.example/x.jpg", opts()), { ok: false, code: "IMAGE_NOT_AN_ASSET" });
    assert.deepEqual(await legacyImageAsset(q, O, "javascript:alert(1)", opts()), { ok: false, code: "IMAGE_URL_INVALID" });
    assert.deepEqual(await legacyImageAsset(q, O, "https://pms.example/uploads/any.jpg", opts()), { ok: false, code: "IMAGE_NOT_AN_ASSET" });
    // A room photo is accepted only once it is an APPROVED asset with rights confirmed.
    assert.deepEqual(await legacyImageAsset(q, O, "https://pms.example/api/public/room-photos/5", opts()), { ok: false, code: "IMAGE_NOT_AN_ASSET" });
    const pending = await asset(q, { origin: "room_photo", ref: "room_photo:5", status: "PENDING_RIGHTS" });
    assert.deepEqual(await legacyImageAsset(q, O, "https://pms.example/api/public/room-photos/5", opts()), { ok: false, code: "IMAGE_ASSET_NOT_USABLE" });
    await q(`UPDATE marketing_assets SET status='APPROVED' WHERE id=$1`, [pending]);
    assert.deepEqual(await legacyImageAsset(q, O, "https://book.example/api/public/room-photos/5", opts()), { ok: true, assetId: pending });
    // The signed asset URL: valid token, not expiring before the post's time, usable asset.
    const a = await asset(q);
    const until = NOW + 3 * DAY;
    const url = `https://pms.example/api/public/marketing-asset/${a}?e=${until}&t=${assetMediaToken(KEY, O, a, until)}`;
    assert.deepEqual(await legacyImageAsset(q, O, url, opts()), { ok: true, assetId: a });
    assert.deepEqual(await legacyImageAsset(q, O, url, opts(NOW + 4 * DAY)), { ok: false, code: "IMAGE_URL_EXPIRES" });
    assert.deepEqual(await legacyImageAsset(q, O, url.replace(/t=[^&]+/, "t=forged"), opts()), { ok: false, code: "IMAGE_NOT_AN_ASSET" });
    await q(`UPDATE marketing_assets SET status='WITHDRAWN' WHERE id=$1`, [a]);
    assert.deepEqual(await legacyImageAsset(q, O, url, opts()), { ok: false, code: "IMAGE_ASSET_NOT_USABLE" });
    const route = readFileSync("app/api/pms/social/route.ts", "utf8");
    assert.match(route, /x\.action === "approve" && !can\(u\.role, "marketing\.approve", u\.permissions\)/);
    assert.match(route, /asset_id/, "the asset id is stored so the publisher re-checks usability at send time");
    assert.equal(can("admin", "marketing.approve"), false, "a second manager can no longer approve a real publication");
  } finally { await d.close(); }
});

test("S1 the hourly marketing cycle runs the asset expiry sweep and takes posts using an expired asset out of the queue", async () => {
  const { q } = await db();
  const a = await asset(q, { origin: "room_photo", ref: "room_photo:40", licenceExpiresAt: NOW + H });
  await q(`INSERT INTO social_posts(id,owner_id,channels,caption,image_url,scheduled_at,status,created_by,created_at,updated_at) VALUES
    (1,$1,'["facebook"]','a','https://corali.example/api/public/room-photos/40',$2,'approved',1,1,1),
    (2,$1,'["facebook"]','b','https://corali.example/api/public/room-photos/40',$2,'published',1,1,1)`, [O, NOW + DAY]);
  const before = await sweepAndBlock(q, O, NOW);
  assert.deepEqual([before.expiredAssetIds, before.blockedNow], [[], []], "a valid licence blocks nothing");
  const r = await sweepAndBlock(q, O, NOW + 2 * H);
  assert.deepEqual(r.expiredAssetIds, [a]);
  assert.deepEqual(r.blockedNow, [1], "the unpublished post is blocked; the published one is left alone");
  const rows = (await q(`SELECT id,status FROM social_posts ORDER BY id`)).rows.map((x) => [Number(x.id), x.status]);
  assert.notEqual(rows[0][1], "approved", "the blocked post can no longer be claimed by the publisher");
  assert.equal(rows[1][1], "published");
  assert.equal((await q(`SELECT status FROM marketing_assets WHERE id=$1`, [a])).rows[0].status, "EXPIRED");
  // Wiring: the signed cycle route runs the sweep (isolated) before the ads cycle; the cron covers owners with assets only.
  const route = readFileSync("app/api/pms/marketing/cycle/route.ts", "utf8");
  assert.match(route, /sweepAndBlock\(marketingQuery, x\.owner[,)][\s\S]*runAdsCycle\(x\.owner\)/);
  assert.match(readFileSync("scripts/marketing-cycle-core.mjs", "utf8"), /SELECT owner_id FROM marketing_assets/);
});

test("S2 video gate: the VIDEO_NOT_SUPPORTED_YET mechanism stays wired everywhere; since the video editor the list is empty (video formats enabled)", () => {
  // The video editor (docs/social-manager/VIDEO-REELS-EL.md) enabled every video format: nothing is refused any more…
  assert.deepEqual([...VIDEO_SOON_FORMATS], [], "video formats are enabled by the server-side video editor");
  assert.ok(FORMATS.filter((f) => FORMAT_SPECS[f].media === "video").length >= 2, "the core still has the video formats");
  assert.doesNotThrow(() => refuseVideoFormats(["facebook_feed", "instagram_story"]));
  assert.doesNotThrow(() => refuseVideoFormats(["instagram_feed", "instagram_reel", "tiktok_video"]));
  // …but the gate itself is kept: putting a format back on the list refuses it again with the same error.
  assert.match(readFileSync("lib/marketing/studio.ts", "utf8"), /formats\.filter\(videoNotSupportedYet\);\s*if \(video\.length\) throw new StudioError\("VIDEO_NOT_SUPPORTED_YET"/);
  assert.equal(VIDEO_SOON_TEXT[0], "Βίντεο: έρχεται σε επόμενη έκδοση");
  assert.ok(ERROR_LABEL.VIDEO_NOT_SUPPORTED_YET);
  const studioRoute = readFileSync("app/api/pms/marketing/studio/route.ts", "utf8");
  assert.match(studioRoute, /action === "generate"\) \{\s*refuseVideoFormats\(x\.formats\)/, "generate refuses before creating anything");
  assert.match(studioRoute, /action === "submit"\) \{[\s\S]{0,200}refuseVideoFormats\(\[it\.format\]\)[\s\S]{0,80}submitItem/);
  assert.match(readFileSync("app/api/pms/marketing/_studio.ts", "utf8"), /VIDEO_NOT_SUPPORTED_YET\)\$\/\.test\(e\.code\) \? 400/);
  assert.match(readFileSync("app/api/pms/marketing/calendar/route.ts", "utf8"), /refuseVideoFormats\(chosen\.map/);
  assert.match(readFileSync("lib/marketing/calendar-app.ts", "utf8"), /filter\(\(s\) => !videoNotSupportedYet\(s\.format\)\)/);
  const ui = readFileSync("app/pms/marketing/studio/studio-client.tsx", "utf8");
  assert.match(ui, /videoNotSupportedYet\(f\)\s*\? <label[^>]*><input type="checkbox" checked=\{false\} disabled \/>/);
  assert.match(ui, /VIDEO_SOON_TEXT\[el \? 0 : 1\]/);
  assert.ok(readFileSync("docs/social-manager/VIDEO-NOT-YET-EL.md", "utf8").includes("VIDEO_NOT_SUPPORTED_YET"));
});

test("N2 legacy cancel: the Content Studio item is cancelled only when its post actually was (not after the publisher claimed it)", async () => {
  const { d, q, tx } = await db();
  try {
    await connectMeta(q);
    const deps: StudioDeps = { now: NOW };
    const [a, b] = [await fbItem(q, deps), await fbItem(q, deps)];
    for (const id of [a, b]) { await submitItem(q, O, id, deps); await decideItem(q, O, id, true, "", 1, deps); }
    const postOf = async (id: number) => Number((await getItem(q, O, id))!.socialPostId);
    // The publisher claimed post A a moment before the click: nothing is cancelled, the item stays scheduled.
    const pa = await postOf(a), pb = await postOf(b);
    await q(`UPDATE social_posts SET status='processing' WHERE id=$1`, [pa]);
    assert.equal(await tx((t) => cancelSocialPost(t, O, pa, NOW)), false);
    assert.equal((await getItem(q, O, a))!.status, "scheduled");
    assert.equal(await tx((t) => cancelSocialPost(t, O, pb, NOW)), true);
    assert.equal((await getItem(q, O, b))!.status, "cancelled");
    const route = readFileSync("app/api/pms/social/route.ts", "utf8");
    assert.match(route, /const done = await withTransaction\(\(c\) => cancelSocialPost\([\s\S]{0,200}if \(!done\) return Response\.json\(\{ ok: false, error: "ALREADY_PUBLISHING" \}, \{ status: 409 \}\)/);
    assert.doesNotMatch(route, /UPDATE content_items SET status='cancelled'/, "no unconditional item cancel left in the route");
  } finally { await d.close(); }
});

test("K3 legacy reply: the «all» kill switch blocks the /pms/social staff reply on every platform", async () => {
  const { d, q } = await db();
  try {
    assert.equal(await staffSendKilled(q, O), null);
    await q(`INSERT INTO marketing_kill_switches(owner_id,scope,scope_key,active,reason,engaged_by,engaged_at) VALUES($1,'channel','all',true,'stop',1,$2)`, [O, NOW]);
    assert.equal(await staffSendKilled(q, O), "KILL_SWITCH_ALL");
    const route = readFileSync("app/api/pms/social/route.ts", "utf8");
    const gate = route.indexOf('x.action === "reply" && await staffSendKilled(pgQ, u.ownerId)');
    assert.ok(gate > 0 && gate < route.indexOf('x.action === "reply" && x.platform === "tiktok"') && gate < route.indexOf('x.action === "reply" && x.platform === "whatsapp"'), "checked before every reply branch");
    assert.match(readFileSync("lib/marketing/kill-switches.ts", "utf8"), /legacy \/api\/pms\/social «reply» action refuse with KILL_SWITCH_ALL/);
  } finally { await d.close(); }
});

test("C4 residual: legacy posts approved earlier with an image that is not a usable asset are blocked by the hourly sweep; no image → untouched", async () => {
  const { d, q } = await db();
  try {
    const good = await asset(q, { origin: "room_photo", ref: "room_photo:40" });
    await q(`INSERT INTO social_posts(id,owner_id,channels,caption,image_url,scheduled_at,status,approved_by,approved_at,created_by,created_at,updated_at) VALUES
      (1,$1,'["facebook"]','a','https://evil.example/x.jpg',$2,'approved',2,1,1,1,1),
      (2,$1,'["facebook"]','b','',$2,'approved',2,1,1,1,1),
      (3,$1,'["facebook"]','c','https://corali.example/api/public/room-photos/40',$2,'scheduled',2,1,1,1,1),
      (4,$1,'["facebook"]','d','https://corali.example/api/public/marketing-asset/9?e=1&t=bad',$2,'approved',2,1,1,1,1),
      (5,$1,'["facebook"]','e','https://evil.example/y.jpg',$2,'published',2,1,1,1,1)`, [O, NOW + DAY]);
    const opts = { origins: ["https://corali.example"], validToken: () => false };
    const blocked = await blockLegacyImagePosts(q, O, opts, NOW);
    assert.deepEqual(blocked.sort(), [1, 4]);
    const rows = Object.fromEntries((await q(`SELECT id,status,blocked_reason,asset_id FROM social_posts ORDER BY id`)).rows.map((r) => [Number(r.id), [r.status, r.blocked_reason, r.asset_id === null ? null : Number(r.asset_id)]]));
    assert.deepEqual(rows[1], ["draft", "IMAGE_NOT_AN_ASSET", null], "back to draft with the reason: the publisher can no longer claim it");
    assert.deepEqual(rows[2], ["approved", null, null], "a post without an image is not touched");
    assert.deepEqual(rows[3], ["scheduled", null, good], "a usable asset passes and its id is recorded");
    assert.equal(rows[4][0], "draft"); assert.equal(rows[5][0], "published");
    // Wired into the hourly sweep of the signed cycle route.
    assert.match(readFileSync("app/api/pms/marketing/cycle/route.ts", "utf8"), /sweepAndBlock\(marketingQuery, x\.owner, Date\.now\(\), legacyImageCheck\(x\.owner\)\)/);
  } finally { await d.close(); }
});

// Last in the file: it teaches the publisher (module state) that this database refuses 'failed'.
test("N3 older schema without 'failed' / 'uncertain': the publisher skips them quietly (one warning, no error per post)", async () => {
  const { d, q, pool } = await db();
  try {
    await connectMeta(q);
    const deps: StudioDeps = { now: NOW };
    const id = await fbItem(q, deps);
    await submitItem(q, O, id, deps); await decideItem(q, O, id, true, "", 1, deps);
    await d.exec(`ALTER TABLE content_items DROP CONSTRAINT content_items_status_check; ALTER TABLE content_items ADD CONSTRAINT content_items_status_check CHECK (status IN ('draft','pending_approval','approved','scheduled','rejected','cancelled','published'))`);
    const warn = console.warn, error = console.error;
    const seen = { warn: 0, error: 0 };
    console.warn = () => { seen.warn++; }; console.error = () => { seen.error++; };
    try {
      for (let i = 0; i < 3; i++) assert.equal(await reportToItem(pool, O, { content_item_id: id }, "failed", NOW), false);
    } finally { console.warn = warn; console.error = error; }
    assert.deepEqual(seen, { warn: 1, error: 0 });
    assert.equal((await getItem(q, O, id))!.status, "scheduled");
    assert.equal(await reportToItem(pool, O, { content_item_id: id }, "published", NOW), true, "published is still written");
    assert.ok(readFileSync("docs/social-manager/C0-MIGRATION-NOTE-EL.md", "utf8").includes("content_items_status_check"));
  } finally { await d.close(); }
});
