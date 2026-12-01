/* eslint-disable @typescript-eslint/no-explicit-any -- test harness: module hooks and route stubs */
// v207 red team: rate limiting behind the hotel's shared NAT, malicious registrations inside an open install window,
// replay / concurrency of signed TV requests. Runs the REAL route handlers (app/api/public/tv2/*/route.ts), the real
// lib/tv2-http.ts + lib/request-limit.ts (allowAttempt on public_request_limits) and scripts/tv2.mjs against PGlite.
// Only "@/lib/db", "@/lib/env" and "@/lib/security-center" are replaced (module hooks below) by thin PGlite adapters.
//
// What PGlite can and cannot show: it is ONE connection, so every "parallel" Promise.all here is serialised by the
// transaction chain — it proves the single-use logic (DELETE … RETURNING, ON CONFLICT, window counter) is correct when
// requests interleave at transaction boundaries, NOT that row locks hold under true concurrency. True races (parallel
// replay, same-key registration, 1-slot window, two approvals of one room, concurrent upgrades) are only exercised on
// real PostgreSQL by release-qa flow F24 (scripts/release-qa.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
import path from "node:path";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";

const ROOT = process.cwd();
const OWNER = "hotel-corali", ORIGIN = "https://booking.example";
const dataUrl = (code: string) => `data:text/javascript,${encodeURIComponent(code)}`;
const MOCKS: Record<string, string> = {
  "@/lib/db": dataUrl(`export const withTransaction = (fn) => globalThis.__TV2RT.tx(fn); export const db = () => globalThis.__TV2RT.c;`),
  "@/lib/env": dataUrl(`export const env = () => ({ PMS_OWNER_ID: ${JSON.stringify(OWNER)}, BOOKING_ORIGIN: ${JSON.stringify(ORIGIN)} });`),
  "@/lib/security-center": dataUrl(`export async function recordSecurityEvent(...a) { (globalThis.__TV2SEC ??= []).push(a); }`),
};
registerHooks({
  resolve(specifier, context, next) {
    if (MOCKS[specifier]) return { url: MOCKS[specifier], format: "module", shortCircuit: true };
    if (specifier.startsWith("@/lib/")) return { url: pathToFileURL(path.join(ROOT, "lib", `${specifier.slice(6)}.ts`)).href, format: "module-typescript", shortCircuit: true };
    return next(specifier, context);
  },
});

const tv2 = await import("../scripts/tv2.mjs");
const core = await import("../scripts/tv2-core.mjs");
const { allowAttempt } = await import("../lib/request-limit.ts");
const routes = {
  challenge: await import("../app/api/public/tv2/challenge/route.ts"),
  register: await import("../app/api/public/tv2/register/route.ts"),
  session: await import("../app/api/public/tv2/session/route.ts"),
  report: await import("../app/api/public/tv2/report/route.ts"),
  ack: await import("../app/api/public/tv2/identify-ack/route.ts"),
};

type Row = Record<string, unknown>;
type Json = Record<string, any>;
async function fresh() {
  const pg = new PGlite();
  await pg.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const query = async (sql: string, params: unknown[] = []) => { const r = await pg.query<Row>(sql, params); return { rows: r.rows, rowCount: r.affectedRows || r.rows.length }; };
  let chain: Promise<void> = Promise.resolve();
  const tx = async <T>(fn: (c: { query: typeof query }) => Promise<T>): Promise<T> => {
    let release!: () => void; const prev = chain; chain = new Promise<void>((r) => { release = r; }); await prev;
    try { await query("BEGIN"); const r = await fn({ query }); await query("COMMIT"); return r; } catch (e) { await query("ROLLBACK"); throw e; } finally { release(); }
  };
  const db = { c: { query }, query, tx };
  (globalThis as any).__TV2RT = db;
  (globalThis as any).__TV2SEC = [];
  return db;
}
type DB = Awaited<ReturnType<typeof fresh>>;

const INFO = { manufacturer: "HORIZON", model: "43HQ8590U/D", deviceName: "tv", androidRelease: "11", sdkInt: 30, buildFingerprint: "horizon/fw:11/RP1A/100:user/release-keys", appVersion: 23, keySecurity: "TEE" };
const CAPS = { volume_control: { mechanisms: ["audiomanager"], permission: true } };
function makeTv(info: Row = INFO) {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const spki = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const deviceId = core.deviceIdOf(spki);
  const signFor = (purpose: string, nonce: string, ts: number, body: unknown = null, over: Row = {}) =>
    sign("sha256", Buffer.from(core.signedMessage({ owner: String(over.owner ?? OWNER), origin: String(over.origin ?? ORIGIN), deviceId: String(over.deviceId ?? deviceId), purpose, nonce, ts, body })), { key: privateKey, dsaEncoding: "der" }).toString("base64");
  return { spki, deviceId, info, signFor };
}
type Tv = ReturnType<typeof makeTv>;
const preId = () => makeTv().deviceId;

// ── HTTP through the real route handlers ──
const HOTEL_IP = "203.0.113.7", OTHER_IP = "198.51.100.9";
const hdr = (ip: string, extra: Row = {}) => ({ "content-type": "application/json", "x-corali-client-ip": ip, ...extra } as Record<string, string>);
async function res(r: Response) { return { status: r.status, body: (await r.json()) as Json }; }
const getChallenge = async (ip: string, device: string, purpose: string) =>
  res(await routes.challenge.GET(new Request(`${ORIGIN}/api/public/tv2/challenge?device=${encodeURIComponent(device)}&purpose=${encodeURIComponent(purpose)}`, { headers: hdr(ip) })));
