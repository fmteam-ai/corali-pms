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

test("every other job status: in progress = pending, final without success = failed, unknown = pending (never done); staff settle unsuccessful or stuck clearings, never a RUNNING one", () => {
  for (const st of ["QUEUED", "RUNNING", "RETRY_PENDING", "NEEDS_STAFF", "CLEARED_LOCAL_NEEDS_REVIEW"]) assert.equal(privacyJobVerdict({ status: st }).state, "pending", st);
  for (const st of ["FAILED", "PARTIAL", "UNVERIFIED", "DRY_RUN", "BLOCKED_NEW_GUEST", "BLOCKED_UNREGISTERED", "BLOCKED_SECURITY"]) assert.equal(privacyJobVerdict({ status: st }).state, "failed", st);
  for (const st of ["", "UNKNOWN", "SOMETHING_NEW", "ready"]) { const v = privacyJobVerdict({ status: st }); assert.deepEqual([v.state, v.code], ["pending", "UNKNOWN"], st); }
  assert.equal(privacyJobVerdict({ status: "CLEARED_LOCAL_NEEDS_REVIEW", staffCheckedAt: 1 }).code, "REVIEWED");
  // Review finding P1: a finished failure is settled ONLY by a person who checked the TV (else it blocked check-ins for good).
  for (const st of ["FAILED", "PARTIAL", "UNVERIFIED", "DRY_RUN", "BLOCKED_NEW_GUEST", "BLOCKED_UNREGISTERED", "BLOCKED_SECURITY"]) {
    const v = privacyJobVerdict({ status: st, staffCheckedAt: 1 });
    assert.deepEqual([v.state, v.code], ["done", "STAFF_VERIFIED"], st);
  }
  assert.equal(privacyJobVerdict({ status: "READY", checks: {}, readyAt: 1, staffCheckedAt: 1 }).code, "STAFF_VERIFIED", "READY without evidence, checked by staff");
  // …but a clearing RUNNING right now or an unknown status is never «checked» away (stuck ones can be: review 2).
  for (const st of ["RUNNING", "SOMETHING_NEW"]) assert.notEqual(privacyJobVerdict({ status: st, staffCheckedAt: 1 }).state, "done", st);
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

test("check-in rule helpers: default «warn», unknown value → «warn», risk from the last departure only, two kinds", () => {
  assert.equal(normalizeCheckinRule(undefined), "warn");
  assert.equal(normalizeCheckinRule("block"), "block");
  assert.equal(normalizeCheckinRule("off"), "off");
  assert.equal(normalizeCheckinRule("BLOCK"), "warn");
  assert.equal(checkinPrivacyRisk({ hasTv: false, lastJob: { status: "FAILED" } }), null);
  assert.equal(checkinPrivacyRisk({ hasTv: true, lastDeparture: false, lastJob: null }), null, "no previous guest");
  assert.equal(checkinPrivacyRisk({ hasTv: true, lastJob: { status: "READY", checks: readyChecks(), readyAt: 1 } }), null);
  assert.deepEqual(checkinPrivacyRisk({ hasTv: true, lastJob: { status: "RETRY_PENDING" } })?.kind, "unproven");
  assert.equal(checkinPrivacyRisk({ hasTv: true, lastJob: { status: "READY", checks: {}, readyAt: 1 } })?.code, "READY_UNCONFIRMED");
  assert.equal(checkinPrivacyRisk({ hasTv: true, lastJob: { status: "FAILED", staffCheckedAt: 5 } }), null, "settled by staff");
  // Review finding P2: a TV with no check-out clearing is NOT «no risk» — it is its own kind (a notice).
  const np = checkinPrivacyRisk({ hasTv: true, protectedRoom: false, lastDeparture: true, lastJob: null });
  assert.deepEqual([np?.kind, np?.code], ["not_protected", "NOT_PROTECTED"]);
  assert.deepEqual(checkinPrivacyRisk({ hasTv: true, protectedRoom: true, lastDeparture: true, lastJob: null })?.code, "NO_JOB", "clearing on, but no job for the departure");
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

test("checkinPrivacy: no TV → no risk; TV WITHOUT check-out clearing → «not_protected» notice (also shown as NOT_PROTECTED in the turnover)", async () => {
  const a = await fresh();
  const s1 = await setup(a.query, { tv: false });
  await s1.bk("P", "checked_out", { inAt: s1.now - 30 * H, outAt: s1.now - 2 * H });
  assert.equal((await checkinPrivacy({ query: a.query }, o, s1.room)).risk, null);
  const b = await fresh();
  const s2 = await setup(b.query, { privacy: false });
  assert.equal((await checkinPrivacy({ query: b.query }, o, s2.room)).risk, null, "no previous guest yet");
  const p = await s2.bk("P", "checked_out", { inAt: s2.now - 30 * H, outAt: s2.now - 2 * H });
  const r = await checkinPrivacy({ query: b.query }, o, s2.room);
  assert.deepEqual([r.rule, r.risk?.kind, r.risk?.code], ["warn", "not_protected", "NOT_PROTECTED"]);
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
  assert.match(route, /rule = await checkinRule\(client,user\.ownerId\)/, "review P2: on a read failure the STORED rule applies (block stays block)");
  assert.match(route, /tvp\.risk\?\.kind==="unproven" && tvp\.rule==="block"\) throw new Error\("TV_PRIVACY_PENDING"\)/);
  assert.match(readFileSync("app/staff/desk-sections.tsx", "utf8"), /d\.warning === "TV_PRIVACY_PENDING"/, "review P2: the staff phone shows the warning");
  assert.match(route, /"ROOM_NOT_READY","TV_PRIVACY_PENDING","INVALID_TRANSITION"/, "409 for the block rule");
  assert.match(route, /warning:tvw\.kind==="not_protected"\?"TV_PRIVACY_NOT_PROTECTED":"TV_PRIVACY_PENDING"/, "warn rule: 200 + warning (two kinds)");
});

test("high-priority alert: a guest in the room while the LAST departure's clearing is unproven; closes on proof / staff check / departure", async () => {
  const { pool, query } = await fresh();
  const s = await setup(query);
  const prev = await s.bk("PREV", "checked_out", { inAt: s.now - 30 * H, outAt: s.now - 3 * H });
  const j = await s.job(prev, "QUEUED", s.now - 3 * H);
  assert.deepEqual(await privacyRisks(pool, o), [], "nobody in the room yet: no alert (the turnover shows it)");
  const next = await s.bk("NEXT", "checked_in", { inAt: s.now - H });
  const risks = await privacyRisks(pool, o);
  assert.equal(risks.length, 1);
  assert.deepEqual([risks[0].jobId, risks[0].kind, risks[0].roomCode], [j, "unproven", "Q1"]);
  const rel = await checkReliability({ pool, owner: o, now: s.now });
  const item = rel.areas.find((a: Row) => a.key === "turnover")?.items.find((i: Row) => i.key === `tv-privacy-risk:${j}`);
  assert.ok(item, "reliability item");
  assert.equal(item.level, "fail");
  assert.match(item.text, /Δωμάτιο Q1: .*πιθανή πρόσβαση σε λογαριασμούς/);
  assert.equal(buildIncidents(rel, s.now).find((i: Row) => i.key === `tv-privacy-risk:${j}`)?.priority, "high", "high priority (Room Turnover)");
  const run1 = await runReliabilityAlerts({ pool, owner: o, now: s.now, emails: ["qa@example.invalid"] });
  assert.ok(run1.incidents.some((i: Row) => i.key === `tv-privacy-risk:${j}` && i.priority === "high"));
  const alert = (await query(`SELECT priority,resolved_at FROM alerts WHERE owner_id=$1 AND alert_key=$2`, [o, `rel:tv-privacy-risk:${j}`])).rows[0];
  assert.deepEqual([alert?.priority, alert?.resolved_at], ["high", null]);
  // Each closing path:
  await query(`UPDATE tv_privacy_jobs SET status='BLOCKED_NEW_GUEST' WHERE id=$1`, [j]);
  assert.equal((await privacyRisks(pool, o)).length, 1, "blocked by the new guest: still a risk");
  await query(`UPDATE tv_privacy_jobs SET staff_checked_at_ms=$2 WHERE id=$1`, [j, s.now]);
  assert.equal((await privacyRisks(pool, o)).length, 0, "staff checked the TV");
  await runReliabilityAlerts({ pool, owner: o, now: s.now + MIN, emails: ["qa@example.invalid"] });
  assert.ok((await query(`SELECT resolved_at FROM alerts WHERE owner_id=$1 AND alert_key=$2`, [o, `rel:tv-privacy-risk:${j}`])).rows[0].resolved_at, "alert resolved");
  await query(`UPDATE tv_privacy_jobs SET staff_checked_at_ms=NULL,status='READY',checks=$2::jsonb,ready_at_ms=$3 WHERE id=$1`, [j, JSON.stringify(readyChecks()), s.now]);
  assert.equal((await privacyRisks(pool, o)).length, 0, "proven clearing");
  await query(`UPDATE tv_privacy_jobs SET status='FAILED' WHERE id=$1`, [j]);
  assert.equal((await privacyRisks(pool, o)).length, 1);
  await query(`UPDATE bookings SET status='checked_out',checked_out_at=$2 WHERE id=$1`, [next, s.now]);
  assert.equal((await privacyRisks(pool, o)).length, 0, "the guest left (their own departure is judged at the next check-in)");
});

test("review P2: an OLDER failed clearing superseded by a later proven one raises no alert; a guest moved into the room is covered", async () => {
  const { pool, query } = await fresh();
  const s = await setup(query);
  const a = await s.bk("A", "checked_out", { inAt: s.now - 80 * H, outAt: s.now - 60 * H });
  await s.job(a, "FAILED", s.now - 60 * H);
  const b = await s.bk("B", "checked_out", { inAt: s.now - 50 * H, outAt: s.now - 10 * H });
  await s.job(b, "READY", s.now - 10 * H, { checks: readyChecks(), readyAt: s.now - 9 * H });
  await s.bk("C", "checked_in", { inAt: s.now - H });
  assert.deepEqual(await privacyRisks(pool, o), [], "guest A's failed clearing is superseded by B's proven one");
  assert.equal((await checkinPrivacy({ query }, o, s.room)).risk, null);
  // A guest who checked in ELSEWHERE earlier and was moved into this room: judged on this room's last departure.
  const d = await s.bk("D", "checked_out", { inAt: s.now - 8 * H, outAt: s.now - 30 * MIN });
  await s.job(d, "RETRY_PENDING", s.now - 30 * MIN);
  const risks = await privacyRisks(pool, o);
  assert.equal(risks.length, 1, "C's check-in time is earlier than D's departure, but D's TV data is the risk now");
  assert.equal(risks[0].bookingId, d);
});

test("review P2: TVs without check-out clearing → ONE grouped warning (no e-mail flood), never a high-priority alert per room", async () => {
  const { pool, query } = await fresh();
  const s = await setup(query, { privacy: false });
  await s.bk("P", "checked_out", { inAt: s.now - 30 * H, outAt: s.now - 3 * H });
  await s.bk("N", "checked_in", { inAt: s.now - H });
  const risks = await privacyRisks(pool, o);
  assert.deepEqual(risks.map((r) => r.kind), ["not_protected"]);
  const rel = await checkReliability({ pool, owner: o, now: s.now });
  const items = rel.areas.find((a: Row) => a.key === "turnover")?.items.filter((i: Row) => String(i.key).startsWith("tv-privacy")) ?? [];
  assert.deepEqual(items.map((i: Row) => [i.key, i.level]), [["tv-privacy-unprotected", "warn"]]);
  assert.match(String(items[0].text), /1 δωμάτιο\(α\) με επισκέπτη και TV χωρίς εκκαθάριση στο check-out \(Q1\)/);
  assert.equal(buildIncidents(rel, s.now).some((i: Row) => String(i.key).startsWith("tv-privacy")), false, "a warning is not an alert");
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

test("no TV is told to update (TV_APP_LATEST stays 1.20; the 1.22 source of v207 is not rolled out); gateway copy identical", () => {
  // v206 (Phase 1+2) builds Corali TV 1.21 (versionCode 22) in the source, but NO TV is told to update:
  // TV_APP_LATEST stays 1.20 until an approved, tested roll-out.
  const manifest = readFileSync("android-tv/AndroidManifest.xml", "utf8");
  // v207: the source is Corali TV 1.28 (versionCode 29: 1.27 + gated guest-profile removal, Ambient check, accounts
  // reported UNSUPPORTED) — never offered to a TV by TV_APP_LATEST; the signed 1.24 / 1.25 / 1.27 stay as they are.
  // final quality gate: 1.29 (versionCode 30) = 1.28 + the account-cleanup APK reported (version + SHA-256) and the
  // component's account-selection evidence — source only; the certified, signed 1.28 on the Xiaomi 113 is untouched
  // security review 14/12/2026: 1.30 (versionCode 31) = 1.29 + hotel-server allow-list, the set-up screen only from the
  // PMS (SETUP_WINDOW) or after 30 min offline, and the page bridge over a main-frame message port — source only
  // owner 15/12/2026: 1.31 (versionCode 32) = 1.30 + the six PMS languages (fr-FR, de-DE, it-IT, es-ES) — source only
  // owner 15/12/2026: 1.32 (versionCode 33) = 1.31 + guest-installed apps removed at check-out, account step in el/en
  assert.match(manifest, /android:versionCode="33"/);
  assert.match(manifest, /android:versionName="1\.32"/);
  assert.match(readFileSync("android-tv/src/gr/hotelcorali/tv/WakeService.java", "utf8"), /static final int VERSION_CODE = 33;/);
  assert.match(readFileSync("scripts/tv-command-core.mjs", "utf8"), /TV_APP_LATEST = \{ versionCode: 21, name: "1\.20"/);
  // The gateway kit keeps its byte-identical copy of the privacy rules (the new verdict lives in its own module).
  assert.equal(readFileSync("tools/tv-privacy-gateway/shared/privacy-core.mjs", "utf8"), readFileSync("scripts/tv-privacy-core.mjs", "utf8"));
});

test("review 2 P1: every stuck or unsuccessful clearing — and a departure with NO job — can be settled by a manual staff check; RUNNING never", async () => {
  for (const st of ["QUEUED", "RETRY_PENDING", "NEEDS_STAFF"]) assert.equal(privacyJobVerdict({ status: st, staffCheckedAt: 1 }).code, "STAFF_VERIFIED", st);
  assert.notEqual(privacyJobVerdict({ status: "RUNNING", staffCheckedAt: 1 }).state, "done", "a clearing running right now");
  assert.equal(privacyJobVerdict({ status: "STAFF_CHECK" }).state, "pending", "a manual-check record without the check is not done");
  // A protected TV whose last departure has NO job (clearing switched on afterwards): NO_JOB → staff record settles it.
  const { query } = await fresh();
  const s = await setup(query);
  const p = await s.bk("P", "checked_out", { inAt: s.now - 30 * H, outAt: s.now - 2 * H });
  assert.equal((await checkinPrivacy({ query }, o, s.room)).risk?.code, "NO_JOB");
  await query(`INSERT INTO room_readiness_settings(owner_id,block_same_day,block_checkin,updated_at,tv_privacy_checkin) VALUES($1,1,1,0,'block')`, [o]);
  assert.equal((await checkinPrivacy({ query }, o, s.room)).rule, "block");
  // The exact SQL of the «review_departure» action (app/api/pms/tv-privacy/route.ts), run against the real schema.
  const route = readFileSync("app/api/pms/tv-privacy/route.ts", "utf8");
  const sql = /`(INSERT INTO tv_privacy_jobs\(owner_id,booking_id,room_id,tv_screen_id,checkout_at_ms,created_at_ms,status,executor,staff_checked_at_ms,staff_checked_by,finished_at_ms\)[\s\S]*?DO NOTHING)`/.exec(route)![1];
  assert.equal((await query(sql, [o, p, s.now, 7, null])).rowCount, 1);
  assert.equal((await query(sql, [o, p, s.now, 7, null])).rowCount, 0, "only once");
  assert.equal((await checkinPrivacy({ query }, o, s.room)).risk, null, "settled: check-in allowed again under «block»");
  const row = (await query(`SELECT status,executor FROM tv_privacy_jobs WHERE booking_id=$1`, [p])).rows[0];
  assert.deepEqual([row.status, row.executor], ["STAFF_CHECK", "staff"], "never handed to a TV (executor 'staff')");
  // The TV agent and the gateway never claim it.
  // (v206: the TV-agent claim moved unchanged to scripts/tv-agent-privacy.mjs.)
  assert.match(readFileSync("scripts/tv-agent-privacy.mjs", "utf8"), /j\.executor='tv_agent'/);
  assert.match(readFileSync("lib/tv-privacy.ts", "utf8"), /executor='gateway'/);
  // A departure of a room WITHOUT a TV, or not checked out, cannot get one.
  const q2 = await fresh(); const s2 = await setup(q2.query, { tv: false });
  const p2 = await s2.bk("P", "checked_out", { inAt: s2.now - 30 * H, outAt: s2.now - 2 * H });
  assert.equal((await q2.query(sql, [o, p2, s2.now, 7, null])).rowCount, 0);
  const staying = await s.bk("S", "checked_in", { inAt: s.now - H });
  assert.equal((await query(sql, [o, staying, s.now, 7, null])).rowCount, 0);
  assert.equal((await query(sql, [o, staying, s.now, 7, s.room])).rowCount, 0, "a room it never moved out of");
  // review 15/12/2026 (HIGH-2): a checked-in guest MOVED OUT of the room (audit row) — reception settles that room's TV
  const other = Number((await query(`INSERT INTO rooms(owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,'Q2','qa',2,1,10000,'clean') RETURNING id`, [o])).rows[0].id);
  const mover = await s.bk("M", "checked_in", { inAt: s.now - 2 * H });
  await query(`UPDATE bookings SET room_id=$2 WHERE id=$1`, [mover, other]);
  await query(`INSERT INTO reservation_audit(owner_id,booking_id,actor_id,action,before_json,after_json,created_at) VALUES($1,$2,'1','move',$3,$4,$5)`,
    [o, mover, JSON.stringify({ room_id: s.room, status: "checked_in" }), JSON.stringify({ room_id: other, status: "checked_in" }), s.now - H]);
  assert.equal((await query(sql, [o, mover, s.now, 7, s.room])).rowCount, 1);
  const moved = (await query(`SELECT room_id,checkout_at_ms,status FROM tv_privacy_jobs WHERE booking_id=$1`, [mover])).rows[0];
  assert.deepEqual([Number(moved.room_id), Number(moved.checkout_at_ms), moved.status], [s.room, s.now - H, "STAFF_CHECK"]);
  assert.equal((await query(sql, [o, mover, s.now, 7, other])).rowCount, 0, "not the room it moved INTO (no TV there, no move-out)");
});

test("review 2 P2: a re-queue (retry / approved app removal) clears an earlier staff check; review allowed for stuck states, not RUNNING", () => {
  const route = readFileSync("app/api/pms/tv-privacy/route.ts", "utf8");
  assert.match(route, /status='RETRY_PENDING',next_retry_ms=0,error_code='GUEST_APP_REMOVAL',staff_checked_at_ms=NULL,staff_checked_by=NULL/);
  assert.match(route, /lease_until_ms=NULL,staff_checked_at_ms=NULL,staff_checked_by=NULL,finished_at_ms=/);
  // (6th review L2: the check also settles a job nothing ran for yet — QUEUED/RETRY_PENDING → STAFF_CHECK)
  const review = /UPDATE tv_privacy_jobs SET staff_checked_at_ms=\$3,staff_checked_by=\$4,[\s\S]*?WHERE owner_id=\$1 AND id=\$2 AND status IN \(([^)]*)\)/.exec(route)![1];
  for (const st of ["FAILED", "QUEUED", "RETRY_PENDING", "NEEDS_STAFF", "BLOCKED_NEW_GUEST", "READY"]) assert.ok(review.includes(`'${st}'`), st);
  assert.ok(!review.includes("'RUNNING'"));
});

test("review 2 P2: read failure at check-in — a room without a TV is never warned; the stored rule applies otherwise", () => {
  const route = readFileSync("app/api/pms/reservations/[id]/route.ts", "utf8");
  assert.match(route, /risk: !hasTv \|\| rule === "off" \? null/);
  assert.match(route, /SELECT 1 FROM tv_screens WHERE owner_id=\$1 AND room_id=\$2 AND active=1/);
});

test("review 2: a TV-privacy alert that closes (e.g. the guest left) sends NO «recovered» notice", async () => {
  const { pool, query } = await fresh();
  const s = await setup(query);
  const prev = await s.bk("PREV", "checked_out", { inAt: s.now - 30 * H, outAt: s.now - 3 * H });
  const j = await s.job(prev, "FAILED", s.now - 3 * H);
  const next = await s.bk("NEXT", "checked_in", { inAt: s.now - H });
  await runReliabilityAlerts({ pool, owner: o, now: s.now, emails: ["qa@example.invalid"] });
  const al = (await query(`SELECT id FROM alerts WHERE owner_id=$1 AND alert_key=$2`, [o, `rel:tv-privacy-risk:${j}`])).rows[0];
  assert.ok(al);
  await query(`UPDATE alert_outbox SET status='sent' WHERE alert_id=$1`, [al.id]); // it was delivered
  await query(`UPDATE bookings SET status='checked_out',checked_out_at=$2 WHERE id=$1`, [next, s.now]);
  await runReliabilityAlerts({ pool, owner: o, now: s.now + MIN, emails: ["qa@example.invalid"] });
  assert.ok((await query(`SELECT resolved_at FROM alerts WHERE id=$1`, [al.id])).rows[0].resolved_at);
  assert.equal(Number((await query(`SELECT count(*)::int n FROM alert_outbox WHERE alert_id=$1 AND purpose='recovery'`, [al.id])).rows[0].n), 0);
});

test("review 3 P2: a NEWER automatic result replaces an earlier manual staff check (TV report with ADB, gateway report); no ADB = nothing new", async () => {
  const { query } = await fresh();
  const s = await setup(query);
  // (v206: the TV-agent report moved unchanged to scripts/tv-agent-privacy.mjs; the gateway's stays in lib.)
  const lib = readFileSync("lib/tv-privacy.ts", "utf8") + readFileSync("scripts/tv-agent-privacy.mjs", "utf8");
  // The exact UPDATE of agentPrivacyReport (TV ≥ 1.13) and of the gateway report (withLease), run on the real schema.
  const agentSql = /`(UPDATE tv_privacy_jobs SET status=\$3::text,error_code=\$4,checks=\$5::jsonb[\s\S]*?WHERE owner_id=\$1 AND id=\$2)`/.exec(lib)![1];
  const gatewaySql = /`(UPDATE tv_privacy_jobs SET status=\$3,package_results=\$4::jsonb,error_code=\$5[\s\S]*?WHERE owner_id=\$1 AND id=\$2)`/.exec(lib)![1];
  const prev = await s.bk("PREV", "checked_out", { inAt: s.now - 30 * H, outAt: s.now - 3 * H });
  const j = await s.job(prev, "NEEDS_STAFF", s.now - 3 * H, { staffAt: s.now - H });
  const verdict = async () => { const r = (await query(`SELECT status,checks,ready_at_ms,staff_checked_at_ms,error_code FROM tv_privacy_jobs WHERE id=$1`, [j])).rows[0]; return privacyJobVerdict({ status: String(r.status), checks: r.checks, readyAt: r.ready_at_ms as number, staffCheckedAt: r.staff_checked_at_ms as number, error: String(r.error_code) }); };
  assert.equal((await verdict()).code, "STAFF_VERIFIED");
  const report = (status: string, adb: boolean) => [o, j, status, "X", JSON.stringify({ adb: adb ? "PASS" : "PORT_CLOSED", pending: ["GUEST_GOOGLE_ACCOUNT"] }), "[]", "[]", null, s.now, adb];
  // TV could not reach its ADB: it learnt nothing new → the manual check stays.
  await query(agentSql, report("RETRY_PENDING", false));
  assert.equal((await verdict()).code, "STAFF_VERIFIED");
  // TV inspected itself and still finds a guest account → the manual check no longer settles it.
  await query(agentSql, report("NEEDS_STAFF", true));
  const v = await verdict();
  assert.notEqual(v.state, "done");
  assert.equal(v.code, "NEEDS_STAFF");
  // Gateway: any new report clears an earlier check (a check made before the clearing proves nothing about it).
  await query(`UPDATE tv_privacy_jobs SET status='QUEUED',executor='gateway',staff_checked_at_ms=$2 WHERE id=$1`, [j, s.now]);
  await query(gatewaySql, [o, j, "CLEARED_LOCAL_NEEDS_REVIEW", "[]", "ACCOUNT_REVIEW_REQUIRED", s.now, "[]"]);
  assert.equal((await verdict()).state, "pending", "needs a review AFTER the clearing");
  // An approved guest-app removal also clears it, for both executors.
  assert.match(readFileSync("app/api/pms/tv-privacy/route.ts", "utf8"), /if \(r\.rowCount\) await db\(\)\.query\(`UPDATE tv_privacy_jobs SET staff_checked_at_ms=NULL,staff_checked_by=NULL WHERE owner_id=\$1 AND id=\$2`/);
});

test("v207 PILOT: the pilot build only to ONE room by owner / admin, only in a TEST database, only with the pinned signed file — TV_APP_LATEST untouched", () => {
  const core = readFileSync("scripts/tv-command-core.mjs", "utf8");
  assert.match(core, /TV_APP_LATEST = \{ versionCode: 21, name: "1\.20"/);
  assert.match(core, /TV_APP_PILOT = \{ versionCode: 28, name: "1\.27", file: "corali-tv-1\.27-pilot\.apk", sha256: "([0-9a-f]{64})?", fromVersion: 27 \}/);
  // the gate exception for the physical test: only the pilot APP_UPDATE, only reported self_adb_stream, never after a FAIL
  const gate = readFileSync("lib/tv-privacy.ts", "utf8");
  assert.match(gate, /\|\| \(command === "APP_UPDATE" && pilotUpdate\)/);
  assert.match(gate, /mechanisms\.includes\("self_adb_stream"\)\) return false;[\s\S]{0,500}e\.result<>'PASS'[\s\S]{0,200}if \(failed\) return false;\s*return pilotAvailable\(ownerId\);/);
  const pilot = readFileSync("lib/tv-pilot.ts", "utf8");
  assert.match(pilot, /FROM public\.corali_test_environment WHERE owner_id=\$1/, "only where the test marker exists (never in production)");
  assert.match(pilot, /digest\("hex"\) === TV_APP_PILOT\.sha256/, "the file must have exactly the pinned hash");
  assert.match(pilot, /\^\[0-9a-f\]\{64\}\$\/\.test\(TV_APP_PILOT\.sha256\)/, "no hash → no pilot");
  const route = readFileSync("app/api/pms/tv/route.ts", "utf8");
  const block = route.slice(route.indexOf(`x.action === "appUpdatePilot"`), route.indexOf(`x.action === "screenStatus"`));
  assert.match(block, /u\.role !== "owner" && u\.role !== "admin"/);
  assert.match(block, /pilotAvailable\(u\.ownerId\)/);
  assert.match(block, /!== TV_APP_PILOT\.fromVersion/, "only a 1.21 TV (its identity moves to 1.22)");
  assert.match(block, /queueCommand\(u\.ownerId, x\.roomId, "APP_UPDATE"/, "one room");
  const deliver = readFileSync("lib/tv-commands.ts", "utf8");
  assert.match(deliver, /cmd\.value === TV_APP_PILOT\.versionCode\) \{[\s\S]{0,300}if \(!\(await pilotAvailable\(ownerId\)\) \|\| app === null[\s\S]{0,120}!== TV_APP_PILOT\.fromVersion \|\| \(await pilotRoomTaken\(ownerId, roomId, false\)\)\)/, "re-checked at hand-out: test DB, file, TV still on 1.21, no other room delivered");
  assert.match(block, /pilotRoomTaken\(u\.ownerId, x\.roomId\)/, "one room only");
  assert.match(pilot, /to_regclass\('public\.corali_test_environment'\)/, "no error in the production database log");
  // v207 §13.4: the 1.21 → 1.23 pilot failed on the Xiaomi 113 (path install / FUSE). Off: only from a streaming app.
  assert.match(core, /export const STREAM_INSTALL_MIN_VERSION = 25;/);
  assert.match(pilot, /if \(TV_APP_PILOT\.fromVersion < STREAM_INSTALL_MIN_VERSION\) return false;\n  return \(await isTestEnvironment/, "checked first in pilotAvailable (button, API and hand-out all use it)");
});

test("v207 1.24: the update is streamed — the 1.20–1.23 path install is gone from the app", () => {
  const src = (f: string) => readFileSync(`android-tv/src/gr/hotelcorali/tv/${f}`, "utf8");
  const probe = src("SelfAdbProbe.java"), upd = src("AppUpdater.java"), wake = src("WakeService.java");
  assert.doesNotMatch(probe, /shell:pm install/, "no «pm install <path>» command shape left");
  assert.match(probe, /APP_STREAM_INSTALL = Pattern\.compile\("exec:cmd package install -r -S \[1-9\]\[0-9\]\{0,7\}"\)/, "no -d, -t, --user or path");
  assert.doesNotMatch(upd, /installCommand/);
  assert.match(upd, /static byte\[\] download\(/, "downloaded into memory: the bytes hashed are the bytes installed");
  assert.match(wake, /AppUpdater\.precheck\(WakeService\.this, apk, target, VERSION_CODE\)[\s\S]{0,900}SelfAdbProbe\.installStream\(getFilesDir\(\), apk\)/, "pre-checked before streaming");
  assert.match(wake, /String code = UpdateOutcome\.code\(r\.status\.name\(\), out\);[\s\S]{0,600}if \(code == null \|\| code\.equals\(UpdateOutcome\.WAIT_FOR_RESTART\)\) \{[\s\S]{0,1500}\} \}, 600_000\);\s*return;/, "after «Success» / a lost answer nothing is reported now: the restarted app reports its versionCode, else FAILED after 10 min; never EXECUTED from here");
  assert.match(wake, /if \(!waitingForRestart\) UPDATING\.set\(false\);/, "no second update while waiting for the restart");
  assert.match(src("Tv2Client.java"), /put\("app_update", new JSONObject\(\)\.put\("mechanisms", new org\.json\.JSONArray\(\)\.put\("self_adb_stream"\)\)/);
  // server (review): a late report is judged after expiry; only an update to exactly TV_APP_LATEST gets its file
  const cmds = readFileSync("lib/tv-commands.ts", "utf8");
  assert.match(cmds, /export async function agentReport[^\n]*\n[\s\S]{0,200}await expire\(ownerId, roomId, Date\.now\(\)\);/);
  assert.match(cmds, /if \(cmd\.value !== TV_APP_LATEST\.versionCode\) \{[\s\S]{0,200}UPDATE_TARGET_UNKNOWN/);
});

test("6th review L2 (on the real schema): staff checking a QUEUED / RETRY_PENDING job settles it as STAFF_CHECK; a RUNNING one is never touched", async () => {
  const { query } = await fresh();
  const s = await setup(query);
  const route = readFileSync("app/api/pms/tv-privacy/route.ts", "utf8");
  const sql = /`(UPDATE tv_privacy_jobs SET staff_checked_at_ms=\$3,staff_checked_by=\$4,[\s\S]*?)`/.exec(route)![1];
  const prev = await s.bk("PREV", "checked_out", { inAt: s.now - 30 * H, outAt: s.now - 3 * H });
  const user = 1; // staff_checked_by (the checking user's id)
  for (const st of ["QUEUED", "RETRY_PENDING"]) {
    await query(`DELETE FROM tv_privacy_jobs WHERE owner_id=$1`, [o]);
    const j = await s.job(prev, st, s.now - 3 * H);
    await query(sql, [o, j, s.now, user]);
    const r = (await query(`SELECT status,finished_at_ms,staff_checked_at_ms FROM tv_privacy_jobs WHERE id=$1`, [j])).rows[0];
    assert.deepEqual([r.status, Number(r.finished_at_ms), Number(r.staff_checked_at_ms)], ["STAFF_CHECK", s.now, s.now], st);
    assert.equal(privacyJobVerdict({ status: String(r.status), staffCheckedAt: Number(r.staff_checked_at_ms) }).code, "STAFF_VERIFIED", st);
  }
  await query(`DELETE FROM tv_privacy_jobs WHERE owner_id=$1`, [o]);
  const run = await s.job(prev, "RUNNING", s.now - 3 * H);
  await query(sql, [o, run, s.now, user]);
  const r = (await query(`SELECT status,staff_checked_at_ms FROM tv_privacy_jobs WHERE id=$1`, [run])).rows[0];
  assert.deepEqual([r.status, r.staff_checked_at_ms], ["RUNNING", null]);
  // a finished failure keeps its own status (the check settles it; the record of what happened stays)
  await query(`DELETE FROM tv_privacy_jobs WHERE owner_id=$1`, [o]);
  const f = await s.job(prev, "FAILED", s.now - 3 * H);
  await query(sql, [o, f, s.now, user]);
  assert.equal((await query(`SELECT status FROM tv_privacy_jobs WHERE id=$1`, [f])).rows[0].status, "FAILED");
});

test("6th review MED-1: privacyRisks does not alert about the room's ONLY checked-in guest's own earlier stay (moved out and back); another guest's departure still alerts", async () => {
  const { pool, query } = await fresh();
  const s = await setup(query);
  // the same guest: checked in here, moved out (their clearing is still unproven), and is now back in the room
  const me = await s.bk("ME", "checked_in", { inAt: s.now - 30 * H });
  const mv = (to: number | null, at: number) => query(`INSERT INTO reservation_audit(owner_id,booking_id,actor_id,action,before_json,after_json,created_at) VALUES($1,$2,'1','move',$3,$4,$5)`, [o, me, JSON.stringify({ status: "checked_in", room_id: s.room }), JSON.stringify({ status: "checked_in", room_id: to }), at]);
  await mv(null, s.now - 3 * H); // moved out (to no room) — a departure of this room
  await s.job(me, "FAILED", s.now - 3 * H);
  // (control: the same departure IS a risk for anyone else checked in here — the move-out is seen)
  assert.equal((await checkinPrivacy({ query }, o, s.room)).risk?.kind, "unproven", "the move-out is a departure");
  const mine = await privacyRisks(pool, o);
  assert.deepEqual(mine, [], "the only guest here is the one who left: not alerted about their own stay");
  // another guest's unproven departure from this room still alerts
  const prev = await s.bk("PREV", "checked_out", { inAt: s.now - 40 * H, outAt: s.now - 2 * H });
  await s.job(prev, "FAILED", s.now - 2 * H);
  const other = await privacyRisks(pool, o);
  assert.equal(other.length, 1, "another guest's departure alerts");
  assert.equal(other[0].bookingId, prev);
});
