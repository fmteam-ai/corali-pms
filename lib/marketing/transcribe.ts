// Social Manager — automatic subtitles (speech-to-text) bound to the database. Alias-free (tests run it on PGlite with
// the fake provider and fake audio tools; no network). Owner decision: a paid service (~0.01 €/min), OFF until the
// owner enables it and enters the API key in Marketing → Ρυθμίσεις → «Αυτόματοι υπότιτλοι».
//
// transcribeAsset — gate order (each gate fails closed, nothing is sent before all pass):
//   1. settings enabled            → disabled NOT_ENABLED
//   2. API key stored (encrypted)  → disabled NO_KEY   (undecryptable → disabled KEY_UNREADABLE)
//   3. feature cap 'marketing_transcribe' > 0 (no row = 0) → disabled CAP_ZERO
//   4. kill switch 'all' (or a 'transcribe' channel row) not engaged → disabled KILL_SWITCH
//   5. asset usable now (S2: APPROVED by a person, licence valid, location removed) → failed ASSET_NOT_USABLE:<reason>
//   6. asset is hotel-owned content (privacy, below) → failed NOT_HOTEL_OWNED; must be a video → failed NOT_VIDEO
//   7. cache: same asset version + file + language → ok from cache, nothing paid
//   8. media + ffmpeg (FFMPEG_MISSING), duration ≤ MAX_DURATION_SEC (TOO_LONG)
//   9. reservation of the worst case in the AI gateway (per-owner lock; monthly cap and feature cap) → disabled
//      AI_BUDGET_EXCEEDED / AI_FEATURE_BUDGET_EXCEEDED
//  10. provider per chunk → stitched timestamps
//  11. settle: the measured cost (billed seconds × price) is recorded in ai_usage (feature 'marketing_transcribe')
//  12. cache the result.
//
// Privacy: audio goes to the provider only for hotel-owned content: an S2 asset registered by staff (not a guest /
// creator UGC file, origin_ref «ugc:…»), rights confirmed by a person, and when people are pictured a consent
// reference is recorded (the consent must cover voice — docs/social-manager/TRANSCRIPTION-EL.md).
// The API key is decrypted only in memory for the provider call; it is never returned, logged or stored in a result.
import { aiSpend, poolTx, reserve, settle, type Reservation, type Tx } from "../../scripts/ai-gateway-core.mjs";
import { decryptField, encryptField } from "../security/encryption.ts";
import { assetUnusableReason } from "./assets-core.ts";
import { isKilled, listKillSwitches } from "./studio.ts";
import { AudioError, ffmpegAudioTools, type AudioTools } from "./transcribe-audio.ts";
import { costForChunks, eurCentsOf, MAX_DURATION_SEC, DEFAULT_CHUNK_SEC, normalizeSegments, planChunks, stitchChunks, type Segment } from "./transcribe-core.ts";
import {
  DEFAULT_HOST, DEFAULT_MODEL, DEFAULT_PRICE_MICROS_PER_MIN, OPENAI_MODELS, PROVIDERS, ProviderError, fakeProvider, openAiProvider, validHost,
  type ProviderName, type TranscribeProvider,
} from "./transcribe-provider.ts";

