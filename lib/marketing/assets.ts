// S2 · Media Asset & Rights Management — database layer. Alias-free (tests run it on PGlite): every function takes a
// query function and the owner, and every row it reads or writes is scoped by owner_id. Each change writes a row to
// asset_versions (who, when, full rights snapshot); the API route also records it in audit_logs via audited().
import { createHash } from "node:crypto";
import {
  assetTransition, assetUnusableReason, expirySweep, extractImageMetadata, isAssetUsable, metadataSuggestions, prepareAssetFile,
  validateRightsConfirmation, validateWithdrawal, type Actor, type ImageMetadata, type RightsInput,
} from "./assets-core.ts";
import { blockPostsWithUnusableAsset, blockSocialPosts } from "./post-blocks.ts";
import { mediaPath } from "../../scripts/video-core.mjs";

export type Q = (sql: string, params: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;

export class AssetError extends Error {
  code: string;
  details: string[];
  constructor(code: string, details: string[] = []) { super(code); this.code = code; this.details = details; }
}

export const ASSET_MAX_BYTES = 2_500_000;
const roomPhotoPath = (id: number) => `/api/public/room-photos/${id}`;

export type AssetView = {
  id: number; title: string; kind: string; origin: string; originRef: string; mime: string; byteSize: number;
  status: string; creator: string; source: string; licence: string; licenceExpiresAt: number | null;
  peoplePictured: string; consentRef: string; confirmedBy: number | null; confirmedByName: string | null; confirmedAt: number | null;
  withdrawnAt: number | null; withdrawnReason: string; expiredAt: number | null; hasLocation: boolean; needsLocationStrip: boolean;
  suggestions: ReturnType<typeof metadataSuggestions> | null; usable: boolean; unusableReason: string | null; previewUrl: string | null;
  version: number; createdAt: number; updatedAt: number;
  /** Video & Reels: file facts of a video / audio asset (null for images). */
  media: { durationSec: number | null; width: number | null; height: number | null; hasAudio: boolean; posterUrl: string | null; fileUrl: string; licenceUrl: string; attributionRequired: boolean; attributionText: string; isRender: boolean; recipeHash: string | null } | null;
  /** Sources of a rendered video (the render is usable only while each is). */
  derivedFrom: number[];
};

const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));

type SourceRow = { status: string; licenceExpiresAt: number | null; needsLocationStrip: boolean; confirmedBy: number | null };

function view(r: Record<string, unknown>, now: number, sources: Map<number, SourceRow | null> | null = null): AssetView {
  let meta: ImageMetadata | null = null;
  try { const m = JSON.parse(String(r.metadata_json ?? "{}")); meta = m && typeof m === "object" && "format" in m ? (m as ImageMetadata) : null; } catch { meta = null; }
  const derivedFrom = sources ? [...sources.keys()] : [];
  const a = {
    status: String(r.status), licenceExpiresAt: num(r.licence_expires_at), needsLocationStrip: r.needs_location_strip !== false, confirmedBy: num(r.confirmed_by),
    sources: sources && sources.size ? [...sources.values()] : null,
  };
  let probe: Record<string, unknown> = {};
  try { probe = JSON.parse(String(r.m_probe_json ?? "{}")) ?? {}; } catch { probe = {}; }
  const id = Number(r.id), hasFile = r.m_storage_path !== null && r.m_storage_path !== undefined;
  const origin = String(r.origin), originRef = String(r.origin_ref);
  const roomPhoto = origin === "room_photo" ? Number(originRef.split(":")[1]) : 0;
  return {
    id: Number(r.id), title: String(r.title ?? ""), kind: String(r.kind), origin, originRef, mime: String(r.mime ?? ""), byteSize: Number(r.byte_size ?? 0),
    status: a.status, creator: String(r.creator ?? ""), source: String(r.source ?? ""), licence: String(r.licence ?? ""), licenceExpiresAt: a.licenceExpiresAt,
    peoplePictured: String(r.people_pictured), consentRef: String(r.consent_ref ?? ""), confirmedBy: a.confirmedBy, confirmedByName: r.confirmed_by_name ? String(r.confirmed_by_name) : null,
    confirmedAt: num(r.confirmed_at), withdrawnAt: num(r.withdrawn_at), withdrawnReason: String(r.withdrawn_reason ?? ""), expiredAt: num(r.expired_at),
    hasLocation: r.has_location === true, needsLocationStrip: a.needsLocationStrip, suggestions: meta ? metadataSuggestions(meta) : null,
    usable: isAssetUsable(a, now), unusableReason: assetUnusableReason(a, now),
    // Staff preview only (room photos are already public on the booking engine); uploads are not served publicly here.
    previewUrl: roomPhoto > 0 ? roomPhotoPath(roomPhoto) : hasFile && r.m_has_poster ? `/api/pms/marketing/video-file/${id}?poster=1` : null,
    version: Number(r.version ?? 1), createdAt: Number(r.created_at), updatedAt: Number(r.updated_at),
    media: hasFile ? {
      durationSec: r.m_duration_ms === null || r.m_duration_ms === undefined ? null : Number(r.m_duration_ms) / 1000, width: num(r.m_width), height: num(r.m_height),
      hasAudio: probe.hasAudio === true, posterUrl: r.m_has_poster ? `/api/pms/marketing/video-file/${id}?poster=1` : null, fileUrl: `/api/pms/marketing/video-file/${id}`,
      licenceUrl: String(r.m_licence_url ?? ""), attributionRequired: r.m_attribution_required === true, attributionText: String(r.m_attribution_text ?? ""),
      isRender: String(r.origin_ref ?? "").startsWith("render:"), recipeHash: r.m_recipe_hash ? String(r.m_recipe_hash) : null,
    } : null,
    derivedFrom,
  };
}

