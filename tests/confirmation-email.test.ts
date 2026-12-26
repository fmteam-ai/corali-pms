// The booking-confirmation e-mail is designed like the thank-you page (scripts/confirmation-email-core.mjs), and the
// WhatsApp confirmation carries the room type once Meta has approved the new template.
import assert from "node:assert/strict";
import test from "node:test";
import { CONFIRMATION_TEXT, confirmationRows, firstNameOf, renderConfirmationEmail, roomLabel } from "../scripts/confirmation-email-core.mjs";
import { paymentResultText } from "../lib/payment-result-i18n.ts";
import { whatsappVariables } from "../scripts/automation-core.mjs";
import { LEGACY_WHATSAPP_TEMPLATE_NAMES, whatsappTemplateSuggestions } from "../scripts/email-brand-core.mjs";

const facts = { reference: "CR-2026-8DFA21D9", fullName: "Geo Test", checkIn: "2027-01-26", checkOut: "2027-01-31", adults: 2, children: 0, roomTypes: ["Deluxe Double Room, 2nd Floor"], paymentMode: "paid" as const, paidCents: 25551, totalCents: 51102, balanceCents: 25551 };

test("same wording as the thank-you page, in all six languages", () => {
  for (const lang of ["el", "en", "fr", "de", "it", "es"] as const) {
    const page = paymentResultText[lang] as Record<string, string>, mail = CONFIRMATION_TEXT[lang] as Record<string, string>;
    for (const k of Object.keys(mail)) if (k !== "room") assert.equal(mail[k], page[k], `${lang}.${k}`);
    assert.ok(mail.room.trim(), `${lang}.room`);
  }
});

test("the e-mail shows what the page shows: thanks, ticket, stay, guests, room, paid, balance, buttons", () => {
  const html = renderConfirmationEmail({ subject: "Your reservation", lang: "en", brand: { phone: "+30 22840 00000" }, logoUrl: "https://booking.example/hotel-corali-logo.png", facts, manageUrl: "https://booking.example/manage-booking?lang=en&ref=CR-2026-8DFA21D9" });
  for (const s of ["Thank you, Geo!", "CR-2026-8DFA21D9", "Booking number", "Tue, 26 January 2027", "Sun, 31 January 2027", "5 nights", "2 adults", "Deluxe Double Room, 2nd Floor", "€255.51", "Balance at the hotel", "My booking", "Back to the website", "See you soon in Paros!", "hotel-corali-logo.png", "manage-booking?lang=en&amp;ref=CR-2026-8DFA21D9", "+30 22840 00000"]) assert.ok(html.includes(s), s);
  assert.ok(!html.includes("undefined") && !html.includes("NaN"));
});

test("payment variants, missing facts and escaping", () => {
  const rows = (f: object) => confirmationRows({ ...facts, ...f }, "el").map((r) => `${r.key}=${r.value.replace(/\s/g, " ")}`);
  assert.ok(rows({ paymentMode: "authorized", heldCents: 10000 }).includes("held=100,00 €"));
  assert.ok(!rows({ paymentMode: "authorized", heldCents: 0 }).some((r) => /^(held|paid)=/.test(r)), "no «held 0,00 €» and never «paid» for a hold");
  assert.ok(rows({ paymentMode: "card_saved" }).includes("guarantee=Δεν έγινε χρέωση"));
  assert.ok(rows({ paymentMode: "checking" }).includes("paid=Η πληρωμή ελέγχεται"));
  assert.ok(rows({ balanceCents: 0 }).includes("total=511,02 €"));
  assert.deepEqual(confirmationRows({}, "en"), []);
  // A phone/OTA booking with nothing paid yet: no green «Paid 0,00 €»; a zero total is not shown either.
  assert.deepEqual(rows({ paidCents: 0, balanceCents: 51102 }).filter((r) => r.startsWith("paid") || r.startsWith("balance")), ["balance=511,02 €"]);
  assert.ok(!rows({ paidCents: 0, balanceCents: 0, totalCents: 0 }).some((r) => /^(paid|total|balance)=/.test(r)));
  const bare = renderConfirmationEmail({ lang: "xx", brand: {}, facts: {} });
  assert.ok(bare.includes("Thank you!") && !bare.includes("Booking number") && !bare.includes("manage-booking"));
  const evil = renderConfirmationEmail({ lang: "en", brand: { name: "<b>H</b>" }, facts: { ...facts, fullName: "<script>x</script>", roomTypes: ["<img src=x>"] } });
  assert.ok(!evil.includes("<script>") && !evil.includes("<img src=x>") && !evil.includes("<b>H</b>"));
  assert.equal(firstNameOf("  Maria  Papadopoulou "), "Maria");
  assert.equal(roomLabel(["Double", " Double ", "", "Suite"]), "Double · Suite");
});

