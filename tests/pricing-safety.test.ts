// C0.4 (commercial 2027): AI prices are re-checked on the server (D-02); every system-written price is kept in an
// append-only history, including automatic-pricing changes and mode switches (D-16).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { checkAppliedPrice, clampRecommendation, type WeekRow } from "../lib/pricing-ai-core.ts";
import { runAutoPricing } from "../scripts/auto-pricing-worker.mjs";

const week = (startsOn: string, endsOn: string, rateEur: number): WeekRow => ({ roomType: "double", startsOn, endsOn, rooms: 4, rateEur, occupancy: 50, lastYearOccupancy: null, recentBookings: 0, compMedianEur: null, compMinEur: null, compMaxEur: null });
const weeks = [week("2027-07-01", "2027-07-07", 100), week("2027-07-08", "2027-07-14", 120)];

test("the server refuses AI prices outside ±35% of the current price, whatever the browser sends", () => {
  const item = (priceCents: number, extra = {}) => ({ roomType: "double", startsOn: "2027-07-01", endsOn: "2027-07-07", priceCents, ...extra });
  assert.deepEqual(checkAppliedPrice(item(13500), weeks), { ok: true, currentCents: 10000 });
  assert.deepEqual(checkAppliedPrice(item(6500), weeks), { ok: true, currentCents: 10000 });
  assert.deepEqual(checkAppliedPrice(item(500_000), weeks), { ok: false, error: "OUT_OF_RANGE" }, "€5.000 instead of €100");
  assert.deepEqual(checkAppliedPrice(item(1000), weeks), { ok: false, error: "OUT_OF_RANGE" }, "€10 instead of €100");
  assert.deepEqual(checkAppliedPrice(item(10000, { roomType: "suite" }), weeks), { ok: false, error: "UNKNOWN_CATEGORY" });
  assert.deepEqual(checkAppliedPrice(item(10000, { endsOn: "2027-06-30" }), weeks), { ok: false, error: "INVALID_DATES" });
  assert.deepEqual(checkAppliedPrice(item(10000, { endsOn: "2028-07-01" }), weeks), { ok: false, error: "INVALID_DATES" });
});

test("every recommendation the AI analysis produces (already clamped) passes the server check unchanged", () => {
  for (const asked of [1, 50, 99, 140, 160, 9999]) {
    const r = clampRecommendation({ room_type: "double", starts_on: "2027-07-01", ends_on: "2027-07-14", recommended_rate_eur: asked, confidence: "medium", reasoning: "" }, weeks)!;
    assert.equal(checkAppliedPrice({ roomType: "double", startsOn: r.starts_on, endsOn: r.ends_on, priceCents: r.recommended_rate_eur * 100 }, weeks).ok, true, `asked €${asked}`);
  }
});

test("the apply route checks every item before writing anything and logs old → new price with the user", () => {
  const route = readFileSync("app/api/pms/pricing-ai/route.ts", "utf8");
  const check = route.indexOf("checkAppliedPrice("), write = route.indexOf("INSERT INTO rate_rules");
  assert.ok(check > 0 && write > check, "check before the transaction");
  assert.match(route, /INSERT INTO price_change_log[^`]*'ai_apply'/);
  assert.match(route, /`user:\$\{u\.id\}`/);
});

async function db() {
  const d = new PGlite();
  await d.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const adapt = async (sql: string, params: unknown[] = []) => { const r = await d.query(sql, params); return { rows: r.rows as Record<string, any>[], rowCount: r.affectedRows || r.rows.length }; }; // eslint-disable-line @typescript-eslint/no-explicit-any
  const pool = { query: adapt, connect: async () => ({ query: adapt, release: () => undefined }) } as unknown as Parameters<typeof runAutoPricing>[0]["pool"];
  return { d, pool };
}

test("automatic pricing: prices written in 'auto' mode and removed when switched to 'suggest' are kept in the history", async () => {
  const { d, pool } = await db();
  const o = "hotel-corali";
  for (const id of [1, 2]) await d.query(`INSERT INTO rooms(id,owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,$2,$3,'double',2,1,10000,'available')`, [id, o, `10${id}`]);
  const save = (mode: string) => d.query(`INSERT INTO auto_pricing_settings(owner_id,settings_json,updated_at) VALUES($1,$2,1) ON CONFLICT(owner_id) DO UPDATE SET settings_json=$2`, [o, JSON.stringify({ enabled: true, mode, horizonDays: 14, types: { double: { enabled: true } } })]);
  await save("auto");
  await runAutoPricing({ pool, owner: o, force: true });
  const live = (await d.query(`SELECT count(*)::int n FROM rate_rules WHERE owner_id=$1 AND source='auto'`, [o])).rows[0] as { n: number };
  assert.ok(live.n > 0, "empty hotel: last-minute prices are written");
  const logged = (await d.query(`SELECT * FROM price_change_log WHERE owner_id=$1 AND source='auto_pricing' AND new_cents IS NOT NULL`, [o])).rows as Record<string, unknown>[];
  assert.equal(logged.length, live.n);
  assert.equal(Number(logged[0].old_cents), 10000);
  assert.equal(Number(logged[0].new_cents), 8800);
  assert.equal(logged[0].actor, "cron");
  await runAutoPricing({ pool, owner: o, force: true });
  assert.equal((await d.query(`SELECT * FROM price_change_log`)).rows.length, live.n, "an unchanged run logs nothing");
  await save("suggest");
  await runAutoPricing({ pool, owner: o, force: true });
  assert.equal(((await d.query(`SELECT count(*)::int n FROM rate_rules WHERE source='auto'`)).rows[0] as { n: number }).n, 0);
  const removed = (await d.query(`SELECT * FROM price_change_log WHERE new_cents IS NULL`)).rows as Record<string, unknown>[];
  assert.equal(removed.length, live.n, "each removed automatic price is recorded");
  assert.equal(Number(removed[0].old_cents), 8800);
});

test("a change of automatic-pricing mode is recorded with the user who made it", () => {
  const lib = readFileSync("lib/auto-pricing.ts", "utf8");
  assert.match(lib, /'auto_pricing_mode'/);
  assert.match(readFileSync("app/api/pms/auto-pricing/route.ts", "utf8"), /saveAutoPricing\(u\.ownerId, x\.settings, `user:\$\{u\.id\}`\)/);
});
