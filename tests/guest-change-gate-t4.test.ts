// Phase A go-live: the guest date change (POST /api/public/manage-booking/change, the real route handler and
// lib/guest-self-service.ts with the REAL booking gate) on the real schema (PGlite): refused with the right code when the
// booking engine is closed (D-21), when a night is in a closed period, for a channel (OTA) booking; quoted when open.
/* eslint-disable @typescript-eslint/no-explicit-any -- dynamic modules loaded from source for PGlite tests */
import assert from "node:assert/strict";
import test from "node:test";
import { availabilityModule, changeRoute, manageToken, o, postJson, selfServiceModule, setup } from "./helpers/booking-modules.ts";

const IN = "2027-07-10", OUT = "2027-07-12", URL_ = "https://booking.example/api/public/manage-booking/change";

async function scenario(booking: Record<string, unknown> = {}) {
  const t = await setup(2);
  const x = { channel: "direct", external_channel: null, ...booking };
  await t.database.query(`INSERT INTO bookings(id,owner_id,reference,guest_name,guest_email,guest_language,room_id,check_in,check_out,status,total_cents,balance_cents,adults,children,created_at,channel,external_channel,rate_policy,cancellation_days) VALUES(1,$1,'CR-1','G','g@example.com','el',1,$2,$3,'confirmed',19000,19000,2,0,1,$4,$5,'flexible',7)`, [o, IN, OUT, x.channel, x.external_channel]);
  const token = await manageToken(t.pool, 1);
  const availability = availabilityModule(t.pool);
  const call = async (mode: string, body: Record<string, unknown>) => {
    const r = await postJson(changeRoute(t.pool, selfServiceModule(t.pool, availability, { PUBLIC_BOOKING_MODE: mode })), URL_, { token, lang: "el", ...body });
    return { status: r.status as number, body: await r.json() as Record<string, any> };
  };
  return { t, token, call };
}

test("date change: engine closed (mode closed, or auto without channel proof) → 409 BOOKING_CLOSED for new nights; shortening is still quoted", async () => {
  const { call } = await scenario();
  for (const mode of ["closed", "auto"]) {
    const r = await call(mode, { checkIn: IN, checkOut: "2027-07-13" });
    assert.deepEqual([r.status, r.body], [409, { ok: false, error: "BOOKING_CLOSED" }], mode);
    const later = await call(mode, { checkIn: "2027-07-11", checkOut: "2027-07-13" });
    assert.deepEqual([later.status, later.body.error], [409, "BOOKING_CLOSED"], `${mode}: shifted`);
    const shorter = await call(mode, { checkIn: IN, checkOut: "2027-07-11" });
    assert.equal(shorter.status, 200, `${mode}: shortening sells no new night (review W0-2 #4)`);
    assert.equal(shorter.body.quote.nights, 1);
  }
  // Confirming is refused the same way (applyChange quotes again under the lock).
  const confirm = await call("closed", { checkIn: IN, checkOut: "2027-07-13", confirm: true, expectedTotalCents: 1 });
  assert.deepEqual([confirm.status, confirm.body], [409, { ok: false, error: "BOOKING_CLOSED" }]);
});

test("date change: a night in a closed period → 409 HOTEL_CLOSED with the hotel's message", async () => {
  const { t, call } = await scenario();
  await t.database.query(`INSERT INTO booking_restrictions(owner_id,name,starts_on,ends_on,minimum_stay,room_codes,rate_plan_keys,priority,active,stop_sell,kind,guest_message,created_at,updated_at) VALUES($1,'Κλείσιμο κρατήσεων','2027-07-12','2027-07-20',1,'[]','[]',0,1,1,'closed_period','Ανοίγουμε ξανά σύντομα',1,1)`, [o]);
  const r = await call("open", { checkIn: IN, checkOut: "2027-07-13" });
  assert.equal(r.status, 409);
  assert.equal(r.body.ok, false);
  assert.equal(r.body.error, "HOTEL_CLOSED");
  assert.match(String(r.body.notice), /Ανοίγουμε ξανά σύντομα/);
  // Nights before the closed period are still quoted.
  assert.equal((await call("open", { checkIn: "2027-07-09", checkOut: OUT })).status, 200);
});

test("date change: channel (OTA) bookings are changed only through the channel → 409 NOT_ALLOWED, whatever the engine", async () => {
  for (const booking of [{ channel: "Booking.com" }, { channel: "direct", external_channel: "expedia" }]) {
    const { call } = await scenario(booking);
    for (const mode of ["open", "closed"]) {
      const r = await call(mode, { checkIn: IN, checkOut: "2027-07-13" });
      assert.deepEqual([r.status, r.body], [409, { ok: false, error: "NOT_ALLOWED" }], `${JSON.stringify(booking)} ${mode}`);
    }
  }
});

test("date change: open → 200 with the quote; bad token 401, unconfirmed price 400, invalid dates 409", async () => {
  const { call } = await scenario();
  const r = await call("open", { checkIn: IN, checkOut: "2027-07-13" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.ok, true);
  assert.equal(r.body.quote.nights, 3);
  assert.equal(r.body.quote.roomId, 1, "keeps its own room");
  assert.ok(r.body.quote.roomCents > 0);
  assert.equal(r.body.quote.newTotalCents, 19000 + r.body.quote.differenceCents);
  assert.deepEqual(await call("open", { token: "x".repeat(40), checkIn: IN, checkOut: "2027-07-13" }), { status: 401, body: { ok: false, error: "INVALID_TOKEN" } });
  assert.deepEqual([(await call("open", { checkIn: IN, checkOut: "2027-07-13", confirm: true })).status], [400], "confirm needs the quoted total");
  assert.deepEqual(await call("open", { checkIn: IN, checkOut: IN }), { status: 409, body: { ok: false, error: "INVALID_DATES" } });
});
