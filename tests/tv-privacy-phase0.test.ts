// v205 Phase 0: Guest Cleanup / Room Turnover / check-in rule / high-priority alert. A TV clearing counts as done
// ONLY with positive evidence; unknown, unverified, not protected or unreadable is never success.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { checkinPrivacyRisk, normalizeCheckinRule, privacyJobVerdict, readyEvidenceGaps, tvPrivacyStep } from "../scripts/tv-privacy-verdict-core.mjs";
import { checkinPrivacy, privacyRisks } from "../scripts/tv-privacy-checkin.mjs";
import { evaluateTurnover, turnoverBoard, verifyTurnover, confirmEquipment } from "../scripts/turnover-core.mjs";
import { checkReliability, runReliabilityAlerts } from "../scripts/reliability-core.mjs";
import { buildIncidents } from "../scripts/alert-intel-core.mjs";
import { APPROVED_PACKAGES, agentOutcome } from "../scripts/tv-privacy-core.mjs";

const o = "hotel-corali", MIN = 60_000, H = 3_600_000;
type Row = Record<string, unknown>;

/** The evidence a real READY job stores (agentOutcome of a fully successful TV report). */
const fullReport = () => ({ adb: "PASS", baseline: true, results: APPROVED_PACKAGES.map((p) => ({ package: p, status: "CLEARED_LOCAL" })), guestApps: [], cache: true, accounts: 0, profiles: 0, bluetooth: 0, welcome: true });
const readyChecks = () => { const out = agentOutcome(fullReport()); assert.equal(out.status, "READY"); return { ...out.checks, pending: out.pending }; };

test("READY counts only with complete positive evidence — every missing or unread check is a failure, never success", () => {
  const ok = privacyJobVerdict({ status: "READY", checks: readyChecks(), readyAt: Date.now() });
  assert.deepEqual([ok.state, ok.code], ["done", "READY"]);
  assert.deepEqual(readyEvidenceGaps(JSON.stringify(readyChecks())), [], "stored as JSON text works too");
  const broken: [string, (c: Row) => void][] = [
    ["ADB", (c) => { c.adb = "PORT_CLOSED"; }],
    ["BASELINE", (c) => { c.baseline = false; }],
    ["APPS", (c) => { (c.apps as Row[])[1].status = "FAILED"; }],
    ["APPS", (c) => { (c.apps as Row[])[0].status = "MISSING"; }],
    ["APPS", (c) => { c.apps = []; }],
    ["GUEST_APPS", (c) => { c.guestApps = [{ package: "com.spotify.tv.android", status: "FAILED" }]; }],
    ["CACHE", (c) => { c.cache = false; }],
    ["WELCOME", (c) => { c.welcome = false; }],
    ["ACCOUNTS", (c) => { c.accounts = 1; }],
    ["ACCOUNTS", (c) => { c.accounts = null; }],
    ["PROFILES", (c) => { delete c.profiles; }],
    ["BLUETOOTH", (c) => { c.bluetooth = null; }],
    ["BLUETOOTH", (c) => { c.bluetooth = "x"; }],
    ["PENDING", (c) => { c.pending = ["GUEST_BLUETOOTH"]; }],
  ];
  for (const [gap, mutate] of broken) {
    const c = readyChecks() as Row; mutate(c);
    const v = privacyJobVerdict({ status: "READY", checks: c, readyAt: Date.now() });
    assert.equal(v.state, "failed", gap);
    assert.equal(v.code, "READY_UNCONFIRMED", gap);
    assert.ok(readyEvidenceGaps(c).includes(gap), `${gap}: ${readyEvidenceGaps(c)}`);
  }
  for (const checks of [null, undefined, "", "{not json", "[]", {}]) assert.equal(privacyJobVerdict({ status: "READY", checks, readyAt: Date.now() }).state, "failed", `checks ${String(checks)}`);
  assert.equal(privacyJobVerdict({ status: "READY", checks: readyChecks(), readyAt: null }).code, "READY_UNCONFIRMED", "no ready time");
});

