// S2 · Media Asset & Rights Management (owner decision 9) — pure core. Alias-free so tests import it.
//
// Rules (docs/social-manager/IMPLEMENTATION-PLAN.md §S2):
//  • every asset starts as PENDING_RIGHTS; only a PERSON (staff actor) confirms rights → APPROVED;
//  • APPROVED → EXPIRED when the licence ends (sweep), any non-terminal state → WITHDRAWN by a person;
//  • the AI / automation never sets creator, licence, people-pictured or consent: `stripRightsFields` drops them from
//    any machine-made patch and `validateRightsConfirmation` refuses a non-staff actor;
//  • publisher, Content Studio and Ads use an asset only when `isAssetUsable(asset, now)` is true (fail closed);
//  • metadata (EXIF / XMP) read from the file is a SUGGESTION shown to the person, never a confirmation;
//  • GPS / location is removed from the file before any public use; when that cannot be done safely the asset is
//    marked `needsLocationStrip` and is never usable.
import { inflateSync } from "node:zlib";

// ───────────────────────────── states ─────────────────────────────

export const ASSET_STATUSES = ["PENDING_RIGHTS", "APPROVED", "EXPIRED", "WITHDRAWN"] as const;
export type AssetStatus = (typeof ASSET_STATUSES)[number];
export const PEOPLE_PICTURED = ["yes", "no", "unknown"] as const;
export type PeoplePictured = (typeof PEOPLE_PICTURED)[number];
export type AssetAction = "confirm" | "withdraw" | "expire";
export type Actor = { kind: "staff" | "ai" | "system"; id: number | null };

/**
 * Allowed moves. `confirm` (a person) PENDING_RIGHTS → APPROVED, and EXPIRED → APPROVED when a person records a
 * renewed licence; `expire` (the sweep) only APPROVED → EXPIRED; `withdraw` (a person) from any state except
 * WITHDRAWN, which is final (register the file again to start over).
 */
export function assetTransition(status: string, action: AssetAction): AssetStatus | null {
  if (action === "confirm" && (status === "PENDING_RIGHTS" || status === "EXPIRED")) return "APPROVED";
  if (action === "expire" && status === "APPROVED") return "EXPIRED";
  if (action === "withdraw" && (status === "PENDING_RIGHTS" || status === "APPROVED" || status === "EXPIRED")) return "WITHDRAWN";
  return null;
}

// ───────────────────────────── usability ─────────────────────────────

export type UsableAsset = {
  status: string;
  /** ms since epoch; null = no end date (e.g. own photos). */
  licenceExpiresAt: number | null;
  /** Must be exactly false (location removed or never present). */
  needsLocationStrip: boolean;
  /** The staff user who confirmed the rights; null / missing = nobody did. */
  confirmedBy: number | null;
  /**
   * Video & Reels: the sources of a rendered video (clips, music, logo). Every one must be usable too — withdrawing or
   * expiring a source makes the render unusable. Missing / null = an original file (no sources).
   */
  sources?: (UsableAsset | null)[] | null;
};
export type UnusableReason = "NOT_APPROVED" | "NOT_CONFIRMED_BY_PERSON" | "LICENCE_EXPIRED" | "NEEDS_LOCATION_STRIP" | "SOURCE_NOT_USABLE";

/** Why an asset may not be used publicly right now, or null when it may. Fail closed on anything unexpected. */
export function assetUnusableReason(asset: UsableAsset | null | undefined, now: number): UnusableReason | null {
  if (!asset || asset.status !== "APPROVED") return "NOT_APPROVED";
  if (!(Number(asset.confirmedBy) > 0)) return "NOT_CONFIRMED_BY_PERSON";
  if (asset.licenceExpiresAt !== null && asset.licenceExpiresAt !== undefined && !(Number(asset.licenceExpiresAt) > now)) return "LICENCE_EXPIRED";
  if (asset.needsLocationStrip !== false) return "NEEDS_LOCATION_STRIP";
  if (asset.sources && asset.sources.some((s) => !s || assetUnusableReason({ ...s, sources: null }, now) !== null)) return "SOURCE_NOT_USABLE";
  return null;
}

/**
 * THE gate for every public use (publisher, Content Studio, Ads): APPROVED by a person, licence not expired at `now`,
 * location removed. Other phases call this — never compare `status` themselves.
 */
