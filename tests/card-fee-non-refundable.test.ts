// Owner decision «Α» 27/12/2026: the booking's «Χρέωση επεξεργασίας κάρτας / Card processing fee» is NON-REFUNDABLE.
// Every refund of a direct booking (guest self-cancel, staff cancellation refund due, the cancellation message, the
// Stripe refund button) has as base what was paid less the card fee charged on that booking (never below 0); a partly
// refundable plan's percentage is of that base. Channel bookings are not affected. Said before booking, too.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { cancellationRefund, cardFeeOf, refundText } from "../scripts/automation-core.mjs";
import { guestChangePolicy } from "../lib/guest-changes.ts";
import { refundDue } from "../lib/refund-due-core.ts";
import { bookingText, bookingLanguages } from "../lib/booking-i18n.ts";
import { guestText } from "../lib/guest-i18n.ts";
import { freshDb, harness, loadModule, OWNER as o } from "./helpers/route-harness.ts";

const FEE_LINE = "Χρέωση επεξεργασίας κάρτας / Card processing fee";

test("cancellationRefund: base = paid − card fee (exact cents); partial % of that base; fee above paid → 0; no fee → as before", () => {
  const base = { paidCents: 12231, ratePolicy: "flexible", cancellationDays: 7, checkIn: "2027-07-20", cancelledOn: "2027-07-01" };
  assert.deepEqual(cancellationRefund({ ...base, cardFeeCents: 31 }), { outcome: "refund", freeUntil: "2027-07-13", refundCents: 12200, percent: 100, feeCents: 31 });
  assert.equal(cancellationRefund({ ...base, refundPercent: 50, cardFeeCents: 31 }).refundCents, 6100, "50% of 122,00, not of 122,31");
  assert.equal(cancellationRefund({ ...base, refundPercent: 33, cardFeeCents: 31 }).refundCents, Math.round(12200 * 0.33));
  assert.equal(cancellationRefund({ ...base, paidCents: 20, cardFeeCents: 31 }).refundCents, 0, "never below 0");
  assert.equal(cancellationRefund({ ...base }).refundCents, 12231);
  assert.equal(cancellationRefund({ ...base, cancelledOn: "2027-07-15", cardFeeCents: 31 }).refundCents, 0);
  assert.equal(cardFeeOf([{ entry_type: "charge", description: FEE_LINE, amount_cents: 31 }, { entry_type: "charge", description: "Breakfast", amount_cents: 900 }, { entry_type: "payment", description: FEE_LINE, amount_cents: -31 }]), 31);
  assert.equal(cardFeeOf([{ entry_type: "charge", description: "Card processing fee", amount_cents: -50 }]), 0);
});

test("cancellation message (6 languages): the amount refunded and «the card processing fee is non-refundable»", () => {
  const en = refundText("refund", "en", { paid: "€122.31", refund: "€122.00", fee: "€0.31" });
  assert.match(en, /Your prepayment of €122\.00 will be refunded/);
  assert.match(en, /The card processing fee of €0\.31 is non-refundable\./);
  assert.match(refundText("partial_refund", "el", { paid: "122,31 €", refund: "61,00 €", percent: 50, fee: "0,31 €" }), /61,00 € από 122,31 €\. Η χρέωση επεξεργασίας κάρτας 0,31 € δεν επιστρέφεται\./);
  for (const lang of ["el", "en", "fr", "de", "it", "es"]) assert.match(refundText("refund", lang, { paid: "x", refund: "y", fee: "0.31" }), /0\.31/, lang);
  assert.doesNotMatch(refundText("no_refund", "en", { paid: "€122.31", fee: "€0.31" }), /card processing/, "nothing comes back: nothing to explain");
  assert.equal(refundText("refund", "en", { paid: "€100.00", refund: "€100.00" }), refundText("refund", "en", { paid: "€100.00" }), "no fee: unchanged text");
  const worker = readFileSync("scripts/run-message-automations.mjs", "utf8");
  assert.match(worker, /fee:Number\(payload\.cardFeeCents\)>0\?money\(Number\(payload\.cardFeeCents\)\):undefined/);
});

