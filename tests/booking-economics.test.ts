// Commercial 2027 §7: Booking Economics Engine — net contribution per booking, cost basis (configured / assumed /
// unknown), cancellations kept apart, pass-through taxes not revenue, 2025–2026 baseline, read-only loader on the schema.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { baseline, bookingEconomics, groupTotals, loadEconomics, rateFor, totalsOf, yoy, type EconomicsInput } from "../lib/booking-economics-core.ts";

const base: EconomicsInput = { id: 1, reference: "R1", channel: "direct", status: "confirmed", checkIn: "2026-07-01", checkOut: "2026-07-05", roomRevenueCents: 40000, extrasCents: 3000, adjustmentsCents: 0, discountsCents: 1000, passThroughCents: 800, cardPaidCents: 20000, paidCents: 20000, refundedCents: 0 };

test("economics: direct booking — card fee on card payments only, pass-through tax is not revenue", () => {
  const e = bookingEconomics(base, {});
  assert.equal(e.nights, 4);
  assert.equal(e.otherRevenueCents, 2000);
  assert.equal(e.grossRevenueCents, 42000, "room 400 + extras 30 − discount 10; city tax excluded");
  assert.equal(e.commissionCents, 0); assert.equal(e.commissionBasis, "none");
  assert.equal(e.paymentFeeCents, 300, "1.5% of 200 € card, assumed");
  assert.deepEqual(e.flags, ["CARD_FEE_ASSUMED"]);
  assert.equal(e.contributionCents, 41700);
  assert.equal(e.netAdrCents, 10000);
});

test("economics: OTA commission on room revenue only; configured rate beats the assumed one", () => {
  const ota = { ...base, channel: "booking.com", cardPaidCents: 0 };
  const a = bookingEconomics(ota, {});
  assert.equal(a.commissionCents, 6000); assert.equal(a.commissionBasis, "assumed"); assert.ok(a.flags.includes("COMMISSION_ASSUMED"));
  const c = bookingEconomics(ota, { "booking.com": { commissionPercent: 17, paymentFeePercent: 0 } });
  assert.equal(c.commissionCents, 6800); assert.equal(c.commissionBasis, "configured"); assert.deepEqual(c.flags, []);
  assert.equal(c.contributionCents, 42000 - 6800);
  assert.equal(c.costPercent, 16.2);
});

test("economics: unknown channel is flagged, never silently «free»", () => {
  const e = bookingEconomics({ ...base, channel: "hostelworld" }, {});
  assert.equal(e.commissionBasis, "unknown");
  assert.ok(e.flags.includes("COMMISSION_UNKNOWN") && e.flags.includes("CARD_FEE_UNKNOWN"));
  assert.equal(rateFor("PHONE", {}).commission, "none");
});

test("economics: cancellations count only the cash retained and stay out of ADR/room nights", () => {
  const e = bookingEconomics({ ...base, status: "cancelled", paidCents: 12000, refundedCents: 2000 }, {});
  assert.equal(e.counted, false); assert.equal(e.grossRevenueCents, 10000); assert.equal(e.commissionCents, 0); assert.equal(e.netAdrCents, 0);
  const t = totalsOf([bookingEconomics(base, {}), e]);
  assert.equal(t.bookings, 1); assert.equal(t.cancelled, 1); assert.equal(t.roomNights, 4);
  assert.equal(t.retainedFromCancellationsCents, 10000);
  assert.equal(t.adrCents, 10000);
  assert.equal(t.contributionCents, 41700 + 10000 - 300);
});

test("economics: hostile values are clamped (NaN, negative refunds, unsafe integers)", () => {
  const e = bookingEconomics({ ...base, roomRevenueCents: Number.NaN, cardPaidCents: -5, refundedCents: -9, extrasCents: 2 ** 60 }, {});
  assert.equal(e.roomRevenueCents, 0); assert.equal(e.cardPaidCents, 0); assert.equal(e.extrasCents, 0);
  assert.ok(e.flags.includes("NO_ROOM_REVENUE"));
  assert.equal(bookingEconomics({ ...base, checkOut: "2026-07-01" }, {}).flags.includes("INVALID_DATES"), true);
});