export const isAssetUsable = (asset: UsableAsset | null | undefined, now: number): boolean => assetUnusableReason(asset, now) === null;

export type ScheduledUse = { kind: string; id: number; assetIds: number[] };
export type SweepResult = { expiredAssetIds: number[]; blocked: { kind: string; id: number; assetIds: number[] }[] };

/**
 * Licence-expiry sweep (pure). Returns the APPROVED assets whose licence has ended (→ mark EXPIRED) and the scheduled
 * items that use any asset not usable after the sweep (expired, withdrawn, pending, unknown id). It only RETURNS ids:
 * the caller (publisher / campaigns / ads in later phases) blocks them.
 */
export function expirySweep(assets: (UsableAsset & { id: number })[], scheduled: ScheduledUse[], now: number): SweepResult {
  const after = new Map<number, UsableAsset>();
  const expiredAssetIds: number[] = [];
  for (const a of assets) {
    const ends = a.licenceExpiresAt !== null && a.licenceExpiresAt !== undefined && !(Number(a.licenceExpiresAt) > now);
    if (a.status === "APPROVED" && ends) { expiredAssetIds.push(a.id); after.set(a.id, { ...a, status: assetTransition(a.status, "expire")! }); }
    else after.set(a.id, a);
  }
  const blocked = scheduled
    .map((s) => ({ kind: s.kind, id: s.id, assetIds: s.assetIds.filter((id) => !isAssetUsable(after.get(id), now)) }))
    .filter((s) => s.assetIds.length > 0);
  return { expiredAssetIds, blocked };
}

// ───────────────────────────── rights (people only) ─────────────────────────────

/** Fields that only a person may set, through the confirm-rights action (with audit). */
export const RIGHTS_FIELDS = ["creator", "source", "licence", "licenceExpiresAt", "peoplePictured", "consentRef", "status", "confirmedBy", "confirmedAt"] as const;

/** Removes every rights / consent field from a machine-made (AI, import, metadata) patch. */
export function stripRightsFields<T extends Record<string, unknown>>(patch: T): Omit<T, (typeof RIGHTS_FIELDS)[number]> {
  const out: Record<string, unknown> = { ...patch };
  for (const f of RIGHTS_FIELDS) delete out[f];
  return out as Omit<T, (typeof RIGHTS_FIELDS)[number]>;
}

export type RightsInput = {
  creator: string;
  source: string;
  licence: string;
  licenceExpiresAt: number | null;
  peoplePictured: PeoplePictured;
  consentRef: string;
  /** The person ticks «I checked this myself». */
  attested: boolean;
};
export type RightsError = "ACTOR_NOT_PERSON" | "ATTESTATION_REQUIRED" | "CREATOR_REQUIRED" | "SOURCE_REQUIRED" | "LICENCE_REQUIRED" | "PEOPLE_PICTURED_UNKNOWN" | "CONSENT_REQUIRED" | "LICENCE_ALREADY_EXPIRED" | "INVALID_TRANSITION";

/** Every reason a rights confirmation is refused (empty = accepted). People pictured must be answered yes / no. */
export function validateRightsConfirmation(currentStatus: string, input: RightsInput, actor: Actor, now: number): RightsError[] {
  const e: RightsError[] = [];
  if (actor.kind !== "staff" || !(Number(actor.id) > 0)) e.push("ACTOR_NOT_PERSON");
  if (assetTransition(currentStatus, "confirm") === null) e.push("INVALID_TRANSITION");
  if (input.attested !== true) e.push("ATTESTATION_REQUIRED");
  if (!String(input.creator ?? "").trim()) e.push("CREATOR_REQUIRED");
  if (!String(input.source ?? "").trim()) e.push("SOURCE_REQUIRED");
  if (!String(input.licence ?? "").trim()) e.push("LICENCE_REQUIRED");
  if (input.peoplePictured !== "yes" && input.peoplePictured !== "no") e.push("PEOPLE_PICTURED_UNKNOWN");
  if (input.peoplePictured === "yes" && !String(input.consentRef ?? "").trim()) e.push("CONSENT_REQUIRED");
  if (input.licenceExpiresAt !== null && !(Number(input.licenceExpiresAt) > now)) e.push("LICENCE_ALREADY_EXPIRED");
  return e;
}