const post = async (route: keyof typeof routes, ip: string, body: unknown) =>
  res(await (routes[route] as any).POST(new Request(`${ORIGIN}/api/public/tv2/${route}`, { method: "POST", headers: hdr(ip), body: typeof body === "string" ? body : JSON.stringify(body) })));

async function httpRegister(ip: string, tv: Tv, opts: Row = {}) {
  const pre = String(opts.pre ?? preId());
  const ch = await getChallenge(ip, pre, "register");
  assert.equal(ch.status, 200, `register challenge: ${JSON.stringify(ch.body)}`);
  const payload = String(opts.payload ?? JSON.stringify({ spki: tv.spki, device: tv.info, caps: CAPS, attestation: null }));
  const ts = Date.now();
  return post("register", ip, { payload, challengeId: pre, nonce: ch.body.nonce, ts, sig: (opts.signer as Tv ?? tv).signFor("register", ch.body.nonce, ts, payload) });
}
async function signedReq(ip: string, tv: Tv, purpose: string, payload: string | null = null) {
  const ch = await getChallenge(ip, tv.deviceId, purpose);
  if (ch.status !== 200) return { status: ch.status, body: ch.body, req: null as Json | null };
  const ts = Date.now();
  const req: Json = { deviceId: tv.deviceId, nonce: ch.body.nonce, ts, sig: tv.signFor(purpose, ch.body.nonce, ts, payload) };
  if (payload !== null) req.payload = payload;
  return { ...(await post(purpose === "identify-ack" ? "ack" : (purpose as keyof typeof routes), ip, req)), req };
}
const httpSession = (ip: string, tv: Tv) => signedReq(ip, tv, "session");
const httpReport = (ip: string, tv: Tv) => signedReq(ip, tv, "report", JSON.stringify({ device: tv.info, caps: CAPS }));
async function badSession(ip: string, tv: Tv) {
  const ch = await getChallenge(ip, tv.deviceId, "session");
  return post("session", ip, { deviceId: tv.deviceId, nonce: ch.body.nonce, ts: Date.now(), sig: makeTv().signFor("session", ch.body.nonce, Date.now()) });
}

// ── direct DB helpers (staff side) ──
async function room(db: DB, code: string) {
  const now = Date.now();
  const id = Number((await db.query(`INSERT INTO rooms(owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,$2,'qa',2,1,10000,'clean') RETURNING id`, [OWNER, code])).rows[0].id);
  const screen = Number((await db.query(`INSERT INTO tv_screens(owner_id,room_id,token,created_at,active) VALUES($1,$2,$3,$4,1) RETURNING id`, [OWNER, id, `tok-${code}-${now}-abcdefgh`, now])).rows[0].id);
  return { id, screen };
}
const openWin = (db: DB, n = 2) => db.tx((c) => tv2.openWindow(c, { owner: OWNER, minutes: 30, maxDevices: n, by: "1" }));
async function directRegister(db: DB, tv: Tv, extra: Row = {}) {
  const pre = preId();
  const nonce = (await tv2.issueChallenge(db.c, { owner: OWNER, deviceId: pre, purpose: "register" }) as Json).nonce; const ts = Date.now();
  const payload = JSON.stringify({ spki: tv.spki, device: tv.info, caps: CAPS, attestation: null });
  return db.tx((c) => tv2.register(c, { owner: OWNER, origin: ORIGIN, payload, challengeId: pre, nonce, ts, sig: tv.signFor("register", nonce, ts, payload), ip: HOTEL_IP, ...extra })) as Promise<Json>;
}
async function directAck(db: DB, tv: Tv) {
  const nonce = (await tv2.issueChallenge(db.c, { owner: OWNER, deviceId: tv.deviceId, purpose: "identify-ack" }) as Json).nonce; const ts = Date.now();
  return db.tx((c) => tv2.identifyAck(c, { owner: OWNER, origin: ORIGIN, deviceId: tv.deviceId, nonce, ts, sig: tv.signFor("identify-ack", nonce, ts) })) as Promise<Json>;
}
async function enroll(db: DB, tv: Tv, screen: number, replace = false) {
  assert.equal((await db.tx((c) => tv2.requestIdentify(c, { owner: OWNER, deviceId: tv.deviceId, by: "1" })) as Json).ok, true);
  assert.equal((await directAck(db, tv)).ok, true);
  assert.equal((await db.tx((c) => tv2.confirmMatch(c, { owner: OWNER, deviceId: tv.deviceId, by: "1" })) as Json).ok, true);
  return db.tx((c) => tv2.approve(c, { owner: OWNER, deviceId: tv.deviceId, screenId: screen, replace, by: "1" })) as Promise<Json>;
}
async function directSession(db: DB, tv: Tv, o: Row = {}) {
  const nonce = String(o.nonce ?? (await tv2.issueChallenge(db.c, { owner: OWNER, deviceId: tv.deviceId, purpose: "session" }) as Json).nonce);
  const now = Number(o.now ?? Date.now()), ts = Number(o.ts ?? now);
  return db.tx((c) => tv2.createSession(c, { owner: OWNER, origin: ORIGIN, deviceId: tv.deviceId, nonce, ts, sig: String(o.sig ?? tv.signFor("session", nonce, ts)), now })) as Promise<Json>;
}
const count = async (db: DB, sql: string, p: unknown[] = []) => Number((await db.query(sql, p)).rows[0].n);

/** An ACTIVE fleet: `active` TVs approved into their own rooms, `pending` more left PENDING. */
async function fleet(db: DB, active: number, pending: number) {
  const tvs: { tv: Tv; active: boolean }[] = [];
  for (let i = 0; i < active + pending; i += 10) {
    const n = Math.min(10, active + pending - i);
    await openWin(db, n);
    for (let k = 0; k < n; k++) {
      const tv = makeTv(); assert.equal((await directRegister(db, tv)).ok, true);
      const isActive = i + k < active;
      if (isActive) { const r = await room(db, `R${i + k}`); assert.equal((await enroll(db, tv, r.screen)).ok, true); }
      tvs.push({ tv, active: isActive });
    }
  }
  await db.tx((c) => tv2.closeWindow(c, { owner: OWNER }));
  return tvs;
}

