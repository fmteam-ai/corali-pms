// Video & Reels — the ONE place that talks to the speech-transcription module (built separately:
// lib/marketing/transcribe.ts and lib/marketing/transcribe-core.ts). Interface:
//   transcribeAsset(q, ownerId, assetId, { language?: "el" | "en" | "auto" })
//     → { status: "ok", segments: { start, end, text }[], language } | { status: "disabled" | "failed", reason }
//   segmentsToSrt(segs): string;  wrapSegments(segs, { maxChars, maxLines }): segs
// The module is loaded lazily so this branch builds and tests without it; when it is not installed, transcription
// reports «disabled» and SRT / wrapping use the small fallbacks of scripts/video-core.mjs. Tests inject a stub with
// setTranscriber(). MERGE NOTE: once transcribe.ts / transcribe-core.ts are in the tree, replace loadModules() below by
//   import { transcribeAsset } from "@/lib/marketing/transcribe";
//   import { segmentsToSrt, wrapSegments } from "@/lib/marketing/transcribe-core";
// (static imports, so the bundler includes them) and keep the exported functions' signatures.
import { basicSrt, basicWrap } from "../../scripts/video-core.mjs";

export type Segment = { start: number; end: number; text: string };
export type TranscribeResult = { status: "ok"; segments: Segment[]; language: string } | { status: "disabled" | "failed"; reason: string };
type Q = (sql: string, params: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
type Modules = {
  transcribeAsset?: (q: Q, ownerId: string, assetId: number, o: { language?: "el" | "en" | "auto" }) => Promise<TranscribeResult>;
  segmentsToSrt?: (segs: Segment[]) => string;
  wrapSegments?: (segs: Segment[], o: { maxChars: number; maxLines: number }) => Segment[];
};

let injected: Modules | null = null;
let loaded: Promise<Modules> | null = null;

/** Tests (and the merger, if needed) inject the module functions; null restores lazy loading. */
export function setTranscriber(m: Modules | null): void { injected = m; loaded = null; }

async function loadModules(): Promise<Modules> {
  if (injected) return injected;
  loaded ??= (async () => {
    const out: Modules = {};
    // Variable specifiers: resolved at run time only (absent module → fallback, never a build error).
    const spec = ["./transcribe.ts", "./transcribe-core.ts"];
    try { const m = await import(/* webpackIgnore: true */ new URL(spec[0], import.meta.url).href); out.transcribeAsset = m.transcribeAsset; } catch { /* not installed */ }
    try { const m = await import(/* webpackIgnore: true */ new URL(spec[1], import.meta.url).href); out.segmentsToSrt = m.segmentsToSrt; out.wrapSegments = m.wrapSegments; } catch { /* not installed */ }
    return out;
  })();
  return loaded;
}

/** Automatic subtitles for a video asset. Never throws: missing module → disabled; any error → failed. */
export async function transcribeVideo(q: Q, ownerId: string, assetId: number, language: "el" | "en" | "auto" = "auto"): Promise<TranscribeResult> {
  const m = await loadModules();
  if (!m.transcribeAsset) return { status: "disabled", reason: "TRANSCRIPTION_NOT_INSTALLED" };
  try {
    const r = await m.transcribeAsset(q, ownerId, assetId, { language });
    if (r.status !== "ok") return r;
    const segments = (Array.isArray(r.segments) ? r.segments : []).map((g) => ({ start: Number(g.start), end: Number(g.end), text: String(g.text ?? "").trim() }))
      .filter((g) => Number.isFinite(g.start) && Number.isFinite(g.end) && g.end > g.start && g.text);
    return { status: "ok", segments, language: String(r.language ?? language) };
  } catch (e) {
    return { status: "failed", reason: e instanceof Error ? e.message.slice(0, 200) : "FAILED" };
  }
}

export async function toSrt(segs: Segment[]): Promise<string> {
  const m = await loadModules();
  return (m.segmentsToSrt ?? basicSrt)(segs);
}

export async function wrap(segs: Segment[], o: { maxChars: number; maxLines: number }): Promise<Segment[]> {
  const m = await loadModules();
  return (m.wrapSegments ?? basicWrap)(segs, o);
}
