// Social Manager · Video & Reels — pure core shared by the PMS (lib/marketing/video*.ts) and the render worker
// (scripts/run-video-render.mjs, which may import only packaged scripts/*.mjs). No database, no network.
//  • the edit RECIPE (versioned JSON): validation with Greek messages, normalisation and its hash — the hash covers the
//    normalised recipe AND the exact versions / file hashes of every source asset, so «approve A, render B» is impossible;
//  • per-platform presets (Instagram / Facebook Reels, Stories, Facebook feed video, TikTok manual) and the check of a
//    rendered file against them (duration, aspect, size, fps, H.264 / AAC, bitrate) — clear Greek errors;
//  • the ffmpeg / ffprobe ARGUMENT BUILDERS (pure: arrays of strings, never a shell string). Every text drawn on the
//    video is read from a file (drawtext textfile=…), so no user text ever reaches the filter graph;
//  • the process runner (spawn with an args array, timeout, lowest CPU priority) and the binary resolution
//    (ffmpeg-static / ffprobe-static, then FFMPEG_PATH / FFPROBE_PATH, then PATH).
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { accessSync, constants as fsConstants, existsSync, statfsSync } from "node:fs";
import { setPriority } from "node:os";
import { join } from "node:path";

export const RECIPE_VERSION = 1;
export const LOUDNESS_TARGET_LUFS = -14;
export const VIDEO_MIMES = ["video/mp4", "video/quicktime", "video/webm"];
export const AUDIO_MIMES = ["audio/mpeg", "audio/mp4", "audio/wav", "audio/ogg"];
export const DEFAULT_VIDEO_MAX_MB = 200;
export const DEFAULT_AUDIO_MAX_MB = 30;
export const DEFAULT_MIN_FREE_MB = 1024;

// ───────────────────────────── platform presets ─────────────────────────────

/** Aspect key → output size (final) and the fast preview size. */
export const ASPECTS = Object.freeze({
  "9:16": { w: 1080, h: 1920, pw: 360, ph: 640 },
  "1:1": { w: 1080, h: 1080, pw: 480, ph: 480 },
  "4:5": { w: 1080, h: 1350, pw: 432, ph: 540 },
  "16:9": { w: 1920, h: 1080, pw: 640, ph: 360 },
});

/**
 * What each target accepts. `format` = the Content Studio format the rendered file is published as (TikTok: a manual
 * package the staff upload in the app). Limits are conservative (below the platforms' published maxima).
 */
export const PLATFORM_PRESETS = Object.freeze({
  instagram_reel: { el: "Instagram Reels", format: "instagram_reel", aspects: ["9:16"], duration: [3, 90], maxMb: 300, fps: [23, 60], maxKbps: 25_000, minWidth: 540 },
  facebook_reel: { el: "Facebook Reels", format: "facebook_reel", aspects: ["9:16"], duration: [3, 90], maxMb: 1000, fps: [24, 60], maxKbps: 25_000, minWidth: 540 },
  instagram_story: { el: "Instagram Stories", format: "instagram_story", aspects: ["9:16"], duration: [3, 60], maxMb: 100, fps: [23, 60], maxKbps: 25_000, minWidth: 500 },
  facebook_story: { el: "Facebook Stories", format: "facebook_story", aspects: ["9:16"], duration: [3, 60], maxMb: 250, fps: [24, 60], maxKbps: 25_000, minWidth: 500 },
  facebook_feed: { el: "Facebook βίντεο (feed)", format: "facebook_feed", aspects: ["16:9", "1:1", "4:5", "9:16"], duration: [1, 600], maxMb: 1000, fps: [23, 60], maxKbps: 25_000, minWidth: 600 },
  // Instagram has no separate «feed video» in the API: a Reel shared to the feed is the feed video.
  instagram_feed_video: { el: "Instagram βίντεο (Reel στο feed)", format: "instagram_reel", aspects: ["9:16"], duration: [3, 90], maxMb: 300, fps: [23, 60], maxKbps: 25_000, minWidth: 540 },
  tiktok_video: { el: "TikTok (χειροκίνητα)", format: "tiktok_video", aspects: ["9:16"], duration: [3, 600], maxMb: 287, fps: [23, 60], maxKbps: 25_000, minWidth: 540 },
});
export const PLATFORM_KEYS = Object.freeze(Object.keys(PLATFORM_PRESETS));

const fmtSec = (s) => `${Math.round(Number(s) * 10) / 10}`.replace(".", ",");

/** Greek (and English) text for every problem code the core can return. {a},{b} = values. */
export const VIDEO_PROBLEM_TEXT = Object.freeze({
  DURATION_TOO_SHORT: ["Το βίντεο διαρκεί {a} δευτ. — το {p} θέλει τουλάχιστον {b} δευτ.", "The video is {a}s — {p} needs at least {b}s"],
  DURATION_TOO_LONG: ["Το βίντεο διαρκεί {a} δευτ. — το {p} δέχεται έως {b} δευτ. Κόψτε το (trim).", "The video is {a}s — {p} accepts at most {b}s. Trim it."],
  ASPECT_NOT_ALLOWED: ["Η αναλογία {a} δεν ταιριάζει στο {p} (θέλει {b}).", "Aspect {a} does not fit {p} (needs {b})"],
  FILE_TOO_LARGE: ["Το αρχείο είναι {a} MB — το {p} δέχεται έως {b} MB.", "File is {a} MB — {p} accepts at most {b} MB"],
  FPS_OUT_OF_RANGE: ["Καρέ ανά δευτ. {a} — το {p} θέλει {b}.", "Frame rate {a} — {p} needs {b}"],
  CODEC_VIDEO: ["Κωδικοποίηση εικόνας {a} — χρειάζεται H.264.", "Video codec {a} — H.264 needed"],
  CODEC_AUDIO: ["Κωδικοποίηση ήχου {a} — χρειάζεται AAC.", "Audio codec {a} — AAC needed"],
  BITRATE_TOO_HIGH: ["Ρυθμός δεδομένων {a} kbps — το {p} δέχεται έως {b} kbps.", "Bitrate {a} kbps — {p} accepts at most {b} kbps"],
  TOO_SMALL: ["Πλάτος {a}px — το {p} θέλει τουλάχιστον {b}px.", "Width {a}px — {p} needs at least {b}px"],
  NO_VIDEO_STREAM: ["Το αρχείο δεν έχει εικόνα.", "The file has no video stream"],
  UNKNOWN_PLATFORM: ["Άγνωστη πλατφόρμα.", "Unknown platform"],
});
export function problemText(p, lang = "el") {
  const t = VIDEO_PROBLEM_TEXT[p.code]?.[lang === "el" ? 0 : 1] ?? p.code;
  return t.replace("{a}", String(p.a ?? "")).replace("{b}", String(p.b ?? "")).replace("{p}", String(p.platform ?? ""));
}

