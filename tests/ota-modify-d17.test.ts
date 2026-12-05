// D-17 / T13 (commercial 2027, Κύμα 0): an OTA modification keeps the folio (extras, taxes, payments), rewrites the
// nightly accommodation lines for the new stay, recomputes total/balance from the ledger and is audited.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { applyOtaStayChange, folioTotals, revisionNights } from "../scripts/ota-modify-core.mjs";
import { summarizeFolio } from "../lib/folio.ts";

const o = "hotel-corali";
type Row = Record<string, unknown>;

async function setup() {
  const d = new PGlite();
  await d.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const client = { query: async (sql: string, params: unknown[] = []) => { const r = await d.query(sql, params); return { rows: r.rows as Row[], rowCount: r.affectedRows || r.rows.length }; } };
  const booking = async (total: number, balance: number, checkIn: string, checkOut: string, initialized: boolean) => {
    const r = await d.query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,channel,status,total_cents,balance_cents,adults,children,created_at,external_channel,external_reservation_id,folio_initialized_at)
      VALUES($1,'BOO-1','Anna Rossi',$2,$3,'booking.com','confirmed',$4,$5,2,0,1,'booking.com','b-9',$6) RETURNING *`, [o, checkIn, checkOut, total, balance, initialized ? 1 : null]);
    return r.rows[0] as Row;
  };
  const night = (id: unknown, date: string, cents: number) => d.query(`INSERT INTO booking_nightly_rates(owner_id,booking_id,stay_date,amount_cents,original_cents,payer,updated_by,updated_at) VALUES($1,$2,$3,$4,$4,'guest','system',1)`, [o, id, date, cents]);
  const entry = (id: unknown, type: string, category: string, cents: number, method: string | null = null) => d.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,category,description,amount_cents,payer,actor_id,created_at,payment_method) VALUES($1,$2,$3,$4,'x',$5,'guest','u',1,$6)`, [o, id, type, category, cents, method]);
  const row = async (id: unknown) => (await d.query(`SELECT * FROM bookings WHERE id=$1`, [id])).rows[0] as Row;
  const nights = async (id: unknown) => (await d.query(`SELECT stay_date,amount_cents FROM booking_nightly_rates WHERE booking_id=$1 ORDER BY stay_date`, [id])).rows.map((r) => [String((r as Row).stay_date), Number((r as Row).amount_cents)]);
  const rev = (collect: "ota" | "property", id = "rev-2") => ({ revisionId: id, channel: "booking.com", paymentCollect: collect, guestName: "Anna Rossi", guestEmail: null, guestPhone: "", notes: "" });
  return { d, client, booking, night, entry, row, nights, rev };
}

test("T13: property-collect modification with extras and a partial payment keeps the ledger and rewrites the nights", async () => {
  const t = await setup();
  const b = await t.booking(33000, 23000, "2027-06-10", "2027-06-13", true);
  for (const day of ["2027-06-10", "2027-06-11", "2027-06-12"]) await t.night(b.id, day, 10000);
  await t.entry(b.id, "charge", "extra", 3000);          // minibar
  await t.entry(b.id, "payment", "other", -10000, "card"); // deposit
  // Guest extends to 4 nights at 110 €/night (Channex per-day amounts).
  const room = { totalCents: 44000, nights: { "2027-06-10": 11000, "2027-06-11": 11000, "2027-06-12": 11000, "2027-06-13": 11000 } };
  const r = await applyOtaStayChange(t.client, { owner: o, booking: b, room, rev: t.rev("property"), stay: { roomId: null, checkIn: "2027-06-10", checkOut: "2027-06-14", adults: 2, children: 0, roomType: "double" }, now: 5 });
  assert.equal(r.ledger, true);
  assert.deepEqual(await t.nights(b.id), [["2027-06-10", 11000], ["2027-06-11", 11000], ["2027-06-12", 11000], ["2027-06-13", 11000]]);
  const after = await t.row(b.id);
  // 440 room + 30 extra = 470 charged; 100 paid → 370 due. Before the fix: total 440, balance 330 (extra lost).
  assert.equal(Number(after.total_cents), 47000);
  assert.equal(Number(after.balance_cents), 37000);
  assert.equal(after.check_out, "2027-06-14");
  const entries = (await t.d.query(`SELECT entry_type,amount_cents FROM folio_entries WHERE booking_id=$1 ORDER BY id`, [b.id])).rows;
  assert.equal(entries.length, 2, "extras and payments untouched, nothing added for a property-collect change");
  const audit = (await t.d.query(`SELECT actor_id,action,before_json FROM reservation_audit WHERE booking_id=$1`, [b.id])).rows as Row[];
  assert.equal(audit.length, 1);
  assert.equal(audit[0].action, "ota_modify");
  assert.match(String(audit[0].before_json), /"revision":"rev-2"/);
});

