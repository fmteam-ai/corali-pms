// Video & Reels — app-side wiring (alias imports allowed here; the cores stay alias-free for tests):
//  • the media folder (MARKETING_MEDIA_DIR, default ~/corali-marketing-media — outside the app folder, which upgrades swap);
//  • the ffmpeg / ffprobe binaries (ffmpeg-static / ffprobe-static, else FFMPEG_PATH / FFPROBE_PATH, else PATH);
//  • size limits (VIDEO_MAX_MB default 200, AUDIO_MAX_MB default 30, VIDEO_MIN_FREE_MB default 1024);
//  • streaming a stored file with HTTP Range (phones / Meta fetch videos in ranges).
import { createReadStream, statSync } from "node:fs";
import { Readable } from "node:stream";
import { db, withTransaction } from "@/lib/db";
import type { Q } from "@/lib/marketing/assets";
import type { StoreOpts } from "@/lib/marketing/video-store";
import { mediaDir, mediaLimits, resolveBinaries } from "../../scripts/video-core.mjs";

export const videoQ: Q = (sql, params) => db().query(sql, params) as Promise<{ rows: Record<string, unknown>[] }>;
export const videoTx = <T,>(work: (q: Q) => Promise<T>) => withTransaction((c) => work((sql, params) => c.query(sql, params) as Promise<{ rows: Record<string, unknown>[] }>));

let bins: Promise<{ ffmpeg: string; ffprobe: string }> | null = null;
export async function storeOpts(): Promise<StoreOpts> {
  bins ??= resolveBinaries(process.env);
  return { mediaRoot: mediaDir(process.env), bins: await bins, limits: mediaLimits(process.env) };
}
export const mediaRoot = () => mediaDir(process.env);

/** A stored file as a Response, with single-range support (206) and no caching. */
export function streamFile(request: Request, path: string, mime: string, extra: Record<string, string> = {}): Response {
  let size: number;
  try { size = statSync(path).size; } catch { return new Response("Not found", { status: 404 }); }
  const base = { "Content-Type": mime, "Accept-Ranges": "bytes", "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff", ...extra };
  const m = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get("range") ?? "");
  if (m && (m[1] || m[2])) {
    let start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
    let end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
    if (!m[1]) { start = Math.max(0, size - Number(m[2])); end = size - 1; }
    if (start >= size || start > end) return new Response(null, { status: 416, headers: { ...base, "Content-Range": `bytes */${size}` } });
    const body = Readable.toWeb(createReadStream(path, { start, end })) as ReadableStream;
    return new Response(body, { status: 206, headers: { ...base, "Content-Length": String(end - start + 1), "Content-Range": `bytes ${start}-${end}/${size}` } });
  }
  return new Response(Readable.toWeb(createReadStream(path)) as ReadableStream, { headers: { ...base, "Content-Length": String(size) } });
}