// ═══════════════════════════════ 1. shared NAT rate limiting ═══════════════════════════════

test("NAT-1: 40 TVs behind one public address (30 ACTIVE, 10 PENDING) polling sessions + reports 4× are never limited", async () => {
  const db = await fresh(); const tvs = await fleet(db, 30, 10);
  let sessions = 0, reports = 0;
  for (let round = 0; round < 4; round++) {
    for (const { tv, active } of tvs) {
      const s = await httpSession(HOTEL_IP, tv); sessions++;
      if (active) assert.equal(s.status, 200, `round ${round}: ${JSON.stringify(s.body)}`);
      else assert.deepEqual([s.status, s.body.error], [403, "PENDING"]);
      if (active && round < 2) { const r = await httpReport(HOTEL_IP, tv); reports++; assert.equal(r.status, 200, JSON.stringify(r.body)); }
    }
  }
  assert.ok(sessions > 120, "more successful session requests than the session failure limit (120/h)");
  assert.equal(reports, 60);
  assert.equal(((globalThis as any).__TV2SEC as unknown[]).length, 0, "no request was rate-limited");
  assert.equal(await count(db, `SELECT count(*)::int AS n FROM public_request_limits WHERE blocked_until IS NOT NULL`), 0);
});

test("NAT-2: an attacker behind the hotel NAT burning the session-failure budget gets TOO_MANY, but legitimate TVs on the same address keep working (no lockout of successes)", async () => {
  const db = await fresh(); const tvs = await fleet(db, 3, 1); const victim = tvs[0].tv, pend = tvs[3].tv;
  const statuses: string[] = [];
  for (let i = 0; i < 125; i++) statuses.push(String((await badSession(HOTEL_IP, victim)).body.error));
  assert.equal(statuses.slice(0, 120).every((e) => e === "PROOF_FAILED"), true);
  assert.deepEqual(statuses.slice(120), ["TOO_MANY", "TOO_MANY", "TOO_MANY", "TOO_MANY", "TOO_MANY"]);
  // the SAME address: every legitimate TV (even the targeted one) still gets its session / PENDING / report
  for (const { tv, active } of tvs) {
    const s = await httpSession(HOTEL_IP, tv);
    assert.equal(s.status, active ? 200 : 403, JSON.stringify(s.body));
    if (active) assert.equal((await httpReport(HOTEL_IP, tv)).status, 200);
  }
  assert.equal((await httpSession(HOTEL_IP, pend)).body.error, "PENDING");
  // side effect: a legitimate TV's OWN honest failure (e.g. its challenge expired / was evicted) is now masked as TOO_MANY
  const ch = await getChallenge(HOTEL_IP, victim.deviceId, "session");
  await db.query(`DELETE FROM tv_device_challenges`); // challenge gone (expired / evicted) before the TV posts
  const ts = Date.now();
  const masked = await post("session", HOTEL_IP, { deviceId: victim.deviceId, nonce: ch.body.nonce, ts, sig: victim.signFor("session", ch.body.nonce, ts) });
  assert.deepEqual([masked.status, masked.body.error], [429, "TOO_MANY"], "honest failure reported as TOO_MANY for 1 h (diagnostics only; a retry with a fresh challenge works)");
  assert.equal((await httpSession(HOTEL_IP, victim)).status, 200);
  // another address is not affected at all
  assert.equal((await badSession(OTHER_IP, victim)).body.error, "PROOF_FAILED");
});

test("NAT-3 (fixed): junk challenge requests from the hotel NAT never starve the legitimate TVs; register challenges are capped per address", async () => {
  const db = await fresh(); const tvs = await fleet(db, 2, 0);
  // 650 junk challenge requests (invalid device id): counted as failures; from #601 on the ATTACKER's junk is refused
  for (let i = 0; i < 600; i++) assert.equal((await getChallenge(HOTEL_IP, "x", "session")).status, 400);
  for (let i = 0; i < 50; i++) assert.equal((await getChallenge(HOTEL_IP, "x", "session")).body.error, "TOO_MANY");
  // every legitimate TV on the same public address still gets challenges, sessions and reports
  for (const { tv: t } of tvs) assert.equal((await httpSession(HOTEL_IP, t)).status, 200, "legitimate TV not starved");
  // register challenges (random pre-ids create rows) are capped at 120 / min per address
  let limited = 0;
  for (let i = 0; i < 130; i++) if ((await getChallenge(HOTEL_IP, preId(), "register")).body.error === "TOO_MANY") limited++;
  assert.equal(limited, 10);
  // «upgrade» challenges (any unknown new-key id) share that cap (full review: unlimited rows otherwise)
  assert.equal((await getChallenge(HOTEL_IP, preId(), "upgrade")).body.error, "TOO_MANY");
  assert.equal((await getChallenge(OTHER_IP, preId(), "upgrade")).body.ok, true);
  // …which does not touch the session / report traffic of the installed TVs
  for (const { tv: t } of tvs) assert.equal((await httpSession(HOTEL_IP, t)).status, 200);
});

