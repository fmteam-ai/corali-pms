// Social Manager — automatic subtitles (speech-to-text): pure SRT / VTT / wrapping / trim / chunk helpers, and
// transcribeAsset on the real schema (PGlite) with the FAKE provider and fake audio tools — no network, ever.
// Gate order (disabled, no key, cap 0, kill switch, unusable / not hotel-owned → no provider call), caching per asset
// version, chunk stitching, cost recorded through the AI gateway, the key never in answers / logs, and permissions.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import {
  costForChunks, costForSeconds, languageCode, normalizeSegments, parseFfmpegDuration, parseSrt, planChunks, segmentsToSrt, segmentsToVtt, shiftSegments, stitchChunks,
  wrapSegments, wrapText, type Segment,
} from "../lib/marketing/transcribe-core.ts";
import { fakeProvider, openAiProvider, ProviderError, validHost, type ChunkInput } from "../lib/marketing/transcribe-provider.ts";
import { AudioError, ffmpegAudioTools, resolveFfmpeg, runFfmpeg, type AudioTools } from "../lib/marketing/transcribe-audio.ts";
import { estimateTranscription, hotelOwnedProblem, loadTranscribeSettings, saveTranscribeSettings, transcribeAsset, TRANSCRIBE_FEATURE, type Q } from "../lib/marketing/transcribe.ts";
import { can } from "../lib/security/permissions.ts";

const SECRET = "test-document-key-0123456789";
const KEY = "sk-test-SECRET-abcdef0123456789";
const NOW = Date.UTC(2027, 4, 10, 12);

// ───────────────────────────── pure helpers ─────────────────────────────

test("SRT and VTT: exact format, and SRT round trip (Greek, multi-line, CRLF, BOM, dot milliseconds)", () => {
  const segs: Segment[] = [{ start: 0, end: 2.5, text: "Καλώς ήρθατε στο Corali" }, { start: 2.5, end: 65.123, text: "Θέα στη θάλασσα\nκαι πρωινό" }, { start: 3661.001, end: 3662, text: "τέλος" }];
  const srt = segmentsToSrt(segs);
  assert.equal(srt.split("\n\n")[0], "1\n00:00:00,000 --> 00:00:02,500\nΚαλώς ήρθατε στο Corali");
  assert.match(srt, /3\n01:01:01,001 --> 01:01:02,000\nτέλος\n$/);
  assert.deepEqual(parseSrt(srt), segs);
  const vtt = segmentsToVtt(segs);
  assert.ok(vtt.startsWith("WEBVTT\n\n00:00:00.000 --> 00:00:02.500\nΚαλώς"));
  assert.match(vtt, /00:00:02\.500 --> 00:01:05\.123\nΘέα στη θάλασσα\nκαι πρωινό/);
  const messy = "﻿1\r\n00:00:01.5 --> 00:00:03,25\r\nΓεια σας\r\n\r\n\r\n00:00:04,000 --> 00:00:05,000\r\nχωρίς αριθμό\r\n\r\ngarbage\r\n";
  assert.deepEqual(parseSrt(messy), [{ start: 1.5, end: 3.25, text: "Γεια σας" }, { start: 4, end: 5, text: "χωρίς αριθμό" }]);
  assert.equal(segmentsToSrt([{ start: 1, end: 1, text: "x" }, { start: 2, end: 3, text: "   " }]), "", "empty / zero-length cues are dropped");
});

test("wrapping counts Greek characters (not bytes); long cues split in time by characters", () => {
  const line = "Το Corali βρίσκεται δίπλα στη θάλασσα με υπέροχη θέα";
  for (const l of wrapText(line, 20)) assert.ok(Array.from(l).length <= 20, l);
  assert.deepEqual(wrapText("Καλημέρα σας", 20), ["Καλημέρα σας"], "12 Greek letters fit 20 chars even though they are 23 bytes");
  assert.deepEqual(wrapText("αβγδεζηθικλμ", 5), ["αβγδε", "ζηθικ", "λμ"], "an over-long word is cut");
  const out = wrapSegments([{ start: 0, end: 10, text: `${line} και πισίνα για όλους` }], { maxChars: 20, maxLines: 2 });
  assert.ok(out.length >= 2);
  assert.equal(out[0].start, 0);
  assert.equal(out[out.length - 1].end, 10);
  for (let i = 1; i < out.length; i++) assert.equal(out[i].start, out[i - 1].end, "consecutive, no gap");
  for (const s of out) { const ls = s.text.split("\n"); assert.ok(ls.length <= 2); for (const l of ls) assert.ok(Array.from(l).length <= 20); }
  assert.deepEqual(wrapSegments([{ start: 1, end: 2, text: "σύντομο" }], { maxChars: 42, maxLines: 2 }), [{ start: 1, end: 2, text: "σύντομο" }]);
});