test("guestChangePolicy («Η κράτησή μου»): refund of paid − fee; channel bookings unaffected", () => {
  const x = { status: "confirmed", checkIn: "2027-07-20", today: "2027-07-01", ratePlanKey: "flexible", cancellationDays: 7, totalCents: 12231, balanceCents: 0 };
  const p = guestChangePolicy({ ...x, cardFeeCents: 31 });
  assert.equal(p.refundCents, 12200);
  assert.equal(p.cardFeeCents, 31);
  assert.equal(guestChangePolicy({ ...x, refundPercent: 50, cardFeeCents: 31 }).refundCents, 6100);
  assert.equal(guestChangePolicy({ ...x, channelBooking: true, cardFeeCents: 31 }).cardFeeCents, 0);
  assert.equal(guestChangePolicy(x).refundCents, 12231);
});

test("refundDue (staff refund due): refundable = paid − fee; already refunded in full (before the rule) → nothing due", () => {
  const x = { status: "cancelled", paymentsCents: 12231, refundsCents: 0, ratePolicy: "flexible", cancellationDays: 7, refundPercent: null, checkIn: "2027-07-20", cancelledOn: "2027-07-01" };
  assert.deepEqual(refundDue({ ...x, cardFeeCents: 31 }), { dueCents: 12200, refundableCents: 12200, retainedCents: 31, refundedCents: 0, outcome: "refund", cardFeeCents: 31 });
  assert.equal(refundDue({ ...x, refundsCents: 12231, cardFeeCents: 31 }).dueCents, 0);
  assert.equal(refundDue({ ...x, refundPercent: 50, cardFeeCents: 31 }).dueCents, 6100);
});