/** Sources (usability fields) of the given rendered assets: asset id → (source id → row | null when missing). */
async function sourcesOf(q: Q, ownerId: string, ids: number[]): Promise<Map<number, Map<number, SourceRow | null>>> {
  const out = new Map<number, Map<number, SourceRow | null>>();
  if (!ids.length) return out;
  const r = await q(`SELECT s.asset_id,s.source_asset_id,b.id AS bid,b.status,b.licence_expires_at,b.needs_location_strip,b.confirmed_by FROM marketing_asset_sources s
    LEFT JOIN marketing_assets b ON b.owner_id=s.owner_id AND b.id=s.source_asset_id WHERE s.owner_id=$1 AND s.asset_id=ANY($2::bigint[]) ORDER BY s.asset_id,s.source_asset_id`, [ownerId, ids]);
  for (const x of r.rows) {
    const m = out.get(Number(x.asset_id)) ?? new Map<number, SourceRow | null>();
    m.set(Number(x.source_asset_id), x.bid === null || x.bid === undefined ? null : { status: String(x.status), licenceExpiresAt: num(x.licence_expires_at), needsLocationStrip: x.needs_location_strip !== false, confirmedBy: num(x.confirmed_by) });
    out.set(Number(x.asset_id), m);
  }
  return out;
}

async function views(q: Q, ownerId: string, rows: Record<string, unknown>[], now: number): Promise<AssetView[]> {
  const src = await sourcesOf(q, ownerId, rows.filter((r) => String(r.origin_ref ?? "").startsWith("render:")).map((r) => Number(r.id)));
  return rows.map((r) => view(r, now, src.get(Number(r.id)) ?? null));
}

const SELECT = `SELECT a.id,a.title,a.kind,a.origin,a.origin_ref,a.mime,a.byte_size,a.metadata_json,a.has_location,a.needs_location_strip,a.creator,a.source,a.licence,
  a.licence_expires_at,a.people_pictured,a.consent_ref,a.status,a.confirmed_by,a.confirmed_at,a.withdrawn_at,a.withdrawn_reason,a.expired_at,a.version,a.created_at,a.updated_at,
  u.display_name AS confirmed_by_name, m.storage_path AS m_storage_path, m.probe_json AS m_probe_json, m.duration_ms AS m_duration_ms, m.width AS m_width, m.height AS m_height,
  (m.poster_base64 IS NOT NULL) AS m_has_poster, m.licence_url AS m_licence_url, m.attribution_required AS m_attribution_required, m.attribution_text AS m_attribution_text, m.recipe_hash AS m_recipe_hash
  FROM marketing_assets a LEFT JOIN pms_staff_users u ON u.owner_id=a.owner_id AND u.id=a.confirmed_by
  LEFT JOIN marketing_media_files m ON m.owner_id=a.owner_id AND m.asset_id=a.id`;

