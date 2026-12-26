// v206 Red Team RT-02: the migration is ONE transaction on ONE client — a failure at any stage leaves the database
// exactly as it was; a second run changes nothing; installs never overwrite hotel settings; every run is recorded.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { LOCK_TIMEOUT, migrate, ONE_TIME_INIT } from "../scripts/migrate-core.mjs";

type Row = Record<string, unknown>;
const o = "hotel-corali";
const V204 = readFileSync("tests/fixtures/postgres-schema-v204.sql", "utf8");
const V206 = readFileSync("server/postgres-schema.sql", "utf8");

/** A PGlite database with a pg-like client (multi-statement SQL without parameters goes through exec). */
async function database(schema?: string) {
  const db = new PGlite();
  if (schema) await db.exec(schema);
  const client = {
    query: async (sql: string, params?: unknown[]) => {
      if (params) return { rows: (await db.query<Row>(sql, params)).rows };
      const r = await db.exec(sql);
      return { rows: (r.at(-1)?.rows ?? []) as Row[] };
    },
  };
  return { db, client, q: (sql: string, p: unknown[] = []) => db.query<Row>(sql, p).then((r) => r.rows) };
}
type Q = Awaited<ReturnType<typeof database>>["q"];

/** Every table's columns, constraints, indexes, triggers + every row of every table (migration_runs excluded). */
async function snapshot(q: Q) {
  const tables = (await q(`SELECT relname FROM pg_class WHERE relkind='r' AND relnamespace='public'::regnamespace AND relname<>'migration_runs' ORDER BY 1`)).map((r) => String(r.relname));
  const shape = [
    ...(await q(`SELECT table_name||'.'||column_name||':'||data_type||':'||is_nullable||':'||COALESCE(column_default,'') AS k FROM information_schema.columns WHERE table_schema='public' AND table_name<>'migration_runs'`)),
    ...(await q(`SELECT conrelid::regclass::text||':'||conname||':'||pg_get_constraintdef(oid) AS k FROM pg_constraint WHERE connamespace='public'::regnamespace AND conrelid::regclass::text<>'migration_runs'`)),
    ...(await q(`SELECT indexdef AS k FROM pg_indexes WHERE schemaname='public' AND tablename<>'migration_runs'`)),
    ...(await q(`SELECT tgname||':'||tgrelid::regclass::text AS k FROM pg_trigger WHERE NOT tgisinternal`)),
  ].map((r) => String(r.k)).sort();
  const data: Record<string, string[]> = {};
  for (const t of tables) data[t] = (await q(`SELECT md5(x::text) AS h FROM "${t}" x`)).map((r) => String(r.h)).sort();
  return { tables, shape, data };
}