test("T13: OTA-collect shortening refunds through the OTA, the guest still owes only their extras", async () => {
  const t = await setup();
  const b = await t.booking(32000, 2000, "2027-07-01", "2027-07-04", true);
  for (const day of ["2027-07-01", "2027-07-02", "2027-07-03"]) await t.night(b.id, day, 10000);
  await t.entry(b.id, "payment", "other", -30000, "ota");
  await t.entry(b.id, "charge", "extra", 2000);
  await applyOtaStayChange(t.client, { owner: o, booking: b, room: { totalCents: 20000, nights: null }, rev: t.rev("ota"), stay: { roomId: null, checkIn: "2027-07-01", checkOut: "2027-07-03", adults: 2, children: 0, roomType: "double" } });
  const after = await t.row(b.id);
  assert.equal(Number(after.total_cents), 22000);
  assert.equal(Number(after.balance_cents), 2000, "before the fix the balance was forced to 0 and the extra was lost");
  const refund = (await t.d.query(`SELECT amount_cents,payment_method FROM folio_entries WHERE booking_id=$1 AND entry_type='refund'`, [b.id])).rows as Row[];
  assert.deepEqual(refund.map((x) => [Number(x.amount_cents), x.payment_method]), [[10000, "ota"]]);
  // Extension paid via the OTA: a payment line, balance unchanged.
  const longer = await t.row(b.id);
  await applyOtaStayChange(t.client, { owner: o, booking: longer, room: { totalCents: 40000, nights: null }, rev: t.rev("ota", "rev-3"), stay: { roomId: null, checkIn: "2027-07-01", checkOut: "2027-07-05", adults: 2, children: 0, roomType: "double" } });
  const final = await t.row(b.id);
  assert.equal(Number(final.total_cents), 42000);
  assert.equal(Number(final.balance_cents), 2000);
});

test("T13: a booking with extras posted but no nightly lines is materialised from the old stay first (payment at booking kept)", async () => {
  const t = await setup();
  // Imported as property-collect 300, 100 paid at booking; an extra of 50 posted without opening the folio, so the
  // stored balance includes it (250) and the total is still the room price (same reading as ensureFolio).
  const b = await t.booking(30000, 25000, "2027-08-01", "2027-08-04", false);
  await t.entry(b.id, "charge", "extra", 5000);
  await applyOtaStayChange(t.client, { owner: o, booking: b, room: { totalCents: 30000, nights: null }, rev: t.rev("property"), stay: { roomId: null, checkIn: "2027-08-02", checkOut: "2027-08-05", adults: 2, children: 0, roomType: "double" } });
  const after = await t.row(b.id);
  assert.equal(Number(after.total_cents), 35000);
  assert.equal(Number(after.balance_cents), 25000, "300 + 50 − 100 paid");
  assert.ok(after.folio_initialized_at);
  assert.equal((await t.nights(b.id))[0][0], "2027-08-02");
});

test("T13: a booking that never used its folio keeps the simple update (total = room price)", async () => {
  const t = await setup();
  const b = await t.booking(30000, 30000, "2027-09-01", "2027-09-04", false);
  const r = await applyOtaStayChange(t.client, { owner: o, booking: b, room: { totalCents: 40000, nights: null }, rev: t.rev("property"), stay: { roomId: null, checkIn: "2027-09-01", checkOut: "2027-09-05", adults: 2, children: 0, roomType: "double" } });
  assert.equal(r.ledger, false);
  const after = await t.row(b.id);
  assert.deepEqual([Number(after.total_cents), Number(after.balance_cents)], [40000, 40000]);
  assert.deepEqual(await t.nights(b.id), []);
});

test("nightly split and totals match lib/folio.ts", () => {
  assert.deepEqual(revisionNights({ totalCents: 1001, nights: null }, "2027-01-01", "2027-01-04").map((n) => n.amount_cents), [334, 334, 333]);
  // Per-day amounts that miss a night are not trusted: even split instead.
  assert.deepEqual(revisionNights({ totalCents: 300, nights: { "2027-01-01": 50 } }, "2027-01-01", "2027-01-03").map((n) => n.amount_cents), [150, 150]);
  const nights = [{ stay_date: "a", amount_cents: 10000, payer: "guest" }, { stay_date: "b", amount_cents: 9000, payer: "company" }];
  const entries = [
    { entry_type: "charge", category: "extra", amount_cents: 1500, payer: "guest" }, { entry_type: "charge", category: "tax", amount_cents: 400, payer: "guest" },
    { entry_type: "discount", category: "other", amount_cents: -700, payer: "guest" }, { entry_type: "adjustment", category: "other", amount_cents: 200, payer: "guest" },
    { entry_type: "payment", category: "other", amount_cents: -5000, payer: "guest" }, { entry_type: "refund", category: "other", amount_cents: 1000, payer: "guest" },
  ];
  const s = summarizeFolio(nights, entries), f = folioTotals(nights, entries);
  assert.deepEqual([f.charges, f.balance], [s.charges, s.balance]);
});