test("shiftSegments after a trim: drops what was cut, clips straddling cues, moves back to 0", () => {
  const segs: Segment[] = [{ start: 0, end: 2, text: "a" }, { start: 2, end: 5, text: "b" }, { start: 5, end: 8, text: "c" }, { start: 8, end: 10, text: "d" }, { start: 10, end: 12, text: "e" }];
  assert.deepEqual(shiftSegments(segs, 3, 9), [{ start: 0, end: 2, text: "b" }, { start: 2, end: 5, text: "c" }, { start: 5, end: 6, text: "d" }]);
  assert.deepEqual(shiftSegments(segs, 9.5, 0), [{ start: 0, end: 0.5, text: "d" }, { start: 0.5, end: 2.5, text: "e" }], "end 0 = no end trim");
  assert.deepEqual(shiftSegments(segs, 0, Number.POSITIVE_INFINITY), segs);
  assert.deepEqual(shiftSegments(segs, 4.99, 5.01), [], "slivers under 50 ms are dropped");
  assert.deepEqual(shiftSegments(segs, 6, 4), [], "empty range");
});

test("chunks: plan covers the duration; stitching moves timestamps by the offset and removes overlaps", () => {
  assert.deepEqual(planChunks(1250, 600), [{ start: 0, len: 600 }, { start: 600, len: 600 }, { start: 1200, len: 50 }]);
  assert.deepEqual(planChunks(0, 600), []);
  const s = stitchChunks([
    { offsetSec: 0, lenSec: 10, segments: [{ start: 0, end: 4, text: "α" }, { start: 8, end: 11, text: "β (past the chunk end)" }] },
    { offsetSec: 10, lenSec: 10, segments: [{ start: 0, end: 3, text: "γ" }] },
  ]);
  assert.deepEqual(s, [{ start: 0, end: 4, text: "α" }, { start: 8, end: 10, text: "β (past the chunk end)" }, { start: 10, end: 13, text: "γ" }]);
});

test("cost arithmetic (integer micro-USD, per started second), ffmpeg duration parsing, language codes, hosts", () => {
  assert.equal(costForSeconds(60, 6000), 6000);
  assert.equal(costForSeconds(0.2, 6000), 100, "a started second is billed");
  assert.equal(costForChunks([{ len: 600 }, { len: 30.5 }], 6000), 60000 + 3100);
  assert.equal(parseFfmpegDuration("  Duration: 00:01:23.45, start: 0.000000, bitrate: 128 kb/s"), 83.45);
  assert.equal(parseFfmpegDuration("Duration: N/A"), null);
  assert.equal(languageCode("greek"), "el");
  assert.equal(languageCode("English"), "en");
  assert.equal(validHost("api.openai.com"), "api.openai.com");
  for (const bad of ["https://api.openai.com", "api.openai.com/v1", "localhost", "a b.com", "evil.com:8443", "user@x.com"]) assert.equal(validHost(bad), null, bad);
  assert.deepEqual(normalizeSegments([{ start: 3, end: 4, text: " b " }, { start: 1, end: 2, text: "a\r\n  c" }]), [{ start: 1, end: 2, text: "a\nc" }, { start: 3, end: 4, text: "b" }]);
});

// ───────────────────────────── provider (no network: injected fetch) ─────────────────────────────

