// Corali TV 1.29 (owner approval 12/12/2026): the TV's whole Android language from the PMS — el / en, with read-back,
// a 15′ test → VERIFIED, and the automatic language of a stay ONLY once verified. Owner 15/12/2026: the six PMS
// languages by the guest's country (fr / de / it / es on Corali TV ≥ 1.31), check-out and an empty room → English. Pure rules + the real schema (PGlite) + the Android allow-list source.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { generateKeyPairSync, sign } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import * as tv2 from "../scripts/tv2.mjs";
import { CAPABILITIES, COMMAND_CAPABILITY, signedMessage, deviceIdOf } from "../scripts/tv2-core.mjs";
import { ALL_COMMANDS, appRunsLanguage, autoLanguageDecision, countryTvLanguage, guestTvLanguage, HOTEL_TV_LANGUAGE, LANGUAGE_TAGS, LANGUAGE_VALUES, languageForApp, languageOfValue, reportStatus, TV_LANGUAGES } from "../scripts/tv-command-core.mjs";

test("L1. command → capability «language» (not critical); values el=1 … es=6; part of the trials", () => {
  assert.equal(COMMAND_CAPABILITY.SET_LANGUAGE, "language");
  assert.deepEqual(CAPABILITIES.language, { critical: false, mechanisms: ["self_adb_locale"] });
  assert.ok(ALL_COMMANDS.includes("SET_LANGUAGE"));
  assert.deepEqual([LANGUAGE_VALUES.el, LANGUAGE_VALUES.en, languageOfValue(1), languageOfValue(2)], [1, 2, "el", "en"]);
  assert.deepEqual(TV_LANGUAGES, ["el", "en", "fr", "de", "it", "es"], "the PMS languages");
  assert.deepEqual(TV_LANGUAGES.map((l) => LANGUAGE_VALUES[l]), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(TV_LANGUAGES.map((l) => LANGUAGE_TAGS[l]), ["el-GR", "en-US", "fr-FR", "de-DE", "it-IT", "es-ES"]);
  assert.deepEqual([3, 4, 5, 6, 0, 7, null, "x"].map(languageOfValue), ["fr", "de", "it", "es", null, null, null, null]);
  assert.ok(tv2.TRIAL_CAPABILITIES.includes("language"));
  const trial = { language: { start: Date.now(), until: Date.now() + 60_000, mechanism: "self_adb_locale" } };
  assert.equal(tv2.trialAllows(trial, "SET_LANGUAGE"), true);
  assert.equal(tv2.trialAllows(trial, "MENU_UNLOCK"), false, "a language test opens nothing else");
});

test("L2. EXECUTED only with the read-back language = the requested one; proof of a test = a real change", () => {
  const d = (value: number) => ({ status: "DELIVERED", command: "SET_LANGUAGE", value, cap: null });
  assert.equal(reportStatus(d(2), { status: "EXECUTED", locale: "en-US" }), "EXECUTED");
  assert.equal(reportStatus(d(1), { status: "EXECUTED", locale: "el-GR" }), "EXECUTED");
  assert.equal(reportStatus(d(1), { status: "EXECUTED", locale: "en-US" }), "FAILED", "the TV says done but still English");
  assert.equal(reportStatus(d(2), { status: "EXECUTED" }), "FAILED", "no read-back → not success");
  assert.equal(reportStatus(d(9), { status: "EXECUTED", locale: "en-US" }), "FAILED", "unknown value");
  assert.equal(reportStatus(d(2), { status: "FAILED", error: "LANGUAGE_NOT_SUPPORTED" }), "FAILED");
  assert.equal(tv2.trialProof("language", [{ command: "SET_LANGUAGE", value: 2, result_text: "before=el-GR after=en-US" }]), true);
  assert.equal(tv2.trialProof("language", [{ command: "SET_LANGUAGE", value: 2, result_text: "before=en-US after=en-US" }]), false, "no change proves nothing");
  assert.equal(tv2.trialProof("language", [{ command: "SET_LANGUAGE", value: 1, result_text: "before=el-GR after=en-US" }]), false, "not the requested one");
  assert.equal(tv2.trialProof("language", []), false);
});

test("L3. automatic choice: the language of the guest's country (6 languages), else the booking's; check-out → English; once per stay event", () => {
  // no country: the booking language when it is one of the 6, otherwise English
  for (const [g, want] of [["el", "el"], ["EL", "el"], ["el-GR", "el"], ["en", "en"], ["de", "de"], ["fr", "fr"], ["it-IT", "it"], ["es", "es"], ["ru", "en"], [null, "en"], ["", "en"], ["x", "en"]]) assert.equal(guestTvLanguage(g), want, String(g));
  assert.deepEqual(autoLanguageDecision({ id: 7, guestLanguage: "de" }, { id: 3 }), { key: "in:7", lang: "de" }, "a stay wins over an older check-out");
  assert.equal(HOTEL_TV_LANGUAGE, "en", "owner 15/12/2026: «στο check out θα γυρίζει στα Αγγλικά»");
  assert.deepEqual(autoLanguageDecision(null, { id: 7 }), { key: "out:7", lang: "en" }, "check-out → English");
  assert.equal(autoLanguageDecision({ id: 7, guestLanguage: "en" }, null, new Set(["in:7"])), null, "never twice (a staff change in the stay stays)");
  assert.equal(autoLanguageDecision(null, null), null);
  // owner 15/12/2026: the country decides when the booking has one (a Spaniard or a Mexican → Español)
  for (const [lang, country, want] of [
    ["en", "GR", "el"], ["en", "Ελλάδα", "el"], ["en", "Greece", "el"], ["en", "CY", "el"], ["el", "ES", "es"], ["el", "MX", "es"], ["en", "AR", "es"], ["en", "CO", "es"],
    ["en", "España", "es"], ["en", "Mexico", "es"], ["el", "FR", "fr"], ["en", "BE", "en"], ["en", "DE", "de"], ["en", "AT", "de"], ["en", "CH", "de"], ["en", "IT", "it"],
    ["en", "SM", "it"], ["el", "GB", "en"], ["el", "US", "en"], ["el", "RU", "en"], ["el", "DE", "de"], ["en", "", "en"], ["el", "", "el"], ["el", null, "el"], ["de", null, "de"],
  ] as const) assert.equal(guestTvLanguage(lang, country), want, `${lang}/${country}`);
  assert.equal(countryTvLanguage("mx"), "es", "case-insensitive");
  assert.deepEqual(autoLanguageDecision({ id: 10, guestLanguage: "el", guestCountry: "MX" }, null), { key: "in:10", lang: "es" }, "Mexico → Español");
  assert.deepEqual(autoLanguageDecision({ id: 9, guestLanguage: "en", guestCountry: "GR" }, null), { key: "in:9", lang: "el" });
});

test("L3b. app versions: el / en from 1.29 (versionCode 30), fr / de / it / es only from 1.31 (32) — older apps get English", () => {
  for (const [v, l, want] of [[30, "el", true], [30, "en", true], [30, "es", false], [31, "fr", false], [32, "es", true], [32, "de", true], [null, "el", false], [29, "el", false], [32, "ru", false]] as const) assert.equal(appRunsLanguage(v, l), want, `${v}/${l}`);
  assert.equal(languageForApp("es", 31), "en", "1.30 knows el / en only → English");
  assert.equal(languageForApp("es", 32), "es");
  assert.equal(languageForApp("el", 31), "el");
  assert.equal(languageForApp("el", null), "el", "verified language capability = ≥ 1.29: Greek always runs");
  assert.equal(languageForApp("fr", null), "en", "unknown version: never a value the app may not know");
});

// ───────────── the real schema ─────────────
const o = "hotel-corali", origin = "https://booking.example";
type Row = Record<string, unknown>;
async function fresh() {
  const db = new PGlite();
  await db.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const query = async (sql: string, params: unknown[] = []) => { const r = await db.query<Row>(sql, params); return { rows: r.rows, rowCount: r.affectedRows || r.rows.length }; };
  let chain: Promise<void> = Promise.resolve();
  const tx = async <T>(fn: (c: { query: typeof query }) => Promise<T>): Promise<T> => {
    let release!: () => void; const prev = chain; chain = new Promise<void>((r) => { release = r; }); await prev;
    try { await query("BEGIN"); const r = await fn({ query }); await query("COMMIT"); return r; } catch (e) { await query("ROLLBACK"); throw e; } finally { release(); }
  };
  return { c: { query }, query, tx };
}
type DB = Awaited<ReturnType<typeof fresh>>;
const INFO = { manufacturer: "HORIZON", model: "43HQ8590U/D", deviceName: "tv", androidRelease: "14", sdkInt: 34, buildFingerprint: "horizon/fw:14/X/1:user/release-keys", appVersion: 30, keySecurity: "TEE" };
const CAPS = { volume_control: { mechanisms: ["audiomanager"], permission: true }, language: { mechanisms: ["self_adb_locale"], permission: true } };
function makeTv() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const spki = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const deviceId = deviceIdOf(spki);
  const signFor = (purpose: string, nonce: string, ts: number, body: unknown = null) => sign("sha256", Buffer.from(signedMessage({ owner: o, origin, deviceId, purpose, nonce, ts, body })), { key: privateKey, dsaEncoding: "der" }).toString("base64");
  return { spki, deviceId, signFor };
}
type Tv = ReturnType<typeof makeTv>;
const ch = async (db: DB, tv: Tv, purpose: string) => ((await tv2.issueChallenge(db.c, { owner: o, deviceId: tv.deviceId, purpose })) as unknown as { nonce: string }).nonce;
async function enrolled(db: DB) {
  const now = Date.now();
  const roomId = Number((await db.query(`INSERT INTO rooms(owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,'112','qa',2,1,10000,'clean') RETURNING id`, [o])).rows[0].id);
  const screen = Number((await db.query(`INSERT INTO tv_screens(owner_id,room_id,token,created_at,active) VALUES($1,$2,$3,$4,1) RETURNING id`, [o, roomId, `tok-112-${now}-abcdefgh`, now])).rows[0].id);
  await db.tx((c) => tv2.openWindow(c, { owner: o, minutes: 30, maxDevices: 2, by: "1" }));
  await tv2.ensureDefaultProfiles(db.c, o);
  const tv = makeTv();
  const pre = deviceIdOf(Buffer.from(generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ type: "spki", format: "der" })).toString("base64"));
  const nonce = ((await tv2.issueChallenge(db.c, { owner: o, deviceId: pre, purpose: "register" })) as unknown as { nonce: string }).nonce; const ts = Date.now();
  const payload = JSON.stringify({ spki: tv.spki, device: INFO, caps: CAPS, attestation: null });
  await db.tx((c) => tv2.register(c, { owner: o, origin, payload, challengeId: pre, nonce, ts, sig: tv.signFor("register", nonce, ts, payload), ip: "10.0.0.5" }));
  assert.equal((await db.tx((c) => tv2.requestIdentify(c, { owner: o, deviceId: tv.deviceId, by: "1" }))).ok, true);
  { const n = await ch(db, tv, "session"); const t = Date.now(); await db.tx((c) => tv2.createSession(c, { owner: o, origin, deviceId: tv.deviceId, nonce: n, ts: t, sig: tv.signFor("session", n, t) })); }
  { const n = await ch(db, tv, "identify-ack"); const t = Date.now(); assert.equal((await db.tx((c) => tv2.identifyAck(c, { owner: o, origin, deviceId: tv.deviceId, nonce: n, ts: t, sig: tv.signFor("identify-ack", n, t) }))).ok, true); }
  assert.equal((await db.tx((c) => tv2.confirmMatch(c, { owner: o, deviceId: tv.deviceId, by: "1" }))).ok, true);
  assert.equal((await db.tx((c) => tv2.approve(c, { owner: o, deviceId: tv.deviceId, screenId: screen, replace: false, by: "1" }))).ok, true);
  return { tv, roomId };
}
async function verifyLanguage(db: DB) {
  const pid = Number((await db.query(`SELECT id FROM tv_profiles WHERE match_manufacturer='horizon'`)).rows[0].id);
  const id = Number((await tv2.recordEvidence(db.c, { evidence: { evidenceRef: "QA: test on the TV", appVersion: INFO.appVersion }, owner: o, profileId: pid, capability: "language", mechanism: "self_adb_locale", buildFingerprint: INFO.buildFingerprint, result: "PASS", method: "controlled_test", by: "1" }) as unknown as { id: number }).id);
  assert.equal((await tv2.approveEvidence(db.c, { owner: o, id, by: "2" })).ok, true);
}
const booking = async (db: DB, roomId: number, status: string, lang: string) =>
  Number((await db.query(`INSERT INTO bookings(owner_id,reference,guest_name,guest_language,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at,checked_out_at) VALUES($1,$2,'QA',$3,'2026-12-12','2026-12-14',$4,$5,1,0,$6,$6,$7) RETURNING id`,
    [o, `L-${Math.random()}`, lang, status, roomId, Date.now(), status === "checked_out" ? Date.now() : null])).rows[0].id);

