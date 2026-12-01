// Red team P1 (v206): a room whose TV has no verified installation (Corali TV ≤ 1.20) gives its welcome page (guest
// name, Wi-Fi, messages, requests) only to the TV page staff paired with the code shown on the screen — never to the
// link alone. On the real schema (PGlite).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { approveLegacyPairing, deviceAccess, legacyCookieHeader, legacyFromCookie, legacyPairingRequest, mayActAsTv, touchLegacyPairing, unpairLegacy, LEGACY_MAX_PENDING, LEGACY_PENDING_MS } from "../scripts/tv-device-auth.mjs";
import { enrollOnSetup, identityOverview, identityRisks } from "../scripts/tv-identity.mjs";

const o = "hotel-corali";
type Row = Record<string, unknown>;
async function fresh() {
  const db = new PGlite();
  await db.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const query = async (sql: string, params: unknown[] = []) => { const r = await db.query<Row>(sql, params); return { rows: r.rows, rowCount: r.affectedRows || r.rows.length }; };
  return { pool: { query }, query };
}
type P = Awaited<ReturnType<typeof fresh>>["pool"];
async function room(q: P["query"], code: string) {
  const now = Date.now();
  const id = Number((await q(`INSERT INTO rooms(owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,$2,'qa',2,1,10000,'clean') RETURNING id`, [o, code])).rows[0].id);
  const token = `tok-${code}-${now}-abcdefgh`;
  const screen = Number((await q(`INSERT INTO tv_screens(owner_id,room_id,token,created_at,active,app_version) VALUES($1,$2,$3,$4,1,11) RETURNING id`, [o, id, token, now])).rows[0].id);
  return { id, screen, token, code };
}
const access = (pool: P, token: string, cookie: string | null, now?: number) => deviceAccess(pool, { token, cookie, now });
/** What the old TV page does: ask with its cookie (if any); returns the cookie header it then holds and the code. */
async function ask(pool: P, token: string, cookie: string | null, now = Date.now()) {
  const a = await access(pool, token, cookie, now);
  const p = await legacyPairingRequest(pool, { access: a, userAgent: "Mozilla/5.0 CoraliTV/1.11", ip: "203.0.113.7", now });
  return { mode: a?.mode, cookie: p ? `corali_tv_legacy=${p.cookie}` : cookie, code: p?.code ?? null, isNew: p?.isNew ?? false };
}

test("red team P1: the link alone gets no guest data — only the TV page staff paired with the on-screen code", async () => {
  const { pool, query } = await fresh();
  const r = await room(query, "112"), other = await room(query, "114");
  // Before pairing: no cookie, a garbage cookie, a well-formed unknown cookie — nothing of the room.
  for (const cookie of [null, "", "corali_tv_legacy=zz", `corali_tv_legacy=${"0".repeat(64)}`, `corali_tv_device=${"1".repeat(64)}`]) {
    const a = await access(pool, r.token, cookie);
    assert.equal(a?.mode, "unpaired", String(cookie));
    assert.equal(mayActAsTv(a), false, String(cookie));
  }
  // The TV page asks: a new cookie + 6-digit code; asking again with the cookie gives the same code, no new cookie.
  const tv = await ask(pool, r.token, null);
  assert.ok(tv.isNew && /^[0-9]{6}$/.test(tv.code ?? ""));
  const again = await ask(pool, r.token, tv.cookie);
  assert.deepEqual([again.code, again.isNew, again.cookie], [tv.code, false, tv.cookie]);
  assert.equal(mayActAsTv(await access(pool, r.token, tv.cookie)), false, "waiting for staff: still nothing");
  // Someone with a copied link asks too: a different code, never the TV's.
  const intruder = await ask(pool, r.token, null);
  assert.notEqual(intruder.code, tv.code);
  // Staff: wrong / malformed code, the code of another room, a room with a verified TV → refused.
  for (const code of ["000000x", "12345", "", tv.code === "999999" ? "999998" : "999999"]) assert.equal((await approveLegacyPairing(pool, { owner: o, screenId: r.screen, code, staffId: "7" })).ok, false, code);
  assert.equal((await approveLegacyPairing(pool, { owner: o, screenId: other.screen, code: tv.code!, staffId: "7" })).error, "PAIRING_CODE_INVALID", "the code belongs to 112, not 114");
  // Staff type the code read on the TV in room 112.
  assert.deepEqual(await approveLegacyPairing(pool, { owner: o, screenId: r.screen, code: tv.code!, staffId: "7" }), { ok: true });
  const paired = await access(pool, r.token, `x=1; ${tv.cookie}; y=2`);
  assert.equal(paired?.mode, "legacy");
  assert.equal(mayActAsTv(paired), true);
  // The intruder's request was removed with the approval; its cookie, no cookie, the TV cookie on another room → nothing.
  for (const [token, cookie] of [[r.token, intruder.cookie], [r.token, null], [other.token, tv.cookie]] as const) assert.equal(mayActAsTv(await access(pool, token, cookie)), false, `${token} ${cookie}`);
  assert.equal(Number((await query(`SELECT count(*)::int AS n FROM tv_legacy_pairings WHERE tv_screen_id=$1`, [r.screen])).rows[0].n), 1);
  // The cookie itself is never stored — only its hash.
  const stored = (await query(`SELECT id_hash,code,approved_by FROM tv_legacy_pairings WHERE tv_screen_id=$1`, [r.screen])).rows[0];
  assert.notEqual(stored.id_hash, legacyFromCookie(tv.cookie));
  assert.deepEqual([stored.code, stored.approved_by], [null, "7"]);
  // Re-pairing (TV replaced): the new page's code replaces the old pairing.
  const newTv = await ask(pool, r.token, null);
  assert.equal((await approveLegacyPairing(pool, { owner: o, screenId: r.screen, code: newTv.code!, staffId: "7" })).ok, true);
  assert.equal(mayActAsTv(await access(pool, r.token, tv.cookie)), false, "old pairing replaced");
  assert.equal(mayActAsTv(await access(pool, r.token, newTv.cookie)), true);
  // Unpair: back to the code screen.
  assert.deepEqual(await unpairLegacy(pool, { owner: o, screenId: r.screen }), { ok: true });
  assert.equal((await access(pool, r.token, newTv.cookie))?.mode, "unpaired");
  assert.equal((await unpairLegacy(pool, { owner: o, screenId: r.screen })).ok, false);
});

