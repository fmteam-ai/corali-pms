// S2 · Media Asset & Rights Management: state machine, the isAssetUsable gate, the licence-expiry sweep, people-only
// rights confirmation, EXIF / XMP reading and GPS removal (fixtures built here, byte by byte), and the database layer
// on the real schema (PGlite): CHECKs, owner scoping, idempotent room-photo import, versions.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { crc32 } from "node:zlib";
import { PGlite } from "@electric-sql/pglite";
import {
  assetTransition, assetUnusableReason, expirySweep, extractImageMetadata, isAssetUsable, metadataSuggestions, prepareAssetFile,
  stripLocation, stripRightsFields, validateRightsConfirmation, validateWithdrawal, type RightsInput,
} from "../lib/marketing/assets-core.ts";
import { AssetError, assetHistory, confirmRights, getAsset, importRoomPhotos, listAssets, publicAssetFile, registerUpload, runExpirySweep, usableAsset, withdrawAsset, type Q } from "../lib/marketing/assets.ts";
import { can } from "../lib/security/permissions.ts";
import { APPROVAL_SOURCES, loadApprovals } from "../lib/approval-center-core.ts";

const DAY = 86_400_000;
const NOW = Date.UTC(2027, 4, 1, 12);
const staff = { kind: "staff" as const, id: 1 };
const approved = { status: "APPROVED", licenceExpiresAt: null, needsLocationStrip: false, confirmedBy: 1 };

// ───────────── fixtures: a tiny TIFF / JPEG / PNG / WebP writer ─────────────
type E = { tag: number; type: number; count: number; value: Buffer; ptr?: "exif" | "gps" };
const asciiE = (tag: number, s: string): E => ({ tag, type: 2, count: Buffer.byteLength(s) + 1, value: Buffer.from(`${s}\0`) });
const rationals = (le: boolean, ...pairs: [number, number][]) => { const b = Buffer.alloc(pairs.length * 8); pairs.forEach(([n, d], i) => { if (le) { b.writeUInt32LE(n, i * 8); b.writeUInt32LE(d, i * 8 + 4); } else { b.writeUInt32BE(n, i * 8); b.writeUInt32BE(d, i * 8 + 4); } }); return b; };

function tiff(ifds: { ifd0: E[]; exif?: E[]; gps?: E[] }, le = true): Buffer {
  const names = (["ifd0", "exif", "gps"] as const).filter((k) => ifds[k]);
  const sizeOf = (list: E[]) => 2 + list.length * 12 + 4 + list.reduce((s, e) => s + (e.value.length > 4 ? e.value.length + (e.value.length & 1) : 0), 0);
  const offset: Record<string, number> = {};
  let p = 8;
  for (const n of names) { offset[n] = p; p += sizeOf(ifds[n]!); }
  const b = Buffer.alloc(p);
  const w16 = (v: number, o: number) => (le ? b.writeUInt16LE(v, o) : b.writeUInt16BE(v, o));
  const w32 = (v: number, o: number) => (le ? b.writeUInt32LE(v, o) : b.writeUInt32BE(v, o));
  b.write(le ? "II" : "MM", 0, "latin1"); w16(42, 2); w32(8, 4);
  for (const n of names) {
    const list = [...ifds[n]!].sort((x, y) => x.tag - y.tag), at = offset[n];
    let data = at + 2 + list.length * 12 + 4;
    w16(list.length, at);
    list.forEach((e, i) => {
      const o = at + 2 + i * 12;
      w16(e.tag, o); w16(e.type, o + 2); w32(e.count, o + 4);
      if (e.ptr) w32(offset[e.ptr], o + 8);
      else if (e.value.length <= 4) e.value.copy(b, o + 8);
      else { w32(data, o + 8); e.value.copy(b, data); data += e.value.length + (e.value.length & 1); }
    });
    w32(0, at + 2 + list.length * 12);
  }
  return b;
}

