// Video & Reels — upload of video / music files into the S2 asset library. Alias-free (tests run it on PGlite with
// real ffprobe / ffmpeg when installed). Phones on hotel wifi upload in CHUNKS (resumable: a chunk sent twice is
// acknowledged, not appended twice). On finish the file is checked (magic number = declared kind), probed (duration,
// size, codecs, fps, audio), stripped of ALL metadata (-map_metadata -1; location verified gone with a second probe),
// given a poster frame, and registered PENDING_RIGHTS — nothing is usable before a person confirms the rights (music:
// also the licence URL and the attribution answer). Files live on disk under the media folder (mediaDir()).
import { createHash, randomBytes } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, openSync, closeSync, readSync, renameSync, rmSync, statSync, writeSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { addVersion, AssetError, getAsset, type AssetView, type Q } from "./assets.ts";
import type { Actor } from "./assets-core.ts";
import { DEFAULT_AUDIO_MAX_SOURCE_SEC, DEFAULT_VIDEO_MAX_SOURCE_SEC, detectMediaType, hasRoom, mediaPath, posterArgs, probeFile, runProcess, sourceProblem, stripArgs, type ProbeFacts } from "../../scripts/video-core.mjs";

export const UPLOAD_CHUNK_BYTES = 8 * 1_048_576; // below the proxy's 15 MB body buffer
export const UPLOAD_TTL_MS = 24 * 3_600_000;
export const MAX_SOURCE_SEC = DEFAULT_VIDEO_MAX_SOURCE_SEC;

export type StoreOpts = {
  mediaRoot: string;
  bins: { ffmpeg: string; ffprobe: string };
  limits: {
    videoMaxBytes: number; audioMaxBytes: number; minFreeMb: number;
    /** Stored media per hotel (registered files + open uploads). Default 20 GB. */
    storageMaxBytes?: number;
    /** Open upload sessions per person / per hotel. Defaults 3 / 10. */
    openPerUser?: number; openPerOwner?: number;
    /** Longest accepted source, seconds. Defaults 900 (video) / 600 (music). */
    videoMaxSec?: number; audioMaxSec?: number;
  };
  now?: number;
};

/** The detected container fits the declared kind (an .m4a may carry a generic MP4 brand). */
function typeFor(head: Uint8Array, kind: "video" | "audio") {
  const t = detectMediaType(head);
  if (!t) return null;
  if (t.kind === kind) return t;
  if (kind === "audio" && t.mime === "video/mp4") return { kind: "audio" as const, mime: "audio/mp4", ext: "m4a" };
  return null;
}

const person = (a: Actor) => { if (a.kind !== "staff" || !(Number(a.id) > 0)) throw new AssetError("ACTOR_NOT_PERSON"); };

// One ffmpeg / ffprobe job at a time in this process (uploads); the render worker has its own single lease.
let chain: Promise<unknown> = Promise.resolve();
export function oneAtATime<T>(work: () => Promise<T>): Promise<T> {
  const run = chain.then(work, work);
  chain = run.catch(() => undefined);
  return run;
}

/** Start a chunked upload. Returns the token and the chunk size the client must use. */
export async function startUpload(q: Q, ownerId: string, actor: Actor, input: { kind: "video" | "audio"; title: string; size: number }, opts: StoreOpts) {
  person(actor);
  const now = opts.now ?? Date.now();
  const max = input.kind === "video" ? opts.limits.videoMaxBytes : opts.limits.audioMaxBytes;
  if (!(Number.isSafeInteger(input.size) && input.size > 64)) throw new AssetError("INVALID_FILE");
  if (input.size > max) throw new AssetError("FILE_TOO_LARGE", [String(Math.round(max / 1_048_576))]);
  mkdirSync(join(opts.mediaRoot, "uploads"), { recursive: true });
  if (!hasRoom(opts.mediaRoot, input.size * 2, opts.limits.minFreeMb)) throw new AssetError("DISK_FULL");
  await checkQuota(q, ownerId, actor, input.size, opts, now);
  const token = randomBytes(24).toString("base64url");
  const temp = `uploads/part-${token}.bin`;
  closeSync(openSync(mediaPath(opts.mediaRoot, temp), "w"));
  await q(`INSERT INTO video_upload_sessions(owner_id,token,kind,title,expected_bytes,received_bytes,temp_name,status,created_by,created_at,updated_at,expires_at) VALUES($1,$2,$3,$4,$5,0,$6,'open',$7,$8,$8,$9)`,
    [ownerId, token, input.kind, String(input.title ?? "").trim().slice(0, 200), input.size, temp, actor.id, now, now + UPLOAD_TTL_MS]);
  return { token, chunkBytes: UPLOAD_CHUNK_BYTES, received: 0 };
}