test("red team P1: pairing requests expire, are capped per room, and a verified TV (1.21) takes over without pairing", async () => {
  const { pool, query } = await fresh();
  const r = await room(query, "112");
  const t0 = Date.now();
  const first = await ask(pool, r.token, null, t0);
  // Not seen again for longer than LEGACY_PENDING_MS: the code no longer pairs.
  assert.equal((await approveLegacyPairing(pool, { owner: o, screenId: r.screen, code: first.code!, staffId: "1", now: t0 + LEGACY_PENDING_MS + 1 })).ok, false);
  // A flood of requests keeps at most LEGACY_MAX_PENDING; the TV that keeps asking stays.
  const tv = await ask(pool, r.token, null, t0);
  for (let i = 1; i <= LEGACY_MAX_PENDING + 4; i++) { await ask(pool, r.token, null, t0 + i * 10); await ask(pool, r.token, tv.cookie, t0 + i * 10 + 5); }
  assert.ok(Number((await query(`SELECT count(*)::int AS n FROM tv_legacy_pairings WHERE tv_screen_id=$1 AND status='PENDING'`, [r.screen])).rows[0].n) <= LEGACY_MAX_PENDING);
  assert.equal((await approveLegacyPairing(pool, { owner: o, screenId: r.screen, code: tv.code!, staffId: "1", now: t0 + 1000 })).ok, true);
  // last seen is renewed for staff (at most every 10 minutes).
  const later = t0 + 3_600_000;
  await touchLegacyPairing(pool, { access: await access(pool, r.token, tv.cookie), now: later });
  assert.equal(Number((await query(`SELECT last_seen_at FROM tv_legacy_pairings WHERE tv_screen_id=$1`, [r.screen])).rows[0].last_seen_at), later);
  // Staff overview: paired, no code listed; the reliability list no longer names the room.
  const ov = (await identityOverview(pool, o)).screens.find((x) => x.screenId === r.screen)!;
  assert.equal(ov.legacy.pairedBy, null);
  assert.ok(ov.legacy.pairedAt);
  assert.ok(!JSON.stringify(ov).includes(String(tv.code)));
  assert.deepEqual((await identityRisks(pool, o)).openLinks, []);
  const unpairedRoom = await room(query, "115");
  assert.deepEqual((await identityRisks(pool, o)).openLinks, ["115"]);
  // Enrolling a verified installation: device mode rules; the old cookie gives nothing; pairing is refused.
  const c = { query, release() {} };
  await query(`UPDATE tv_screens SET setup_code_hash=NULL WHERE id=$1`, [r.screen]);
  const e = await enrollOnSetup(c as never, { owner: o, screenId: r.screen, installId: "1b4e28ba-2fa1-4d2a-9f3c-1a2b3c4d5e6f", deviceKey: "a1".repeat(32), version: 22 });
  assert.equal(e.state, "VERIFIED");
  assert.equal((await access(pool, r.token, tv.cookie))?.mode, "guest");
  const n = await ask(pool, unpairedRoom.token, null);
  assert.equal((await approveLegacyPairing(pool, { owner: o, screenId: r.screen, code: n.code!, staffId: "1" })).error, "ROOM_HAS_VERIFIED_TV");
});