function exifWithGps(le = true) {
  return tiff({
    ifd0: [asciiE(0x010f, "Canon"), asciiE(0x0110, "EOS R6"), asciiE(0x013b, "Maria Photographer"), asciiE(0x8298, "© Hotel Corali 2026"),
      { tag: 0x8769, type: 4, count: 1, value: Buffer.alloc(4), ptr: "exif" }, { tag: 0x8825, type: 4, count: 1, value: Buffer.alloc(4), ptr: "gps" }],
    exif: [asciiE(0x9003, "2026:07:14 18:30:00")],
    gps: [asciiE(0x0001, "N"), { tag: 0x0002, type: 5, count: 3, value: rationals(le, [37, 1], [1, 1], [3000, 100]) }, asciiE(0x0003, "E"), { tag: 0x0004, type: 5, count: 3, value: rationals(le, [25, 1], [16, 1], [1200, 100]) }],
  }, le);
}

const seg = (marker: number, payload: Buffer) => { const h = Buffer.alloc(4); h[0] = 0xff; h[1] = marker; h.writeUInt16BE(payload.length + 2, 2); return Buffer.concat([h, payload]); };
const SCAN = Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x12, 0x34, 0x56, 0xff, 0xd9]);
const jpeg = (...segments: Buffer[]) => Buffer.concat([Buffer.from([0xff, 0xd8]), ...segments, seg(0xdb, Buffer.alloc(65)), SCAN]);
const exifSeg = (t: Buffer) => seg(0xe1, Buffer.concat([Buffer.from("Exif\0\0", "latin1"), t]));
const xmpSeg = (xml: string) => seg(0xe1, Buffer.concat([Buffer.from("http://ns.adobe.com/xap/1.0/\0", "latin1"), Buffer.from(xml, "utf8")]));
const XMP_GPS = `<x:xmpmeta><rdf:RDF><rdf:Description exif:GPSLatitude="37,1.5N" exif:GPSLongitude="25,16.2E"><dc:creator><rdf:Seq><rdf:li>Nikos &amp; Co</rdf:li></rdf:Seq></dc:creator><dc:rights><rdf:Alt><rdf:li xml:lang="x-default">CC BY 4.0</rdf:li></rdf:Alt></dc:rights></rdf:Description></rdf:RDF></x:xmpmeta>`;

const chunk = (type: string, data: Buffer) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type, "latin1"), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td) >>> 0); return Buffer.concat([len, td, crc]); };
const png = (...chunks: Buffer[]) => Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", Buffer.from("0000000100000001080200000090", "hex").subarray(0, 13)), ...chunks, chunk("IDAT", Buffer.from([0x78, 0x9c, 0x63, 0, 0, 0, 1, 0, 1])), chunk("IEND", Buffer.alloc(0))]);
const riff = (fourcc: string, data: Buffer) => { const h = Buffer.alloc(8); h.write(fourcc, 0, "latin1"); h.writeUInt32LE(data.length, 4); return Buffer.concat([h, data, data.length & 1 ? Buffer.alloc(1) : Buffer.alloc(0)]); };
function webp(...chunks: Buffer[]) { const body = Buffer.concat([Buffer.from("WEBP", "latin1"), ...chunks]); const h = Buffer.alloc(8); h.write("RIFF", 0, "latin1"); h.writeUInt32LE(body.length, 4); return Buffer.concat([h, body]); }

// ───────────── state machine & gate ─────────────
test("transitions: PENDING_RIGHTS → APPROVED → EXPIRED / WITHDRAWN; WITHDRAWN is final", () => {
  assert.equal(assetTransition("PENDING_RIGHTS", "confirm"), "APPROVED");
  assert.equal(assetTransition("EXPIRED", "confirm"), "APPROVED", "a person may record a renewed licence");
  assert.equal(assetTransition("APPROVED", "expire"), "EXPIRED");
  for (const s of ["PENDING_RIGHTS", "APPROVED", "EXPIRED"]) assert.equal(assetTransition(s, "withdraw"), "WITHDRAWN");
  assert.equal(assetTransition("APPROVED", "confirm"), null);
  assert.equal(assetTransition("PENDING_RIGHTS", "expire"), null);
  for (const a of ["confirm", "expire", "withdraw"] as const) assert.equal(assetTransition("WITHDRAWN", a), null);
  assert.equal(assetTransition("bogus", "confirm"), null);
});

