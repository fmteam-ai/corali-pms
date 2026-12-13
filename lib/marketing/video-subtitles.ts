// Video & Reels — the ONE place the video editor talks to the speech-transcription module
// (lib/marketing/transcribe.ts / transcribe-core.ts: settings, privacy gate, AI-gateway caps, cache — OFF by default).
// Uploaded videos are not in marketing_assets.data_base64: their bytes live in MARKETING_MEDIA_DIR, so this adapter
// always passes `loadMedia` = read the stored file (marketing_media_files.storage_path, safe path only). Tests can
// replace the module functions with setTranscriber() or pass TranscribeDeps (fake provider / audio tools).
import { readFile } from "node:fs/promises";
import { transcribeAsset, type TranscribeDeps } from "./transcribe.ts";
import { segmentsToSrt, shiftSegments, wrapSegments } from "./transcribe-core.ts";
import { mediaDir, mediaPath } from "../../scripts/video-core.mjs";

export type Segment = { start: number; end: number; text: string };
export type TranscribeResult = { status: "ok"; segments: Segment[]; language: string } | { status: "disabled" | "failed"; reason: string };
type Q = (sql: string, params: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
type Language = "el" | "en" | "auto";
type Modules = {
  transcribeAsset?: (q: Q, ownerId: string, assetId: number, o: { language?: Language }, deps?: TranscribeDeps) => Promise<TranscribeResult>;
  segmentsToSrt?: (segs: Segment[]) => string;
  wrapSegments?: (segs: Segment[], o: { maxChars: number; maxLines: number }) => Segment[];
};
export type VideoTranscribeOpts = { mediaRoot?: string; deps?: TranscribeDeps };

const real: Required<Modules> = { transcribeAsset, segmentsToSrt: (s) => segmentsToSrt(s), wrapSegments: (s, o) => wrapSegments(s, o) };
let injected: Modules | null = null;

/** Tests inject replacements for the module functions; null restores the real module. */
export function setTranscriber(m: Modules | null): void { injected = m; }
const mod = (): Modules => (injected ? { ...injected } : real);

/** loadMedia for transcribeAsset: the stored video file of an asset (null when it has none). */
export function storedMediaLoader(mediaRoot: string): NonNullable<TranscribeDeps["loadMedia"]> {
  return async (q, ownerId, assetId) => {
    const r = (await q(`SELECT storage_path FROM marketing_media_files WHERE owner_id=$1 AND asset_id=$2`, [ownerId, assetId])).rows[0];
    if (!r?.storage_path) return null;
    try { return new Uint8Array(await readFile(mediaPath(mediaRoot, String(r.storage_path)))); } catch { return null; }
  };
}

/** Automatic subtitles for a video asset (original timeline). Never throws: module missing → disabled; error → failed. */
export async function transcribeVideo(q: Q, ownerId: string, assetId: number, language: Language = "auto", opts: VideoTranscribeOpts = {}): Promise<TranscribeResult> {
  const m = mod();
  if (!m.transcribeAsset) return { status: "disabled", reason: "TRANSCRIPTION_NOT_INSTALLED" };
  try {
    const deps: TranscribeDeps = { ...opts.deps, loadMedia: opts.deps?.loadMedia ?? storedMediaLoader(opts.mediaRoot ?? mediaDir(process.env)) };
    const r = await m.transcribeAsset(q, ownerId, assetId, { language }, deps);
    if (r.status !== "ok") return { status: r.status, reason: r.reason };
    const segments = (Array.isArray(r.segments) ? r.segments : []).map((g) => ({ start: Number(g.start), end: Number(g.end), text: String(g.text ?? "").trim() }))
      .filter((g) => Number.isFinite(g.start) && Number.isFinite(g.end) && g.end > g.start && g.text);
    return { status: "ok", segments, language: String(r.language ?? language) };
  } catch (e) {
    return { status: "failed", reason: e instanceof Error ? e.message.slice(0, 200) : "FAILED" };
  }
}

/** One trimmed clip: the module's shiftSegments (kept range on the original timeline), then the speed. */
export function trimClipSegments(segs: Segment[], clipIn: number, clipOut: number, speed = 1): Segment[] {
  const k = speed > 0 ? speed : 1;
  return shiftSegments(segs, clipIn, clipOut).map((s) => ({ start: Math.round((s.start / k) * 1000) / 1000, end: Math.round((s.end / k) * 1000) / 1000, text: s.text }));
}

export async function toSrt(segs: Segment[]): Promise<string> {
  const m = mod();
  return (m.segmentsToSrt ?? real.segmentsToSrt)(segs);
}

export async function wrap(segs: Segment[], o: { maxChars: number; maxLines: number }): Promise<Segment[]> {
  const m = mod();
  return (m.wrapSegments ?? real.wrapSegments)(segs, o);
}