test("every other job status: in progress = pending, final without success = failed, unknown = pending (never done)", () => {
  for (const s of ["QUEUED", "RUNNING", "RETRY_PENDING", "NEEDS_STAFF", "CLEARED_LOCAL_NEEDS_REVIEW"]) assert.equal(privacyJobVerdict({ status: s }).state, "pending", s);
  for (const s of ["FAILED", "PARTIAL", "UNVERIFIED", "DRY_RUN", "BLOCKED_NEW_GUEST", "BLOCKED_UNREGISTERED", "BLOCKED_SECURITY"]) assert.equal(privacyJobVerdict({ status: s }).state, "failed", s);
  for (const s of ["", "UNKNOWN", "SOMETHING_NEW", "ready"]) { const v = privacyJobVerdict({ status: s }); assert.deepEqual([v.state, v.code], ["pending", "UNKNOWN"], s); }
  // Staff review makes only a gateway «cleared locally» a success — not a partial / unverified / blocked one.
  assert.equal(privacyJobVerdict({ status: "CLEARED_LOCAL_NEEDS_REVIEW", staffCheckedAt: 1 }).state, "done");
  for (const s of ["PARTIAL", "UNVERIFIED", "BLOCKED_NEW_GUEST", "NEEDS_STAFF"]) assert.notEqual(privacyJobVerdict({ status: s, staffCheckedAt: 1 }).state, "done", s);
  // NEEDS_STAFF names what staff must do (counts only, no account names).
  assert.match(privacyJobVerdict({ status: "NEEDS_STAFF", checks: { pending: ["GUEST_GOOGLE_ACCOUNT"] } }).detail, /λογαριασμός Google επισκέπτη/);
});

test("turnover TV step: no TV = n/a; TV without clearing = NOT_PROTECTED (never done); READY with evidence = done", () => {
  assert.equal(tvPrivacyStep({ hasTv: false, protectedRoom: false, job: null, age: 0 }).state, "na");
  const np = tvPrivacyStep({ hasTv: true, protectedRoom: false, job: null, age: 10 * MIN });
  assert.deepEqual([np.state, np.code], ["pending", "NOT_PROTECTED"]);
  assert.equal(tvPrivacyStep({ hasTv: true, protectedRoom: false, job: null, age: 2 * H }).state, "failed", "same 1-hour rule as before v205");
  assert.equal(tvPrivacyStep({ hasTv: true, protectedRoom: true, job: null, age: 2 * H }).code, "NO_JOB");
  const out = Date.parse("2026-07-15T08:00:00Z"), now = out + 3 * H;
  const facts = (tv: Row) => ({ bookingId: 11, checkoutAt: out, faults: [], equipment: { ok: true, by: "QA", note: "", at: out + H }, wifi: null, cards: [],
    hkTasks: [{ id: 1, bookingId: 11, status: "ready", inspection: "approved", createdAt: out, completedAt: out + H, inspectedAt: out + 2 * H }], ...tv });
  const ready = evaluateTurnover(facts({ hasTv: true, tvProtected: true, tvJob: { status: "READY", checks: readyChecks(), readyAt: out + 30 * MIN } }), now);
  assert.equal(ready.steps.tv.state, "done");
  assert.equal(ready.status, "ready", "v205 fix: READY (Corali TV) no longer stays «pending» forever");
  const unproven = evaluateTurnover(facts({ hasTv: true, tvProtected: true, tvJob: { status: "READY", checks: { adb: "PASS" }, readyAt: out + 30 * MIN } }), now);
  assert.equal(unproven.steps.tv.state, "failed");
  assert.notEqual(unproven.status, "ready");
  const notProtected = evaluateTurnover(facts({ hasTv: true, tvProtected: false, tvJob: null }), now);
  assert.equal(notProtected.steps.tv.code, "NOT_PROTECTED");
  assert.notEqual(notProtected.status, "ready");
  const unknown = evaluateTurnover(facts({ hasTv: true, tvProtected: true, tvJob: { status: "WHATEVER" } }), now);
  assert.equal(unknown.steps.tv.state, "pending");
  assert.notEqual(unknown.status, "ready");
  // Regression: a room without a TV and the gateway path (reviewed) behave exactly as before.
  assert.equal(evaluateTurnover(facts({ hasTv: false }), now).status, "ready");
  assert.equal(evaluateTurnover(facts({ hasTv: true, tvJob: { status: "CLEARED_LOCAL_NEEDS_REVIEW", staffCheckedAt: out + H } }), now).steps.tv.state, "done");
  assert.equal(evaluateTurnover(facts({ hasTv: true, tvJob: { status: "CLEARED_LOCAL_NEEDS_REVIEW", staffCheckedAt: null } }), now).steps.tv.state, "pending");
});

