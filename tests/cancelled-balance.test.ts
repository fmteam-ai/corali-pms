// Owner 27/12/2026: after a full Stripe refund the folio of a CANCELLED booking showed «Υπόλοιπο 122,31 €» in red
// (charges 122,31, payments 122,31, refunds 122,31). A cancelled (or no-show) booking owes nothing: «0 € · ακυρωμένη
// κράτηση, δεν οφείλεται», not red; the movements stay. The same everywhere a balance is shown or used.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { owedBalance, summarizeFolio } from "../lib/folio.ts";
import { breakdownRows, loadBookingBreakdown } from "../scripts/booking-breakdown-core.mjs";
import { composeHotelAlert } from "../scripts/hotel-alert-core.mjs";
import { pmsT } from "../lib/pms-i18n.ts";
import { freshDb, harness, loadModule, OWNER as o } from "./helpers/route-harness.ts";

test("owedBalance: cancelled / no-show with a positive folio balance → 0, waived; a credit or a live booking unchanged", () => {
  const s = summarizeFolio([{ stay_date: "2026-12-20", amount_cents: 12231, payer: "guest" }], [
    { entry_type: "payment", amount_cents: -12231, payer: "guest" },
    { entry_type: "refund", amount_cents: 12231, payer: "guest" },
  ]);
  assert.equal(s.balance, 12231, "the folio itself is unchanged (movements stay)");
  assert.deepEqual(owedBalance("cancelled", s.balance), { cents: 0, waived: true });
  assert.deepEqual(owedBalance("no_show", s.byPayer.guest.balance), { cents: 0, waived: true });
  assert.deepEqual(owedBalance("confirmed", s.balance), { cents: 12231, waived: false });
  assert.deepEqual(owedBalance("cancelled", -5000), { cents: -5000, waived: false }, "money still to give back stays visible");
  assert.equal(pmsT("el")("folio.notOwed", { amount: "0,00 €" }), "0,00 € · ακυρωμένη κράτηση, δεν οφείλεται");
  assert.equal(pmsT("en")("folio.notOwed", { amount: "€0.00" }), "€0.00 · cancelled booking, not owed");
});

test("PMS pages: folio summary, per-payer table, reservation «Υπόλοιπο», tape-chart menu and Stripe panel use owedBalance", () => {
  const folio = readFileSync("app/pms/reservations/[id]/folio-panel.tsx", "utf8");
  assert.match(folio, /owed\.waived\s*\? <div className="settled" data-not-owed="1">/);
  assert.match(folio, /owedBalance\(status, s\.byPayer\[p\]\.balance\)\.waived \? <td className="credit" data-not-owed="1">/);
  const page = readFileSync("app/pms/reservations/[id]/page.tsx", "utf8");
  assert.match(page, /status=\{String\(b\.status\)\}/);
  assert.match(page, /owedBalance\(b\.status, Number\(b\.balance_cents\)\)\.waived \? t\(/);
  assert.match(readFileSync("app/pms/rooms/grid.tsx", "utf8"), /balance: euro\(owedBalance\(menu\.status, Number\(menu\.balance_cents\)\)\.cents\)/);
  assert.match(readFileSync("app/api/pms/reservations/[id]/stripe/route.ts", "utf8"), /balanceCents: owedBalance\(String\(b\.status\), Number\(b\.balance_cents\)\)\.cents/);
  const manage = readFileSync("app/manage-booking/manage-booking.tsx", "utf8");
  assert.match(manage, /money\(\["cancelled","no_show"\]\.includes\(b\.status\)\?0:b\.balance_cents\)/);
});

async function seedCancelled(q: (s: string, p?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>, status = "cancelled") {
  const id = Number((await q(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,total_cents,balance_cents,created_at,folio_initialized_at) VALUES($1,'CX','A B','2027-01-10','2027-01-11',$2,12231,12231,1,1) RETURNING id`, [o, status])).rows[0].id);
  await q(`INSERT INTO booking_nightly_rates(owner_id,booking_id,stay_date,amount_cents,original_cents,payer,updated_at) VALUES($1,$2,'2027-01-10',12200,12200,'guest',1)`, [o, id]);
  await q(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,category,description,amount_cents,payer,payment_method,actor_id,created_at) VALUES($1,$2,'charge','fee','Χρέωση επεξεργασίας κάρτας / Card processing fee',31,'guest',NULL,'t',1),($1,$2,'payment','other','Stripe',-12231,'guest','stripe','t',2),($1,$2,'refund','other','Stripe refund',12231,'guest','stripe','t',3)`, [o, id]);
  return id;
}

test("«Η κράτησή μου»: price breakdown and «Πληρωμή υπολοίπου» show no balance on a cancelled booking", async () => {
  const db = await freshDb();
  const id = await seedCancelled(db.query);
  const b = await loadBookingBreakdown((t: string, v?: unknown[]) => db.query(t, v), o, [id], "en");
  assert.equal(b?.balanceCents, 0, "before: 122,31 € shown as balance");
  assert.equal(breakdownRows(b, "en").some((r: { key: string }) => r.key === "balance"), false);
  harness.db = db;
  const { guestBalanceState } = loadModule("lib/guest-balance-payment.ts");
  const st = await guestBalanceState({ query: db.query }, o, id, "2027-01-01");
  assert.equal(st.balanceCents, 0, "before: 122,31 € with canPay false — the page showed «payment in progress»");
  assert.equal(st.canPay, false);
  await db.query(`UPDATE bookings SET status='confirmed' WHERE id=$1`, [id]);
  const live = await loadBookingBreakdown((t: string, v?: unknown[]) => db.query(t, v), o, [id], "en");
  assert.equal(live?.balanceCents, 12231, "a live booking still shows its balance");
});

test("hotel alert of a cancellation: never «υπόλοιπο X» as a debt", () => {
  const row = { event: "booking_cancelled", source: "desk", actor_label: "Maria", booking_id: 7, details_json: JSON.stringify({ snapshot: { reference: "CX", guest: "A B", checkIn: "2027-01-10", checkOut: "2027-01-11", status: "cancelled", totalCents: 40000, balanceCents: 20000 } }) };
  const a = composeHotelAlert(row);
  const text = JSON.stringify(a);
  assert.doesNotMatch(text, /υπόλοιπο 200/);
  assert.match(text, /ακυρωμένη κράτηση, δεν οφείλεται/);
});
