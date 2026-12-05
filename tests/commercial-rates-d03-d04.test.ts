// D-03 / D-04 (commercial 2027, Κύμα 0): one current price and one occupancy for every pricing engine.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { lowestRatePerNight, occupiedPerNight, typeNights } from "../lib/commercial/rates.ts";
import { nightlyPrice } from "../lib/season-rates.ts";

const o = "hotel-corali";

async function setup() {
  const d = new PGlite();
  await d.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const q = async (sql: string, params: unknown[]) => ({ rows: (await d.query(sql, params)).rows as Record<string, unknown>[] });
  for (const [code, type, base] of [["101", "double", 10000], ["102", "double", 10000], ["201", "triple", 14000]] as const)
    await d.query(`INSERT INTO rooms(owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,$2,$3,3,1,$4,'clean')`, [o, code, type, base]);
  const rule = (room_type: string | null, codes: string[], weekdays: number[], from: string, to: string, cents: number, updated: number) =>
    d.query(`INSERT INTO rate_rules(owner_id,room_type,room_codes,weekdays,starts_on,ends_on,price_cents,active,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,1,$8)`, [o, room_type, JSON.stringify(codes), JSON.stringify(weekdays), from, to, cents, updated]);
  const booking = (room: string | null, type: string | null, ci: string, co: string, status = "confirmed", created = 1) =>
    d.query(`INSERT INTO bookings(owner_id,reference,guest_name,room_id,check_in,check_out,channel,status,total_cents,balance_cents,adults,children,created_at,external_room_type)
      VALUES($1,$2,'G',(SELECT id FROM rooms WHERE owner_id=$1 AND code=$3),$4,$5,'booking.com',$6,1,0,2,0,$7,$8)`, [o, `R-${Math.random()}`, room, ci, co, status, created, type]);
  return { d, q, rule, booking };
}

test("D-03: current price honours weekdays, room-specific rules and precedence (= booking engine nightlyPrice)", async () => {
  const t = await setup();
  await t.rule("double", [], [], "2027-07-01", "2027-07-31", 15000, 1);       // season for doubles
  await t.rule(null, ["201"], [], "2027-07-01", "2027-07-31", 99900, 9);       // one specific room: must NOT price every type
  await t.rule("double", [], [6], "2027-07-01", "2027-07-31", 18000, 2);       // Saturdays only (2027-07-03 is a Saturday)
  await t.rule(null, [], [], "2027-07-01", "2027-07-31", 12000, 3);            // all rooms, lower precedence than the type
  const n = await typeNights(t.q, o, "2027-07-02", "2027-07-03");
  const rate = (date: string, type: string) => n.find((x) => x.date === date && x.roomType === type)!.rateCents;
  assert.equal(rate("2027-07-02", "double"), 15000, "Friday: type season");
  assert.equal(rate("2027-07-03", "double"), 18000, "Saturday rule applies only on Saturday");
  assert.equal(rate("2027-07-02", "triple"), 12000, "triple: all-rooms rule, not the room-201 rule (old SQL: 99900 by latest id)");
  // Parity with the engine used by the booking engine.
  const rules = (await t.d.query(`SELECT * FROM rate_rules`)).rows as never[];
  for (const x of n) assert.equal(x.rateCents, nightlyPrice(rules, x.date, x.roomType, null, x.roomType === "double" ? 10000 : 14000));
  assert.deepEqual(lowestRatePerNight(n), [{ date: "2027-07-02", rate: 12000 }, { date: "2027-07-03", rate: 12000 }]);
});

test("D-04: bookings without a room count for their mapped type; cancelled do not; capped at sellable rooms", async () => {
  const t = await setup();
  await t.booking("101", null, "2027-08-01", "2027-08-03");
  await t.booking(null, "double", "2027-08-02", "2027-08-04", "confirmed", 500); // OTA import not yet assigned
  await t.booking(null, "double", "2027-08-02", "2027-08-04", "cancelled");
  await t.booking(null, "double", "2027-08-02", "2027-08-03");                     // overbooked: capped at 2 rooms
  await t.booking("201", null, "2026-08-03", "2026-08-05");                        // same night last year (364 days)
  const n = await typeNights(t.q, o, "2027-08-01", "2027-08-02", 100);
  const at = (date: string, type: string) => n.find((x) => x.date === date && x.roomType === type)!;
  assert.equal(at("2027-08-01", "double").occupied, 1);
  assert.equal(at("2027-08-02", "double").occupied, 2, "room 101 + roomless OTA booking (+1 more, capped)");
  assert.equal(at("2027-08-02", "double").recent, 1, "only the roomless booking created after `recentSince`");
  assert.equal(at("2027-08-02", "triple").lastYear, 1);
  assert.deepEqual(occupiedPerNight(n).find((x) => x.date === "2027-08-02"), { date: "2027-08-02", occupied: 2, total: 3 });
});

test("D-03/D-04 wiring: pricing AI, suggestions, revenue report and staff assistant use lib/commercial/rates.ts", () => {
  for (const f of ["lib/pricing-ai.ts", "lib/pricing-suggestions-db.ts", "app/pms/reports/revenue/page.tsx", "lib/pms-assistant.ts"]) {
    const src = readFileSync(f, "utf8");
    assert.match(src, /from "@\/lib\/commercial\/rates"/, f);
    assert.doesNotMatch(src, /ORDER BY rr\.id DESC LIMIT 1/, `${f}: old latest-rule-by-id SQL`);
    assert.doesNotMatch(src, /count\(DISTINCT (b\.)?room_id\)/, `${f}: old rooms-only occupancy`);
  }
});