test("NAT-4: the failure limiter masks the response but is not a gate — a limited address's requests are still fully processed", async () => {
  const db = await fresh(); const tvs = await fleet(db, 1, 0); const tv = tvs[0].tv;
  for (let i = 0; i < 121; i++) await badSession(OTHER_IP, tv);
  assert.equal((await badSession(OTHER_IP, tv)).body.error, "TOO_MANY");
  // a correct proof from the limited address is still accepted (successes are never gated)
  assert.equal((await httpSession(OTHER_IP, tv)).status, 200);
  // a failing request from the limited address still runs (signature checked, challenge burnt) → no load shedding
  const ch = await getChallenge(OTHER_IP, tv.deviceId, "session");
  assert.equal(await count(db, `SELECT count(*)::int AS n FROM tv_device_challenges WHERE device_id=$1 AND purpose='session'`, [tv.deviceId]), 1);
  await post("session", OTHER_IP, { deviceId: tv.deviceId, nonce: ch.body.nonce, ts: Date.now(), sig: "AAAA" });
  assert.equal(await count(db, `SELECT count(*)::int AS n FROM tv_device_challenges WHERE device_id=$1 AND purpose='session'`, [tv.deviceId]), 0, "challenge consumed although the address is limited");
  // allowAttempt itself: blocked → stays blocked without counting, independent of max
  assert.equal(await allowAttempt("tv2-session-fail:" + OTHER_IP, 120, 3_600_000, 3_600_000), false);
});

test("NAT-5: 11 forged registrations from the hotel address exhaust the register-failure budget (10/h); a real TV on that address still registers", async () => {
  const db = await fresh(); await openWin(db, 3); const victim = makeTv(), evil = makeTv();
  const errs: string[] = [];
  for (let i = 0; i < 11; i++) errs.push(String((await httpRegister(HOTEL_IP, victim, { signer: evil })).body.error));
  assert.deepEqual([errs[9], errs[10]], ["PROOF_FAILED", "TOO_MANY"]);
  assert.equal((await httpRegister(HOTEL_IP, makeTv())).body.ok, true, "valid proof from the limited address → PENDING");
  assert.equal(await count(db, `SELECT count(*)::int AS n FROM tv_devices`), 1);
});

// ═══════════════════════════════ 2. malicious registrations in an open window ═══════════════════════════════

test("REG-1: junk keys from ONE address fill every window slot and then MAX_PENDING_TOTAL; successes are not counted per IP (design §2.2 says 10/IP/h)", async () => {
  const db = await fresh(); const legit = makeTv();
  await openWin(db, 10);
  for (let i = 0; i < 10; i++) assert.equal((await httpRegister(HOTEL_IP, makeTv({ ...INFO, model: `JUNK-${i}` }))).body.ok, true);
  const full = await httpRegister(HOTEL_IP, legit);
  assert.deepEqual([full.status, full.body.error], [403, "INSTALL_WINDOW_FULL"], "the real TV is locked out of this window");
  await openWin(db, 10); // staff reopen — the attacker is faster again
  for (let i = 0; i < 10; i++) assert.equal((await httpRegister(HOTEL_IP, makeTv())).body.ok, true, "11th..20th successful registration from the same IP within the hour");
  await openWin(db, 10);
  const tooMany = await httpRegister(HOTEL_IP, legit);
  assert.deepEqual([tooMany.status, tooMany.body.error], [429, "TOO_MANY_PENDING"], "20 PENDING: no TV can be installed until staff reject / 24 h expiry");
  assert.equal(await count(db, `SELECT count(*)::int AS n FROM tv_devices WHERE status='PENDING'`), 20);
  // staff remedy: reject junk → a slot frees
  const junk = (await db.query(`SELECT device_id FROM tv_devices WHERE status='PENDING' LIMIT 1`)).rows[0].device_id as string;
  assert.equal((await db.tx((c) => tv2.reject(c, { owner: OWNER, deviceId: junk, by: "1" })) as Json).ok, true);
  assert.equal((await httpRegister(HOTEL_IP, legit)).body.ok, true);
  // 24 h later the junk expires on its own (status change, nothing deleted)
  await openWin(db, 10);
  const later = Date.now() + core.PENDING_TTL_MS + 1000;
  await db.tx((c) => tv2.openWindow(c, { owner: OWNER, maxDevices: 2, by: "1", now: later }));
  const t = makeTv(), pre = preId();
  const nonce = (await tv2.issueChallenge(db.c, { owner: OWNER, deviceId: pre, purpose: "register", now: later }) as Json).nonce;
  const payload = JSON.stringify({ spki: t.spki, device: t.info, caps: CAPS, attestation: null });
  assert.equal((await db.tx((c) => tv2.register(c, { owner: OWNER, origin: ORIGIN, payload, challengeId: pre, nonce, ts: later, sig: t.signFor("register", nonce, later, payload), now: later })) as Json).ok, true);
  assert.equal(await count(db, `SELECT count(*)::int AS n FROM tv_devices WHERE status='EXPIRED'`), 20);
});

test("REG-2: another TV's public key with the attacker's signature, wrong owner, wrong origin, edited body — all PROOF_FAILED; the victim can still register", async () => {
  const db = await fresh(); await openWin(db, 3); const victim = makeTv(), evil = makeTv();
  assert.equal((await httpRegister(OTHER_IP, victim, { signer: evil })).body.error, "PROOF_FAILED");
  for (const over of [{ owner: "other-hotel" }, { origin: "https://evil.example" }, { deviceId: evil.deviceId }]) {
    const pre = preId(); const ch = await getChallenge(OTHER_IP, pre, "register"); const ts = Date.now();
    const payload = JSON.stringify({ spki: victim.spki, device: victim.info, caps: CAPS, attestation: null });
    assert.equal((await post("register", OTHER_IP, { payload, challengeId: pre, nonce: ch.body.nonce, ts, sig: victim.signFor("register", ch.body.nonce, ts, payload, over) })).body.error, "PROOF_FAILED", JSON.stringify(over));
  }
  // same JSON, different whitespace than what was signed → refused (the signature covers the exact text)
  { const pre = preId(); const ch = await getChallenge(OTHER_IP, pre, "register"); const ts = Date.now();
    const o = { spki: victim.spki, device: victim.info, caps: CAPS, attestation: null };
    assert.equal((await post("register", OTHER_IP, { payload: JSON.stringify(o, null, 1), challengeId: pre, nonce: ch.body.nonce, ts, sig: victim.signFor("register", ch.body.nonce, ts, JSON.stringify(o)) })).body.error, "PROOF_FAILED"); }
  assert.equal(await count(db, `SELECT count(*)::int AS n FROM tv_devices`), 0, "nothing squatted, no window slot used");
  assert.equal((await httpRegister(HOTEL_IP, victim)).body.ok, true);
});