/**
 * Checks probed facts of a rendered file against a platform preset. `facts` = parseProbe(...) output plus `bytes`.
 * Returns problems ({ code, a, b, platform }); empty = OK.
 */
export function validateForPlatform(facts, platformKey) {
  const p = PLATFORM_PRESETS[platformKey];
  if (!p) return [{ code: "UNKNOWN_PLATFORM", platform: String(platformKey) }];
  const out = [];
  const add = (code, a, b) => out.push({ code, a, b, platform: p.el });
  if (!facts || !facts.hasVideo) { add("NO_VIDEO_STREAM"); return out; }
  const d = Number(facts.durationSec);
  if (!(d >= p.duration[0])) add("DURATION_TOO_SHORT", fmtSec(d || 0), p.duration[0]);
  if (d > p.duration[1]) add("DURATION_TOO_LONG", fmtSec(d), p.duration[1]);
  const aspect = aspectKeyOf(facts.width, facts.height);
  if (!p.aspects.includes(aspect ?? "")) add("ASPECT_NOT_ALLOWED", aspect ?? `${facts.width}×${facts.height}`, p.aspects.join(" / "));
  if (Number(facts.width) < p.minWidth) add("TOO_SMALL", facts.width, p.minWidth);
  const mb = Number(facts.bytes ?? 0) / 1_048_576;
  if (mb > p.maxMb) add("FILE_TOO_LARGE", Math.ceil(mb), p.maxMb);
  const fps = Number(facts.fps);
  if (!(fps >= p.fps[0] && fps <= p.fps[1])) add("FPS_OUT_OF_RANGE", fmtSec(fps || 0), `${p.fps[0]}–${p.fps[1]}`);
  if (facts.videoCodec !== "h264") add("CODEC_VIDEO", facts.videoCodec || "?");
  if (facts.hasAudio && facts.audioCodec !== "aac") add("CODEC_AUDIO", facts.audioCodec || "?");
  const kbps = Number(facts.bitrateKbps ?? 0);
  if (kbps > p.maxKbps) add("BITRATE_TOO_HIGH", Math.round(kbps), p.maxKbps);
  return out;
}

/** The aspect key of a size (±2%), or null. */
export function aspectKeyOf(w, h) {
  const r = Number(w) / Number(h);
  if (!(r > 0)) return null;
  for (const [k, a] of Object.entries(ASPECTS)) if (Math.abs(r - a.w / a.h) / (a.w / a.h) < 0.02) return k;
  return null;
}

// ───────────────────────────── recipe ─────────────────────────────

export const OVERLAY_POSITIONS = ["top", "center", "bottom"];
export const OVERLAY_STYLES = ["title", "caption", "label"];
export const SUBTITLE_STYLES = ["classic", "bold", "boxed"];
export const SUBTITLE_MODES = ["off", "burn", "srt", "both"];
export const LOGO_POSITIONS = ["top-left", "top-right", "bottom-left", "bottom-right"];
export const RECIPE_LIMITS = Object.freeze({ clips: 10, overlays: 12, segments: 400, textMax: 160, segmentTextMax: 200, endCardMax: 120, maxSourceSec: 3600 });

/**
 * Automatic subtitles of a long video can exceed the recipe's cue limit: neighbouring cues are joined (k at a time,
 * the fewest needed) so the list fits and can be saved; joined text over the cue limit is cut with «…».
 */
export function capSegments(segs, max = RECIPE_LIMITS.segments, textMax = RECIPE_LIMITS.segmentTextMax) {
  const list = Array.isArray(segs) ? segs : [];
  if (list.length <= max) return list.map((g) => ({ ...g, text: clipText(g.text, textMax) }));
  const k = Math.ceil(list.length / max);
  const out = [];
  for (let i = 0; i < list.length; i += k) {
    const group = list.slice(i, i + k);
    out.push({ start: group[0].start, end: group[group.length - 1].end, text: clipText(group.map((g) => String(g.text ?? "").trim()).filter(Boolean).join(" "), textMax) });
  }
  return out;
}
function clipText(t, max) { const s = String(t ?? ""); return s.length <= max ? s : `${s.slice(0, max - 1).trimEnd()}…`; }

/** Greek messages for recipe errors. */
export const RECIPE_ERROR_TEXT = Object.freeze({
  NOT_AN_OBJECT: "Η συνταγή επεξεργασίας δεν είναι έγκυρη.",
  BAD_VERSION: "Άγνωστη έκδοση συνταγής.",
  NO_CLIPS: "Προσθέστε τουλάχιστον ένα βίντεο.",
  TOO_MANY_CLIPS: "Έως 10 κομμάτια βίντεο.",
  CLIP_ASSET: "Μη έγκυρο βίντεο στη λίστα.",
  CLIP_RANGE: "Το σημείο λήξης πρέπει να είναι μετά το σημείο έναρξης (τουλάχιστον 0,5 δευτ.).",
  CLIP_BEYOND_SOURCE: "Το κομμάτι ξεπερνά τη διάρκεια του αρχείου.",
  ASPECT: "Μη έγκυρη αναλογία (9:16, 1:1, 4:5, 16:9).",
  FIT: "Επιλέξτε κόψιμο ή περιθώρια.",
  FOCAL: "Το σημείο εστίασης πρέπει να είναι μέσα στην εικόνα.",
  SPEED: "Η ταχύτητα πρέπει να είναι από 0,5× έως 2×.",
  VOLUME: "Η ένταση πρέπει να είναι από 0 έως 2.",
  MUSIC_ASSET: "Μη έγκυρο μουσικό κομμάτι.",
  MUSIC_FADE: "Το σβήσιμο/άνοιγμα της μουσικής είναι έως 10 δευτ.",
  OVERLAY_TEXT: "Κείμενο επικάλυψης: 1–160 χαρακτήρες.",
  OVERLAY_TIME: "Ο χρόνος του κειμένου πρέπει να είναι μέσα στη διάρκεια του βίντεο.",
  OVERLAY_POSITION: "Μη έγκυρη θέση κειμένου.",
  OVERLAY_STYLE: "Μη έγκυρο στυλ κειμένου.",
  TOO_MANY_OVERLAYS: "Έως 12 κείμενα επικάλυψης.",
  SUBTITLE_MODE: "Μη έγκυρη επιλογή υποτίτλων.",
  SUBTITLE_STYLE: "Μη έγκυρο στυλ υποτίτλων.",
  SUBTITLE_SEGMENT: "Υπότιτλος με λάθος χρόνο ή κείμενο (έως 200 χαρακτήρες).",
  TOO_MANY_SEGMENTS: "Πάρα πολλοί υπότιτλοι (έως 400).",
  LOGO_ASSET: "Μη έγκυρο λογότυπο.",
  LOGO_POSITION: "Μη έγκυρη θέση λογότυπου.",
  COVER_TIME: "Το καρέ εξωφύλλου πρέπει να είναι μέσα στη διάρκεια.",
  END_CARD: "Κάρτα τέλους: κείμενο έως 120 χαρακτήρες, διάρκεια 1–5 δευτ.",
  PLATFORM: "Επιλέξτε πλατφόρμα.",
  ASPECT_FOR_PLATFORM: "Η αναλογία δεν ταιριάζει στην πλατφόρμα.",
  DURATION_FOR_PLATFORM: "Η τελική διάρκεια είναι εκτός ορίων της πλατφόρμας.",
});

