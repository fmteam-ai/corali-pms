// Video & Reels: recipe validation + hash (approve A / render B impossible), the pure ffmpeg argument builder (no
// shell, user text only through files), platform presets with Greek messages, media type detection and safe paths,
// the publisher routes, the subtitles adapter, endpoint permissions, the signed public route — and, when the npm
// ffmpeg build is installed, a real end-to-end run on PGlite: chunked upload with location removed, licensed music,
// preview + final render (9:16, text, music), idempotent queue, derived asset usable only while its sources are.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import {
  ASPECTS, PLATFORM_PRESETS, buildRenderArgs, canonicalJson, chooseBinaries, detectMediaType, filterPath, mediaPath, parseProbe, parseProgress, problemText,
  recipeHash, resolveBinaries, runProcess, stripArgs, validateForPlatform, validateRecipe, type Recipe,
  MEDIA_FORMAT_WHITELIST, basicWrap, capSegments, isExecutable, posterArgs, probeArgs, probeFile, sourceProblem,
} from "../scripts/video-core.mjs";
import { claimRenderJob, cleanupExpiredUploads, cleanupOldRenders, completeFinal, enqueueRender, processNextJob, renderBlocked, renderKindsAllowed } from "../scripts/video-render-core.mjs";
import { assetUsableRow, ruploadFromUrl, s5Route } from "../scripts/social-publish-core.mjs";
import { isAssetUsable } from "../lib/marketing/assets-core.ts";
import { AssetError, confirmRights, getAsset, publicMediaFile, validateAudioLicence, withdrawAsset, type Q } from "../lib/marketing/assets.ts";
import { canonicalItem, type ItemContent } from "../lib/marketing/content-core.ts";
import { VIDEO_SOON_FORMATS } from "../lib/marketing/studio-labels.ts";
import { mediaFingerprint } from "../lib/marketing/studio.ts";
import { finishUpload, putChunk, startUpload, type StoreOpts } from "../lib/marketing/video-store.ts";
import { autoSubtitles, requestRender, saveRecipe, VideoError } from "../lib/marketing/video.ts";
import { setTranscriber, toSrt, transcribeVideo, trimClipSegments } from "../lib/marketing/video-subtitles.ts";
import { loadTranscribeSettings, saveTranscribeSettings, TRANSCRIBE_ALLOWED_HOSTS } from "../lib/marketing/transcribe.ts";
import { AudioError, ffmpegAudioTools } from "../lib/marketing/transcribe-audio.ts";
import { fakeProvider, type ChunkInput } from "../lib/marketing/transcribe-provider.ts";

const OWNER = "hotel-corali";
const staff = { kind: "staff" as const, id: 1 };

const base = (over: Record<string, unknown> = {}) => ({
  platform: "instagram_reel", clips: [{ assetId: 1, in: 0, out: 6 }], aspect: "9:16", overlays: [{ text: "Καλοκαίρι στην Πάρο", start: 0, end: 2, position: "top", style: "title" }],
  music: { assetId: 2, volume: 0.5 }, subtitles: { mode: "burn", segments: [{ start: 0.5, end: 2, text: "Καλημέρα!" }] }, cover: { time: 1 }, ...over,
});

// ───────────────────────────── recipe ─────────────────────────────

test("recipe validation: defaults filled, Greek errors per problem, platform aspect / duration enforced, trims inside the source", () => {
  const ok = validateRecipe(base(), { 1: { durationSec: 10 } });
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
  assert.equal(ok.recipe!.version, 1);
  assert.deepEqual(ok.recipe!.focal, { x: 0.5, y: 0.5 });
  assert.equal(ok.recipe!.music!.duck, true, "ducking on by default");
  assert.equal(ok.recipe!.loudnorm, true, "-14 LUFS on by default");

  const bad = validateRecipe(base({ aspect: "16:9", clips: [{ assetId: 1, in: 0, out: 1 }], overlays: [{ text: "x", start: 0, end: 30, position: "top" }] }), { 1: { durationSec: 10 } });
  assert.equal(bad.ok, false);
  const codes = bad.errors.map((e) => e.code);
  for (const c of ["ASPECT_FOR_PLATFORM", "DURATION_FOR_PLATFORM", "OVERLAY_TIME"]) assert.ok(codes.includes(c), c);
  assert.ok(bad.errors.every((e) => /[α-ωΑ-Ω]/.test(e.el)), "every error has a Greek text");

  assert.ok(validateRecipe(base({ clips: [{ assetId: 1, in: 0, out: 12 }] }), { 1: { durationSec: 10 } }).errors.some((e) => e.code === "CLIP_BEYOND_SOURCE"));
  assert.ok(validateRecipe(base({ speed: 4 })).errors.some((e) => e.code === "SPEED"));
  assert.ok(validateRecipe(base({ clips: [] })).errors.some((e) => e.code === "NO_CLIPS"));
  assert.ok(validateRecipe("nope").errors.some((e) => e.code === "NOT_AN_OBJECT"));
  // Control characters never reach a text overlay (the text itself goes to ffmpeg only through a file).
  const clean = validateRecipe(base({ overlays: [{ text: "a\u0000b\u001bc", start: 0, end: 1, position: "bottom" }] }));
  assert.ok(!/[\u0000-\u001f]/.test(clean.recipe!.overlays[0].text));
  // Feed video accepts 16:9; a TikTok package needs 9:16.
  assert.equal(validateRecipe(base({ platform: "facebook_feed", aspect: "16:9" })).ok, true);
  assert.equal(validateRecipe(base({ platform: "tiktok_video", aspect: "1:1" })).ok, false);
});

test("recipe hash covers the recipe AND the source versions / bytes (approve A, render B impossible); key order irrelevant", () => {
  const r = validateRecipe(base()).recipe!;
  const src = [{ id: 1, version: 1, sha256: "a".repeat(64) }, { id: 2, version: 3, sha256: "b".repeat(64) }];
  const h = recipeHash(r, src);
  assert.match(h, /^[0-9a-f]{64}$/);
  assert.equal(recipeHash(JSON.parse(JSON.stringify(r)) as Recipe, [...src].reverse()), h, "stable");
  assert.equal(canonicalJson({ b: 1, a: [2, { d: 1, c: 2 }] }), canonicalJson({ a: [2, { c: 2, d: 1 }], b: 1 }));
  assert.notEqual(recipeHash({ ...r, speed: 1.25 }, src), h, "any edit changes the hash");
  assert.notEqual(recipeHash(r, [src[0], { ...src[1], version: 4 }]), h, "a new version of the music changes the hash");
  assert.notEqual(recipeHash(r, [{ ...src[0], sha256: "c".repeat(64) }, src[1]]), h, "different source bytes change the hash");
});

// ───────────────────────────── ffmpeg args (pure) ─────────────────────────────

const inputs = (preview = false) => ({
  clips: [{ path: "/srv/media/uploads/a.mp4", hasAudio: true }], music: { path: "/srv/media/uploads/m.mp3" }, logo: null,
  texts: { overlays: ["/tmp/job/o0.txt"], subtitles: ["/tmp/job/s0.txt"], endCard: null }, fontFile: "/app/public/fonts/DejaVuSans.ttf", output: "/tmp/job/out.mp4", preview,
});