test("isAssetUsable: only APPROVED by a person, licence still valid, location removed (fail closed)", () => {
  assert.equal(isAssetUsable(approved, NOW), true);
  assert.equal(isAssetUsable({ ...approved, licenceExpiresAt: NOW + DAY }, NOW), true);
  assert.equal(assetUnusableReason({ ...approved, licenceExpiresAt: NOW }, NOW), "LICENCE_EXPIRED", "expiry at exactly now is expired");
  assert.equal(assetUnusableReason({ ...approved, licenceExpiresAt: NOW - 1 }, NOW), "LICENCE_EXPIRED");
  for (const s of ["PENDING_RIGHTS", "EXPIRED", "WITHDRAWN", "approved", ""]) assert.equal(assetUnusableReason({ ...approved, status: s }, NOW), "NOT_APPROVED", s);
  assert.equal(assetUnusableReason({ ...approved, confirmedBy: null }, NOW), "NOT_CONFIRMED_BY_PERSON");
  assert.equal(assetUnusableReason({ ...approved, confirmedBy: 0 }, NOW), "NOT_CONFIRMED_BY_PERSON");
  assert.equal(assetUnusableReason({ ...approved, needsLocationStrip: true }, NOW), "NEEDS_LOCATION_STRIP");
  assert.equal(isAssetUsable({ ...approved, needsLocationStrip: undefined as unknown as boolean }, NOW), false, "missing flag = not verified");
  assert.equal(isAssetUsable(null, NOW), false);
  assert.equal(isAssetUsable(undefined, NOW), false);
});

test("expiry sweep: expires ended licences and returns the scheduled items that would use an unusable asset", () => {
  const assets = [
    { id: 1, ...approved, licenceExpiresAt: NOW - DAY },
    { id: 2, ...approved, licenceExpiresAt: NOW + DAY },
    { id: 3, ...approved, status: "WITHDRAWN" },
    { id: 4, ...approved },
  ];
  const r = expirySweep(assets, [
    { kind: "social_post", id: 10, assetIds: [1, 2] }, { kind: "social_post", id: 11, assetIds: [2, 4] },
    { kind: "ad", id: 12, assetIds: [3] }, { kind: "social_post", id: 13, assetIds: [99] },
  ], NOW);
  assert.deepEqual(r.expiredAssetIds, [1]);
  assert.deepEqual(r.blocked, [{ kind: "social_post", id: 10, assetIds: [1] }, { kind: "ad", id: 12, assetIds: [3] }, { kind: "social_post", id: 13, assetIds: [99] }]);
});

// ───────────── people-only rights ─────────────
const rights: RightsInput = { creator: "Maria P.", source: "Own photographer", licence: "Work contract 2026", licenceExpiresAt: null, peoplePictured: "no", consentRef: "", attested: true };

test("rights: only a person confirms; people pictured must be answered; consent when people are pictured", () => {
  assert.deepEqual(validateRightsConfirmation("PENDING_RIGHTS", rights, staff, NOW), []);
  assert.ok(validateRightsConfirmation("PENDING_RIGHTS", rights, { kind: "ai", id: 1 }, NOW).includes("ACTOR_NOT_PERSON"), "the AI never confirms");
  assert.ok(validateRightsConfirmation("PENDING_RIGHTS", rights, { kind: "system", id: null }, NOW).includes("ACTOR_NOT_PERSON"));
  assert.ok(validateRightsConfirmation("PENDING_RIGHTS", rights, { kind: "staff", id: null }, NOW).includes("ACTOR_NOT_PERSON"));
  assert.ok(validateRightsConfirmation("PENDING_RIGHTS", { ...rights, peoplePictured: "unknown" }, staff, NOW).includes("PEOPLE_PICTURED_UNKNOWN"));
  assert.ok(validateRightsConfirmation("PENDING_RIGHTS", { ...rights, peoplePictured: "yes" }, staff, NOW).includes("CONSENT_REQUIRED"));
  assert.deepEqual(validateRightsConfirmation("PENDING_RIGHTS", { ...rights, peoplePictured: "yes", consentRef: "Φάκελος GDPR #12" }, staff, NOW), []);
  assert.deepEqual(validateRightsConfirmation("PENDING_RIGHTS", { ...rights, creator: " ", source: "", licence: "", attested: false }, staff, NOW).sort(), ["ATTESTATION_REQUIRED", "CREATOR_REQUIRED", "LICENCE_REQUIRED", "SOURCE_REQUIRED"]);
  assert.ok(validateRightsConfirmation("PENDING_RIGHTS", { ...rights, licenceExpiresAt: NOW - 1 }, staff, NOW).includes("LICENCE_ALREADY_EXPIRED"));
  assert.ok(validateRightsConfirmation("APPROVED", rights, staff, NOW).includes("INVALID_TRANSITION"));
  assert.deepEqual(validateWithdrawal("APPROVED", staff), []);
  assert.deepEqual(validateWithdrawal("WITHDRAWN", { kind: "ai", id: 2 }), ["ACTOR_NOT_PERSON", "INVALID_TRANSITION"]);
  const machine = stripRightsFields({ title: "Sunset", creator: "AI guess", consentRef: "yes", peoplePictured: "no", status: "APPROVED", confirmedBy: 1, licence: "x" });
  assert.deepEqual(machine, { title: "Sunset" }, "a machine-made patch keeps no rights / consent field");
});