test("L4. no automatic language while «language» is not VERIFIED (a running test is not enough); then check-in → guest's, check-out → en, once each", async () => {
  const db = await fresh(); const { tv, roomId } = await enrolled(db);
  const b = await booking(db, roomId, "checked_in", "de");
  assert.equal(await tv2.languageAutoPlan(db.c, o, tv.deviceId), null, "unverified → nothing is sent by itself");
  assert.equal(await tv2.deviceAllows(db.c, o, tv.deviceId, "SET_LANGUAGE"), false, "nor delivered");
  await verifyLanguage(db);
  assert.equal(await tv2.deviceAllows(db.c, o, tv.deviceId, "SET_LANGUAGE"), true);
  const plan = await tv2.languageAutoPlan(db.c, o, tv.deviceId);
  assert.deepEqual(plan, { key: `in:${b}@en`, lang: "en", roomId, value: 2 }, "Deutsch on 1.29 (the device reports versionCode 30) → English (own key: Deutsch once the app runs it)");
  await tv2.recordLanguageAuto(db.c, o, tv.deviceId, plan!, 1);
  assert.equal(await tv2.languageAutoPlan(db.c, o, tv.deviceId), null, "once per check-in");
  await db.query(`UPDATE bookings SET status='checked_out',checked_out_at=$2 WHERE id=$1`, [b, Date.now()]);
  const out = await tv2.languageAutoPlan(db.c, o, tv.deviceId);
  assert.deepEqual(out, { key: `out:${b}@en`, lang: "en", roomId, value: 2 }, "check-out → English");
  await tv2.recordLanguageAuto(db.c, o, tv.deviceId, out!, 2);
  const g = await booking(db, roomId, "checked_in", "el");
  assert.deepEqual(await tv2.languageAutoPlan(db.c, o, tv.deviceId), { key: `in:${g}@el`, lang: "el", roomId, value: 1 }, "a Greek guest → Ελληνικά");
});

