import assert from "node:assert/strict";
import test from "node:test";
import { oneNightSurchargePercent, surchargePercent, surchargeRoomTypes, surchargeRuleApplies, withSurcharge } from "../scripts/one-night-surcharge-core.mjs";

// Owner 19/12/2026: one-night stays +20% — on / off, editable %, a period (arrival date) and room categories.
const stay = (o: Partial<{ nights: number; checkIn: string; roomType: string }> = {}) => ({ nights: 1, checkIn: "2027-07-10", roomType: "double", ...o });
const rule = (o: Record<string, unknown> = {}) => ({ percent: 20, starts_on: null, ends_on: null, room_types: "[]", active: 1, ...o });

test("only one-night stays get the surcharge", () => {
  assert.equal(oneNightSurchargePercent([rule()], stay()), 20);
  assert.equal(oneNightSurchargePercent([rule()], stay({ nights: 2 })), 0);
  assert.equal(oneNightSurchargePercent([rule()], stay({ nights: 7 })), 0);
  assert.equal(oneNightSurchargePercent([], stay()), 0);
});

test("switched off → no surcharge; the percentage is the one set", () => {
  assert.equal(oneNightSurchargePercent([rule({ active: 0 })], stay()), 0);
  assert.equal(oneNightSurchargePercent([rule({ percent: 35 })], stay()), 35);
  assert.equal(oneNightSurchargePercent([rule({ percent: 5 })], stay()), 5);
});

test("period by arrival date, both ends included; a half-set period never applies", () => {
  const p = rule({ starts_on: "2027-07-01", ends_on: "2027-08-31" });
  assert.equal(oneNightSurchargePercent([p], stay({ checkIn: "2027-07-01" })), 20);
  assert.equal(oneNightSurchargePercent([p], stay({ checkIn: "2027-08-31" })), 20);
  assert.equal(oneNightSurchargePercent([p], stay({ checkIn: "2027-06-30" })), 0);
  assert.equal(oneNightSurchargePercent([p], stay({ checkIn: "2027-09-01" })), 0);
  assert.equal(surchargeRuleApplies(rule({ starts_on: "2027-07-01", ends_on: null }), stay()), false);
  assert.equal(surchargeRuleApplies(rule({ starts_on: "junk", ends_on: "2027-08-31" }), stay()), false);
});

test("room categories: none = all; otherwise only the listed ones", () => {
  assert.equal(oneNightSurchargePercent([rule({ room_types: '["suite"]' })], stay()), 0);
  assert.equal(oneNightSurchargePercent([rule({ room_types: '["suite","double"]' })], stay()), 20);
  assert.equal(oneNightSurchargePercent([rule({ room_types: ["double"] })], stay()), 20);
  assert.deepEqual(surchargeRoomTypes("not json"), []);
  assert.deepEqual(surchargeRoomTypes('[" a ","a","",null]'), ["a"]);
});

test("two rules: the higher counts, they never add up", () => {
  assert.equal(oneNightSurchargePercent([rule({ percent: 20 }), rule({ percent: 30, room_types: '["double"]' })], stay()), 30);
  assert.equal(oneNightSurchargePercent([rule({ percent: 20 }), rule({ percent: 30, room_types: '["suite"]' })], stay()), 20);
});

test("a broken stored percentage never changes a price", () => {
  for (const bad of [0, -5, 101, 20.5, "x", null]) assert.equal(surchargePercent(bad), null, String(bad));
  assert.equal(oneNightSurchargePercent([rule({ percent: 500 })], stay()), 0);
});

test("money: rounded to the cent", () => {
  assert.equal(withSurcharge(10000, 20), 12000);
  assert.equal(withSurcharge(9999, 20), 11999);
  assert.equal(withSurcharge(12345, 0), 12345);
});
