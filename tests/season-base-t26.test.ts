import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { baseSpread, effectiveRoomBase, guestNameOf } from "../scripts/season-base-core.mjs";

// Owner's real case (02/01/2027): PMS showed «Βασική 20 €» / «0 €» while the booking page sold €100 / €200.
const rooms = [
  { code: "112", roomType: "Deluxe Double Sea View", baseCents: 10000, guestName: "Deluxe Double Room, 2nd Floor" },
  { code: "113", roomType: "Deluxe Double Sea View", baseCents: 2000 },
  { code: "201", roomType: "Double Sea View", baseCents: 0 },
  { code: "202", roomType: "Double Sea View", baseCents: 20000 },
];

test("T26: PMS overview base = price the booking engine charges", () => {
  assert.equal(effectiveRoomBase(rooms, "Deluxe Double Sea View"), 10000);
  assert.equal(effectiveRoomBase(rooms, "Deluxe Double Sea View", "113"), 2000);
  assert.equal(effectiveRoomBase(rooms, "Double Sea View"), 20000, "a 0 € room sells at its type's highest price, never 0 €");
  assert.equal(effectiveRoomBase(rooms, "Double Sea View", "201"), 20000);
  assert.equal(effectiveRoomBase(rooms, "Nope"), 0);
});

test("T26: rooms of one type with different prices are flagged; the guest-facing name is shown", () => {
  assert.deepEqual(baseSpread(rooms, "Deluxe Double Sea View"), [2000, 10000]);
  assert.equal(baseSpread(rooms, "Double Sea View"), null);
  assert.equal(guestNameOf(rooms, "Deluxe Double Sea View"), "Deluxe Double Room, 2nd Floor");
  assert.equal(guestNameOf(rooms, "Double Sea View"), "");
});

test("T26: overview uses the engine rule (no Math.min of raw base prices) and the engine still has it", () => {
  const ui = readFileSync("app/pms/pricing/seasons/season-rates.tsx", "utf8");
  assert.doesNotMatch(ui, /Math\.min\(\.\.\.rooms/);
  assert.match(ui, /effectiveRoomBase/);
  const engine = readFileSync("lib/public-rate.ts", "utf8");
  // owner 02/01/2027: one rule for the engine and the overview (type price, else the room's, else the type's highest)
  assert.match(engine, /baseForRoom\(typePrice,r\.base_rate_cents,typeBaseCents\)/);
  assert.match(readFileSync("scripts/season-base-core.mjs", "utf8"), /baseForRoom\(/);
  assert.match(engine, /ORDER BY COALESCE\(c\.display_order,999\),r\.code/);
});

test("T26: first room follows the engine order (category display order, then code)", () => {
  const r = [
    { code: "115", roomType: "Deluxe Double Sea View", baseCents: 7000, displayOrder: 5 },
    { code: "117", roomType: "Deluxe Double Sea View", baseCents: 20000, displayOrder: 1 },
    { code: "119", roomType: "Deluxe Double Sea View", baseCents: 2000, displayOrder: null },
  ];
  assert.equal(effectiveRoomBase(r, "Deluxe Double Sea View"), 20000);
  assert.deepEqual(baseSpread(r, "Deluxe Double Sea View"), [2000, 20000]);
});