// Independent review W0 #1 (HIGH): staff edits to nights were erased and the OTA "difference" was invented from them.
test("T13 / review #1: a comped night survives an OTA modification; no invented OTA payment; payer kept per date", async () => {
  const t = await setup();
  const b = await t.booking(25000, 0, "2027-08-01", "2027-08-04", true);
  for (const day of ["2027-08-01", "2027-08-02", "2027-08-03"]) await t.night(b.id, day, 10000);
  await t.d.query(`UPDATE booking_nightly_rates SET amount_cents=5000 WHERE booking_id=$1 AND stay_date='2027-08-02'`, [b.id]); // staff comp
  await t.d.query(`UPDATE booking_nightly_rates SET payer='company' WHERE booking_id=$1 AND stay_date='2027-08-03'`, [b.id]);
  await t.entry(b.id, "payment", "other", -30000, "ota");
  // Only the guest's phone changed: same dates, same €300.
  await applyOtaStayChange(t.client, { owner: o, booking: b, room: { totalCents: 30000, nights: null }, rev: t.rev("ota"), stay: { roomId: null, checkIn: "2027-08-01", checkOut: "2027-08-04", adults: 2, children: 0, roomType: "double" } });
  assert.deepEqual(await t.nights(b.id), [["2027-08-01", 10000], ["2027-08-02", 5000], ["2027-08-03", 10000]]);
  const ota = (await t.d.query(`SELECT entry_type,amount_cents FROM folio_entries WHERE booking_id=$1 AND payment_method='ota' ORDER BY id`, [b.id])).rows as Row[];
  assert.deepEqual(ota.map((x) => [x.entry_type, Number(x.amount_cents)]), [["payment", -30000]], "before: an extra −5000 'paid via booking.com' line");
  const payers = (await t.d.query(`SELECT stay_date,payer,original_cents FROM booking_nightly_rates WHERE booking_id=$1 ORDER BY stay_date`, [b.id])).rows as Row[];
  assert.deepEqual(payers.map((p) => [p.payer, Number(p.original_cents)]), [["guest", 10000], ["guest", 10000], ["company", 10000]]);
  // Extension by one night at €100 through the OTA: the OTA difference is exactly €100; the comp is still there.
  await applyOtaStayChange(t.client, { owner: o, booking: await t.row(b.id), room: { totalCents: 40000, nights: null }, rev: t.rev("ota", "rev-3"), stay: { roomId: null, checkIn: "2027-08-01", checkOut: "2027-08-05", adults: 2, children: 0, roomType: "double" } });
  assert.deepEqual(await t.nights(b.id), [["2027-08-01", 10000], ["2027-08-02", 5000], ["2027-08-03", 10000], ["2027-08-04", 10000]]);
  const ota2 = (await t.d.query(`SELECT amount_cents FROM folio_entries WHERE booking_id=$1 AND payment_method='ota' ORDER BY id`, [b.id])).rows as Row[];
  assert.deepEqual(ota2.map((x) => Number(x.amount_cents)), [-30000, -10000]);
});

// Red team W0 M3: per-day amounts must agree with the room total and be plausible.
test("revision per-day amounts are used only when they add up to the total and are plausible", () => {
  const nights = { "2027-01-01": 10000, "2027-01-02": 12000 };
  assert.deepEqual(revisionNights({ totalCents: 22000, nights }, "2027-01-01", "2027-01-03").map((n) => n.amount_cents), [10000, 12000]);
  assert.deepEqual(revisionNights({ totalCents: 22001, nights }, "2027-01-01", "2027-01-03").map((n) => n.amount_cents), [10000, 12000], "±1 cent per night rounding");
  assert.deepEqual(revisionNights({ totalCents: 30000, nights }, "2027-01-01", "2027-01-03").map((n) => n.amount_cents), [15000, 15000], "disagreeing days → even split of the total");
  assert.deepEqual(revisionNights({ totalCents: 0, nights }, "2027-01-01", "2027-01-03").map((n) => n.amount_cents), [10000, 12000], "no total: the days are the only source");
  assert.deepEqual(revisionNights({ totalCents: 20000, nights: { "2027-01-01": 9_000_000_00, "2027-01-02": 1 } }, "2027-01-01", "2027-01-03").map((n) => n.amount_cents), [10000, 10000]);
});

test("review W0-2 #6: an adjustment on nights that leave the stay is reported, not silently lost", async () => {
  const t = await setup();
  const b = await t.booking(20000, 0, "2027-09-01", "2027-09-03", true);
  for (const day of ["2027-09-01", "2027-09-02"]) await t.night(b.id, day, 10000);
  await t.d.query(`UPDATE booking_nightly_rates SET amount_cents=7000 WHERE booking_id=$1 AND stay_date='2027-09-02'`, [b.id]);
  const r = await applyOtaStayChange(t.client, { owner: o, booking: b, room: { totalCents: 20000, nights: null }, rev: t.rev("property"), stay: { roomId: null, checkIn: "2027-09-10", checkOut: "2027-09-12", adults: 2, children: 0, roomType: "double" } });
  assert.equal(r.droppedAdjustmentCents, -3000);
  assert.match(readFileSync("scripts/run-channel-sync.mjs", "utf8"), /if \(changed\.droppedAdjustmentCents\) await notify\(/);
});
