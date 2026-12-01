// v206 security decision: the guest-facing TV pages and every TV-originated action are bound to the room's
// authenticated device (installation id + device key → device session), on the real schema (PGlite).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { approveInstallation, checkIdentity, enrollOnSetup, identityRisks, releaseBinding } from "../scripts/tv-identity.mjs";
import { createDeviceSession, deviceAccess, deviceKeyHash, deviceKeyMatches, mayActAsTv, normalizeDeviceKey, sessionFromCookie, DEVICE_SESSION_MS } from "../scripts/tv-device-auth.mjs";
import { claimAgentJob } from "../scripts/tv-agent-privacy.mjs";
import { mayClear, mayUseScreen } from "../scripts/tv-identity-core.mjs";
import { checkReliability } from "../scripts/reliability-core.mjs";

const o = "hotel-corali";
type Row = Record<string, unknown>;
const A = "1b4e28ba-2fa1-4d2a-9f3c-1a2b3c4d5e6f", B = "7d444840-9dc0-41e2-b0a1-0123456789ab";
const keyA = "a1".repeat(32), keyB = "b2".repeat(32), keyX = "c3".repeat(32);

async function fresh() {
  const db = new PGlite();
  await db.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const query = async (sql: string, params: unknown[] = []) => { const r = await db.query<Row>(sql, params); return { rows: r.rows, rowCount: r.affectedRows || r.rows.length }; };
  let chain: Promise<void> = Promise.resolve();
  const connect = async () => { let release!: () => void; const prev = chain; chain = new Promise<void>((r) => { release = r; }); await prev; return { query, release }; };
  return { pool: { query, connect }, query };
}
type P = Awaited<ReturnType<typeof fresh>>["pool"];
async function room(q: P["query"], code: string) {
  const now = Date.now();
  const id = Number((await q(`INSERT INTO rooms(owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,$2,'qa',2,1,10000,'clean') RETURNING id`, [o, code])).rows[0].id);
  const token = `tok-${code}-${now}-abcdefgh`;
  const screen = Number((await q(`INSERT INTO tv_screens(owner_id,room_id,token,created_at,active,privacy_clear,privacy_executor) VALUES($1,$2,$3,$4,1,1,'tv_agent') RETURNING id`, [o, id, token, now])).rows[0].id);
  return { id, screen, token, code };
}
const enroll = async (pool: P, screenId: number, installId: string | null, deviceKey: string | null) => {
  const c = await pool.connect();
  try { await c.query("BEGIN"); const r = await enrollOnSetup(c, { owner: o, screenId, installId, deviceKey, version: 22 }); await c.query("COMMIT"); return r; } finally { c.release(); }
};
const ident = (pool: P, screenId: number, installId: string | null, deviceKey: string | null, binding: number | null = 1) => checkIdentity(pool, { owner: o, screenId, installId, deviceKey, binding, version: 22 });
/** What the TV app does after a (re)start: exchange its key for a device session; returns the cookie header. */
async function session(pool: P, screenId: number, installId: string, deviceKey: string) {
  const id = await ident(pool, screenId, installId, deviceKey);
  const r = await createDeviceSession(pool, { owner: o, identity: id });
  return r.ok ? `other=1; corali_tv_device=${r.session}` : null;
}
const access = (pool: P, token: string, cookie: string | null) => deviceAccess(pool, { token, cookie });

