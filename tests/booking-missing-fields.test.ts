import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { MISSING_TITLE, missingFieldLabel } from "../scripts/missing-fields-core.mjs";

test("missing-field names exist for every required booking field in 6 languages", () => {
  for (const lang of ["el", "en", "fr", "de", "it", "es"]) {
    assert.ok(MISSING_TITLE[lang]);
    for (const f of ["firstName", "lastName", "email", "phoneLocal", "country", "access", "policy"]) assert.notEqual(missingFieldLabel(lang, f), f, `${lang}/${f}`);
  }
  assert.equal(missingFieldLabel("el", "policy"), "Αποδοχή πολιτικής κρατήσεων και ακυρώσεων");
  assert.equal(missingFieldLabel("el", "email", true), "Email (μη έγκυρη διεύθυνση)");
});

test("booking form: custom validation lists what is missing above the pay button and focuses the first", () => {
  const src = readFileSync("app/book/booking-form.tsx", "utf8");
  assert.match(src, /className="guestForm" noValidate onSubmit=\{e=>\{const miss=missingFields/);
  assert.match(src, /e\.preventDefault\(\);miss\.first\?\.scrollIntoView/);
  assert.match(src, /className="missingFields" role="alert"/);
  const helper = readFileSync("app/book/missing-fields.ts", "utf8");
  assert.match(helper, /aria-invalid/);
  // required attributes stay (server also validates)
  for (const n of ["firstName", "lastName", "email", "phoneLocal", "policy"]) assert.match(src, new RegExp(`name="${n}"[^>]*required`));
});
