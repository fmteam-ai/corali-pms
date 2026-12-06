// Directive 2027 §3 — the seven measures (§13.2), dated commission / cost versions, immutable snapshots that reproduce,
// the monthly reconciliation, and review finding 8 (room-price folio lines, card fee per room). Read-only on records.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import {
  addCommissionVersion, addCostVersion, allocate, commissionOn, listSnapshots, loadLedger, loadReconciliation, lockSnapshot, monthEconomics, monthPeriod,
  periodMetrics, reconcile, reproduceSnapshot, saveLegacyCommission, setOtaInvoice, stayLedger, type LedgerBooking, type Params,
} from "../lib/economics-ledger-core.ts";

const P0: Params = { engine: "x", commissions: [], legacy: {}, costs: [] };
const ms = (d: string) => Date.parse(`${d}T12:00:00Z`);
const bk = (x: Partial<LedgerBooking>): LedgerBooking => ({
  id: 1, reference: "CR-1", channel: "booking.com", status: "confirmed", createdAt: ms("2027-05-10"), checkIn: "2027-07-30", checkOut: "2027-08-02",
  totalCents: 0, balanceCents: 0, folioOpened: true, nights: [{ date: "2027-07-30", cents: 10000 }, { date: "2027-07-31", cents: 10000 }, { date: "2027-08-01", cents: 10000 }],
  roomAdjustCents: 0, discountsCents: 0, extrasCents: 0, passThroughCents: 0, payments: [], refunds: [], charges: [], ...x,
});

test("allocate: parts always add up to the total, in proportion", () => {
  assert.deepEqual(allocate(100, [1, 1, 1]), [34, 33, 33]);
  assert.deepEqual(allocate(-7, [1, 1]), [-4, -3]);
  assert.equal(allocate(29999, [10000, 12000, 9000]).reduce((a, b) => a + b, 0), 29999);
  assert.deepEqual(allocate(5, [0, 0]), [3, 2]);
});

test("seven measures: discount once, commission once, per stay night across months; GBV at booking date; contribution at check-out", () => {
  const p: Params = { ...P0, commissions: [{ channel: "booking.com", commissionPercent: 15, paymentFeePercent: 0 }].map((c) => ({ ...c, validFrom: "1900-01-01" })), costs: [{ kind: "per_stay", amountCents: 2000, validFrom: "2027-01-01" }, { kind: "per_night", amountCents: 500, validFrom: "2027-01-01" }] };
  const b = bk({ discountsCents: 3000, extrasCents: 2500, passThroughCents: 450, charges: [{ at: ms("2027-07-30"), cents: 2500 }, { at: ms("2027-07-30"), cents: 450 }, { at: ms("2027-07-30"), cents: -3000 }], payments: [{ at: ms("2027-05-10"), cents: 10000, method: "stripe" }, { at: ms("2027-08-02"), cents: 19950, method: "cash" }] });
  const s = stayLedger(b, p);
  // Room revenue = 30 000 − 3 000 discount = 27 000; commission 15 % of 27 000 = 4 050 (on the discounted price, once).
  assert.equal(s.nights.reduce((a, l) => a + l.roomCents, 0), 27000);
  assert.equal(s.nights.reduce((a, l) => a + l.commissionCents, 0), 4050);
  assert.equal(s.gbvCents, 27000 + 450 + 2500, "GBV: room after discount + mandatory charges + extras, before commission");
  const may = periodMetrics([b], p, monthPeriod("2027-05")).metrics, jul = periodMetrics([b], p, monthPeriod("2027-07")).metrics, aug = periodMetrics([b], p, monthPeriod("2027-08")).metrics;
  assert.equal(may.gbvCents, 29950); assert.equal(jul.gbvCents, 0);
  assert.equal(may.collectedCents, 10000, "collected at the payment date"); assert.equal(aug.collectedCents, 19950);
  assert.equal(jul.roomNights, 2); assert.equal(aug.roomNights, 1);
  assert.equal(jul.roomRevenueCents + aug.roomRevenueCents, 27000, "room revenue split by stay night, nothing lost");
  assert.equal(jul.roomRevenueCents, 18000); assert.equal(jul.commissionCents, 2700);
  assert.equal(jul.netChannelRevenueCents, 18000 - 2700);
  assert.equal(jul.contributionStays, 0); assert.equal(aug.contributionStays, 1, "contribution once, at check-out");
  assert.equal(aug.contributionCents, 27000 - 4050 + 2500 - 2000 - 3 * 500);
  assert.equal(jul.outstandingCents, 30000 + 2500 + 450 - 3000 - 10000, "end of July: charges − collected so far");
  assert.equal(aug.outstandingCents, 0);
  assert.deepEqual(aug.incremental, { cents: null, reason: "NO_CONTROL_GROUP" }, "no control group → not measurable, never estimated");
});