// ───────────── EXIF / XMP and GPS removal ─────────────
test("JPEG EXIF: date taken, camera, artist, copyright; GPS emptied in place, other EXIF kept", () => {
  for (const le of [true, false]) {
    const file = jpeg(exifSeg(exifWithGps(le)));
    const m = extractImageMetadata(file);
    assert.equal(m.format, "jpeg");
    assert.equal(m.parseError, null);
    assert.equal(m.dateTimeOriginal, "2026:07:14 18:30:00");
    assert.equal(m.make, "Canon"); assert.equal(m.model, "EOS R6");
    assert.equal(m.artist, "Maria Photographer"); assert.equal(m.copyright, "© Hotel Corali 2026");
    assert.equal(m.hasLocation, true, `GPS found (${le ? "II" : "MM"})`);
    assert.deepEqual(metadataSuggestions(m), { creator: "Maria Photographer", copyright: "© Hotel Corali 2026", takenAt: "2026:07:14 18:30:00", device: "Canon EOS R6" });

    const s = stripLocation(file);
    assert.ok(s.ok, JSON.stringify(s));
    assert.equal(s.changed, true);
    assert.equal(s.data.length, file.length, "same length: the GPS IFD is emptied, nothing shifts");
    const after = extractImageMetadata(s.data);
    assert.equal(after.hasLocation, false);
    assert.equal(after.parseError, null);
    assert.equal(after.artist, "Maria Photographer", "creator / copyright stay in the file");
    assert.equal(Buffer.from(s.data).includes(rationals(le, [37, 1], [1, 1], [3000, 100])), false, "the coordinates are gone from the bytes");
    assert.deepEqual(Buffer.from(s.data).subarray(-SCAN.length), SCAN, "image data untouched");
    const again = stripLocation(s.data);
    assert.ok(again.ok && again.changed === false, "idempotent");
  }
});

test("JPEG XMP: creator / rights read; an XMP segment with location is removed", () => {
  const file = jpeg(xmpSeg(XMP_GPS));
  const m = extractImageMetadata(file);
  assert.equal(m.xmpCreator, "Nikos & Co");
  assert.equal(m.xmpRights, "CC BY 4.0");
  assert.equal(m.hasLocation, true);
  const s = stripLocation(file);
  assert.ok(s.ok);
  assert.equal(Buffer.from(s.data).includes(Buffer.from("GPSLatitude")), false);
  assert.equal(extractImageMetadata(s.data).hasLocation, false);
  const plain = jpeg(xmpSeg(`<x:xmpmeta><dc:creator><rdf:Seq><rdf:li>A</rdf:li></rdf:Seq></dc:creator></x:xmpmeta>`));
  const sp = stripLocation(plain);
  assert.ok(sp.ok && sp.changed === false, "XMP without location is kept as is");
});