/** Withdrawal: a person, from a non-final state. Stopping use is always allowed to whoever may manage assets. */
export function validateWithdrawal(currentStatus: string, actor: Actor): ("ACTOR_NOT_PERSON" | "INVALID_TRANSITION")[] {
  const e: ("ACTOR_NOT_PERSON" | "INVALID_TRANSITION")[] = [];
  if (actor.kind !== "staff" || !(Number(actor.id) > 0)) e.push("ACTOR_NOT_PERSON");
  if (assetTransition(currentStatus, "withdraw") === null) e.push("INVALID_TRANSITION");
  return e;
}

// ───────────────────────────── image metadata (EXIF / XMP) ─────────────────────────────

export type ImageFormat = "jpeg" | "png" | "webp" | "unknown";
export type ImageMetadata = {
  format: ImageFormat;
  dateTimeOriginal: string | null;
  make: string | null;
  model: string | null;
  artist: string | null;
  copyright: string | null;
  xmpCreator: string | null;
  xmpRights: string | null;
  xmpCreateDate: string | null;
  /** GPS IFD with entries, or XMP location / GPS fields. */
  hasLocation: boolean;
  /** Set when the container could not be walked safely: treat location as unknown. */
  parseError: string | null;
};

export function detectFormat(buf: Uint8Array): ImageFormat {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpeg";
  if (buf.length >= 8 && hex(buf.subarray(0, 8)) === "89504e470d0a1a0a") return "png";
  if (buf.length >= 12 && ascii(buf, 0, 4) === "RIFF" && ascii(buf, 8, 4) === "WEBP") return "webp";
  return "unknown";
}

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const ascii = (b: Uint8Array, off: number, len: number) => Buffer.from(b.subarray(off, off + len)).toString("latin1");
const clean = (s: string | null | undefined) => { const v = String(s ?? "").replace(/\0+/g, "").trim(); return v ? v.slice(0, 300) : null; };

type Tiff = { buf: Uint8Array; le: boolean };
const u16 = (t: Tiff, o: number) => (t.le ? t.buf[o] | (t.buf[o + 1] << 8) : (t.buf[o] << 8) | t.buf[o + 1]);
const u32 = (t: Tiff, o: number) => (t.le ? (t.buf[o] | (t.buf[o + 1] << 8) | (t.buf[o + 2] << 16)) + t.buf[o + 3] * 0x1000000 : t.buf[o] * 0x1000000 + ((t.buf[o + 1] << 16) | (t.buf[o + 2] << 8) | t.buf[o + 3]));
const TYPE_SIZE: Record<number, number> = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8 };

type IfdEntry = { tag: number; type: number; count: number; valueOffset: number; size: number; entryOffset: number };

function tiffOf(buf: Uint8Array): Tiff | null {
  if (buf.length < 8) return null;
  const order = ascii(buf, 0, 2);
  if (order !== "II" && order !== "MM") return null;
  const t: Tiff = { buf, le: order === "II" };
  return u16(t, 2) === 42 ? t : null;
}

/** Entries of the IFD at `off`, or null when it does not fit in the buffer. */
function readIfd(t: Tiff, off: number): IfdEntry[] | null {
  if (!(off >= 8 && off + 2 <= t.buf.length)) return null;
  const n = u16(t, off);
  if (off + 2 + n * 12 + 4 > t.buf.length) return null;
  const out: IfdEntry[] = [];
  for (let i = 0; i < n; i++) {
    const e = off + 2 + i * 12, type = u16(t, e + 2), count = u32(t, e + 4), size = (TYPE_SIZE[type] ?? 1) * count;
    const valueOffset = size <= 4 ? e + 8 : u32(t, e + 8);
    if (valueOffset + size > t.buf.length) return null;
    out.push({ tag: u16(t, e), type, count, valueOffset, size, entryOffset: e });
  }
  return out;
}

const asciiValue = (t: Tiff, e: IfdEntry | undefined) => (e && (e.type === 2 || e.type === 7 || e.type === 1) ? clean(Buffer.from(t.buf.subarray(e.valueOffset, e.valueOffset + e.size)).toString("utf8")) : null);
const longValue = (t: Tiff, e: IfdEntry | undefined) => (e ? (e.type === 3 ? u16(t, e.valueOffset) : u32(t, e.valueOffset)) : null);