/**
 * Abuse / disk guard: at most N open upload sessions per person and per hotel, and the hotel's stored media
 * (registered video + music + renders, plus bytes reserved by open uploads) stays under the storage limit.
 */
async function checkQuota(q: Q, ownerId: string, actor: Actor, size: number, opts: StoreOpts, now: number) {
  const open = (await q(`SELECT COUNT(*)::int AS n, COUNT(*) FILTER (WHERE created_by=$3)::int AS mine, COALESCE(SUM(expected_bytes),0)::bigint AS reserved
    FROM video_upload_sessions WHERE owner_id=$1 AND status='open' AND expires_at>=$2`, [ownerId, now, actor.id])).rows[0] ?? {};
  if (Number(open.mine) >= (opts.limits.openPerUser ?? 3) || Number(open.n) >= (opts.limits.openPerOwner ?? 10)) throw new AssetError("TOO_MANY_UPLOADS");
  const stored = (await q(`SELECT COALESCE(SUM(byte_size),0)::bigint AS b FROM marketing_assets WHERE owner_id=$1 AND kind IN ('video','audio') AND status<>'WITHDRAWN'`, [ownerId])).rows[0];
  const max = opts.limits.storageMaxBytes ?? 20 * 1_073_741_824;
  if (Number(stored?.b ?? 0) + Number(open.reserved ?? 0) + size > max) throw new AssetError("STORAGE_FULL", [String(Math.round(max / 1_073_741_824))]);
}

async function session(q: Q, ownerId: string, actor: Actor, token: string, now: number) {
  const s = (await q(`SELECT * FROM video_upload_sessions WHERE owner_id=$1 AND token=$2`, [ownerId, String(token)])).rows[0];
  if (!s || Number(s.created_by) !== Number(actor.id)) throw new AssetError("NOT_FOUND");
  if (String(s.status) !== "open" || Number(s.expires_at) < now) throw new AssetError("UPLOAD_CLOSED");
  return s;
}

/**
 * One chunk at `offset`. offset = bytes received so far → appended; a chunk already received (offset + length ≤
 * received, a retry after a lost answer) → acknowledged unchanged; anything else → OFFSET_MISMATCH with the received
 * count, so the phone resumes from there. The first chunk must start with a video / audio magic number of the kind.
 */
export async function putChunk(q: Q, ownerId: string, actor: Actor, token: string, offset: number, bytes: Uint8Array, opts: StoreOpts) {
  person(actor);
  const now = opts.now ?? Date.now();
  const s = await session(q, ownerId, actor, token, now);
  const received = Number(s.received_bytes), expected = Number(s.expected_bytes);
  if (!bytes.length || bytes.length > UPLOAD_CHUNK_BYTES) throw new AssetError("INVALID_CHUNK");
  if (offset + bytes.length <= received) return { received, expected };
  if (offset !== received) throw new AssetError("OFFSET_MISMATCH", [String(received)]);
  if (received + bytes.length > expected) throw new AssetError("FILE_TOO_LARGE");
  // The disk may have filled since the session started (other uploads, renders): re-check before every write.
  if (!hasRoom(opts.mediaRoot, bytes.length * 2, opts.limits.minFreeMb)) throw new AssetError("DISK_FULL");
  if (offset === 0) {
    if (!typeFor(bytes.subarray(0, 64), String(s.kind) as "video" | "audio")) throw new AssetError("INVALID_FILE");
  }
  const fd = openSync(mediaPath(opts.mediaRoot, String(s.temp_name)), "r+");
  try { writeSync(fd, bytes, 0, bytes.length, offset); } finally { closeSync(fd); }
  const r = await q(`UPDATE video_upload_sessions SET received_bytes=$4,updated_at=$5 WHERE owner_id=$1 AND token=$2 AND received_bytes=$3 AND status='open' RETURNING received_bytes`, [ownerId, token, received, received + bytes.length, now]);
  if (!r.rows.length) throw new AssetError("OFFSET_MISMATCH", [String(received)]);
  return { received: received + bytes.length, expected };
}

