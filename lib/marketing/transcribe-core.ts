// Social Manager — automatic subtitles: pure helpers (no I/O, alias-free, imported by tests and by the video editor).
//  • SRT / WebVTT writing and SRT reading (round trip);
//  • line wrapping for subtitles (Greek counted by characters, never by bytes), long cues split in time;
//  • re-timing after a trim (drop what was cut, clip what straddles the cut);
//  • chunk planning and stitching of chunked transcription (each chunk's timestamps moved by its offset);
//  • per-minute cost arithmetic (integer micro-USD, as the AI gateway counts) and ffmpeg «Duration:» parsing.
// Times are seconds (float) on the asset's original timeline unless stated otherwise.

export type Segment = { start: number; end: number; text: string };

const finite = (v: unknown, d = 0) => (typeof v === "number" && Number.isFinite(v) ? v : d);
const round3 = (n: number) => Math.round(n * 1000) / 1000;
/** Characters as a reader sees them (code points, so «ά» is one, never two bytes). */
const chars = (s: string) => Array.from(s);

/** Clean, sorted, non-negative segments with end > start and trimmed text; empty text is dropped. */
export function normalizeSegments(segs: readonly Segment[]): Segment[] {
  return (Array.isArray(segs) ? segs : [])
    .map((s) => ({ start: Math.max(0, finite(s?.start)), end: Math.max(0, finite(s?.end)), text: String(s?.text ?? "").replace(/\r\n?/g, "\n").split("\n").map((l) => l.trim().replace(/\s+/g, " ")).filter(Boolean).join("\n") }))
    .filter((s) => s.text && s.end > s.start)
    .map((s) => ({ start: round3(s.start), end: round3(s.end), text: s.text }))
    .sort((a, b) => a.start - b.start || a.end - b.end);
}