test("OpenAI adapter: multipart request to the configured host, verbose_json segments; errors carry no key", async () => {
  const seen: { url: string; init: RequestInit }[] = [];
  const ok = openAiProvider({ apiKey: KEY, host: "stt.example.org", fetchImpl: async (url, init) => {
    seen.push({ url, init: init! });
    return new Response(JSON.stringify({ language: "greek", duration: 5, segments: [{ start: 0, end: 2, text: " Γεια " }, { start: 2, end: 5, text: "σας" }] }), { headers: { "content-type": "application/json" } });
  } });
  const r = await ok.transcribe({ audio: new Uint8Array([1, 2, 3]), mime: "audio/ogg", filename: "c.ogg", durationSec: 5, language: "el" });
  assert.deepEqual(r, { language: "el", segments: [{ start: 0, end: 2, text: "Γεια" }, { start: 2, end: 5, text: "σας" }] });
  assert.equal(seen[0].url, "https://stt.example.org/v1/audio/transcriptions");
  assert.equal((seen[0].init.headers as Record<string, string>).authorization, `Bearer ${KEY}`);
  const form = seen[0].init.body as FormData;
  assert.equal(form.get("model"), "whisper-1");
  assert.equal(form.get("response_format"), "verbose_json");
  assert.equal(form.get("language"), "el");
  assert.ok(seen[0].init.signal, "every request has a timeout");
  for (const [status, code] of [[401, "PROVIDER_AUTH"], [413, "CHUNK_TOO_LARGE"], [429, "PROVIDER_RATE_LIMIT"], [500, "PROVIDER_HTTP_500"]] as const) {
    const p = openAiProvider({ apiKey: KEY, fetchImpl: async () => new Response(`{"error":"bad key ${KEY}"}`, { status }) });
    await assert.rejects(p.transcribe({ audio: new Uint8Array([1]), mime: "audio/ogg", filename: "c.ogg", durationSec: 1, language: "auto" }), (e: unknown) => {
      assert.ok(e instanceof ProviderError); assert.equal(e.code, code); assert.equal(e.httpStatus, status); assert.ok(!String(e.message).includes(KEY)); return true;
    });
  }
  const down = openAiProvider({ apiKey: KEY, fetchImpl: async () => { throw new TypeError("fetch failed"); } });
  await assert.rejects(down.transcribe({ audio: new Uint8Array([1]), mime: "audio/ogg", filename: "c.ogg", durationSec: 1, language: "auto" }), (e: unknown) => e instanceof ProviderError && e.httpStatus === null && e.code === "PROVIDER_UNREACHABLE");
  const auto = openAiProvider({ apiKey: KEY, fetchImpl: async (_u, init) => { assert.equal((init!.body as FormData).get("language"), null, "auto → no language field"); return Response.json({ text: "hi", language: "english" }); } });
  assert.deepEqual(await auto.transcribe({ audio: new Uint8Array([1]), mime: "audio/ogg", filename: "c.ogg", durationSec: 3, language: "auto" }), { language: "en", segments: [{ start: 0, end: 3, text: "hi" }] });
});