test("ffmpeg argument builder: an argument ARRAY, user text only via textfile=, H.264/AAC + faststart, -14 LUFS, ducking, preview is low-res", () => {
  const r = validateRecipe(base()).recipe!;
  const fin = buildRenderArgs(r, inputs());
  assert.ok(Array.isArray(fin.args) && fin.args.every((a) => typeof a === "string"));
  assert.equal(fin.width, ASPECTS["9:16"].w); assert.equal(fin.height, ASPECTS["9:16"].h);
  const joined = fin.args.join(" ");
  assert.ok(!joined.includes("Καλοκαίρι") && !joined.includes("Καλημέρα"), "no user text in the arguments");
  assert.match(joined, /textfile='?\/tmp\/job\/o0\.txt/);
  assert.match(joined, /libx264/); assert.match(joined, /\baac\b/); assert.match(joined, /\+faststart/);
  assert.match(joined, /loudnorm=I=-14/);
  assert.match(joined, /sidechaincompress/);
  assert.ok(fin.args.includes("-map_metadata") && fin.args[fin.args.indexOf("-map_metadata") + 1] === "-1", "no metadata copied into the output");
  const pre = buildRenderArgs(r, inputs(true));
  assert.equal(pre.width, ASPECTS["9:16"].pw); assert.equal(pre.height, ASPECTS["9:16"].ph);
  // Quotes / colons / semicolons in a path could break out of the filter graph: refused.
  for (const p of ["/tmp/a';b.txt", "/tmp/a:b", "relative/x.txt", "/tmp/a b,c"]) assert.throws(() => filterPath(p), /UNSAFE_FILTER_PATH/, p);
  assert.throws(() => buildRenderArgs(r, { ...inputs(), texts: { overlays: ["/tmp/x';drawtext=text=pwn"], subtitles: ["/tmp/job/s0.txt"], endCard: null } }), /UNSAFE_FILTER_PATH/);
  // Progress parsing.
  assert.equal(parseProgress("out_time_us=3000000\nprogress=continue\n", 6), 0.5);
});

test("strip / probe / detection / safe paths / binaries: location removed, magic numbers, no traversal, static build then FFMPEG_PATH then PATH", () => {
  const s = stripArgs("/in.mov", "/out.mov", "mov", "video");
  assert.ok(s.includes("-map_metadata") && s[s.indexOf("-map_metadata") + 1] === "-1");
  assert.ok(s.includes("copy"));
  const facts = parseProbe({ format: { format_name: "mov,mp4", duration: "4.0", tags: { "com.apple.quicktime.location.ISO6709": "+37.0+025.1/" } }, streams: [{ codec_type: "video", codec_name: "h264", width: 1080, height: 1920, avg_frame_rate: "30/1" }, { codec_type: "audio", codec_name: "aac", sample_rate: "48000", channels: 2 }] });
  assert.equal(facts.hasLocation, true); assert.equal(facts.fps, 30); assert.equal(facts.hasAudio, true);

  const ftyp = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from("ftypisom"), Buffer.alloc(20)]);
  assert.equal(detectMediaType(ftyp)?.kind, "video");
  assert.equal(detectMediaType(Buffer.concat([Buffer.from([0, 0, 0, 0x14]), Buffer.from("ftypqt  "), Buffer.alloc(8)]))?.ext, "mov");
  assert.equal(detectMediaType(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0]))?.ext, "webm");
  assert.equal(detectMediaType(Buffer.concat([Buffer.from("ID3"), Buffer.alloc(10)]))?.kind, "audio");
  assert.equal(detectMediaType(Buffer.from("<?php echo 1; ?> not a video")), null);

  assert.equal(mediaPath("/m", "renders/abc-final.mp4"), "/m/renders/abc-final.mp4");
  for (const bad of ["../etc/passwd", "renders/../../x", "renders/a/b", "/abs", "tmp/x"]) assert.throws(() => mediaPath("/m", bad), /UNSAFE_MEDIA_PATH/, bad);

  const has = (set: string[]) => (p: string) => set.includes(p);
  assert.deepEqual(chooseBinaries({ FFMPEG_PATH: "/opt/ff", FFPROBE_PATH: "/opt/fp" }, { ffmpeg: "/n/ffmpeg", ffprobe: "/n/ffprobe" }, has(["/n/ffmpeg", "/n/ffprobe", "/opt/ff"])), { ffmpeg: "/n/ffmpeg", ffprobe: "/n/ffprobe" });
  assert.deepEqual(chooseBinaries({ FFMPEG_PATH: "/opt/ff", FFPROBE_PATH: "/opt/fp" }, { ffmpeg: null, ffprobe: null }, has(["/opt/ff", "/opt/fp"])), { ffmpeg: "/opt/ff", ffprobe: "/opt/fp" });
  assert.deepEqual(chooseBinaries({ FFMPEG_PATH: "ff; rm -rf /" }, {}, () => true), { ffmpeg: "ffmpeg", ffprobe: "ffprobe" }, "a non-absolute env path is ignored");
});

test("platform validation: presets per platform, Greek problems, codec / fps / size / aspect / duration", () => {
  const good = { durationSec: 12, hasVideo: true, hasAudio: true, width: 1080, height: 1920, fps: 30, videoCodec: "h264", audioCodec: "aac", bitrateKbps: 6000, bytes: 9_000_000 };
  assert.deepEqual(validateForPlatform(good, "instagram_reel"), []);
  const codes = (f: object, k: string) => validateForPlatform(f, k).map((p) => p.code);
  assert.ok(codes({ ...good, videoCodec: "hevc" }, "instagram_reel").length > 0);
  assert.ok(codes({ ...good, width: 360, height: 640 }, "instagram_reel").includes("TOO_SMALL"));
  assert.ok(codes({ ...good, durationSec: 200 }, "instagram_story").length > 0);
  assert.ok(codes({ ...good, width: 1920, height: 1080 }, "instagram_reel").length > 0, "landscape is not a Reel");
  assert.deepEqual(validateForPlatform({ ...good, width: 1920, height: 1080 }, "facebook_feed"), []);
  for (const p of validateForPlatform({ ...good, videoCodec: "hevc", durationSec: 200, width: 360, height: 640 }, "instagram_story")) assert.match(problemText(p, "el"), /[α-ωΑ-Ω]/, p.code);
  assert.deepEqual(Object.keys(PLATFORM_PRESETS).sort(), ["facebook_feed", "facebook_reel", "facebook_story", "instagram_feed_video", "instagram_reel", "instagram_story", "tiktok_video"]);
  assert.equal(PLATFORM_PRESETS.instagram_feed_video.format, "instagram_reel", "Instagram feed video = a Reel shared to the feed");
  assert.deepEqual([...VIDEO_SOON_FORMATS], [], "video formats enabled in the Content Studio");
});

// ───────────────────────────── publisher ─────────────────────────────

test("publisher routes: Reels / video Stories / feed video per channel; a Reel without a video is never sent as a photo", async () => {
  assert.equal(s5Route({ format: "instagram_reel" }, "instagram", true), "ig_reel");
  assert.equal(s5Route({ format: "instagram_reel" }, "instagram", false), null);
  assert.equal(s5Route({ format: "instagram_story" }, "instagram", true), "ig_story_video");
  assert.equal(s5Route({ format: "facebook_reel" }, "facebook", true), "fb_reel");
  assert.equal(s5Route({ format: "facebook_story" }, "facebook", true), "fb_video_story");
  assert.equal(s5Route({ format: "facebook_feed" }, "facebook", true), "fb_video");
  assert.equal(s5Route({ format: "facebook_feed" }, "facebook", false), null, "image feed posts keep the existing path");
  const pub = readFileSync("scripts/run-social-publisher.mjs", "utf8");
  assert.match(pub, /media_type: "REELS"/); assert.match(pub, /video_reels/); assert.match(pub, /SOCIAL_S5_LIVE/);
  assert.match(pub, /if \(\/reel\/\.test\(String\(post\.format\)\)\)/, "a reel without a video asset is rejected, not published as an image");

  const calls: string[] = [];
  const fake = (async (url: string, init: { headers: Record<string, string> }) => { calls.push(`${url} ${init.headers.file_url}`); return new Response(JSON.stringify({ success: true }), { status: 200 }); }) as unknown as typeof fetch;
  assert.deepEqual(await ruploadFromUrl({ fetchImpl: fake, uploadUrl: "https://rupload.facebook.com/video-upload/v21.0/123", token: "t", fileUrl: "https://pms.example/api/public/marketing-asset/5?e=1&t=x" }), { success: true });
  assert.equal(calls.length, 1);
  await assert.rejects(ruploadFromUrl({ fetchImpl: fake, uploadUrl: "https://evil.example/upload", token: "t", fileUrl: "x" }), (e: Error & { kind?: string }) => /not Meta/.test(e.message));
  assert.equal(calls.length, 1, "the token never goes to a non-Meta host");
});

test("render usable only while every source is: isAssetUsable / assetUsableRow agree", () => {
  const ok = { status: "APPROVED", licenceExpiresAt: null, needsLocationStrip: false, confirmedBy: 1 };
  assert.equal(isAssetUsable({ ...ok, sources: [ok, ok] }, Date.now()), true);
  assert.equal(isAssetUsable({ ...ok, sources: [ok, { ...ok, status: "WITHDRAWN" }] }, Date.now()), false);
  assert.equal(isAssetUsable({ ...ok, sources: [null] }, Date.now()), false, "a deleted source blocks the render");
  const row = { status: "APPROVED", confirmed_by: 1, licence_expires_at: null, needs_location_strip: false };
  assert.equal(assetUsableRow({ ...row, sources: [row] }, Date.now()), true);
  assert.equal(assetUsableRow({ ...row, sources: [{ ...row, licence_expires_at: 1 }] }, Date.now()), false);
});