function clock(sec: number, sep: "," | ".") {
  const ms = Math.max(0, Math.round(finite(sec) * 1000));
  const h = Math.floor(ms / 3_600_000), m = Math.floor((ms % 3_600_000) / 60_000), s = Math.floor((ms % 60_000) / 1000), f = ms % 1000;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}${sep}${String(f).padStart(3, "0")}`;
}
export const srtTime = (sec: number) => clock(sec, ",");
export const vttTime = (sec: number) => clock(sec, ".");

/** SubRip text: numbered cues, «HH:MM:SS,mmm --> HH:MM:SS,mmm», one blank line between cues, trailing newline. */
export function segmentsToSrt(segs: readonly Segment[]): string {
  const n = normalizeSegments(segs);
  return n.map((s, i) => `${i + 1}\n${srtTime(s.start)} --> ${srtTime(s.end)}\n${s.text}\n`).join("\n");
}

/** WebVTT text («WEBVTT» header; «-->» lines with dots). A cue text never contains «-->» (replaced by «→»). */
export function segmentsToVtt(segs: readonly Segment[]): string {
  const n = normalizeSegments(segs);
  return `WEBVTT\n\n${n.map((s) => `${vttTime(s.start)} --> ${vttTime(s.end)}\n${s.text.replace(/-->/g, "→")}\n`).join("\n")}`;
}

const TIME = /(\d{1,3}):(\d{1,2}):(\d{1,2})(?:[,.](\d{1,3}))?/;
function parseClock(t: string): number | null {
  const m = TIME.exec(t);
  if (!m) return null;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + (m[4] ? Number(m[4].padEnd(3, "0")) / 1000 : 0);
}

/** Reads SRT (also tolerates a BOM, CRLF, missing cue numbers and «.» milliseconds). Unreadable blocks are skipped. */
export function parseSrt(text: string): Segment[] {
  const blocks = String(text ?? "").replace(/^﻿/, "").replace(/\r\n?/g, "\n").split(/\n[ \t]*\n+/);
  const out: Segment[] = [];
  for (const b of blocks) {
    const lines = b.split("\n");
    const at = lines.findIndex((l) => l.includes("-->"));
    if (at < 0) continue;
    const [a, z] = lines[at].split("-->");
    const start = parseClock(a), end = parseClock(z ?? "");
    if (start === null || end === null) continue;
    const body = lines.slice(at + 1).join("\n").trim();
    if (body) out.push({ start, end, text: body });
  }
  return normalizeSegments(out);
}

/** Word wrap one text to lines of at most `maxChars` characters; a word longer than a line is cut. */
export function wrapText(text: string, maxChars: number): string[] {
  const max = Math.max(1, Math.trunc(maxChars) || 1);
  const words = String(text ?? "").replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
  const lines: string[] = [];
  let cur: string[] = [];
  const curLen = () => (cur.length ? chars(cur.join(" ")).length : 0);
  for (const w0 of words) {
    let w = chars(w0);
    while (w.length > max) { // a very long word: flush, then cut it
      if (cur.length) { lines.push(cur.join(" ")); cur = []; }
      lines.push(w.slice(0, max).join(""));
      w = w.slice(max);
    }
    if (!w.length) continue;
    const word = w.join("");
    if (cur.length && curLen() + 1 + w.length > max) { lines.push(cur.join(" ")); cur = []; }
    cur.push(word);
  }
  if (cur.length) lines.push(cur.join(" "));
  return lines;
}

/**
 * Subtitle layout: every cue's text wrapped to `maxChars` per line; a cue that needs more than `maxLines` lines is split
 * into consecutive cues, its time shared in proportion to the characters each part holds.
 */
export function wrapSegments(segs: readonly Segment[], opts: { maxChars: number; maxLines: number }): Segment[] {
  const maxLines = Math.max(1, Math.trunc(opts?.maxLines) || 1);
  const out: Segment[] = [];
  for (const s of normalizeSegments(segs)) {
    const lines = wrapText(s.text.replace(/\n/g, " "), opts?.maxChars);
    const groups: string[][] = [];
    for (let i = 0; i < lines.length; i += maxLines) groups.push(lines.slice(i, i + maxLines));
    const weights = groups.map((g) => Math.max(1, chars(g.join("")).length));
    const total = weights.reduce((a, b) => a + b, 0);
    let t = s.start;
    groups.forEach((g, i) => {
      const end = i === groups.length - 1 ? s.end : t + ((s.end - s.start) * weights[i]) / total;
      out.push({ start: round3(t), end: round3(end), text: g.join("\n") });
      t = end;
    });
  }
  return out.filter((s) => s.end > s.start);
}

/** Shortest cue kept after a trim (a sliver left by the cut is not worth showing). */
export const MIN_CUE_SEC = 0.05;

/**
 * Re-time after a trim. `trimStartSec` and `trimEndSec` are the kept range ON THE ORIGINAL timeline (as ffmpeg -ss / -to):
 * the clip now starts at trimStartSec and ends at trimEndSec (≤ 0, NaN or Infinity = not trimmed at the end).
 * Cues wholly outside are dropped; cues across a cut are clipped to it; everything moves back by trimStartSec.
 */
export function shiftSegments(segs: readonly Segment[], trimStartSec: number, trimEndSec: number): Segment[] {
  const a = Math.max(0, finite(trimStartSec));
  const z = Number.isFinite(trimEndSec) && trimEndSec > 0 ? trimEndSec : Number.POSITIVE_INFINITY;
  if (!(z > a)) return [];
  return normalizeSegments(segs)
    .filter((s) => s.end > a && s.start < z)
    .map((s) => ({ start: round3(Math.max(s.start, a) - a), end: round3(Math.min(s.end, z) - a), text: s.text }))
    .filter((s) => s.end - s.start >= MIN_CUE_SEC);
}

// ───────────────────────────── chunking ─────────────────────────────

/** Default chunk: 10 minutes of mono 16 kHz audio (~2 MB as Opus, ~2.4 MB as 32 kbit/s MP3) — far under 25 MB uploads. */
export const DEFAULT_CHUNK_SEC = 600;
/** Longest video transcribed (social clips are short; anything longer is refused before any cost). */
export const MAX_DURATION_SEC = 30 * 60;

/** Consecutive [start, start+len) windows covering `durationSec`. */
export function planChunks(durationSec: number, chunkSec = DEFAULT_CHUNK_SEC): { start: number; len: number }[] {
  const d = Math.max(0, finite(durationSec));
  const c = Math.max(1, finite(chunkSec, DEFAULT_CHUNK_SEC));
  const out: { start: number; len: number }[] = [];
  for (let s = 0; s < d - 1e-6; s += c) out.push({ start: round3(s), len: round3(Math.min(c, d - s)) });
  return out;
}

/**
 * Stitch chunk results: each chunk's (chunk-relative) times move by its offset, are clipped to the chunk's own window,
 * and an overlap with the previous cue is removed (the later cue starts where the earlier one ends).
 */
export function stitchChunks(chunks: readonly { offsetSec: number; lenSec?: number; segments: readonly Segment[] }[]): Segment[] {
  const all: Segment[] = [];
  for (const c of chunks) {
    const off = Math.max(0, finite(c.offsetSec));
    const lim = c.lenSec !== undefined && Number.isFinite(c.lenSec) && c.lenSec > 0 ? off + c.lenSec : Number.POSITIVE_INFINITY;
    for (const s of normalizeSegments(c.segments)) all.push({ start: s.start + off, end: Math.min(s.end + off, lim), text: s.text });
  }
  const sorted = normalizeSegments(all);
  const out: Segment[] = [];
  for (const s of sorted) {
    const prev = out[out.length - 1];
    const start = prev && s.start < prev.end ? prev.end : s.start;
    if (s.end - start >= MIN_CUE_SEC) out.push({ start: round3(start), end: round3(s.end), text: s.text });
  }
  return out;
}

// ───────────────────────────── cost ─────────────────────────────

/** Cost of `seconds` of audio at `microsPerMinute` (micro-USD per minute), billed per started second, rounded up. */
export function costForSeconds(seconds: number, microsPerMinute: number): number {
  const s = Math.ceil(Math.max(0, finite(seconds)) - 1e-9);
  return Math.ceil((s * Math.max(0, Math.trunc(finite(microsPerMinute)))) / 60);
}

/** Cost of a chunked run: each chunk billed on its own (a provider rounds per request). */
export const costForChunks = (chunks: readonly { len: number }[], microsPerMinute: number) => chunks.reduce((n, c) => n + costForSeconds(c.len, microsPerMinute), 0);

/** micro-USD → € cents with the owner's own rate (€ per $), or null when no rate is set. */
export const eurCentsOf = (micros: number, eurPerUsd: number | null) => (eurPerUsd && eurPerUsd > 0 ? Math.ceil((micros / 10_000) * eurPerUsd) : null);

// ───────────────────────────── misc ─────────────────────────────

/** ffmpeg prints «Duration: 00:01:23.45» on stderr for `ffmpeg -i <file>`; null when absent / «N/A». */
export function parseFfmpegDuration(stderr: string): number | null {
  const m = /Duration:\s*(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/.exec(String(stderr ?? ""));
  if (!m) return null;
  const d = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  return Number.isFinite(d) ? d : null;
}

const LANG_NAMES: Record<string, string> = { greek: "el", english: "en", el: "el", en: "en", ell: "el", eng: "en" };
/** Provider language («greek», «el», «English») → ISO 639-1 where known, else the lower-case value. */
export const languageCode = (v: unknown) => { const s = String(v ?? "").trim().toLowerCase(); return LANG_NAMES[s] ?? (s || "und"); };