test("REG-3: oversize / malformed payloads are refused before anything is stored", async () => {
  const db = await fresh(); await openWin(db, 3); const tv = makeTv();
  // each probe from its own address: the register failure budget (10/h per address) would otherwise answer TOO_MANY
  let ipN = 0;
  const send = async (payload: unknown, o: Row = {}) => {
    const ip = `192.0.2.${++ipN}`;
    const pre = preId(); const ch = await getChallenge(ip, pre, "register"); const ts = Number(o.ts ?? Date.now());
    return post("register", ip, { payload, challengeId: o.challengeId ?? pre, nonce: ch.body.nonce, ts: o.tsRaw ?? ts, sig: typeof payload === "string" ? tv.signFor("register", ch.body.nonce, ts, payload) : "AAAA" });
  };
  const ok = { spki: tv.spki, device: tv.info, caps: CAPS, attestation: null };
  // whole body > 16 KB → 400 before parsing
  assert.deepEqual([(await post("register", OTHER_IP, "x".repeat(core.MAX_BODY_BYTES + 1))).status], [400]);
  assert.equal((await send(JSON.stringify({ ...ok, pad: "a".repeat(core.MAX_BODY_BYTES) }))).body.error, "INVALID");
  assert.equal((await send(ok)).body.error, "INVALID", "payload must be the signed TEXT, not an object");
  assert.equal((await send("[1,2]")).body.error, "INVALID");
  assert.equal((await send("{not json")).body.error, "INVALID");
  const p384 = generateKeyPairSync("ec", { namedCurve: "P-384" }).publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const ed = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const trailing = Buffer.concat([Buffer.from(tv.spki, "base64"), Buffer.from([0])]).toString("base64");
  for (const spki of [p384, ed, trailing, "", 42, "A".repeat(400)]) assert.equal((await send(JSON.stringify({ ...ok, spki }))).body.error, "INVALID_KEY", String(spki).slice(0, 20));
  for (const device of [null, {}, { ...INFO, buildFingerprint: "" }, { ...INFO, manufacturer: "​‮" }]) assert.equal((await send(JSON.stringify({ ...ok, device }))).body.error, "INVALID_DEVICE");
  assert.equal((await send(JSON.stringify(ok), { challengeId: "../../etc" })).body.error, "INVALID");
  assert.equal((await send(JSON.stringify(ok), { tsRaw: "abc" })).body.error, "STALE");
  assert.equal((await send(JSON.stringify(ok), { tsRaw: Date.now() + 0.5 })).body.error, "STALE", "non-integer ts");
  assert.equal((await send(JSON.stringify({ ...ok, attestation: ["AAAA"] }))).body.error, "ATTESTATION_INVALID");
  assert.equal((await send(JSON.stringify({ ...ok, attestation: Array(7).fill("AAAA") }))).body.error, "ATTESTATION_INVALID", "chain > 6");
  assert.equal(await count(db, `SELECT count(*)::int AS n FROM tv_devices`), 0);
  // hostile strings are clipped / stripped, never trusted
  const r = await send(JSON.stringify({ ...ok, device: { ...INFO, deviceName: "x‮".repeat(500), sdkInt: 1e9, keySecurity: "ROOT" }, caps: { privacy_cleanup: { mechanisms: ["rm -rf", "self_adb"], permission: "yes" }, evil: {} } }));
  assert.equal(r.body.ok, true);
  const row = (await db.query(`SELECT device_name,sdk_int,key_security,caps_json FROM tv_devices`)).rows[0];
  assert.deepEqual([String(row.device_name).length, row.sdk_int, row.key_security], [80, null, ""]);
  assert.deepEqual(JSON.parse(String(row.caps_json)), { privacy_cleanup: { mechanisms: ["self_adb"], permission: false } });
});

test("REG-4 (fixed): the 16 KB limit counts BYTES, and a streamed body is not read beyond it", async () => {
  const db = await fresh(); await openWin(db, 2); const tv = makeTv();
  // ~15 500 three-byte characters (< 16 KB characters, ≈ 46 KB bytes) → refused
  const payload = JSON.stringify({ spki: tv.spki, device: tv.info, caps: CAPS, attestation: null, pad: "€".repeat(15_500) });
  const pre = preId(); const ch = await getChallenge(OTHER_IP, pre, "register"); const ts = Date.now();
  const body = JSON.stringify({ payload, challengeId: pre, nonce: ch.body.nonce, ts, sig: tv.signFor("register", ch.body.nonce, ts, payload) });
  assert.ok(Buffer.byteLength(body) > core.MAX_BODY_BYTES && body.length <= core.MAX_BODY_BYTES);
  assert.equal((await post("register", OTHER_IP, body)).body.ok, false);
  assert.equal(await count(db, `SELECT count(*)::int AS n FROM tv_devices`, []), 0);
  // a streamed (chunked) body without Content-Length: reading stops just after the limit
  let pulled = 0; const chunk = new Uint8Array(4 * 1024).fill(32);
  const stream = new ReadableStream({ pull(c) { if (pulled >= 4 * 1024 * 1024) return c.close(); pulled += chunk.length; c.enqueue(chunk); } });
  const r = await routes.register.POST(new Request(`${ORIGIN}/api/public/tv2/register`, { method: "POST", headers: hdr(OTHER_IP), body: stream, duplex: "half" } as RequestInit));
  assert.equal(r.status, 400);
  assert.ok(pulled <= core.MAX_BODY_BYTES + 64 * 1024, `read only ${pulled} bytes of a 4 MB stream`);
});