test("check-in rule helpers: default «warn», unknown value → «warn», risk only for the last departure's unproven clearing", () => {
  assert.equal(normalizeCheckinRule(undefined), "warn");
  assert.equal(normalizeCheckinRule("block"), "block");
  assert.equal(normalizeCheckinRule("off"), "off");
  assert.equal(normalizeCheckinRule("BLOCK"), "warn");
  assert.equal(checkinPrivacyRisk({ hasTv: false, lastJob: { status: "FAILED" } }), null);
  assert.equal(checkinPrivacyRisk({ hasTv: true, lastJob: null }), null);
  assert.equal(checkinPrivacyRisk({ hasTv: true, lastJob: { status: "READY", checks: readyChecks(), readyAt: 1 } }), null);
  assert.equal(checkinPrivacyRisk({ hasTv: true, lastJob: { status: "RETRY_PENDING" } })?.code, "RETRY_PENDING");
  assert.equal(checkinPrivacyRisk({ hasTv: true, lastJob: { status: "READY", checks: {}, readyAt: 1 } })?.code, "READY_UNCONFIRMED");
});

// ---- database (PGlite, the real schema) ----
async function fresh() {
  const db = new PGlite();
  await db.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const query = async (sql: string, params: unknown[] = []) => { const r = await db.query<Row>(sql, params); return { rows: r.rows, rowCount: r.affectedRows || r.rows.length }; };
  let chain: Promise<void> = Promise.resolve();
  const connect = async () => { let release!: () => void; const prev = chain; chain = new Promise<void>((r) => { release = r; }); await prev; return { query, release }; };
  return { db, pool: { query, connect }, query };
}
async function setup(q: (s: string, p?: unknown[]) => Promise<{ rows: Row[] }>, { tv = true, privacy = true } = {}) {
  const now = Date.now();
  const room = Number((await q(`INSERT INTO rooms(owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,'Q1','qa',2,1,10000,'clean') RETURNING id`, [o])).rows[0].id);
  if (tv) await q(`INSERT INTO tv_screens(owner_id,room_id,token,created_at,active,privacy_clear,privacy_executor) VALUES($1,$2,$3,$4,1,$5,'tv_agent')`, [o, room, `tok${now}`, now, privacy ? 1 : 0]);
  const bk = async (ref: string, status: string, extra: Row = {}) => Number((await q(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at,checked_out_at) VALUES($1,$2,'QA',$3,$4,$5,$6,1,0,$7,$8,$9) RETURNING id`, [o, ref, "2026-07-01", "2026-07-03", status, room, now, extra.inAt ?? null, extra.outAt ?? null])).rows[0].id);
  const screen = tv ? Number((await q(`SELECT id FROM tv_screens WHERE owner_id=$1 AND room_id=$2`, [o, room])).rows[0].id) : null;
  const job = async (booking: number, status: string, outAt: number, extra: Row = {}) => Number((await q(`INSERT INTO tv_privacy_jobs(owner_id,booking_id,room_id,tv_screen_id,checkout_at_ms,created_at_ms,status,executor,checks,ready_at_ms,staff_checked_at_ms) VALUES($1,$2,$3,$4,$5,$5,$6,'tv_agent',$7::jsonb,$8,$9) RETURNING id`, [o, booking, room, screen, outAt, status, JSON.stringify(extra.checks ?? {}), extra.readyAt ?? null, extra.staffAt ?? null])).rows[0].id);
  return { now, room, bk, job };
}

test("checkinPrivacy: default rule «warn» (no settings row), unproven last clearing = risk, READY = none, rule «off»/«block» honoured", async () => {
  const { query } = await fresh();
  const s = await setup(query);
  assert.deepEqual(await checkinPrivacy({ query }, o, s.room), { rule: "warn", risk: null }, "no departure yet");
  const prev = await s.bk("PREV", "checked_out", { inAt: s.now - 30 * H, outAt: s.now - 2 * H });
  const j = await s.job(prev, "RETRY_PENDING", s.now - 2 * H);
  const r1 = await checkinPrivacy({ query }, o, s.room);
  assert.equal(r1.rule, "warn");
  assert.equal(r1.risk?.code, "RETRY_PENDING");
  await query(`INSERT INTO room_readiness_settings(owner_id,block_same_day,block_checkin,updated_at) VALUES($1,1,1,0)`, [o]);
  assert.equal((await checkinPrivacy({ query }, o, s.room)).rule, "warn", "column default");
  await query(`UPDATE room_readiness_settings SET tv_privacy_checkin='block' WHERE owner_id=$1`, [o]);
  assert.equal((await checkinPrivacy({ query }, o, s.room)).rule, "block");
  await query(`UPDATE room_readiness_settings SET tv_privacy_checkin='off' WHERE owner_id=$1`, [o]);
  assert.deepEqual(await checkinPrivacy({ query }, o, s.room), { rule: "off", risk: null });
  await assert.rejects(query(`UPDATE room_readiness_settings SET tv_privacy_checkin='maybe' WHERE owner_id=$1`, [o]), "CHECK constraint");
  await query(`UPDATE room_readiness_settings SET tv_privacy_checkin='warn' WHERE owner_id=$1`, [o]);
  await query(`UPDATE tv_privacy_jobs SET status='READY',checks=$2::jsonb,ready_at_ms=$3 WHERE id=$1`, [j, JSON.stringify(readyChecks()), s.now - H]);
  assert.equal((await checkinPrivacy({ query }, o, s.room)).risk, null, "proven clearing");
  await query(`UPDATE tv_privacy_jobs SET checks='{"adb":"PASS"}'::jsonb WHERE id=$1`, [j]);
  assert.equal((await checkinPrivacy({ query }, o, s.room)).risk?.code, "READY_UNCONFIRMED");
  // An OLDER unproven job does not matter once a later departure was cleared.
  const later = await s.bk("LATER", "checked_out", { inAt: s.now - H, outAt: s.now - 30 * MIN });
  await s.job(later, "READY", s.now - 30 * MIN, { checks: readyChecks(), readyAt: s.now - 10 * MIN });
  assert.equal((await checkinPrivacy({ query }, o, s.room)).risk, null);
});

test("checkinPrivacy: no TV, or TV without a job for the last departure → no check-in risk (shown as NOT_PROTECTED in the turnover instead)", async () => {
  const a = await fresh();
  const s1 = await setup(a.query, { tv: false });
  await s1.bk("P", "checked_out", { inAt: s1.now - 30 * H, outAt: s1.now - 2 * H });
  assert.equal((await checkinPrivacy({ query: a.query }, o, s1.room)).risk, null);
  const b = await fresh();
  const s2 = await setup(b.query, { privacy: false });
  const p = await s2.bk("P", "checked_out", { inAt: s2.now - 30 * H, outAt: s2.now - 2 * H });
  assert.equal((await checkinPrivacy({ query: b.query }, o, s2.room)).risk, null);
  const board = (await turnoverBoard({ pool: b.pool, owner: o, now: s2.now })).turnovers.find((t: Row) => t.bookingId === p) as Row & { steps: Record<string, Row> };
  assert.equal(board.steps.tv.code, "NOT_PROTECTED");
  assert.notEqual(board.status, "ready");
});

test("a failed read inside the check-in transaction is isolated by the savepoint: the transaction stays usable", async () => {
  const { db, query } = await fresh();
  const s = await setup(query);
  await db.exec("BEGIN");
  await query("SAVEPOINT tv_privacy");
  await assert.rejects(query(`SELECT no_such_column FROM room_readiness_settings`));
  await query("ROLLBACK TO SAVEPOINT tv_privacy");
  const ok = await query(`SELECT id FROM rooms WHERE id=$1`, [s.room]);
  assert.equal(ok.rows.length, 1, "the check-in can continue after the failed read");
  await db.exec("ROLLBACK");
  // The route wires it exactly like this and maps a failure to risk UNVERIFIABLE (never «no risk»).
  const route = readFileSync("app/api/pms/reservations/[id]/route.ts", "utf8");
  assert.match(route, /SAVEPOINT tv_privacy/);
  assert.match(route, /ROLLBACK TO SAVEPOINT tv_privacy/);
  assert.match(route, /UNVERIFIABLE/);
  assert.match(route, /tvp\.rule==="block"\) throw new Error\("TV_PRIVACY_PENDING"\)/);
  assert.match(route, /"ROOM_NOT_READY","TV_PRIVACY_PENDING","INVALID_TRANSITION"/, "409 for the block rule");
  assert.match(route, /warning:"TV_PRIVACY_PENDING"/, "warn rule: 200 + warning");
});

test("high-priority alert: new guest in the room while the previous clearing is unproven; closes on proof / staff check / departure", async () => {
  const { pool, query } = await fresh();
  const s = await setup(query);
  const prev = await s.bk("PREV", "checked_out", { inAt: s.now - 30 * H, outAt: s.now - 3 * H });
  const j = await s.job(prev, "QUEUED", s.now - 3 * H);
  assert.deepEqual(await privacyRisks(pool, o, s.now), [], "nobody in the room yet: no risk alert (the turnover shows it)");
  const next = await s.bk("NEXT", "checked_in", { inAt: s.now - H });
  const risks = await privacyRisks(pool, o, s.now);
  assert.equal(risks.length, 1);
  assert.equal(risks[0].jobId, j);
  const rel = await checkReliability({ pool, owner: o, now: s.now });
  const item = rel.areas.find((a: Row) => a.key === "turnover")?.items.find((i: Row) => i.key === `tv-privacy-risk:${j}`);
  assert.ok(item, "reliability item");
  assert.equal(item.level, "fail");
  assert.match(item.text, /πιθανή πρόσβαση σε λογαριασμούς/);
  const inc = buildIncidents(rel, s.now).find((i: Row) => i.key === `tv-privacy-risk:${j}`);
  assert.equal(inc?.priority, "high", "high priority (Room Turnover)");
  const run1 = await runReliabilityAlerts({ pool, owner: o, now: s.now, emails: ["qa@example.invalid"] });
  assert.ok(run1.incidents.some((i: Row) => i.key === `tv-privacy-risk:${j}` && i.priority === "high"));
  const alert = (await query(`SELECT priority,resolved_at FROM alerts WHERE owner_id=$1 AND alert_key=$2`, [o, `rel:tv-privacy-risk:${j}`])).rows[0];
  assert.equal(alert?.priority, "high");
  assert.equal(alert?.resolved_at, null);
  // Each closing path, one at a time:
  await query(`UPDATE tv_privacy_jobs SET status='BLOCKED_NEW_GUEST' WHERE id=$1`, [j]);
  assert.equal((await privacyRisks(pool, o, s.now)).length, 1, "blocked by the new guest: still a risk");
  await query(`UPDATE tv_privacy_jobs SET staff_checked_at_ms=$2 WHERE id=$1`, [j, s.now]);
  assert.equal((await privacyRisks(pool, o, s.now)).length, 0, "staff checked the TV");
  await runReliabilityAlerts({ pool, owner: o, now: s.now + MIN, emails: ["qa@example.invalid"] });
  assert.ok((await query(`SELECT resolved_at FROM alerts WHERE owner_id=$1 AND alert_key=$2`, [o, `rel:tv-privacy-risk:${j}`])).rows[0].resolved_at, "alert resolved");
  await query(`UPDATE tv_privacy_jobs SET staff_checked_at_ms=NULL,status='RETRY_PENDING' WHERE id=$1`, [j]);
  await query(`UPDATE tv_privacy_jobs SET status='READY',checks=$2::jsonb,ready_at_ms=$3 WHERE id=$1`, [j, JSON.stringify(readyChecks()), s.now]);
  assert.equal((await privacyRisks(pool, o, s.now)).length, 0, "proven clearing");
  await query(`UPDATE tv_privacy_jobs SET status='FAILED' WHERE id=$1`, [j]);
  assert.equal((await privacyRisks(pool, o, s.now)).length, 1);
  await query(`UPDATE bookings SET status='checked_out',checked_out_at=$2 WHERE id=$1`, [next, s.now]);
  assert.equal((await privacyRisks(pool, o, s.now)).length, 0, "the new guest left");
});

test("a failed read of the risk check is reported (DATA_UNAVAILABLE), never taken as «no risk»", async () => {
  const { pool } = await fresh();
  const broken = { query: (sql: string, p?: unknown[]) => (/n\.checked_in_at\)/.test(sql) ? Promise.reject(Object.assign(new Error("locked"), { code: "55P03" })) : pool.query(sql, p)), connect: pool.connect };
  const rel = await checkReliability({ pool: broken, owner: o, now: Date.now() });
  const item = rel.areas.find((a: Row) => a.key === "turnover")?.items.find((i: Row) => i.key === "data-unavailable:turnover:tv-privacy");
  assert.ok(item && item.level === "fail", JSON.stringify(rel.areas.find((a: Row) => a.key === "turnover")));
});

test("Room Turnover with the real board: a READY clearing with full evidence lets the turnover be verified; an unproven one blocks it", async () => {
  const { pool, query } = await fresh();
  const s = await setup(query);
  const out = s.now - 3 * H;
  const b = await s.bk("T1", "checked_out", { inAt: s.now - 30 * H, outAt: out });
  const j = await s.job(b, "READY", out, { checks: { adb: "PASS" }, readyAt: out + H });
  await query(`INSERT INTO housekeeping_tasks(owner_id,room_id,task_type,status,completed_at,inspection_status,inspected_at,booking_id,created_at) VALUES($1,$2,'departure_clean','ready',$3,'approved',$4,$5,$6)`, [o, s.room, out + H, out + 2 * H, b, out]);
  await confirmEquipment({ pool, owner: o, bookingId: b, roomId: s.room, by: "QA" });
  let v = await verifyTurnover({ pool, owner: o, bookingId: b, by: "QA", now: s.now });
  assert.equal(v.ok, false, "READY without evidence must not be verifiable");
  assert.ok((v.blocking ?? []).some((x: string) => /δηλώθηκε έτοιμη χωρίς πλήρη απόδειξη/.test(x)), JSON.stringify(v.blocking));
  await query(`UPDATE tv_privacy_jobs SET checks=$2::jsonb WHERE id=$1`, [j, JSON.stringify(readyChecks())]);
  v = await verifyTurnover({ pool, owner: o, bookingId: b, by: "QA", now: s.now });
  assert.equal(v.ok, true, JSON.stringify(v));
  assert.equal(v.steps?.tv.state, "done");
});

test("HORIZON / Corali TV 1.20 untouched: no Android, APK or TV-command change in Phase 0", () => {
  const manifest = readFileSync("android-tv/AndroidManifest.xml", "utf8");
  assert.match(manifest, /android:versionCode="21"/);
  assert.match(manifest, /android:versionName="1\.20"/);
  assert.match(readFileSync("scripts/tv-command-core.mjs", "utf8"), /TV_APP_LATEST = \{ versionCode: 21, name: "1\.20"/);
  // The gateway kit keeps its byte-identical copy of the privacy rules (the new verdict lives in its own module).
  assert.equal(readFileSync("tools/tv-privacy-gateway/shared/privacy-core.mjs", "utf8"), readFileSync("scripts/tv-privacy-core.mjs", "utf8"));
});