type TiffInfo = Pick<ImageMetadata, "dateTimeOriginal" | "make" | "model" | "artist" | "copyright"> & { gpsEntries: number; gpsOffset: number | null; error: string | null };

function parseTiff(buf: Uint8Array): TiffInfo {
  const info: TiffInfo = { dateTimeOriginal: null, make: null, model: null, artist: null, copyright: null, gpsEntries: 0, gpsOffset: null, error: null };
  const t = tiffOf(buf);
  if (!t) return { ...info, error: "BAD_TIFF" };
  const ifd0 = readIfd(t, u32(t, 4));
  if (!ifd0) return { ...info, error: "BAD_IFD0" };
  const tag = (list: IfdEntry[], id: number) => list.find((e) => e.tag === id);
  info.make = asciiValue(t, tag(ifd0, 0x010f));
  info.model = asciiValue(t, tag(ifd0, 0x0110));
  info.artist = asciiValue(t, tag(ifd0, 0x013b));
  info.copyright = asciiValue(t, tag(ifd0, 0x8298));
  const dateTime = asciiValue(t, tag(ifd0, 0x0132));
  const exifPtr = longValue(t, tag(ifd0, 0x8769));
  if (exifPtr) {
    const exif = readIfd(t, exifPtr);
    if (!exif) info.error = "BAD_EXIF_IFD";
    else info.dateTimeOriginal = asciiValue(t, tag(exif, 0x9003)) ?? asciiValue(t, tag(exif, 0x9004));
  }
  info.dateTimeOriginal ??= dateTime;
  const gpsPtr = longValue(t, tag(ifd0, 0x8825));
  if (gpsPtr) {
    info.gpsOffset = gpsPtr;
    const gps = readIfd(t, gpsPtr);
    if (!gps) { info.error = "BAD_GPS_IFD"; info.gpsEntries = 1; } // unknown → assume location present
    else info.gpsEntries = gps.length;
  }
  return info;
}

/**
 * Empties the GPS IFD in place (same length): zeroes every out-of-line GPS value, then the IFD itself (entry count 0,
 * next-IFD 0) — a valid empty IFD, all other EXIF (copyright, artist, …) kept. Returns false when unsafe.
 */
function blankGpsInPlace(buf: Uint8Array): boolean {
  const t = tiffOf(buf);
  if (!t) return false;
  const info = parseTiff(buf);
  if (info.gpsOffset === null) return info.error === null;
  const gps = readIfd(t, info.gpsOffset);
  if (!gps) return false;
  for (const e of gps) if (e.size > 4) buf.fill(0, e.valueOffset, e.valueOffset + e.size);
  buf.fill(0, info.gpsOffset, info.gpsOffset + 2 + gps.length * 12 + 4);
  return parseTiff(buf).gpsEntries === 0;
}

const XMP_LOCATION = /GPS(?:Latitude|Longitude|Altitude|Position|Coordinates|DestLatitude|DestLongitude)|LocationShown|LocationCreated|Iptc4xmpCore:Location|Iptc4xmpExt:(?:City|ProvinceState|CountryName|Sublocation|WorldRegion)|photoshop:(?:City|State|Country)/;

function xmpField(xmp: string, name: string): string | null {
  const esc = name.replace(":", "\\:");
  const attr = new RegExp(`${esc}\\s*=\\s*"([^"]*)"`).exec(xmp);
  if (attr) return clean(decodeXml(attr[1]));
  const el = new RegExp(`<${esc}[^>]*>([\\s\\S]*?)</${esc}>`).exec(xmp);
  if (!el) return null;
  const li = /<rdf:li[^>]*>([\s\S]*?)<\/rdf:li>/.exec(el[1]);
  return clean(decodeXml((li ? li[1] : el[1]).replace(/<[^>]+>/g, "")));
}
const decodeXml = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&amp;/g, "&");