test("red team P1: the cookie is HttpOnly + SameSite=Strict (+ Secure on HTTPS); routes and page are wired", () => {
  assert.match(legacyCookieHeader("a".repeat(64), true), /^corali_tv_legacy=a{64}; Path=\/; Max-Age=\d+; HttpOnly; SameSite=Strict; Secure$/);
  assert.doesNotMatch(legacyCookieHeader("a".repeat(64), false), /Secure/);
  assert.equal(legacyFromCookie(`a=1; corali_tv_legacy=${"b".repeat(64)}`), "b".repeat(64));
  assert.equal(legacyFromCookie(`corali_tv_legacy=${"B".repeat(64)}`), null);
  const route = readFileSync("app/api/public/tv/[token]/route.ts", "utf8");
  // The unpaired branch returns before any room data is read.
  assert.ok(route.indexOf('access?.mode === "unpaired"') < route.indexOf("tvScreenData("));
  assert.match(route, /error: "PAIRING_REQUIRED", pairing: p \? \{ code: p\.code \} : null \}, \{ status: 401/);
  assert.match(route, /tvLegacyPairing\(access, request, ip, \(\) => allowAttempt\(/, "every new request is rate-limited");
  assert.doesNotMatch(route, /!access\.legacyPairing && !\(await allowAttempt/, "not only requests without a cookie");
  // Every guest-page action is gated by mayActAsTv (unpaired → false).
  for (const f of ["assistant", "cancel", "instay", "request", "seen", "message-image/[id]"]) assert.match(readFileSync(`app/api/public/tv/[token]/${f}/route.ts`, "utf8"), /mayActAsTv\(/, f);
  const admin = readFileSync("app/api/pms/tv-privacy/route.ts", "utf8");
  assert.match(admin, /action: z\.literal\("pair_legacy"\), screenId: z\.number\(\)\.int\(\)\.positive\(\), code: z\.string\(\)\.regex\(\/\^\[0-9\]\{6\}\$\/\)/);
  // Admin only (integrations.write), audited.
  assert.match(admin, /requireApiUser\(x\.action === "review" \|\| x\.action === "review_departure" \|\| x\.action === "ack_identity" \? "reservations\.write" : "integrations\.write"\)/);
  assert.match(admin, /export const POST = audited\(/);
  const page = readFileSync("app/tv/[token]/tv-screen.tsx", "utf8");
  assert.match(page, /e\?\.error === "PAIRING_REQUIRED"/);
});

test("red team P1 review: made-up cookies cannot bypass the limit on new requests; an approval of a request pushed out reports failure", async () => {
  const { pool, query } = await fresh();
  const r = await room(query, "112");
  const t0 = Date.now();
  const tv = await ask(pool, r.token, null, t0);
  let budget = 3;
  const allowNew = async () => budget-- > 0;
  const flood = async (cookie: string | null, i: number) => legacyPairingRequest(pool, { access: await access(pool, r.token, cookie, t0 + i), ip: "198.51.100.9", now: t0 + i, allowNew });
  // The TV's own waiting request is never limited.
  for (let i = 1; i <= 20; i++) assert.equal((await legacyPairingRequest(pool, { access: await access(pool, r.token, tv.cookie, t0 + i), now: t0 + i, allowNew: async () => false }))?.code, tv.code);
  // Made-up cookies and no cookie: each counts as a new request.
  const results = [];
  for (let i = 0; i < 12; i++) results.push(await flood(i % 2 ? `corali_tv_legacy=${String(i).padStart(64, "f")}` : null, 100 + i));
  assert.equal(results.filter((x) => x && !x.limited).length, 3);
  assert.ok(results.slice(3).every((x) => x?.limited));
  // The TV's code still pairs.
  assert.equal((await approveLegacyPairing(pool, { owner: o, screenId: r.screen, code: tv.code!, staffId: "1", now: t0 + 200 })).ok, true);
  // A request removed between the lookup and the update is not reported as approved.
  const r2 = await room(query, "113");
  const other = await ask(pool, r2.token, null, t0);
  const racing = { query: async (sql: string, params: unknown[] = []) => {
    if (/^UPDATE tv_legacy_pairings SET status='APPROVED'/.test(sql)) await query(`DELETE FROM tv_legacy_pairings WHERE tv_screen_id=$1`, [r2.screen]);
    return query(sql, params);
  } };
  assert.deepEqual(await approveLegacyPairing(racing, { owner: o, screenId: r2.screen, code: other.code!, staffId: "1", now: t0 + 10 }), { ok: false, error: "PAIRING_CODE_INVALID" });
});