test("the hotel's own confirmation text appears in the e-mail; the default text (shown by the design) does not", async () => {
  const { DEFAULT_CONFIRMATION_BODIES, isDefaultConfirmationBody } = await import("../scripts/confirmation-email-core.mjs");
  const { defaultTemplates } = await import("../lib/message-templates.ts");
  assert.deepEqual([...DEFAULT_CONFIRMATION_BODIES].sort(), Object.values(defaultTemplates.confirmation).map((t) => t.body).sort());
  for (const body of DEFAULT_CONFIRMATION_BODIES) assert.ok(isDefaultConfirmationBody(`  ${body.replace(/ /g, "  ")}\n`));
  assert.ok(isDefaultConfirmationBody(""));
  assert.ok(!isDefaultConfirmationBody("Free parking behind the hotel."));
  const html = renderConfirmationEmail({ lang: "en", brand: {}, facts, message: "Parking: behind the hotel.\nGate code <1234>\n\nSee you & bye" });
  assert.ok(html.includes("Parking: behind the hotel.<br>Gate code &lt;1234&gt;</p>") && html.includes("See you &amp; bye</p>"));
  assert.ok(!renderConfirmationEmail({ lang: "en", brand: {}, facts }).includes("#efe3cf"), "no empty message box");
});

test("WhatsApp: the room type only with the new approved template; the older one keeps its three variables", () => {
  const v = { reference: "CR-1", checkIn: "a", checkOut: "b", room: "Deluxe Double" };
  assert.deepEqual(whatsappVariables("confirmation", v, "booking_confirmation_room"), ["CR-1", "Deluxe Double", "a", "b"]);
  assert.deepEqual(whatsappVariables("confirmation", { ...v, room: "" }, "booking_confirmation_room"), ["CR-1", "-", "a", "b"]);
  assert.deepEqual(whatsappVariables("confirmation", v, "booking_confirmation"), ["CR-1", "a", "b"]);
  assert.deepEqual(whatsappVariables("confirmation", v), ["CR-1", "a", "b"]);
  const s = whatsappTemplateSuggestions({}).find((x) => x.event === "confirmation")!;
  assert.equal(s.name, "booking_confirmation_room");
  assert.ok(s.texts.el!.includes("Δωμάτιο: {{2}}") && s.texts.en!.includes("Room: {{2}}"));
  assert.ok(LEGACY_WHATSAPP_TEMPLATE_NAMES.includes("booking_confirmation"));
});