test("unsafe files are never made public: broken GPS IFD, truncated JPEG, unknown format", () => {
  const t = exifWithGps();
  // Point the GPS IFD past the end of the TIFF.
  const broken = Buffer.from(t);
  const ifd0Count = broken.readUInt16LE(8);
  for (let i = 0; i < ifd0Count; i++) { const o = 10 + i * 12; if (broken.readUInt16LE(o) === 0x8825) broken.writeUInt32LE(60_000, o + 8); }
  const bad = jpeg(exifSeg(broken));
  assert.equal(extractImageMetadata(bad).hasLocation, true, "unreadable GPS IFD counts as location present");
  assert.equal(stripLocation(bad).ok, false);
  const p = prepareAssetFile(bad);
  assert.equal(p.needsLocationStrip, true); assert.equal(p.publicCopy, null);

  const truncated = Buffer.from(jpeg(exifSeg(t))).subarray(0, 30);
  assert.equal(stripLocation(truncated).ok, false);
  assert.ok(extractImageMetadata(truncated).parseError);
  const gif = Buffer.from("GIF89a....................................", "latin1");
  assert.deepEqual(stripLocation(gif), { ok: false, reason: "UNSUPPORTED_FORMAT" });
  assert.equal(prepareAssetFile(gif).needsLocationStrip, true);
});

test("PNG: eXIf with GPS removed, tEXt author / copyright read, XMP with location removed", () => {
  const file = png(chunk("eXIf", exifWithGps()), chunk("tEXt", Buffer.from("Copyright\0Hotel Corali", "latin1")), chunk("iTXt", Buffer.concat([Buffer.from("XML:com.adobe.xmp\0\0\0\0\0", "latin1"), Buffer.from(XMP_GPS)])));
  const m = extractImageMetadata(file);
  assert.equal(m.format, "png");
  assert.equal(m.artist, "Maria Photographer");
  assert.equal(m.copyright, "© Hotel Corali 2026", "EXIF first, then tEXt");
  assert.equal(m.xmpCreator, "Nikos & Co");
  assert.equal(m.hasLocation, true);
  const s = stripLocation(file);
  assert.ok(s.ok, JSON.stringify(s));
  const after = extractImageMetadata(s.data);
  assert.equal(after.hasLocation, false);
  assert.equal(after.copyright, "Hotel Corali", "tEXt kept");
  assert.equal(Buffer.from(s.data).includes(Buffer.from("eXIf")), false);
});

test("WebP: EXIF chunk with GPS removed, VP8X EXIF flag cleared, RIFF size fixed", () => {
  const vp8x = Buffer.alloc(10); vp8x[0] = 0x08;
  const file = webp(riff("VP8X", vp8x), riff("VP8L", Buffer.from([0x2f, 0, 0, 0, 0])), riff("EXIF", exifWithGps()));
  assert.equal(extractImageMetadata(file).hasLocation, true);
  const s = stripLocation(file);
  assert.ok(s.ok, JSON.stringify(s));
  const out = Buffer.from(s.data);
  assert.equal(out.readUInt32LE(4), out.length - 8);
  assert.equal(out[20] & 0x08, 0, "EXIF flag cleared");
  assert.equal(out.includes(Buffer.from("EXIF")), false);
  assert.equal(extractImageMetadata(out).hasLocation, false);
});

// ───────────── database layer on the real schema ─────────────
async function setup() {
  const d = new PGlite();
  await d.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const q: Q = async (sql, params) => ({ rows: (await d.query(sql, params)).rows as Record<string, unknown>[] });
  await d.query(`INSERT INTO pms_staff_users(id,owner_id,username,display_name,email,password_hash,totp_secret,role,active,created_at,updated_at) VALUES(1,'hotel-corali','maria','Μαρία','m@x','h','','admin',1,1,1)`);
  return { d, q };
}
const dataUrl = (b: Buffer, mime = "image/jpeg") => `data:${mime};base64,${b.toString("base64")}`;

test("schema: the database refuses APPROVED without a person's confirmation and the required facts", async () => {
  const { d } = await setup();
  await d.exec(readFileSync("server/postgres-schema.sql", "utf8")); // idempotent
  const ins = (extra: string, vals: string) => d.query(`INSERT INTO marketing_assets(owner_id,origin,origin_ref,status,needs_location_strip,created_at,updated_at${extra}) VALUES('o','upload','x','APPROVED',false,1,1${vals})`);
  await assert.rejects(ins("", ""), /marketing_assets_approved_by_person/);
  await assert.rejects(ins(",creator,source,licence,people_pictured", ",'a','b','c','no'"), /marketing_assets_approved_by_person/, "no confirmed_by");
  await assert.rejects(ins(",creator,source,licence,people_pictured,confirmed_by,confirmed_at", ",'a','b','c','unknown',1,1"), /marketing_assets_approved_by_person/, "people unknown");
  await assert.rejects(ins(",creator,source,licence,people_pictured,confirmed_by,confirmed_at", ",'a','b','c','yes',1,1"), /marketing_assets_consent/, "people yes without consent");
  await ins(",creator,source,licence,people_pictured,confirmed_by,confirmed_at", ",'a','b','c','no',1,1");
  await assert.rejects(d.query(`INSERT INTO asset_versions(owner_id,asset_id,version,change,status,actor_kind,snapshot_json,created_at) SELECT 'o',id,9,'rights_confirmed','APPROVED','system','{}',1 FROM marketing_assets LIMIT 1`), /check/i, "a system actor never confirms rights");
});