test("security 1: a copied room link cannot impersonate the television — no room data, no TV actions, no device session", async () => {
  const { pool, query } = await fresh();
  const r = await room(query, "Q1");
  await enroll(pool, r.screen, A, keyA);
  for (const cookie of [null, "", "corali_tv_device=" + "0".repeat(64), "corali_tv_device=zz", "x=1"]) {
    const a = await access(pool, r.token, cookie);
    assert.equal(a?.mode, "guest", String(cookie));
    assert.equal(mayActAsTv(a), false);
  }
  // The installation id is no credential: copied without the device key (or with another key) it is rejected.
  for (const [key, code] of [[null, "DEVICE_KEY_MISSING"], [keyX, "DEVICE_KEY_INVALID"], ["short", "DEVICE_KEY_MISSING"]] as const) {
    const id = await ident(pool, r.screen, A, key);
    assert.deepEqual([id.state, id.code], ["MISMATCH", code]);
    assert.equal(mayUseScreen(id) || mayClear(id), false);
    assert.equal((await createDeviceSession(pool, { owner: o, identity: id })).ok, false, "no session for a copied id");
  }
  // A copied id at set-up with another key is refused too (no link, recorded for staff).
  assert.equal((await enroll(pool, r.screen, A, keyX)).state, "MISMATCH");
  assert.equal((await query(`SELECT identity_mismatch_code FROM tv_screens WHERE id=$1`, [r.screen])).rows[0].identity_mismatch_code, "DEVICE_KEY_INVALID");
  // The page data route refuses a guest before reading anything of the room (no Wi-Fi password, guest name, messages).
  const route = readFileSync("app/api/public/tv/[token]/route.ts", "utf8");
  assert.match(route, /if \(access && !mayActAsTv\(access\)\) return Response\.json\(\{ ok: false, error: "DEVICE_SESSION_REQUIRED" \}, \{ status: 401/);
  assert.ok(route.indexOf("mayActAsTv(access)") < route.indexOf("tvScreenData(token"), "checked before the data is built");
  // The page shows nothing of the room on 401.
  // 401 / 404: nothing of the room is shown (red team P1: an unpaired old TV shows only its pairing code).
  const page = readFileSync("app/tv/[token]/tv-screen.tsx", "utf8");
  assert.match(page, /if \(r\.status === 401\) \{[\s\S]{0,260}setMissing\(true\); setData\(null\); return;\s*\}/);
  assert.match(page, /if \(r\.status === 404\) \{ setPairCode\(null\); setMissing\(true\); setData\(null\); return; \}/);
});

test("security 2–3: without the TV's device session nobody can mark reception messages as read, send requests, use the assistant, see message photos or keep the room «online»", async () => {
  const { pool, query } = await fresh();
  const r = await room(query, "Q1");
  await enroll(pool, r.screen, A, keyA);
  const ok = await session(pool, r.screen, A, keyA);
  assert.equal((await access(pool, r.token, ok))?.mode, "device");
  assert.equal((await access(pool, r.token, null))?.mode, "guest");
  // Every guest-facing TV endpoint checks the device session first (route source).
  for (const f of ["seen", "request", "cancel", "instay"]) {
    const src = readFileSync(`app/api/public/tv/[token]/${f}/route.ts`, "utf8");
    assert.match(src, /const access = await tvAccess\(token, request\);\n  if \(!access\) return Response\.json\(\{ ok: false, error: "NOT_FOUND" \}, \{ status: 404 \}\);\n  if \(!mayActAsTv\(access\)\) return Response\.json\(\{ ok: false, error: "DEVICE_SESSION_REQUIRED" \}, \{ status: 401/, f);
    assert.ok(src.indexOf("mayActAsTv(access)") < src.search(/markTvMessageSeen\(|createTvRequest\(|cancelTvRequest\(|recordInstay\(/), `${f}: checked before acting`);
  }
  const assistant = readFileSync("app/api/public/tv/[token]/assistant/route.ts", "utf8");
  assert.equal((assistant.match(/if \(!mayActAsTv\(access\)\) return json\(\{ ok: false, error: "DEVICE_SESSION_REQUIRED" \}, 401\);/g) ?? []).length, 2, "GET and POST");
  assert.match(readFileSync("app/api/public/tv/[token]/message-image/[id]/route.ts", "utf8"), /if \(!mayActAsTv\(await tvAccess\(token, request\)\)\) return new Response\("Not found", \{ status: 404/);
  // «Online»: the page data route (last_seen_at) and the 20-second check (screen state) need the device / its key.
  const clone = await ident(pool, r.screen, A, null);
  assert.equal(mayUseScreen(clone), false, "the check without the key changes no screen state");
  assert.match(readFileSync("app/api/public/tv/[token]/urgent/route.ts", "utf8"), /tvIdentity\(found\.ownerId, found\.screenId, dh\.installId, q\.get\("bv"\), version, dh\.deviceKey\)/);
});

test("security 4: room A's credentials cannot access room B", async () => {
  const { pool, query } = await fresh();
  const a = await room(query, "A1"), b = await room(query, "B1");
  await enroll(pool, a.screen, A, keyA);
  await enroll(pool, b.screen, B, keyB);
  const cookieA = await session(pool, a.screen, A, keyA);
  assert.equal((await access(pool, a.token, cookieA))?.mode, "device");
  assert.equal((await access(pool, b.token, cookieA))?.mode, "guest", "A's session on B's link");
  const x = await ident(pool, b.screen, A, keyA);
  assert.deepEqual([x.state, x.code], ["MISMATCH", "WRONG_ROOM"], "A's key on B's token");
  assert.equal((await createDeviceSession(pool, { owner: o, identity: x })).ok, false);
  // A forged identity naming B's screen still has to match B's binding: no session for it.
  const forged = { ...(await ident(pool, a.screen, A, keyA)), screenId: b.screen };
  const s = await createDeviceSession(pool, { owner: o, identity: forged });
  assert.equal((await access(pool, b.token, s.ok ? `corali_tv_device=${s.session}` : null))?.mode, "guest");
});

test("security 5: revoked, released, superseded or reassigned installations lose access at once", async () => {
  const { pool, query } = await fresh();
  const a = await room(query, "A1"), b = await room(query, "B1");
  await enroll(pool, a.screen, A, keyA);
  let cookie = await session(pool, a.screen, A, keyA);
  assert.equal((await access(pool, a.token, cookie))?.mode, "device");
  // Released by staff → the room has no verified TV (legacy) and the old session is no TV-device session any more.
  const c = await pool.connect();
  try { await c.query("BEGIN"); await releaseBinding(c, { owner: o, screenId: a.screen, staffId: "1" }); await c.query("COMMIT"); } finally { c.release(); }
  assert.equal((await query(`SELECT count(*)::int AS n FROM tv_device_sessions s JOIN tv_screens t ON t.id=s.tv_screen_id WHERE s.tv_screen_id=$1 AND s.binding_version=t.binding_version AND s.install_id=t.install_id`, [a.screen])).rows[0].n, 0);
  // Enrolled again, then superseded by staff approving another installation → the old one's session is refused.
  await enroll(pool, a.screen, A, keyA);
  cookie = await session(pool, a.screen, A, keyA);
  assert.equal((await access(pool, a.token, cookie))?.mode, "device");
  await enroll(pool, a.screen, B, keyB);
  const pend = Number((await query(`SELECT id FROM tv_installations WHERE install_id=$1`, [B])).rows[0].id);
  const c2 = await pool.connect();
  try { await c2.query("BEGIN"); await approveInstallation(c2, { owner: o, installationId: pend, staffId: "1" }); await c2.query("COMMIT"); } finally { c2.release(); }
  assert.equal((await access(pool, a.token, cookie))?.mode, "guest", "superseded");
  assert.equal(await session(pool, a.screen, A, keyA), null, "and gets no new one");
  const cookieB = await session(pool, a.screen, B, keyB);
  assert.equal((await access(pool, a.token, cookieB))?.mode, "device", "the approved one works");
  // Reassigned: B moves to the empty room b → its session for a is gone; a new one works in b.
  await enroll(pool, b.screen, B, keyB);
  assert.equal((await access(pool, a.token, cookieB))?.mode, "guest", "room a stays device-only after the move (no fall-back to v205 rules)");
  assert.equal((await access(pool, a.token, null))?.mode, "guest");
  assert.equal((await access(pool, b.token, cookieB))?.mode, "guest", "an old session never follows the TV to another room");
  assert.equal((await access(pool, b.token, await session(pool, b.screen, B, keyB)))?.mode, "device");
  // Expired sessions are refused.
  await query(`UPDATE tv_device_sessions SET expires_at=$1`, [Date.now() - 1]);
  assert.equal((await access(pool, b.token, cookieB))?.mode, "guest");
});

test("security 6: guest requests and assistant actions carry the authorized context (room from the link, installation from the session)", async () => {
  const { pool, query } = await fresh();
  const r = await room(query, "Q1");
  await enroll(pool, r.screen, A, keyA);
  const a = await access(pool, r.token, await session(pool, r.screen, A, keyA));
  assert.deepEqual([a?.mode, a?.installId, a?.roomId, a?.screenId], ["device", A, r.id, r.screen]);
  assert.equal((await access(pool, r.token, null))?.installId, null);
  // The routes hand the session's installation to the request / assistant record, and the records store it.
  assert.match(readFileSync("app/api/public/tv/[token]/request/route.ts", "utf8"), /createTvRequest\(token, [^\n]*, access\.installId\)/);
  assert.match(readFileSync("app/api/public/tv/[token]/assistant/route.ts", "utf8"), /askTvAssistant\(token, x\.question, x\.lang, access\.installId\)/);
  assert.match(readFileSync("lib/tv-requests.ts", "utf8"), /INSERT INTO tv_requests\(owner_id,room_id,booking_id,kind,status,created_at,details_json,install_id\)/);
  assert.match(readFileSync("lib/tv-assistant.ts", "utf8"), /INSERT INTO tv_assistant_actions\(owner_id,room_id,booking_id,payload_json,summary,created_at,install_id\)/);
  await query(`INSERT INTO tv_requests(owner_id,room_id,booking_id,kind,status,created_at,details_json,install_id) VALUES($1,$2,NULL,'towels','open',$3,NULL,$4)`, [o, r.id, Date.now(), a!.installId]);
  assert.equal((await query(`SELECT install_id FROM tv_requests WHERE room_id=$1`, [r.id])).rows[0].install_id, A);
});

test("security 7: the legitimate TV keeps working after a reboot / app restart (same id and key → new session); keys and sessions are never stored or sent in clear", async () => {
  const { pool, query } = await fresh();
  const r = await room(query, "Q1");
  await enroll(pool, r.screen, A, keyA);
  const before = await session(pool, r.screen, A, keyA);
  // Restart: the app keeps its id and key (private storage) and simply asks again; the old session also still works.
  const after = await session(pool, r.screen, A, keyA);
  assert.equal((await access(pool, r.token, after))?.mode, "device");
  assert.equal((await access(pool, r.token, before))?.mode, "device");
  // Only hashes are stored.
  const inst = (await query(`SELECT device_key_hash FROM tv_installations WHERE install_id=$1`, [A])).rows[0];
  assert.equal(inst.device_key_hash, deviceKeyHash(keyA));
  assert.notEqual(inst.device_key_hash, keyA);
  assert.equal(deviceKeyMatches(String(inst.device_key_hash), keyA), true);
  const sess = after!.split("corali_tv_device=")[1];
  assert.equal((await query(`SELECT count(*)::int AS n FROM tv_device_sessions WHERE id_hash=$1`, [sess])).rows[0].n, 0, "the session itself is not stored");
  assert.equal((await query(`SELECT count(*)::int AS n FROM tv_device_sessions WHERE id_hash=$1`, [createHash("sha256").update(sess).digest("hex")])).rows[0].n, 1);
  assert.ok(DEVICE_SESSION_MS <= 24 * 3_600_000);
  assert.deepEqual([normalizeDeviceKey("A".repeat(64)), normalizeDeviceKey(keyA), sessionFromCookie(`a=b; corali_tv_device=${"f".repeat(64)}`)], [null, keyA, "f".repeat(64)]);
  // The app: id and key created once and kept; the key only in headers; the session only as an HttpOnly cookie.
  const prefs = readFileSync("android-tv/src/gr/hotelcorali/tv/Prefs.java", "utf8");
  assert.match(prefs, /new java\.security\.SecureRandom\(\)\.nextBytes\(b\)/);
  assert.match(prefs, /http\.setRequestProperty\("X-Corali-Device-Key", deviceKey\(\)\);/);
  const wake = readFileSync("android-tv/src/gr/hotelcorali/tv/WakeService.java", "utf8");
  assert.doesNotMatch(wake, /&iid=|deviceKey\(\)\s*\+|"&key=/, "nothing of the identity in a URL");
  const ds = readFileSync("android-tv/src/gr/hotelcorali/tv/DeviceSession.java", "utf8");
  assert.match(ds, /COOKIE \+ "=" \+ session \+ "; Path=\/; Max-Age=" \+ maxAge \+ "; Secure; HttpOnly; SameSite=Strict"/);
  assert.match(readFileSync("android-tv/src/gr/hotelcorali/tv/MainActivity.java", "utf8"), /DeviceSession\.ensure\(MainActivity\.this, false\)/, "after a restart");
  for (const f of ["app/tv/[token]/tv-screen.tsx", "app/tv/[token]/tv-assistant.tsx"]) assert.doesNotMatch(readFileSync(f, "utf8"), /corali_tv_device|device-key|deviceKey/i, `${f}: no credential in page JavaScript`);
});

test("security 8: checkout-clearing protections unchanged — only the verified, key-holding installation gets a run; rooms without one are warned", async () => {
  const { pool, query } = await fresh();
  const r = await room(query, "Q1"), legacy = await room(query, "Q2");
  await enroll(pool, r.screen, A, keyA);
  const now = Date.now();
  const b = Number((await query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,'P','QA','2026-07-01','2026-07-03','checked_in',$2,1,0,$3,$3) RETURNING id`, [o, r.id, now])).rows[0].id);
  await query(`UPDATE bookings SET status='checked_out',checked_out_at=$2 WHERE id=$1`, [b, now]);
  const c = await pool.connect();
  try {
    assert.equal(await claimAgentJob(c, { owner: o, roomId: r.id, version: 22, identity: await ident(pool, r.screen, A, keyX) }), null, "copied id, wrong key");
    assert.equal(await claimAgentJob(c, { owner: o, roomId: r.id, version: 22, identity: await ident(pool, r.screen, A, null) }), null, "copied id, no key");
    assert.ok(await claimAgentJob(c, { owner: o, roomId: r.id, version: 22, identity: await ident(pool, r.screen, A, keyA) }), "the real TV");
  } finally { c.release(); }
  // A protected room whose TV is not enrolled: staff are told automatic clearing is not available.
  assert.equal((await access(pool, legacy.token, null))?.mode, "unpaired", "a ≤ 1.20 TV gets its welcome screen only once paired (red team P1)");
  assert.ok((await identityRisks(pool, o)).notEnrolled.includes("Q2"));
  const rel = await checkReliability({ pool, owner: o, now: Date.now() });
  const item = rel.areas.find((x: Row) => x.key === "turnover")?.items.find((i: Row) => i.key === "tv-identity-not-enrolled");
  assert.equal(item?.level, "warn");
  assert.match(String(item?.text), /η αυτόματη εκκαθάριση ΔΕΝ είναι διαθέσιμη μέχρι να εγκατασταθεί και να επιβεβαιωθεί το Corali TV 1\.21/);
});

test("security review: a released or vacated room never falls back to v205 rules — the revoked TV, a copied link and a self-made installation all get nothing until staff enroll a TV again", async () => {
  const { pool, query } = await fresh();
  const r = await room(query, "Q1");
  await enroll(pool, r.screen, A, keyA);
  const cookie = await session(pool, r.screen, A, keyA);
  const c = await pool.connect();
  try { await c.query("BEGIN"); await releaseBinding(c, { owner: o, screenId: r.screen, staffId: "1" }); await c.query("COMMIT"); } finally { c.release(); }
  for (const ck of [cookie, null]) assert.equal((await access(pool, r.token, ck))?.mode, "guest");
  const revoked = await ident(pool, r.screen, A, keyA);
  assert.deepEqual([revoked.state, revoked.code], ["MISMATCH", "INSTALLATION_REVOKED"], "the released TV itself");
  assert.equal((await ident(pool, r.screen, null, null, null)).state, "MISMATCH", "a link-only client");
  const selfMade = await ident(pool, r.screen, B, keyB);
  assert.deepEqual([selfMade.state, mayUseScreen(selfMade)], ["MISMATCH", false], "a new installation made by a link holder");
  assert.equal(await session(pool, r.screen, A, keyA), null);
  // A staff code enrolls a TV again (the released one, or a new one) → device access again.
  assert.equal((await enroll(pool, r.screen, A, keyA)).state, "VERIFIED");
  assert.equal((await access(pool, r.token, await session(pool, r.screen, A, keyA)))?.mode, "device");
  // Red team P1: a never-enrolled room gives the link alone nothing (it must be paired by staff) and is listed for
  // staff once an app uses it (tests/tv-legacy-pairing.test.ts covers the pairing).
  const old = await room(query, "Q9");
  await query(`UPDATE tv_screens SET app_version=21 WHERE id=$1`, [old.screen]);
  assert.equal((await access(pool, old.token, null))?.mode, "unpaired");
  assert.equal(mayActAsTv(await access(pool, old.token, null)), false);
  assert.deepEqual((await identityRisks(pool, o)).openLinks, ["Q9"]);
});

test("security review: the device-session endpoint limits only FAILED attempts; a record without a key accepts a key only with a staff setup code", async () => {
  const route = readFileSync("app/api/public/tv/[token]/device-session/route.ts", "utf8");
  assert.ok(route.indexOf("allowAttempt(") > route.indexOf("createDeviceSession("), "the limiter runs after the key check, on failures only");
  assert.match(route, /if \(!dh\.installId \|\| !dh\.deviceKey\) return Response\.json\(\{ ok: false, error: "NOT_VERIFIED" \}, \{ status: 403/);
  const { pool, query } = await fresh();
  const r = await room(query, "Q1");
  // A pre-release record without a key (as a 1.21 test build could have left).
  await query(`INSERT INTO tv_installations(owner_id,install_id,tv_screen_id,room_id,status,first_seen_at,last_seen_at) VALUES($1,$2,$3,$4,'PENDING',1,1)`, [o, A, r.screen, r.id]);
  assert.equal((await ident(pool, r.screen, A, keyX)).code, "DEVICE_KEY_MISSING", "a check cannot claim it");
  assert.equal((await query(`SELECT device_key_hash FROM tv_installations WHERE install_id=$1`, [A])).rows[0].device_key_hash, null);
  assert.equal((await enroll(pool, r.screen, A, keyA)).state, "VERIFIED", "a staff code can");
  assert.equal((await ident(pool, r.screen, A, keyX)).code, "DEVICE_KEY_INVALID");
  // The app renews when the cookie is gone, whatever the saved expiry says.
  assert.match(readFileSync("android-tv/src/gr/hotelcorali/tv/DeviceSession.java", "utf8"), /prefs\.sessionUntil\(\) - now > RENEW_BEFORE_MS && hasCookie\(prefs\)/);
});