test("economics: groups, totals, estimated costs and the 2025–2026 baseline", () => {
  const rows = [
    bookingEconomics({ ...base, id: 1, checkIn: "2025-07-01", checkOut: "2025-07-03", roomRevenueCents: 20000, cardPaidCents: 0 }, {}),
    bookingEconomics({ ...base, id: 2, checkIn: "2026-07-02", checkOut: "2026-07-04", channel: "expedia", cardPaidCents: 0 }, {}),
    bookingEconomics({ ...base, id: 3, checkIn: "2026-07-10", checkOut: "2026-07-12", cardPaidCents: 0 }, {}),
  ];
  const g = groupTotals(rows, (r) => r.channel);
  assert.deepEqual(g.map((x) => x.key), ["direct", "expedia"]);
  assert.equal(totalsOf(rows).estimatedCostCents, 7200, "expedia 18% assumed");
  const b = baseline(rows, ["2025", "2026"]);
  assert.equal(b.length, 12);
  const jul = b[6];
  assert.equal(jul.a!.bookings, 1); assert.equal(jul.b!.bookings, 2);
  assert.equal(jul.contributionYoy, yoy(jul.b!.contributionCents, jul.a!.contributionCents));
  assert.equal(b[0].a, null); assert.equal(yoy(5, 0), null);
});

test("economics loader: real schema, folio signs, Stripe payments, configured rates, read-only", async () => {
  const d = new PGlite();
  await d.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const o = "hotel-corali";
  const b = Number((await d.query<{ id: number }>(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,channel,status,total_cents,balance_cents,adults,children,created_at) VALUES($1,'CR-1','G','2026-08-01','2026-08-03','Booking.com','confirmed',99999,0,2,0,1) RETURNING id`, [o])).rows[0].id);
  await d.query(`INSERT INTO booking_nightly_rates(owner_id,booking_id,stay_date,amount_cents,original_cents,updated_at) VALUES($1,$2,'2026-08-01',10000,10000,1),($1,$2,'2026-08-02',12000,12000,1)`, [o, b]);
  const fe = (type: string, cat: string, cents: number) => d.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,category,description,amount_cents,actor_id,created_at) VALUES($1,$2,$3,$4,'x',$5,'t',1)`, [o, b, type, cat, cents]);
  await fe("charge", "extras", 2500); await fe("charge", "tax", 300); await fe("discount", "other", -500); await fe("adjustment", "other", 100);
  await fe("refund", "other", 1000);
  // Review finding 8: the card fee base is the folio's Stripe lines (per room), not payment_transactions (first booking only).
  await d.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,category,description,amount_cents,actor_id,created_at,payment_method) VALUES($1,$2,'payment','other','x',-10000,'t',1,'stripe'),($1,$2,'payment','other','x',-4000,'t',1,'cash')`, [o, b]);
  await d.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','payment','succeeded',10000,1),($1,$2,'stripe','payment','failed',5000,1)`, [o, b]);
  await d.query(`INSERT INTO channel_commissions(owner_id,channel,commission_percent,payment_fee_percent,updated_at) VALUES($1,'booking.com',16,0,1)`, [o]);
  const before = (await d.query(`SELECT md5(string_agg(t::text,'')) h FROM (SELECT * FROM bookings UNION ALL SELECT * FROM bookings) t`)).rows;
  const q = async (sql: string, p: unknown[]) => ({ rows: (await d.query(sql, p)).rows as Record<string, unknown>[] });
  const [e] = await loadEconomics(q, o, "2026-01-01", "2027-01-01");
  assert.equal(e.channel, "booking.com");
  assert.equal(e.roomRevenueCents, 22000, "D-01 nightly rates, not total_cents");
  assert.equal(e.extrasCents, 2500); assert.equal(e.passThroughCents, 300); assert.equal(e.discountsCents, 500); assert.equal(e.adjustmentsCents, 100);
  assert.equal(e.cardPaidCents, 10000, "Stripe folio lines only (no cash, no failed attempt)"); assert.equal(e.paidCents, 14000); assert.equal(e.refundedCents, 1000);
  assert.equal(e.commissionCents, 3520); assert.equal(e.commissionBasis, "configured");
  assert.equal(e.grossRevenueCents, 22000 + 2500 + 100 - 500);
  assert.deepEqual((await d.query(`SELECT md5(string_agg(t::text,'')) h FROM (SELECT * FROM bookings UNION ALL SELECT * FROM bookings) t`)).rows, before);
  assert.deepEqual(await loadEconomics(q, "other", "2026-01-01", "2027-01-01"), []);
});

test("economics wiring: dashboard needs reports.financial and uses the engine", () => {
  const page = readFileSync("app/pms/reports/economics/page.tsx", "utf8");
  assert.match(page, /requireUser\("reports\.financial"\)/);
  assert.match(page, /loadEconomics\(/);
  assert.match(page, /baseline\(/);
  assert.doesNotMatch(page, /INSERT|UPDATE|DELETE/);
});