// a room change exactly as the PMS writes it (reservations route, upgrades, guest self-service, OTA modifications)
const move = (db: DB, bookingId: number, roomId: number) =>
  db.query(`UPDATE bookings SET room_assigned_at=CASE WHEN room_id IS DISTINCT FROM $2 THEN $3 ELSE room_assigned_at END,room_id=$2 WHERE id=$1`, [bookingId, roomId, Date.now()]);

const manual = (db: DB, roomId: number, at: number, status = "EXECUTED", delivered = status !== "PENDING" && status !== "CANCELLED" && status !== "TIMEOUT") =>
  db.query(`INSERT INTO tv_screen_commands(owner_id,room_id,command,value,source,status,created_at,expires_at,delivered_at) VALUES($1,$2,'SET_LANGUAGE',2,'manual',$3,$4,$4,$5)`, [o, roomId, status, at, delivered ? at : null]);

test("L4c. 8th review: staff win also before the first automatic send (TV off at check-in); an older stay's staff choice never blocks", async () => {
  const db = await fresh(); const { tv, roomId } = await enrolled(db);
  await verifyLanguage(db);
  await manual(db, roomId, Date.now() - 60_000);                  // previous stay, by hand
  const b = await booking(db, roomId, "checked_in", "el");        // checked_in_at = now
  assert.deepEqual(await tv2.languageAutoPlan(db.c, o, tv.deviceId), { key: `in:${b}@el`, lang: "el", roomId, value: 1 }, "an earlier stay's staff command does not block a new check-in");
  await manual(db, roomId, Date.now() + 1000);                     // reception sets it while the TV is still off
  assert.equal(await tv2.languageAutoPlan(db.c, o, tv.deviceId), null, "the staff choice made before any automatic send stands");
  await db.query(`UPDATE bookings SET status='checked_out',checked_out_at=$2 WHERE id=$1`, [b, Date.now() + 2000]);
  assert.deepEqual(await tv2.languageAutoPlan(db.c, o, tv.deviceId), { key: `out:${b}@en`, lang: "en", roomId, value: 2 }, "check-out still goes to English");
  // 9th review: a staff change the TV received but whose report was lost (UNVERIFIED) or read back late (FAILED) still stands
  for (const st of ["UNVERIFIED", "FAILED"]) {
    const db2 = await fresh(); const x = await enrolled(db2); await verifyLanguage(db2);
    await booking(db2, x.roomId, "checked_in", "el");
    await manual(db2, x.roomId, Date.now() + 1000, st, true);
    assert.equal(await tv2.languageAutoPlan(db2.c, o, x.tv.deviceId), null, `delivered ${st}`);
  }
  // … one that never reached the TV does not
  const db3 = await fresh(); const y = await enrolled(db3); await verifyLanguage(db3);
  const c3 = await booking(db3, y.roomId, "checked_in", "el");
  await manual(db3, y.roomId, Date.now() + 1000, "TIMEOUT", false);
  assert.deepEqual(await tv2.languageAutoPlan(db3.c, o, y.tv.deviceId), { key: `in:${c3}@el`, lang: "el", roomId: y.roomId, value: 1 });
});

