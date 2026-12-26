// v208 (owner 26/12/2026): pure parts of the next update — closed periods («Κλείσιμο κρατήσεων για περίοδο»), the
// reception form's input rules and dates in words, the catalog translation badge, the closed-period texts of the booking
// engine (6 languages), «1 night» singular / plural, and the chat context of a closed period.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CLOSED_PERIOD_KIND, addDays, closedBlocks, closedNights, closedStay, firstOpenStay, isClosedPeriod } from "../scripts/closed-periods-core.mjs";
import { centsToInput, parseEuroAmount, stayInWords, validLocalPhone, validStoredPhone } from "../lib/reception-input-core.ts";
import { missingLanguages, rowTranslationGaps } from "../lib/translation-gaps.ts";
import { bookingText, closedNoticeText, nightsLabel } from "../lib/booking-i18n.ts";
import { checkoutErrorKey, checkoutErrorText, CHECKOUT_ERROR_TEXT } from "../lib/booking-errors-core.ts";
import { serverContext } from "../lib/assistant-context-core.ts";

const period = (starts_on: string, ends_on: string, extra: Record<string, unknown> = {}) => ({ kind: CLOSED_PERIOD_KIND, active: 1, stop_sell: 1, starts_on, ends_on, guest_message: null, ...extra });

test("closed periods: only active closed_period stop-sell rows count; touching periods merge", () => {
  assert.equal(isClosedPeriod(period("2027-01-01", "2027-03-31")), true);
  assert.equal(isClosedPeriod(period("2027-01-01", "2027-03-31", { active: 0 })), false, "switched off");
  assert.equal(isClosedPeriod(period("2027-01-01", "2027-03-31", { kind: null })), false, "an ordinary stop sell rule is not a closure");
  assert.equal(isClosedPeriod(period("2027-03-31", "2027-01-01")), false, "reversed dates");
  const blocks = closedBlocks([period("2027-02-01", "2027-03-31", { guest_message: "Ανοίγουμε τον Απρίλιο" }), period("2027-01-01", "2027-01-31")]);
  assert.deepEqual(blocks.map((b) => [b.from, b.to]), [["2027-01-01", "2027-03-31"]]);
  assert.equal(blocks[0].message, "Ανοίγουμε τον Απρίλιο", "the first message of the merged block is kept");
});

test("closed periods: a stay touching any closed night is closed; check-out on the reopening day is open", () => {
  const p = [period("2027-01-01", "2027-03-31", { guest_message: "Χειμερινό κλείσιμο" })];
  assert.equal(closedStay(p, "2026-12-30", "2027-01-01"), null, "leaves the morning the closure starts");
  assert.equal(closedStay(p, "2027-04-01", "2027-04-03"), null, "arrives on the reopening day");
  const s = closedStay(p, "2026-12-31", "2027-01-02");
  assert.ok(s);
  assert.equal(s.from, "2027-01-01");
  assert.equal(s.to, "2027-03-31");
  assert.equal(s.reopensOn, "2027-04-01");
  assert.equal(s.message, "Χειμερινό κλείσιμο");
  assert.deepEqual(closedNights(p, "2027-03-30", "2027-04-02"), ["2027-03-30", "2027-03-31"]);
  assert.equal(addDays("2027-02-28", 1), "2027-03-01");
});

test("closed periods: the first open dates of the same length start on the reopening day (or the next free gap)", () => {
  const p = [period("2027-03-01", "2027-03-10"), period("2027-03-13", "2027-03-31")];
  assert.deepEqual(firstOpenStay(p, "2027-03-05", 2, "2027-01-01"), { checkIn: "2027-03-11", checkOut: "2027-03-13" });
  assert.deepEqual(firstOpenStay(p, "2027-03-05", 3, "2027-01-01"), { checkIn: "2027-04-01", checkOut: "2027-04-04" }, "a 3-night stay does not fit the 2-night gap");
  assert.deepEqual(firstOpenStay([], "2027-03-05", 2, "2027-01-01"), { checkIn: "2027-03-05", checkOut: "2027-03-07" });
});

test("reception input: amounts with up to 2 decimals (comma or dot), digits-only phone with + at the start", () => {
  assert.equal(parseEuroAmount("120"), 12000);
  assert.equal(parseEuroAmount("120,5"), 12050);
  assert.equal(parseEuroAmount("120.55"), 12055);
  for (const bad of ["", "12a", "1.000,00", "-5", "1,234", "12.345", "€10", "1e3"]) assert.equal(parseEuroAmount(bad), null, bad);
  assert.equal(parseEuroAmount("", true), 0, "an optional amount may be empty");
  assert.equal(centsToInput(12050), "120.50");
  assert.equal(validLocalPhone("6912345678"), true);
  assert.equal(validLocalPhone("+30 691 234 5678"), true);
  assert.equal(validLocalPhone(""), true);
  for (const bad of ["69-123", "abc123", "69+1234", "(210)1234"]) assert.equal(validLocalPhone(bad), false, bad);
  assert.equal(validStoredPhone("+306912345678"), true);
  assert.equal(validStoredPhone("+30 abc"), false);
});

test("reception: the stay in words next to the date inputs («Παρ 5 Μαρτίου 2027 → Κυρ 7 Μαρτίου 2027 · 2 νύχτες»)", () => {
  assert.equal(stayInWords("2027-03-05", "2027-03-07", "el-GR", ["νύχτα", "νύχτες"]), "Παρ 5 Μαρτίου 2027 → Κυρ 7 Μαρτίου 2027 · 2 νύχτες");
  assert.equal(stayInWords("2027-03-05", "2027-03-06", "el-GR", ["νύχτα", "νύχτες"])?.endsWith("· 1 νύχτα"), true);
  assert.equal(stayInWords("2027-03-07", "2027-03-05", "el-GR", ["νύχτα", "νύχτες"]), null);
  assert.equal(stayInWords("", "2027-03-05", "el-GR", ["νύχτα", "νύχτες"]), null);
});