const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const num = (v, d = NaN) => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : d);
const round3 = (n) => Math.round(n * 1000) / 1000;
const posInt = (v) => { const n = num(v); return Number.isSafeInteger(n) && n > 0 ? n : null; };
/** Text that may be drawn: no control characters except newline, trimmed, length-limited. */
export const cleanText = (s, max) => String(s ?? "").replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000B-\u001F\u007F‪-‮⁦-⁩]/g, "").trim().slice(0, max);

/** Total output duration of a (normalised) recipe in seconds: trimmed clips at the chosen speed + the end card. */
export function recipeDuration(r) {
  const main = (r.clips ?? []).reduce((s, c) => s + Math.max(0, c.out - c.in), 0) / (r.speed || 1);
  return round3(main + (r.endCard ? r.endCard.seconds : 0));
}
export const mainDuration = (r) => round3((r.clips ?? []).reduce((s, c) => s + Math.max(0, c.out - c.in), 0) / (r.speed || 1));

/**
 * Validates and normalises a recipe. `sources` (optional) = { [assetId]: { durationSec } } to check trims against the
 * real file length. Returns { ok, recipe, errors: [{ code, path, el }] }. Unknown fields are dropped.
 */
export function validateRecipe(input, sources = null) {
  const errors = [];
  const err = (code, path = "") => errors.push({ code, path, el: RECIPE_ERROR_TEXT[code] ?? code });
  if (!isObj(input)) { err("NOT_AN_OBJECT"); return { ok: false, recipe: null, errors }; }
  if (input.version !== undefined && num(input.version) !== RECIPE_VERSION) err("BAD_VERSION", "version");
  const clipsIn = Array.isArray(input.clips) ? input.clips : [];
  if (!clipsIn.length) err("NO_CLIPS", "clips");
  if (clipsIn.length > RECIPE_LIMITS.clips) err("TOO_MANY_CLIPS", "clips");
  const clips = clipsIn.slice(0, RECIPE_LIMITS.clips).map((c, i) => {
    const assetId = posInt(c?.assetId);
    if (!assetId) err("CLIP_ASSET", `clips.${i}.assetId`);
    const a = round3(num(c?.in, 0)), b = round3(num(c?.out, NaN));
    if (!(a >= 0 && b - a >= 0.5 && b <= RECIPE_LIMITS.maxSourceSec)) err("CLIP_RANGE", `clips.${i}`);
    const src = sources && assetId ? sources[assetId] : null;
    if (src && Number.isFinite(Number(src.durationSec)) && b > Number(src.durationSec) + 0.05) err("CLIP_BEYOND_SOURCE", `clips.${i}.out`);
    return { assetId: assetId ?? 0, in: Number.isFinite(a) ? a : 0, out: Number.isFinite(b) ? b : 0 };
  });
  const aspect = typeof input.aspect === "string" && ASPECTS[input.aspect] ? input.aspect : (err("ASPECT", "aspect"), "9:16");
  const fit = input.fit === undefined ? "crop" : input.fit === "crop" || input.fit === "pad" ? input.fit : (err("FIT", "fit"), "crop");
  const fx = num(input.focal?.x, 0.5), fy = num(input.focal?.y, 0.5);
  if (!(fx >= 0 && fx <= 1 && fy >= 0 && fy <= 1)) err("FOCAL", "focal");
  const speed = num(input.speed, 1);
  if (!(speed >= 0.5 && speed <= 2)) err("SPEED", "speed");
  const originalAudio = input.originalAudio === "mute" ? "mute" : "keep";
  const originalVolume = num(input.originalVolume, 1);
  if (!(originalVolume >= 0 && originalVolume <= 2)) err("VOLUME", "originalVolume");
  let music = null;
  if (input.music !== null && input.music !== undefined) {
    const m = input.music, assetId = posInt(m?.assetId);
    if (!assetId) err("MUSIC_ASSET", "music.assetId");
    const volume = num(m?.volume, 0.6), fadeIn = num(m?.fadeIn, 0), fadeOut = num(m?.fadeOut, 1.5), startOffset = num(m?.startOffset, 0);
    if (!(volume >= 0 && volume <= 2)) err("VOLUME", "music.volume");
    if (!(fadeIn >= 0 && fadeIn <= 10 && fadeOut >= 0 && fadeOut <= 10)) err("MUSIC_FADE", "music");
    music = { assetId: assetId ?? 0, volume: round3(volume), startOffset: round3(Math.max(0, startOffset)), fadeIn: round3(fadeIn), fadeOut: round3(fadeOut), duck: m?.duck !== false };
  }
  const loudnorm = input.loudnorm !== false;
  const speedOk = speed >= 0.5 && speed <= 2 ? speed : 1;
  const mainDur = mainDuration({ clips, speed: speedOk });
  const ovIn = Array.isArray(input.overlays) ? input.overlays : [];
  if (ovIn.length > RECIPE_LIMITS.overlays) err("TOO_MANY_OVERLAYS", "overlays");
  const overlays = ovIn.slice(0, RECIPE_LIMITS.overlays).map((o, i) => {
    const text = cleanText(o?.text, RECIPE_LIMITS.textMax);
    if (!text) err("OVERLAY_TEXT", `overlays.${i}.text`);
    const start = round3(num(o?.start, 0)), end = round3(num(o?.end, NaN));
    if (!(start >= 0 && end > start && end <= mainDur + 0.05)) err("OVERLAY_TIME", `overlays.${i}`);
    const position = OVERLAY_POSITIONS.includes(o?.position) ? o.position : (err("OVERLAY_POSITION", `overlays.${i}.position`), "bottom");
    const style = o?.style === undefined ? "caption" : OVERLAY_STYLES.includes(o.style) ? o.style : (err("OVERLAY_STYLE", `overlays.${i}.style`), "caption");
    return { text, start, end: Number.isFinite(end) ? end : 0, position, style };
  });
  const s = isObj(input.subtitles) ? input.subtitles : {};
  const mode = s.mode === undefined ? "off" : SUBTITLE_MODES.includes(s.mode) ? s.mode : (err("SUBTITLE_MODE", "subtitles.mode"), "off");
  const sstyle = s.style === undefined ? "boxed" : SUBTITLE_STYLES.includes(s.style) ? s.style : (err("SUBTITLE_STYLE", "subtitles.style"), "boxed");
  const segIn = Array.isArray(s.segments) ? s.segments : [];
  if (segIn.length > RECIPE_LIMITS.segments) err("TOO_MANY_SEGMENTS", "subtitles.segments");
  const segments = segIn.slice(0, RECIPE_LIMITS.segments).map((g, i) => {
    const text = cleanText(g?.text, RECIPE_LIMITS.segmentTextMax), start = round3(num(g?.start, NaN)), end = round3(num(g?.end, NaN));
    if (!text || !(start >= 0 && end > start && end <= mainDur + 0.05)) err("SUBTITLE_SEGMENT", `subtitles.segments.${i}`);
    return { start: Number.isFinite(start) ? start : 0, end: Number.isFinite(end) ? end : 0, text };
  }).sort((a, b) => a.start - b.start);
  const language = s.language === "el" || s.language === "en" ? s.language : "auto";
  let logo = null;
  if (input.logo !== null && input.logo !== undefined) {
    const assetId = posInt(input.logo?.assetId);
    if (!assetId) err("LOGO_ASSET", "logo.assetId");
    const position = input.logo?.position === undefined ? "top-right" : LOGO_POSITIONS.includes(input.logo.position) ? input.logo.position : (err("LOGO_POSITION", "logo.position"), "top-right");
    const scale = Math.min(0.3, Math.max(0.05, num(input.logo?.scale, 0.16)));
    logo = { assetId: assetId ?? 0, position, scale: round3(scale) };
  }
  let endCard = null;
  if (input.endCard !== null && input.endCard !== undefined) {
    const text = cleanText(input.endCard?.text, RECIPE_LIMITS.endCardMax), seconds = num(input.endCard?.seconds, 2.5);
    if (!text || !(seconds >= 1 && seconds <= 5)) err("END_CARD", "endCard");
    endCard = { text, seconds: round3(seconds) };
  }
  const coverTime = round3(num(input.cover?.time, 0));
  if (!(coverTime >= 0 && coverTime <= mainDur)) err("COVER_TIME", "cover.time");
  const platform = typeof input.platform === "string" && PLATFORM_PRESETS[input.platform] ? input.platform : (err("PLATFORM", "platform"), "instagram_reel");
  const recipe = {
    version: RECIPE_VERSION, platform, clips, aspect, fit, focal: { x: round3(fx), y: round3(fy) }, speed: round3(speedOk), originalAudio, originalVolume: round3(originalVolume),
    music, loudnorm, overlays, subtitles: { mode, style: sstyle, language, segments }, logo, cover: { time: coverTime }, endCard,
  };
  const preset = PLATFORM_PRESETS[platform];
  if (!preset.aspects.includes(aspect)) err("ASPECT_FOR_PLATFORM", "aspect");
  const total = recipeDuration(recipe);
  if (clips.length && (total < preset.duration[0] || total > preset.duration[1])) err("DURATION_FOR_PLATFORM", "clips");
  return { ok: errors.length === 0, recipe, errors };
}

