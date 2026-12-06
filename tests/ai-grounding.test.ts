// Directive 2027 §5 — M-AICALL number grounding: each number-with-unit an AI text states must match a server fact on
// value, unit, period and context; the guest chat falls back to the built-in answer on any ungrounded € amount.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { eurFactsFromTrustedText, extractClaims, groundText, parseNumber, periodsIn, type Fact } from "../lib/ai-grounding-core.ts";

test("numbers: Greek and English formats, thousands vs decimals", () => {
  assert.equal(parseNumber("1.234,56"), 1234.56);
  assert.equal(parseNumber("1,234.56"), 1234.56);
  assert.equal(parseNumber("1.200"), 1200);
  assert.equal(parseNumber("12,50"), 12.5);
  assert.equal(parseNumber("480"), 480);
  assert.equal(parseNumber("x"), null);
});

test("claims: €, %, nights, rooms, guests in Greek and English, with the sentence's periods", () => {
  const c = extractClaims("Το Δίκλινο κοστίζει €480,00 για 4 νύχτες τον Ιούλιο. Discount 10%! Two rooms: 2 rooms for 3 adults, 95 ευρώ/night.", 2027);
  assert.deepEqual(c.map((x) => [x.unit, x.value]), [["EUR", 480], ["nights", 4], ["%", 10], ["rooms", 2], ["guests", 3], ["EUR", 95]]);
  assert.deepEqual(c[0].periods, [{ from: "2027-07-01", to: "2027-08-01" }]);
  assert.deepEqual(periodsIn("Από 2027-07-10 έως 2027-07-14", 2027).map((p) => p.from), ["2027-07-10", "2027-07-14"]);
});

const facts: Fact[] = [
  { value: 480, unit: "EUR", period: { from: "2027-07-10", to: "2027-07-14" }, context: ["δίκλινο", "double"], label: "double total" },
  { value: 4, unit: "nights", period: { from: "2027-07-10", to: "2027-07-14" } },
  { value: 15, unit: "%", context: ["booking.com"], label: "commission" },
];

test("grounded: value + unit + period + context all match", () => {
  const r = groundText("Το δίκλινο για 10–14 Ιουλίου (2027-07-10) κοστίζει €480 για 4 νύχτες.", facts, { requirePeriod: true, requireContext: true }, 2027);
  assert.equal(r.ok, true, JSON.stringify(r.findings.map((f) => [f.claim.text, f.reason])));
});

test("ungrounded: wrong value, wrong unit, wrong period, missing period, wrong context — each named", () => {
  const reasons = (t: string, opt = { requirePeriod: true, requireContext: true }) => groundText(t, facts, opt, 2027).findings.map((f) => f.reason);
  assert.deepEqual(reasons("Το δίκλινο κοστίζει €450 τον Ιούλιο."), ["value"]);
  assert.deepEqual(reasons("Το δίκλινο: 480 νύχτες τον Ιούλιο."), ["value"], "480 is a price, not nights");
  assert.deepEqual(reasons("Το δίκλινο κοστίζει €480 τον Αύγουστο."), ["period"]);
  assert.deepEqual(reasons("Το δίκλινο κοστίζει €480."), ["period_missing"]);
  assert.deepEqual(reasons("Η σουίτα κοστίζει €480 τον Ιούλιο."), ["context"]);
  assert.deepEqual(reasons("Η προμήθεια της Expedia είναι 15%."), ["context"], "15 % belongs to Booking.com");
  assert.equal(groundText("Η προμήθεια της Booking.com είναι 15%.", facts, { requireContext: true }).ok, true);
  assert.equal(groundText("Το δίκλινο κοστίζει €480.", facts, { requirePeriod: true, defaultPeriod: { from: "2027-07-10", to: "2027-07-14" } }).ok, true, "chat: the conversation's dates are the default period");
  assert.equal(groundText("Καλώς ήρθατε! Το check-in είναι στις 13:00.", facts).ok, true, "no numeric claims, nothing to ground");
});

test("chat facts: amounts in the server text and total ÷ nights; anything else is ungrounded", () => {
  const server = "SERVER-COMPUTED AVAILABILITY for 2027-07-10 to 2027-07-14 (4 nights): Double: 2 available; Flexible total €480.00; Non-refundable total €432.00\nBreakfast €12.50 per person.";
  const f = eurFactsFromTrustedText(server, 4);
  const ok = (t: string) => groundText(t, f).findings.filter((x) => x.claim.unit === "EUR").every((x) => x.reason === "ok");
  assert.equal(ok("Flexible: €480 total, i.e. €120 per night; breakfast 12,50 €."), true);
  assert.equal(ok("Non-refundable €432 (€108/night)."), true);
  assert.equal(ok("A special price of €399 for you!"), false);
});

test("wiring: the guest assistant grounds every € in the AI reply and falls back to the built-in answer", () => {
  const src = readFileSync("lib/guest-assistant.ts", "utf8");
  assert.match(src, /eurFactsFromTrustedText\(`\$\{searchContext\}\\n\$\{await assistantSystem\(ownerId, lang\)\}`, nights\)/);
  assert.match(src, /if \(!check\.ok\) \{[\s\S]{0,300}return faq\(\);/);
});

test("review §8-12: «per night» prices without a currency sign and the first number of a range are checked too", () => {
  const u = (t: string) => extractClaims(t, 2027).map((c) => [c.unit, c.value]);
  assert.deepEqual(u("Η τιμή είναι 120 τη βραδιά."), [["EUR", 120]]);
  assert.deepEqual(u("Price 95 per night"), [["EUR", 95]]);
  assert.deepEqual(u("Rooms from 120-150€ in July."), [["EUR", 120], ["EUR", 150]]);
  assert.deepEqual(u("We have 3 nights left."), [["nights", 3]], "a count of nights is not a price");
});