test("catalog: a missing text in one of the 6 languages is flagged (empty, a copy of the Greek, or Greek letters)", () => {
  assert.deepEqual(missingLanguages("Πρωινό", "Breakfast", { fr: "Petit-déjeuner", de: "Frühstück", it: "Colazione", es: "Desayuno" }), []);
  assert.deepEqual(missingLanguages("Πρωινό", "Πρωινό", "{}"), ["en", "fr", "de", "it", "es"]);
  assert.deepEqual(missingLanguages("Πρωινό", "Breakfast", JSON.stringify({ fr: "Petit-déjeuner", de: "Frühstück", it: "Πρωινό", es: "" })), ["it", "es"]);
  assert.deepEqual(missingLanguages("", "", "{}"), [], "an empty new row is not flagged");
  const row = { name_el: "Πρωινό", name_en: "Breakfast", name_translations_json: JSON.stringify({ fr: "a", de: "b", it: "c", es: "d" }), description_el: "Μπουφές", description_en: "", description_translations_json: "{}" };
  assert.deepEqual(rowTranslationGaps(row), ["en", "fr", "de", "it", "es"], "the description counts too");
});

test("booking engine texts: closed notice, «1 night» and price changed exist in all 6 languages", () => {
  for (const lang of ["el", "en", "fr", "de", "it", "es"] as const) {
    const t = bookingText[lang];
    for (const k of ["nightOne", "nightMany", "oneNightBadge", "oneNightLine", "oneNightTitle", "oneNightNotice", "priceChanged", "priceChangedContinue", "closedTitle", "closedText", "closedSuggest", "closedUseDates"] as const) assert.ok(String(t[k]).trim().length > 0, `${lang}.${k}`);
    assert.match(nightsLabel(lang, 1), /^1 \S+/);
    assert.notEqual(nightsLabel(lang, 1).slice(2), nightsLabel(lang, 2).slice(2), `${lang}: singular differs from plural`);
    assert.ok(CHECKOUT_ERROR_TEXT[lang].hotelClosed.length > 20, lang);
  }
  assert.equal(nightsLabel("en", 1), "1 night");
  assert.equal(nightsLabel("en", 3), "3 nights");
  const el = closedNoticeText("el", { from: "2027-01-01", to: "2027-03-31", reopensOn: "2027-04-01", message: "Καλό χειμώνα!", suggestion: { checkIn: "2027-04-01", checkOut: "2027-04-03" } });
  assert.match(el, /1 Απριλίου 2027/);
  assert.match(el, /Καλό χειμώνα!/);
  assert.deepEqual({ ...checkoutErrorKey(409, "HOTEL_CLOSED") }, { key: "hotelClosed", refresh: true });
  assert.ok(checkoutErrorText("en", "hotelClosed", "x").length > 20);
});

test("chat context: a closed period is stated with the reopening day and the first open dates", () => {
  const text = serverContext({ checkIn: "2027-01-10", checkOut: "2027-01-12", adults: 2, children: 0, rooms: 1 } as never, { nights: 2, rooms: [], closed: { from: "2027-01-01", to: "2027-03-31", reopensOn: "2027-04-01", message: "", suggestion: { checkIn: "2027-04-01", checkOut: "2027-04-03" } } }, "");
  assert.match(text, /CLOSED FOR BOOKINGS from 2027-01-01 to 2027-03-31/);
  assert.match(text, /reopens on 2027-04-01/);
  assert.match(text, /2027-04-01 to 2027-04-03/);
});

test("catalog (review 26/12/2026): json.el / json.en count as the Greek / English text; a Greek name inside a translation is fine", async () => {
  const { mostlyGreek } = await import("../lib/translation-gaps.ts");
  // translated through ⚙️ Μεταφράσεις only (name_en empty): no false badge, as translatedText reads json.en first
  assert.deepEqual(missingLanguages("Πρωινό", "", { en: "Breakfast", fr: "Petit-déjeuner", de: "Frühstück", it: "Colazione", es: "Desayuno" }), []);
  assert.deepEqual(missingLanguages("", "Breakfast", { el: "Πρωινό", fr: "Petit-déjeuner", de: "Frühstück", it: "Colazione", es: "Desayuno" }), [], "json.el is the Greek");
  // a Greek word / letter inside an otherwise translated text is not a missing translation …
  const greekName = { fr: "Suite Αφροδίτη avec vue sur la mer", de: "Suite Αφροδίτη mit Meerblick", it: "Suite Αφροδίτη con vista mare", es: "Suite Αφροδίτη con vistas al mar" };
  assert.deepEqual(missingLanguages("Σουίτα Αφροδίτη", "Aphrodite suite", greekName), []);
  // … a mostly Greek text or a copy of the Greek is
  assert.deepEqual(missingLanguages("Σουίτα Αφροδίτη", "Aphrodite suite", { ...greekName, de: "Σουίτα Αφροδίτη θέα" }), ["de"]);
  assert.deepEqual(missingLanguages("Σουίτα Αφροδίτη", "Aphrodite suite", { ...greekName, es: "Σουίτα Αφροδίτη" }), ["es"]);
  assert.equal(mostlyGreek("Suite Αφροδίτη"), false);
  assert.equal(mostlyGreek("Σουίτα Αφροδίτη suite"), true);
  assert.equal(mostlyGreek("123 €"), false);
});