/** Every asset id a recipe uses (clips, music, logo), unique, sorted. */
export function recipeAssetIds(r) {
  const ids = [...(r.clips ?? []).map((c) => c.assetId), r.music?.assetId, r.logo?.assetId].filter((x) => Number(x) > 0).map(Number);
  return [...new Set(ids)].sort((a, b) => a - b);
}

/** Stable JSON (sorted keys) — the canonical form that is hashed. */
export function canonicalJson(v) {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (isObj(v)) return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(",")}}`;
  return JSON.stringify(v ?? null);
}

/**
 * The recipe hash. `sources` = [{ id, version, sha256 }] for every asset the recipe uses: a new confirmation of a
 * source, a replaced file or a changed recipe each give a different hash (a new render, a new approval).
 */
export function recipeHash(recipe, sources) {
  const src = [...(sources ?? [])].map((s) => ({ id: Number(s.id), version: Number(s.version), sha256: String(s.sha256 ?? "") })).sort((a, b) => a.id - b.id);
  return createHash("sha256").update(canonicalJson({ recipe, sources: src }), "utf8").digest("hex");
}

// ───────────────────────────── probing ─────────────────────────────

/**
 * Input hardening for EVERY file ffmpeg / ffprobe opens: local files only (no http / concat / subfile protocols), only
 * the media demuxers we accept (no ffconcat / hls / image2 sequences hiding behind an ID3 or ftyp prefix), and the
 * demuxer pinned to the type the magic number showed when known. A polyglot file therefore cannot pull in other files.
 */
export const MEDIA_FORMAT_WHITELIST = "mov,mp4,m4a,matroska,webm,mp3,wav,ogg";
const DEMUXER = { mp4: "mov", mov: "mov", m4a: "mov", webm: "matroska", mp3: "mp3", wav: "wav", ogg: "ogg" };
export const demuxerOf = (ext) => DEMUXER[String(ext ?? "").toLowerCase()] ?? null;
/** The extension of a stored file (".mp4" → "mp4"); unknown → null (whitelist still applies). */
export const extOfPath = (p) => { const m = String(p).match(/\.([A-Za-z0-9]{2,4})$/); return m && DEMUXER[m[1].toLowerCase()] ? m[1].toLowerCase() : null; };
export function mediaInputArgs(ext) {
  const dem = demuxerOf(ext);
  return ["-protocol_whitelist", "file", "-format_whitelist", MEDIA_FORMAT_WHITELIST, ...(dem ? ["-f", dem] : [])];
}
/** Logo / still images: local file, image demuxers only. */
export const IMAGE_INPUT_ARGS = Object.freeze(["-protocol_whitelist", "file", "-format_whitelist", "image2,png_pipe,jpeg_pipe,webp_pipe"]);

export const probeArgs = (file, ext = extOfPath(file)) => ["-v", "error", ...mediaInputArgs(ext), "-print_format", "json", "-show_format", "-show_streams", file];

const LOCATION_TAG = /location|iso6709|©xyz|xyz|gps/i;

/** ffprobe JSON → facts. Never throws (unknown → nulls). */
export function parseProbe(json) {
  let j = json;
  if (typeof j === "string") { try { j = JSON.parse(j); } catch { j = {}; } }
  const streams = Array.isArray(j?.streams) ? j.streams : [];
  const v = streams.find((s) => s.codec_type === "video" && !(s.disposition?.attached_pic)), a = streams.find((s) => s.codec_type === "audio");
  const rate = (r) => { const [n, d] = String(r ?? "").split("/").map(Number); return n > 0 && d > 0 ? round3(n / d) : null; };
  const rotation = Number(v?.tags?.rotate ?? (v?.side_data_list ?? []).find((x) => x.rotation !== undefined)?.rotation ?? 0);
  let width = Number(v?.width) || null, height = Number(v?.height) || null;
  if (width && height && Math.abs(rotation) % 180 === 90) [width, height] = [height, width];
  const tags = [j?.format?.tags ?? {}, ...streams.map((s) => s.tags ?? {})];
  const locationTags = tags.flatMap((t) => Object.keys(t).filter((k) => LOCATION_TAG.test(k)));
  const duration = Number(j?.format?.duration ?? v?.duration ?? a?.duration);
  return {
    formatName: String(j?.format?.format_name ?? ""), durationSec: Number.isFinite(duration) && duration > 0 ? round3(duration) : null,
    hasVideo: !!v, hasAudio: !!a, width, height, rotation, fps: v ? rate(v.avg_frame_rate) ?? rate(v.r_frame_rate) : null,
    videoCodec: v ? String(v.codec_name ?? "") : null, audioCodec: a ? String(a.codec_name ?? "") : null,
    audioSampleRate: a ? Number(a.sample_rate) || null : null, audioChannels: a ? Number(a.channels) || null : null,
    bitrateKbps: Number(j?.format?.bit_rate) > 0 ? Math.round(Number(j.format.bit_rate) / 1000) : null,
    hasLocation: locationTags.length > 0, locationTags,
  };
}

// ───────────────────────────── file type ─────────────────────────────

const ascii = (b, o, n) => Buffer.from(b.subarray(o, o + n)).toString("latin1");
/** Container from the first bytes (magic number). */
export function detectMediaType(head) {
  const b = head instanceof Uint8Array ? head : new Uint8Array(head);
  if (b.length >= 12 && ascii(b, 4, 4) === "ftyp") {
    const brand = ascii(b, 8, 4);
    if (brand === "qt  ") return { kind: "video", mime: "video/quicktime", ext: "mov" };
    if (/^(M4A |M4B |F4A )$/.test(brand)) return { kind: "audio", mime: "audio/mp4", ext: "m4a" };
    return { kind: "video", mime: "video/mp4", ext: "mp4" };
  }
  if (b.length >= 8 && /^(moov|wide|mdat|free|skip)$/.test(ascii(b, 4, 4))) return { kind: "video", mime: "video/quicktime", ext: "mov" };
  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return { kind: "video", mime: "video/webm", ext: "webm" };
  if (b.length >= 3 && ascii(b, 0, 3) === "ID3") return { kind: "audio", mime: "audio/mpeg", ext: "mp3" };
  if (b.length >= 2 && b[0] === 0xff && (b[1] & 0xe0) === 0xe0 && (b[1] & 0x06) !== 0) return { kind: "audio", mime: "audio/mpeg", ext: "mp3" };
  if (b.length >= 12 && ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 4) === "WAVE") return { kind: "audio", mime: "audio/wav", ext: "wav" };
  if (b.length >= 4 && ascii(b, 0, 4) === "OggS") return { kind: "audio", mime: "audio/ogg", ext: "ogg" };
  return null;
}

// ───────────────────────────── upload processing (args) ─────────────────────────────

const MUXER = { mp4: "mp4", mov: "mov", webm: "webm", mp3: "mp3", m4a: "ipod", wav: "wav", ogg: "ogg" };

/** Remux without ANY metadata (location, device, chapters) — streams copied, no quality loss. */
export function stripArgs(input, output, ext, kind) {
  const maps = kind === "audio" ? ["-map", "0:a:0"] : ["-map", "0:v:0", "-map", "0:a:0?"];
  const fast = ext === "mp4" || ext === "mov" || ext === "m4a" ? ["-movflags", "+faststart"] : [];
  return ["-hide_banner", "-nostdin", "-v", "error", ...mediaInputArgs(ext), "-i", input, ...maps, "-c", "copy", "-map_metadata", "-1", "-map_metadata:s", "-1", "-map_chapters", "-1", ...fast, "-f", MUXER[ext] ?? "mp4", "-y", output];
}

/** One JPEG poster frame at `atSec` (scaled to ≤ 640px wide). */
export function posterArgs(input, output, atSec, ext = extOfPath(input)) {
  return ["-hide_banner", "-nostdin", "-v", "error", "-ss", String(Math.max(0, round3(atSec))), ...mediaInputArgs(ext), "-i", input, "-frames:v", "1", "-vf", "scale='min(640,iw)':-2", "-q:v", "4", "-map_metadata", "-1", "-y", output];
}

// ───────────────────────────── render (args) ─────────────────────────────

/** A path that may appear inside a filter graph (temp files we create): only safe characters. */
const SAFE_PATH = /^\/[A-Za-z0-9/_.\-]+$/;
export function filterPath(p) {
  if (!SAFE_PATH.test(String(p))) throw Error("UNSAFE_FILTER_PATH");
  return String(p);
}
const hex = (c, d) => (/^#[0-9a-fA-F]{6}$/.test(String(c)) ? `0x${String(c).slice(1)}` : d);

/** On-brand drawtext styles (brand colours). Size relative to the output height. */
export function textStyles(brand, h) {
  const primary = hex(brand?.colours?.primary, "0x0b6e8a"), light = hex(brand?.colours?.secondary, "0xf4efe6");
  return {
    title: { size: Math.round(h * 0.052), color: "white", box: primary, boxAlpha: 0.85, border: Math.round(h * 0.012) },
    caption: { size: Math.round(h * 0.036), color: "white", box: "black", boxAlpha: 0.55, border: Math.round(h * 0.01) },
    label: { size: Math.round(h * 0.03), color: primary, box: light, boxAlpha: 0.92, border: Math.round(h * 0.008) },
    sub_classic: { size: Math.round(h * 0.034), color: "white", box: null, boxAlpha: 0, border: 0, outline: Math.max(2, Math.round(h * 0.003)) },
    sub_bold: { size: Math.round(h * 0.042), color: "yellow", box: null, boxAlpha: 0, border: 0, outline: Math.max(3, Math.round(h * 0.004)) },
    sub_boxed: { size: Math.round(h * 0.034), color: "white", box: "black", boxAlpha: 0.6, border: Math.round(h * 0.009) },
    end: { size: Math.round(h * 0.045), color: light, box: null, boxAlpha: 0, border: 0 },
  };
}

const Y = { top: "h*0.08", center: "(h-text_h)/2", bottom: "h*0.80-text_h" };

function drawtext(fontFile, textFile, st, yExpr, enable) {
  const parts = [`fontfile=${filterPath(fontFile)}`, `textfile=${filterPath(textFile)}`, `fontsize=${st.size}`, `fontcolor=${st.color}`, "x=(w-text_w)/2", `y=${yExpr}`, "line_spacing=8", "fix_bounds=1",
    // The text is shown literally: no %{…} expansion (20 %, %{localtime}, backslashes stay as typed).
    "expansion=none"];
  if (st.box) parts.push("box=1", `boxcolor=${st.box}@${st.boxAlpha}`, `boxborderw=${st.border}`);
  if (st.outline) parts.push(`borderw=${st.outline}`, "bordercolor=black@0.9");
  if (enable) parts.push(`enable='between(t,${enable[0]},${enable[1]})'`);
  return `drawtext=${parts.join(":")}`;
}

/**
 * The full ffmpeg argument list for a recipe (pure — never shelled). `inputs`:
 *   clips:   [{ path, hasAudio }] in recipe order;  music: { path } | null;  logo: { path } | null;
 *   texts:   { overlays: [file per overlay], subtitles: [file per segment], endCard: file | null } (UTF-8 files);
 *   fontFile, brand, output, preview (fast low-res), threads.
 * Returns { args, durationSec, width, height }.
 */
export function buildRenderArgs(recipe, inputs) {
  const a = ASPECTS[recipe.aspect];
  const W = inputs.preview ? a.pw : a.w, H = inputs.preview ? a.ph : a.h;
  const st = textStyles(inputs.brand, H);
  const args = ["-hide_banner", "-nostdin", "-v", "error", "-progress", "pipe:1", "-nostats"];
  const f = [];
  let idx = 0;
  const clipIdx = recipe.clips.map((c, i) => {
    args.push("-ss", String(c.in), "-t", String(round3(c.out - c.in)), ...mediaInputArgs(inputs.clips[i].ext ?? extOfPath(inputs.clips[i].path)), "-i", inputs.clips[i].path);
    return idx++;
  });
  const total = recipeDuration(recipe), main = mainDuration(recipe);
  let musicIdx = -1, logoIdx = -1;
  if (recipe.music && inputs.music) { args.push("-stream_loop", "-1", "-ss", String(recipe.music.startOffset), ...mediaInputArgs(inputs.music.ext ?? extOfPath(inputs.music.path)), "-i", inputs.music.path); musicIdx = idx++; }
  if (recipe.logo && inputs.logo) { args.push(...IMAGE_INPUT_ARGS, "-i", inputs.logo.path); logoIdx = idx++; }
  const fx = recipe.focal.x, fy = recipe.focal.y;
  const geom = recipe.fit === "pad"
    ? `scale=${W}:${H}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=black`
    : `scale=${W}:${H}:force_original_aspect_ratio=increase:force_divisible_by=2,crop=${W}:${H}:(iw-${W})*${fx}:(ih-${H})*${fy}`;
  const keepAudio = recipe.originalAudio === "keep" && recipe.originalVolume > 0;
  recipe.clips.forEach((c, i) => {
    const len = round3(c.out - c.in);
    f.push(`[${clipIdx[i]}:v]setpts=PTS-STARTPTS,${geom},fps=30,format=yuv420p,setsar=1[v${i}]`);
    if (keepAudio && inputs.clips[i].hasAudio) f.push(`[${clipIdx[i]}:a]asetpts=PTS-STARTPTS,aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,apad,atrim=0:${len}[a${i}]`);
    else f.push(`anullsrc=r=48000:cl=stereo,atrim=0:${len},aformat=sample_fmts=fltp:channel_layouts=stereo[a${i}]`);
  });
  f.push(`${recipe.clips.map((_, i) => `[v${i}][a${i}]`).join("")}concat=n=${recipe.clips.length}:v=1:a=1[vc][ac]`);
  const sp = recipe.speed;
  f.push(sp === 1 ? `[vc]null[vs]` : `[vc]setpts=PTS/${sp}[vs]`);
  f.push(`[ac]${sp === 1 ? "anull" : `atempo=${sp}`},volume=${keepAudio ? recipe.originalVolume : 0}[as]`);
  // Texts on the main part (times are output times, after speed).
  let vlabel = "vs";
  const draws = [];
  recipe.overlays.forEach((o, i) => draws.push(drawtext(inputs.fontFile, inputs.texts.overlays[i], st[o.style], Y[o.position], [o.start, o.end])));
  if (recipe.subtitles.mode === "burn" || recipe.subtitles.mode === "both") {
    const s = st[`sub_${recipe.subtitles.style}`];
    // The cues actually drawn (after wrapping / splitting) — one text file per cue, same index.
    const cues = inputs.subtitleCues ?? recipe.subtitles.segments;
    if (inputs.texts.subtitles.length !== cues.length) throw Error("SUBTITLE_FILES_MISMATCH");
    cues.forEach((g, i) => draws.push(drawtext(inputs.fontFile, inputs.texts.subtitles[i], s, "h*0.86-text_h", [g.start, g.end])));
  }
  if (draws.length) { f.push(`[vs]${draws.join(",")}[vt]`); vlabel = "vt"; }
  let alabel = "as";
  if (recipe.endCard && inputs.texts.endCard) {
    const bg = hex(inputs.brand?.colours?.primary, "0x0b6e8a"), d = recipe.endCard.seconds;
    f.push(`color=c=${bg}:s=${W}x${H}:r=30:d=${d},format=yuv420p,setsar=1,${drawtext(inputs.fontFile, inputs.texts.endCard, st.end, "(h-text_h)/2", null)}[ve]`);
    f.push(`anullsrc=r=48000:cl=stereo,atrim=0:${d},aformat=sample_fmts=fltp:channel_layouts=stereo[ae]`);
    f.push(`[${vlabel}][${alabel}][ve][ae]concat=n=2:v=1:a=1[vf][af]`);
    vlabel = "vf"; alabel = "af";
  }
  if (logoIdx >= 0) {
    const m = Math.round(W * 0.04), lw = Math.max(16, Math.round((W * recipe.logo.scale) / 2) * 2);
    const pos = { "top-left": `${m}:${m}`, "top-right": `W-w-${m}:${m}`, "bottom-left": `${m}:H-h-${m}`, "bottom-right": `W-w-${m}:H-h-${m}` }[recipe.logo.position];
    f.push(`[${logoIdx}:v]scale=${lw}:-2,format=rgba[lg]`);
    f.push(`[${vlabel}][lg]overlay=${pos}:format=auto,format=yuv420p[vl]`);
    vlabel = "vl";
  }
  // Audio: music (looped, trimmed, faded, ducked under the original sound), then loudness normalisation.
  if (musicIdx >= 0) {
    const m = recipe.music, fo = Math.min(m.fadeOut, total);
    const fades = [m.fadeIn > 0 ? `afade=t=in:st=0:d=${m.fadeIn}` : "", fo > 0 ? `afade=t=out:st=${round3(Math.max(0, total - fo))}:d=${fo}` : ""].filter(Boolean).join(",");
    f.push(`[${musicIdx}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,atrim=0:${total},asetpts=PTS-STARTPTS,volume=${m.volume}${fades ? `,${fades}` : ""}[mu]`);
    if (keepAudio && m.duck) {
      f.push(`[${alabel}]asplit=2[o1][o2]`);
      f.push(`[mu][o2]sidechaincompress=threshold=0.03:ratio=8:attack=20:release=400[md]`);
      f.push(`[o1][md]amix=inputs=2:duration=first:normalize=0[am]`);
    } else if (keepAudio) f.push(`[${alabel}][mu]amix=inputs=2:duration=first:normalize=0[am]`);
    else f.push(`[${alabel}][mu]amix=inputs=2:duration=first:normalize=0[am]`);
    alabel = "am";
  }
  f.push(`[${alabel}]${recipe.loudnorm ? `loudnorm=I=${LOUDNESS_TARGET_LUFS}:TP=-1.5:LRA=11,` : ""}aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[aout]`);
  args.push("-filter_complex", f.join(";"), "-map", `[${vlabel}]`, "-map", "[aout]");
  args.push("-c:v", "libx264", "-preset", inputs.preview ? "veryfast" : "medium", "-crf", inputs.preview ? "30" : "20", "-maxrate", inputs.preview ? "1500k" : "10M", "-bufsize", inputs.preview ? "3000k" : "20M",
    "-profile:v", "high", "-level", "4.1", "-pix_fmt", "yuv420p", "-r", "30", "-g", "60",
    "-c:a", "aac", "-b:a", inputs.preview ? "96k" : "128k", "-ar", "48000", "-ac", "2",
    "-threads", String(inputs.threads ?? 2), "-map_metadata", "-1", "-map_chapters", "-1", "-movflags", "+faststart", "-t", String(total), "-f", "mp4", "-y", inputs.output);
  void main;
  return { args, durationSec: total, width: W, height: H };
}

/** `-progress pipe:1` output → fraction 0..1 of `durationSec` (null when no time line yet). */
export function parseProgress(chunk, durationSec) {
  const m = [...String(chunk).matchAll(/out_time_(?:us|ms)=(\d+)/g)].pop();
  if (!m || !(durationSec > 0)) return null;
  return Math.max(0, Math.min(1, Number(m[1]) / 1e6 / durationSec));
}

// ───────────────────────────── SRT ─────────────────────────────

const srtTime = (s) => {
  const ms = Math.max(0, Math.round(Number(s) * 1000)), h = Math.floor(ms / 3_600_000), m = Math.floor((ms % 3_600_000) / 60_000), sec = Math.floor((ms % 60_000) / 1000);
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")},${String(ms % 1000).padStart(3, "0")}`;
};
/** Minimal SRT writer (fallback when the transcription module is not installed). */
export const basicSrt = (segs) => (segs ?? []).map((g, i) => `${i + 1}\n${srtTime(g.start)} --> ${srtTime(g.end)}\n${String(g.text ?? "").trim()}\n`).join("\n");
/** Minimal line wrapper (fallback): breaks text into at most `maxLines` lines of about `maxChars`. */
/**
 * Subtitle layout for the worker (mirror of transcribe-core wrapSegments — the cron cannot import lib/): each cue is
 * word-wrapped to `maxChars` per line; a cue needing more than `maxLines` lines is SPLIT into consecutive cues, its
 * time shared in proportion to the characters of each part. No text is ever dropped.
 */