test("db: register → confirm (person) → usable; owner scoping; AI refused; duplicate; withdraw; history", async () => {
  const { d, q } = await setup();
  const file = jpeg(exifSeg(exifWithGps()));
  await assert.rejects(registerUpload(q, "hotel-corali", { kind: "ai", id: 1 }, { title: "x", dataUrl: dataUrl(file) }, NOW), (e: AssetError) => e.code === "ACTOR_NOT_PERSON");
  await assert.rejects(registerUpload(q, "hotel-corali", staff, { title: "x", dataUrl: dataUrl(Buffer.from("not an image at all, just some text here"), "image/png") }, NOW), (e: AssetError) => e.code === "INVALID_FILE");
  const a = await registerUpload(q, "hotel-corali", staff, { title: "Ηλιοβασίλεμα", dataUrl: dataUrl(file) }, NOW);
  assert.equal(a.status, "PENDING_RIGHTS");
  assert.equal(a.creator, "", "metadata never fills a rights field");
  assert.equal(a.suggestions?.creator, "Maria Photographer", "…it is only a suggestion");
  assert.equal(a.hasLocation, true); assert.equal(a.needsLocationStrip, false);
  assert.equal(a.usable, false); assert.equal(a.unusableReason, "NOT_APPROVED");
  await assert.rejects(registerUpload(q, "hotel-corali", staff, { title: "again", dataUrl: dataUrl(file) }, NOW), (e: AssetError) => e.code === "ALREADY_REGISTERED" && e.details[0] === String(a.id));
  assert.equal(await publicAssetFile(q, "hotel-corali", a.id, NOW), null, "nothing is handed out before approval");

  // Another owner sees nothing and can change nothing.
  assert.deepEqual(await listAssets(q, "other-hotel", NOW), []);
  assert.equal(await getAsset(q, "other-hotel", a.id, NOW), null);
  await assert.rejects(confirmRights(q, "other-hotel", a.id, staff, rights, NOW), (e: AssetError) => e.code === "NOT_FOUND");
  await assert.rejects(withdrawAsset(q, "other-hotel", a.id, staff, "", NOW), (e: AssetError) => e.code === "NOT_FOUND");

  await assert.rejects(confirmRights(q, "hotel-corali", a.id, { kind: "ai", id: 1 }, rights, NOW), (e: AssetError) => e.code === "ACTOR_NOT_PERSON");
  await assert.rejects(confirmRights(q, "hotel-corali", a.id, staff, { ...rights, peoplePictured: "yes" }, NOW), (e: AssetError) => e.details.includes("CONSENT_REQUIRED"));
  const ok = await confirmRights(q, "hotel-corali", a.id, staff, { ...rights, licenceExpiresAt: NOW + 30 * DAY }, NOW);
  assert.equal(ok.status, "APPROVED"); assert.equal(ok.confirmedBy, 1); assert.equal(ok.confirmedByName, "Μαρία");
  assert.equal(ok.usable, true);
  assert.ok(await usableAsset(q, "hotel-corali", a.id, NOW));
  assert.equal(await usableAsset(q, "other-hotel", a.id, NOW), null);
  const pub = await publicAssetFile(q, "hotel-corali", a.id, NOW);
  assert.ok(pub); assert.equal(extractImageMetadata(pub.bytes).hasLocation, false, "the public copy carries no GPS");
  assert.equal(extractImageMetadata(pub.bytes).artist, "Maria Photographer");
  assert.equal((await getAsset(q, "hotel-corali", a.id, NOW + 31 * DAY))?.usable, false, "the gate checks expiry even before the sweep runs");

  const w = await withdrawAsset(q, "hotel-corali", a.id, staff, "Ο φωτογράφος ζήτησε απόσυρση", NOW + DAY);
  assert.equal(w.status, "WITHDRAWN"); assert.equal(w.usable, false);
  await assert.rejects(withdrawAsset(q, "hotel-corali", a.id, staff, "", NOW + DAY), (e: AssetError) => e.code === "INVALID_TRANSITION");
  await assert.rejects(confirmRights(q, "hotel-corali", a.id, staff, rights, NOW + DAY), (e: AssetError) => e.code === "INVALID_TRANSITION");
  assert.deepEqual((await assetHistory(q, "hotel-corali", a.id)).map((h) => [h.version, h.change, h.status, h.actorKind, h.actorId]), [[1, "registered", "PENDING_RIGHTS", "staff", 1], [2, "rights_confirmed", "APPROVED", "staff", 1], [3, "withdrawn", "WITHDRAWN", "staff", 1]]);
  assert.equal(((await d.query(`SELECT count(*)::int n FROM asset_versions WHERE owner_id='other-hotel'`)).rows[0] as { n: number }).n, 0);
});