test("cancelled: GBV stays in pace as cancelled; room / net = only what was kept, at the check-in date; card fee still a cost", () => {
  const p: Params = { ...P0, legacy: { "booking.com": { commissionPercent: 15, paymentFeePercent: 1.5 } } };
  const b = bk({ status: "cancelled", payments: [{ at: ms("2027-05-10"), cents: 10000, method: "stripe" }], refunds: [{ at: ms("2027-06-01"), cents: 6000 }] });
  const may = periodMetrics([b], p, monthPeriod("2027-05")).metrics, jul = periodMetrics([b], p, monthPeriod("2027-07")).metrics, jun = periodMetrics([b], p, monthPeriod("2027-06")).metrics;
  assert.equal(may.gbvCents, 0); assert.equal(may.gbvCancelledCents, 30000);
  assert.equal(jul.roomRevenueCents, 4000); assert.equal(jul.commissionCents, 0); assert.equal(jul.feeCents, 150); assert.equal(jul.roomNights, 0);
  assert.equal(jun.collectedCents, -6000); assert.equal(jun.refundsCents, 6000);
  assert.equal(jul.outstandingCents, 0, "a cancellation owes nothing");
});

test("commission versions: the version valid on check-in; legacy rate until the first version; unknown OTA flagged", () => {
  const p: Params = { ...P0, commissions: [{ channel: "expedia", commissionPercent: 17, paymentFeePercent: 0, validFrom: "1900-01-01" }, { channel: "expedia", commissionPercent: 19, paymentFeePercent: 0, validFrom: "2027-06-01" }], legacy: { expedia: { commissionPercent: 50, paymentFeePercent: 0 }, "booking.com": { commissionPercent: 16, paymentFeePercent: 0 } } };
  assert.equal(commissionOn("Expedia", "2027-05-31", p).rate.commissionPercent, 17);
  assert.equal(commissionOn("expedia", "2027-06-01", p).rate.commissionPercent, 19, "versions win over the legacy single rate");
  assert.equal(commissionOn("booking.com", "2020-01-01", p).basis, "configured");
  assert.equal(commissionOn("airbnb", "2027-01-01", p).basis, "assumed");
  assert.equal(commissionOn("hostelworld", "2027-01-01", p).basis, "unknown");
  assert.equal(commissionOn("direct", "2027-01-01", p).basis, "none");
});