export function basicWrap(segs, { maxChars = 32, maxLines = 2 } = {}) {
  const max = Math.max(1, Math.trunc(maxChars) || 1), ml = Math.max(1, Math.trunc(maxLines) || 1);
  const chars = (t) => [...String(t)];
  const out = [];
  for (const g of segs ?? []) {
    const lines = [];
    let cur = [];
    const curLen = () => (cur.length ? chars(cur.join(" ")).length : 0);
    for (const w0 of String(g.text ?? "").replace(/\s+/g, " ").trim().split(" ").filter(Boolean)) {
      let w = chars(w0);
      while (w.length > max) { if (cur.length) { lines.push(cur.join(" ")); cur = []; } lines.push(w.slice(0, max).join("")); w = w.slice(max); }
      if (!w.length) continue;
      if (cur.length && curLen() + 1 + w.length > max) { lines.push(cur.join(" ")); cur = []; }
      cur.push(w.join(""));
    }
    if (cur.length) lines.push(cur.join(" "));
    if (!lines.length) continue;
    const groups = [];
    for (let i = 0; i < lines.length; i += ml) groups.push(lines.slice(i, i + ml));
    const weights = groups.map((x) => Math.max(1, chars(x.join("")).length)), total = weights.reduce((a, b) => a + b, 0);
    let t = Number(g.start);
    groups.forEach((x, i) => {
      const e = i === groups.length - 1 ? Number(g.end) : t + ((Number(g.end) - Number(g.start)) * weights[i]) / total;
      out.push({ start: round3(t), end: round3(e), text: x.join("\n") });
      t = e;
    });
  }
  return out.filter((x) => x.end > x.start);
}