async function snapshot(q: Q, ownerId: string, id: number) {
  const r = (await q(`SELECT id,status,creator,source,licence,licence_expires_at,people_pictured,consent_ref,confirmed_by,confirmed_at,withdrawn_by,withdrawn_at,withdrawn_reason,expired_at,needs_location_strip,has_location,version FROM marketing_assets WHERE owner_id=$1 AND id=$2`, [ownerId, id])).rows[0];
  return r ?? null;
}

export async function addVersion(q: Q, ownerId: string, id: number, change: string, actor: Actor, now: number) {
  const s = await snapshot(q, ownerId, id);
  if (!s) throw new AssetError("NOT_FOUND");
  await q(`INSERT INTO asset_versions(owner_id,asset_id,version,change,status,actor_kind,actor_id,snapshot_json,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [ownerId, id, Number(s.version), change, String(s.status), actor.kind === "staff" ? "staff" : "system", actor.kind === "staff" ? actor.id : null, JSON.stringify(s), now]);
}

/** All assets of the owner, newest first, each with `usable` computed by isAssetUsable at `now`. */
export async function listAssets(q: Q, ownerId: string, now = Date.now()): Promise<AssetView[]> {
  const r = await q(`${SELECT} WHERE a.owner_id=$1 ORDER BY a.id DESC LIMIT 500`, [ownerId]);
  return views(q, ownerId, r.rows, now);
}

export async function getAsset(q: Q, ownerId: string, id: number, now = Date.now()): Promise<AssetView | null> {
  const r = (await q(`${SELECT} WHERE a.owner_id=$1 AND a.id=$2`, [ownerId, id])).rows[0];
  return r ? (await views(q, ownerId, [r], now))[0] : null;
}

/** For later phases: the asset if (and only if) it may be used publicly now; otherwise null. Owner-scoped. */
export async function usableAsset(q: Q, ownerId: string, id: number, now = Date.now()): Promise<AssetView | null> {
  const a = await getAsset(q, ownerId, id, now);
  return a && a.usable ? a : null;
}

/**
 * Review fix C4 — the image of a legacy /pms/social post must be a usable S2 asset, never an arbitrary URL. Accepted:
 *  • a room photo of ours (/api/public/room-photos/<id>, on one of `origins`) that is an APPROVED, licensed asset;
 *  • the signed S5 media URL (/api/public/marketing-asset/<id>?e=&t=, on one of `origins`, valid token, not expired
 *    before `validUntil`) of a usable asset.
 * Returns the asset id (stored with the post, so the publisher re-checks usability when it sends) or a reason.
 */
export async function legacyImageAsset(q: Q, ownerId: string, url: string, opts: { origins: string[]; validToken: (assetId: number, expiresAt: number, token: string) => boolean; validUntil: number; now?: number }): Promise<{ ok: true; assetId: number } | { ok: false; code: "IMAGE_URL_INVALID" | "IMAGE_NOT_AN_ASSET" | "IMAGE_ASSET_NOT_USABLE" | "IMAGE_URL_EXPIRES" }> {
  const now = opts.now ?? Date.now();
  let u: URL;
  try { u = new URL(String(url)); } catch { return { ok: false, code: "IMAGE_URL_INVALID" }; }
  const origins = opts.origins.flatMap((o) => { try { return [new URL(o).origin]; } catch { return []; } });
  if (u.protocol !== "https:" && u.protocol !== "http:") return { ok: false, code: "IMAGE_URL_INVALID" };
  if (!origins.includes(u.origin)) return { ok: false, code: "IMAGE_NOT_AN_ASSET" };
  let assetId = 0;
  const signed = /^\/api\/public\/marketing-asset\/(\d{1,12})$/.exec(u.pathname);
  const room = /^\/api\/public\/room-photos\/(\d{1,12})$/.exec(u.pathname);
  if (signed) {
    const exp = Number(u.searchParams.get("e")), token = String(u.searchParams.get("t") ?? "");
    if (!opts.validToken(Number(signed[1]), exp, token)) return { ok: false, code: "IMAGE_NOT_AN_ASSET" };
    if (!(exp > opts.validUntil)) return { ok: false, code: "IMAGE_URL_EXPIRES" };
    assetId = Number(signed[1]);
  } else if (room) {
    const r = (await q(`SELECT id FROM marketing_assets WHERE owner_id=$1 AND origin='room_photo' AND origin_ref=$2 ORDER BY id DESC LIMIT 1`, [ownerId, `room_photo:${Number(room[1])}`])).rows[0];
    if (!r) return { ok: false, code: "IMAGE_NOT_AN_ASSET" };
    assetId = Number(r.id);
  } else return { ok: false, code: "IMAGE_NOT_AN_ASSET" };
  return (await usableAsset(q, ownerId, assetId, now)) ? { ok: true, assetId } : { ok: false, code: "IMAGE_ASSET_NOT_USABLE" };
}

export async function assetHistory(q: Q, ownerId: string, id: number) {
  const r = await q(`SELECT v.version,v.change,v.status,v.actor_kind,v.actor_id,v.created_at,u.display_name FROM asset_versions v LEFT JOIN pms_staff_users u ON u.owner_id=v.owner_id AND u.id=v.actor_id WHERE v.owner_id=$1 AND v.asset_id=$2 ORDER BY v.version`, [ownerId, id]);
  return r.rows.map((x) => ({ version: Number(x.version), change: String(x.change), status: String(x.status), actorKind: String(x.actor_kind), actorId: num(x.actor_id), actor: x.display_name ? String(x.display_name) : null, at: Number(x.created_at) }));
}

/** data:image/(jpeg|png|webp);base64,… → bytes, with the magic number checked against the declared type. */
export function decodeImageDataUrl(dataUrl: string): { mime: string; bytes: Uint8Array } {
  const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl);
  if (!m) throw new AssetError("INVALID_FILE");
  const bytes = Uint8Array.from(Buffer.from(m[2], "base64"));
  if (bytes.length < 32) throw new AssetError("INVALID_FILE");
  if (bytes.length > ASSET_MAX_BYTES) throw new AssetError("FILE_TOO_LARGE");
  const ok = m[1] === "image/jpeg" ? bytes[0] === 0xff && bytes[1] === 0xd8 : m[1] === "image/png" ? Buffer.from(bytes.subarray(0, 4)).toString("hex") === "89504e47" : Buffer.from(bytes.subarray(0, 4)).toString("latin1") === "RIFF" && Buffer.from(bytes.subarray(8, 12)).toString("latin1") === "WEBP";
  if (!ok) throw new AssetError("INVALID_FILE");
  return { mime: m[1], bytes };
}

type FileFacts = { sha256: string; byteSize: number; metadataJson: string; hasLocation: boolean; needsLocationStrip: boolean; publicData: string | null };

function fileFacts(bytes: Uint8Array): FileFacts {
  const p = prepareAssetFile(bytes);
  return {
    sha256: createHash("sha256").update(bytes).digest("hex"), byteSize: bytes.length,
    metadataJson: JSON.stringify({ ...p.metadata, stripReason: p.stripReason }),
    hasLocation: p.metadata.hasLocation || p.metadata.parseError !== null,
    needsLocationStrip: p.needsLocationStrip,
    // Only a CHANGED copy is stored: an unchanged file is used from its origin (room_photos row / data_base64).
    publicData: p.publicCopy && p.changed ? Buffer.from(p.publicCopy).toString("base64") : null,
  };
}

/**
 * Registers an uploaded image as PENDING_RIGHTS. Metadata is read and kept as suggestions; rights fields stay empty —
 * nothing machine-made sets them. The same file twice for the same owner → ALREADY_REGISTERED (with its id).
 */
export async function registerUpload(q: Q, ownerId: string, actor: Actor, input: { title: string; dataUrl: string }, now = Date.now()): Promise<AssetView> {
  if (actor.kind !== "staff" || !(Number(actor.id) > 0)) throw new AssetError("ACTOR_NOT_PERSON");
  const { mime, bytes } = decodeImageDataUrl(input.dataUrl);
  const f = fileFacts(bytes);
  const r = await q(`INSERT INTO marketing_assets(owner_id,title,kind,origin,origin_ref,mime,byte_size,sha256,data_base64,public_data_base64,metadata_json,has_location,needs_location_strip,status,created_by,created_at,updated_at)
    VALUES($1,$2,'image','upload',$3,$4,$5,$6,$7,$8,$9,$10,$11,'PENDING_RIGHTS',$12,$13,$13) ON CONFLICT (owner_id,origin,origin_ref) DO NOTHING RETURNING id`,
    [ownerId, String(input.title ?? "").trim().slice(0, 200), `sha256:${f.sha256}`, mime, f.byteSize, f.sha256, Buffer.from(bytes).toString("base64"), f.publicData, f.metadataJson, f.hasLocation, f.needsLocationStrip, actor.id, now]);
  if (!r.rows.length) {
    const existing = (await q(`SELECT id FROM marketing_assets WHERE owner_id=$1 AND origin='upload' AND origin_ref=$2`, [ownerId, `sha256:${f.sha256}`])).rows[0];
    throw new AssetError("ALREADY_REGISTERED", existing ? [String(existing.id)] : []);
  }
  const id = Number(r.rows[0].id);
  await addVersion(q, ownerId, id, "registered", actor, now);
  return (await getAsset(q, ownerId, id, now))!;
}

/**
 * S6 · UGC: the file a creator allowed the hotel to reuse becomes a PENDING_RIGHTS asset (origin 'upload', origin_ref
 * `ugc:<platform>:<id>`). The permission evidence is kept in metadata as a suggestion only — the rights fields stay
 * empty and a person confirms them on the assets page, as for any other file.
 */
export async function registerUgcAsset(q: Q, ownerId: string, actor: Actor, input: { title: string; dataUrl: string; ugcRef: string; ugc: Record<string, string> }, now = Date.now()): Promise<AssetView> {
  if (actor.kind !== "staff" || !(Number(actor.id) > 0)) throw new AssetError("ACTOR_NOT_PERSON");
  if (!/^ugc:[a-z]+:[\w:.-]{1,200}$/.test(input.ugcRef)) throw new AssetError("INVALID_REFERENCE");
  const { mime, bytes } = decodeImageDataUrl(input.dataUrl);
  const f = fileFacts(bytes);
  const metadata = JSON.stringify({ ...JSON.parse(f.metadataJson), ugc: input.ugc });
  const r = await q(`INSERT INTO marketing_assets(owner_id,title,kind,origin,origin_ref,mime,byte_size,sha256,data_base64,public_data_base64,metadata_json,has_location,needs_location_strip,status,created_by,created_at,updated_at)
    VALUES($1,$2,'image','upload',$3,$4,$5,$6,$7,$8,$9,$10,$11,'PENDING_RIGHTS',$12,$13,$13) ON CONFLICT (owner_id,origin,origin_ref) DO NOTHING RETURNING id`,
    [ownerId, String(input.title ?? "").trim().slice(0, 200), input.ugcRef, mime, f.byteSize, f.sha256, Buffer.from(bytes).toString("base64"), f.publicData, metadata, f.hasLocation, f.needsLocationStrip, actor.id, now]);
  if (!r.rows.length) throw new AssetError("ALREADY_REGISTERED");
  const id = Number(r.rows[0].id);
  await addVersion(q, ownerId, id, "registered", actor, now);
  return (await getAsset(q, ownerId, id, now))!;
}

/**
 * One-click, idempotent: every room photo of the owner not yet in the library becomes a PENDING_RIGHTS asset
 * (origin room_photo, origin_ref `room_photo:<id>`). Never runs on migrate; never confirms anything.
 */
export async function importRoomPhotos(q: Q, ownerId: string, actor: Actor, now = Date.now()): Promise<{ imported: number; skipped: number }> {
  if (actor.kind !== "staff" || !(Number(actor.id) > 0)) throw new AssetError("ACTOR_NOT_PERSON");
  const photos = await q(`SELECT p.id,p.mime,p.data_base64,r.code FROM room_photos p LEFT JOIN rooms r ON r.owner_id=p.owner_id AND r.id=p.room_id
    WHERE p.owner_id=$1 AND NOT EXISTS (SELECT 1 FROM marketing_assets a WHERE a.owner_id=p.owner_id AND a.origin='room_photo' AND a.origin_ref='room_photo:' || p.id::text) ORDER BY p.id`, [ownerId]);
  let imported = 0, skipped = 0;
  for (const p of photos.rows) {
    const bytes = Uint8Array.from(Buffer.from(String(p.data_base64 ?? ""), "base64"));
    const f = fileFacts(bytes);
    const r = await q(`INSERT INTO marketing_assets(owner_id,title,kind,origin,origin_ref,mime,byte_size,sha256,public_data_base64,metadata_json,has_location,needs_location_strip,status,created_by,created_at,updated_at)
      VALUES($1,$2,'image','room_photo',$3,$4,$5,$6,$7,$8,$9,$10,'PENDING_RIGHTS',$11,$12,$12) ON CONFLICT (owner_id,origin,origin_ref) DO NOTHING RETURNING id`,
      [ownerId, `Δωμάτιο ${String(p.code ?? "").trim() || "?"} · φωτογραφία #${p.id}`.slice(0, 200), `room_photo:${p.id}`, String(p.mime ?? ""), f.byteSize, f.sha256,
        f.publicData, f.metadataJson, f.hasLocation, f.needsLocationStrip, actor.id, now]);
    if (!r.rows.length) { skipped++; continue; }
    await addVersion(q, ownerId, Number(r.rows[0].id), "registered", actor, now);
    imported++;
  }
  return { imported, skipped };
}