test("L4d. 10th review: a staff command the TV could not run (LANGUAGE_NOT_SUPPORTED) or that never reached it does not block; a stay without a check-in time counts from its booking, never from before the previous check-out", async () => {
  const db = await fresh(); const { tv, roomId } = await enrolled(db);
  await verifyLanguage(db);
  const t0 = Date.now() - 30 * 86_400_000;                         // booked a month ago
  await manual(db, roomId, Date.now() - 20 * 86_400_000);          // staff, for the previous guest
  const prev = await booking(db, roomId, "checked_out", "el");
  await db.query(`UPDATE bookings SET checked_out_at=$2 WHERE id=$1`, [prev, Date.now() - 10 * 86_400_000]);
  const b = await booking(db, roomId, "checked_in", "el");
  await db.query(`UPDATE bookings SET checked_in_at=NULL, created_at=$2 WHERE id=$1`, [b, t0]); // older / imported row
  assert.deepEqual(await tv2.languageAutoPlan(db.c, o, tv.deviceId), { key: `in:${b}@el`, lang: "el", roomId, value: 1 }, "the previous guest's staff choice does not block");
  for (const [status, error, delivered] of [["FAILED", "LANGUAGE_NOT_SUPPORTED", true], ["FAILED", "CAPABILITY_NOT_VERIFIED", false], ["TIMEOUT", "NOT_DELIVERED", false]] as const) {
    await db.query(`INSERT INTO tv_screen_commands(owner_id,room_id,command,value,source,status,error,created_at,expires_at,delivered_at) VALUES($1,$2,'SET_LANGUAGE',2,'manual',$3,$4,$5,$5,$6)`, [o, roomId, status, error, Date.now() - 1000, delivered ? Date.now() - 1000 : null]);
    assert.notEqual(await tv2.languageAutoPlan(db.c, o, tv.deviceId), null, `${status} ${error} does not block`);
  }
  await manual(db, roomId, Date.now() - 500);                     // received by the TV (its report was lost)
  assert.equal(await tv2.languageAutoPlan(db.c, o, tv.deviceId), null, "a staff command the TV received blocks");
});

test("L4e. 12th review: a guest moved INTO the room is not blocked by the previous guest's staff choice; the room they LEFT goes back to English once; a country corrected back is sent again", async () => {
  const db = await fresh(); const { tv, roomId } = await enrolled(db);
  await verifyLanguage(db);
  await db.query(`UPDATE tv_screens SET app_version=32 WHERE room_id=$1`, [roomId]);
  const send = async (id: number) => { const p = await tv2.languageAutoPlan(db.c, o, tv.deviceId); if (p) await tv2.recordLanguageAuto(db.c, o, tv.deviceId, p, id); return p; };
  const other = Number((await db.query(`INSERT INTO rooms(owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,'L4e','qa',2,1,10000,'clean') RETURNING id`, [o])).rows[0].id);
  // previous guest P in this room; staff set the TV by hand for P; P checks out (English goes out)
  const p = await booking(db, roomId, "checked_in", "el");
  await db.query(`UPDATE bookings SET checked_in_at=$2 WHERE id=$1`, [p, Date.now() - 7_200_000]);
  assert.ok(await send(1));
  await manual(db, roomId, Date.now() - 1000);
  await db.query(`UPDATE bookings SET status='checked_out',checked_out_at=$2 WHERE id=$1`, [p, Date.now() - 500]);
  // guest Z checked in YESTERDAY in another room, moved into this one today
  const z = await booking(db, other, "checked_in", "el");
  await db.query(`UPDATE bookings SET checked_in_at=$2, created_at=$2, guest_country='ES' WHERE id=$1`, [z, Date.now() - 86_400_000]);
  await move(db, z, roomId);
  assert.deepEqual(await send(2), { key: `in:${z}@es`, lang: "es", roomId, value: 6 }, "P's staff choice does not block Z");
  // the country is changed by mistake and corrected back: the TV follows each time
  await db.query(`UPDATE bookings SET guest_country='FR' WHERE id=$1`, [z]);
  assert.deepEqual(await send(3), { key: `in:${z}@fr`, lang: "fr", roomId, value: 3 });
  await db.query(`UPDATE bookings SET guest_country='ES' WHERE id=$1`, [z]);
  assert.deepEqual(await send(4), { key: `in:${z}@es`, lang: "es", roomId, value: 6 }, "back to Español");
  assert.equal(await send(5), null, "once");
  // Z is moved out to the other room (no check-out here): this room's TV goes back to English, once
  await move(db, z, other);
  assert.deepEqual(await send(6), { key: `left:${z}@en`, lang: "en", roomId, value: 2 });
  assert.equal(await send(7), null, "once");
});

