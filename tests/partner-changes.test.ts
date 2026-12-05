// C0.3 (commercial 2027): a business's service/price change reaches guests only after hotel approval (D-11);
/* eslint-disable @typescript-eslint/no-explicit-any -- dynamic modules loaded from source for PGlite tests */
// the TV assistant mentions partners only when "show on TV" is set (D-12).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";
import { PGlite } from "@electric-sql/pglite";
import ts from "typescript";

const require = createRequire(import.meta.url);
function moduleFromSource(path: string, dependencies: Record<string, unknown> = {}) {
  const compiled = ts.transpileModule(readFileSync(path, "utf8"), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  const exports: Record<string, unknown> = {};
  vm.runInNewContext(compiled, { exports, require: (name: string) => (name in dependencies ? dependencies[name] : require(name)), console, Date, JSON, String, Number, Math, Map, Set, Array, Error, Promise, Object, Buffer, Intl }, { filename: path });
  return exports as Record<string, any>;
}
type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, any>[]; rowCount: number }> };
const adapter = (d: { query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[]; affectedRows?: number }> }): Q => ({ query: async (sql, params = []) => { const r = await d.query(sql, params); return { rows: r.rows as Record<string, any>[], rowCount: r.affectedRows || r.rows.length }; } });
const o = "hotel-corali";

async function setup() {
  const database = new PGlite();
  await database.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const pool = adapter(database);
  const notes: string[] = [];
  const stub = new Proxy({}, { get: () => () => undefined });
  const core = moduleFromSource("lib/partners-core.ts", { zod: require("zod") });
  const partners = moduleFromSource("lib/partners.ts", {
    sharp: stub, "web-push": stub, "next/server": { after: () => undefined },
    "@/lib/db": { db: () => pool, withTransaction: <T,>(fn: (c: Q) => Promise<T>) => database.transaction((t) => fn(adapter(t as never))) },
    "@/lib/env": { documentKey: () => "k", env: () => ({ PMS_OWNER_ID: o, BOOKING_ORIGIN: "" }) },
    "@/lib/guest-pass-core": stub, "@/lib/guest-push": stub, "@/lib/partners-core": core,
    "@/lib/pms-notifications": { pushNotification: async (_c: unknown, _o: string, n: { titleEl: string }) => { notes.push(n.titleEl); return 1; } },
    "@/lib/security/password": stub, "@/lib/security/tokens": stub, "@/lib/staff-push": stub,
    "@/lib/tape-chart": { hotelToday: () => "2027-07-01" }, "@/lib/tv": stub,
  });
  await database.query(`INSERT INTO partners(id,owner_id,name,category,created_at,updated_at) VALUES(1,$1,'Taverna','restaurant',1,1)`, [o]);
  await database.query(`INSERT INTO partner_items(id,owner_id,partner_id,name_el,name_en,price_cents,updated_at) VALUES(10,$1,1,'Μουσακάς','Moussaka',1200,1)`, [o]);
  await database.query(`SELECT setval(pg_get_serial_sequence('partner_items','id'),10)`);
  const s = { ownerId: o, partnerId: 1, userId: 5, partner: "Taverna" };
  const item = (name: string, priceEur: number) => ({ section: "", nameEl: name, nameEn: name, description: "", priceEur, active: true, sortOrder: 0 });
  const guestItems = async () => ((await partners.guestPartners(o, "en"))[0]?.items ?? []).map((i: { name: string; priceCents: number }) => `${i.name}:${i.priceCents}`);
  return { database, pool, partners, notes, s, item, guestItems };
}

test("a price change stays pending (guests see the old price) until the hotel approves it", async () => {
  const t = await setup();
  const id = await t.partners.requestItemChange(t.s, t.item("Moussaka", 15), 10);
  assert.deepEqual(await t.guestItems(), ["Moussaka:1200"], "nothing changes for guests before approval");
  assert.equal(t.notes.length, 1);
  assert.match(t.notes[0], /για έγκριση/);
  const [pending] = await t.partners.listItemChanges(o);
  assert.equal(pending.status, "pending");
  assert.equal(pending.before.priceCents, 1200);
  await t.partners.decideItemChange(o, id, true, "", 2);
  assert.deepEqual(await t.guestItems(), ["Moussaka:1500"]);
  await assert.rejects(t.partners.decideItemChange(o, id, true, "", 2), /NOT_FOUND/, "a decided request cannot be applied twice");
});

test("a rejected change leaves the catalogue unchanged; a new service appears only after approval", async () => {
  const t = await setup();
  const id = await t.partners.requestItemChange(t.s, t.item("Moussaka", 99), 10);
  await t.partners.decideItemChange(o, id, false, "too high", 2);
  assert.deepEqual(await t.guestItems(), ["Moussaka:1200"]);
  assert.equal((await t.partners.listItemChanges(o))[0].reason, "too high");
  const add = await t.partners.requestItemChange(t.s, t.item("Salad", 7));
  assert.deepEqual(await t.guestItems(), ["Moussaka:1200"]);
  await t.partners.decideItemChange(o, add, true, "", 2);
  assert.deepEqual((await t.guestItems()).sort(), ["Moussaka:1200", "Salad:700"]);
});

test("a newer edit replaces the pending one; another business's item cannot be targeted", async () => {
  const t = await setup();
  const first = await t.partners.requestItemChange(t.s, t.item("Moussaka", 13), 10);
  await t.partners.requestItemChange(t.s, t.item("Moussaka", 14), 10);
  const rows = (await t.pool.query(`SELECT id,status FROM partner_change_requests ORDER BY id`)).rows;
  assert.deepEqual(rows.map((r) => r.status), ["superseded", "pending"]);
  await assert.rejects(t.partners.decideItemChange(o, first, true, "", 2), /NOT_FOUND/);
  await assert.rejects(t.partners.requestItemChange({ ...t.s, partnerId: 2 }, t.item("X", 1), 10), /NOT_FOUND/);
});

test("TV: partners only when the feature is on AND 'show on TV' is set; the TV assistant uses that rule", async () => {
  const t = await setup();
  assert.equal((await t.partners.tvPartners(o, "en")).length, 0);
  await t.database.query(`INSERT INTO partner_settings(owner_id,enabled,updated_at) VALUES($1,1,1)`, [o]);
  assert.equal((await t.partners.guestPartners(o, "en")).length, 1);
  assert.equal((await t.partners.tvPartners(o, "en")).length, 0, "enabled for My booking, but not on TV");
  await t.database.query(`UPDATE partner_settings SET show_on_tv=1`);
  assert.equal((await t.partners.tvPartners(o, "en")).length, 1);
  const assistant = readFileSync("lib/tv-assistant.ts", "utf8");
  assert.match(assistant, /tvPartners\(sc\.ownerId, lang\)/);
  assert.doesNotMatch(assistant, /guestPartners/);
});

test("the partner app sends catalogue edits for approval (removal stays immediate: hiding protects guests)", () => {
  const route = readFileSync("app/api/public/partner/route.ts", "utf8");
  assert.match(route, /requestItemChange\(/);
  assert.doesNotMatch(route, /[^a-zA-Z]saveItem\(/);
});