/** Music licence details (Video & Reels): the licence page and whether the licence asks for attribution. */
export type AudioLicence = { licenceUrl: string; attributionRequired: boolean | null; attributionText: string };

/** Audio (music) needs, besides the usual rights, the licence URL (https) and an explicit attribution answer. */
export function validateAudioLicence(a: AudioLicence | null | undefined): string[] {
  const e: string[] = [];
  let ok = false;
  try { ok = !!a && new URL(a.licenceUrl).protocol === "https:"; } catch { ok = false; }
  if (!ok) e.push("LICENCE_URL_REQUIRED");
  if (a?.attributionRequired !== true && a?.attributionRequired !== false) e.push("ATTRIBUTION_ANSWER_REQUIRED");
  if (a?.attributionRequired === true && !String(a.attributionText ?? "").trim()) e.push("ATTRIBUTION_TEXT_REQUIRED");
  return e;
}

/** A person confirms the rights (all required fields). The only way an asset becomes APPROVED. */
export async function confirmRights(q: Q, ownerId: string, id: number, actor: Actor, input: RightsInput, now = Date.now(), audio: AudioLicence | null = null): Promise<AssetView> {
  const cur = await getAsset(q, ownerId, id, now);
  if (!cur) throw new AssetError("NOT_FOUND");
  if (cur.media?.isRender) throw new AssetError("INVALID_TRANSITION");
  const errors: string[] = [...validateRightsConfirmation(cur.status, input, actor, now), ...(cur.kind === "audio" ? validateAudioLicence(audio) : [])];
  if (errors.length) throw new AssetError(errors[0], errors);
  if (cur.kind === "audio" && audio) await q(`UPDATE marketing_media_files SET licence_url=$3,attribution_required=$4,attribution_text=$5 WHERE owner_id=$1 AND asset_id=$2`,
    [ownerId, id, audio.licenceUrl.trim().slice(0, 500), audio.attributionRequired === true, audio.attributionRequired ? audio.attributionText.trim().slice(0, 300) : ""]);
  if (cur.needsLocationStrip) throw new AssetError("NEEDS_LOCATION_STRIP");
  const next = assetTransition(cur.status, "confirm")!;
  const r = await q(`UPDATE marketing_assets SET status=$3,creator=$4,source=$5,licence=$6,licence_expires_at=$7,people_pictured=$8,consent_ref=$9,confirmed_by=$10,confirmed_at=$11,expired_at=NULL,version=version+1,updated_at=$11
    WHERE owner_id=$1 AND id=$2 AND status=$12 AND version=$13 RETURNING id`,
    [ownerId, id, next, input.creator.trim().slice(0, 200), input.source.trim().slice(0, 300), input.licence.trim().slice(0, 300), input.licenceExpiresAt, input.peoplePictured,
      input.consentRef.trim().slice(0, 300), actor.id, now, cur.status, cur.version]);
  if (!r.rows.length) throw new AssetError("CHANGED_MEANWHILE");
  await addVersion(q, ownerId, id, "rights_confirmed", actor, now);
  return (await getAsset(q, ownerId, id, now))!;
}

