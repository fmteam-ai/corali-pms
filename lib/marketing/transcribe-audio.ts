// Social Manager — automatic subtitles: audio extraction with ffmpeg. Alias-free.
// Only the sound leaves the server (never the picture): mono, 16 kHz, Opus in Ogg (fallback MP3 32 kbit/s), cut into
// chunks under the provider's upload limit. ffmpeg is resolved from the `ffmpeg-static` package when installed, else
// FFMPEG_PATH, else PATH; it is spawned with an argument array (never a shell). Temporary files live in a private
// directory removed after each run.
import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { parseFfmpegDuration } from "./transcribe-core.ts";
import { detectMediaType, mediaInputArgs } from "../../scripts/video-core.mjs";

export class AudioError extends Error {
  code: string;
  constructor(code: string) { super(code); this.code = code; }
}

export type AudioChunk = { audio: Uint8Array; mime: string; filename: string };
/** What transcribeAsset needs from ffmpeg (injected in tests). */
export type AudioTools = {
  /** Media duration in seconds (throws AudioError FFMPEG_MISSING / NO_DURATION). */
  probe(media: Uint8Array): Promise<number>;
  /** The audio of [start, start+len) of the media, mono 16 kHz. */
  extract(media: Uint8Array, start: number, len: number): Promise<AudioChunk>;
  /** Release temporary files. */
  close(): Promise<void>;
};

const executable = (p: string) => { try { accessSync(p, constants.X_OK); return true; } catch { return false; } };

/** ffmpeg binary: ffmpeg-static → FFMPEG_PATH → PATH. null when none is found. */
export function resolveFfmpeg(env: Record<string, string | undefined> = process.env): string | null {
  try {
    const pkg = "ffmpeg-static"; // a variable: the bundler must not try to resolve an optional package
    const p = createRequire(import.meta.url)(pkg) as unknown;
    const path = typeof p === "string" ? p : (p as { default?: unknown })?.default;
    if (typeof path === "string" && executable(path)) return path;
  } catch { /* not installed */ }
  const fromEnv = String(env.FFMPEG_PATH ?? "").trim();
  if (fromEnv && isAbsolute(fromEnv) && executable(fromEnv)) return fromEnv;
  for (const dir of String(env.PATH ?? "").split(delimiter).filter(Boolean)) {
    for (const name of process.platform === "win32" ? ["ffmpeg.exe"] : ["ffmpeg"]) {
      const p = join(dir, name);
      if (executable(p)) return p;
    }
  }
  return null;
}

/** Runs ffmpeg with an argument array; resolves with the exit code and the (capped) stderr. */
export function runFfmpeg(bin: string, args: string[], timeoutMs = 120_000): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { shell: false, stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    let err = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stderr.on("data", (d: Buffer) => { if (err.length < 64_000) err += d.toString("utf8"); });
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, stderr: err }); });
  });
}

const sec = (n: number) => (Math.max(0, n)).toFixed(3);

/** Audio tools on the real ffmpeg (one temporary directory per run). Throws AudioError("FFMPEG_MISSING") when absent. */
export function ffmpegAudioTools(opts: { bin?: string | null; timeoutMs?: number } = {}): AudioTools {
  const bin = opts.bin === undefined ? resolveFfmpeg() : opts.bin;
  let dir: string | null = null;
  let input: string | null = null;
  let n = 0;
  // The input demuxer is pinned to the container the bytes really are (magic number), files only, media formats only:
  // a "media" file that is in truth an ffconcat / HLS playlist can never make ffmpeg read other files.
  let pinned: string[] = [];
  const ensureInput = async (media: Uint8Array) => {
    if (!bin) throw new AudioError("FFMPEG_MISSING");
    const type = detectMediaType(media.subarray(0, 64));
    if (!type) throw new AudioError("NOT_MEDIA");
    pinned = mediaInputArgs(type.ext);
    if (!dir) dir = await mkdtemp(join(tmpdir(), "corali-stt-"));
    if (!input) { input = join(dir, "input.media"); await writeFile(input, media, { mode: 0o600 }); }
    return input;
  };
  return {
    async probe(media) {
      const inp = await ensureInput(media);
      let r: { code: number | null; stderr: string };
      try { r = await runFfmpeg(bin!, ["-hide_banner", "-nostdin", ...pinned, "-i", inp], opts.timeoutMs ?? 60_000); } catch { throw new AudioError("FFMPEG_MISSING"); }
      if (!/Stream #\d+:\d+.*Audio:/.test(r.stderr)) throw new AudioError(parseFfmpegDuration(r.stderr) === null ? "NOT_MEDIA" : "NO_AUDIO");
      const d = parseFfmpegDuration(r.stderr);
      if (d === null || !(d > 0)) throw new AudioError("NO_DURATION");
      return d;
    },
    async extract(media, start, len) {
      const inp = await ensureInput(media);
      n += 1;
      const base = ["-hide_banner", "-nostdin", "-y", "-ss", sec(start), "-t", sec(len), ...pinned, "-i", inp, "-vn", "-sn", "-dn", "-map_metadata", "-1", "-ac", "1", "-ar", "16000"];
      const ogg = join(dir!, `chunk-${n}.ogg`);
      let r = await runFfmpeg(bin!, [...base, "-c:a", "libopus", "-b:a", "24k", ogg], opts.timeoutMs ?? 300_000).catch(() => ({ code: -1, stderr: "" }));
      if (r.code === 0) return { audio: new Uint8Array(await readFile(ogg)), mime: "audio/ogg", filename: `chunk-${n}.ogg` };
      const mp3 = join(dir!, `chunk-${n}.mp3`);
      r = await runFfmpeg(bin!, [...base, "-c:a", "libmp3lame", "-b:a", "32k", mp3], opts.timeoutMs ?? 300_000).catch(() => ({ code: -1, stderr: "" }));
      if (r.code === 0) return { audio: new Uint8Array(await readFile(mp3)), mime: "audio/mpeg", filename: `chunk-${n}.mp3` };
      throw new AudioError("AUDIO_EXTRACT_FAILED");
    },
    async close() {
      if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
      dir = null; input = null;
    },
  };
}