test("REG-5: challenges are bound to purpose AND id — cross-purpose and pre-id reuse are refused; a known id lets anyone evict a TV's live challenge", async () => {
  const db = await fresh(); const r = await room(db, "113"); await openWin(db, 4); const tv = makeTv(); const other = makeTv();
  // register challenge issued for pre-id = the device's own id, used for a session
  assert.equal((await directRegister(db, tv)).ok, true);
  const regCh = (await getChallenge(OTHER_IP, tv.deviceId, "register")).body.nonce;
  let ts = Date.now();
  assert.equal((await post("session", OTHER_IP, { deviceId: tv.deviceId, nonce: regCh, ts, sig: tv.signFor("session", regCh, ts) })).body.error, "PROOF_FAILED");
  // session / identify-ack / upgrade challenges used for report, register
  for (const [issued, used] of [["session", "report"], ["identify-ack", "session"], ["upgrade", "session"], ["report", "identify-ack"]]) {
    const n = (await getChallenge(OTHER_IP, tv.deviceId, issued)).body.nonce; ts = Date.now();
    const payload = used === "report" ? JSON.stringify({ device: tv.info, caps: CAPS }) : null;
    const body: Json = { deviceId: tv.deviceId, nonce: n, ts, sig: tv.signFor(used, n, ts, payload) }; if (payload) body.payload = payload;
    assert.equal((await post(used === "identify-ack" ? "ack" : used as keyof typeof routes, OTHER_IP, body)).body.error, "PROOF_FAILED", `${issued} → ${used}`);
  }
  // a session challenge for device A used by device B (B signs with its own key, names itself) → refused
  assert.equal((await directRegister(db, other)).ok, true);
  const aCh = (await getChallenge(OTHER_IP, tv.deviceId, "session")).body.nonce; ts = Date.now();
  assert.equal((await post("session", OTHER_IP, { deviceId: other.deviceId, nonce: aCh, ts, sig: other.signFor("session", aCh, ts) })).body.error, "PROOF_FAILED");
  // register pre-id reuse: one pre-id, two TVs, each with its own nonce → both fine (pre-id is not a secret / identity)
  const shared = preId(); const n1 = (await getChallenge(OTHER_IP, shared, "register")).body.nonce, n2 = (await getChallenge(OTHER_IP, shared, "register")).body.nonce;
  const t1 = makeTv(), t2 = makeTv();
  for (const [t, n] of [[t1, n1], [t2, n2]] as [Tv, string][]) {
    const payload = JSON.stringify({ spki: t.spki, device: t.info, caps: CAPS, attestation: null }); ts = Date.now();
    assert.equal((await post("register", OTHER_IP, { payload, challengeId: shared, nonce: n, ts, sig: t.signFor("register", n, ts, payload) })).body.ok, true);
  }
  // the same nonce cannot be reused under the same pre-id
  { const payload = JSON.stringify({ spki: t1.spki, device: t1.info, caps: CAPS, attestation: null }); ts = Date.now();
    assert.equal((await post("register", OTHER_IP, { payload, challengeId: shared, nonce: n1, ts, sig: t1.signFor("register", n1, ts, payload) })).body.error, "PROOF_FAILED"); }
  // EVICTION: only 3 live challenges per (id, purpose). Anyone who knows a deviceId (public, sent in the GET URL) can
  // request 3 more between the TV's GET /challenge and its POST — the TV's nonce is deleted and its request fails.
  await enroll(db, tv, r.screen);
  const tvCh = (await getChallenge(HOTEL_IP, tv.deviceId, "session")).body.nonce;
  for (let i = 0; i < 3; i++) await getChallenge(OTHER_IP, tv.deviceId, "session");
  ts = Date.now();
  const evicted = await post("session", HOTEL_IP, { deviceId: tv.deviceId, nonce: tvCh, ts, sig: tv.signFor("session", tvCh, ts) });
  assert.deepEqual([evicted.status, evicted.body.error], [401, "PROOF_FAILED"], "legitimate ACTIVE TV refused — and the failure counts against the HOTEL's address");
  const h = createHash("sha256").update(`tv2-session-fail:${HOTEL_IP}`).digest("hex");
  assert.equal(Number((await db.query(`SELECT attempts FROM public_request_limits WHERE key_hash=$1`, [h])).rows[0]?.attempts), 1, "counted on the hotel's shared failure budget");
});