/** A v204 production-like database: rooms, a stay, a payment, rate plan, and settings the owner edited after install. */
async function v204WithData() {
  const x = await database(V204);
  const now = Date.now();
  const room = Number((await x.q(`INSERT INTO rooms(owner_id,code,room_type,capacity,active,base_rate_cents) VALUES($1,'113','double',2,1,9500) RETURNING id`, [o]))[0].id);
  const b = Number((await x.q(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at) VALUES($1,'CR-1','Guest','2026-12-01','2026-12-04','confirmed',$2,30000,0,$3) RETURNING id`, [o, room, now]))[0].id);
  await x.q(`INSERT INTO payment_transactions(owner_id,booking_id,provider,amount_cents,created_at) VALUES($1,$2,'stripe',30000,$3)`, [o, b, now]);
  // Settings the owner changed after the last install (each v204 install would have overwritten these):
  await x.q(`INSERT INTO extras(owner_id,code,name,name_en,name_el,description,price_cents,pricing_mode,active,sort_order,created_at) VALUES($1,'AIRPORT_TRANSFER','Transfer','Private taxi from Paros airport','Ιδιωτικό ταξί από το αεροδρόμιο','',3500,'per_booking',1,1,$2)`, [o, now]);
  await x.q(`INSERT INTO coupons(owner_id,code,purpose,active,discount_value,valid_from,valid_to,created_at) VALUES($1,'BIRTHDAY10','birthday',1,10,'2026-01-01','2027-12-31',$2)`, [o, now]);
  await x.q(`INSERT INTO booking_policy_texts(owner_id,texts_json,updated_at) VALUES($1,$2,$3)`, [o, JSON.stringify({ en: "Check-in is from 15:00" }), now]);
  // A guest's social message (S6 adds nullable inbox columns to this table; the message itself must stay as it was).
  await x.q(`INSERT INTO social_messages(owner_id,platform,sender_id,direction,body,external_id,status,created_at) VALUES($1,'instagram','ig-1','in','Hello, any rooms in July?','mid-1','new',$2)`, [o, now]);
  return x;
}

test("RT-02: a fresh database migrates in one transaction; the run is recorded PASS; one-time changes applied once", async () => {
  const { client, q } = await database();
  const { run } = await migrate(client, { schema: V206, ownerId: o, version: "v206", packageSha: "abc" });
  const r = (await q(`SELECT version,package_sha256,result,stage,finished_at FROM migration_runs WHERE id=$1`, [run]))[0];
  assert.deepEqual([r.version, r.package_sha256, r.result, r.stage], ["v206", "abc", "PASS", "done"]);
  assert.ok(Number(r.finished_at) > 0);
  const keys = await q(`SELECT key,how FROM schema_data_migrations ORDER BY key`);
  assert.ok(keys.length >= 8 && keys.every((k) => k.how === "applied"), "a new database runs every one-time change (nothing to protect yet)");
  for (const k of ONE_TIME_INIT) assert.ok(keys.some((x) => x.key === `${k}:${o}`), `${k} recorded for the owner`);
  // Second run: nothing changes (schema, constraints, indexes, every row), only one more PASS in the run log.
  const before = await snapshot(q);
  await migrate(client, { schema: V206, ownerId: o, version: "v206" });
  assert.deepEqual(await snapshot(q), before);
  assert.equal((await q(`SELECT count(*)::int AS n FROM migration_runs WHERE result='PASS'`))[0].n, 2);
});

for (const failAt of ["early", "middle", "final"] as const) {
  test(`RT-02: failure injected at the ${failAt} stage on a v204 database with data → rolled back, nothing changed, FAILED recorded`, async () => {
    const x = await v204WithData();
    const before = await snapshot(x.q);
    await assert.rejects(migrate(x.client, { schema: V206, ownerId: o, version: "v206", failAt }), new RegExp(`INJECTED_FAILURE_${failAt.toUpperCase()}`));
    assert.deepEqual(await snapshot(x.q), before, "no table, column, constraint, index, trigger or row of this run stayed");
    const r = (await x.q(`SELECT result,stage,error FROM migration_runs ORDER BY id DESC LIMIT 1`))[0];
    assert.equal(r.result, "FAILED");
    assert.match(String(r.error), new RegExp(`INJECTED_FAILURE_${failAt.toUpperCase()}`));
    assert.equal(r.stage, { early: "begin", middle: "columns", final: "one-time" }[failAt]);
    // The same database then migrates normally.
    await migrate(x.client, { schema: V206, ownerId: o, version: "v206" });
    assert.equal((await x.q(`SELECT count(*)::int AS n FROM migration_runs WHERE result='PASS'`))[0].n, 1);
  });
}

const S3_ATTRIBUTION = ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term", "cid", "lead_id", "landing_at",
  "booking_session_id", // (+ review 13/12: the online checkout session of a multi-room reservation — new, nullable)
  "room_assigned_at"]; // (+ TV language 15/12: when the booking got its current room — new, nullable)
const S6_INBOX = ["kind", "lead_id", "thread_ref"];
const R14_PAYMENTS = ["capture_sent_at"]; // review 14: when a card hold capture was sent (new, nullable)
test("RT-02: v204 → v206 keeps every reservation, payment, room and the settings the owner edited; a second run changes nothing", async () => {
  const x = await v204WithData();
  const keep = async () => ({
    // S3 attribution columns are new and nullable: adding them is not a change of a reservation (values are compared).
    bookings: (await x.q(`SELECT * FROM bookings ORDER BY id`)).map((b) => Object.fromEntries(Object.entries(b).filter(([k, v]) => !(S3_ATTRIBUTION.includes(k) && v === null)))),
    // the review 14 column is new and nullable: adding it is not a change of a payment (values are compared)
    payments: (await x.q(`SELECT * FROM payment_transactions ORDER BY id`)).map((p) => Object.fromEntries(Object.entries(p).filter(([k, v]) => !(R14_PAYMENTS.includes(k) && v === null)))),
    rooms: await x.q(`SELECT id,code,room_type,capacity,active,base_rate_cents FROM rooms ORDER BY id`),
    // S6 inbox columns are new and nullable: adding them is not a change of a guest message (values are compared).
    socialMessages: (await x.q(`SELECT * FROM social_messages ORDER BY id`)).map((m) => Object.fromEntries(Object.entries(m).filter(([k, v]) => !(S6_INBOX.includes(k) && v === null)))),
  });
  const before = await keep();
  await migrate(x.client, { schema: V206, ownerId: o, version: "v206" });
  assert.deepEqual(await keep(), before, "reservations, payments and room configuration unchanged");
  const ex = (await x.q(`SELECT name_en,name_el FROM extras WHERE code='AIRPORT_TRANSFER'`))[0];
  assert.deepEqual([ex.name_en, ex.name_el], ["Private taxi from Paros airport", "Ιδιωτικό ταξί από το αεροδρόμιο"], "the owner's names are kept (v204 forced its own on every install)");
  assert.equal((await x.q(`SELECT active FROM coupons WHERE code='BIRTHDAY10'`))[0].active, 1, "the owner re-enabled it: an install no longer switches it off");
  assert.match(String((await x.q(`SELECT texts_json FROM booking_policy_texts`))[0].texts_json), /15:00/, "a text the owner wrote is not rewritten");
  // (the moment Stripe refunds started being booked on the folio is not a data change: recorded `applied` at this install)
  const keys = (await x.q(`SELECT key,how FROM schema_data_migrations`)).filter((k) => !String(k.key).startsWith("feature:stripe-refunds-live:"));
  assert.ok(keys.length >= 8 && keys.every((k) => String(k.how).startsWith("baseline")), "existing database: recorded as already applied, not run");
  const after1 = await snapshot(x.q);
  await migrate(x.client, { schema: V206, ownerId: o, version: "v206" });
  assert.deepEqual(await snapshot(x.q), after1, "second run: no difference");
});

test("RT-02: init-postgres runs the migration on one dedicated client (no pool), exits non-zero on failure", () => {
  const src = readFileSync("scripts/init-postgres.mjs", "utf8");
  assert.match(src, /new pg\.Client\(/);
  assert.doesNotMatch(src, /new pg\.Pool\(/);
  assert.match(src, /await migrate\(client,/);
  assert.match(src, /process\.exitCode = 1/);
  const core = readFileSync("scripts/migrate-core.mjs", "utf8");
  assert.match(core, /pg_advisory_lock[\s\S]*finally[\s\S]*pg_advisory_unlock/);
  assert.match(core, /"BEGIN"[\s\S]*o\.schema[\s\S]*"COMMIT"/);
  assert.match(core, /ROLLBACK/);
});

test("RT-02 review: a second owner on the same database gets its own defaults; v202 is baselined only on v202 evidence", async () => {
  const x = await v204WithData();
  // A database that never had v202 (no alerts.reminded_at): the v202 flood stop must still run, not be baselined.
  await x.q(`ALTER TABLE alerts DROP COLUMN IF EXISTS reminded_at`);
  await migrate(x.client, { schema: V206, ownerId: o, version: "v206" });
  const how = Object.fromEntries((await x.q(`SELECT key,how FROM schema_data_migrations`)).map((r) => [r.key, String(r.how)]));
  assert.equal(how["schema:v202-outbox-flood-stop"], "applied", "no v202 evidence → it ran");
  assert.match(how["schema:checkin-13-policy-texts"], /^baseline/);
  assert.match(how[`init:extras-brand-names:${o}`], /^baseline/, "the existing hotel: never re-applied");
  // A second hotel (no rooms yet) on the same database: its one-time defaults run for it.
  await migrate(x.client, { schema: V206, ownerId: "hotel-two", version: "v206" });
  const two = await x.q(`SELECT how FROM schema_data_migrations WHERE key=$1`, ["init:extras-brand-names:hotel-two"]);
  assert.equal(two[0]?.how, "applied");
});

test("RT-02 review: lock and statement time limits inside the transaction; a run left RUNNING by a dead process becomes ABORTED", async () => {
  const core = readFileSync("scripts/migrate-core.mjs", "utf8");
  assert.match(core, /BEGIN"\);\s*await client\.query\(`SET LOCAL lock_timeout = '\$\{LOCK_TIMEOUT\}'`\);\s*await client\.query\(`SET LOCAL statement_timeout/);
  assert.equal(LOCK_TIMEOUT, "10s");
  assert.match(core, /pg_advisory_lock\(\$\{MIGRATION_LOCK\}\)[\s\S]*CREATE TABLE IF NOT EXISTS migration_runs|pg_advisory_lock[\s\S]*RUNS_TABLE/);
  assert.match(readFileSync("scripts/init-postgres.mjs", "utf8"), /RETRYABLE = new Set\(\["55P03", "40P01"\]\)/);
  const { client, q } = await database();
  await migrate(client, { schema: V206, ownerId: o, version: "v206" });
  await q(`INSERT INTO migration_runs(version,started_at,result) VALUES('v206',1,'RUNNING')`);
  await migrate(client, { schema: V206, ownerId: o, version: "v206" });
  assert.deepEqual((await q(`SELECT result FROM migration_runs ORDER BY id`)).map((r) => r.result), ["PASS", "ABORTED", "PASS"]);
});

