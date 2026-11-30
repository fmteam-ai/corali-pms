// v206 production-readiness check (owner review 30/11/2026): production runs v204, so v206 must upgrade the REAL v204
// schema — not v205 — and keep working with its data. tests/fixtures/postgres-schema-v204.sql is the schema of the
// v204 release (commit c87415f), unchanged. Also: a TV still on Corali TV 1.20 stays LEGACY and never READY.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { checkIdentity } from "../scripts/tv-identity.mjs";
import { mayClear, mayUseScreen } from "../scripts/tv-identity-core.mjs";
import { claimAgentJob } from "../scripts/tv-agent-privacy.mjs";
import { privacyJobVerdict } from "../scripts/tv-privacy-verdict-core.mjs";
import { loadActionRows } from "../scripts/action-center-load.mjs";
import { buildActionItems } from "../scripts/action-center-core.mjs";

type Row = Record<string, unknown>;
const o = "hotel-corali";
const V204 = readFileSync("tests/fixtures/postgres-schema-v204.sql", "utf8");
const V206 = readFileSync("server/postgres-schema.sql", "utf8");

async function db(schema: string) {
  const d = new PGlite();
  await d.exec(schema);
  const query = async (sql: string, params: unknown[] = []) => { const r = await d.query<Row>(sql, params); return { rows: r.rows, rowCount: r.affectedRows || r.rows.length }; };
  let chain: Promise<void> = Promise.resolve();
  const connect = async () => { let release!: () => void; const prev = chain; chain = new Promise<void>((r) => { release = r; }); await prev; return { query, release }; };
  return { d, query, pool: { query, connect } };
}
/** Columns, constraints and indexes as the database reports them (order-free). */
async function shape(query: (s: string) => Promise<{ rows: Row[] }>) {
  const cols = (await query(`SELECT table_name||'.'||column_name||':'||data_type||':'||is_nullable||':'||COALESCE(column_default,'') AS k FROM information_schema.columns WHERE table_schema='public'`)).rows;
  const cons = (await query(`SELECT conrelid::regclass::text||':'||conname||':'||pg_get_constraintdef(oid) AS k FROM pg_constraint WHERE connamespace='public'::regnamespace`)).rows;
  const idx = (await query(`SELECT indexdef AS k FROM pg_indexes WHERE schemaname='public'`)).rows;
  const fns = (await query(`SELECT tgname||':'||tgrelid::regclass::text AS k FROM pg_trigger WHERE NOT tgisinternal`)).rows;
  return [...cols, ...cons, ...idx, ...fns].map((r) => String(r.k)).sort();
}

// The PGlite instance behind a query function (kept in a WeakMap by rawDb below).
const raw = new WeakMap<object, PGlite>();
async function rawOf(q: object) { const p = raw.get(q); assert.ok(p); return p; }
async function rawDb(schema: string) { const x = await db(schema); raw.set(x.query, x.d); return x; }

