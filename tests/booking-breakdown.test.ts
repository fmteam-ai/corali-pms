// Owner 26/12/2026 (CR-2026-08FB960A, finding T8): the full price breakdown from the folio — accommodation, each extra by
// name × quantity, mandatory fees, card fee, discount, TOTAL, paid — and the balance with the right words: an automatic
// card charge on DD/MM (saved card), at the hotel only when really paid on arrival, nothing when fully paid. In the
// confirmation e-mail, the change e-mail, the thank-you page and «My booking», in all six languages.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { BREAKDOWN_TEXT, balanceMode, breakdownRows, folioLabel, loadBookingBreakdown } from "../scripts/booking-breakdown-core.mjs";
import { MODIFIED_TEXT, confirmationRows, loadConfirmationFacts, renderConfirmationEmail } from "../scripts/confirmation-email-core.mjs";

async function db() {
  const pg = new PGlite();
  await pg.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const q = (t: string, v: unknown[]) => pg.query(t, v) as Promise<{ rows: Record<string, unknown>[] }>;
  // CR-2026-08FB960A-like: 2 nights, Beach kit (per stay) + breakfast (per person per night), climate fee, card fee, 50% paid by Stripe, card saved
  await pg.exec(`INSERT INTO extras(id,owner_id,code,name,name_el,name_en,name_translations_json,price_cents,pricing_mode,created_at) VALUES
      (1,'h','beach','Beach kit','Σετ παραλίας','Beach kit','{"fr":"Kit plage"}',1500,'per_stay',1),(2,'h','bf','Breakfast','Πρωινό','Breakfast','{}',1000,'per_person',1);
    INSERT INTO booking_sessions(id,owner_id,token,guest_first_name,guest_last_name,guest_email,guest_phone,country,check_in,check_out,guests,children,rooms_count,room_allocations,room_key,selected_extra_ids,room_subtotal_cents,total_cents,status,recovery_due_at,created_at,updated_at)
      VALUES (900,'h','00000000-0000-4000-8000-000000000001','Geo','Test','geo@example.test','+3069','GR','2027-03-10','2027-03-12',2,0,1,'[11]','double','[1,2]',18000,21654,'completed',1,1,1);
    INSERT INTO bookings(id,owner_id,reference,guest_name,check_in,check_out,status,total_cents,balance_cents,adults,children,booking_session_id,payment_provider,payment_customer_ref,payment_method_ref,created_at) VALUES
      (10,'h','CR-2026-08FB960A','Geo Test','2027-03-10','2027-03-12','confirmed',21654,10827,2,0,900,'stripe','cus_1','pm_1',1),
      (20,'h','CR-PHONE','Phone Guest','2027-03-10','2027-03-12','confirmed',20000,20000,2,0,NULL,NULL,NULL,NULL,1);
    INSERT INTO booking_nightly_rates(owner_id,booking_id,stay_date,amount_cents,original_cents,payer,updated_by,updated_at) VALUES ('h',10,'2027-03-10',9000,9000,'guest','online',1),('h',10,'2027-03-11',9000,9000,'guest','online',1);
    INSERT INTO folio_entries(owner_id,booking_id,entry_type,category,description,amount_cents,payer,actor_id,created_at) VALUES
      ('h',10,'charge','extra','Πρόσθετες υπηρεσίες / Extras',3500,'guest','online',1),
      ('h',10,'charge','tax','Τέλος ανθεκτικότητας / Climate resilience fee',300,'guest','online',2),
      ('h',10,'charge','fee','Χρέωση επεξεργασίας κάρτας / Card processing fee',354,'guest','online',3),
      ('h',10,'discount','other','Έκπτωση κράτησης / Booking discount',-500,'guest','online',4),
      ('h',10,'payment','other','Stripe online',-10827,'guest','stripe-webhook',5);`);
  return { pg, q };
}

