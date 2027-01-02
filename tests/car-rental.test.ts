import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { CAR_RENTAL_TEXT, carRental, carRentalUrl } from "../scripts/car-rental-core.mjs";
import { renderConfirmationEmail } from "../scripts/confirmation-email-core.mjs";

const EL = "https://www.discovercars.com/gr/greece/paros?a_aid=paroscars&currency=eur";
const EN = "https://www.discovercars.com/greece/paros?a_aid=paroscars&currency=eur";

test("car rental (owner 30/12/2026): Greek → Greek DiscoverCars page, every other language → English page, partner code kept", () => {
  assert.equal(carRentalUrl("el"), EL);
  assert.equal(carRentalUrl("el-GR"), EL);
  for (const l of ["en", "fr", "de", "it", "es", "", null, undefined, "xx"]) assert.equal(carRentalUrl(l as string), EN);
  for (const l of ["el", "en", "fr", "de", "it", "es"] as const) {
    const c = CAR_RENTAL_TEXT[l];
    assert.ok(c.title && c.body && c.button, l);
  }
  assert.equal(carRental("de").button, "Mietwagen buchen");
  assert.equal(carRental("zz").title, CAR_RENTAL_TEXT.en.title);
});

test("car rental in the confirmation email: confirmed and modified show the link in the guest's language; an unfinished (pending) booking does not", () => {
  const brand = { name: "Hotel Corali" };
  const el = renderConfirmationEmail({ lang: "el", brand, facts: { reference: "CR-1" } });
  assert.ok(el.includes(EL.replace(/&/g, "&amp;")) || el.includes(EL));
  assert.ok(el.includes("Κλείστε αυτοκίνητο"));
  const fr = renderConfirmationEmail({ lang: "fr", brand, variant: "modified", facts: { reference: "CR-1" } });
  assert.ok(fr.includes(EN.replace(/&/g, "&amp;")) || fr.includes(EN));
  assert.ok(fr.includes("Réserver une voiture"));
  const pending = renderConfirmationEmail({ lang: "en", brand, variant: "pending", facts: { reference: "CR-1" } });
  assert.ok(!pending.includes("discovercars"));
});

test("car rental on the guest pages: My booking (not cancelled / no-show / checked out), online check-in (form + done), thank-you page", () => {
  const manage = readFileSync("app/manage-booking/manage-booking.tsx", "utf8");
  assert.match(manage, /!\["cancelled","no_show","checked_out"\]\.includes\(b\.status\)&&<CarRental lang=\{lang\}\/>/);
  const checkin = readFileSync("app/check-in/form.tsx", "utf8");
  assert.equal(checkin.match(/<CarRental lang=\{lang\}\/>/g)?.length, 2);
  assert.match(readFileSync("app/book/result/result.tsx", "utf8"), /<CarRental lang=\{lang\}\/>/);
  const component = readFileSync("app/manage-booking/car-rental.tsx", "utf8");
  assert.match(component, /target="_blank" rel="noopener sponsored"/);
});

test("night count (owner 02/01/2027): «1 night», not «1 nights», in every guest language", async () => {
  const { nightsLabel } = await import("../scripts/booking-breakdown-core.mjs");
  assert.equal(nightsLabel(1, "en"), "1 night");
  assert.equal(nightsLabel(3, "en"), "3 nights");
  assert.equal(nightsLabel(1, "el"), "1 νύχτα");
  assert.equal(nightsLabel(2, "el"), "2 νύχτες");
  assert.equal(nightsLabel(1, "de"), "1 Nacht");
  assert.equal(nightsLabel(1, "fr"), "1 nuit");
  assert.equal(nightsLabel(1, "it"), "1 notte");
  assert.equal(nightsLabel(1, "es"), "1 noche");
  assert.equal(nightsLabel(1, "xx"), "1 night");
  for (const f of ["app/book/result/result.tsx", "app/check-in/form.tsx"]) assert.doesNotMatch(readFileSync(f, "utf8"), /\{n\} \{t\.nights\}|t\.nightsN\.replace/);
});

test("T20: on phones the assistant button is compact and the page leaves room below the last card", () => {
  const css = readFileSync("app/styles.css", "utf8");
  assert.match(css, /@media \(max-width:720px\)\{\.assistantFab\{[^}]*padding:10px 14px/);
  assert.match(css, /body:has\(\.assistantFab\)\{padding-bottom:76px\}/);
});

test("T20: charge lines use singular / plural («1 νύχτα δωματίου», not «1 νύχτες δωματίου»)", async () => {
  const { chargeUnitLabel } = await import("../scripts/booking-breakdown-core.mjs");
  assert.equal(chargeUnitLabel("el", "per_room_night", 1), "νύχτα δωματίου");
  assert.equal(chargeUnitLabel("el", "per_room_night", 3), "νύχτες δωματίου");
  assert.equal(chargeUnitLabel("en", "per_person", 1), "guest");
  assert.equal(chargeUnitLabel("de", "per_night", 1), "Nacht");
  assert.equal(chargeUnitLabel("el", "per_booking", 1), null);
  assert.match(readFileSync("app/book/booking-form.tsx", "utf8"), /unitLabel\(x\.calculation_mode,Number\(x\.multiplier\)\)/);
});