test("v204 → v206: the upgrade of the real v204 schema with data equals a clean v206 install, keeps every row and runs twice", async () => {
  const { query } = await rawDb(V204);
  const now = Date.now();
  // v204 data: rooms, a stay in progress, a departed guest with its v204 clearing job, an old 1.20 TV per room, a defect.
  const r113 = Number((await query(`INSERT INTO rooms(owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,'113','double',2,1,10000,'clean') RETURNING id`, [o])).rows[0].id);
  const r112 = Number((await query(`INSERT INTO rooms(owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,'112','double',2,1,10000,'clean') RETURNING id`, [o])).rows[0].id);
  for (const r of [r113, r112]) await query(`INSERT INTO tv_screens(owner_id,room_id,token,created_at,active,app_version,privacy_clear,privacy_executor,screen_seen_at) VALUES($1,$2,$3,$4,1,20,1,'tv_agent',$4)`, [o, r, `tok-${r}`, now]);
  await query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,'CR-IN','Guest In','2026-11-29','2026-12-03','checked_in',$2,1,0,$3,$3)`, [o, r112, now]);
  await query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,'CR-OUT','Guest Out','2026-11-25','2026-11-30','checked_in',$2,1,0,$3,$3)`, [o, r113, now - 86_400_000]);
  await query(`UPDATE bookings SET status='checked_out',checked_out_at=$1 WHERE reference='CR-OUT'`, [now - 60_000]);
  await query(`INSERT INTO maintenance_notices(owner_id,room_id,severity,description,reported_at,status) VALUES($1,$2,'out_of_order','old',$3,'open')`, [o, r113, now]);
  const before = Object.fromEntries(await Promise.all(["rooms", "bookings", "tv_screens", "tv_privacy_jobs", "maintenance_notices"].map(async (t) => [t, Number((await query(`SELECT count(*) AS n FROM ${t}`)).rows[0].n)])));
  assert.equal(before.tv_privacy_jobs, 1, "the v204 check-out trigger made a clearing job");

  // The installer: the v206 schema over v204, twice (idempotent).
  await (await rawOf(query)).exec(V206);
  await (await rawOf(query)).exec(V206);

  const after = Object.fromEntries(await Promise.all(Object.keys(before).map(async (t) => [t, Number((await query(`SELECT count(*) AS n FROM ${t}`)).rows[0].n)])));
  assert.deepEqual(after, before, "no row lost or added by the upgrade");
  const s = (await query(`SELECT install_id,binding_version,identity_mismatch_code,privacy_baseline_binding FROM tv_screens ORDER BY id`)).rows;
  assert.deepEqual(s.map((x) => [x.install_id, Number(x.binding_version), x.identity_mismatch_code, x.privacy_baseline_binding]), [[null, 0, "", null], [null, 0, "", null]], "old TVs start un-enrolled, no false mismatch");
  assert.equal((await query(`SELECT second_review_override_reason FROM maintenance_notices`)).rows[0].second_review_override_reason, null);

  const clean = await db(V206);
  assert.deepEqual(await shape(query), await shape(clean.query), "upgraded schema = clean v206 schema (columns, constraints, indexes, triggers)");
});