test("R24 review: the climate rename lists the Greek capitals (PGlite folds Greek case, a C-collation server does not — so the rows alone cannot prove it)", () => {
  const src = readFileSync("scripts/migrate-core.mjs", "utf8");
  const i = src.indexOf('key("init:charge-brand-names")');
  const sql = src.slice(i, src.indexOf("[o.ownerId]", i));
  for (const pat of ["'%ΚΛΙΜΑΤΙΚ%'", "'%ΑΝΘΕΚΤΙΚΟΤΗΤ%'", "'%ΑΝΘΕΚΤΙΚΌΤΗΤ%'", "'%Ανθεκτικοτητ%'", "'%Ανθεκτικότητ%'", "'%κλιματικ%'", "'%Κλιματικ%'"]) assert.ok(sql.includes(pat), `lists ${pat}`);
  assert.ok(!/'%(κλιματ|Κλιματ|ΚΛΙΜΑΤ)%'/.test(sql), "no bare «κλιματ» stem: it would catch Κλιματιστικό / ΚΛΙΜΑΤΙΣΤΙΚΟ");
  assert.ok(ONE_TIME_INIT.includes("init:charge-brand-names"), "an install with data records it as a baseline and never rewrites its records");
});

test("R23 L1: init:charge-brand-names renames only the climate fee, never an air-conditioning charge", async () => {
  // An owner with charges but no rooms yet: hadOwner is false, so the one-time rename runs for it.
  const x = await database(V204);
  const now = Date.now();
  const add = (name: string, category = "extra_charge", el = "", en = "") => x.q(
    `INSERT INTO mandatory_charges(owner_id,name,name_el,name_en,category,amount_cents,created_at) VALUES($1,$2,$3,$4,$5,100,$6) RETURNING id`,
    [o, name, el, en, category, now]).then((r) => Number(r[0].id));
  const ac = await add("Κλιματισμός", "extra_charge", "Κλιματισμός", "Air conditioning");
  const acUnit = await add("Κλιματιστικό δωματίου");
  const ctrl = await add("Climate control", "extra_charge", "", "Climate control");
  const fee = await add("Τέλος ανθεκτικότητας στην κλιματική κρίση");
  const feeEn = await add("Climate crisis resilience fee");
  const byCat = await add("Tax", "climate_resilience");
  const caps = await add("ΤΕΛΟΣ ΑΝΘΕΚΤΙΚΟΤΗΤΑΣ ΣΤΗΝ ΚΛΙΜΑΤΙΚΗ ΚΡΙΣΗ");
  const capsAc = await add("ΚΛΙΜΑΤΙΣΤΙΚΟ");
  await migrate(x.client, { schema: V206, ownerId: o, version: "v206" });
  const how = (await x.q(`SELECT how FROM schema_data_migrations WHERE key=$1`, [`init:charge-brand-names:${o}`]))[0]?.how;
  assert.equal(how, "applied", "no rooms → the rename ran");
  const row = async (id: number) => (await x.q(`SELECT name_el,name_en FROM mandatory_charges WHERE id=$1`, [id]))[0];
  assert.deepEqual(await row(ac), { name_el: "Κλιματισμός", name_en: "Air conditioning" });
  assert.deepEqual(await row(acUnit), { name_el: "Κλιματιστικό δωματίου", name_en: "Κλιματιστικό δωματίου" }, "only the empty translations filled");
  assert.deepEqual(await row(ctrl), { name_el: "Climate control", name_en: "Climate control" });
  assert.deepEqual(await row(capsAc), { name_el: "ΚΛΙΜΑΤΙΣΤΙΚΟ", name_en: "ΚΛΙΜΑΤΙΣΤΙΚΟ" }, "R24: capitals of air-conditioning still not renamed");
  for (const id of [fee, feeEn, byCat, caps]) {
    assert.deepEqual(await row(id), { name_el: "Τέλος ανθεκτικότητας στην κλιματική κρίση", name_en: "Climate Crisis Resilience Fee" });
  }
});
