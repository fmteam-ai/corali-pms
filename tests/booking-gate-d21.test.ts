// D-21 / T27 (commercial 2027, Κύμα 0): the PMS booking engine takes no bookings while Reseliva also sells, unless shared
// availability is proven: both Channex read-backs recent, actually compared (MATCHED > 0) and fully reconciled.
// Red team W0: H1 (empty "ok" runs), L4 (NaN/future timestamps), L5 (non-production no longer opens), M1 (guest date
// change), M2 (stays beyond the read-back window).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { bookingGate, bookingMode, gateForStay, loadBookingGate, PROOF_MAX_AGE_MS } from "../lib/booking-gate-core.ts";
import { checkoutErrorKey } from "../lib/booking-errors-core.ts";

const now = 1_800_000_000_000;
const proof = (kind: string, o: { age?: number; status?: string; totals?: Record<string, unknown> } = {}) =>
  ({ kind, ran_at: now - (o.age ?? 60_000), status: o.status ?? "ok", totals_json: JSON.stringify(o.totals ?? { MATCHED: 61, MISMATCHED: 0, fullyReconciled: true }) });
const both = (a = {}, b = {}) => [proof("ota_readback", a), proof("ota_restrictions_readback", b)];
const auto = (latest: ReturnType<typeof proof>[]) => bookingGate({ mode: "auto", latest, now });

test("T27: modes; auto is closed without proof in every environment", () => {
  assert.equal(bookingMode(undefined), "auto");
  assert.equal(bookingMode("OPEN"), "open");
  assert.equal(bookingMode("yes"), "auto");
  assert.deepEqual(bookingGate({ mode: "closed", latest: both(), now }), { open: false, reason: "MODE_CLOSED" });
  assert.deepEqual(bookingGate({ mode: "open", latest: [], now }), { open: true, reason: "MODE_OPEN" });
  assert.deepEqual(auto([]), { open: false, reason: "NO_CHANNEL_PROOF" }, "today: Channex not connected → closed");
  assert.deepEqual(auto(both()), { open: true, reason: "SHARED_AVAILABILITY_PROVEN" });
});

test("T27 / red team H1, L4: only a real, recent, complete comparison is proof", () => {
  assert.equal(auto([proof("ota_readback")]).reason, "NO_CHANNEL_PROOF", "restrictions read-back also required");
  assert.equal(auto(both({}, { age: PROOF_MAX_AGE_MS + 1 })).reason, "CHANNEL_PROOF_STALE");
  assert.equal(auto(both({ status: "warn" })).reason, "CHANNEL_PROOF_FAILED");
  // H1: "ok" with every day NOT_CHECKED (pushes failing) is not proof.
  assert.equal(auto(both({ totals: { MATCHED: 0, NOT_CHECKED: 2, fullyReconciled: false } })).reason, "CHANNEL_PROOF_FAILED");
  // H1: nothing stored to compare (first run / after a mass delete) is not proof.
  assert.equal(auto(both({}, { totals: { MATCHED: 0, MISMATCHED: 0, NOT_RETURNED: 0, fullyReconciled: true } })).reason, "CHANNEL_PROOF_EMPTY");
  assert.equal(auto(both({ totals: {} })).reason, "CHANNEL_PROOF_FAILED", "old rows without totals");
  // L4: NaN and future timestamps are stale.
  assert.equal(auto([{ ...proof("ota_readback"), ran_at: "x" as unknown as number }, proof("ota_restrictions_readback")]).reason, "CHANNEL_PROOF_STALE");
  assert.equal(auto([{ ...proof("ota_readback"), ran_at: now + 3_600_000 }, proof("ota_restrictions_readback")]).reason, "CHANNEL_PROOF_STALE");
});

test("T27 / red team M2: a stay ending after the 400-day read-back window is not proven (365+ days are)", () => {
  const open = auto(both());
  assert.deepEqual(gateForStay(open, "2028-01-02", "2027-01-01"), open, "365 days ahead");
  assert.deepEqual(gateForStay(open, "2028-02-05", "2027-01-01"), open, "day 400");
  assert.deepEqual(gateForStay(open, "2028-02-06", "2027-01-01"), { open: false, reason: "BEYOND_PROOF_HORIZON" });
  assert.deepEqual(gateForStay({ open: true, reason: "MODE_OPEN" }, "2028-01-01", "2027-01-01"), { open: true, reason: "MODE_OPEN" }, "owner-approved open mode is not limited");
});

test("T27: loader reads the latest run per kind with its totals (an older OK does not hide a newer failure)", async () => {
  const d = new PGlite();
  await d.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const ins = (kind: string, at: number, status: string, totals = { MATCHED: 5, fullyReconciled: true }) => d.query(`INSERT INTO reconciliation_runs(owner_id,kind,ran_at,status,totals_json) VALUES('hotel-corali',$1,$2,$3,$4)`, [kind, at, status, JSON.stringify(totals)]);
  await ins("ota_readback", now - 120_000, "ok"); await ins("ota_readback", now - 60_000, "fail");
  await ins("ota_restrictions_readback", now - 60_000, "ok");
  const q = async (sql: string, params: unknown[]) => ({ rows: (await d.query(sql, params)).rows as Record<string, unknown>[] });
  assert.deepEqual(await loadBookingGate(q, "hotel-corali", "auto", now), { open: false, reason: "CHANNEL_PROOF_FAILED" });
  await ins("ota_readback", now - 1_000, "ok");
  assert.deepEqual(await loadBookingGate(q, "hotel-corali", "auto", now), { open: true, reason: "SHARED_AVAILABILITY_PROVEN" });
  assert.deepEqual(await loadBookingGate(q, "other-hotel", "auto", now), { open: false, reason: "NO_CHANNEL_PROOF" });
});

test("T27 wiring: checkout (before any hold), availability, guest date change and the forms", () => {
  const route = readFileSync("app/api/public/checkout/route.ts", "utf8");
  const gateAt = route.indexOf("loadBookingGate("), holdAt = route.indexOf("withTransaction(");
  assert.ok(gateAt > 0 && gateAt < holdAt, "gate runs before the booking session (room hold) is created");
  assert.match(route, /gateForStay\(await loadBookingGate\(/);
  assert.match(route, /error:"BOOKING_CLOSED"/);
  assert.match(readFileSync("app/api/public/availability/route.ts", "utf8"), /bookingOpen:gate\.open/);
  const gs = readFileSync("lib/guest-self-service.ts", "utf8");
  assert.match(gs, /gateForStay\(await loadBookingGate\([\s\S]*error: "BOOKING_CLOSED"/);
  assert.match(gs, /const within = checkIn >= String\(b\.check_in\) && checkOut <= String\(b\.check_out\);\s*if \(!within\)/, "review W0-2 #4: shortening is not gated");
  assert.match(readFileSync("app/api/public/manage-booking/change/route.ts", "utf8"), /"BOOKING_CLOSED"/);
  assert.match(readFileSync("app/book/booking-form.tsx", "utf8"), /disabled=\{loading\|\|data\?\.bookingOpen===false\}/);
  assert.match(readFileSync("lib/env.ts", "utf8"), /PUBLIC_BOOKING_MODE: z\.enum\(\["open", "closed", "auto"\]\)\.default\("auto"\)/);
  assert.deepEqual(checkoutErrorKey(423, "BOOKING_CLOSED"), { key: "bookingClosed", refresh: false });
});