test("v204 → v206: a TV still on Corali TV 1.20 stays LEGACY — it keeps its screen, never clears, the job is never READY", async () => {
  const x = await rawDb(V204);
  const now = Date.now();
  const room = Number((await x.query(`INSERT INTO rooms(owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,'113','double',2,1,10000,'clean') RETURNING id`, [o])).rows[0].id);
  const screen = Number((await x.query(`INSERT INTO tv_screens(owner_id,room_id,token,created_at,active,app_version,privacy_clear,privacy_executor,screen_seen_at) VALUES($1,$2,'tok',$3,1,20,1,'tv_agent',$3) RETURNING id`, [o, room, now])).rows[0].id);
  await x.query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,'CR-OUT','G','2026-11-25','2026-11-30','checked_in',$2,1,0,$3,$3)`, [o, room, now]);
  await x.query(`UPDATE bookings SET status='checked_out',checked_out_at=$1 WHERE reference='CR-OUT'`, [now - 60_000]);
  await (await rawOf(x.query)).exec(V206);

  // The 1.20 app sends no installation id: LEGACY — welcome page, messages, sound as before; no destructive clearing.
  const id = await checkIdentity(x.pool, { owner: o, screenId: screen, installId: null, binding: null, version: 20, deviceKey: null });
  assert.equal(id.state, "LEGACY");
  assert.equal(mayUseScreen(id), true);
  assert.equal(mayClear(id), false);
  const c = await x.pool.connect();
  try { assert.equal(await claimAgentJob(c, { owner: o, roomId: room, version: 20, identity: id }), null, "no clearing handed to a 1.20 app"); } finally { c.release(); }
  const job = (await x.query(`SELECT status,checks,ready_at_ms FROM tv_privacy_jobs`)).rows[0];
  assert.notEqual(job.status, "READY");
  assert.notEqual(privacyJobVerdict({ status: String(job.status), checks: job.checks as never, readyAt: job.ready_at_ms === null ? null : Number(job.ready_at_ms) }).code, "READY", "the PMS never shows it as ready");
  assert.equal((await x.query(`SELECT identity_mismatch_code FROM tv_screens`)).rows[0].identity_mismatch_code, "", "an old app is no identity incident");
  // The home page says the room's TV cannot clear itself (old app) and, once the clearing has waited 30 min, that it
  // never started — never an «all clear».
  const { input, failed } = await loadActionRows(x.query, o, now);
  assert.deepEqual(failed, []);
  assert.deepEqual(buildActionItems(input, "el", now).filter((i) => i.text.includes("113")).map((i) => [i.key, i.level]), [["tv-legacy:113", "warn"]]);
  const later = now + 31 * 60_000;
  const items = buildActionItems((await loadActionRows(x.query, o, later)).input, "el", later).filter((i) => i.text.includes("113") && !i.key.startsWith("tv-offline"));
  assert.deepEqual(items.map((i) => i.key.split(":")[0]).sort(), ["tv-legacy", "tv-privacy"]);
  assert.match(items.find((i) => i.key.startsWith("tv-privacy"))!.text, /δεν ξεκίνησε · CR-OUT/);
});

test("PostgreSQL 10 (production): the copies of inline checks left by every install are removed; 'black_screen' is allowed again; nothing re-adds them", async () => {
  // No «ADD COLUMN IF NOT EXISTS … CHECK / REFERENCES / UNIQUE» anywhere: PostgreSQL 10 re-adds those on every run.
  const inline = V206.replace(/--[^\n]*/g, "").split(";").filter((st) => /ADD COLUMN IF NOT EXISTS/i.test(st) && /\b(CHECK|REFERENCES|UNIQUE|PRIMARY KEY)\b/i.test(st));
  assert.deepEqual(inline.map((x) => x.trim().slice(0, 90)), []);
  // Production after N installs on PostgreSQL 10: numbered copies, the power-off ones with the OLD list.
  const x = await rawDb(V204);
  for (let i = 1; i <= 3; i++) await x.query(`ALTER TABLE rate_plans ADD CONSTRAINT rate_plans_deposit_percent_check${i} CHECK (deposit_percent IS NULL OR deposit_percent BETWEEN 0 AND 100)`);
  for (let i = 1; i <= 2; i++) await x.query(`ALTER TABLE tv_screens ADD CONSTRAINT tv_screens_privacy_executor_check${i} CHECK (privacy_executor IN ('gateway','tv_agent'))`);
  for (let i = 1; i <= 2; i++) await x.query(`ALTER TABLE tv_screens ADD CONSTRAINT tv_screens_power_off_mode_check${i} CHECK (power_off_mode IN ('device_admin','sleep_key'))`);
  const room = Number((await x.query(`INSERT INTO rooms(owner_id,code,room_type) VALUES($1,'113','double') RETURNING id`, [o])).rows[0].id);
  await x.query(`INSERT INTO tv_screens(owner_id,room_id,token,created_at,active) VALUES($1,$2,'tok',1,1)`, [o, room]);
  await assert.rejects(x.query(`UPDATE tv_screens SET power_off_mode='black_screen'`), /check/i, "today on production: «black screen» refused");
  await (await rawOf(x.query)).exec(V206);
  await (await rawOf(x.query)).exec(V206);
  const names = (await x.query(`SELECT conname FROM pg_constraint WHERE conname ~ '(deposit_percent|privacy_executor|power_off_mode)_check' ORDER BY 1`)).rows.map((r) => r.conname);
  assert.deepEqual(names, ["rate_plans_deposit_percent_check", "tv_screens_power_off_mode_check", "tv_screens_privacy_executor_check"]);
  await x.query(`UPDATE tv_screens SET power_off_mode='black_screen'`);
  await assert.rejects(x.query(`UPDATE tv_screens SET privacy_executor='other'`), /check/i, "the rule itself is kept");
  assert.deepEqual(await shape(x.query), await shape((await db(V206)).query), "= a clean v206 install");
});