test("facts from the database: this booking only (each room has its own confirmation), names in the guest's language, what was paid", async () => {
  const { PGlite } = await import("@electric-sql/pglite");
  const { readFileSync } = await import("node:fs");
  const { loadConfirmationFacts } = await import("../scripts/confirmation-email-core.mjs");
  const d = new PGlite();
  await d.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const q = (t: string, v: unknown[]) => d.query(t, v) as Promise<{ rows: Record<string, unknown>[] }>;
  await d.exec(`INSERT INTO room_categories(id,owner_id,name_el,name_en,name_translations_json,created_at,updated_at) VALUES (7,'h','Δίκλινο Deluxe','Deluxe Double','{"fr":"Chambre Double Deluxe"}',1,1);
    INSERT INTO rooms(id,owner_id,code,room_type,category_id) VALUES (1,'h','112','Double Sea View',7),(2,'h','113','Suite',NULL),(3,'h','114','Triple',NULL);
    INSERT INTO bookings(id,owner_id,reference,guest_name,room_id,check_in,check_out,status,total_cents,balance_cents,adults,children,booking_session_id,created_at) VALUES
     (10,'h','CR-A','Anna Smith',1,'2027-01-26','2027-01-31','confirmed',50000,25000,2,0,900,1),
     (11,'h','CR-B','Anna Smith',2,'2027-01-26','2027-01-31','confirmed',30000,0,1,1,900,1),
     (12,'h','CR-C','Anna Smith',3,'2027-01-26','2027-01-31','cancelled',20000,20000,3,0,900,1),
     (13,'other','CR-X','Other',1,'2027-01-26','2027-01-31','confirmed',99900,0,2,0,900,1),
     (14,'h','CR-D','Solo',NULL,'2027-02-01','2027-02-03','confirmed',10000,10000,1,0,NULL,1);
    UPDATE bookings SET external_room_type='OTA Studio' WHERE id=14;`);
  const b = { id: 10, reference: "CR-A", guest_name: "Anna Smith", check_in: "2027-01-26", check_out: "2027-01-31" };
  const el = await loadConfirmationFacts(q, "h", b, "el");
  assert.deepEqual(el && { rooms: el.roomTypes, adults: el.adults, children: el.children, total: el.totalCents, balance: el.balanceCents, paid: el.paidCents, mode: el.paymentMode },
    { rooms: ["Δίκλινο Deluxe"], adults: 2, children: 0, total: 50000, balance: 25000, paid: 25000, mode: "paid" });
  assert.deepEqual((await loadConfirmationFacts(q, "h", b, "fr"))?.roomTypes, ["Chambre Double Deluxe"]);
  assert.deepEqual((await loadConfirmationFacts(q, "h", b, "de"))?.roomTypes, ["Deluxe Double"]);
  assert.deepEqual((await loadConfirmationFacts(q, "h", { ...b, id: 14 }, "en"))?.roomTypes, ["OTA Studio"]);
  assert.equal(await loadConfirmationFacts(q, "h", { ...b, id: 999 }, "en"), null);
  await d.exec(`INSERT INTO payment_transactions(owner_id,booking_id,provider,status,amount_cents,created_at) VALUES ('h',11,'stripe','authorized',12000,1)`);
  // The checkout's one transaction sits on one room; every room of the stay shows it held, with its own share.
  const held = await loadConfirmationFacts(q, "h", b, "en");
  assert.deepEqual(held && { mode: held.paymentMode, held: held.heldCents }, { mode: "authorized", held: 25000 });
  const other = await loadConfirmationFacts(q, "h", { ...b, id: 11, reference: "CR-B" }, "en");
  assert.deepEqual(other && { rooms: other.roomTypes, adults: other.adults, children: other.children, mode: other.paymentMode, held: other.heldCents }, { rooms: ["Suite"], adults: 1, children: 1, mode: "authorized", held: 30000 });
  assert.ok(!confirmationRows(other!, "en").some((r) => r.key === "paid"), "a hold is never shown as paid");
  assert.equal((await loadConfirmationFacts(q, "h", { ...b, id: 14 }, "en"))?.paymentMode, "paid", "a booking outside the stay is not affected");
  await d.exec(`INSERT INTO payment_transactions(owner_id,booking_id,provider,status,amount_cents,created_at) VALUES ('h',10,'stripe','unknown',1,1)`);
  assert.equal((await loadConfirmationFacts(q, "h", b, "en"))?.paymentMode, "checking");
  assert.equal((await loadConfirmationFacts(q, "h", { ...b, id: 11 }, "en"))?.paymentMode, "checking");
  await d.close();
});