test("from the folio: every line, each extra by name × quantity, total = what was charged, balance charged to the card on DD/MM", async () => {
  const { pg, q } = await db();
  const b = await loadBookingBreakdown(q, "h", [10], "el", { today: "2027-01-05" });
  assert.ok(b);
  assert.deepEqual(b!.lines.map((l) => [l.key, l.label, l.qty ?? null, l.amountCents]), [
    ["accommodation", "Διαμονή", null, 18000],
    ["extra", "Σετ παραλίας", 1, 1500],
    ["extra", "Πρωινό", 2, 2000],
    ["fee", "Τέλος ανθεκτικότητας", null, 300],
    ["card_fee", "Χρέωση επεξεργασίας κάρτας", null, 354],
    ["discount", "Έκπτωση κράτησης", null, -500],
  ]);
  assert.deepEqual({ total: b!.totalCents, paid: b!.paidCents, balance: b!.balanceCents, mode: b!.balanceMode, date: b!.balanceDate }, { total: 21654, paid: 10827, balance: 10827, mode: "auto", date: "2027-03-03" });
  const rows = breakdownRows(b, "el").map((r) => `${r.label}=${r.value.replace(/\s/g, " ")}`);
  assert.ok(rows.includes("Πρωινό × 2=20,00 €"));
  assert.ok(rows.includes("Σύνολο=216,54 €"));
  assert.ok(rows.includes("Πληρώθηκε=108,27 €"));
  assert.ok(rows.includes("Υπόλοιπο — αυτόματη χρέωση στην κάρτα στις 03/03=108,27 €"), rows.join("\n"));
  const fr = await loadBookingBreakdown(q, "h", [10], "fr", { today: "2027-01-05" });
  assert.deepEqual(fr!.lines.slice(1, 3).map((l) => l.label), ["Kit plage", "Breakfast"]);
  assert.equal(fr!.lines[3].label, "Climate resilience fee");
  // the extras do not add up to the folio (changed by hand): one «Extras» line, never wrong amounts
  await pg.exec(`UPDATE folio_entries SET amount_cents=3000 WHERE description='Πρόσθετες υπηρεσίες / Extras'`);
  const hand = await loadBookingBreakdown(q, "h", [10], "en", { today: "2027-01-05" });
  assert.deepEqual(hand!.lines.filter((l) => l.key === "extra").map((l) => [l.label, l.amountCents]), [["Extras", 3000]]);
  // a booking without a folio (phone / OTA): its totals; no automatic collection set → «at the hotel»
  const phoneDue = await loadBookingBreakdown(q, "h", [20], "en", { today: "2027-01-05" });
  assert.equal(phoneDue!.balanceMode, "due", "automatic collection on, no card: a payment link will be sent");
  await pg.exec(`INSERT INTO payment_policies(owner_id,active,full_payment_window_active,full_payment_days_before_arrival,updated_at) VALUES ('h',1,0,7,1)`);
  const phone = await loadBookingBreakdown(q, "h", [20], "en", { today: "2027-01-05" });
  assert.deepEqual({ lines: phone!.lines.map((l) => [l.key, l.amountCents]), total: phone!.totalCents, balance: phone!.balanceCents, mode: phone!.balanceMode }, { lines: [["accommodation", 20000]], total: 20000, balance: 20000, mode: "hotel" });
  assert.ok(breakdownRows(phone, "en").some((r) => r.label === "Balance at the hotel"));
  assert.equal(await loadBookingBreakdown(q, "h", [999], "en"), null);
  await pg.close();
});