/** A person stops all use of the asset (final). */
export async function withdrawAsset(q: Q, ownerId: string, id: number, actor: Actor, reason: string, now = Date.now()): Promise<AssetView> {
  const cur = await getAsset(q, ownerId, id, now);
  if (!cur) throw new AssetError("NOT_FOUND");
  const errors = validateWithdrawal(cur.status, actor);
  if (errors.length) throw new AssetError(errors[0], errors);
  const r = await q(`UPDATE marketing_assets SET status='WITHDRAWN',withdrawn_by=$3,withdrawn_at=$4,withdrawn_reason=$5,version=version+1,updated_at=$4 WHERE owner_id=$1 AND id=$2 AND status=$6 AND version=$7 RETURNING id`,
    [ownerId, id, actor.id, now, String(reason ?? "").trim().slice(0, 300), cur.status, cur.version]);
  if (!r.rows.length) throw new AssetError("CHANGED_MEANWHILE");
  await addVersion(q, ownerId, id, "withdrawn", actor, now);
  return (await getAsset(q, ownerId, id, now))!;
}

/**
 * Licence-expiry sweep: APPROVED assets whose licence has ended become EXPIRED (system actor, versioned), and the
 * not-yet-published social posts that use any asset not usable now are returned. Nothing else is changed — the
 * publisher / campaigns / ads phases block those ids. Posts reference an asset by its public image URL (room photos).
 */