// ───────────────────────────── binaries & process ─────────────────────────────

/**
 * Which ffmpeg / ffprobe to run: the npm static builds (ffmpeg-static / ffprobe-static, GPL builds used server-side
 * only), else FFMPEG_PATH / FFPROBE_PATH, else the names on PATH. `staticPaths` is injected (tests) or resolved by
 * resolveStaticPaths(). Only absolute paths of existing files are taken from packages / env.
 */
/** An existing file this process may execute (a 644 copy → false, so the next candidate is used instead of EACCES). */
export function isExecutable(p) {
  try { accessSync(p, fsConstants.X_OK); return existsSync(p); } catch { return false; }
}

export function chooseBinaries(env = {}, staticPaths = {}, exists = isExecutable) {
  const pick = (stat, envPath, name) => (stat && exists(stat) ? stat : envPath && envPath.startsWith("/") && exists(envPath) ? envPath : name);
  return { ffmpeg: pick(staticPaths.ffmpeg, env.FFMPEG_PATH, "ffmpeg"), ffprobe: pick(staticPaths.ffprobe, env.FFPROBE_PATH, "ffprobe") };
}

/**
 * Paths of the npm static binaries when installed under `root`/node_modules (null otherwise). Resolved from the file
 * system, not by importing the packages, so the Next server bundle and the packaged cron tree find the same files.
 */
