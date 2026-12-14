import assert from "node:assert/strict";
import test from "node:test";
import { chargeMode, isClimateFee } from "../lib/climate-fee.ts";

test("climate fee is recognised in any case or language and charged per room per night", () => {
  for (const name of ["Τέλος Ανθεκτικότητας στην Κλιματική Κρίση", "ΤΕΛΟΣ ΑΝΘΕΚΤΙΚΟΤΗΤΑΣ", "Climate Crisis Resilience Fee", "Taxe de résilience"]) {
    assert.equal(chargeMode({ name, calculation_mode: "per_booking" }), "per_room_night", name);
  }
  assert.equal(isClimateFee({ name: "Fee", name_translations_json: '{"el":"Τέλος κλιματικής κρίσης"}' }), true);
  assert.equal(isClimateFee({ category: "climate_tax", name: "x" }), true);
  assert.equal(chargeMode({ name: "Cleaning fee", calculation_mode: "per_booking" }), "per_booking");
});

test("R21B NIT: the «κλιματ» stem never matches air-conditioning («κλιματισμός», Klimaanlage); the climate fee still does", () => {
  for (const name of ["Κλιματισμός", "ΚΛΙΜΑΤΙΣΜΟΣ", "Χρέωση κλιματισμού", "Klimaanlage"]) assert.equal(isClimateFee({ name }), false, name);
  for (const name of ["Τέλος κλιματικής ανθεκτικότητας", "ΚΛΙΜΑΤΙΚΗ ΚΡΙΣΗ", "Κλιματικό τέλος", "Klimaresilienzgebühr", "Climate fee"]) assert.equal(isClimateFee({ name }), true, name);
  assert.equal(isClimateFee({ name: "Κλιματισμός", name_el: "Τέλος κλιματικής κρίσης" }), true, "another of its names is the climate fee");
});