export async function runExpirySweep(q: Q, ownerId: string, now = Date.now()): Promise<{ expiredAssetIds: number[]; blockedSocialPostIds: number[] }> {
  const rows = (await q(`SELECT id,origin,origin_ref,status,licence_expires_at,needs_location_strip,confirmed_by FROM marketing_assets WHERE owner_id=$1`, [ownerId])).rows;
  const assets = rows.map((r) => ({ id: Number(r.id), status: String(r.status), licenceExpiresAt: num(r.licence_expires_at), needsLocationStrip: r.needs_location_strip !== false, confirmedBy: num(r.confirmed_by) }));
  const paths = new Map<number, string>();
  for (const r of rows) if (String(r.origin) === "room_photo") paths.set(Number(r.id), roomPhotoPath(Number(String(r.origin_ref).split(":")[1])));
  const posts = (await q(`SELECT id,image_url FROM social_posts WHERE owner_id=$1 AND status IN ('draft','pending_approval','approved') AND image_url<>''`, [ownerId])).rows;
  const scheduled = posts.map((p) => {
    let path = String(p.image_url);
    try { path = new URL(path, "http://x").pathname; } catch { /* keep as is */ }
    return { kind: "social_post", id: Number(p.id), assetIds: [...paths].filter(([, ap]) => ap === path).map(([id]) => id) };
  }).filter((s) => s.assetIds.length > 0);
  const result = expirySweep(assets, scheduled, now);
  const expired: number[] = [];
  for (const id of result.expiredAssetIds) {
    const r = await q(`UPDATE marketing_assets SET status='EXPIRED',expired_at=$3,version=version+1,updated_at=$3 WHERE owner_id=$1 AND id=$2 AND status='APPROVED' AND licence_expires_at IS NOT NULL AND licence_expires_at<=$3 RETURNING id`, [ownerId, id, now]);
    if (!r.rows.length) continue;
    await addVersion(q, ownerId, id, "expired", { kind: "system", id: null }, now);
    expired.push(id);
  }
  return { expiredAssetIds: expired, blockedSocialPostIds: result.blocked.map((b) => b.id) };
}

