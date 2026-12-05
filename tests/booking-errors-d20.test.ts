// D-20 (commercial 2027, Κύμα 0): specific checkout error messages in 6 languages; a taken room refreshes the search.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { CHECKOUT_ERROR_TEXT, checkoutErrorKey, checkoutErrorText } from "../lib/booking-errors-core.ts";

test("D-20: each checkout refusal maps to its own message", () => {
  assert.deepEqual(checkoutErrorKey(409, "ROOM_UNAVAILABLE"), { key: "roomTaken", refresh: true });
  assert.deepEqual(checkoutErrorKey(429, "TOO_MANY"), { key: "tooManyAttempts", refresh: false });
  assert.deepEqual(checkoutErrorKey(503, "PAYMENT_NOT_CONFIGURED"), { key: "paymentUnavailable", refresh: false });
  assert.deepEqual(checkoutErrorKey(400, "INVALID_INPUT"), { key: "checkInvalid", refresh: false });
  assert.deepEqual(checkoutErrorKey(500, "CHECKOUT_FAILED"), { key: "checkoutError", refresh: false });
  assert.equal(checkoutErrorText("de", "checkoutError", "generic"), "generic");
  assert.match(checkoutErrorText("el", "roomTaken", "g"), /μόλις κρατήθηκε/);
  assert.match(checkoutErrorText("xx", "tooManyAttempts", "g"), /Too many attempts/);
});

test("D-20: every message exists in all 6 booking languages", () => {
  const langs = Object.keys(CHECKOUT_ERROR_TEXT).sort();
  assert.deepEqual(langs, ["de", "el", "en", "es", "fr", "it"]);
  for (const l of langs) for (const k of ["roomTaken", "tooManyAttempts", "paymentUnavailable", "checkInvalid"] as const) assert.ok(CHECKOUT_ERROR_TEXT[l as "en"][k].length > 20, `${l}.${k}`);
});

test("D-20 wiring: the form uses the mapping and re-runs the search; the route returns the codes", () => {
  const form = readFileSync("app/book/booking-form.tsx", "utf8");
  assert.match(form, /const e=checkoutErrorKey\(r\.status,j\.error\);if\(e\.refresh\)await search\(couponCode\)/);
  const route = readFileSync("app/api/public/checkout/route.ts", "utf8");
  for (const code of ["ROOM_UNAVAILABLE", "TOO_MANY", "PAYMENT_NOT_CONFIGURED", "INVALID_INPUT"]) assert.ok(route.includes(`"${code}"`), code);
});
