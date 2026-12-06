// Directive 2027 §3: commercial sales at least 365 days ahead. The read-back proof window (both read-backs) and the D-21
// gate share one horizon (400 days), read in contiguous windows, and the channel push reaches further (500 days).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { READBACK_HORIZON_DAYS, READBACK_WINDOW_DAYS, readbackWindows, PUSH_HORIZON_DAYS } from "../scripts/channel-core.mjs";
import { bookingGate, gateForStay, PROOF_HORIZON_DAYS } from "../lib/booking-gate-core.ts";

const plus = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

test("horizon: gate = read-back ≥ 365 days, push reaches further", () => {
  assert.equal(PROOF_HORIZON_DAYS, READBACK_HORIZON_DAYS);
  assert.ok(READBACK_HORIZON_DAYS >= 366, "a 365-day-ahead arrival with its checkout is covered");
  assert.ok(PUSH_HORIZON_DAYS >= READBACK_HORIZON_DAYS, "nothing is read back that was never pushed");
});

test("horizon: windows are contiguous, non-overlapping, and cover today … today+horizon exactly", () => {
  const w = readbackWindows("2027-01-01");
  assert.equal(w[0].from, "2027-01-01");
  assert.equal(w.at(-1)!.to, plus("2027-01-01", READBACK_HORIZON_DAYS));
  for (let i = 1; i < w.length; i++) assert.equal(w[i].from, plus(w[i - 1].to, 1));
  for (const x of w) assert.ok((Date.parse(x.to) - Date.parse(x.from)) / 86_400_000 < READBACK_WINDOW_DAYS);
  assert.deepEqual(readbackWindows("2027-01-01", 10, 4), [{ from: "2027-01-01", to: "2027-01-04" }, { from: "2027-01-05", to: "2027-01-08" }, { from: "2027-01-09", to: "2027-01-11" }]);
  assert.deepEqual(readbackWindows("2028-02-28", 2, 100), [{ from: "2028-02-28", to: "2028-03-01" }], "leap day");
});

test("horizon: a stay 365 days ahead passes a proven gate; the 60-day limit is gone", () => {
  const now = 1_800_000_000_000;
  const p = (kind: string) => ({ kind, ran_at: now - 1000, status: "ok", totals_json: { MATCHED: 9, fullyReconciled: true } });
  const gate = bookingGate({ mode: "auto", latest: [p("ota_readback"), p("ota_restrictions_readback")], now });
  assert.equal(gate.open, true);
  assert.equal(gateForStay(gate, plus("2027-06-01", 61), "2027-06-01").open, true);
  assert.equal(gateForStay(gate, plus("2027-06-01", 372), "2027-06-01").open, true, "arrive +365, 7 nights");
});

test("horizon wiring: both read-backs use the shared windows, no 60-day literal is left", () => {
  const s = readFileSync("scripts/run-channel-sync.mjs", "utf8");
  assert.equal((s.match(/for \(const w of readbackWindows\(rbFrom\)\)/g) ?? []).length, 2);
  assert.equal((s.match(/rbTo = addDays\(today, READBACK_HORIZON_DAYS\)/g) ?? []).length, 2);
  assert.doesNotMatch(s, /addDays\(today, 60\)/);
});