export function resolveStaticPaths(root = process.cwd(), platform = process.platform, arch = process.arch, exists = isExecutable) {
  const exe = platform === "win32" ? ".exe" : "";
  const ffmpeg = join(root, "node_modules", "ffmpeg-static", "ffmpeg" + exe);
  const ffprobe = join(root, "node_modules", "ffprobe-static", "bin", platform, arch, "ffprobe" + exe);
  return { ffmpeg: exists(ffmpeg) ? ffmpeg : null, ffprobe: exists(ffprobe) ? ffprobe : null };
}

export async function resolveBinaries(env = process.env, root = process.cwd()) {
  return chooseBinaries(env, resolveStaticPaths(root));
}

/** Free bytes on the filesystem of `dir` (null when unknown). */
export function freeBytes(dir) {
  try { const s = statfsSync(dir); return Number(s.bavail) * Number(s.bsize); } catch { return null; }
}
/** Disk-space guard: enough room for `needBytes` plus the configured reserve. Unknown free space → refuse (fail closed). */
export function hasRoom(dir, needBytes, minFreeMb = DEFAULT_MIN_FREE_MB) {
  const free = freeBytes(dir);
  return free !== null && free - Number(needBytes) > minFreeMb * 1_048_576;
}

/**
 * Runs a binary with an argument ARRAY (no shell), at the lowest CPU priority, killed after `timeoutMs`. `onStdout`
 * receives stdout chunks (progress). Resolves { code, stdout, stderr } — stdout / stderr capped at 1 MB.
 */