async function sha256File(path: string): Promise<string> {
  const h = createHash("sha256");
  for await (const chunk of createReadStream(path)) h.update(chunk as Buffer);
  return h.digest("hex");
}

function head(path: string, n = 64): Uint8Array {
  const fd = openSync(path, "r");
  try { const b = Buffer.alloc(n); const k = readSync(fd, b, 0, n, 0); return new Uint8Array(b.subarray(0, k)); } finally { closeSync(fd); }
}

/**
 * Finish: complete file → type check, probe, metadata strip (+ verify), poster, register PENDING_RIGHTS. Any failure
 * removes the files and closes the session with the reason. Same file twice → ALREADY_REGISTERED.
 */
export async function finishUpload(q: Q, ownerId: string, actor: Actor, token: string, opts: StoreOpts): Promise<AssetView> {
  person(actor);
  const now = opts.now ?? Date.now();
  const s = await session(q, ownerId, actor, token, now);
  const temp = mediaPath(opts.mediaRoot, String(s.temp_name));
  const kind = String(s.kind) as "video" | "audio";
  const close = async (status: "done" | "failed", error: string | null, assetId: number | null) =>
    q(`UPDATE video_upload_sessions SET status=$3,error=$4,asset_id=$5,updated_at=$6 WHERE owner_id=$1 AND token=$2 AND status='open'`, [ownerId, token, status, error, assetId, now]);
  const cleanup: string[] = [temp];
  try {
    if (Number(s.received_bytes) !== Number(s.expected_bytes) || statSync(temp).size !== Number(s.expected_bytes)) throw new AssetError("UPLOAD_INCOMPLETE");
    const type = typeFor(head(temp), kind);
    if (!type) throw new AssetError("INVALID_FILE");
    const stored = await oneAtATime(async () => {
      // The demuxer is pinned to the detected container (an ID3-prefixed ffconcat "mp3" cannot become a playlist).
      const facts = await probeFile(opts.bins.ffprobe, temp, 60_000, type.ext);
      const problem = sourceProblem(facts, kind, { videoMaxSec: opts.limits.videoMaxSec ?? DEFAULT_VIDEO_MAX_SOURCE_SEC, audioMaxSec: opts.limits.audioMaxSec ?? DEFAULT_AUDIO_MAX_SOURCE_SEC });
      if (problem) throw new AssetError(problem);
      const clean = mediaPath(opts.mediaRoot, `uploads/clean-${token}.${type.ext}`);
      cleanup.push(clean);
      const st = await runProcess(opts.bins.ffmpeg, stripArgs(temp, clean, type.ext, kind), { timeoutMs: 10 * 60_000 });
      if (st.code !== 0) throw new AssetError("PROCESSING_FAILED");
      const after = await probeFile(opts.bins.ffprobe, clean, 60_000, type.ext);
      const sha = await sha256File(clean);
      let poster: string | null = null;
      if (kind === "video") {
        const p = mediaPath(opts.mediaRoot, `uploads/poster-${token}.jpg`);
        cleanup.push(p);
        const r = await runProcess(opts.bins.ffmpeg, posterArgs(clean, p, Math.min(1, (after.durationSec ?? 2) / 2), type.ext), { timeoutMs: 60_000 });
        if (r.code === 0 && existsSync(p)) poster = readFileSync(p).toString("base64");
      }
      return { facts: after, before: facts, sha, clean, ext: type.ext, mime: type.mime, poster, bytes: statSync(clean).size };
    });
    const rel = `uploads/${stored.sha}.${stored.ext}`;
    const finalPath = mediaPath(opts.mediaRoot, rel);
    const needsStrip = stored.facts.hasLocation === true;
    const metadata = JSON.stringify({ format: kind, probe: stored.facts, removedTags: stored.before.locationTags, stripReason: needsStrip ? "LOCATION_STILL_PRESENT" : null });
    const ins = await q(`INSERT INTO marketing_assets(owner_id,title,kind,origin,origin_ref,mime,byte_size,sha256,metadata_json,has_location,needs_location_strip,status,created_by,created_at,updated_at)
      VALUES($1,$2,$3,'upload',$4,$5,$6,$7,$8,$9,$10,'PENDING_RIGHTS',$11,$12,$12) ON CONFLICT (owner_id,origin,origin_ref) DO NOTHING RETURNING id`,
      [ownerId, String(s.title ?? "").slice(0, 200), kind, `sha256:${stored.sha}`, stored.mime, stored.bytes, stored.sha, metadata, stored.before.hasLocation, needsStrip, actor.id, now])
      // A database created before the video editor keeps the old kind CHECK ('image','video'): music needs the one-off
      // migration in docs/social-manager/VIDEO-REELS-EL.md — say so instead of failing with a generic error.
      .catch((e: { code?: string }) => { throw e?.code === "23514" && kind === "audio" ? new AssetError("AUDIO_NEEDS_MIGRATION") : e; });
    if (!ins.rows.length) {
      const existing = (await q(`SELECT id FROM marketing_assets WHERE owner_id=$1 AND origin='upload' AND origin_ref=$2`, [ownerId, `sha256:${stored.sha}`])).rows[0];
      throw new AssetError("ALREADY_REGISTERED", existing ? [String(existing.id)] : []);
    }
    const id = Number(ins.rows[0].id);
    if (!existsSync(finalPath)) renameSync(stored.clean, finalPath);
    await q(`INSERT INTO marketing_media_files(asset_id,owner_id,storage_path,poster_base64,probe_json,duration_ms,width,height,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [id, ownerId, rel, stored.poster, JSON.stringify(stored.facts), Math.round((stored.facts.durationSec ?? 0) * 1000), stored.facts.width, stored.facts.height, now]);
    await addVersion(q, ownerId, id, "registered", actor, now);
    await close("done", null, id);
    return (await getAsset(q, ownerId, id, now))!;
  } catch (e) {
    await close("failed", e instanceof AssetError ? e.code : "PROCESSING_FAILED", null).catch(() => undefined);
    throw e instanceof AssetError ? e : new AssetError("PROCESSING_FAILED");
  } finally {
    for (const f of cleanup) rmSync(f, { force: true });
  }
}

/** Sessions left open past their expiry: closed, partial files removed. */
export async function cleanupUploads(q: Q, ownerId: string, mediaRoot: string, now = Date.now()): Promise<number> {
  const rows = (await q(`UPDATE video_upload_sessions SET status='failed',error='EXPIRED',updated_at=$2 WHERE owner_id=$1 AND status='open' AND expires_at<$2 RETURNING temp_name`, [ownerId, now])).rows;
  for (const r of rows) { try { rmSync(mediaPath(mediaRoot, String(r.temp_name)), { force: true }); } catch { /* unsafe name: ignore */ } }
  // Stray partial files with no open session (crash between steps).
  try {
    const open = new Set((await q(`SELECT temp_name FROM video_upload_sessions WHERE owner_id=$1 AND status='open'`, [ownerId])).rows.map((r) => String(r.temp_name)));
    for (const f of readdirSync(join(mediaRoot, "uploads"))) if (/^(part|clean|poster)-/.test(f) && !open.has(`uploads/${f}`) && statSync(join(mediaRoot, "uploads", f)).mtimeMs < now - UPLOAD_TTL_MS) rmSync(join(mediaRoot, "uploads", f), { force: true });
  } catch { /* no folder yet */ }
  return rows.length;
}

/** Staff preview / download: the stored file of an asset (any status — staff only) or its poster. */
export async function staffMediaFile(q: Q, ownerId: string, assetId: number, mediaRoot: string): Promise<{ path: string; mime: string; poster: string | null } | null> {
  const r = (await q(`SELECT a.mime,m.storage_path,m.poster_base64 FROM marketing_assets a JOIN marketing_media_files m ON m.owner_id=a.owner_id AND m.asset_id=a.id WHERE a.owner_id=$1 AND a.id=$2`, [ownerId, assetId])).rows[0];
  if (!r) return null;
  try { return { path: mediaPath(mediaRoot, String(r.storage_path)), mime: String(r.mime || "application/octet-stream"), poster: r.poster_base64 ? String(r.poster_base64) : null }; } catch { return null; }
}

export type { ProbeFacts };