function applyXmp(meta: ImageMetadata, xmp: string) {
  meta.xmpCreator ??= xmpField(xmp, "dc:creator");
  meta.xmpRights ??= xmpField(xmp, "dc:rights");
  meta.xmpCreateDate ??= xmpField(xmp, "photoshop:DateCreated") ?? xmpField(xmp, "xmp:CreateDate") ?? xmpField(xmp, "exif:DateTimeOriginal");
  if (XMP_LOCATION.test(xmp)) meta.hasLocation = true;
}

function applyTiff(meta: ImageMetadata, buf: Uint8Array) {
  const i = parseTiff(buf);
  meta.dateTimeOriginal ??= i.dateTimeOriginal; meta.make ??= i.make; meta.model ??= i.model; meta.artist ??= i.artist; meta.copyright ??= i.copyright;
  if (i.gpsEntries > 0) meta.hasLocation = true;
  if (i.error) meta.parseError ??= i.error;
}

const EXIF_HEADER = "Exif\0\0";
const XMP_HEADER = "http://ns.adobe.com/xap/1.0/\0";
const XMP_EXT_HEADER = "http://ns.adobe.com/xmp/extension/\0";

type Segment = { marker: number; start: number; dataStart: number; end: number };
/** JPEG marker segments before the image data (SOS). Throws on a malformed stream. */
function jpegSegments(buf: Uint8Array): { segments: Segment[]; scanStart: number } {
  const segments: Segment[] = [];
  let p = 2;
  while (p < buf.length) {
    if (buf[p] !== 0xff) throw Error("BAD_JPEG_MARKER");
    let m = p + 1;
    while (m < buf.length && buf[m] === 0xff) m++;
    if (m >= buf.length) throw Error("BAD_JPEG_END");
    const marker = buf[m];
    if (marker === 0xd9 || marker === 0xda) return { segments, scanStart: p };
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) { p = m + 1; continue; }
    if (m + 3 > buf.length) throw Error("BAD_JPEG_LENGTH");
    const len = (buf[m + 1] << 8) | buf[m + 2];
    const end = m + 1 + len;
    if (len < 2 || end > buf.length) throw Error("BAD_JPEG_LENGTH");
    segments.push({ marker, start: p, dataStart: m + 3, end });
    p = end;
  }
  throw Error("BAD_JPEG_NO_SCAN");
}

type PngChunk = { type: string; start: number; dataStart: number; dataEnd: number; end: number };
function pngChunks(buf: Uint8Array): PngChunk[] {
  const out: PngChunk[] = [];
  let p = 8;
  while (p < buf.length) {
    if (p + 12 > buf.length) throw Error("BAD_PNG_CHUNK");
    const len = buf[p] * 0x1000000 + ((buf[p + 1] << 16) | (buf[p + 2] << 8) | buf[p + 3]);
    const type = ascii(buf, p + 4, 4), dataEnd = p + 8 + len, end = dataEnd + 4;
    if (end > buf.length) throw Error("BAD_PNG_CHUNK");
    out.push({ type, start: p, dataStart: p + 8, dataEnd, end });
    p = end;
    if (type === "IEND") break;
  }
  return out;
}

/** PNG text chunk → { keyword, text } (tEXt, zTXt, iTXt; compressed text inflated with node:zlib). */
function pngText(buf: Uint8Array, c: PngChunk): { keyword: string; text: string } | null {
  const d = Buffer.from(buf.subarray(c.dataStart, c.dataEnd));
  const z = d.indexOf(0);
  if (z < 1) return null;
  const keyword = d.subarray(0, z).toString("latin1");
  try {
    if (c.type === "tEXt") return { keyword, text: d.subarray(z + 1).toString("latin1") };
    if (c.type === "zTXt") return { keyword, text: inflateSync(d.subarray(z + 2)).toString("latin1") };
    if (c.type === "iTXt") {
      const compressed = d[z + 1] === 1;
      const lang = d.indexOf(0, z + 3), trans = lang < 0 ? -1 : d.indexOf(0, lang + 1);
      if (trans < 0) return null;
      const body = d.subarray(trans + 1);
      return { keyword, text: (compressed ? inflateSync(body) : body).toString("utf8") };
    }
  } catch { return null; }
  return null;
}