/**
 * For later phases (publisher, Content Studio, Ads): the bytes to publish — the location-free copy — only when the asset
 * is usable now (isAssetUsable). Anything else → null (fail closed).
 */
export async function publicAssetFile(q: Q, ownerId: string, id: number, now = Date.now()): Promise<{ mime: string; bytes: Uint8Array } | null> {
  if (!(await usableAsset(q, ownerId, id, now))) return null;
  const r = (await q(`SELECT a.mime,a.origin,a.origin_ref,a.data_base64,a.public_data_base64,p.data_base64 AS room_data FROM marketing_assets a
    LEFT JOIN room_photos p ON a.origin='room_photo' AND p.owner_id=a.owner_id AND 'room_photo:' || p.id::text=a.origin_ref WHERE a.owner_id=$1 AND a.id=$2`, [ownerId, id])).rows[0];
  const data = r ? (r.public_data_base64 ?? r.data_base64 ?? r.room_data) : null;
  if (!data) return null;
  const bytes = Uint8Array.from(Buffer.from(String(data), "base64"));
  // Defence in depth: never hand out a file that still carries a location.
  return extractImageMetadata(bytes).hasLocation ? null : { mime: String(r!.mime), bytes };
}

/**
 * Video & Reels: the file of a VIDEO asset to hand to Meta (signed public route) — only when the asset is usable now
 * (for a render: every source too). Audio and images → null here (images: publicAssetFile). The file was stripped of
 * metadata at upload / written by our render (no location); the caller streams it from disk.
 */