test("REG-6: staff protections hold against a malicious PENDING device — no approval without the device's own ack + VISUAL_MATCH, fresh, for THAT device", async () => {
  const db = await fresh(); const r = await room(db, "113"); await openWin(db, 3);
  const real = makeTv(), evil = makeTv();
  await directRegister(db, evil); await directRegister(db, real);
  const approve = (tv: Tv, now = Date.now()) => db.tx((c) => tv2.approve(c, { owner: OWNER, deviceId: tv.deviceId, screenId: r.screen, by: "1", now })) as Promise<Json>;
  assert.equal((await approve(evil)).error, "CORRELATION_REQUIRED");
  assert.equal((await db.tx((c) => tv2.confirmMatch(c, { owner: OWNER, deviceId: evil.deviceId, by: "1" })) as Json).error, "NO_IDENTIFY_ACK", "no «match» without a request + ack");
  // staff identify the REAL TV; the attacker acks via HTTP for itself → refused, and cannot ack on the real device's behalf
  await db.tx((c) => tv2.requestIdentify(c, { owner: OWNER, deviceId: real.deviceId, by: "1" }));
  assert.equal((await signedReq(OTHER_IP, evil, "identify-ack")).body.error, "NO_IDENTIFY_REQUEST");
  const n = (await getChallenge(OTHER_IP, real.deviceId, "identify-ack")).body.nonce; const ts = Date.now();
  assert.equal((await post("ack", OTHER_IP, { deviceId: real.deviceId, nonce: n, ts, sig: evil.signFor("identify-ack", n, ts) })).body.error, "PROOF_FAILED");
  // the PENDING poll of the attacker does not reveal the real device's identify nonce
  const ps = await httpSession(OTHER_IP, evil);
  assert.deepEqual([ps.body.error, ps.body.identify, ps.body.identifyNonce], ["PENDING", false, undefined]);
  // the real one acks, staff confirm, but the correlation goes stale after 15 min
  assert.equal((await signedReq(HOTEL_IP, real, "identify-ack")).body.ok, true);
  assert.equal((await db.tx((c) => tv2.confirmMatch(c, { owner: OWNER, deviceId: real.deviceId, by: "1" })) as Json).ok, true);
  assert.equal((await approve(real, Date.now() + tv2.CORRELATION_VALID_MS + 1000)).error, "CORRELATION_REQUIRED");
  // a new identify of another device clears nothing of the real one's match, but re-identifying resets its correlation
  await db.tx((c) => tv2.requestIdentify(c, { owner: OWNER, deviceId: real.deviceId, by: "1" }));
  assert.equal((await approve(real)).error, "CORRELATION_REQUIRED", "a new identify request voids the previous match");
  assert.equal((await directAck(db, real)).ok, true);
  await db.tx((c) => tv2.confirmMatch(c, { owner: OWNER, deviceId: real.deviceId, by: "1" }));
  assert.equal((await approve(real)).ok, true);
  // the attacker stays PENDING with no data, and once rejected cannot come back with that key
  assert.equal((await httpSession(OTHER_IP, evil)).body.error, "PENDING");
  await db.tx((c) => tv2.reject(c, { owner: OWNER, deviceId: evil.deviceId, by: "1" }));
  assert.equal((await httpRegister(OTHER_IP, evil)).body.error, "DEVICE_CLOSED");
});

// ═══════════════════════════════ 3. replay, session reuse, timestamps, body binding ═══════════════════════════════

test("RPL-1: replayed session proof — sequential and 5× in parallel through the route: exactly one accepted", async () => {
  const db = await fresh(); const tvs = await fleet(db, 1, 1); const tv = tvs[0].tv, pend = tvs[1].tv;
  const first = await httpSession(HOTEL_IP, tv);
  assert.equal(first.status, 200);
  const again = await post("session", HOTEL_IP, first.req);
  assert.deepEqual([again.status, again.body.error], [401, "PROOF_FAILED"], "sequential replay");
  // parallel: PGlite serialises the transactions, so this exercises DELETE … RETURNING single use at tx boundaries;
  // the true row-level race on PostgreSQL is covered by release-qa F24 («παράλληλο replay → 1»).
  for (const t of [tv, pend]) {
    const ch = await getChallenge(HOTEL_IP, t.deviceId, "session"); const ts = Date.now();
    const req = { deviceId: t.deviceId, nonce: ch.body.nonce, ts, sig: t.signFor("session", ch.body.nonce, ts) };
    const par = await Promise.all([0, 1, 2, 3, 4].map(() => post("session", HOTEL_IP, req)));
    assert.equal(par.filter((x) => x.body.ok || x.body.error === "PENDING").length, 1, JSON.stringify(par.map((x) => x.body.error ?? "ok")));
    assert.equal(par.filter((x) => x.body.error === "PROOF_FAILED").length, 4);
  }
  // replay of a REPORT with its body
  const rep = await httpReport(HOTEL_IP, tv);
  assert.equal(rep.status, 200);
  assert.equal((await post("report", HOTEL_IP, rep.req)).body.error, "PROOF_FAILED");
});