test("balance words: automatic card charge (date never in the past), at the hotel only when paid on arrival, plain balance when a link will be sent, nothing when paid", () => {
  const card = { payment_provider: "stripe", payment_customer_ref: "c", payment_method_ref: "p", check_in: "2027-03-10", balance_charge_days: null };
  assert.deepEqual(balanceMode(100, card, { active: true, days: 7 }, "2027-01-01"), { mode: "auto", date: "2027-03-03" });
  assert.deepEqual(balanceMode(100, card, { active: true, days: 7 }, "2027-03-08"), { mode: "auto", date: "2027-03-08" });
  assert.deepEqual(balanceMode(100, { ...card, balance_charge_days: 3 }, { active: false, days: 7 }, "2027-01-01"), { mode: "auto", date: "2027-03-07" }, "the booking's own days win");
  assert.deepEqual(balanceMode(100, { ...card, balance_charge_days: -1 }, { active: true, days: 7 }, "2027-01-01"), { mode: "hotel", date: null }, "-1: paid at the hotel");
  assert.deepEqual(balanceMode(100, card, { active: false, days: 7 }, "2027-01-01"), { mode: "hotel", date: null });
  assert.deepEqual(balanceMode(100, { ...card, payment_method_ref: null }, { active: true, days: 7 }, "2027-01-01"), { mode: "due", date: null });
  assert.deepEqual(balanceMode(0, card, { active: true, days: 7 }, "2027-01-01"), { mode: "none", date: null });
  const paid = { lines: [{ key: "accommodation" as const, label: "Stay", amountCents: 100 }], totalCents: 100, paidCents: 100, balanceCents: 0, balanceMode: "none" as const, balanceDate: null };
  assert.ok(!breakdownRows(paid, "en").some((r) => r.key === "balance"));
  for (const lang of ["el", "en", "fr", "de", "it", "es"] as const) {
    for (const v of Object.values(BREAKDOWN_TEXT[lang])) assert.ok(v.trim(), lang);
    assert.ok(BREAKDOWN_TEXT[lang].balanceAuto.includes("{date}"), lang);
    for (const v of Object.values(MODIFIED_TEXT[lang])) assert.ok(v.trim(), lang);
  }
  assert.equal(folioLabel("Τέλος / Fee", "el"), "Τέλος");
  assert.equal(folioLabel("Τέλος / Fee", "de"), "Fee");
  assert.equal(folioLabel("Mini bar", "el"), "Mini bar");
});

test("the confirmation e-mail shows the extras, the total and the right balance words; the change e-mail is in the same design", async () => {
  const { pg, q } = await db();
  const facts = await loadConfirmationFacts(q, "h", { id: 10, reference: "CR-2026-08FB960A", guest_name: "Geo Test", check_in: "2027-03-10", check_out: "2027-03-12" }, "en");
  assert.ok(facts?.breakdown);
  const html = renderConfirmationEmail({ lang: "en", brand: {}, facts: facts!, manageUrl: "https://booking.example/manage-booking" });
  for (const s of ["Price breakdown", "Beach kit", "Breakfast × 2", "Climate resilience fee", "Card processing fee", "Total", "€216.54", "Paid", "€108.27", "Balance — charged automatically to your card on"]) assert.ok(html.includes(s), s);
  assert.ok(!html.includes("Balance at the hotel"), "T8: not «at the hotel» when the card is charged automatically");
  assert.ok(!confirmationRows(facts!, "en").some((r) => ["paid", "balance", "total"].includes(r.key)), "the money is in the breakdown, not twice");
  // a card hold: no «paid» and no balance words in the breakdown
  const held = renderConfirmationEmail({ lang: "en", brand: {}, facts: { ...facts!, paymentMode: "authorized", heldCents: 10827 } });
  assert.ok(held.includes("Held on card") && !held.includes(">Paid<") && !held.includes("charged automatically"));
  const changed = renderConfirmationEmail({ lang: "de", brand: {}, facts: { ...facts!, fullName: "Geo Test" }, variant: "modified", extraRows: [{ key: "freeCancel", label: MODIFIED_TEXT.de.freeCancel, value: "3. März 2027" }] });
  assert.ok(changed.includes("Geo, Ihre Buchung wurde geändert") && changed.includes("Kostenlose Stornierung bis") && changed.includes("3. März 2027") && changed.includes("Preisaufstellung"));
  assert.ok(!changed.includes("Vielen Dank"));
  await pg.close();
});
