// C0.5 (commercial 2027, D-01): reports count ROOM revenue from the per-night accommodation rates, not the folio's
// total charges (extras, POS to room, city tax). Read-only: no booking, folio or invoice is changed.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { roomRevenueSql } from "../lib/room-revenue-sql.ts";

const o = "hotel-corali";

test("room revenue: nightly rates when the folio exists, otherwise the booking's stay price; records untouched", async () => {
  const d = new PGlite();
  await d.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const booking = (id: number, total: number) => d.query(`INSERT INTO bookings(id,owner_id,reference,guest_name,guest_language,check_in,check_out,status,total_cents,balance_cents,adults,children,created_at,channel) VALUES($1,$2,$3,'G','el','2027-07-10','2027-07-12','confirmed',$4,0,2,0,1,'direct')`, [id, o, `CR-${id}`, total]);
  // Booking 1: folio opened; 2 nights × €100, then €80 dinner and €8 city tax charged to the room → total_cents 28800.
  await booking(1, 28800);
  for (const day of ["2027-07-10", "2027-07-11"]) await d.query(`INSERT INTO booking_nightly_rates(owner_id,booking_id,stay_date,amount_cents,original_cents,updated_at) VALUES($1,1,$2,10000,10000,1)`, [o, day]);
  // Booking 2: folio never opened → the stay price from the booking engine.
  await booking(2, 15000);
  const before = JSON.stringify((await d.query(`SELECT * FROM bookings ORDER BY id`)).rows);
  const rows = (await d.query(`SELECT b.id,${roomRevenueSql("b")} AS room FROM bookings b ORDER BY b.id`)).rows as { id: number; room: string }[];
  assert.deepEqual(rows.map((r) => Number(r.room)), [20000, 15000]);
  assert.equal(JSON.stringify((await d.query(`SELECT * FROM bookings ORDER BY id`)).rows), before, "read-only");
});

test("every room-revenue report uses the shared definition (no report reads total_cents as room revenue)", () => {
  for (const file of ["app/pms/reports/page.tsx", "app/api/pms/reports/export/route.ts", "app/pms/reports/revenue/page.tsx"]) {
    const src = readFileSync(file, "utf8");
    assert.match(src, /roomRevenueSql\("b"\)/, file);
    assert.doesNotMatch(src, /\bb\.total_cents::numeric|SELECT [^`]*\bb\.total_cents,/, file);
  }
});