test("L4f. 13th review: moved out and back → the guest's language again; a second move-out → English again; staff choices made for the guest never block the move-out", async () => {
  const db = await fresh(); const { tv, roomId } = await enrolled(db);
  await verifyLanguage(db);
  await db.query(`UPDATE tv_screens SET app_version=31 WHERE room_id=$1`, [roomId]);
  const send = async (id: number) => { const p = await tv2.languageAutoPlan(db.c, o, tv.deviceId); if (p) await tv2.recordLanguageAuto(db.c, o, tv.deviceId, p, id, Date.now() + id); return p; };
  const other = Number((await db.query(`INSERT INTO rooms(owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,'L4f','qa',2,1,10000,'clean') RETURNING id`, [o])).rows[0].id);
  // a previous guest A already checked out of this room
  const a = await booking(db, roomId, "checked_out", "el");
  await db.query(`UPDATE bookings SET checked_in_at=$2, checked_out_at=$3 WHERE id=$1`, [a, Date.now() - 7_200_000, Date.now() - 3_600_000]);
  const b = await booking(db, roomId, "checked_in", "el");
  await db.query(`UPDATE bookings SET guest_country='FR' WHERE id=$1`, [b]);
  assert.deepEqual(await send(1), { key: `in:${b}@en`, lang: "en", roomId, value: 2 }, "app 1.30 → English");
  // staff set the language by hand for B during the stay (before the move)
  await manual(db, roomId, Date.now() - 1000);
  // B moved out → English once, not blocked by the staff choice made for B
  await move(db, b, other);
  assert.deepEqual(await send(3), { key: `left:${b}@en`, lang: "en", roomId, value: 2 });
  assert.equal(await send(4), null);
  // the app is updated, B is moved back → Français
  await db.query(`UPDATE tv_screens SET app_version=32 WHERE room_id=$1`, [roomId]);
  await move(db, b, roomId);
  assert.deepEqual(await send(5), { key: `in:${b}@fr`, lang: "fr", roomId, value: 3 }, "moved back → their language again");
  // moved out a second time → English again
  await move(db, b, other);
  assert.deepEqual(await send(6), { key: `left:${b}@en`, lang: "en", roomId, value: 2 }, "second move-out → English");
  assert.equal(await send(7), null);
  // moved back once more with the same language as before → sent again (it follows a move-out)
  await move(db, b, roomId);
  assert.deepEqual(await send(8), { key: `in:${b}@fr`, lang: "fr", roomId, value: 3 });
});

test("L4g. 14th review: the guest moved in after a move-out is not blocked by a choice made for the one who left; staff choices in the empty room never block a guest moved back; an undone check-out brings the guest's language back", async () => {
  const db = await fresh(); const { tv, roomId } = await enrolled(db);
  await verifyLanguage(db);
  await db.query(`UPDATE tv_screens SET app_version=32 WHERE room_id=$1`, [roomId]);
  let t = Date.now() + 10_000;
  const send = async () => { const p = await tv2.languageAutoPlan(db.c, o, tv.deviceId); if (p) await tv2.recordLanguageAuto(db.c, o, tv.deviceId, p, 1, t++); return p; };
  const other = Number((await db.query(`INSERT INTO rooms(owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,'L4g','qa',2,1,10000,'clean') RETURNING id`, [o])).rows[0].id);
  const b = await booking(db, roomId, "checked_in", "el");
  const c = await booking(db, other, "checked_in", "el");
  await db.query(`UPDATE bookings SET checked_in_at=$2, guest_country='GR' WHERE id=$1`, [b, Date.now() - 3 * 86_400_000]);
  await db.query(`UPDATE bookings SET checked_in_at=$2, guest_country='FR' WHERE id=$1`, [c, Date.now() - 2 * 86_400_000]);
  assert.deepEqual(await send(), { key: `in:${b}@el`, lang: "el", roomId, value: 1 });
  await manual(db, roomId, Date.now() - 60_000);                   // staff, for B, this morning
  // swap: B out of this room, C into it (the TV off in between: no move-out event)
  await move(db, b, other);
  await move(db, c, roomId);
  assert.deepEqual(await send(), { key: `in:${c}@fr`, lang: "fr", roomId, value: 3 }, "C not blocked by the choice made for B");
  // C moved out, staff set the EMPTY room by hand, then C moved back → Français again
  await move(db, c, other);
  assert.deepEqual(await send(), { key: `left:${c}@en`, lang: "en", roomId, value: 2 });
  await new Promise((r) => setTimeout(r, 5));
  await manual(db, roomId, Date.now());
  await new Promise((r) => setTimeout(r, 5));
  await move(db, c, roomId);
  assert.deepEqual(await send(), { key: `in:${c}@fr`, lang: "fr", roomId, value: 3 }, "the empty room's choice does not block C");
  // a check-out by mistake (English) and undone → Français again; a real check-out then → English again
  await db.query(`UPDATE bookings SET status='checked_out',checked_out_at=$2 WHERE id=$1`, [c, Date.now()]);
  assert.deepEqual(await send(), { key: `out:${c}@en`, lang: "en", roomId, value: 2 });
  await db.query(`UPDATE bookings SET status='checked_in',checked_out_at=NULL WHERE id=$1`, [c]);
  assert.deepEqual(await send(), { key: `in:${c}@fr`, lang: "fr", roomId, value: 3 }, "undone check-out → the guest's language");
  await db.query(`UPDATE bookings SET status='checked_out',checked_out_at=$2 WHERE id=$1`, [c, Date.now()]);
  assert.deepEqual(await send(), { key: `out:${c}@en`, lang: "en", roomId, value: 2 }, "the real check-out → English");
  assert.equal(await send(), null);
});

