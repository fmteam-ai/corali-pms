// T12 (Phase A go-live): room revenue, ADR, RevPAR and occupancy of the hotel report (app/pms/reports/page.tsx), on the
// real schema (PGlite) with a small known dataset: an out-of-order room, an inactive room, cancelled and no-show
// bookings, stays crossing both period edges, a folio-opened booking (D-01: nightly rates, not the folio total).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { ROOM_INVENTORY_SQL, SOLD_NIGHTS_BY_MONTH_SQL, reportPeriod, roomKpis } from "../lib/report-kpis.ts";

const o = "hotel-corali";

async function dataset() {
  const d = new PGlite();
  await d.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const room = (id: number, active: number, status: string, owner = o) => d.query(`INSERT INTO rooms(id,owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,$2,$3,'double',2,$4,10000,$5)`, [id, owner, `R${id}`, active, status]);
  await room(1, 1, "clean");
  await room(2, 1, "dirty");
  await room(3, 1, "out_of_order"); // out of order today: still in the inventory (a current status, not a dated block)
  await room(4, 0, "clean"); // inactive: never in the inventory
  await room(5, 1, "clean", "other-hotel");
  const booking = (id: number, roomId: number, checkIn: string, checkOut: string, status: string, total: number, owner = o) =>
    d.query(`INSERT INTO bookings(id,owner_id,reference,guest_name,guest_language,room_id,check_in,check_out,status,total_cents,balance_cents,adults,children,created_at,channel) VALUES($1,$2,$3,'G','el',$4,$5,$6,$7,$8,0,2,0,1,'direct')`, [id, owner, `CR-${id}`, roomId, checkIn, checkOut, status, total]);
  await booking(1, 1, "2027-07-03", "2027-07-06", "confirmed", 30000); // 3 nights inside, no folio → total_cents
  // Folio opened: 5 × €80 nightly rates, total_cents €500 includes a dinner → room revenue €400; 2 of its 5 nights inside.
  await booking(2, 2, "2027-06-28", "2027-07-03", "checked_out", 50000);
  for (const day of ["2027-06-28", "2027-06-29", "2027-06-30", "2027-07-01", "2027-07-02"]) await d.query(`INSERT INTO booking_nightly_rates(owner_id,booking_id,stay_date,amount_cents,original_cents,updated_at) VALUES($1,2,$2,8000,8000,1)`, [o, day]);
  await booking(3, 1, "2027-07-07", "2027-07-09", "cancelled", 20000); // excluded
  await booking(4, 2, "2027-07-05", "2027-07-06", "no_show", 9000); // excluded
  await booking(5, 2, "2027-07-09", "2027-07-13", "checked_in", 48000); // 4 nights × €120, 2 inside (09, 10)
  await booking(6, 3, "2027-07-08", "2027-07-09", "confirmed", 11000); // a night sold in the out-of-order room
  await booking(7, 4, "2027-07-10", "2027-07-10", "confirmed", 5000); // zero nights: never counted
  await booking(8, 5, "2027-07-02", "2027-07-04", "confirmed", 70000, "other-hotel");
  return d;
}

async function kpis(d: PGlite, from: string, to: string) {
  const p = reportPeriod({ from, to }, new Date("2027-07-15T10:00:00Z"));
  const inventory = await d.query<{ rooms: number }>(ROOM_INVENTORY_SQL, [o]);
  const nights = await d.query<{ report_month: Date; sold_nights: number; bookings: number; revenue_cents: string }>(SOLD_NIGHTS_BY_MONTH_SQL, [o, p.from, p.until]);
  return { p, rows: nights.rows, k: roomKpis(Number(inventory.rows[0].rooms), p.days, nights.rows) };
}