type RiffChunk = { fourcc: string; start: number; dataStart: number; dataEnd: number; end: number };
function webpChunks(buf: Uint8Array): RiffChunk[] {
  const out: RiffChunk[] = [];
  let p = 12;
  while (p < buf.length) {
    if (p + 8 > buf.length) throw Error("BAD_WEBP_CHUNK");
    const size = (buf[p + 4] | (buf[p + 5] << 8) | (buf[p + 6] << 16)) + buf[p + 7] * 0x1000000;
    const dataEnd = p + 8 + size, end = dataEnd + (size & 1);
    if (dataEnd > buf.length) throw Error("BAD_WEBP_CHUNK");
    out.push({ fourcc: ascii(buf, p, 4), start: p, dataStart: p + 8, dataEnd, end: Math.min(end, buf.length) });
    p = end;
  }
  return out;
}
const webpTiff = (b: Uint8Array) => (ascii(b, 0, 6) === EXIF_HEADER ? b.subarray(6) : b);

/** Reads date taken, camera, creator and copyright (EXIF + XMP) and whether the file carries a location. */
export function extractImageMetadata(input: Uint8Array): ImageMetadata {
  const buf = Uint8Array.from(input);
  const meta: ImageMetadata = { format: detectFormat(buf), dateTimeOriginal: null, make: null, model: null, artist: null, copyright: null, xmpCreator: null, xmpRights: null, xmpCreateDate: null, hasLocation: false, parseError: null };
  try {
    if (meta.format === "jpeg") {
      for (const s of jpegSegments(buf).segments) {
        if (s.marker !== 0xe1) continue;
        const head = ascii(buf, s.dataStart, 40);
        if (head.startsWith(EXIF_HEADER)) applyTiff(meta, buf.subarray(s.dataStart + 6, s.end));
        else if (head.startsWith(XMP_HEADER) || head.startsWith(XMP_EXT_HEADER)) applyXmp(meta, Buffer.from(buf.subarray(s.dataStart, s.end)).toString("utf8"));
      }
    } else if (meta.format === "png") {
      for (const c of pngChunks(buf)) {
        if (c.type === "eXIf") applyTiff(meta, buf.subarray(c.dataStart, c.dataEnd));
        else if (c.type === "tEXt" || c.type === "zTXt" || c.type === "iTXt") {
          const t = pngText(buf, c);
          if (!t) continue;
          if (t.keyword === "XML:com.adobe.xmp") applyXmp(meta, t.text);
          else if (t.keyword === "Author") meta.artist ??= clean(t.text);
          else if (t.keyword === "Copyright") meta.copyright ??= clean(t.text);
          else if (t.keyword === "Creation Time") meta.dateTimeOriginal ??= clean(t.text);
        }
      }
    } else if (meta.format === "webp") {
      for (const c of webpChunks(buf)) {
        if (c.fourcc === "EXIF") applyTiff(meta, webpTiff(buf.subarray(c.dataStart, c.dataEnd)));
        else if (c.fourcc === "XMP ") applyXmp(meta, Buffer.from(buf.subarray(c.dataStart, c.dataEnd)).toString("utf8"));
      }
    } else meta.parseError = "UNSUPPORTED_FORMAT";
  } catch (e) {
    meta.parseError = e instanceof Error ? e.message : "PARSE_FAILED";
  }
  return meta;
}

/** What the person sees pre-filled in the confirm form. Suggestions only: nothing here confirms any right. */
export function metadataSuggestions(m: ImageMetadata) {
  return {
    creator: m.artist ?? m.xmpCreator,
    copyright: m.copyright ?? m.xmpRights,
    takenAt: m.dateTimeOriginal ?? m.xmpCreateDate,
    device: [m.make, m.model].filter(Boolean).join(" ") || null,
  };
}

export type StripResult = { ok: true; data: Uint8Array; changed: boolean } | { ok: false; reason: string };

const concat = (parts: Uint8Array[]) => Uint8Array.from(Buffer.concat(parts.map((p) => Buffer.from(p))));

/**
 * A copy of the file without GPS / location, for public use. JPEG: the GPS IFD is emptied in place (other EXIF kept),
 * XMP segments with location are removed. PNG / WebP: eXIf / EXIF chunks with GPS and XMP chunks with location are
 * removed (WebP: RIFF size and VP8X flags fixed). The result is parsed again and must show no location; anything
 * unexpected → { ok:false } and the caller marks the asset `needsLocationStrip` (never usable).
 */
