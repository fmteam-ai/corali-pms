// Commercial 2027 §6 — OTA Data Provider Adapter: nothing is shown unless the provider's rights are approved and each
// price is comparable and fresh; provider failure or timeout shows our price alone.
import assert from "node:assert/strict";
import test from "node:test";
import { compareWithOtas, comparableQuotes, directAdvantage, nullProvider, OUR_MAX_AGE_MS, type OtaQuery, type OtaQuote, type OtaRateProvider } from "../lib/ota-rate-provider-core.ts";

const now = Date.UTC(2026, 11, 6, 12);
const q: OtaQuery = { checkIn: "2027-07-10", checkOut: "2027-07-14", adults: 2, children: 0, childAges: [], currency: "EUR", roomType: "double", board: "breakfast", refundable: true };
const all = { dates: true, party: true, roomType: true, board: true, cancellation: true, taxesIncluded: true };
const echo = { checkIn: q.checkIn, checkOut: q.checkOut, adults: 2, children: 0, roomType: "double" };
const quote = (o: Partial<OtaQuote> = {}): OtaQuote => ({ ota: "booking.com", totalCents: 60000, currency: "EUR", status: "available", fetchedAt: now - 60_000, matched: all, query: echo, ...o });
const approved = { key: "vendor", rightsApprovedAt: 1, maxAgeMs: 24 * 3_600_000 };

test("null provider (today): nothing shown, no error", async () => {
  assert.deepEqual(await compareWithOtas(nullProvider, q, now), { shown: [], dropped: [], provider: "none", error: null });
});

test("a provider whose rights the owner has not approved is never asked", async () => {
  let asked = 0;
  const p: OtaRateProvider = { info: () => ({ ...approved, rightsApprovedAt: null }), quotes: async () => { asked++; return [quote()]; } };
  const c = await compareWithOtas(p, q, now);
  assert.equal(asked, 0); assert.equal(c.shown.length, 0); assert.equal(c.error, "RIGHTS_NOT_APPROVED");
});

test("only comparable, fresh, EUR, public, valid quotes are shown; each other one says why", () => {
  const c = comparableQuotes(approved, q, [
    quote(),
    quote({ ota: "expedia", fetchedAt: now - OUR_MAX_AGE_MS - 1 }),
    quote({ ota: "agoda", matched: { ...all, board: false } }),
    quote({ ota: "hotels.com", currency: "USD" }),
    quote({ ota: "trip", memberOnly: true }),
    quote({ ota: "x1", status: "sold_out" }),
    quote({ ota: "x2", totalCents: null }),
    quote({ ota: "x3", fetchedAt: now + 3_600_000 }),
    quote({ ota: "BOOKING.COM", totalCents: 1 }),
    quote({ ota: "cached", query: { ...echo, checkIn: "2027-07-11" } }),
    quote({ ota: "noecho", query: undefined as unknown as OtaQuote["query"] }),
    quote({ ota: "" }),
  ], now);
  assert.deepEqual(c.shown, [{ ota: "booking.com", totalCents: 60000, fetchedAt: now - 60_000 }]);
  assert.deepEqual(c.dropped.map((d) => `${d.ota}:${d.reason}`), ["expedia:stale", "agoda:not_comparable", "hotels.com:currency", "trip:member_only", "x1:status", "x2:invalid_amount", "x3:future_timestamp", "booking.com:duplicate", "cached:query_mismatch", "noecho:query_mismatch", ":no_ota"]);
});

test("the provider's own licensed max age applies when shorter than ours", () => {
  const c = comparableQuotes({ ...approved, maxAgeMs: 30_000 }, q, [quote()], now);
  assert.deepEqual(c.dropped.map((d) => d.reason), ["stale"]);
});

test("provider error or timeout: our price alone, error recorded", async () => {
  const failing: OtaRateProvider = { info: () => approved, quotes: async () => { throw new Error("HTTP 500"); } };
  assert.deepEqual(await compareWithOtas(failing, q, now), { shown: [], dropped: [], provider: "vendor", error: "HTTP 500" });
  let aborted = false;
  const slow: OtaRateProvider = { info: () => approved, quotes: (_q, signal) => new Promise((resolve) => { signal?.addEventListener("abort", () => { aborted = true; }); setTimeout(() => resolve([quote()]), 500); }) };
  const c = await compareWithOtas(slow, q, now, 20);
  assert.equal(c.error, "PROVIDER_TIMEOUT"); assert.equal(c.shown.length, 0); assert.equal(aborted, true);
});

test("direct advantage uses the cheapest shown quote; none when nothing is comparable", () => {
  const c = comparableQuotes(approved, q, [quote({ totalCents: 70000 }), quote({ ota: "expedia", totalCents: 65000 })], now);
  assert.deepEqual(directAdvantage(62000, c), { cheapestOta: "expedia", otaCents: 65000, savingCents: 3000, showSaving: true });
  assert.deepEqual(directAdvantage(70000, c)?.savingCents, -5000, "an OTA cheaper than us is reported, not hidden");
  assert.equal(directAdvantage(70000, c)?.showSaving, false, "…and never shown as a saving");
  assert.equal(directAdvantage(62000, comparableQuotes(approved, q, [], now)), null);
});
