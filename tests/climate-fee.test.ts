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

test("R22B LOW-1: positive climate-fee stems only — no air-conditioning word in any language is the climate fee; every climate-fee name used in seed data / tests still is", () => {
  for (const name of ["κλιματιστικό", "Κλιματιστικό δωματίου", "κλιματιζόμενο", "Κλιματιζόμενο δωμάτιο", "κλιματισμός", "Klimaanlage", "Klimagerät", "Klimatisierung", "klimatyzacja", "klimatizace", "climatisation", "Climatización", "air condition", "Air conditioning", "A/C"]) {
    assert.equal(isClimateFee({ name }), false, name);
    assert.equal(chargeMode({ name, calculation_mode: "per_booking" }), "per_booking", name);
  }
  for (const name of ["Climate resilience fee", "Climate Crisis Resilience Fee", "Τέλος ανθεκτικότητας στην κλιματική κρίση", "Τέλος Ανθεκτικότητας στην Κλιματική Κρίση", "ΤΕΛΟΣ ΑΝΘΕΚΤΙΚΟΤΗΤΑΣ", "Τέλος ανθεκτικότητας 3 νύχτες", "Τέλος κλιματικής κρίσης", "Κλιματικό τέλος", "Klimaresilienzgebühr", "Klimaabgabe", "Taxe de résilience", "Taxe climatique", "Tassa climatica", "Tasa climática", "Opłata klimatyczna", "Klimatický poplatek", "climate fee"]) {
    assert.equal(isClimateFee({ name }), true, name);
    assert.equal(chargeMode({ name, calculation_mode: "per_booking" }), "per_room_night", name);
  }
});

test("R23 N2: German climate-fee names are the climate fee; «climate control» / «climate-controlled» never are", () => {
  for (const name of ["Klimasteuer", "Klimagebühr", "Klimagebuhr", "KLIMAGEBÜHR", "Klimataxe", "Klimaabgabe", "Klimaresilienzgebühr"]) {
    assert.equal(isClimateFee({ name }), true, name);
    assert.equal(chargeMode({ name, calculation_mode: "per_booking" }), "per_room_night", name);
  }
  for (const name of ["Climate control", "climate-controlled", "Climate-controlled storage", "CLIMATE CONTROL", "Klimaanlage", "Klimagerät"]) {
    assert.equal(isClimateFee({ name }), false, name);
    assert.equal(chargeMode({ name, calculation_mode: "per_night" }), "per_night", name);
  }
  // every climate-fee name in seed data / tests still matches
  for (const name of ["Climate resilience fee", "Climate Crisis Resilience Fee", "Climate crisis resilience fee", "Climate fee", "climate fee", "Climate tax", "Climate levy"]) assert.equal(isClimateFee({ name }), true, name);
});