// ───────────── database: real schema, snapshots, reproduction, versions, reconciliation, read-only ─────────────
async function db() {
  const d = new PGlite();
  await d.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const q = async (sql: string, p: unknown[]) => ({ rows: (await d.query(sql, p)).rows as Record<string, unknown>[] });
  return { d, q };
}
const o = "hotel-corali";
async function booking(d: PGlite, x: { ref: string; channel: string; ci: string; co: string; total: number; status?: string; created: number; nights?: [string, number][] }) {
  const id = Number((await d.query<{ id: number }>(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,channel,status,total_cents,balance_cents,created_at,folio_initialized_at) VALUES($1,$2,'G',$3,$4,$5,$6,$7,0,$8,$8) RETURNING id`, [o, x.ref, x.ci, x.co, x.channel, x.status ?? "confirmed", x.total, x.created])).rows[0].id);
  for (const [date, cents] of x.nights ?? []) await d.query(`INSERT INTO booking_nightly_rates(owner_id,booking_id,stay_date,amount_cents,original_cents,updated_at) VALUES($1,$2,$3,$4,$4,1)`, [o, id, date, cents]);
  return id;
}
const fe = (d: PGlite, b: number, type: string, cat: string, cents: number, at: number, extra: { desc?: string; method?: string; ref?: string } = {}) =>
  d.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,category,description,amount_cents,actor_id,created_at,payment_method,receipt_reference) VALUES($1,$2,$3,$4,$5,$6,'t',$7,$8,$9)`, [o, b, type, cat, extra.desc ?? "x", cents, at, extra.method ?? null, extra.ref ?? null]);
const fingerprint = async (d: PGlite) => (await d.query(`SELECT (SELECT md5(COALESCE(string_agg(t::text,'' ORDER BY t::text),'')) FROM bookings t) a,(SELECT md5(COALESCE(string_agg(t::text,'' ORDER BY t::text),'')) FROM folio_entries t) b,(SELECT md5(COALESCE(string_agg(t::text,'' ORDER BY t::text),'')) FROM payment_transactions t) c,(SELECT md5(COALESCE(string_agg(t::text,'' ORDER BY t::text),'')) FROM fiscal_documents t) e,(SELECT md5(COALESCE(string_agg(t::text,'' ORDER BY t::text),'')) FROM booking_nightly_rates t) f`)).rows[0];

test("finding 8: the online «Pricing adjustment» and accommodation lines are room revenue (commission applies); card fee per room", async () => {
  const { d, q } = await db();
  // One online payment of €500 for two rooms: the folio holds «pi_1#1» €250 and «pi_1#2» €250; payment_transactions holds
  // the whole €500 on the first booking only.
  const a = await booking(d, { ref: "W-1", channel: "direct", ci: "2027-07-10", co: "2027-07-12", total: 25000, created: ms("2027-06-01"), nights: [["2027-07-10", 11000], ["2027-07-11", 11000]] });
  const b = await booking(d, { ref: "W-2", channel: "direct", ci: "2027-07-10", co: "2027-07-12", total: 25000, created: ms("2027-06-01"), nights: [["2027-07-10", 12000], ["2027-07-11", 12000]] });
  await fe(d, a, "charge", "other", 3000, ms("2027-06-01"), { desc: "Διαφορά τιμολόγησης / Pricing adjustment" });
  await fe(d, b, "charge", "accommodation", 1000, ms("2027-06-01"));
  await fe(d, a, "payment", "other", -25000, ms("2027-06-01"), { method: "stripe", ref: "pi_1#1" });
  await fe(d, b, "payment", "other", -25000, ms("2027-06-01"), { method: "stripe", ref: "pi_1#2" });
  await d.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pi_1','payment','succeeded',50000,$3)`, [o, a, ms("2027-06-01")]);
  await d.query(`INSERT INTO channel_commission_versions(owner_id,channel,commission_percent,payment_fee_percent,valid_from,set_at) VALUES($1,'direct',0,2,'1900-01-01',1)`, [o]);
  const x = await monthEconomics(q, o, "2027-07");
  const rows = new Map(x.rows.map((r) => [r.reference, r]));
  assert.equal(rows.get("W-1")!.roomCents, 25000, "22 000 nights + 3 000 pricing adjustment"); assert.equal(rows.get("W-2")!.roomCents, 25000);
  assert.equal(rows.get("W-1")!.feeCents, 500); assert.equal(rows.get("W-2")!.feeCents, 500, "each room carries the fee of its own share");
  const rec = await loadReconciliation(q, o, "2027-06", await loadLedger(q, o, monthPeriod("2027-06")), x.params);
  assert.deepEqual(rec.collectedVsStripe, { folioCents: 50000, stripeCents: 50000, onlyFolio: [], onlyStripe: [], amountDiffers: [] }, "split lines add back to the Stripe payment");
});

test("snapshot: insert-only, reproduces exactly; a later version cannot reach a locked month; later data changes are listed", async () => {
  const { d, q } = await db();
  const id = await booking(d, { ref: "B-1", channel: "booking.com", ci: "2027-03-10", co: "2027-03-13", total: 30000, created: ms("2027-01-05"), nights: [["2027-03-10", 10000], ["2027-03-11", 10000], ["2027-03-12", 10000]] });
  await fe(d, id, "charge", "extras", 2000, ms("2027-03-12"));
  await fe(d, id, "payment", "other", -32000, ms("2027-03-13"), { method: "cash" });
  const now = ms("2027-11-20");
  await addCommissionVersion(q, o, { channel: "booking.com", commissionPercent: 15, paymentFeePercent: 0, validFrom: "2027-01-01", reason: "2027 contract" }, 1, now);
  await assert.rejects(lockSnapshot(q, o, "2027-11", 1, now), /MONTH_NOT_ENDED/);
  const before = await fingerprint(d);
  const s1 = await lockSnapshot(q, o, "2027-03", 1, now);
  const again = await lockSnapshot(q, o, "2027-03", 1, now);
  assert.notEqual(s1.id, again.id, "a re-lock is a new row; the first stays");
  assert.equal(s1.rowsHash, again.rowsHash);
  const list = await listSnapshots(q, o);
  assert.equal(list.length, 2); assert.equal(list[0].totals.commissionCents, 4500);
  let r = await reproduceSnapshot(q, o, s1.id);
  assert.equal(r.integrity, true); assert.equal(r.reproduced, true); assert.deepEqual(r.dataChanges, []); assert.equal(r.parametersRetroactive, false);
  // A new rate: into the locked month → refused; from today → allowed and does not change March.
  await assert.rejects(addCommissionVersion(q, o, { channel: "booking.com", commissionPercent: 18, paymentFeePercent: 0, validFrom: "2027-02-01", reason: "correction" }, 1, now), /PERIOD_LOCKED/);
  await assert.rejects(addCommissionVersion(q, o, { channel: "booking.com", commissionPercent: 18, paymentFeePercent: 0, validFrom: "2027-10-01" }, 1, now), /REASON_REQUIRED/);
  await addCommissionVersion(q, o, { channel: "booking.com", commissionPercent: 18, paymentFeePercent: 0, validFrom: "2027-11-20" }, 1, now);
  await saveLegacyCommission(q, o, { channel: "booking.com", commissionPercent: 20, paymentFeePercent: 0 }, 1, now);
  await assert.rejects(addCostVersion(q, o, { kind: "per_stay", amountCents: 1500, validFrom: "2027-03-01", reason: "cleaning cost" }, 1, now), /PERIOD_LOCKED/);
  r = await reproduceSnapshot(q, o, s1.id);
  assert.equal(r.reproduced, true); assert.equal(r.parametersRetroactive, false, "new parameters never change a past result");
  assert.deepEqual(await fingerprint(d), before, "locking and reproducing write nothing to bookings, folios, payments, documents, nights");
  // Someone posts a late charge to March: the snapshot still reproduces with its own parameters, and says what changed.
  await fe(d, id, "charge", "extras", 700, ms("2027-11-20"));
  r = await reproduceSnapshot(q, o, s1.id);
  assert.equal(r.reproduced, false);
  assert.deepEqual(r.dataChanges.map((c) => [c.reference, c.field, c.locked, c.now]), [["B-1", "contributionCents", 27500, 28200]]);
  // Review §8-4: a payment dated inside the locked month moves Collected / Outstanding only (no booking row) — reported.
  const id2 = await booking(d, { ref: "B-2", channel: "direct", ci: "2027-03-20", co: "2027-03-22", total: 5000, created: ms("2027-01-10"), nights: [["2027-03-20", 2500], ["2027-03-21", 2500]] });
  const s2 = await lockSnapshot(q, o, "2027-03", 1, now);
  assert.equal((await reproduceSnapshot(q, o, s2.id)).reproduced, true);
  await fe(d, id2, "payment", "other", -5000, ms("2027-03-05"), { method: "cash" });
  const r2 = await reproduceSnapshot(q, o, s2.id);
  assert.equal(r2.reproduced, false, "Collected changed after the lock");
  assert.deepEqual(r2.totalsChanges.map((c) => c.measure).filter((m) => /collected|outstanding/i.test(m)).sort(), ["collectedCents", "outstandingBookings", "outstandingCents"]);
  // Tampering with a stored snapshot is detected by its hash.
  await d.query(`UPDATE economics_snapshots SET rows_json=replace(rows_json,'27500','99999') WHERE id=$1`, [s1.id]);
  assert.equal((await reproduceSnapshot(q, o, s1.id)).integrity, false);
});

test("legacy single rate: the first version keeps the old rate for the past; the Revenue page save records a version", async () => {
  const { d, q } = await db();
  const id = await booking(d, { ref: "E-1", channel: "expedia", ci: "2027-04-01", co: "2027-04-02", total: 10000, created: ms("2027-03-01"), nights: [["2027-04-01", 10000]] });
  await d.query(`INSERT INTO channel_commissions(owner_id,channel,commission_percent,payment_fee_percent,updated_at) VALUES($1,'expedia',17,0,1)`, [o]);
  assert.equal((await monthEconomics(q, o, "2027-04")).metrics.commissionCents, 1700);
  await saveLegacyCommission(q, o, { channel: "expedia", commissionPercent: 22, paymentFeePercent: 0 }, 1, ms("2027-11-20"));
  assert.equal((await monthEconomics(q, o, "2027-04")).metrics.commissionCents, 1700, "April keeps 17 %");
  const v = (await d.query(`SELECT commission_percent::float8 c,valid_from FROM channel_commission_versions WHERE owner_id=$1 ORDER BY valid_from`, [o])).rows;
  assert.deepEqual(v, [{ c: 17, valid_from: "1900-01-01" }, { c: 22, valid_from: "2027-11-20" }]);
  assert.ok(id);
  const route = readFileSync("app/api/pms/revenue/commissions/route.ts", "utf8");
  assert.match(route, /saveLegacyCommission\(/, "the existing commissions screen goes through the versioned save");
  assert.doesNotMatch(route, /INSERT INTO channel_commissions/);
});

test("reconciliation: every difference shown — folio vs booking, Stripe both ways, fiscal documents, OTA invoice", async () => {
  const pure = reconcile({
    bookings: [{ id: 1, reference: "A", totalCents: 10000, folioOpened: true, folioCents: 10500, counted: true }, { id: 2, reference: "B", totalCents: 100, folioOpened: false, folioCents: 0, counted: true }],
    folioStripe: [{ reference: "pi_a#1", cents: 100 }, { reference: "pi_a#2", cents: 100 }, { reference: "pi_b", cents: 50 }, { reference: "pi_c", cents: 70 }],
    stripe: [{ reference: "pi_a", cents: 200 }, { reference: "pi_b", cents: 55 }, { reference: "pi_d", cents: 90 }],
    fiscal: [{ id: 1, reference: "A", folioCents: 10500, documentsCents: 0, pending: 0 }, { id: 3, reference: "C", folioCents: 500, documentsCents: 400, pending: 0 }, { id: 4, reference: "D", folioCents: 500, documentsCents: 0, pending: 1 }, { id: 5, reference: "E", folioCents: 500, documentsCents: 500, pending: 0 }],
    commissionByChannel: { "booking.com": 4500, expedia: 1000 }, invoices: [{ channel: "booking.com", cents: 4600, reference: "INV-7" }],
  });
  assert.deepEqual(pure.roomVsFolio, [{ id: 1, reference: "A", bookingCents: 10000, folioCents: 10500 }]);
  assert.deepEqual(pure.collectedVsStripe.onlyFolio, [{ reference: "pi_c", cents: 70 }]);
  assert.deepEqual(pure.collectedVsStripe.onlyStripe, [{ reference: "pi_d", cents: 90 }]);
  assert.deepEqual(pure.collectedVsStripe.amountDiffers, [{ reference: "pi_b", folioCents: 50, stripeCents: 55 }]);
  assert.deepEqual(pure.fiscalVsFolio.map((f) => [f.reference, f.issue]), [["A", "NO_DOCUMENT"], ["C", "AMOUNT_DIFFERS"], ["D", "PENDING"]]);
  assert.deepEqual(pure.otaVsInvoice, [{ channel: "booking.com", computedCents: 4500, invoicedCents: 4600, differenceCents: 100, reference: "INV-7" }, { channel: "expedia", computedCents: 1000, invoicedCents: null, differenceCents: null, reference: null }]);

  const { d, q } = await db();
  const b = await booking(d, { ref: "R-1", channel: "booking.com", ci: "2027-09-01", co: "2027-09-03", total: 20000, created: ms("2027-08-01"), nights: [["2027-09-01", 10000], ["2027-09-02", 10000]] });
  await d.query(`INSERT INTO fiscal_documents(owner_id,booking_id,payer,invoice_type,series,aa,issue_date,buckets_json,document_json,total_cents,status,created_by,created_at,updated_at) VALUES($1,$2,'guest','11.2','A',1,'2027-09-03','[]','{}',19000,'sent','t',1,1)`, [o, b]);
  await setOtaInvoice(q, o, { channel: "booking.com", month: "2027-09", invoicedCents: 3100, reference: "BK-0927" }, 1, ms("2027-11-20"));
  await assert.rejects(setOtaInvoice(q, o, { channel: "direct", month: "2027-09", invoicedCents: 1, reference: "" }, 1, ms("2027-11-20")), /INVALID_CHANNEL/);
  await assert.rejects(setOtaInvoice(q, o, { channel: "booking.com", month: "2028-01", invoicedCents: 1, reference: "" }, 1, ms("2027-11-20")), /FUTURE_MONTH/);
  const before = await fingerprint(d);
  const x = await monthEconomics(q, o, "2027-09");
  const rec = await loadReconciliation(q, o, "2027-09", x.ledger, x.params);
  assert.deepEqual(rec.fiscalVsFolio.map((f) => [f.reference, f.issue, f.folioCents, f.documentsCents]), [["R-1", "AMOUNT_DIFFERS", 20000, 19000]]);
  assert.deepEqual(rec.otaVsInvoice, [{ channel: "booking.com", computedCents: 3000, invoicedCents: 3100, differenceCents: 100, reference: "BK-0927" }], "assumed 15 % vs the OTA's own invoice");
  assert.deepEqual(await fingerprint(d), before, "reconciliation is read-only");
});

test("baseline 2025–2026: per month measures + reconciliation counts, aggregates only, read-only; runner refuses production", async () => {
  const { d, q } = await db();
  await booking(d, { ref: "Y-1", channel: "booking.com", ci: "2025-08-10", co: "2025-08-12", total: 20000, created: ms("2025-05-01"), nights: [["2025-08-10", 10000], ["2025-08-11", 10000]] });
  const before = await fingerprint(d);
  const { baselineMonths } = await import("../lib/economics-ledger-core.ts");
  const r = await baselineMonths(q, o, ["2025-05", "2025-08"]);
  assert.equal(r.months[0].metrics.gbvCents, 20000); assert.equal(r.months[1].metrics.roomRevenueCents, 20000);
  assert.equal(r.months[1].flags.COMMISSION_ASSUMED, 1);
  assert.doesNotMatch(JSON.stringify(r), /guest_name|"G"/, "no guest data in the output");
  assert.deepEqual(await fingerprint(d), before);
  const runner = readFileSync("scripts/run-economics-baseline.ts", "utf8");
  assert.match(runner, /default_transaction_read_only=on/); assert.match(runner, /ANALYSIS_DATABASE_URL equals DATABASE_URL/);
  assert.doesNotMatch(runner, /connectionString: process\.env\.DATABASE_URL/);
});

test("review §8-5/§8-8: no negative commission; a channel whose versions start later keeps its configured rate before them", () => {
  const p: Params = { commissions: [{ channel: "expedia", commissionPercent: 20, paymentFeePercent: 0, validFrom: "2027-06-01" }], legacy: { expedia: { commissionPercent: 15, paymentFeePercent: 0 } }, costs: [] } as unknown as Params;
  assert.deepEqual([commissionOn("expedia", "2027-03-01", p).rate.commissionPercent, commissionOn("expedia", "2027-03-01", p).basis], [15, "configured"]);
  assert.equal(commissionOn("expedia", "2027-07-01", p).rate.commissionPercent, 20);
  const b: LedgerBooking = { id: 9, reference: "N-1", channel: "booking.com", status: "checked_out", checkIn: "2027-03-01", checkOut: "2027-03-03", createdAt: Date.UTC(2027, 0, 1), totalCents: 0, balanceCents: 0, folioOpened: true,
    nights: [{ date: "2027-03-01", cents: 5000 }, { date: "2027-03-02", cents: 5000 }], charges: [], payments: [], refunds: [], discountsCents: 12000, roomAdjustCents: 0, extrasCents: 0, passThroughCents: 0 } as unknown as LedgerBooking;
  const s = stayLedger(b, { commissions: [], legacy: { "booking.com": { commissionPercent: 15, paymentFeePercent: 0 } }, costs: [] } as unknown as Params);
  assert.ok(s.nights.every((n) => n.commissionCents === 0), "a discount larger than the nights: no negative commission");
  assert.ok(s.flags.includes("NO_ROOM_REVENUE"));
});

test("review §8-9: months are the hotel's (Europe/Athens): a payment at 00:30 Greek time on 1 April is April's", async () => {
  const { d, q } = await db();
  const id = await booking(d, { ref: "TZ-1", channel: "direct", ci: "2027-04-02", co: "2027-04-04", total: 8000, created: ms("2027-02-01"), nights: [["2027-04-02", 4000], ["2027-04-03", 4000]] });
  await fe(d, id, "payment", "other", -8000, Date.UTC(2027, 2, 31, 21, 30), { method: "cash" }); // 2027-04-01 00:30 EEST
  assert.equal((await monthEconomics(q, o, "2027-03")).metrics.collectedCents, 0);
  assert.equal((await monthEconomics(q, o, "2027-04")).metrics.collectedCents, 8000);
});