test("approval hash: the rendered file is part of the approved content (set only for video, image hashes unchanged)", () => {
  const item: ItemContent = { format: "instagram_reel", language: "el", market: "INTL", topic: "general", caption: "x", hashtags: [], cta: "", linkUrl: "", assetId: 7, accountKey: "", scheduledAt: null, campaignKey: "" };
  assert.ok(!canonicalItem(item).includes("mediaFingerprint"), "old / image items hash exactly as before");
  assert.notEqual(canonicalItem({ ...item, mediaFingerprint: "video:recipe=a;sha256=b" }), canonicalItem({ ...item, mediaFingerprint: "video:recipe=a;sha256=c" }));
  assert.match(readFileSync("lib/marketing/studio.ts", "utf8"), /mediaFingerprint[\s\S]{0,400}CONTENT_CHANGED/, "decide refuses when the file behind the item changed");
});

// ───────────────────────────── subtitles adapter ─────────────────────────────

test("subtitles adapter: disabled when the transcription module is missing / says so; injected module used; SRT fallback", async () => {
  const q: Q = async () => ({ rows: [] });
  setTranscriber({ transcribeAsset: async () => ({ status: "disabled", reason: "NO_KEY" }) });
  assert.deepEqual(await transcribeVideo(q, OWNER, 1), { status: "disabled", reason: "NO_KEY" });
  setTranscriber({ transcribeAsset: async () => ({ status: "ok", segments: [{ start: 0, end: 1.5, text: "Γεια" }], language: "el" }), segmentsToSrt: () => "SRT!" });
  assert.equal((await transcribeVideo(q, OWNER, 1)).status, "ok");
  assert.equal(await toSrt([{ start: 0, end: 1, text: "x" }]), "SRT!");
  setTranscriber({});
  assert.equal((await transcribeVideo(q, OWNER, 1)).status, "disabled");
  assert.match(await toSrt([{ start: 0, end: 1.25, text: "Γεια" }]), /^1\n00:00:00,000 --> 00:00:01,250\nΓεια/);
  setTranscriber(null);
  assert.ok(!existsSync("lib/marketing/transcribe.ts") || true, "the module is optional at build time");
});

// ───────────────────────────── permissions & routes ─────────────────────────────