async function seed(q: (s: string, p?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>, x: { ref: string; channel?: string; external?: string | null; status?: string; checkIn?: string }) {
  const checkIn = x.checkIn ?? "2099-07-20";
  const id = Number((await q(`INSERT INTO bookings(owner_id,reference,guest_name,guest_email,check_in,check_out,status,total_cents,balance_cents,created_at,folio_initialized_at,rate_policy,cancellation_days,cancelled_at,channel,external_channel) VALUES($1,$2,'A B','a@example.com',$3,$4,$5,12231,0,1,1,'flexible',7,$6,$7,$8) RETURNING id`,
    [o, x.ref, checkIn, checkIn.replace(/-20$/, "-21"), x.status ?? "cancelled", x.status === "confirmed" ? null : Date.parse("2099-07-01T09:00:00Z"), x.channel ?? "direct", x.external ?? null])).rows[0].id);
  await q(`INSERT INTO booking_nightly_rates(owner_id,booking_id,stay_date,amount_cents,original_cents,payer,updated_at) VALUES($1,$2,$3,12200,12200,'guest',1)`, [o, id, checkIn]);
  await q(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,category,description,amount_cents,payer,payment_method,receipt_reference,actor_id,created_at) VALUES($1,$2,'charge','fee',$3,31,'guest',NULL,NULL,'online',1),($1,$2,'payment','other','Stripe online',-12231,'guest','stripe',$4,'online',2)`, [o, id, FEE_LINE, `pi_${x.ref}`]);
  return id;
}

test("DB: reservation «Προς επιστροφή», the refunds-due list, the cancellation message payload and the Stripe refund button keep the fee", async () => {
  const db = await freshDb();
  harness.db = db;
  const q = db.query;
  const direct = await seed(q, { ref: "DIR" });
  const ota = await seed(q, { ref: "OTA", channel: "booking.com", external: "booking" });
  const { refundDueView, refundsDueList } = loadModule("lib/refund-due.ts");
  const { folioView } = loadModule("lib/folio-db.ts");
  const view = async (id: number) => {
    const b = (await q(`SELECT * FROM bookings WHERE id=$1`, [id])).rows[0];
    return refundDueView(b, await folioView({ query: q }, o, b as never), Date.parse("2099-07-01T10:00:00Z"));
  };
  const v = await view(direct);
  assert.equal(v.dueCents, 12200, "before: 122,31 €");
  assert.equal(v.cardFeeCents, 31);
  const list = await refundsDueList({ query: q }, o, Date.parse("2099-07-01T10:00:00Z"));
  const row = list.find((r: { id: number }) => r.id === direct);
  assert.equal(row.dueCents, 12200);
  assert.equal(row.cardFeeCents, 31);
  // a channel booking (money the hotel took by card itself): the fee rule does not apply
  const otaRow = list.find((r: { id: number }) => r.id === ota);
  assert.equal(otaRow.dueCents, 12231);
  assert.equal(otaRow.cardFeeCents, 0);
  assert.equal((await view(ota)).dueCents, 12231);
  const { cancellationPayload } = loadModule("lib/guest-messages.ts");
  const b = (await q(`SELECT * FROM bookings WHERE id=$1`, [direct])).rows[0];
  const pay = cancellationPayload({ ...b, balance_cents: 0, card_fee_cents: 31 }, "hotel", null, "2099-07-01");
  assert.equal(pay.refundCents, 12200);
  assert.equal(pay.cardFeeCents, 31);
  assert.equal(cancellationPayload({ ...b, channel: "booking.com", external_channel: "booking", card_fee_cents: 31 }, "hotel", null, "2099-07-01").refundCents, 12231, "channel bookings unaffected");
  const { stripePaymentsOfBooking } = loadModule("lib/stripe-refunds.ts");
  const [p] = await stripePaymentsOfBooking({ query: q }, o, direct);
  assert.equal(p.paidCents, 12231);
  assert.equal(p.refundableCents, 12200, "the Stripe refund button suggests and allows at most 122,00 €");
  assert.equal(p.cardFeeKeptCents, 31);
  const [po] = await stripePaymentsOfBooking({ query: q }, o, ota);
  assert.equal(po.refundableCents, 12231);
  assert.match(readFileSync("app/api/pms/reservations/[id]/route.ts", "utf8"), /cancellationPayload\(await feeOf\(\),/);
});

test("guest self-cancel («Η κράτησή μου»): refund 122,00 € of 122,31 €, the fee named to the guest and to the hotel", async () => {
  const db = await freshDb();
  harness.db = db;
  const q = db.query;
  const checkIn = new Date(Date.now() + 60 * 86_400_000).toISOString().slice(0, 10);
  const id = await seed(q, { ref: "SELF", status: "confirmed", checkIn });
  const { hashToken } = loadModule("lib/security/tokens.ts");
  await q(`INSERT INTO booking_manage_tokens(owner_id,booking_id,token_hash,status,expires_at,created_by,created_at) VALUES($1,$2,$3,'active',$4,'guest',$5)`, [o, id, hashToken("t".repeat(40)), Date.now() + 3_600_000, Date.now()]);
  const guest = loadModule("lib/guest-self-service.ts");
  const before = guest.policyFor({ ...(await guest.bookingForToken({ query: q }, "t".repeat(40))) });
  assert.equal(before.refundCents, 12200);
  assert.equal(before.cardFeeCents, 31);
  const r = await guest.cancelBooking("t".repeat(40));
  assert.equal(r.refundCents, 12200);
  assert.equal(r.cardFeeCents, 31);
  const note = (await q(`SELECT title_el FROM pms_notifications WHERE owner_id=$1 AND title_el LIKE 'Ακύρωση από τον επισκέπτη%'`, [o])).rows[0];
  assert.match(String(note?.title_el), /ΕΠΙΣΤΡΟΦΗ €122\.00 \(δωρεάν ακύρωση · η χρέωση επεξεργασίας κάρτας €0\.31 δεν επιστρέφεται\)/);
  const msg = (await q(`SELECT payload_json FROM message_deliveries WHERE booking_id=$1 AND event_key='cancellation'`, [id])).rows[0];
  assert.equal(JSON.parse(String(msg.payload_json)).cardFeeCents, 31);
});

test("before booking (6 languages): booking form summary line and the policy text; «Η κράτησή μου» cancellation text", () => {
  for (const lang of bookingLanguages) {
    assert.ok(bookingText[lang].cardFeeNonRefundable, lang);
    assert.ok(guestText[lang].cardFeeKept.includes("{amount}"), lang);
  }
  assert.equal(bookingText.en.cardFeeNonRefundable, "The card processing fee is non-refundable.");
  const form = readFileSync("app/book/booking-form.tsx", "utf8");
  assert.match(form, /\{cardFee>0&&<small data-card-fee-non-refundable>\{t\.cardFeeNonRefundable\}<\/small>\}/);
  assert.match(form, /fee\?\.mode==="charge"&&Number\(data\.cardPayment\.fee\.value\)>0\)text=`\$\{text\}\\n\\n\$\{t\.cardFeeNonRefundable\}`/);
  const manage = readFileSync("app/manage-booking/manage-booking.tsx", "utf8");
  assert.match(manage, /p\.freeCancellation&&Number\(p\.cardFeeCents\)>0\?` \$\{t\.cardFeeKept/);
  assert.match(readFileSync("app/pms/refunds-due-list.tsx", "utf8"), /refunds\.cardFeeKept/);
  assert.match(readFileSync("app/pms/reservations/[id]/folio-panel.tsx", "utf8"), /cardFeeKeptCents > 0 && <p className="hint"/);
});