test("L7b. cleanLocale: regional preferences dropped, «und» and junk refused; a confirmed change updates the card's language", async () => {
  const { cleanLocale } = await import("../scripts/tv-command-core.mjs");
  for (const [raw, want] of [["es-ES", "es-ES"], ["en-US-u-fw-mon", "en-US"], ["de-DE-u-mu-celsius", "de-DE"], ["es-419", "es-419"], ["zh-Hans-CN", "zh-Hans-CN"], ["und", null], ["und-Latn", null], ["", null], [null, null], ["el GR", null], ["x".repeat(40), null]] as const) assert.equal(cleanLocale(raw), want, String(raw));
  assert.match(readFileSync("lib/tv-commands.ts", "utf8"), /const loc = next === "EXECUTED" && String\(r\.command\) === "SET_LANGUAGE" \? cleanLocale\(report\.locale\) : null;\n  if \(loc\) await db\(\)\.query\(`UPDATE tv_screens SET system_locale=\$3,system_locale_at=\$4/);
  assert.match(readFileSync("app/api/public/tv/[token]/urgent/route.ts", "utf8"), /locale: cleanLocale\(q\.get\("loc"\)\),/);
  assert.match(readFileSync("android-tv/src/gr/hotelcorali/tv/WakeService.java", "utf8"), /&& !loc\.matches\("\(\?i\)und\(-\.\*\)\?"\)\) state \+= "&loc="/);
});

test("L4b. Corali TV 1.31: Spanish / Mexican guest → Español (value 6); English first on 1.30, Español once the app is updated; staff always win", async () => {
  const db = await fresh(); const { tv, roomId } = await enrolled(db);
  await verifyLanguage(db);
  const send = async (id: number) => { const p = await tv2.languageAutoPlan(db.c, o, tv.deviceId); if (p) await tv2.recordLanguageAuto(db.c, o, tv.deviceId, p, id); return p; };
  await db.query(`UPDATE tv_screens SET app_version=31 WHERE room_id=$1`, [roomId]);
  const b = await booking(db, roomId, "checked_in", "el");
  await db.query(`UPDATE bookings SET guest_country='MX' WHERE id=$1`, [b]);
  assert.deepEqual(await send(1), { key: `in:${b}@en`, lang: "en", roomId, value: 2 }, "1.30 does not know Español → English");
  assert.equal(await send(2), null, "English once");
  // the TV is updated to 1.31 during the stay (its next check reports it) → Español goes out once (the welcome screen shows it)
  await db.query(`UPDATE tv_screens SET app_version=32 WHERE room_id=$1`, [roomId]);
  assert.deepEqual(await send(3), { key: `in:${b}@es`, lang: "es", roomId, value: 6 });
  assert.equal(await send(4), null, "then never again for that language");
  // the booking's country is corrected (MX → GR): the TV follows the welcome screen once
  await db.query(`UPDATE bookings SET guest_country='GR' WHERE id=$1`, [b]);
  assert.deepEqual(await send(5), { key: `in:${b}@el`, lang: "el", roomId, value: 1 });
  // staff set the language by hand → a later correction never undoes it
  // (a manual command that never reached the TV does not count)
  await manual(db, roomId, Date.now() + 500, "CANCELLED");
  await db.query(`UPDATE bookings SET guest_country='FR' WHERE id=$1`, [b]);
  assert.deepEqual(await send(51), { key: `in:${b}@fr`, lang: "fr", roomId, value: 3 }, "a cancelled staff command does not block");
  await manual(db, roomId, Date.now() + 1000);
  await db.query(`UPDATE bookings SET guest_country='IT' WHERE id=$1`, [b]);
  assert.equal(await tv2.languageAutoPlan(db.c, o, tv.deviceId), null, "the staff choice stands for the rest of the stay");
  // check-out (after the staff change) → English (its own event)
  await db.query(`UPDATE bookings SET status='checked_out',checked_out_at=$2 WHERE id=$1`, [b, Date.now() + 2000]);
  assert.deepEqual(await send(6), { key: `out:${b}@en`, lang: "en", roomId, value: 2 });
  // a key without a language (recorded before 15/12/2026) covered its stay: a current stay is not re-sent on deploy
  const g = await booking(db, roomId, "checked_in", "de");
  await tv2.recordLanguageAuto(db.c, o, tv.deviceId, { key: `in:${g}`, lang: "en", roomId, value: 2 } as never, 7);
  assert.equal(await tv2.languageAutoPlan(db.c, o, tv.deviceId), null);
  // a check-out recorded before 15/12/2026 (back to Ελληνικά, key without a language) → English once
  await db.query(`UPDATE bookings SET status='checked_out',checked_out_at=$2 WHERE id=$1`, [g, Date.now() + 5000]);
  await tv2.recordLanguageAuto(db.c, o, tv.deviceId, { key: `out:${g}`, lang: "el", roomId, value: 1 } as never, 8);
  assert.deepEqual(await tv2.languageAutoPlan(db.c, o, tv.deviceId), { key: `out:${g}@en`, lang: "en", roomId, value: 2 }, "a room left in Greek goes to English");
});

test("L3c. country names and alpha-3 codes; never an inherited object key", () => {
  for (const [c, want] of [["ESP", "es"], ["mex", "es"], ["DEU", "de"], ["FRA", "fr"], ["ITA", "it"], ["CYP", "el"], ["GBR", "en"], ["Ecuador", "es"], ["Uruguay", "es"], ["Ισπανία", "es"], ["Γερμανία", "de"], ["toString", "en"], ["constructor", "en"], ["__proto__", "en"]] as const) assert.equal(countryTvLanguage(c), want, c);
  assert.equal(appRunsLanguage(32, "toString"), false);
});

test("L5. wiring: delivery gate, auto hook before the check, never superseded, manual route, Android allow-list", () => {
  const urgent = readFileSync("app/api/public/tv/[token]/urgent/route.ts", "utf8");
  assert.ok(urgent.indexOf("tvAutoLanguage(room.ownerId, identity)") < urgent.indexOf("agentCheck(room.ownerId"), "queued before the command hand-out");
  assert.match(readFileSync("lib/tv-privacy.ts", "utf8"), /queueCommand\(ownerId, plan\.roomId, "SET_LANGUAGE", "auto", null, plan\.value, \{ ttlMs: 60 \* 60_000, supersede: false \}\)/);
  assert.match(readFileSync("lib/tv-commands.ts", "utf8"), /AND NOT \(command='SET_LANGUAGE' AND source='auto'\)/);
  const route = readFileSync("app/api/pms/tv/sound/route.ts", "utf8");
  assert.match(route, /z\.object\(\{ action: z\.literal\("language"\), roomId: z\.number\(\)\.int\(\)\.positive\(\), lang: z\.enum\(\["el", "en", "fr", "de", "it", "es"\]\) \}\)/);
  assert.match(route, /if \(!appRunsLanguage\(app\.app_version, x\.lang\)\) return Response\.json\(\{ ok: false, error: "APP_TOO_OLD" \}/, "fr / de / it / es refused to an app older than 1.31");
  assert.match(route, /queueCommand\(u\.ownerId, x\.roomId, "SET_LANGUAGE", "manual", u\.id, LANGUAGE_VALUES\[x\.lang\]/);
  assert.match(readFileSync("app/api/pms/tv-devices/route.ts", "utf8"), /"OPEN_FACTORY_MENU", "SET_LANGUAGE"\];/);
  assert.match(readFileSync("app/api/public/tv/[token]/command/route.ts", "utf8"), /locale: z\.string\(\)\.max\(64\)/);
  const cards = readFileSync("app/pms/tv/room-tv-cards.tsx", "utf8");
  for (const l of ["languageButtons(s.app_version)", "Γλώσσα TV: ${", "LANGUAGE_NOT_SUPPORTED", "LANGUAGE_NOT_APPLIED"]) assert.ok(cards.includes(l), l);
  const java = readFileSync("android-tv/src/gr/hotelcorali/tv/SelfAdbProbe.java", "utf8");
  assert.match(java, /gr\\\\\.hotelcorali\\\\\.tv\\\\\.LocaleTool \(el-GR\|en-US\|fr-FR\|de-DE\|it-IT\|es-ES\)"\);/, "only the six hotel languages, only LocaleTool");
  assert.match(java, /return own != null && own\.equals\(lm\.group\(1\)\)/, "only this app's own APK path");
  const ws = readFileSync("android-tv/src/gr/hotelcorali/tv/WakeService.java", "utf8");
  assert.match(ws, /report\(id, same, pm\.isInteractive\(\), same \? "" : "LANGUAGE_NOT_APPLIED"/, "success only after the read-back");
  assert.match(ws, /final String tag = value >= 1 && value <= LocaleTool\.TAGS\.length \? LocaleTool\.TAGS\[value - 1\] : "";/, "value 1–6 = the same order as the PMS");
  assert.match(readFileSync("android-tv/src/gr/hotelcorali/tv/LocaleTool.java", "utf8"), /static final String\[\] TAGS = \{"el-GR", "en-US", "fr-FR", "de-DE", "it-IT", "es-ES"\};/);
  assert.match(readFileSync("android-tv/src/gr/hotelcorali/tv/Tv2Client.java", "utf8"), /x\.put\("language", new JSONObject\(\)\.put\("mechanisms", new org\.json\.JSONArray\(\)\.put\("self_adb_locale"\)\)/);
});

test("L-screen. the welcome screen follows the TV's rule (owner 15/12/2026): the language of the guest's country, 6 languages", async () => {
  const { stayScreenLanguage, tvLanguages } = await import("../lib/tv-core.ts");
  assert.deepEqual([...tvLanguages], TV_LANGUAGES, "the screen has texts in all six");
  for (const [lang, country, want] of [
    ["el", "DE", "de"], ["el", "GB", "en"], ["el", "GR", "el"], ["en", "GR", "el"], ["fr", "FR", "fr"], ["de", "AT", "de"], ["el", "ES", "es"], ["el", "MX", "es"], ["en", "IT", "it"],
    ["el", "", "el"], ["el", null, "el"], ["en", null, "en"], ["fr", null, "fr"], ["xx", "RU", "en"], ["xx", null, "en"],
  ] as const) assert.equal(stayScreenLanguage(lang, country), want, `${lang}/${country}`);
  // an empty room (and so after the check-out) shows English
  assert.match(readFileSync("lib/tv.ts", "utf8"), /state\.mode === "stay" \? stayScreenLanguage\(state\.stay\.guest_language, state\.stay\.guest_country\) : "en"/);
});

test("L-form. the new-booking form picks the guest language from the country", async () => {
  const { countryGuestLanguage } = await import("../lib/dial-codes.ts");
  for (const [c, want] of [["GR", "el"], ["gr", "el"], ["FR", "fr"], ["DE", "de"], ["AT", "de"], ["IT", "it"], ["ES", "es"], ["MX", "es"], ["AR", "es"], ["GB", "en"], ["US", "en"], ["CY", "el"], ["", "en"]] as const) assert.equal(countryGuestLanguage(c), want, c);
  const form = (await import("node:fs")).readFileSync("app/pms/reservations/new/new-reservation-form.tsx", "utf8");
  assert.match(form, /if\(e\.target\.value&&!langTouched\)setGuestLang\(countryGuestLanguage\(e\.target\.value\)\)/, "never overrides a language staff chose by hand");
  assert.match(form, /<select name="language" value=\{guestLang\} onChange=\{e=>\{setGuestLang\(e\.target\.value\);setLangTouched\(true\)\}\}>/);
});

test("L7. owner 15/12/2026: the card shows the TV's language at all times — reported by the TV (≥ 1.31), never guessed", async () => {
  const { tvLanguageNow } = await import("../app/pms/tv/room-status.ts");
  const now = Date.UTC(2026, 11, 15, 12, 0, 0);
  const scr = (x: Record<string, unknown>) => ({ room_id: 1, room_code: "112", active: 1, screen_seen_at: now - 5_000, screen_interactive: 1, app_version: 32, volume_percent: 20, volume_muted: 0, menu_lock_state: "LOCKED", ...x }) as never;
  const h = (value: number) => [{ id: 1, room_id: 1, command: "SET_LANGUAGE", status: "EXECUTED", error: "", created_at: 1, source: "auto", value }] as never;
  assert.deepEqual(tvLanguageNow(scr({ system_locale: "es-ES", system_locale_at: now - 10_000 }), h(1), now), { text: "Español", source: "tv" }, "what the TV reports now wins over the last command");
  assert.deepEqual(tvLanguageNow(scr({ system_locale: "en-US", system_locale_at: now - 10_000 }), [], now), { text: "English", source: "tv" });
  assert.deepEqual(tvLanguageNow(scr({ system_locale: "ru-RU", system_locale_at: now - 10_000 }), [], now), { text: "ru-RU", source: "tv" }, "a language set on the TV by hand is shown as it is");
  const old = tvLanguageNow(scr({ screen_seen_at: now - 3_600_000, system_locale: "de-DE", system_locale_at: now - 3_600_000 }), [], now);
  assert.equal(old?.source, "tv_old"); assert.match(old!.text, /^Deutsch \(τελευταία ένδειξη \d\d\/\d\d \d\d:\d\d\)$/, "offline: the last report, with its time");
  assert.deepEqual(tvLanguageNow(scr({ app_version: 31 }), h(6), now), { text: "Español (από την τελευταία εντολή)", source: "command" }, "older app: the language the TV confirmed last");
  assert.equal(tvLanguageNow(scr({ app_version: 31 }), [], now), null, "unknown → nothing shown");
  const newer = [{ id: 9, room_id: 1, command: "SET_LANGUAGE", status: "EXECUTED", error: "", created_at: now - 60_000, source: "manual", value: 4 }] as never;
  assert.deepEqual(tvLanguageNow(scr({ screen_seen_at: now - 3_600_000, system_locale: "es-ES", system_locale_at: now - 3_600_000 }), newer, now), { text: "Deutsch (από την τελευταία εντολή)", source: "command" }, "a newer confirmed command beats an old report");
  assert.deepEqual(tvLanguageNow(scr({ system_locale: "frr-DE", system_locale_at: now - 10_000 }), [], now), { text: "frr-DE", source: "tv" }, "a 3-letter language is not taken for «fr»");
  // the TV sends it, the PMS keeps it, the page reads it
  const ws = readFileSync("android-tv/src/gr/hotelcorali/tv/WakeService.java", "utf8");
  assert.match(ws, /final String loc = systemLocale\(\)\.replaceAll\("-\[uxUX\]-\.\*\$", ""\);/, "without regional preferences («-u-fw-mon»)");
  assert.match(ws, /if \(loc\.matches\("\[A-Za-z\]\{2,3\}\(-\[A-Za-z0-9\]\{2,8\}\)\{0,3\}"\) && !loc\.matches\("\(\?i\)und\(-\.\*\)\?"\)\) state \+= "&loc=" \+ Uri\.encode\(loc\);/);
  assert.match(readFileSync("lib/tv-commands.ts", "utf8"), /system_locale=COALESCE\(\$13,system_locale\),system_locale_at=CASE WHEN \$13::text IS NOT NULL THEN \$3 ELSE system_locale_at END/, "in the check's own UPDATE (no extra write)");
  assert.match(readFileSync("lib/tv.ts", "utf8"), /s\.system_locale,s\.system_locale_at,/);
  const db = await fresh();
  const cols = (await db.query(`SELECT column_name FROM information_schema.columns WHERE table_name='tv_screens' AND column_name LIKE 'system_locale%' ORDER BY 1`)).rows.map((r) => r.column_name);
  assert.deepEqual(cols, ["system_locale", "system_locale_at"]);
  assert.match(readFileSync("app/pms/tv/room-tv-simple.tsx", "utf8"), /\{langNow && <span className=\{`tvsRowLang \$\{langNow\.source\}`\} title="Η γλώσσα της τηλεόρασης">🌐 \{langNow\.text\}<\/span>\}/, "shown on every room row, also when offline");
});

test("L4h. every place the PMS changes a booking's room records when (room_assigned_at); a re-save of the same room does not", async () => {
  // (the PMS's own clock, like every other time the TV logic compares it with)
  const frag = /room_assigned_at=CASE WHEN room_id IS DISTINCT FROM \$(\d+) THEN \$(\d+) ELSE room_assigned_at END,room_id=\$\1\b|room_assigned_at=CASE WHEN room_id IS DISTINCT FROM \$(\d+) THEN \$(\d+) ELSE room_assigned_at END,check_in=\$1,check_out=\$2,room_id=\$\3\b/g;
  for (const [f, n] of [["app/api/pms/reservations/[id]/route.ts", 1], ["lib/guest-orders.ts", 1], ["lib/guest-self-service.ts", 1], ["scripts/ota-modify-core.mjs", 2]] as const) {
    assert.equal((readFileSync(f, "utf8").match(frag) ?? []).length, n, f);
  }
  const db = await fresh(); const { roomId } = await enrolled(db);
  const b = await booking(db, roomId, "checked_in", "el");
  await move(db, b, roomId);
  assert.equal((await db.query(`SELECT room_assigned_at FROM bookings WHERE id=$1`, [b])).rows[0].room_assigned_at, null, "same room → unchanged");
  const other = Number((await db.query(`INSERT INTO rooms(owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,'L4h','qa',2,1,10000,'clean') RETURNING id`, [o])).rows[0].id);
  const t = Date.now();
  await move(db, b, other);
  assert.ok(Number((await db.query(`SELECT room_assigned_at FROM bookings WHERE id=$1`, [b])).rows[0].room_assigned_at) >= t - 1000);
});

test("L4i. 15th review: a move recorded before 15/12/2026 still lets a later staff choice win; moved out and back while the TV was off → the guest's language again", async () => {
  const db = await fresh(); const { tv, roomId } = await enrolled(db);
  await verifyLanguage(db);
  await db.query(`UPDATE tv_screens SET app_version=32 WHERE room_id=$1`, [roomId]);
  let t = Date.now() - 600_000;
  const send = async () => { const p = await tv2.languageAutoPlan(db.c, o, tv.deviceId); if (p) await tv2.recordLanguageAuto(db.c, o, tv.deviceId, p, 1, t++); return p; };
  const other = Number((await db.query(`INSERT INTO rooms(owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,'L4i','qa',2,1,10000,'clean') RETURNING id`, [o])).rows[0].id);
  const b = await booking(db, roomId, "checked_in", "el");
  await db.query(`UPDATE bookings SET guest_country='FR' WHERE id=$1`, [b]);
  assert.deepEqual(await send(), { key: `in:${b}@fr`, lang: "fr", roomId, value: 3 });
  // moved out and back while the TV was off (no move-out event), staff had set the empty room meanwhile
  await move(db, b, other);
  await manual(db, roomId, Date.now() - 1000);
  await new Promise((r) => setTimeout(r, 5));
  await move(db, b, roomId);
  assert.deepEqual(await send(), { key: `in:${b}@fr`, lang: "fr", roomId, value: 3 }, "moved back → Français again");
  // an old move (no room_assigned_at, before this version) and a staff choice after the guest's check-in event here
  await db.query(`UPDATE bookings SET room_id=$2, room_assigned_at=NULL WHERE id=$1`, [b, other]);
  await manual(db, roomId, Date.now());
  assert.equal(await send(), null, "that staff choice stands (counted from the guest's last event here)");
});