export function stripLocation(input: Uint8Array): StripResult {
  const buf = Uint8Array.from(input);
  const format = detectFormat(buf);
  let out: Uint8Array;
  try {
    if (format === "jpeg") {
      const { segments, scanStart } = jpegSegments(buf);
      const keep: Uint8Array[] = [buf.subarray(0, 2)];
      for (const s of segments) {
        if (s.marker === 0xe1) {
          const head = ascii(buf, s.dataStart, 40);
          if (head.startsWith(EXIF_HEADER)) {
            const seg = buf.slice(s.start, s.end);
            if (!blankGpsInPlace(seg.subarray(s.dataStart - s.start + 6))) return { ok: false, reason: "GPS_NOT_REMOVABLE" };
            keep.push(seg);
            continue;
          }
          if ((head.startsWith(XMP_HEADER) || head.startsWith(XMP_EXT_HEADER)) && XMP_LOCATION.test(Buffer.from(buf.subarray(s.dataStart, s.end)).toString("utf8"))) continue;
        }
        keep.push(buf.subarray(s.start, s.end));
      }
      keep.push(buf.subarray(scanStart));
      out = concat(keep);
    } else if (format === "png") {
      const keep: Uint8Array[] = [buf.subarray(0, 8)];
      for (const c of pngChunks(buf)) {
        if (c.type === "eXIf" && parseTiff(buf.subarray(c.dataStart, c.dataEnd)).gpsEntries > 0) continue;
        if (c.type === "tEXt" || c.type === "zTXt" || c.type === "iTXt") {
          const t = pngText(buf, c);
          if (!t && c.type !== "tEXt") continue; // unreadable compressed text: drop it rather than guess
          if (t?.keyword === "XML:com.adobe.xmp" && XMP_LOCATION.test(t.text)) continue;
        }
        keep.push(buf.subarray(c.start, c.end));
      }
      out = concat(keep);
    } else if (format === "webp") {
      const keep: Uint8Array[] = [];
      let droppedExif = false, droppedXmp = false;
      for (const c of webpChunks(buf)) {
        if (c.fourcc === "EXIF" && parseTiff(webpTiff(buf.subarray(c.dataStart, c.dataEnd))).gpsEntries > 0) { droppedExif = true; continue; }
        if (c.fourcc === "XMP " && XMP_LOCATION.test(Buffer.from(buf.subarray(c.dataStart, c.dataEnd)).toString("utf8"))) { droppedXmp = true; continue; }
        keep.push(buf.slice(c.start, c.end));
      }
      // VP8X comes first; flags for chunks dropped after it are fixed once everything is known.
      const vp8x = keep.find((k) => ascii(k, 0, 4) === "VP8X");
      if (vp8x && vp8x.length > 8) vp8x[8] &= ~((droppedExif ? 0x08 : 0) | (droppedXmp ? 0x04 : 0));
      const body = concat(keep), header = buf.slice(0, 12), size = body.length + 4;
      header[4] = size & 0xff; header[5] = (size >>> 8) & 0xff; header[6] = (size >>> 16) & 0xff; header[7] = (size >>> 24) & 0xff;
      out = concat([header, body]);
    } else return { ok: false, reason: "UNSUPPORTED_FORMAT" };
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : "STRIP_FAILED" };
  }
  const check = extractImageMetadata(out);
  if (check.parseError) return { ok: false, reason: check.parseError };
  if (check.hasLocation) return { ok: false, reason: "LOCATION_STILL_PRESENT" };
  return { ok: true, data: out, changed: Buffer.compare(Buffer.from(out), Buffer.from(buf)) !== 0 };
}

/** One call for a newly registered file: metadata (suggestions), and the public copy or the reason it cannot be made. */
export function prepareAssetFile(input: Uint8Array): { metadata: ImageMetadata; publicCopy: Uint8Array | null; changed: boolean; needsLocationStrip: boolean; stripReason: string | null } {
  const metadata = extractImageMetadata(input);
  const s = stripLocation(input);
  return s.ok
    ? { metadata, publicCopy: s.data, changed: s.changed, needsLocationStrip: false, stripReason: null }
    : { metadata, publicCopy: null, changed: false, needsLocationStrip: true, stripReason: s.reason };
}