test("db: a file whose location cannot be removed is stored but can never be approved", async () => {
  const { q } = await setup();
  const t = Buffer.from(exifWithGps());
  for (let i = 0; i < t.readUInt16LE(8); i++) { const o = 10 + i * 12; if (t.readUInt16LE(o) === 0x8825) t.writeUInt32LE(60_000, o + 8); }
  const a = await registerUpload(q, "hotel-corali", staff, { title: "broken", dataUrl: dataUrl(jpeg(exifSeg(t))) }, NOW);
  assert.equal(a.needsLocationStrip, true); assert.equal(a.unusableReason, "NOT_APPROVED");
  await assert.rejects(confirmRights(q, "hotel-corali", a.id, staff, rights, NOW), (e: AssetError) => e.code === "NEEDS_LOCATION_STRIP");
});

test("db: room photos import as PENDING_RIGHTS, idempotent, per owner; expiry sweep expires and lists posts", async () => {
  const { d, q } = await setup();
  await d.query(`INSERT INTO rooms(id,owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES(5,'hotel-corali','101','double',2,1,10000,'available'),(6,'other-hotel','201','double',2,1,10000,'available')`);
  const photo = jpeg(exifSeg(exifWithGps())).toString("base64");
  await d.query(`INSERT INTO room_photos(id,owner_id,room_id,mime,data_base64,byte_size,created_at) VALUES(40,'hotel-corali',5,'image/jpeg',$1,10,1),(41,'hotel-corali',5,'image/jpeg',$2,10,1),(42,'other-hotel',6,'image/jpeg',$2,10,1)`, [photo, jpeg().toString("base64")]);
  assert.equal(((await d.query(`SELECT count(*)::int n FROM marketing_assets`)).rows[0] as { n: number }).n, 0, "nothing imported by the schema / migrate");
  assert.deepEqual(await importRoomPhotos(q, "hotel-corali", staff, NOW), { imported: 2, skipped: 0 });
  assert.deepEqual(await importRoomPhotos(q, "hotel-corali", staff, NOW), { imported: 0, skipped: 0 }, "second click imports nothing");
  await assert.rejects(importRoomPhotos(q, "hotel-corali", { kind: "system", id: null }, NOW), (e: AssetError) => e.code === "ACTOR_NOT_PERSON");
  const list = await listAssets(q, "hotel-corali", NOW);
  assert.deepEqual(list.map((a) => [a.originRef, a.status]).sort(), [["room_photo:40", "PENDING_RIGHTS"], ["room_photo:41", "PENDING_RIGHTS"]]);
  assert.equal(list.find((a) => a.originRef === "room_photo:40")!.previewUrl, "/api/public/room-photos/40");
  assert.deepEqual(await listAssets(q, "other-hotel", NOW), [], "another owner's photos are not imported");

  // Approval Center lists what waits for rights.
  assert.ok(APPROVAL_SOURCES.some((s) => s.key === "asset_rights" && s.permission === "marketing.draft"));
  const rows = await loadApprovals(q, "hotel-corali", (p) => p === "marketing.draft", "el", NOW);
  assert.deepEqual(rows.map((r) => [r.key, r.count, r.error]), [["asset_rights", 2, false]]);

  const a40 = list.find((a) => a.originRef === "room_photo:40")!, a41 = list.find((a) => a.originRef === "room_photo:41")!;
  await confirmRights(q, "hotel-corali", a40.id, staff, { ...rights, licenceExpiresAt: NOW + DAY }, NOW);
  await confirmRights(q, "hotel-corali", a41.id, staff, rights, NOW);
  await d.query(`INSERT INTO social_posts(id,owner_id,channels,caption,image_url,scheduled_at,status,created_by,created_at,updated_at) VALUES
    (1,'hotel-corali','["facebook"]','a','https://corali.example/api/public/room-photos/40',$1,'approved',1,1,1),
    (2,'hotel-corali','["facebook"]','b','https://corali.example/api/public/room-photos/41',$1,'approved',1,1,1),
    (3,'hotel-corali','["facebook"]','c','https://corali.example/api/public/room-photos/40',$1,'published',1,1,1),
    (4,'other-hotel','["facebook"]','d','https://corali.example/api/public/room-photos/40',$1,'approved',1,1,1)`, [NOW + 5 * DAY]);
  assert.deepEqual(await runExpirySweep(q, "hotel-corali", NOW), { expiredAssetIds: [], blockedSocialPostIds: [] });
  const later = NOW + 2 * DAY;
  assert.deepEqual(await runExpirySweep(q, "hotel-corali", later), { expiredAssetIds: [a40.id], blockedSocialPostIds: [1] }, "only the unpublished post of this owner using the expired photo");
  assert.deepEqual(await runExpirySweep(q, "hotel-corali", later), { expiredAssetIds: [], blockedSocialPostIds: [1] }, "sweep is idempotent; the post stays blocked");
  const e = await getAsset(q, "hotel-corali", a40.id, later);
  assert.equal(e?.status, "EXPIRED"); assert.equal(e?.expiredAt, later);
  assert.deepEqual((await assetHistory(q, "hotel-corali", a40.id)).at(-1), { version: 3, change: "expired", status: "EXPIRED", actorKind: "system", actorId: null, actor: null, at: later });
  // A person records a renewed licence.
  const renewed = await confirmRights(q, "hotel-corali", a40.id, staff, { ...rights, licenceExpiresAt: later + 365 * DAY }, later);
  assert.equal(renewed.usable, true);
  assert.equal((await getAsset(q, "hotel-corali", a41.id, later))?.usable, true);
});