test("RPL-2: session tokens die on revoke, move (also after moving back), replace and after the 4-session cap; a closed device cannot re-register", async () => {
  const db = await fresh(); const a = await room(db, "113"), b = await room(db, "114"); await openWin(db, 4);
  const tv = makeTv(); await directRegister(db, tv); await enroll(db, tv, a.screen);
  const access = (s: string) => tv2.sessionAccess(db.c, { owner: OWNER, session: s });
  const s1 = (await directSession(db, tv)).session;
  assert.equal((await access(s1))?.roomCode, "113");
  // move A → B → A: the first session must not come back to life
  await db.tx((c) => tv2.move(c, { owner: OWNER, deviceId: tv.deviceId, screenId: b.screen, by: "1" }));
  const s2 = (await directSession(db, tv)).session;
  await db.tx((c) => tv2.move(c, { owner: OWNER, deviceId: tv.deviceId, screenId: a.screen, by: "1" }));
  assert.equal(await access(s1), null, "A → B → A: old A session stays dead");
  assert.equal(await access(s2), null, "B session dead after leaving B");
  // re-insert a stale row for s1 (e.g. a backup restore) — still refused by binding checks
  await db.query(`INSERT INTO tv_device_sessions2(id_hash,owner_id,device_id,tv_screen_id,binding_version,created_at,expires_at) VALUES($1,$2,$3,$4,1,$5,$6)`, [core.sessionHash(s1), OWNER, tv.deviceId, a.screen, Date.now(), Date.now() + 60_000]);
  assert.equal(await access(s1), null, "a resurrected session row with the old binding version is refused");
  // session cap: a 5th session evicts the oldest
  const many: string[] = []; for (let i = 0; i < 5; i++) many.push(String((await directSession(db, tv)).session));
  assert.equal(await access(many[0]), null); assert.ok(await access(many[4]));
  // replace by a new TV → old device REPLACED, its sessions dead, a fresh proof gets DEVICE_CLOSED
  const nt = makeTv(); await directRegister(db, nt); assert.equal((await enroll(db, nt, a.screen, true)).ok, true);
  for (const s of many) assert.equal(await access(s), null);
  assert.equal((await httpSession(HOTEL_IP, tv)).body.error, "DEVICE_CLOSED");
  assert.equal((await httpRegister(HOTEL_IP, tv)).body.error, "DEVICE_CLOSED", "a replaced key cannot re-register");
  // revoke → immediate death, and a session proof made BEFORE the revoke (unused challenge) cannot mint a new session
  const s3 = String((await directSession(db, nt)).session);
  const pre = await getChallenge(HOTEL_IP, nt.deviceId, "session"); const ts = Date.now();
  await db.tx((c) => tv2.revoke(c, { owner: OWNER, deviceId: nt.deviceId, by: "1" }));
  assert.equal(await access(s3), null);
  const late = await post("session", HOTEL_IP, { deviceId: nt.deviceId, nonce: pre.body.nonce, ts, sig: nt.signFor("session", pre.body.nonce, ts) });
  assert.deepEqual([late.status, late.body.error], [403, "DEVICE_CLOSED"]);
  // a malformed / foreign token never matches
  for (const s of ["", "x", s3.toUpperCase(), s3 + "0", null]) assert.equal(await tv2.sessionAccess(db.c, { owner: OWNER, session: s as string }), null);
  assert.equal(await tv2.sessionAccess(db.c, { owner: "other-hotel", session: many[4] }), null);
});

test("RPL-3: timestamp window edges (±120 s exactly accepted, ±120 001 ms refused) and a stale request does not burn the challenge", async () => {
  const db = await fresh(); const tv = makeTv(); await openWin(db); await directRegister(db, tv);
  const now = Date.now();
  for (const [d, okExpected] of [[-core.CLOCK_SKEW_MS, true], [core.CLOCK_SKEW_MS, true], [-core.CLOCK_SKEW_MS - 1, false], [core.CLOCK_SKEW_MS + 1, false]] as [number, boolean][]) {
    const r = await directSession(db, tv, { now, ts: now + d });
    assert.equal(r.error, okExpected ? "PENDING" : "PROOF_FAILED", `ts ${d}`);
  }
  assert.equal(core.tsValid(now + 0.5, now), false);
  assert.equal(core.tsValid(Number.MAX_SAFE_INTEGER + 2, now), false);
  // stale first (challenge kept), then the same nonce with a good ts → accepted once
  const nonce = (await tv2.issueChallenge(db.c, { owner: OWNER, deviceId: tv.deviceId, purpose: "session" }) as Json).nonce;
  assert.equal((await directSession(db, tv, { nonce, ts: Date.now() - 200_000 })).error, "PROOF_FAILED");
  assert.equal((await directSession(db, tv, { nonce })).error, "PENDING", "the stale attempt did not consume the challenge");
  assert.equal((await directSession(db, tv, { nonce })).error, "PROOF_FAILED");
  // the challenge itself expires at exactly 60 s
  const n2 = (await tv2.issueChallenge(db.c, { owner: OWNER, deviceId: tv.deviceId, purpose: "session", now }) as Json).nonce;
  assert.equal((await directSession(db, tv, { nonce: n2, now: now + core.CHALLENGE_TTL_MS, ts: now + core.CHALLENGE_TTL_MS })).error, "PROOF_FAILED");
});

test("RPL-4: a signature over one body never covers another (report / register), and a body-less signature never covers a body", async () => {
  const db = await fresh(); const r = await room(db, "113"); await openWin(db); const tv = makeTv(); await directRegister(db, tv); await enroll(db, tv, r.screen);
  const A = JSON.stringify({ device: tv.info, caps: CAPS });
  const B = JSON.stringify({ device: { ...tv.info, buildFingerprint: "evil/fw" }, caps: { ...CAPS, privacy_cleanup: { mechanisms: ["self_adb"], permission: true } } });
  const tryReport = async (payload: string, signed: string | null) => {
    const n = (await getChallenge(HOTEL_IP, tv.deviceId, "report")).body.nonce; const ts = Date.now();
    return post("report", HOTEL_IP, { deviceId: tv.deviceId, payload, nonce: n, ts, sig: tv.signFor("report", n, ts, signed) });
  };
  assert.equal((await tryReport(B, A)).body.error, "PROOF_FAILED", "signed A, sent B");
  assert.equal((await tryReport(A, null)).body.error, "PROOF_FAILED", "signed without body, sent a body");
  assert.equal((await tryReport(` ${A}`, A)).body.error, "PROOF_FAILED", "whitespace differs");
  assert.equal((await tryReport(A, A)).body.ok, true);
  assert.equal((await db.query(`SELECT build_fingerprint FROM tv_devices WHERE device_id=$1`, [tv.deviceId])).rows[0].build_fingerprint, INFO.buildFingerprint, "B never stored");
  // a session signature (no body) presented with an extra payload field is still just a session (payload ignored)
  const s = await signedReq(HOTEL_IP, tv, "session");
  assert.equal(s.status, 200);
});
