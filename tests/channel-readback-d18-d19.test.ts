// D-18 / D-19 (commercial 2027, Κύμα 0 · T21, T22): Channex warnings on the restrictions/rates push are a failure, and
// restrictions/rates are read back every 15 minutes; a value Channex does not return is never counted as a match.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { channexWarnings, compareRestrictions, parseRemoteRestrictions, parseRestrictionKey, readbackDue, restrictionKey } from "../scripts/channel-core.mjs";

test("T21: Channex 200 with warnings is detected in every shape; the restrictions push checks them", () => {
  assert.equal(channexWarnings({ meta: { warnings: [{ date: "2027-06-01", warning: "rate below min" }] } }).length, 1);
  assert.equal(channexWarnings({ warnings: { x: 1 } }).length, 1);
  assert.deepEqual(channexWarnings({ data: [] }), []);
  assert.deepEqual(channexWarnings(undefined), []);
  const src = readFileSync("scripts/run-channel-sync.mjs", "utf8");
  const push = src.slice(src.indexOf(`"/restrictions", { method: "POST"`) - 200, src.indexOf(`"/restrictions", { method: "POST"`) + 600);
  assert.match(push, /channexWarnings\(ack\)/, "restrictions/rates push must check warnings (D-18)");
  assert.match(push, /throw Error\(`CHANNEX_WARNINGS/);
});

test("T22: read-back runs every 15 minutes", () => {
  assert.deepEqual([0, 5, 19, 20, 35, 50, 59].map(readbackDue), [false, true, false, true, true, true, false]);
});

test("T22: stored keys round-trip and are compared field by field", () => {
  const day = { date: "2027-06-01", min_stay_arrival: 2, min_stay_through: 1, stop_sell: false, closed_to_arrival: true, closed_to_departure: false, rate: "123.40" };
  const v = parseRestrictionKey(restrictionKey(day));
  assert.deepEqual(v, { min_stay_arrival: 2, min_stay_through: 1, stop_sell: false, closed_to_arrival: true, closed_to_departure: false, rate: "123.40" });
  const noRate = parseRestrictionKey(restrictionKey({ ...day, rate: undefined }));
  assert.equal("rate" in noRate!, false);
  assert.equal(parseRestrictionKey("bad"), null);

  const keyed = parseRemoteRestrictions({ data: { rp1: { "2027-06-01": { rate: "123.4", min_stay_arrival: 2, min_stay_through: 1, stop_sell: false, closed_to_arrival: true, closed_to_departure: false }, "2027-06-02": { rate: "99.00", min_stay_arrival: 2, min_stay_through: 1, stop_sell: false, closed_to_arrival: false, closed_to_departure: false } } } })!;
  const listed = parseRemoteRestrictions({ data: [{ attributes: { rate_plan_id: "rp1", date: "2027-06-01", rate: "123.40", min_stay_arrival: 2, min_stay_through: 1, stop_sell: false, closed_to_arrival: true, closed_to_departure: false } }] })!;
  assert.equal(parseRemoteRestrictions({ errors: {} }), null, "unknown shape → not compared");
  const expected = [
    { ratePlanId: "rp1", date: "2027-06-01", values: v! },
    { ratePlanId: "rp1", date: "2027-06-02", values: { ...v!, closed_to_arrival: false, rate: "110.00" } },
    { ratePlanId: "rp1", date: "2027-06-03", values: v! },
  ];
  const c = compareRestrictions(expected, keyed);
  assert.deepEqual(c.counts, { MATCHED: 1, MISMATCHED: 1, NOT_RETURNED: 1 });
  assert.deepEqual(c.mismatches[0].fields, [{ field: "rate", pms: "110.00", channex: "99.00" }]);
  assert.equal(c.fullyReconciled, false);
  assert.equal(compareRestrictions([expected[0]], listed).fullyReconciled, true);
  // A field the PMS sent but Channex did not return → not verified, not a match.
  const partial = parseRemoteRestrictions({ data: { rp1: { "2027-06-01": { min_stay_arrival: 2, min_stay_through: 1, stop_sell: false, closed_to_arrival: true, closed_to_departure: false } } } })!;
  assert.deepEqual(compareRestrictions([expected[0]], partial).counts, { MATCHED: 0, MISMATCHED: 0, NOT_RETURNED: 1 });
  assert.equal(compareRestrictions([], keyed).fullyReconciled, false, "nothing compared is not «full agreement»");
});