test("T12: available room-nights, sold nights, room revenue (D-01), occupancy, ADR, RevPAR on a known dataset", async () => {
  const d = await dataset();
  const before = JSON.stringify((await d.query(`SELECT * FROM bookings ORDER BY id`)).rows);
  const { p, rows, k } = await kpis(d, "2027-07-01", "2027-07-10");
  assert.deepEqual({ from: p.from, until: p.until, days: p.days, dateError: p.dateError }, { from: "2027-07-01", until: "2027-07-11", days: 10, dateError: false });
  // 3 active rooms (incl. the out-of-order one) × 10 nights; the inactive room and the other hotel's are not counted.
  assert.equal(k.available, 30);
  // 3 (booking 1) + 2 (booking 2, inside) + 2 (booking 5, inside) + 1 (booking 6); cancelled / no-show / 0-night: none.
  assert.equal(k.sold, 8);
  // €300 + 2 × €80 (nightly rates, not the €500 folio total) + 2 × €120 + €110 = €810.
  assert.equal(k.revenueCents, 81000);
  assert.equal(k.occupancyPercent.toFixed(1), "26.7");
  assert.equal(k.adrCents, 10125);
  assert.equal(k.revparCents, 2700);
  assert.equal(rows.length, 1);
  assert.equal(new Date(rows[0].report_month).toISOString().slice(0, 7), "2027-07");
  assert.equal(Number(rows[0].bookings), 4);
  assert.equal(JSON.stringify((await d.query(`SELECT * FROM bookings ORDER BY id`)).rows), before, "read-only");
});

test("T12: a period across a month edge splits the stay's nights by month; no rooms → 0, never NaN", async () => {
  const d = await dataset();
  const { p, rows, k } = await kpis(d, "2027-06-29", "2027-07-01");
  assert.equal(p.days, 3);
  assert.deepEqual(rows.map((r) => [new Date(r.report_month).toISOString().slice(0, 7), Number(r.sold_nights), Math.round(Number(r.revenue_cents))]), [["2027-06", 2, 16000], ["2027-07", 1, 8000]]);
  assert.deepEqual({ ...k, occupancyPercent: Number(k.occupancyPercent.toFixed(2)) }, { available: 9, sold: 3, revenueCents: 24000, occupancyPercent: 33.33, adrCents: 8000, revparCents: 24000 / 9 });
  assert.deepEqual(roomKpis(0, 10, []), { available: 0, sold: 0, revenueCents: 0, occupancyPercent: 0, adrCents: 0, revparCents: 0 });
  assert.deepEqual(roomKpis(3, 10, null), { available: 30, sold: 0, revenueCents: 0, occupancyPercent: 0, adrCents: 0, revparCents: 0 });
});

test("T12: report period defaults to the current month; invalid / too long periods are refused", () => {
  const today = new Date("2027-12-15T22:00:00Z");
  assert.deepEqual(reportPeriod({}, today), { from: "2027-12-01", to: "2028-01-01", until: "2028-01-02", days: 32, dateError: false, previousFrom: "2027-10-30" });
  assert.equal(reportPeriod({ from: "2027-07-10", to: "2027-07-09" }, today).dateError, true, "to before from");
  assert.equal(reportPeriod({ from: "2027-01-01", to: "2028-01-02" }, today).dateError, true, "367 days");
  assert.equal(reportPeriod({ from: "2027-01-01", to: "2028-01-01" }, today).days, 366, "366 days: allowed");
  assert.equal(reportPeriod({ from: "2027-02-30x", to: "nope" }, today).from, "2027-12-01", "malformed → default");
  assert.equal(reportPeriod({ from: "2027-07-01", to: "2027-07-10" }, today).previousFrom, "2027-06-21", "previous period of equal length");
});

test("T12 wiring: the report page uses the shared KPI function and SQL (no inline formulas)", () => {
  const page = readFileSync("app/pms/reports/page.tsx", "utf8");
  assert.match(page, /from "@\/lib\/report-kpis"/);
  assert.match(page, /db\(\)\.query\(ROOM_INVENTORY_SQL, \[user\.ownerId\]\)/);
  assert.match(page, /db\(\)\.query\(SOLD_NIGHTS_BY_MONTH_SQL, \[user\.ownerId, from, until\]\)/);
  assert.match(page, /roomKpis\(Number\(inventory\?\.rows\[0\]\?\.rooms \?\? 0\), days, nights\?\.rows\)/);
  assert.doesNotMatch(page, /sold \/ available|revenue \/ sold|revenue \/ available/);
});