export type Q = (sql: string, params: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
export const TRANSCRIBE_FEATURE = "marketing_transcribe";
export type TranscribeLanguage = "el" | "en" | "auto";
export type TranscribeResult =
  | { status: "ok"; segments: Segment[]; language: string; cached?: boolean; costMicros?: number; durationSec?: number }
  | { status: "disabled" | "failed"; reason: string };

export type TranscribeDeps = {
  /** Provider override (tests). Default: from the owner's settings (fake / openai). */
  provider?: TranscribeProvider;
  /** ffmpeg tools override (tests). Default: the real ffmpeg. */
  audio?: AudioTools;
  /** Media bytes of the asset. Default: marketing_assets.data_base64. */
  loadMedia?: (q: Q, ownerId: string, assetId: number) => Promise<Uint8Array | null>;
  /** Transaction runner for the gateway reservation (per-owner lock). Default: the app's pg pool when present. */
  tx?: Tx;
  /** Secret for the encrypted key. Default: PMS_DOCUMENT_KEY. */
  secret?: string;
  now?: () => number;
  chunkSec?: number;
};

// ───────────────────────────── settings ─────────────────────────────

export type TranscribeSettings = {
  enabled: boolean; provider: ProviderName; model: string; endpointHost: string; keyConfigured: boolean; priceMicrosPerMin: number;
  /** Feature cap in USD cents (the AI gateway's ai_feature_budget); 0 = disabled. */
  capCents: number; updatedAt: number | null;
};
export const DEFAULT_TRANSCRIBE_SETTINGS: TranscribeSettings = { enabled: false, provider: "fake", model: DEFAULT_MODEL.fake, endpointHost: DEFAULT_HOST, keyConfigured: false, priceMicrosPerMin: DEFAULT_PRICE_MICROS_PER_MIN.fake, capCents: 0, updatedAt: null };

const providerOf = (v: unknown): ProviderName => ((PROVIDERS as readonly string[]).includes(String(v)) ? (String(v) as ProviderName) : "fake");

async function settingsRow(q: Q, ownerId: string) {
  return (await q(`SELECT enabled,provider,model,endpoint_host,key_encrypted,price_micros_per_min,updated_at FROM marketing_transcribe_settings WHERE owner_id=$1`, [ownerId])).rows[0] ?? null;
}
async function capCentsOf(q: Q, ownerId: string): Promise<number> {
  const r = (await q(`SELECT monthly_cap_cents FROM ai_feature_budget WHERE owner_id=$1 AND feature=$2`, [ownerId, TRANSCRIBE_FEATURE])).rows[0];
  const n = Number(r?.monthly_cap_cents ?? 0);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

/** The settings as the browser may see them: the key only as «configured» (never the value, never the ciphertext). */
export async function loadTranscribeSettings(q: Q, ownerId: string): Promise<TranscribeSettings> {
  const [r, capCents] = await Promise.all([settingsRow(q, ownerId), capCentsOf(q, ownerId)]);
  if (!r) return { ...DEFAULT_TRANSCRIBE_SETTINGS, capCents };
  const provider = providerOf(r.provider);
  return {
    enabled: r.enabled === true, provider, model: String(r.model || DEFAULT_MODEL[provider]), endpointHost: String(r.endpoint_host || DEFAULT_HOST),
    keyConfigured: Boolean(r.key_encrypted), priceMicrosPerMin: Number(r.price_micros_per_min ?? DEFAULT_PRICE_MICROS_PER_MIN[provider]), capCents,
    updatedAt: r.updated_at === null || r.updated_at === undefined ? null : Number(r.updated_at),
  };
}

export class TranscribeSettingsError extends Error {
  code: string;
  constructor(code: string) { super(code); this.code = code; }
}
export type TranscribeSettingsInput = {
  enabled?: boolean; provider?: ProviderName; model?: string; endpointHost?: string; priceMicrosPerMin?: number;
  /** A new key (stored encrypted). Empty / missing = keep the stored one. */
  apiKey?: string; clearKey?: boolean;
  /** Feature cap in USD cents; 0 = disabled. */
  capCents?: number;
};

/** Owner saves the settings (the route checks marketing.spend). Enabling needs a key and a cap > 0 (fail closed). */
/** Provider hosts a stored key may follow without being typed again. */
export const TRANSCRIBE_ALLOWED_HOSTS = Object.freeze([DEFAULT_HOST]);

export async function saveTranscribeSettings(q: Q, ownerId: string, actorId: number, x: TranscribeSettingsInput, secret: string, now = Date.now()): Promise<TranscribeSettings> {
  const cur = await loadTranscribeSettings(q, ownerId);
  const provider = x.provider === undefined ? cur.provider : providerOf(x.provider);
  const model = x.model !== undefined ? String(x.model).trim() : provider !== cur.provider ? DEFAULT_MODEL[provider] : cur.model;
  if (provider === "openai" && !(OPENAI_MODELS as readonly string[]).includes(model)) throw new TranscribeSettingsError("INVALID_MODEL");
  const host = x.endpointHost === undefined ? cur.endpointHost : validHost(x.endpointHost);
  if (!host) throw new TranscribeSettingsError("INVALID_HOST");
  const price = x.priceMicrosPerMin === undefined ? (provider !== cur.provider ? DEFAULT_PRICE_MICROS_PER_MIN[provider] : cur.priceMicrosPerMin) : Math.trunc(Number(x.priceMicrosPerMin));
  if (!Number.isSafeInteger(price) || price < 0 || price > 1_000_000) throw new TranscribeSettingsError("INVALID_PRICE");
  // A real provider is never priced at 0: the cap would not limit anything.
  if (provider !== "fake" && price <= 0) throw new TranscribeSettingsError("INVALID_PRICE");
  const newKey = typeof x.apiKey === "string" && x.apiKey.trim() ? x.apiKey.trim() : null;
  if (newKey && (newKey.length > 400 || /\s/.test(newKey))) throw new TranscribeSettingsError("INVALID_KEY");
  if (newKey && !secret) throw new TranscribeSettingsError("NO_ENCRYPTION_KEY");
  // The stored key belongs to the provider + host it was entered for. Changing either drops it (a saved Bearer key can
  // never be redirected to another server), and a host outside the allowlist is accepted only together with a key
  // typed again in the same save.
  const destinationChanged = host !== cur.endpointHost || provider !== cur.provider;
  if (host !== cur.endpointHost && !(TRANSCRIBE_ALLOWED_HOSTS as readonly string[]).includes(host) && !newKey) throw new TranscribeSettingsError("KEY_REENTRY_REQUIRED");
  const keyEncrypted = x.clearKey ? null : newKey ? encryptField(newKey, secret) : destinationChanged ? null : undefined;
  const capCents = x.capCents === undefined ? cur.capCents : Math.trunc(Number(x.capCents));
  if (!Number.isSafeInteger(capCents) || capCents < 0 || capCents > 1_000_000) throw new TranscribeSettingsError("INVALID_CAP");
  // A key dropped by a destination change also switches the feature off unless the save asks to keep it on (→ KEY_REQUIRED).
  const enabled = x.enabled === undefined ? (destinationChanged && !newKey ? false : cur.enabled) : x.enabled === true;
  const keyAfter = keyEncrypted === undefined ? cur.keyConfigured : keyEncrypted !== null;
  if (enabled && !keyAfter) throw new TranscribeSettingsError("KEY_REQUIRED");
  if (enabled && capCents <= 0) throw new TranscribeSettingsError("CAP_REQUIRED");
  const keep = keyEncrypted === undefined;
  await q(`INSERT INTO marketing_transcribe_settings(owner_id,enabled,provider,model,endpoint_host,key_encrypted,price_micros_per_min,updated_by,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
    ON CONFLICT(owner_id) DO UPDATE SET enabled=EXCLUDED.enabled,provider=EXCLUDED.provider,model=EXCLUDED.model,endpoint_host=EXCLUDED.endpoint_host,
      key_encrypted=CASE WHEN $10 THEN marketing_transcribe_settings.key_encrypted ELSE EXCLUDED.key_encrypted END,
      price_micros_per_min=EXCLUDED.price_micros_per_min,updated_by=EXCLUDED.updated_by,updated_at=EXCLUDED.updated_at`,
  [ownerId, enabled, provider, model, host, keep ? null : keyEncrypted, price, actorId, now, keep]);
  // The cap is the AI gateway's own feature cap (enforced under the per-owner lock at every reservation).
  if (capCents !== cur.capCents) {
    await q(`INSERT INTO ai_feature_budget(owner_id,feature,monthly_cap_cents,updated_by,updated_at) VALUES($1,$2,$3,$4,$5)
      ON CONFLICT(owner_id,feature) DO UPDATE SET monthly_cap_cents=EXCLUDED.monthly_cap_cents,updated_by=EXCLUDED.updated_by,updated_at=EXCLUDED.updated_at`, [ownerId, TRANSCRIBE_FEATURE, capCents, actorId, now]);
  }
  return loadTranscribeSettings(q, ownerId);
}

// ───────────────────────────── gates ─────────────────────────────

type AssetRow = { id: number; kind: string; origin: string; originRef: string; status: string; version: number; sha256: string; licenceExpiresAt: number | null; needsLocationStrip: boolean; confirmedBy: number | null; peoplePictured: string; consentRef: string };
async function assetRow(q: Q, ownerId: string, id: number): Promise<AssetRow | null> {
  const r = (await q(`SELECT id,kind,origin,origin_ref,status,version,sha256,licence_expires_at,needs_location_strip,confirmed_by,people_pictured,consent_ref FROM marketing_assets WHERE owner_id=$1 AND id=$2`, [ownerId, id])).rows[0];
  if (!r) return null;
  return {
    id: Number(r.id), kind: String(r.kind), origin: String(r.origin), originRef: String(r.origin_ref ?? ""), status: String(r.status), version: Number(r.version ?? 1), sha256: String(r.sha256 ?? ""),
    licenceExpiresAt: r.licence_expires_at === null || r.licence_expires_at === undefined ? null : Number(r.licence_expires_at), needsLocationStrip: r.needs_location_strip !== false,
    confirmedBy: r.confirmed_by === null || r.confirmed_by === undefined ? null : Number(r.confirmed_by), peoplePictured: String(r.people_pictured ?? "unknown"), consentRef: String(r.consent_ref ?? ""),
  };
}

/** Privacy gate: may this asset's audio be sent to an outside provider? null = yes, else the reason. */
export function hotelOwnedProblem(a: Pick<AssetRow, "origin" | "originRef" | "peoplePictured" | "consentRef">): string | null {
  if (a.origin !== "upload" && a.origin !== "room_photo") return "NOT_HOTEL_OWNED";
  if (/^ugc:/i.test(a.originRef)) return "NOT_HOTEL_OWNED"; // a guest's / creator's file: their voice is not ours to send
  if (a.peoplePictured === "unknown") return "PEOPLE_UNKNOWN";
  if (a.peoplePictured === "yes" && !a.consentRef.trim()) return "CONSENT_REQUIRED";
  return null;
}

type Ready = { settings: TranscribeSettings; key: string; asset: AssetRow };
async function gates(q: Q, ownerId: string, assetId: number, secret: string, now: number): Promise<{ ok: true; ready: Ready } | { ok: false; result: TranscribeResult }> {
  const no = (status: "disabled" | "failed", reason: string) => ({ ok: false as const, result: { status, reason } });
  const r = await settingsRow(q, ownerId);
  if (!r || r.enabled !== true) return no("disabled", "NOT_ENABLED");
  if (!r.key_encrypted) return no("disabled", "NO_KEY");
  let key = "";
  try { key = decryptField(String(r.key_encrypted), secret); } catch { return no("disabled", "KEY_UNREADABLE"); }
  if (!key) return no("disabled", "NO_KEY");
  const settings = await loadTranscribeSettings(q, ownerId);
  if (settings.capCents <= 0) return no("disabled", "CAP_ZERO");
  if (isKilled(await listKillSwitches(q, ownerId), "transcribe")) return no("disabled", "KILL_SWITCH");
  const asset = await assetRow(q, ownerId, assetId);
  if (!asset) return no("failed", "ASSET_NOT_FOUND");
  const unusable = assetUnusableReason(asset, now);
  if (unusable) return no("failed", `ASSET_NOT_USABLE:${unusable}`);
  const priv = hotelOwnedProblem(asset);
  if (priv) return no("failed", priv);
  if (asset.kind !== "video") return no("failed", "NOT_VIDEO");
  return { ok: true, ready: { settings, key, asset } };
}

const defaultLoadMedia = async (q: Q, ownerId: string, assetId: number) => {
  const r = (await q(`SELECT data_base64 FROM marketing_assets WHERE owner_id=$1 AND id=$2`, [ownerId, assetId])).rows[0];
  return r?.data_base64 ? Uint8Array.from(Buffer.from(String(r.data_base64), "base64")) : null;
};
/** The app's pg pool (created by lib/db.ts) gives the gateway its real per-owner lock; otherwise one-statement mode. */
function defaultTx(q: Q): Tx {
  const pool = (globalThis as { coraliPool?: Parameters<typeof poolTx>[0] }).coraliPool;
  return pool ? poolTx(pool) : (<T,>(fn: (x: Q) => Promise<T>) => fn(q)) as Tx;
}
const secretOf = (d: TranscribeDeps) => d.secret ?? String(process.env.PMS_DOCUMENT_KEY ?? "");
const langOf = (v: unknown): TranscribeLanguage => (v === "el" || v === "en" ? v : "auto");

function providerFor(ready: Ready, deps: TranscribeDeps): TranscribeProvider {
  if (deps.provider) return deps.provider;
  if (ready.settings.provider === "openai") return openAiProvider({ apiKey: ready.key, host: ready.settings.endpointHost, model: ready.settings.model });
  return fakeProvider();
}

async function cached(q: Q, ownerId: string, a: AssetRow, lang: TranscribeLanguage) {
  const r = (await q(`SELECT language,segments_json,cost_micros,duration_sec FROM marketing_transcripts WHERE owner_id=$1 AND asset_id=$2 AND asset_version=$3 AND media_sha256=$4 AND language_requested=$5`,
    [ownerId, a.id, a.version, a.sha256, lang])).rows[0];
  if (!r) return null;
  try { return { segments: normalizeSegments(JSON.parse(String(r.segments_json))), language: String(r.language), durationSec: Number(r.duration_sec) }; } catch { return null; }
}

// ───────────────────────────── transcription ─────────────────────────────

/**
 * Transcribe a video asset's speech into timed segments (for the subtitle editor). Never throws for an expected
 * condition: returns { status: "disabled" | "failed", reason } instead. See the gate order at the top of this file.
 */
export async function transcribeAsset(q: Q, ownerId: string, assetId: number, opts: { language?: TranscribeLanguage } = {}, deps: TranscribeDeps = {}): Promise<TranscribeResult> {
  const now = deps.now ?? Date.now;
  const lang = langOf(opts?.language);
  const id = Math.trunc(Number(assetId));
  if (!(id > 0)) return { status: "failed", reason: "INVALID_ASSET" };
  const g = await gates(q, ownerId, id, secretOf(deps), now());
  if (!g.ok) return g.result;
  const { ready } = g;
  const hit = await cached(q, ownerId, ready.asset, lang);
  if (hit) return { status: "ok", segments: hit.segments, language: hit.language, cached: true, costMicros: 0, durationSec: hit.durationSec };

  const audio = deps.audio ?? ffmpegAudioTools();
  try {
    const media = await (deps.loadMedia ?? defaultLoadMedia)(q, ownerId, id);
    if (!media || !media.byteLength) return { status: "failed", reason: "MEDIA_MISSING" };
    let duration: number;
    try { duration = await audio.probe(media); } catch (e) { return { status: "failed", reason: e instanceof AudioError ? e.code : "FFMPEG_FAILED" }; }
    if (duration > MAX_DURATION_SEC) return { status: "failed", reason: "TOO_LONG" };
    const plan = planChunks(duration, deps.chunkSec ?? DEFAULT_CHUNK_SEC);
    if (!plan.length) return { status: "failed", reason: "NO_DURATION" };
    const provider = providerFor(ready, deps);
    const price = provider.name === "fake" ? 0 : ready.settings.priceMicrosPerMin;
    const model = `${provider.name}:${provider.model}`;
    const tx = deps.tx ?? defaultTx(q);

    // Worst case: every chunk billed (per started second) — reserved under the per-owner lock, with both caps checked.
    let reservation: Reservation;
    try { reservation = await reserve(tx, ownerId, TRANSCRIBE_FEATURE, { model, maxTokens: 0, bytes: 0, amountMicros: costForChunks(plan, price) }, now()); }
    catch (e) {
      const m = e instanceof Error ? e.message : "";
      if (/^AI_(FEATURE_)?BUDGET_EXCEEDED$/.test(m)) return { status: "disabled", reason: m };
      console.error("transcribe: reservation failed");
      return { status: "failed", reason: "RESERVATION_FAILED" };
    }

    const parts: { offsetSec: number; lenSec: number; segments: Segment[] }[] = [];
    const done: { len: number }[] = [];
    let language = lang === "auto" ? "" : lang;
    let failure: ProviderError | AudioError | null = null;
    for (const c of plan) {
      try {
        const chunk = await audio.extract(media, c.start, c.len);
        const r = await provider.transcribe({ ...chunk, durationSec: c.len, language: lang });
        parts.push({ offsetSec: c.start, lenSec: c.len, segments: r.segments });
        done.push(c);
        if (!language && r.language) language = r.language;
      } catch (e) {
        failure = e instanceof ProviderError || e instanceof AudioError ? e : new ProviderError("PROVIDER_FAILED", null);
        break;
      }
    }
    // Settle: what was billed is recorded. A chunk whose outcome is unknown (no answer: timeout / network) keeps the
    // whole reservation counting (it may have been billed); a refused chunk is not billed by the provider.
    const unknownOutcome = failure instanceof ProviderError && failure.httpStatus === null && failure.code !== "NO_KEY" && failure.code !== "INVALID_HOST" && failure.code !== "CHUNK_TOO_LARGE";
    const measured = costForChunks(done, price);
    const refusedFirst = failure instanceof ProviderError && failure.httpStatus !== null && done.length === 0;
    const attempt = unknownOutcome ? { model, usage: null, httpStatus: null, status: "error" as const }
      : refusedFirst ? { model, usage: null, httpStatus: (failure as ProviderError).httpStatus, status: "error" as const }
      : { model, usage: null, httpStatus: failure ? null : 200, status: "ok" as const, costMicros: measured };
    await settle(tx, ownerId, TRANSCRIBE_FEATURE, reservation, attempt, now())
      .catch(() => console.error("transcribe: settle failed"));
    if (failure) {
      console.error("transcribe: provider/audio failure", failure.code);
      return { status: "failed", reason: failure.code };
    }
    const segments = stitchChunks(parts);
    const finalLang = language || "und";
    await q(`INSERT INTO marketing_transcripts(owner_id,asset_id,asset_version,media_sha256,language_requested,language,provider,model,duration_sec,chunks,cost_micros,segments_json,created_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT (owner_id,asset_id,asset_version,media_sha256,language_requested) DO NOTHING`,
    [ownerId, id, ready.asset.version, ready.asset.sha256, lang, finalLang, provider.name, provider.model, Math.round(duration * 1000) / 1000, plan.length, measured, JSON.stringify(segments), now()]);
    return { status: "ok", segments, language: finalLang, cached: false, costMicros: measured, durationSec: duration };
  } finally {
    await audio.close().catch(() => {});
  }
}

// ───────────────────────────── estimate ─────────────────────────────

export type TranscribeEstimate = {
  assetId: number; durationSec: number | null; chunks: number; costMicros: number; costEurCents: number | null; priceMicrosPerMin: number;
  provider: ProviderName; model: string; cached: boolean; blocked: { status: "disabled" | "failed"; reason: string } | null;
  /** This month's measured + held spend of the feature and its cap (USD cents), for «what is left». */
  feature: { spentMicros: number; capCents: number };
};

/** Estimated cost before running (shown in the editor). Calls ffmpeg locally for the duration; never the provider. */
export async function estimateTranscription(q: Q, ownerId: string, assetId: number, opts: { language?: TranscribeLanguage } = {}, deps: TranscribeDeps = {}): Promise<TranscribeEstimate> {
  const now = deps.now ?? Date.now;
  const id = Math.trunc(Number(assetId));
  const lang = langOf(opts?.language);
  const settings = await loadTranscribeSettings(q, ownerId);
  const price = settings.provider === "fake" ? 0 : settings.priceMicrosPerMin;
  const [g, spend, feat] = await Promise.all([
    gates(q, ownerId, id, secretOf(deps), now()),
    aiSpend(q, ownerId, now()),
    q(`SELECT COALESCE(sum(cost_micros),0)::bigint AS m FROM ai_usage WHERE owner_id=$1 AND feature=$2 AND created_at>=$3`, [ownerId, TRANSCRIBE_FEATURE, monthStartOf(now())]),
  ]);
  const base = { assetId: id, priceMicrosPerMin: price, provider: settings.provider, model: settings.model, feature: { spentMicros: Number(feat.rows[0]?.m ?? 0), capCents: settings.capCents } };
  const hit = g.ok ? await cached(q, ownerId, g.ready.asset, lang) : null;
  if (hit) return { ...base, durationSec: hit.durationSec, chunks: 0, costMicros: 0, costEurCents: 0, cached: true, blocked: null };
  let durationSec: number | null = null;
  let blocked = g.ok ? null : (g.result as { status: "disabled" | "failed"; reason: string });
  // The duration is read locally (ffmpeg) only for an asset that passed the gates (nothing is read for a refused one).
  if (g.ok) {
    const audio = deps.audio ?? ffmpegAudioTools();
    try {
      const media = await (deps.loadMedia ?? defaultLoadMedia)(q, ownerId, id);
      if (!media || !media.byteLength) blocked = { status: "failed", reason: "MEDIA_MISSING" };
      else durationSec = await audio.probe(media);
      if (durationSec !== null && durationSec > MAX_DURATION_SEC) blocked = { status: "failed", reason: "TOO_LONG" };
    } catch (e) { blocked = { status: "failed", reason: e instanceof AudioError ? e.code : "FFMPEG_FAILED" }; }
    finally { await audio.close().catch(() => {}); }
  }
  const plan = durationSec === null ? [] : planChunks(durationSec, deps.chunkSec ?? DEFAULT_CHUNK_SEC);
  const costMicros = costForChunks(plan, price);
  return { ...base, durationSec, chunks: plan.length, costMicros, costEurCents: eurCentsOf(costMicros, spend.eurPerUsd), cached: false, blocked };
}

const monthStartOf = (now: number) => { const d = new Date(now); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1); };
