// Owner 27/12/2026: the reply assistant's booking facts said «free cancellation until N days» for every booking; a
// channel booking is cancelled / changed at the channel. Cancelled bookings owe nothing; the card fee is non-refundable.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loadModule } from "./helpers/route-harness.ts";

const base = { id: 1, reference: "CR-1", guest_name: "A B", guest_language: "en", check_in: "2027-07-10", check_out: "2027-07-12", status: "confirmed", total_cents: 30000, balance_cents: 10000, rate_policy: "flexible", cancellation_days: 7, refund_percent: null, adults: 2, children: 0, room_type: "Double", channel: "direct", external_channel: null, card_fee_cents: 0 };

test("bookingFacts: channel bookings → cancellation / changes at the channel, never the hotel's free-cancellation days", () => {
  const { bookingFacts } = loadModule("lib/guest-message-ai.ts");
  const direct = bookingFacts(base);
  assert.match(direct, /free cancellation until 7 days before arrival/);
  assert.match(direct, /balance due €100\.00/);
  for (const ota of [{ ...base, channel: "Booking.com" }, { ...base, channel: "vrbo", external_channel: "vrbo" }]) {
    const f = bookingFacts(ota);
    assert.doesNotMatch(f, /free cancellation/, "before: «free cancellation until 7 days» for a channel booking");
    assert.match(f, /cancellation and changes of dates are made at the booking channel/);
  }
  assert.match(bookingFacts({ ...base, card_fee_cents: 31, balance_cents: 0 }), /the card processing fee €0\.31 is non-refundable/);
  // a deposit (€200 of €300 paid) keeps only its share of the fee, as the refund itself does (keptCardFee)
  assert.match(bookingFacts({ ...base, card_fee_cents: 31 }), /the card processing fee €0\.21 is non-refundable/);
  assert.match(bookingFacts({ ...base, status: "cancelled", balance_cents: 12231 }), /nothing owed \(booking cancelled\)/);
  assert.match(readFileSync("lib/guest-message-ai.ts", "utf8"), /b\.channel,b\.external_channel,\$\{cardFeeSql\("b\.owner_id", "b\.id"\)\} AS card_fee_cents/);
});
