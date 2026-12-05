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

// Red team W0 M4 / L7: malformed revisions are rejected (marked failed, reception notified), never imported.
test("red team M4/L7: revision validation", async () => {
  const { normalizeRevision: norm, revisionProblems } = await import("../scripts/channel-core.mjs");
  const rev = (room: Record<string, unknown>, extra: Record<string, unknown> = {}) => norm({ id: "r-1", attributes: { status: "new", ota_name: "BookingCom", amount: "300.00", rooms: [{ room_type_id: "x", checkin_date: "2027-06-01", checkout_date: "2027-06-04", amount: "300.00", occupancy: { adults: 2, children: 0 }, ...room }], ...extra } }, { x: "double" });
  assert.deepEqual(revisionProblems(rev({})), []);
  assert.deepEqual(revisionProblems(rev({ checkout_date: "2027-06-01" })), ["ROOM_1_CHECKOUT_NOT_AFTER_CHECKIN"]);
  assert.deepEqual(revisionProblems(rev({ checkin_date: "2027-02-30" })), ["ROOM_1_INVALID_DATES"]);
  assert.deepEqual(revisionProblems(rev({ checkout_date: "2027-09-01" })), [], "review W0-2 #2: a 92-night stay is a real booking");
  assert.deepEqual(revisionProblems(rev({ checkout_date: "2028-06-04" })), ["ROOM_1_TOO_MANY_NIGHTS"]);
  assert.deepEqual(revisionProblems(rev({ amount: "60000" }, { currency: "HUF" })), [], "amount cap is for EUR only");
  assert.deepEqual(revisionProblems(rev({ amount: "99999999" })), ["ROOM_1_AMOUNT_TOO_HIGH"]);
  assert.deepEqual(revisionProblems(rev({ amount: "-5" })), ["ROOM_1_INVALID_AMOUNT"]);
  assert.deepEqual(revisionProblems(rev({ amount: "abc" })), ["ROOM_1_INVALID_AMOUNT"]);
  const noId = norm({ attributes: { status: "cancelled", rooms: [] } }, {});
  assert.equal(noId.revisionId, "", "no longer the string 'undefined'");
  assert.deepEqual(revisionProblems(noId), ["MISSING_REVISION_ID"]);
  const sync = readFileSync("scripts/run-channel-sync.mjs", "utf8");
  assert.match(sync, /const problems = revisionProblems\(rev\);\s*if \(problems\.length\) throw new Error/);
});

test("red team L3: typed restriction comparison", async () => {
  const { sameField } = await import("../scripts/channel-core.mjs");
  assert.equal(sameField("rate", 120, "120.00"), true);
  assert.equal(sameField("rate", 120, ""), false);
  assert.equal(sameField("min_stay_arrival", 0, ""), false, "empty string is not 0");
  assert.equal(sameField("min_stay_arrival", 2, "2"), true);
  assert.equal(sameField("stop_sell", false, "yes"), false);
  assert.equal(sameField("stop_sell", false, 0), true);
  assert.equal(sameField("stop_sell", true, "true"), true);
});

test("review #2/#5, red team L2: one refused rate plan does not stop the others or the read-backs; just-sent days are not read back; empty answers delete nothing", () => {
  const sync = readFileSync("scripts/run-channel-sync.mjs", "utf8");
  assert.match(sync, /restrictionErrors\.push\([\s\S]{0,200}continue;/);
  assert.ok(sync.indexOf("if (restrictionErrors.length) throw") > sync.indexOf('"ota_restrictions_readback", { ranAt, issues'), "run fails only after both read-backs");
  assert.match(sync, /stored\.filter\(\(r\) => !justSent\.has\(`\$\{r\.rate_plan_id\}\|\$\{r\.date\}`\)\)/);
  assert.match(sync, /if \(expected\.length && !Object\.keys\(remote\)\.length\) throw/);
});

test("review W0-2 #1/#3: a failing restrictions push closes the proof at once; an all-just-sent run keeps the previous proof", () => {
  const sync = readFileSync("scripts/run-channel-sync.mjs", "utf8");
  assert.match(sync, /if \(plans\.length && restrictionErrors\.length\) \{\s*await saveReconciliation\(pool, owner, "ota_restrictions_readback", \{ ranAt: Date\.now\(\), error:/);
  assert.match(sync, /if \(stored\.length && !comparable\.length\) throw Object\.assign\(Error\("SKIP_ALL_JUST_SENT"\), \{ skip: true \}\)/);
  assert.match(sync, /if \(e\?\.skip\) console\.log/);
  assert.match(sync, /const logId = rev\.revisionId \|\| `no-id:/);
});