export async function publicMediaFile(q: Q, ownerId: string, id: number, mediaRoot: string, now = Date.now()): Promise<{ mime: string; path: string } | null> {
  const a = await usableAsset(q, ownerId, id, now);
  if (!a || a.kind !== "video") return null;
  const r = (await q(`SELECT storage_path FROM marketing_media_files WHERE owner_id=$1 AND asset_id=$2`, [ownerId, id])).rows[0];
  if (!r) return null;
  try { return { mime: a.mime || "video/mp4", path: mediaPath(mediaRoot, String(r.storage_path)) }; } catch { return null; }
}

/**
 * The expiry sweep with its consequences: licences that ended → EXPIRED, and every not-yet-published social post that
 * uses an asset not usable now is taken out of the queue (by image URL and by asset id). Run by the marketing cron
 * (hourly, app/api/pms/marketing/cycle — review fix S1) and whenever the assets page is opened.
 */
export async function sweepAndBlock(q: Q, ownerId: string, now = Date.now(), legacy?: LegacyImageCheck) {
  const sweep = await runExpirySweep(q, ownerId, now);
  // S5: the posts the sweep lists are actually taken out of the queue (and those naming an unusable asset by id).
  const byUrl = await blockSocialPosts(q, ownerId, sweep.blockedSocialPostIds, "ASSET_NOT_USABLE", now);
  const byId = await blockPostsWithUnusableAsset(q, ownerId, now);
  const byImage = legacy ? await blockLegacyImagePosts(q, ownerId, legacy, now) : [];
  return { ...sweep, blockedNow: [...new Set([...byUrl, ...byId, ...byImage])] };
}

export type LegacyImageCheck = { origins: string[]; validToken: (assetId: number, expiresAt: number, token: string) => boolean };

/**
 * Second review (C4 residual): legacy /pms/social posts approved before the image rule existed may carry an arbitrary
 * image URL. Every approved / scheduled legacy post (not a Content Studio one) with an image is checked with the same
 * rule as approval (legacyImageAsset, valid until its scheduled time); one that fails goes back to draft with the
 * reason (IMAGE_NOT_AN_ASSET / IMAGE_ASSET_NOT_USABLE / IMAGE_URL_EXPIRES / IMAGE_URL_INVALID), so the publisher never
 * claims it. One that passes gets its asset id recorded. Posts without an image are not touched. Run hourly.
 */
export async function blockLegacyImagePosts(q: Q, ownerId: string, opts: LegacyImageCheck, now = Date.now()): Promise<number[]> {
  const rows = (await q(`SELECT id,image_url,scheduled_at,asset_id FROM social_posts WHERE owner_id=$1 AND content_item_id IS NULL AND status IN ('approved','scheduled')
    AND image_url IS NOT NULL AND image_url<>'' ORDER BY id`, [ownerId])).rows;
  const bad = new Map<string, number[]>();
  for (const r of rows) {
    const a = await legacyImageAsset(q, ownerId, String(r.image_url), { ...opts, validUntil: Number(r.scheduled_at), now });
    if (a.ok) { if (r.asset_id === null || r.asset_id === undefined) await q(`UPDATE social_posts SET asset_id=$3 WHERE owner_id=$1 AND id=$2 AND asset_id IS NULL`, [ownerId, Number(r.id), a.assetId]); continue; }
    bad.set(a.code, [...(bad.get(a.code) ?? []), Number(r.id)]);
  }
  const out: number[] = [];
  for (const [code, ids] of bad) out.push(...await blockSocialPosts(q, ownerId, ids, code, now));
  return out;
}

/** The assets page / API state: run the expiry sweep (and block), then list (both at the same `now`). */
export async function assetsState(q: Q, ownerId: string, now = Date.now()): Promise<{ assets: AssetView[]; blockedSocialPostIds: number[] }> {
  const sweep = await sweepAndBlock(q, ownerId, now);
  return { assets: await listAssets(q, ownerId, now), blockedSocialPostIds: sweep.blockedSocialPostIds };
}
