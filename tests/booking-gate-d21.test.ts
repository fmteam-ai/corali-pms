// D-21 / T27 (commercial 2027, Κύμα 0): the PMS booking engine takes no production bookings while Reseliva also sells,
// unless shared availability is proven (recent, fully matching Channex read-backs).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { bookingGate, bookingMode, loadBookingGate, PROOF_MAX_AGE_MS } from "../lib/booking-gate-core.ts";
import { checkoutErrorKey } from "../lib/booking-errors-core.ts";

const now = 1_800_000_000_000;
const ok = (kind: string, age = 60_000, status = "ok") => ({ kind, ran_at: now - age, status });

test("T27: modes and proof rules", () => {
  assert.equal(bookingMode(undefined), "auto");
  assert.equal(bookingMode("OPEN"), "open");
  assert.equal(bookingMode("yes"), "auto");
  assert.deepEqual(bookingGate({ mode: "closed", production: false, latest: [], now }), { open: false, reason: "MODE_CLOSED" });
  assert.deepEqual(bookingGate({ mode: "open", production: true, latest: [], now }), { open: true, reason: "MODE_OPEN" });
  assert.deepEqual(bookingGate({ mode: "auto", production: false, latest: [], now }), { open: true, reason: "NOT_PRODUCTION" });
  assert.deepEqual(bookingGate({ mode: "auto", production: true, latest: [], now }), { open: false, reason: "NO_CHANNEL_PROOF" }, "today: Channex not connected → closed");
  assert.equal(bookingGate({ mode: "auto", production: true, latest: [ok("ota_readback")], now }).reason, "NO_CHANNEL_PROOF", "restrictions read-back also required");
  assert.equal(bookingGate({ mode: "auto", production: true, latest: [ok("ota_readback"), ok("ota_restrictions_readback", PROOF_MAX_AGE_MS + 1)], now }).reason, "CHANNEL_PROOF_STALE");
  assert.equal(bookingGate({ mode: "auto", production: true, latest: [ok("ota_readback", 1, "warn"), ok("ota_restrictions_readback")], now }).reason, "CHANNEL_PROOF_FAILED", "NOT_RETURNED (warn) is not proof");
  assert.deepEqual(bookingGate({ mode: "auto", production: true, latest: [ok("ota_readback"), ok("ota_restrictions_readback")], now }), { open: true, reason: "SHARED_AVAILABILITY_PROVEN" });
});

test("T27: loader reads the latest run per kind (an older OK does not hide a newer failure)", async () => {
  const d = new PGlite();
  await d.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const ins = (kind: string, at: number, status: string) => d.query(`INSERT INTO reconciliation_runs(owner_id,kind,ran_at,status) VALUES('hotel-corali',$1,$2,$3)`, [kind, at, status]);
  await ins("ota_readback", now - 120_000, "ok"); await ins("ota_readback", now - 60_000, "fail");
  await ins("ota_restrictions_readback", now - 60_000, "ok");
  const q = async (sql: string, params: unknown[]) => ({ rows: (await d.query(sql, params)).rows as Record<string, unknown>[] });
  assert.deepEqual(await loadBookingGate(q, "hotel-corali", "auto", true, now), { open: false, reason: "CHANNEL_PROOF_FAILED" });
  await ins("ota_readback", now - 1_000, "ok");
  assert.deepEqual(await loadBookingGate(q, "hotel-corali", "auto", true, now), { open: true, reason: "SHARED_AVAILABILITY_PROVEN" });
  assert.deepEqual(await loadBookingGate(q, "other-hotel", "auto", true, now), { open: false, reason: "NO_CHANNEL_PROOF" });
});

test("T27 wiring: checkout refuses before any hold, availability tells the form, the form disables payment", () => {
  const route = readFileSync("app/api/public/checkout/route.ts", "utf8");
  const gateAt = route.indexOf("loadBookingGate("), holdAt = route.indexOf("withTransaction(");
  assert.ok(gateAt > 0 && gateAt < holdAt, "gate runs before the booking session (room hold) is created");
  assert.match(route, /error:"BOOKING_CLOSED"/);
  assert.match(readFileSync("app/api/public/availability/route.ts", "utf8"), /bookingOpen:gate\.open/);
  assert.match(readFileSync("app/book/booking-form.tsx", "utf8"), /disabled=\{loading\|\|data\?\.bookingOpen===false\}/);
  assert.match(readFileSync("lib/env.ts", "utf8"), /PUBLIC_BOOKING_MODE: z\.enum\(\["open", "closed", "auto"\]\)\.default\("auto"\)/);
  assert.deepEqual(checkoutErrorKey(423, "BOOKING_CLOSED"), { key: "bookingClosed", refresh: false });
});