test("ffmpeg resolution: FFMPEG_PATH / PATH; missing → FFMPEG_MISSING (args array, never a shell)", async () => {
  const none = ffmpegAudioTools({ bin: null });
  await assert.rejects(none.probe(new Uint8Array([1])), (e: unknown) => e instanceof AudioError && e.code === "FFMPEG_MISSING");
  assert.equal(resolveFfmpeg({ PATH: "/nonexistent-dir", FFMPEG_PATH: "relative/ffmpeg" }), resolveFfmpeg({ PATH: "" }) /* only ffmpeg-static could be found */);
  const src = readFileSync("lib/marketing/transcribe-audio.ts", "utf8");
  assert.match(src, /spawn\(bin, args, \{ shell: false/);
  assert.doesNotMatch(src, /exec\(|execSync|shell: true/);
});

const FFMPEG = resolveFfmpeg();
test("real ffmpeg (skipped when absent): probe + chunk extraction of a generated tone", { skip: !FFMPEG }, async () => {
  const { mkdtempSync, readFileSync: rf, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "stt-test-"));
  try {
    const out = join(dir, "tone.mp4");
    const r = await runFfmpeg(FFMPEG!, ["-hide_banner", "-nostdin", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=3", "-f", "lavfi", "-i", "color=c=black:s=64x64:d=3", "-shortest", "-c:v", "libx264", "-c:a", "aac", out]);
    if (r.code !== 0) return; // this ffmpeg build cannot make the fixture; nothing to check
    const tools = ffmpegAudioTools({ bin: FFMPEG });
    const media = new Uint8Array(rf(out));
    const d = await tools.probe(media);
    assert.ok(d > 2.8 && d < 3.3, String(d));
    const c = await tools.extract(media, 1, 1.5);
    assert.ok(c.audio.byteLength > 100 && c.audio.byteLength < 100_000);
    assert.match(c.mime, /^audio\/(ogg|mpeg)$/);
    await tools.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ───────────────────────────── database (PGlite, fake provider) ─────────────────────────────

let shared: Promise<{ d: PGlite; q: Q }> | null = null;
function schema() {
  shared ??= (async () => {
    const d = new PGlite();
    await d.exec(readFileSync("server/postgres-schema.sql", "utf8"));
    const q: Q = async (sql, p) => ({ rows: (await d.query(sql, p)).rows as Record<string, unknown>[] });
    return { d, q };
  })();
  return shared;
}
let ownerN = 0;
const newOwner = () => `owner-stt-${++ownerN}`;

async function addVideo(q: Q, owner: string, over: Record<string, unknown> = {}) {
  const v = { kind: "video", origin: "upload", origin_ref: `sha256:${owner}-${Math.random()}`, status: "APPROVED", people_pictured: "no", consent_ref: "", licence_expires_at: null, data_base64: Buffer.from("fake-video-bytes").toString("base64"), sha256: "abc", ...over };
  const approved = v.status === "APPROVED" || v.status === "EXPIRED";
  const r = await q(`INSERT INTO marketing_assets(owner_id,title,kind,origin,origin_ref,mime,byte_size,sha256,data_base64,needs_location_strip,creator,source,licence,licence_expires_at,people_pictured,consent_ref,status,confirmed_by,confirmed_at,created_at,updated_at)
    VALUES($1,'clip',$2,$3,$4,'video/mp4',16,$5,$6,false,'Corali','own','own',$7,$8,$9,$10,$11,$12,$13,$13) RETURNING id`,
  [owner, v.kind, v.origin, v.origin_ref, v.sha256, v.data_base64, v.licence_expires_at, v.people_pictured, v.consent_ref, v.status, approved ? 1 : null, approved ? NOW : null, NOW]);
  return Number(r.rows[0].id);
}

/** Fake ffmpeg: the duration is given; extraction returns marker bytes and counts calls. */
function fakeAudio(durationSec: number, log: string[] = []): AudioTools {
  return {
    async probe() { log.push("probe"); return durationSec; },
    async extract(_m, start, len) { log.push(`extract:${start}:${len}`); return { audio: new Uint8Array([7, 7, 7]), mime: "audio/ogg", filename: "c.ogg" }; },
    async close() { log.push("close"); },
  };
}
const spy = (over: Parameters<typeof fakeProvider>[0] = {}) => { const calls: ChunkInput[] = []; return { calls, p: fakeProvider({ calls, ...over }) }; };

/** A fully enabled owner: openai settings with a key, a cap, and (by default) a price of 6000 µ$/min. */
async function enable(q: Q, owner: string, over: Parameters<typeof saveTranscribeSettings>[3] = {}) {
  return saveTranscribeSettings(q, owner, 1, { provider: "openai", apiKey: KEY, capCents: 500, enabled: true, ...over }, SECRET, NOW);
}
// The fake provider prices at 0; to test real cost recording a provider named «openai» (fake behaviour) is used.
const pricedFake = (calls: ChunkInput[] = [], over: Parameters<typeof fakeProvider>[0] = {}) => ({ ...fakeProvider({ calls, ...over }), name: "openai" as const, model: "whisper-1" });

test("defaults: OFF, no key, cap 0 — and enabling needs a key and a cap (fail closed)", async () => {
  const { q } = await schema();
  const o = newOwner();
  const s = await loadTranscribeSettings(q, o);
  assert.deepEqual([s.enabled, s.keyConfigured, s.capCents, s.provider], [false, false, 0, "fake"]);
  await assert.rejects(saveTranscribeSettings(q, o, 1, { enabled: true, capCents: 100 }, SECRET, NOW), /KEY_REQUIRED/);
  await assert.rejects(saveTranscribeSettings(q, o, 1, { enabled: true, apiKey: KEY }, SECRET, NOW), /CAP_REQUIRED/);
  await assert.rejects(saveTranscribeSettings(q, o, 1, { endpointHost: "https://evil.example/x" }, SECRET, NOW), /INVALID_HOST/);
  await assert.rejects(saveTranscribeSettings(q, o, 1, { provider: "openai", priceMicrosPerMin: 0 }, SECRET, NOW), /INVALID_PRICE/);
  const on = await enable(q, o);
  assert.deepEqual([on.enabled, on.keyConfigured, on.capCents, on.provider, on.model, on.priceMicrosPerMin], [true, true, 500, "openai", "whisper-1", 6000]);
  // The key is stored encrypted, never in clear, and never in what the browser gets.
  const row = (await q(`SELECT key_encrypted FROM marketing_transcribe_settings WHERE owner_id=$1`, [o])).rows[0];
  assert.ok(String(row.key_encrypted).startsWith("v1.") && !String(row.key_encrypted).includes(KEY));
  assert.ok(!JSON.stringify(on).includes(KEY) && !JSON.stringify(on).includes(String(row.key_encrypted)));
  // The cap is the gateway's own feature cap.
  assert.equal(Number((await q(`SELECT monthly_cap_cents FROM ai_feature_budget WHERE owner_id=$1 AND feature=$2`, [o, TRANSCRIBE_FEATURE])).rows[0].monthly_cap_cents), 500);
  // Empty key keeps the stored one; clearKey removes it (and it cannot stay enabled without one).
  assert.equal((await saveTranscribeSettings(q, o, 1, { apiKey: "" }, SECRET, NOW)).keyConfigured, true);
  await assert.rejects(saveTranscribeSettings(q, o, 1, { clearKey: true }, SECRET, NOW), /KEY_REQUIRED/);
  assert.equal((await saveTranscribeSettings(q, o, 1, { clearKey: true, enabled: false }, SECRET, NOW)).keyConfigured, false);
});

test("gate order: disabled, no key, cap 0, kill switch, unusable, not hotel-owned → no ffmpeg, no provider call", async () => {
  const { q } = await schema();
  const run = async (owner: string, assetId: number) => {
    const s = spy(); const log: string[] = [];
    const r = await transcribeAsset(q, owner, assetId, { language: "el" }, { provider: s.p, audio: fakeAudio(5, log), secret: SECRET, now: () => NOW });
    assert.equal(s.calls.length, 0, "provider never called"); assert.deepEqual(log.filter((x) => x !== "close"), [], "ffmpeg never used");
    return r;
  };
  const o1 = newOwner(); const a1 = await addVideo(q, o1);
  assert.deepEqual(await run(o1, a1), { status: "disabled", reason: "NOT_ENABLED" }, "nothing configured");
  // Enabled row but no key (written directly: the form would refuse it).
  await q(`INSERT INTO marketing_transcribe_settings(owner_id,enabled,provider,updated_at) VALUES($1,true,'openai',$2)`, [o1, NOW]);
  assert.deepEqual(await run(o1, a1), { status: "disabled", reason: "NO_KEY" });
  const o2 = newOwner(); const a2 = await addVideo(q, o2);
  await enable(q, o2);
  await q(`UPDATE ai_feature_budget SET monthly_cap_cents=0 WHERE owner_id=$1`, [o2]);
  assert.deepEqual(await run(o2, a2), { status: "disabled", reason: "CAP_ZERO" });
  await q(`DELETE FROM ai_feature_budget WHERE owner_id=$1`, [o2]);
  assert.deepEqual(await run(o2, a2), { status: "disabled", reason: "CAP_ZERO" }, "no cap row = 0 = disabled (never «unlimited»)");
  const o3 = newOwner(); const a3 = await addVideo(q, o3); await enable(q, o3);
  await q(`INSERT INTO marketing_kill_switches(owner_id,scope,scope_key,active,reason,engaged_by,engaged_at) VALUES($1,'channel','all',true,'test',1,$2)`, [o3, NOW]);
  assert.deepEqual(await run(o3, a3), { status: "disabled", reason: "KILL_SWITCH" });
  const o4 = newOwner(); await enable(q, o4);
  assert.deepEqual(await run(o4, await addVideo(q, o4, { status: "PENDING_RIGHTS" })), { status: "failed", reason: "ASSET_NOT_USABLE:NOT_APPROVED" }, "unlicensed / unconfirmed");
  assert.deepEqual(await run(o4, await addVideo(q, o4, { status: "APPROVED", licence_expires_at: NOW - 1 })), { status: "failed", reason: "ASSET_NOT_USABLE:LICENCE_EXPIRED" });
  assert.deepEqual(await run(o4, await addVideo(q, o4, { origin_ref: "ugc:instagram:123" })), { status: "failed", reason: "NOT_HOTEL_OWNED" }, "a guest / creator file never goes out");
  assert.deepEqual(await run(o4, await addVideo(q, o4, { kind: "image" })), { status: "failed", reason: "NOT_VIDEO" });
  assert.deepEqual(await run(o4, 999_999), { status: "failed", reason: "ASSET_NOT_FOUND" });
  assert.deepEqual(await run(newOwner(), a1), { status: "disabled", reason: "NOT_ENABLED" }, "another owner's asset is never reached");
  assert.equal(hotelOwnedProblem({ origin: "upload", originRef: "sha256:x", peoplePictured: "yes", consentRef: "" }), "CONSENT_REQUIRED");
  assert.equal(hotelOwnedProblem({ origin: "upload", originRef: "sha256:x", peoplePictured: "yes", consentRef: "form-12" }), null);
  // A wrong encryption secret: the key cannot be read → disabled, nothing sent.
  const s = spy();
  assert.deepEqual(await transcribeAsset(q, o4, await addVideo(q, o4), {}, { provider: s.p, audio: fakeAudio(5), secret: "other-secret", now: () => NOW }), { status: "disabled", reason: "KEY_UNREADABLE" });
  assert.equal(s.calls.length, 0);
});

test("ok path: chunked audio, stitched timestamps, actual cost recorded in ai_usage, cached per asset version", async () => {
  const { q } = await schema();
  const o = newOwner(); const a = await addVideo(q, o); await enable(q, o);
  const calls: ChunkInput[] = []; const log: string[] = [];
  const r = await transcribeAsset(q, o, a, { language: "el" }, { provider: pricedFake(calls), audio: fakeAudio(25, log), secret: SECRET, now: () => NOW, chunkSec: 10 });
  assert.equal(r.status, "ok");
  if (r.status !== "ok") return;
  assert.equal(calls.length, 3, "25 s in 10 s chunks");
  assert.deepEqual(log, ["probe", "extract:0:10", "extract:10:10", "extract:20:5", "close"]);
  assert.equal(r.language, "el");
  assert.equal(r.segments.length, 10, "4 + 4 + 2 cues");
  assert.deepEqual(r.segments[4], { start: 10, end: 12.5, text: "Δοκιμαστικός υπότιτλος 1" }, "chunk 2 starts at 10 s");
  assert.deepEqual(r.segments[r.segments.length - 1], { start: 22.5, end: 25, text: "Δοκιμαστικός υπότιτλος 2" });
  // Cost: 10 s + 10 s + 5 s at 6000 µ$/min = 1000 + 1000 + 500 µ$.
  assert.equal(r.costMicros, 2500);
  const usage = (await q(`SELECT feature,model,cost_micros,status FROM ai_usage WHERE owner_id=$1`, [o])).rows;
  assert.deepEqual(usage.map((u) => [u.feature, u.model, Number(u.cost_micros), u.status]), [[TRANSCRIBE_FEATURE, "openai:whisper-1", 2500, "ok"]]);
  const res = (await q(`SELECT reserved_micros,counted_micros,settled_at FROM ai_reservations WHERE owner_id=$1`, [o])).rows;
  assert.deepEqual(res.map((x) => [Number(x.reserved_micros), Number(x.counted_micros), x.settled_at !== null]), [[2500, 0, true]], "reservation settled, measured cost replaces it");
  // Re-run: from the cache, nothing paid, no provider call, no ffmpeg.
  const again: ChunkInput[] = []; const log2: string[] = [];
  const r2 = await transcribeAsset(q, o, a, { language: "el" }, { provider: pricedFake(again), audio: fakeAudio(25, log2), secret: SECRET, now: () => NOW });
  assert.equal(r2.status, "ok");
  assert.equal(again.length, 0); assert.deepEqual(log2, []);
  assert.deepEqual(r2.status === "ok" && r2.segments, r.segments);
  assert.equal(r2.status === "ok" && r2.cached, true);
  assert.equal((await q(`SELECT count(*)::int AS n FROM ai_usage WHERE owner_id=$1`, [o])).rows[0].n, 1, "no second charge");
  // Another language, or a new asset version, is a new transcript.
  await transcribeAsset(q, o, a, { language: "en" }, { provider: pricedFake(again), audio: fakeAudio(25), secret: SECRET, now: () => NOW, chunkSec: 10 });
  assert.equal(again.length, 3);
  await q(`UPDATE marketing_assets SET version=version+1 WHERE id=$1`, [a]);
  await transcribeAsset(q, o, a, { language: "el" }, { provider: pricedFake(again), audio: fakeAudio(25), secret: SECRET, now: () => NOW, chunkSec: 10 });
  assert.equal(again.length, 6);
  assert.equal((await q(`SELECT count(*)::int AS n FROM marketing_transcripts WHERE owner_id=$1`, [o])).rows[0].n, 3);
});

test("cost cap: a run whose worst case passes the feature cap is refused before any provider call", async () => {
  const { q } = await schema();
  const o = newOwner(); const a = await addVideo(q, o); await enable(q, o, { capCents: 1 }); // $0.01 = 10,000 µ$
  const calls: ChunkInput[] = [];
  // 5 minutes at 6000 µ$/min = 30,000 µ$ > 10,000.
  const r = await transcribeAsset(q, o, a, { language: "el" }, { provider: pricedFake(calls), audio: fakeAudio(300), secret: SECRET, now: () => NOW });
  assert.deepEqual(r, { status: "disabled", reason: "AI_FEATURE_BUDGET_EXCEEDED" });
  assert.equal(calls.length, 0);
  assert.equal((await q(`SELECT count(*)::int AS n FROM ai_usage WHERE owner_id=$1 AND status='blocked'`, [o])).rows[0].n, 1, "the refusal is recorded");
  // The owner's overall monthly AI cap applies too.
  const o2 = newOwner(); const a2 = await addVideo(q, o2); await enable(q, o2);
  await q(`INSERT INTO ai_budget(owner_id,monthly_cap_cents,warn_percent,updated_at) VALUES($1,1,80,$2)`, [o2, NOW]);
  assert.deepEqual(await transcribeAsset(q, o2, a2, {}, { provider: pricedFake(calls), audio: fakeAudio(300), secret: SECRET, now: () => NOW }), { status: "disabled", reason: "AI_BUDGET_EXCEEDED" });
  assert.equal(calls.length, 0);
  // Too long: refused before reserving anything.
  const o3 = newOwner(); const a3 = await addVideo(q, o3); await enable(q, o3);
  assert.deepEqual(await transcribeAsset(q, o3, a3, {}, { provider: pricedFake(calls), audio: fakeAudio(31 * 60), secret: SECRET, now: () => NOW }), { status: "failed", reason: "TOO_LONG" });
  assert.equal((await q(`SELECT count(*)::int AS n FROM ai_reservations WHERE owner_id=$1`, [o3])).rows[0].n, 0);
});

test("provider failures: refused chunk is not billed; an unknown outcome keeps the reservation counting; nothing cached", async () => {
  const { q } = await schema();
  const o = newOwner(); await enable(q, o);
  // Chunk 2 of 3 refused (HTTP 500): chunk 1 was billed (1000 µ$) and is recorded.
  const a = await addVideo(q, o);
  const r = await transcribeAsset(q, o, a, { language: "el" }, { provider: pricedFake([], { failOnCall: 2 }), audio: fakeAudio(25), secret: SECRET, now: () => NOW, chunkSec: 10 });
  assert.deepEqual(r, { status: "failed", reason: "PROVIDER_HTTP_500" });
  assert.deepEqual((await q(`SELECT cost_micros FROM ai_usage WHERE owner_id=$1`, [o])).rows.map((x) => Number(x.cost_micros)), [1000]);
  assert.equal((await q(`SELECT count(*)::int AS n FROM marketing_transcripts WHERE owner_id=$1`, [o])).rows[0].n, 0);
  // First chunk times out (no answer): the whole reserved worst case keeps counting.
  const o2 = newOwner(); await enable(q, o2); const a2 = await addVideo(q, o2);
  const r2 = await transcribeAsset(q, o2, a2, {}, { provider: pricedFake([], { failOnCall: 1, failCode: "PROVIDER_TIMEOUT", failStatus: null }), audio: fakeAudio(25), secret: SECRET, now: () => NOW, chunkSec: 10 });
  assert.deepEqual(r2, { status: "failed", reason: "PROVIDER_TIMEOUT" });
  const res = (await q(`SELECT reserved_micros,counted_micros FROM ai_reservations WHERE owner_id=$1`, [o2])).rows[0];
  assert.equal(Number(res.counted_micros), Number(res.reserved_micros));
  assert.equal(Number(res.reserved_micros), 2500);
  // First chunk refused (401): not billed, counts 0.
  const o3 = newOwner(); await enable(q, o3); const a3 = await addVideo(q, o3);
  assert.deepEqual(await transcribeAsset(q, o3, a3, {}, { provider: pricedFake([], { failOnCall: 1, failCode: "PROVIDER_AUTH", failStatus: 401 }), audio: fakeAudio(25), secret: SECRET, now: () => NOW, chunkSec: 10 }), { status: "failed", reason: "PROVIDER_AUTH" });
  assert.equal(Number((await q(`SELECT counted_micros FROM ai_reservations WHERE owner_id=$1`, [o3])).rows[0].counted_micros), 0);
  // ffmpeg missing → FFMPEG_MISSING, before any reservation.
  const o4 = newOwner(); await enable(q, o4); const a4 = await addVideo(q, o4);
  assert.deepEqual(await transcribeAsset(q, o4, a4, {}, { provider: pricedFake(), audio: ffmpegAudioTools({ bin: null }), secret: SECRET, now: () => NOW }), { status: "failed", reason: "FFMPEG_MISSING" });
  assert.equal((await q(`SELECT count(*)::int AS n FROM ai_reservations WHERE owner_id=$1`, [o4])).rows[0].n, 0);
});

test("the real provider gets the decrypted key only in its request; results, estimates and logs never contain it", async () => {
  const { q } = await schema();
  const o = newOwner(); await enable(q, o); const a = await addVideo(q, o);
  const logged: string[] = [];
  const orig = { log: console.log, error: console.error, warn: console.warn };
  console.log = console.error = console.warn = (...x: unknown[]) => { logged.push(x.map(String).join(" ")); };
  let auth = "";
  try {
    const provider = openAiProvider({ apiKey: KEY, fetchImpl: async (_u, init) => { auth = (init!.headers as Record<string, string>).authorization; return new Response("{}", { status: 401 }); } });
    const r = await transcribeAsset(q, o, a, {}, { provider, audio: fakeAudio(5), secret: SECRET, now: () => NOW });
    const e = await estimateTranscription(q, o, a, {}, { audio: fakeAudio(5), secret: SECRET, now: () => NOW });
    const s = await loadTranscribeSettings(q, o);
    for (const x of [r, e, s]) assert.ok(!JSON.stringify(x).includes(KEY), JSON.stringify(x));
  } finally { Object.assign(console, orig); }
  assert.equal(auth, `Bearer ${KEY}`);
  assert.ok(logged.length > 0 && logged.every((l) => !l.includes(KEY)), logged.join("\n"));
  // The settings route redacts the key in audit_logs and never returns it.
  const route = readFileSync("app/api/pms/marketing/transcribe/settings/route.ts", "utf8");
  assert.match(route, /apiKey: b\.apiKey \? "\[secret\]"/);
});

test("estimate before running: duration × price, € with the owner's rate, cache = 0; refused gates are explained", async () => {
  const { q } = await schema();
  const o = newOwner(); const a = await addVideo(q, o);
  const off = await estimateTranscription(q, o, a, {}, { audio: fakeAudio(90), secret: SECRET, now: () => NOW });
  assert.deepEqual(off.blocked, { status: "disabled", reason: "NOT_ENABLED" });
  assert.equal(off.durationSec, null, "a refused asset is not even read");
  await enable(q, o);
  await q(`INSERT INTO ai_budget(owner_id,monthly_cap_cents,warn_percent,eur_per_usd,updated_at) VALUES($1,10000,80,0.9,$2)`, [o, NOW]);
  const e = await estimateTranscription(q, o, a, { language: "el" }, { audio: fakeAudio(90), secret: SECRET, now: () => NOW });
  assert.deepEqual([e.durationSec, e.chunks, e.costMicros, e.costEurCents, e.cached, e.blocked], [90, 1, 9000, 1, false, null]);
  await transcribeAsset(q, o, a, { language: "el" }, { provider: pricedFake(), audio: fakeAudio(90), secret: SECRET, now: () => NOW });
  const c = await estimateTranscription(q, o, a, { language: "el" }, { audio: fakeAudio(90), secret: SECRET, now: () => NOW });
  assert.deepEqual([c.cached, c.costMicros], [true, 0]);
});

test("permissions: running needs marketing.draft; settings (enable, key, cap) are owner-only marketing.spend", () => {
  assert.equal(can("owner", "marketing.spend"), true);
  assert.equal(can("admin", "marketing.spend"), false);
  assert.equal(can("admin", "marketing.draft"), true);
  assert.equal(can("reception", "marketing.draft"), false);
  const run = readFileSync("app/api/pms/marketing/transcribe/route.ts", "utf8");
  assert.equal((run.match(/requireApiUser\("marketing\.draft"\)/g) ?? []).length, 2, "GET and POST");
  assert.match(run, /assertTrustedOrigin\(request\)/);
  assert.match(run, /audited\("marketing_transcribe"/);
  const settings = readFileSync("app/api/pms/marketing/transcribe/settings/route.ts", "utf8");
  assert.equal((settings.match(/requireApiUser\("marketing\.spend"\)/g) ?? []).length, 2);
  assert.match(settings, /assertTrustedOrigin\(request\)/);
  assert.match(readFileSync("app/pms/marketing/settings/page.tsx", "utf8"), /requireUser\("marketing\.spend"\)/);
  assert.match(readFileSync("app/pms/layout.tsx", "utf8"), /\/pms\/marketing\/settings",label:"nav\.marketingSettings",permission:"marketing\.spend"/);
  assert.ok(existsSync("docs/social-manager/TRANSCRIPTION-EL.md"));
});

test("nothing is enabled by default and no secret is committed", () => {
  const schemaSql = readFileSync("server/postgres-schema.sql", "utf8");
  assert.match(schemaSql, /CREATE TABLE IF NOT EXISTS marketing_transcribe_settings \([^;]*enabled BOOLEAN NOT NULL DEFAULT false/);
  for (const f of ["lib/marketing/transcribe.ts", "lib/marketing/transcribe-provider.ts", "lib/marketing/transcribe-audio.ts", "app/api/pms/marketing/transcribe/route.ts", "app/api/pms/marketing/transcribe/settings/route.ts"]) {
    assert.doesNotMatch(readFileSync(f, "utf8"), /sk-[A-Za-z0-9]{16,}|OPENAI_API_KEY/, f);
  }
});