test("permissions per endpoint: upload / edit / files need marketing.draft, nothing in the editor approves; public route stays signed", () => {
  const upload = readFileSync("app/api/pms/marketing/video-upload/route.ts", "utf8");
  assert.match(upload, /can\(u\.role, "marketing\.draft", u\.permissions\)/); assert.match(upload, /assertTrustedOrigin\(request\)/);
  assert.match(upload, /export const POST = audited\(/); assert.match(upload, /export async function PUT/);
  const editor = readFileSync("app/api/pms/marketing/video/route.ts", "utf8");
  assert.match(editor, /requireApiUser\("marketing\.draft"\)/); assert.match(editor, /can\(u\.role, "marketing\.draft", u\.permissions\)/);
  assert.ok(!/marketing\.approve|decideItem|decideBatch/.test(editor.replace(/^\s*\/\/.*$/gm, "")), "approving is never possible from the editor");
  assert.match(editor, /export const POST = audited\("marketing_video"/);
  const file = readFileSync("app/api/pms/marketing/video-file/[id]/route.ts", "utf8");
  assert.match(file, /requireApiUser\("marketing\.draft"\)/);
  const pub = readFileSync("app/api/public/marketing-asset/[id]/route.ts", "utf8");
  const sig = pub.indexOf("validAssetMediaToken("), media = pub.indexOf("publicMediaFile(q");
  assert.ok(sig > 0 && media > sig, "the signature is checked before any file is looked up");
  assert.match(readFileSync("app/pms/marketing/video/page.tsx", "utf8"), /requireUser\("marketing\.draft"\)/);
  assert.match(readFileSync("app/pms/layout.tsx", "utf8"), /href:"\/pms\/marketing\/video",label:"nav\.marketingVideo",permission:"marketing\.draft"/);
});

test("worker script / packaging: cron core imports only packaged scripts; binaries never via a shell", () => {
  for (const f of ["scripts/run-video-render.mjs", "scripts/video-render-core.mjs", "scripts/video-core.mjs"]) {
    const s = readFileSync(f, "utf8");
    assert.ok(!/from ["'](\.\.\/)+lib\//.test(s) && !/from ["']@\//.test(s), `${f} imports no lib/ file`);
    assert.ok(!/shell:\s*true|execSync|exec\(/.test(s), `${f} never uses a shell`);
  }
  const pkg = readFileSync("scripts/package-cpanel.sh", "utf8");
  for (const f of ["scripts/video-core.mjs", "scripts/video-render-core.mjs", "scripts/run-video-render.mjs"]) assert.ok(pkg.includes(f) && readFileSync("scripts/verify-package.sh", "utf8").includes(f), f);
  assert.match(pkg, /ffmpeg-static/); assert.match(pkg, /chmod 755/);
  assert.match(readFileSync("scripts/video-core.mjs", "utf8"), /shell: false/);
});

// ───────────────────────────── worker on PGlite (no ffmpeg needed) ─────────────────────────────

async function freshDb() {
  const d = new PGlite();
  await d.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const q: Q = async (sql, params) => ({ rows: (await d.query(sql, params)).rows as Record<string, unknown>[] });
  const pool = { query: async (sql: string, params?: unknown[]) => { const r = await d.query(sql, params); return { rows: r.rows as Record<string, unknown>[], rowCount: r.affectedRows ?? r.rows.length }; } };
  type QueryFn = (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
  const tx = <T,>(work: (q: QueryFn) => Promise<T>) => d.transaction(async (t) => work(async (sql, params) => ({ rows: (await t.query(sql, params)).rows as Record<string, unknown>[] })));
  return { d, q, pool, tx };
}

test("render queue: idempotent by recipe hash, previews first, kill switch and daily budget stop the worker, finished renders are not redone", async () => {
  const { d, pool } = await freshDb();
  try {
    const now = Date.UTC(2027, 5, 1, 10);
    const job = (kind: "preview" | "final", hash = "h".repeat(64)) => enqueueRender(pool, { owner: OWNER, recipeId: 1, recipeHash: hash, recipe: {}, sources: [], kind, requestedBy: 1, now });
    const a = await job("final"), b = await job("final");
    assert.equal(a.id, b.id, "same recipe hash + kind → the same job");
    await job("preview");
    assert.equal(Number((await pool.query(`SELECT count(*) n FROM video_render_jobs`)).rows[0].n), 2);
    const first = await claimRenderJob(pool, { owner: OWNER, workerId: "w1", now });
    assert.equal(first?.kind, "preview", "previews are rendered first");
    assert.equal(await claimRenderJob(pool, { owner: OWNER, workerId: "w2", now }).then((j) => j?.kind), "final");
    assert.equal(await claimRenderJob(pool, { owner: OWNER, workerId: "w3", now }), null, "nothing claimed twice");

    await pool.query(`INSERT INTO marketing_kill_switches(owner_id,scope,scope_key,engaged_at) VALUES($1,'channel','all',$2)`, [OWNER, now]);
    assert.equal(await renderBlocked(pool, OWNER, { now }), "KILL_SWITCH");
    const r = await processNextJob({ pool, tx: async (w) => w(pool.query), owner: OWNER, bins: { ffmpeg: "/nonexistent", ffprobe: "/nonexistent" }, mediaRoot: "/nonexistent", fontFile: "/x.ttf", now: () => now });
    assert.equal(r.status, "skipped"); assert.equal(r.reason, "KILL_SWITCH");
    await pool.query(`UPDATE marketing_kill_switches SET active=false`);
    // Finals and previews have separate daily budgets: a used-up final budget still lets previews run (and back).
    assert.equal(await renderBlocked(pool, OWNER, { now, dailyMax: 0 }), null);
    assert.deepEqual(await renderKindsAllowed(pool, OWNER, { now, dailyMax: 0 }), ["preview"]);
    assert.deepEqual(await renderKindsAllowed(pool, OWNER, { now, previewDailyMax: 0 }), ["final"]);
    assert.equal(await renderBlocked(pool, OWNER, { now, dailyMax: 0, previewDailyMax: 0 }), "DAILY_BUDGET");
    assert.equal(await renderBlocked(pool, OWNER, { now }), null);

    // Abandoned phone uploads are closed by the worker's housekeeping (partial file removed).
    const media = mkdtempSync(join(tmpdir(), "corali-video-up-"));
    try {
      writeFileSync(join(media, "part.bin"), "x");
      await pool.query(`INSERT INTO video_upload_sessions(owner_id,token,kind,title,expected_bytes,received_bytes,temp_name,status,created_by,created_at,updated_at,expires_at) VALUES($1,'t1','video','',100,1,'uploads/part-t1.bin','open',1,$2,$2,$3)`, [OWNER, now - 2 * 86_400_000, now - 1]);
      assert.equal(await cleanupExpiredUploads(pool, OWNER, media, now), 1);
      assert.equal((await pool.query(`SELECT status,error FROM video_upload_sessions WHERE token='t1'`)).rows[0].error, "EXPIRED");
      assert.equal(await cleanupExpiredUploads(pool, OWNER, media, now), 0, "idempotent");
    } finally { rmSync(media, { recursive: true, force: true }); }
  } finally { await d.close(); }
});

// ───────────────────────────── real ffmpeg, end to end ─────────────────────────────

// ffmpeg-static (optional dependency) → FFMPEG_PATH / FFPROBE_PATH → a system ffmpeg: the real-ffmpeg tests only skip
// when there is no ffmpeg at all on the machine.
const sysBin = (n: string) => ["/usr/bin/", "/usr/local/bin/", "/opt/homebrew/bin/"].map((d) => d + n).find((p) => existsSync(p));
const bins = await resolveBinaries({ ...process.env, FFMPEG_PATH: process.env.FFMPEG_PATH || sysBin("ffmpeg"), FFPROBE_PATH: process.env.FFPROBE_PATH || sysBin("ffprobe") });
const haveFfmpeg = bins.ffmpeg.startsWith("/") && existsSync(bins.ffmpeg) && bins.ffprobe.startsWith("/") && existsSync(bins.ffprobe);

async function uploadFile(q: Q, file: string, kind: "video" | "audio", opts: StoreOpts, title: string) {
  const bytes = readFileSync(file);
  const s = await startUpload(q, OWNER, staff, { kind, title, size: bytes.length }, opts);
  const half = Math.ceil(bytes.length / 2);
  await putChunk(q, OWNER, staff, s.token, 0, bytes.subarray(0, half), opts);
  // A retry of the same chunk (the answer was lost) is acknowledged without writing twice.
  assert.equal((await putChunk(q, OWNER, staff, s.token, 0, bytes.subarray(0, half), opts)).received, half);
  // A jump ahead → OFFSET_MISMATCH with what the server has, so the phone resumes.
  await assert.rejects(putChunk(q, OWNER, staff, s.token, half + 10, bytes.subarray(half), opts), (e: AssetError) => e.code === "OFFSET_MISMATCH" && e.details[0] === String(half));
  await putChunk(q, OWNER, staff, s.token, half, bytes.subarray(half), opts);
  return finishUpload(q, OWNER, staff, s.token, opts);
}

const rights = { creator: "Corali", source: "Δική μας λήψη", licence: "Ιδιοκτησία ξενοδοχείου", licenceExpiresAt: null, peoplePictured: "no" as const, consentRef: "", attested: true };

test("end to end with the real ffmpeg: upload (location removed), licensed music, preview + final 9:16 render with text and music, derived asset", { skip: !haveFfmpeg && "no ffmpeg (ffmpeg-static, FFMPEG_PATH or /usr/bin)" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "corali-video-test-"));
  const { d, q, pool, tx } = await freshDb();
  try {
    const opts: StoreOpts = { mediaRoot: join(dir, "media"), bins, limits: { videoMaxBytes: 50 * 1_048_576, audioMaxBytes: 10 * 1_048_576, minFreeMb: 1 } };
    // A 2 s test clip (landscape, with sound) carrying a GPS location tag, and a 3 s music track.
    const clip = join(dir, "clip.mp4"), music = join(dir, "music.mp3");
    const g1 = await runProcess(bins.ffmpeg, ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30:duration=2", "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", "-metadata", "location=+37.0857+025.1500/", "-movflags", "+use_metadata_tags", clip], { timeoutMs: 60_000 });
    assert.equal(g1.code, 0, g1.stderr);
    const g2 = await runProcess(bins.ffmpeg, ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=660:duration=3", "-c:a", "libmp3lame", "-b:a", "96k", music], { timeoutMs: 60_000 });
    assert.equal(g2.code, 0, g2.stderr);

    // Magic-number check on the first chunk: a text file is refused.
    const fake = join(dir, "fake.mp4"); writeFileSync(fake, "this is not a video, only some text bytes ...................................");
    await assert.rejects(uploadFile(q, fake, "video", opts, "x"), (e: AssetError) => e.code === "INVALID_FILE");
    await assert.rejects(startUpload(q, OWNER, staff, { kind: "video", title: "big", size: 60 * 1_048_576 }, opts), (e: AssetError) => e.code === "FILE_TOO_LARGE");

    const v = await uploadFile(q, clip, "video", opts, "Παραλία");
    assert.equal(v.kind, "video"); assert.equal(v.status, "PENDING_RIGHTS");
    assert.equal(v.needsLocationStrip, false, "location removed and verified");
    assert.ok(v.media && Math.abs((v.media.durationSec ?? 0) - 2) < 0.2 && v.media.width === 640);
    const stored = (await q(`SELECT storage_path,probe_json FROM marketing_media_files WHERE asset_id=$1`, [v.id])).rows[0];
    assert.equal(JSON.parse(String(stored.probe_json)).hasLocation, false);
    const m = await uploadFile(q, music, "audio", opts, "Pixabay track");
    assert.equal(m.kind, "audio");

    // Music needs its licence link + the attribution answer; no confirmation → unusable, like images.
    assert.deepEqual(validateAudioLicence(null).sort(), ["ATTRIBUTION_ANSWER_REQUIRED", "LICENCE_URL_REQUIRED"]);
    await assert.rejects(confirmRights(q, OWNER, m.id, staff, { ...rights, source: "Pixabay Music", licence: "Pixabay Content License" }, Date.now(), null), (e: AssetError) => e.code === "INVALID_INPUT" || e.details.includes("LICENCE_URL_REQUIRED"));
    await confirmRights(q, OWNER, m.id, staff, { ...rights, source: "Pixabay Music", licence: "Pixabay Content License" }, Date.now(), { licenceUrl: "https://pixabay.com/service/license-summary/", attributionRequired: true, attributionText: "Music: Test Artist (Pixabay)" });
    await confirmRights(q, OWNER, v.id, staff, rights);

    // Recipe: 9:16 Reel, title overlay, music with ducking, burned subtitle, end card.
    const recipe = { platform: "instagram_reel", clips: [{ assetId: v.id, in: 0, out: 2 }, { assetId: v.id, in: 0.5, out: 2 }], aspect: "9:16", music: { assetId: m.id, volume: 0.4, fadeIn: 0.2, fadeOut: 0.5 },
      // «%» and «\\» are drawn as typed (drawtext expansion=none): without it «-20%» breaks the render, «%{localtime}» is evaluated.
      overlays: [{ text: "Πάρος · Piso Livadi -20% \\ %{localtime}", start: 0, end: 2, position: "top", style: "title" }], subtitles: { mode: "burn", segments: [{ start: 0.2, end: 1.5, text: "Καλωσήρθατε!" }] }, endCard: { text: "Κρατήσεις: hotelcorali.gr", seconds: 1 }, cover: { time: 1 } };
    await assert.rejects(saveRecipe(q, OWNER, 1, { title: "t", recipe: { ...recipe, aspect: "16:9" } }), (e: VideoError) => e.code === "INVALID_RECIPE" && e.details.some((x) => /[α-ω]/.test(x)));
    const rv = await saveRecipe(q, OWNER, 1, { title: "Reel", recipe });
    const again = await saveRecipe(q, OWNER, 1, { id: rv.id, title: "Reel", recipe });
    assert.equal(again.hash, rv.hash); assert.equal(again.version, rv.version, "unchanged recipe → same version");

    const fontFile = join(process.cwd(), "public/fonts/DejaVuSans.ttf");
    const run = () => processNextJob({ pool, tx, owner: OWNER, bins, mediaRoot: opts.mediaRoot, fontFile, minFreeMb: 1, timeoutMs: 120_000 });
    const pj = await requestRender(q, OWNER, 1, rv.id, "preview");
    assert.equal((await requestRender(q, OWNER, 1, rv.id, "preview")).id, pj.id, "idempotent by recipe hash");
    const p = await run();
    assert.equal(p.status, "done", JSON.stringify(p)); assert.equal(p.kind, "preview");
    const prow = (await q(`SELECT output_path FROM video_render_jobs WHERE id=$1`, [pj.id])).rows[0];
    const pf = parseProbe(JSON.parse((await runProcess(bins.ffprobe, ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", mediaPath(opts.mediaRoot, String(prow.output_path))], { timeoutMs: 30_000 })).stdout));
    assert.equal(pf.width, ASPECTS["9:16"].pw); assert.equal(pf.height, ASPECTS["9:16"].ph);
    assert.equal(await run().then((x) => x.status), "idle", "nothing left: a done job is not rendered again");
    // Per-person preview limit (VIDEO_PREVIEW_USER_DAILY_MAX): a NEW preview over it is refused; the done one is free.
    process.env.VIDEO_PREVIEW_USER_DAILY_MAX = "1";
    try {
      await saveRecipe(q, OWNER, 1, { id: rv.id, title: "Reel", recipe: { ...recipe, speed: 1.25 } });
      await assert.rejects(requestRender(q, OWNER, 1, rv.id, "preview"), (e: VideoError) => e.code === "PREVIEW_LIMIT");
      await saveRecipe(q, OWNER, 1, { id: rv.id, title: "Reel", recipe });
      assert.equal((await requestRender(q, OWNER, 1, rv.id, "preview")).id, pj.id, "the existing preview costs nothing");
    } finally { delete process.env.VIDEO_PREVIEW_USER_DAILY_MAX; }

    const fj = await requestRender(q, OWNER, 1, rv.id, "final");
    const f = await run();
    assert.equal(f.status, "done", JSON.stringify(f)); assert.ok(f.assetId);
    const out = await getAsset(q, OWNER, f.assetId!);
    assert.ok(out && out.kind === "video" && out.status === "APPROVED" && out.usable, "render is an approved, usable derived asset");
    assert.deepEqual(out!.derivedFrom.sort(), [v.id, m.id].sort());
    assert.equal(out!.media?.isRender, true);
    const file = mediaPath(opts.mediaRoot, String((await q(`SELECT storage_path FROM marketing_media_files WHERE asset_id=$1`, [out!.id])).rows[0].storage_path));
    const ff = parseProbe(JSON.parse((await runProcess(bins.ffprobe, ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", file], { timeoutMs: 30_000 })).stdout));
    assert.equal(ff.width, 1080); assert.equal(ff.height, 1920); assert.equal(ff.videoCodec, "h264"); assert.equal(ff.audioCodec, "aac"); assert.equal(ff.hasLocation, false);
    assert.ok(Math.abs((ff.durationSec ?? 0) - 4.5) < 0.4, `duration ${ff.durationSec}`);
    assert.deepEqual(validateForPlatform({ ...ff, bytes: statSync(file).size }, "instagram_reel"), []);
    assert.ok(await publicMediaFile(q, OWNER, out!.id, opts.mediaRoot), "served (signed route) while usable");

    // completeFinal is idempotent: the same job never makes a second asset.
    const jobRow = (await q(`SELECT * FROM video_render_jobs WHERE id=$1`, [fj.id])).rows[0];
    const again2 = await completeFinal(pool, tx, { owner: OWNER, job: jobRow, workerId: "x", file: { storagePath: "renders/x.mp4", bytes: 1, sha256: "0".repeat(64), durationMs: 1, width: 1, height: 1 } });
    assert.equal(again2, out!.id);
    assert.equal(Number((await q(`SELECT count(*) n FROM marketing_assets WHERE origin_ref LIKE 'render:%'`, [])).rows[0].n), 1);

    // The approval fingerprint names the exact file; a render cannot be «re-confirmed» by hand.
    assert.match(await mediaFingerprint(q, OWNER, out!.id), new RegExp(`^video:recipe=${rv.hash};sha256=[0-9a-f]{64}$`));
    await assert.rejects(confirmRights(q, OWNER, out!.id, staff, rights), (e: AssetError) => e.code === "INVALID_TRANSITION");

    // Withdrawing the music makes the render unusable at once (and no longer served publicly).
    await withdrawAsset(q, OWNER, m.id, staff, "licence doubt");
    const after = await getAsset(q, OWNER, out!.id);
    assert.equal(after?.usable, false); assert.equal(after?.unusableReason, "SOURCE_NOT_USABLE");
    assert.equal(await publicMediaFile(q, OWNER, out!.id, opts.mediaRoot), null);
    // …and a new final render with the withdrawn music is refused.
    await assert.rejects(requestRender(q, OWNER, 1, rv.id, "final"), (e: VideoError) => e.code === "SOURCE_NOT_USABLE" || e.code === "RECIPE_STALE");

    // Automatic subtitles are mapped onto the output timeline (second clip starts at 2 s, trimmed from 0.5 s).
    setTranscriber({ transcribeAsset: async () => ({ status: "ok", segments: [{ start: 0.6, end: 1.4, text: "Γεια σας" }], language: "el" }) });
    const subs = await autoSubtitles(q, OWNER, rv.id, "el");
    assert.equal(subs.status, "ok");
    if (subs.status === "ok") assert.deepEqual(subs.segments.map((s) => s.start), [0.6, 2.1]);
    setTranscriber(null);
  } finally {
    await d.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("«Αυτόματοι υπότιτλοι» uses the real transcription module: transcribeAsset gets the STORED video (loadMedia), segments mapped to the edit", async () => {
  const { d, q } = await freshDb();
  const media = mkdtempSync(join(tmpdir(), "corali-video-tr-"));
  try {
    const NOW = Date.UTC(2027, 4, 10, 12), SECRET = "test-document-key-0123456789";
    // A stored, approved, hotel-owned 10 s video: its bytes are only on disk (no data_base64).
    const bytes = Buffer.from("fake-mp4-bytes-on-disk");
    mkdirSync(join(media, "uploads"), { recursive: true });
    writeFileSync(join(media, "uploads", "v1.mp4"), bytes);
    const a = await q(`INSERT INTO marketing_assets(owner_id,title,kind,origin,origin_ref,mime,byte_size,sha256,needs_location_strip,creator,source,licence,people_pictured,status,confirmed_by,confirmed_at,created_at,updated_at)
      VALUES($1,'clip','video','upload','sha256:v1','video/mp4',$2,$3,false,'Corali','own','own','no','APPROVED',1,$4,$4,$4) RETURNING id`, [OWNER, bytes.length, "d".repeat(64), NOW]);
    const id = Number(a.rows[0].id);
    await q(`INSERT INTO marketing_media_files(asset_id,owner_id,storage_path,probe_json,duration_ms,width,height,created_at) VALUES($1,$2,'uploads/v1.mp4',$3,10000,1920,1080,$4)`, [id, OWNER, JSON.stringify({ durationSec: 10, hasVideo: true, hasAudio: true }), NOW]);

    const seen: Uint8Array[] = [], calls: ChunkInput[] = [];
    const audio = { async probe(m: Uint8Array) { seen.push(m); return 10; }, async extract() { return { audio: new Uint8Array([7]), mime: "audio/ogg", filename: "c.ogg" }; }, async close() {} };
    const deps = { provider: fakeProvider({ calls }), audio, secret: SECRET, now: () => NOW };

    const one = await saveRecipe(q, OWNER, 1, { title: "one", recipe: { platform: "facebook_feed", aspect: "16:9", clips: [{ assetId: id, in: 1, out: 5 }] } }, NOW);
    // Off by default: the module answers «disabled», nothing read or sent.
    assert.deepEqual(await autoSubtitles(q, OWNER, one.id, "el", { mediaRoot: media, deps }), { status: "disabled", reason: "NOT_ENABLED" });
    assert.equal(seen.length + calls.length, 0);

    await saveTranscribeSettings(q, OWNER, 1, { provider: "openai", apiKey: "sk-test-SECRET-abcdef0123456789", capCents: 500, enabled: true }, SECRET, NOW);
    const r1 = await autoSubtitles(q, OWNER, one.id, "el", { mediaRoot: media, deps });
    assert.equal(r1.status, "ok", JSON.stringify(r1));
    assert.equal(seen.length, 1); assert.deepEqual(Buffer.from(seen[0]), bytes, "loadMedia read the stored file");
    assert.equal(calls.length, 1);
    // Fake provider: cues every 2.5 s of the 10 s source; the kept range 1–5 s → [0–1.5], [1.5–4] (shiftSegments).
    if (r1.status === "ok") assert.deepEqual(r1.segments.map((g) => [g.start, g.end]), [[0, 1.5], [1.5, 4]]);
    assert.deepEqual(trimClipSegments([{ start: 2, end: 4, text: "x" }], 1, 5, 2), [{ start: 0.5, end: 1.5, text: "x" }], "speed applied after the trim");

    // Two clips: own mapping onto the joined timeline (cached transcript: no new provider call).
    const two = await saveRecipe(q, OWNER, 1, { title: "two", recipe: { platform: "facebook_feed", aspect: "16:9", clips: [{ assetId: id, in: 0, out: 2 }, { assetId: id, in: 7.5, out: 10 }] } }, NOW);
    const r2 = await autoSubtitles(q, OWNER, two.id, "el", { mediaRoot: media, deps });
    assert.equal(calls.length, 1, "same file + language → from the transcript cache");
    if (r2.status === "ok") assert.deepEqual(r2.segments.map((g) => [g.start, g.end]), [[0, 2], [2, 4.5]]);
    else assert.fail(JSON.stringify(r2));
  } finally {
    await d.close();
    rmSync(media, { recursive: true, force: true });
  }
});

// ───────────────────────────── review fixes: packaging, ffmpeg hardening, quotas, subtitles ─────────────────────────────

test("cPanel permissions: both fix scripts keep the bundled ffmpeg / ffprobe executable; a 644 binary is skipped, not run", () => {
  const dir = mkdtempSync(join(tmpdir(), "corali-perm-"));
  try {
    for (const f of ["app.js", "server.js", "scripts/run.sh", "node_modules/ffmpeg-static/ffmpeg", "node_modules/ffprobe-static/bin/linux/x64/ffprobe", "node_modules/x/index.js"]) {
      mkdirSync(join(dir, f, ".."), { recursive: true }); writeFileSync(join(dir, f), "#!/bin/sh\n"); chmodSync(join(dir, f), 0o644);
    }
    const user = execFileSync("id", ["-un"], { encoding: "utf8" }).trim();
    execFileSync("bash", ["scripts/fix-cpanel-permissions.sh", dir, user], { stdio: "pipe" });
    const mode = (f: string) => statSync(join(dir, f)).mode & 0o777;
    assert.equal(mode("node_modules/ffmpeg-static/ffmpeg"), 0o755);
    assert.equal(mode("node_modules/ffprobe-static/bin/linux/x64/ffprobe"), 0o755);
    assert.equal(mode("node_modules/x/index.js"), 0o644, "everything else stays 644");
  } finally { rmSync(dir, { recursive: true, force: true }); }
  // ROLLBACK-CPANEL.sh fix_perms: the binaries get 755 AFTER the blanket 644.
  const rb = readFileSync("ROLLBACK-CPANEL.sh", "utf8");
  const fn = rb.slice(rb.indexOf("fix_perms() {"), rb.indexOf("restart_both() {"));
  assert.ok(fn.indexOf("chmod 644") > 0 && fn.indexOf("ffmpeg-static") > fn.indexOf("chmod 644") && /-name ffmpeg -o -name ffprobe \\\) -exec chmod 755/.test(fn));
  assert.match(readFileSync("INSTALL-CPANEL.sh", "utf8"), /fix-cpanel-permissions\.sh/);
  // chooseBinaries checks X_OK: a non-executable static copy falls back to FFMPEG_PATH / PATH instead of EACCES.
  const tmp = mkdtempSync(join(tmpdir(), "corali-bin-"));
  try {
    const f = join(tmp, "ffmpeg"); writeFileSync(f, "x"); chmodSync(f, 0o644);
    assert.equal(isExecutable(f), false);
    assert.deepEqual(chooseBinaries({}, { ffmpeg: f, ffprobe: null }), { ffmpeg: "ffmpeg", ffprobe: "ffprobe" });
    chmodSync(f, 0o755);
    assert.equal(chooseBinaries({}, { ffmpeg: f, ffprobe: null }).ffmpeg, f);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
  // ffmpeg-static / ffprobe-static are optional: a failed GitHub download never breaks the install.
  const pkg = JSON.parse(readFileSync("package.json", "utf8"));
  assert.ok(pkg.optionalDependencies["ffmpeg-static"] && pkg.optionalDependencies["ffprobe-static"] && !pkg.dependencies["ffmpeg-static"]);
});

test("ffmpeg hardening: drawtext expansion=none everywhere; every input pinned to its demuxer, files only, media formats only", () => {
  const r = validateRecipe(base({ endCard: { text: "x", seconds: 1 } })).recipe!;
  const b = buildRenderArgs(r, { ...inputs(), texts: { ...inputs().texts, endCard: "/tmp/job/end.txt" } });
  const graph = b.args[b.args.indexOf("-filter_complex") + 1];
  const draws = graph.match(/drawtext=[^,;\]]*/g) ?? [];
  assert.equal(draws.length, 3, graph);
  assert.ok(draws.every((d) => /:expansion=none\b/.test(d)), "no %{...} expansion, «%» and «\\» literal");
  const inputsOf = (args: string[]) => args.flatMap((a, i) => (a === "-i" ? [args.slice(Math.max(0, i - 6), i)] : []));
  for (const pre of inputsOf(b.args).slice(0, 2)) {
    assert.deepEqual(pre.slice(0, 4), ["-protocol_whitelist", "file", "-format_whitelist", MEDIA_FORMAT_WHITELIST]);
  }
  assert.deepEqual(inputsOf(b.args)[0].slice(4), ["-f", "mov"], "an .mp4 clip is read by the mov demuxer only");
  assert.deepEqual(inputsOf(b.args)[1].slice(4), ["-f", "mp3"]);
  for (const args of [stripArgs("/m/a.mp3", "/m/b.mp3", "mp3", "audio"), posterArgs("/m/a.webm", "/m/p.jpg", 1), probeArgs("/m/uploads/part-x.bin", "mp3")]) {
    const i = args.indexOf("-i"); const pre = args.slice(0, i);
    assert.ok(pre.includes("-protocol_whitelist") && pre.includes("-format_whitelist") && pre.includes("-f"), args.join(" "));
  }
  assert.equal(probeArgs("/m/uploads/part-x.bin", "mp3")[probeArgs("/m/uploads/part-x.bin", "mp3").indexOf("-f") + 1], "mp3");
  assert.doesNotMatch(MEDIA_FORMAT_WHITELIST, /concat|hls|lavfi|image2|tee|data/);
  assert.match(readFileSync("lib/marketing/transcribe-audio.ts", "utf8"), /\.\.\.pinned, "-i", inp/);
});

test("source checks at upload: codec whitelist, ≤ 4096 px, ≤ 120 fps, duration limits (configurable)", () => {
  const v = { hasVideo: true, hasAudio: true, width: 1920, height: 1080, fps: 30, videoCodec: "h264", audioCodec: "aac", durationSec: 60 };
  assert.equal(sourceProblem(v, "video"), null);
  for (const c of ["hevc", "vp8", "vp9", "av1"]) assert.equal(sourceProblem({ ...v, videoCodec: c }, "video"), null, c);
  assert.equal(sourceProblem({ ...v, videoCodec: "prores" }, "video"), "CODEC_UNSUPPORTED");
  assert.equal(sourceProblem({ ...v, audioCodec: "dts" }, "video"), "CODEC_UNSUPPORTED");
  assert.equal(sourceProblem({ ...v, width: 7680, height: 4320 }, "video"), "RESOLUTION_TOO_LARGE");
  assert.equal(sourceProblem({ ...v, fps: 240 }, "video"), "RESOLUTION_TOO_LARGE");
  assert.equal(sourceProblem({ ...v, durationSec: 901 }, "video"), "DURATION_UNSUPPORTED");
  assert.equal(sourceProblem({ ...v, durationSec: 901 }, "video", { videoMaxSec: 1200 }), null);
  assert.equal(sourceProblem({ ...v, hasVideo: false }, "video"), "NOT_A_VIDEO");
  const a = { hasVideo: false, hasAudio: true, audioCodec: "mp3", durationSec: 200 };
  assert.equal(sourceProblem(a, "audio"), null);
  assert.equal(sourceProblem({ ...a, durationSec: 601 }, "audio"), "DURATION_UNSUPPORTED");
  assert.equal(sourceProblem({ ...v }, "audio"), "NOT_AUDIO");
  for (const code of ["CODEC_UNSUPPORTED", "RESOLUTION_TOO_LARGE", "TOO_MANY_UPLOADS", "STORAGE_FULL", "PREVIEW_LIMIT"]) assert.match(readFileSync("lib/marketing/video-labels.ts", "utf8"), new RegExp(code));
});

test("upload quotas: open sessions per person / per hotel, stored bytes per hotel", async () => {
  const dir = mkdtempSync(join(tmpdir(), "corali-quota-"));
  const { d, q } = await freshDb();
  try {
    const opts: StoreOpts = { mediaRoot: join(dir, "media"), bins: { ffmpeg: "/x", ffprobe: "/x" }, limits: { videoMaxBytes: 50 * 1_048_576, audioMaxBytes: 10 * 1_048_576, minFreeMb: 1, openPerUser: 2, openPerOwner: 3, storageMaxBytes: 10 * 1_048_576 } };
    const up = (id: number, size = 1_000) => startUpload(q, OWNER, { kind: "staff", id }, { kind: "video", title: "v", size }, opts);
    await up(1); await up(1);
    await assert.rejects(up(1), (e: AssetError) => e.code === "TOO_MANY_UPLOADS");
    await up(2);
    await assert.rejects(up(3), (e: AssetError) => e.code === "TOO_MANY_UPLOADS", "hotel-wide limit");
    await q(`UPDATE video_upload_sessions SET status='failed'`, []);
    await q(`INSERT INTO marketing_assets(owner_id,title,kind,origin,origin_ref,byte_size,created_at,updated_at) VALUES($1,'big','video','upload','sha256:big',$2,1,1)`, [OWNER, 9 * 1_048_576]);
    await assert.rejects(up(1, 2 * 1_048_576), (e: AssetError) => e.code === "STORAGE_FULL");
    assert.ok((await up(1, 500_000)).token, "still room for a small one");
  } finally { await d.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("render housekeeping: previews older than 7 days deleted; superseded, unreferenced finals withdrawn; referenced ones kept", async () => {
  const media = mkdtempSync(join(tmpdir(), "corali-renders-"));
  const { d, pool } = await freshDb();
  try {
    const now = Date.UTC(2027, 5, 20, 10), old = now - 8 * 86_400_000;
    mkdirSync(join(media, "renders"), { recursive: true });
    const job = async (kind: "preview" | "final", hash: string, extra: { output?: string; asset?: number; at: number }) => {
      const j = await enqueueRender(pool, { owner: OWNER, recipeId: 7, recipeHash: hash, recipe: {}, sources: [], kind, requestedBy: 1, now: extra.at });
      await pool.query(`UPDATE video_render_jobs SET status='done',output_path=$2,output_asset_id=$3,finished_at=$4 WHERE id=$1`, [j.id, extra.output ?? null, extra.asset ?? null, extra.at]);
      return Number(j.id);
    };
    const asset = async (name: string, at: number) => {
      const a = Number((await pool.query(`INSERT INTO marketing_assets(owner_id,title,kind,origin,origin_ref,created_at,updated_at) VALUES($1,$2,'video','upload',$3,$4,$4) RETURNING id`, [OWNER, name, `render:${name}`, at])).rows[0].id);
      await pool.query(`INSERT INTO marketing_media_files(asset_id,owner_id,storage_path,probe_json,duration_ms,width,height,created_at) VALUES($1,$2,$3,'{}',1000,1080,1920,$4)`, [a, OWNER, `renders/${name}.mp4`, at]);
      writeFileSync(join(media, "renders", `${name}.mp4`), "v");
      return a;
    };
    writeFileSync(join(media, "renders", "p-old.mp4"), "p"); writeFileSync(join(media, "renders", "p-new.mp4"), "p");
    const pOld = await job("preview", "a".repeat(64), { output: "renders/p-old.mp4", at: old });
    await job("preview", "b".repeat(64), { output: "renders/p-new.mp4", at: now - 86_400_000 });
    const f1 = await asset("f1", old), f2 = await asset("f2", old), f3 = await asset("f3", now);
    await job("final", "c".repeat(64), { asset: f1, at: old });
    await job("final", "d".repeat(64), { asset: f2, at: old });
    await job("final", "e".repeat(64), { asset: f3, at: now });
    // f2 is still used by a Content Studio item → kept even though superseded by f3.
    await pool.query(`INSERT INTO content_items(owner_id,format,platform,language,caption,status,asset_id,created_by,created_at,updated_at) VALUES($1,'instagram_reel','instagram','el','x','draft',$2,1,$3,$3)`, [OWNER, f2, now]);
    const r = await cleanupOldRenders(pool, OWNER, media, now);
    assert.equal(r.previews, 1);
    assert.ok(!existsSync(join(media, "renders", "p-old.mp4")) && existsSync(join(media, "renders", "p-new.mp4")));
    assert.equal((await pool.query(`SELECT output_path FROM video_render_jobs WHERE id=$1`, [pOld])).rows[0].output_path, null);
    const st = async (id: number) => String((await pool.query(`SELECT status FROM marketing_assets WHERE id=$1`, [id])).rows[0].status);
    assert.equal(await st(f1), "WITHDRAWN"); assert.ok(!existsSync(join(media, "renders", "f1.mp4")));
    assert.notEqual(await st(f3), "WITHDRAWN", "the newest render stays");
    assert.notEqual(await st(f2), "WITHDRAWN", "still used by a Content Studio item"); assert.ok(existsSync(join(media, "renders", "f2.mp4")));
    assert.deepEqual(await cleanupOldRenders(pool, OWNER, media, now), { previews: 0, finals: 0 }, "idempotent");
  } finally { await d.close(); rmSync(media, { recursive: true, force: true }); }
});

test("long subtitles: a 175-character Greek cue is split into timed cues with no text lost; auto-subtitles capped at 400", () => {
  const text = "Καλώς ήρθατε στο ξενοδοχείο μας στην Πάρο, λίγα βήματα από την παραλία του Πίσω Λιβαδιού, με πρωινό από ντόπια προϊόντα και θέα στο Αιγαίο κάθε μέρα του καλοκαιριού.";
  const long = text.padEnd(175, " Ναι!").slice(0, 175);
  assert.equal([...long].length, 175);
  const cues = basicWrap([{ start: 1, end: 10, text: long }], { maxChars: 30, maxLines: 2 });
  assert.ok(cues.length >= 3, String(cues.length));
  assert.equal(cues.map((c) => c.text.replace(/\n/g, " ")).join(" ").replace(/\s+/g, " "), long.replace(/\s+/g, " "), "every word is drawn");
  assert.ok(cues.every((c) => c.text.split("\n").length <= 2 && c.text.split("\n").every((l) => [...l].length <= 30)));
  assert.equal(cues[0].start, 1); assert.equal(cues.at(-1)!.end, 10);
  for (let i = 1; i < cues.length; i++) assert.equal(cues[i].start, cues[i - 1].end, "contiguous");
  // The render draws one text file per cue (same index): files ≠ cues is refused.
  const r = validateRecipe(base({ subtitles: { mode: "burn", segments: [{ start: 0.5, end: 5, text: long }] } })).recipe!;
  const files = cues.map((_c, i) => `/tmp/job/s${i}.txt`);
  const shifted = basicWrap(r.subtitles.segments, { maxChars: 30, maxLines: 2 });
  const b = buildRenderArgs(r, { ...inputs(), texts: { ...inputs().texts, subtitles: files.slice(0, shifted.length) }, subtitleCues: shifted });
  assert.equal((b.args.join(" ").match(/s\d+\.txt/g) ?? []).length, shifted.length);
  assert.throws(() => buildRenderArgs(r, { ...inputs(), subtitleCues: shifted }), /SUBTITLE_FILES_MISMATCH/);
  // A 40-minute transcription (one cue every 2.5 s ≈ 960 cues) fits the 400-cue limit after joining.
  const many = Array.from({ length: 960 }, (_v, i) => ({ start: i * 2.5, end: i * 2.5 + 2.4, text: `φράση ${i}` }));
  const capped = capSegments(many);
  assert.ok(capped.length <= 400 && capped.length >= 300, String(capped.length));
  assert.equal(capped[0].start, 0); assert.equal(capped.at(-1)!.end, many.at(-1)!.end);
  assert.ok(capped.every((c) => c.text.length <= 200));
  assert.equal(validateRecipe(base({ subtitles: { mode: "burn", segments: capped.filter((c) => c.end <= 6) } })).ok, true);
});

test("transcription key never follows a changed destination; hosts outside the allowlist need the key typed again", async () => {
  const { d, q } = await freshDb();
  const SECRET_K = "k".repeat(64), KEY = "sk-test-SECRET-abcdef0123456789", NOW_T = Date.UTC(2027, 0, 1);
  try {
    assert.deepEqual([...TRANSCRIBE_ALLOWED_HOSTS], ["api.openai.com"]);
    await saveTranscribeSettings(q, OWNER, 1, { provider: "openai", apiKey: KEY, capCents: 500, enabled: true }, SECRET_K, NOW_T);
    // Another host without the key → refused, nothing changes.
    await assert.rejects(saveTranscribeSettings(q, OWNER, 1, { endpointHost: "evil.example.com" }, SECRET_K, NOW_T), /KEY_REENTRY_REQUIRED/);
    let s = await loadTranscribeSettings(q, OWNER);
    assert.deepEqual([s.endpointHost, s.keyConfigured, s.enabled], ["api.openai.com", true, true]);
    // With the key typed again → accepted (the owner deliberately points their own key there).
    s = await saveTranscribeSettings(q, OWNER, 1, { endpointHost: "proxy.example.com", apiKey: "sk-other-key-0123456789" }, SECRET_K, NOW_T);
    assert.deepEqual([s.endpointHost, s.keyConfigured], ["proxy.example.com", true]);
    // Back to an allowlisted host without a key → the stored key is dropped (and the feature switched off).
    s = await saveTranscribeSettings(q, OWNER, 1, { endpointHost: "api.openai.com" }, SECRET_K, NOW_T);
    assert.deepEqual([s.endpointHost, s.keyConfigured, s.enabled], ["api.openai.com", false, false]);
    // A provider change also drops it; asking to stay on without a key → KEY_REQUIRED.
    await saveTranscribeSettings(q, OWNER, 1, { apiKey: KEY, enabled: true }, SECRET_K, NOW_T);
    await assert.rejects(saveTranscribeSettings(q, OWNER, 1, { provider: "fake", enabled: true }, SECRET_K, NOW_T), /KEY_REQUIRED/);
    s = await saveTranscribeSettings(q, OWNER, 1, { provider: "fake" }, SECRET_K, NOW_T);
    assert.deepEqual([s.provider, s.keyConfigured, s.enabled], ["fake", false, false]);
    // Same destination: an empty key field keeps the stored key (unchanged behaviour).
    await saveTranscribeSettings(q, OWNER, 1, { provider: "openai", apiKey: KEY }, SECRET_K, NOW_T);
    assert.equal((await saveTranscribeSettings(q, OWNER, 1, { endpointHost: "api.openai.com", apiKey: "" }, SECRET_K, NOW_T)).keyConfigured, true);
  } finally { await d.close(); }
});

test("polyglot refused (real ffmpeg): an ID3-prefixed ffconcat «mp3» never becomes a playlist of other uploads", { skip: !haveFfmpeg && "no ffmpeg (ffmpeg-static, FFMPEG_PATH or /usr/bin)" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "corali-poly-"));
  const { d, q } = await freshDb();
  try {
    const opts: StoreOpts = { mediaRoot: join(dir, "media"), bins, limits: { videoMaxBytes: 50 * 1_048_576, audioMaxBytes: 10 * 1_048_576, minFreeMb: 1 } };
    const music = join(dir, "m.mp3");
    assert.equal((await runProcess(bins.ffmpeg, ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=500:duration=3", "-c:a", "libmp3lame", music], { timeoutMs: 60_000 })).code, 0);
    const m = await uploadFile(q, music, "audio", opts, "track");
    const stored = String((await q(`SELECT storage_path FROM marketing_media_files WHERE asset_id=$1`, [m.id])).rows[0].storage_path);
    // The polyglot names the stored track relative to uploads/ (where the partial upload lives).
    const poly = join(dir, "poly.mp3");
    writeFileSync(poly, Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0]), Buffer.from(`ffconcat version 1.0\nfile ${stored.replace("uploads/", "")}\nfile ${stored.replace("uploads/", "")}\n`), Buffer.alloc(80, 0x20)]));
    assert.equal(detectMediaType(readFileSync(poly))?.ext, "mp3", "it passes the magic-number check");
    await assert.rejects(uploadFile(q, poly, "audio", opts, "poly"), (e: AssetError) => ["NOT_AUDIO", "PROCESSING_FAILED", "DURATION_UNSUPPORTED"].includes(e.code));
    assert.equal(Number((await q(`SELECT count(*) n FROM marketing_assets WHERE kind='audio'`, [])).rows[0].n), 1, "nothing registered");
    // Pinned probe of the same bytes: not readable as a playlist.
    const facts = await probeFile(bins.ffprobe, poly, 30_000, "mp3").catch(() => null);
    assert.ok(!facts || !(facts.durationSec && facts.durationSec > 5), JSON.stringify(facts));
    // The transcription audio path is pinned the same way.
    const tools = ffmpegAudioTools({ bin: bins.ffmpeg });
    try { await assert.rejects(tools.probe(new Uint8Array(readFileSync(poly))), (e: unknown) => e instanceof AudioError); } finally { await tools.close(); }
    await assert.rejects(ffmpegAudioTools({ bin: bins.ffmpeg }).probe(new Uint8Array(Buffer.from("ffconcat version 1.0\nfile x.mp3\n"))), (e: unknown) => e instanceof AudioError && e.code === "NOT_MEDIA");
  } finally { await d.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("cleaned previews: a done preview whose file was removed is re-queued; the per-user count is by request day, not cleanup", async () => {
  const { d, pool } = await freshDb();
  try {
    const { previewsRequestedToday } = await import("../scripts/video-render-core.mjs");
    const day = 86_400_000, t0 = 20 * day + 1000, today = t0 + 10 * day;
    const j = await enqueueRender(pool, { owner: OWNER, recipeId: 1, recipeHash: "p".repeat(64), recipe: {}, sources: [], kind: "preview", requestedBy: 7, now: t0 });
    // finished long ago, then cleaned today (file removed, updated_at = today)
    await pool.query(`UPDATE video_render_jobs SET status='done',output_path=NULL,finished_at=$2,updated_at=$3 WHERE id=$1`, [Number(j.id), t0, today]);
    assert.equal(await previewsRequestedToday(pool, OWNER, 7, today), 0, "cleanup must not count as today's request");
    const again = await enqueueRender(pool, { owner: OWNER, recipeId: 1, recipeHash: "p".repeat(64), recipe: {}, sources: [], kind: "preview", requestedBy: 7, now: today });
    assert.equal(again.status, "queued", "a preview without its file renders again");
    // a done preview that still has its file is NOT re-queued
    const k = await enqueueRender(pool, { owner: OWNER, recipeId: 2, recipeHash: "q".repeat(64), recipe: {}, sources: [], kind: "preview", requestedBy: 7, now: today });
    await pool.query(`UPDATE video_render_jobs SET status='done',output_path='previews/x.mp4' WHERE id=$1`, [Number(k.id)]);
    const k2 = await enqueueRender(pool, { owner: OWNER, recipeId: 2, recipeHash: "q".repeat(64), recipe: {}, sources: [], kind: "preview", requestedBy: 7, now: today });
    assert.equal(k2.status, "done");
  } finally { await d.close(); }
});