export function runProcess(bin, args, { timeoutMs = 600_000, onStdout = null, cwd = undefined } = {}) {
  if (!Array.isArray(args) || args.some((x) => typeof x !== "string")) return Promise.reject(Error("ARGS_NOT_ARRAY"));
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { shell: false, stdio: ["ignore", "pipe", "pipe"], cwd, windowsHide: true });
    try { if (child.pid) setPriority(child.pid, 19); } catch { /* not permitted: keep default priority */ }
    let out = "", err = "", done = false;
    const timer = setTimeout(() => { if (!done) { child.kill("SIGKILL"); } }, timeoutMs);
    child.stdout.on("data", (d) => { const s = d.toString(); if (out.length < 1_048_576) out += s; if (onStdout) onStdout(s); });
    child.stderr.on("data", (d) => { if (err.length < 1_048_576) err += d.toString(); });
    child.on("error", (e) => { done = true; clearTimeout(timer); reject(e); });
    child.on("close", (code, signal) => { done = true; clearTimeout(timer); resolve({ code: code ?? (signal ? -1 : 0), signal, stdout: out, stderr: err.slice(-4000) }); });
  });
}

/** ffprobe a file → facts (throws PROBE_FAILED). */
export async function probeFile(ffprobe, file, timeoutMs = 60_000, ext = extOfPath(file)) {
  const r = await runProcess(ffprobe, probeArgs(file, ext), { timeoutMs });
  if (r.code !== 0) throw Error(`PROBE_FAILED: ${r.stderr.slice(0, 200)}`);
  return parseProbe(r.stdout);
}

// ───────────────────────────── storage ─────────────────────────────

/**
 * Where video / audio files live: MARKETING_MEDIA_DIR, else ~/corali-marketing-media — OUTSIDE the application folder,
 * because an upgrade swaps that folder (the files must survive installs and rollbacks). Paths in the database are
 * relative to this folder.
 */
export function mediaDir(env = process.env, home = null) {
  const d = String(env.MARKETING_MEDIA_DIR ?? "").trim();
  if (d.startsWith("/")) return d.replace(/\/+$/, "");
  return `${(home ?? process.env.HOME ?? "/tmp").replace(/\/+$/, "")}/corali-marketing-media`;
}
/** Absolute path of a stored relative path; refuses anything that could leave the media folder. */
export function mediaPath(dir, rel) {
  const r = String(rel ?? "");
  if (!/^(uploads|renders|previews|posters)\/[A-Za-z0-9_.-]{1,200}$/.test(r) || r.includes("..")) throw Error("UNSAFE_MEDIA_PATH");
  return `${dir}/${r}`;
}
export function mediaLimits(env = process.env) {
  const n = (v, d) => (Number(v) > 0 ? Number(v) : d);
  return {
    videoMaxBytes: n(env.VIDEO_MAX_MB, DEFAULT_VIDEO_MAX_MB) * 1_048_576, audioMaxBytes: n(env.AUDIO_MAX_MB, DEFAULT_AUDIO_MAX_MB) * 1_048_576, minFreeMb: n(env.VIDEO_MIN_FREE_MB, DEFAULT_MIN_FREE_MB),
    // Per-hotel stored media (uploads + renders + open uploads) and open upload sessions per person / per hotel.
    storageMaxBytes: n(env.MARKETING_MEDIA_MAX_GB, DEFAULT_STORAGE_MAX_GB) * 1_073_741_824, openPerUser: n(env.VIDEO_OPEN_UPLOADS_PER_USER, 3), openPerOwner: n(env.VIDEO_OPEN_UPLOADS_PER_HOTEL, 10),
    videoMaxSec: n(env.VIDEO_MAX_SOURCE_SEC, DEFAULT_VIDEO_MAX_SOURCE_SEC), audioMaxSec: n(env.AUDIO_MAX_SOURCE_SEC, DEFAULT_AUDIO_MAX_SOURCE_SEC),
  };
}
export const DEFAULT_STORAGE_MAX_GB = 20;
export const DEFAULT_VIDEO_MAX_SOURCE_SEC = 900;
export const DEFAULT_AUDIO_MAX_SOURCE_SEC = 600;

/**
 * Render-cost guard on an uploaded source (ffprobe facts): only codecs ffmpeg decodes cheaply and safely, a bounded
 * picture (≤ 4096 px each side, ≤ 120 fps) and a bounded duration. null = accepted, else the AssetError code.
 */
export const SOURCE_VIDEO_CODECS = Object.freeze(["h264", "hevc", "vp8", "vp9", "av1"]);
export const SOURCE_AUDIO_CODECS = Object.freeze(["aac", "mp3", "opus", "vorbis", "flac", "alac", "pcm_s16le", "pcm_s24le", "pcm_s32le", "pcm_f32le", "pcm_u8"]);
export const MAX_SOURCE_DIM = 4096;
export const MAX_SOURCE_FPS = 120;
export function sourceProblem(facts, kind, { videoMaxSec = DEFAULT_VIDEO_MAX_SOURCE_SEC, audioMaxSec = DEFAULT_AUDIO_MAX_SOURCE_SEC } = {}) {
  const f = facts ?? {};
  if (kind === "video") {
    if (!f.hasVideo || !f.width || !f.height) return "NOT_A_VIDEO";
    if (!SOURCE_VIDEO_CODECS.includes(String(f.videoCodec))) return "CODEC_UNSUPPORTED";
    if (f.width > MAX_SOURCE_DIM || f.height > MAX_SOURCE_DIM || (f.fps !== null && f.fps !== undefined && f.fps > MAX_SOURCE_FPS)) return "RESOLUTION_TOO_LARGE";
  } else if (!f.hasAudio || (f.hasVideo && f.videoCodec !== "mjpeg" && f.videoCodec !== "png")) return "NOT_AUDIO";
  if (f.hasAudio && f.audioCodec && !SOURCE_AUDIO_CODECS.includes(String(f.audioCodec))) return "CODEC_UNSUPPORTED";
  const max = kind === "video" ? videoMaxSec : audioMaxSec;
  if (!f.durationSec || f.durationSec > max) return "DURATION_UNSUPPORTED";
  return null;
}