// ───────────── permissions & route wiring ─────────────
test("permissions: marketing.* per plan §2 — approve / spend owner only", () => {
  for (const p of ["marketing.draft", "marketing.approve", "marketing.spend", "marketing.inbox", "marketing.analytics", "marketing.killswitch"] as const) assert.equal(can("owner", p), true, p);
  assert.equal(can("admin", "marketing.draft"), true);
  assert.equal(can("admin", "marketing.approve"), false);
  assert.equal(can("admin", "marketing.spend"), false);
  assert.equal(can("admin", "marketing.killswitch"), true);
  assert.equal(can("reception", "marketing.inbox"), true);
  assert.equal(can("reception", "marketing.draft"), false);
  assert.equal(can("readonly", "marketing.analytics"), true);
  assert.equal(can("readonly", "marketing.draft"), false);
  for (const r of ["housekeeping", "staff"] as const) assert.equal(can(r, "marketing.draft"), false, r);
});

test("route: strict input (no rights field outside «confirm»), marketing.draft, owner from the session, audited", () => {
  const src = readFileSync("app/api/pms/marketing/assets/route.ts", "utf8");
  assert.match(src, /export const POST = audited\("marketing_asset", handlePOST/);
  assert.match(src, /requireApiUser\("marketing\.draft"\)/);
  assert.equal((src.match(/z\.strictObject\(/g) ?? []).length, 4, "every action schema is strict");
  assert.match(src, /const actor: Actor = \{ kind: "staff", id: u\.id \}/, "the actor is always the signed-in person");
  assert.doesNotMatch(src, /x\.ownerId|body\.ownerId/, "owner comes from the session, never the request");
  assert.match(readFileSync("app/pms/layout.tsx", "utf8"), /\/pms\/marketing\/assets",label:"nav\.marketingAssets",permission:"marketing\.draft"/);
});
