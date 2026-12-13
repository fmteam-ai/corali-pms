// Social Manager — automatic subtitles: speech-to-text providers. Alias-free (tests import it).
//  • fake: deterministic, no network, no cost — the default for tests and for «δοκιμή» in the settings;
//  • openai: OpenAI audio transcription (model whisper-1: good Greek, segment timestamps with response_format
//    verbose_json; list price $0.006 per minute as of PRICE_AS_OF). Plain fetch + multipart, the host is configurable
//    (an exact host name, https only), every request has a timeout. The API key is never put in an error or a log line.
import { normalizeSegments, languageCode, type Segment } from "./transcribe-core.ts";

export const PROVIDERS = ["fake", "openai"] as const;
export type ProviderName = (typeof PROVIDERS)[number];
export const PRICE_AS_OF = "2026-12-01";
/** micro-USD per minute of audio (list prices; the provider's invoice is the source of truth). */
export const DEFAULT_PRICE_MICROS_PER_MIN: Record<ProviderName, number> = { fake: 0, openai: 6000 };
export const DEFAULT_MODEL: Record<ProviderName, string> = { fake: "fake-v1", openai: "whisper-1" };
export const DEFAULT_HOST = "api.openai.com";
export const OPENAI_MODELS = ["whisper-1"] as const;
/** The provider refuses uploads above 25 MB; we stay well under it (chunks are ~2-3 MB). */
export const MAX_UPLOAD_BYTES = 24 * 1024 * 1024;
export const DEFAULT_TIMEOUT_MS = 120_000;

export class ProviderError extends Error {
  code: string;
  /** HTTP status of the provider's answer; null = no answer (network error / timeout): the outcome is unknown. */
  httpStatus: number | null;
  constructor(code: string, httpStatus: number | null = null) { super(code); this.code = code; this.httpStatus = httpStatus; }
}

export type ChunkInput = { audio: Uint8Array; mime: string; filename: string; durationSec: number; language: "el" | "en" | "auto" };
export type ChunkResult = { segments: Segment[]; language: string };
export type TranscribeProvider = { name: ProviderName; model: string; transcribe(input: ChunkInput): Promise<ChunkResult> };

/** Deterministic fake: one cue every 2.5 s of the chunk, numbered, in the requested language (auto → Greek). */
export function fakeProvider(opts: { calls?: ChunkInput[]; failOnCall?: number; failCode?: string; failStatus?: number | null } = {}): TranscribeProvider {
  let n = 0;
  return {
    name: "fake", model: DEFAULT_MODEL.fake,
    async transcribe(input) {
      n += 1;
      opts.calls?.push(input);
      if (opts.failOnCall === n) throw new ProviderError(opts.failCode ?? "PROVIDER_HTTP_500", opts.failStatus === undefined ? 500 : opts.failStatus);
      const lang = input.language === "en" ? "en" : "el";
      const segs: Segment[] = [];
      for (let t = 0, i = 1; t < input.durationSec - 1e-6; t += 2.5, i++) segs.push({ start: t, end: Math.min(t + 2.5, input.durationSec), text: lang === "el" ? `Δοκιμαστικός υπότιτλος ${i}` : `Test subtitle ${i}` });
      return { segments: segs, language: lang };
    },
  };
}

/** An exact host name (no scheme, path, port or credentials). */
export function validHost(h: unknown): string | null {
  const s = String(h ?? "").trim().toLowerCase();
  return /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/.test(s) ? s : null;
}

type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

/** OpenAI audio transcription (POST https://<host>/v1/audio/transcriptions, multipart, verbose_json + segment timestamps). */
export function openAiProvider(cfg: { apiKey: string; host?: string; model?: string; timeoutMs?: number; fetchImpl?: FetchFn }): TranscribeProvider {
  const host = validHost(cfg.host ?? DEFAULT_HOST);
  const model = cfg.model || DEFAULT_MODEL.openai;
  const doFetch: FetchFn = cfg.fetchImpl ?? ((i, o) => fetch(i, o));
  return {
    name: "openai", model,
    async transcribe(input) {
      if (!host) throw new ProviderError("INVALID_HOST");
      if (!cfg.apiKey) throw new ProviderError("NO_KEY");
      if (input.audio.byteLength > MAX_UPLOAD_BYTES) throw new ProviderError("CHUNK_TOO_LARGE");
      const form = new FormData();
      form.append("file", new Blob([new Uint8Array(input.audio)], { type: input.mime }), input.filename);
      form.append("model", model);
      form.append("response_format", "verbose_json");
      form.append("timestamp_granularities[]", "segment");
      form.append("temperature", "0");
      if (input.language !== "auto") form.append("language", input.language);
      let res: Response;
      try {
        res = await doFetch(`https://${host}/v1/audio/transcriptions`, { method: "POST", headers: { authorization: `Bearer ${cfg.apiKey}` }, body: form, signal: AbortSignal.timeout(cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS), redirect: "error" });
      } catch (e) {
        throw new ProviderError((e as { name?: string })?.name === "TimeoutError" ? "PROVIDER_TIMEOUT" : "PROVIDER_UNREACHABLE", null);
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        const code = res.status === 401 || res.status === 403 ? "PROVIDER_AUTH" : res.status === 413 ? "CHUNK_TOO_LARGE" : res.status === 429 ? "PROVIDER_RATE_LIMIT" : `PROVIDER_HTTP_${res.status}`;
        throw new ProviderError(code, res.status);
      }
      let body: { language?: unknown; segments?: unknown; text?: unknown; duration?: unknown };
      try { body = await res.json(); } catch { throw new ProviderError("PROVIDER_BAD_RESPONSE", res.status); }
      const raw = Array.isArray(body?.segments) ? (body.segments as { start?: unknown; end?: unknown; text?: unknown }[]) : [];
      const segments = raw.length
        ? raw.map((s) => ({ start: Number(s.start), end: Number(s.end), text: String(s.text ?? "") }))
        : String(body?.text ?? "").trim() ? [{ start: 0, end: input.durationSec, text: String(body.text) }] : [];
      return { segments: normalizeSegments(segments), language: languageCode(body?.language ?? input.language) };
    },
  };
}
