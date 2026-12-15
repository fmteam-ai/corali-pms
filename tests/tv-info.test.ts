import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { defaultInfoSections, fillInfo, MAX_INFO_SECTIONS, normalizeInfoSections } from "../lib/tv-info.ts";
import { normalizeTvSettings } from "../lib/tv-core.ts";

test("welcome letter tabs are the default and every default has English and Greek", () => {
  assert.deepEqual(normalizeTvSettings({}).info.map((x) => x.key), ["checkin", "rates", "housekeeping", "reception", "important", "checkout"]);
  for (const s of defaultInfoSections) assert.ok(s.title.en && s.title.el && s.body.en && s.body.el, s.key);
});

test("saved tabs are cleaned: limits, unique keys, an empty list stays empty", () => {
  assert.deepEqual(normalizeInfoSections([]), []);
  const many = Array.from({ length: 15 }, () => ({ key: "dup", icon: "", title: { en: "T", xx: "no" }, body: { en: "B".repeat(3000) } }));
  const out = normalizeInfoSections(many);
  assert.equal(out.length, MAX_INFO_SECTIONS);
  assert.equal(new Set(out.map((x) => x.key)).size, MAX_INFO_SECTIONS);
  assert.equal(out[0].icon, "ℹ️");
  assert.deepEqual(Object.keys(out[0].title), ["en"]);
  assert.equal(out[0].body.en?.length, 2500);
});

test("placeholders are filled from the TV settings", () => {
  assert.equal(fillInfo("In {checkIn}, out {checkOut}, {wifi} / {password}", { checkIn: "13:00", checkOut: "11:00", wifi: "Corali", password: "" }), "In 13:00, out 11:00, Corali / —");
});

test("accepted cards live under room rates; saved untouched defaults are upgraded, edited texts are kept", () => {
  const rates = defaultInfoSections.find((s) => s.key === "rates")!, important = defaultInfoSections.find((s) => s.key === "important")!;
  assert.match(rates.body.en!, /^Room rates include VAT[^\n]*\n\*\*Accepted cards:\*\* Visa, Mastercard, Maestro\n/);
  assert.doesNotMatch(important.body.en!, /Accepted cards/);
  assert.doesNotMatch(important.body.el!, /Κάρτες/);
  const oldRates = rates.body.en!.replace("\n**Accepted cards:** Visa, Mastercard, Maestro", "");
  const oldImportant = important.body.en! + "\n**Accepted cards:** Visa, Mastercard, Maestro";
  const saved = normalizeInfoSections([{ ...rates, body: { en: oldRates } }, { ...important, body: { en: oldImportant, el: "My own text" } }]);
  assert.equal(saved[0].body.en, rates.body.en);
  assert.equal(saved[1].body.en, important.body.en);
  assert.equal(saved[1].body.el, "My own text");
});

test("v93: the untouched Wi-Fi tab is dropped and Reception gains rentals, trips and the library; edited texts stay", () => {
  const oldWifi = { key: "wifi", icon: "📶", title: { en: "Wi-Fi & facilities", el: "Wi-Fi & παροχές" }, body: {
    en: "Hotel Corali provides **high-speed internet access up to 350 Mbps with Starlink**.\nWi-Fi is available throughout the hotel.\n- Network: **{wifi}**\n- Password: **{password}**\nGuests may also use our lending library and computer/printer facilities.",
    el: "Το Hotel Corali προσφέρει **γρήγορο internet έως 350 Mbps μέσω Starlink**.\nΤο Wi-Fi είναι διαθέσιμο σε όλο το ξενοδοχείο.\n- Δίκτυο: **{wifi}**\n- Κωδικός: **{password}**\nΜπορείτε επίσης να χρησιμοποιήσετε τη δανειστική μας βιβλιοθήκη και τον υπολογιστή/εκτυπωτή.",
  } };
  const oldReception = { key: "reception", icon: "🛎️", title: { en: "Reception", el: "Ρεσεψιόν" }, body: {
    en: "Reception is open daily: **07:30 – 21:00**\nPlease do not hesitate to contact us if you need assistance or experience any problem during your stay. We will be happy to help.",
    el: "Η ρεσεψιόν είναι ανοιχτή καθημερινά: **07:30 – 21:00**\nΜη διστάσετε να επικοινωνήσετε μαζί μας αν χρειάζεστε βοήθεια ή αντιμετωπίσετε οποιοδήποτε πρόβλημα κατά τη διαμονή σας. Θα χαρούμε να βοηθήσουμε.",
  } };
  const out = normalizeInfoSections([oldWifi, oldReception]);
  assert.deepEqual(out.map((x) => x.key), ["reception"]);
  assert.match(out[0].body.el!, /ενοικιάσεις αυτοκινήτων ή μηχανακιών/);
  assert.match(out[0].body.el!, /δανειστική μας βιβλιοθήκη/);
  assert.ok(out[0].body.fr && out[0].title.de);
  const edited = normalizeInfoSections([{ ...oldWifi, body: { ...oldWifi.body, en: "Our own text" } }, { ...oldReception, body: { el: "Δικό μας" } }]);
  assert.deepEqual(edited.map((x) => [x.key, x.body.el]), [["wifi", oldWifi.body.el], ["reception", "Δικό μας"]]);
  assert.match(normalizeTvSettings({}).wifiNote.el!, /350 Mbps μέσω Starlink/);
});

// 15/12/2026 (owner, TV 112 photo): a Spanish guest saw the tabs and the privacy notice in English.
test("every default TV tab and the guest notice exist in all six screen languages; wind names too", async () => {
  const six = ["el", "en", "fr", "de", "it", "es"] as const;
  for (const s of defaultInfoSections) for (const l of six) {
    assert.ok(s.title[l]?.trim(), `${s.key} title ${l}`);
    assert.ok(s.body[l]?.trim(), `${s.key} body ${l}`);
    // the same placeholders and the same number of bullets in every language
    const marks = (t: string) => [(t.match(/\{(checkIn|checkOut|wifi|password)\}/g) ?? []).sort().join(), t.split("\n").filter((x) => x.startsWith("- ")).length].join("|");
    assert.equal(marks(s.body[l]!), marks(s.body.en!), `${s.key} ${l} keeps placeholders and bullets`);
  }
  const screen = readFileSync("app/tv/[token]/tv-screen.tsx", "utf8");
  const notice = screen.slice(screen.indexOf("const PRIVACY_NOTICE"), screen.indexOf("};", screen.indexOf("const PRIVACY_NOTICE")));
  for (const l of six) assert.match(notice, new RegExp(`\\n  ${l}: "`), `notice ${l}`);
  assert.ok(screen.includes("PRIVACY_NOTICE[data.lang as keyof typeof PRIVACY_NOTICE] ?? PRIVACY_NOTICE.en"));
  const { windNames, windDirections } = await import("../lib/tv-beaches.ts");
  for (const d of windDirections) for (const l of six) assert.ok(windNames[d][l], `${d} ${l}`);
  assert.match(readFileSync("lib/tv.ts", "utf8"), /dir: r\.dir \? windNames\[r\.dir\]\[lang\]/);
});

test("saved tabs still equal to the English default gain the missing languages; tabs the hotel wrote stay as they are", () => {
  const def = defaultInfoSections.find((s) => s.key === "checkin")!;
  assert.ok(def.body.es && def.title.fr, "the defaults carry the translations");
  const [saved] = normalizeInfoSections([{ key: "checkin", icon: "🕐", title: { en: def.title.en, el: def.title.el }, body: { en: def.body.en, el: def.body.el } }]);
  assert.equal(saved.body.es, def.body.es);
  assert.equal(saved.title.fr, def.title.fr);
  assert.equal(saved.body.el, def.body.el);
  // a Spanish text the hotel wrote is kept
  const [own] = normalizeInfoSections([{ key: "checkin", icon: "🕐", title: { en: def.title.en }, body: { en: def.body.en, es: "Texto propio" } }]);
  assert.equal(own.body.es, "Texto propio");
  assert.equal(own.body.de, def.body.de);
  // an edited English text: nothing is added (the screen falls back to the hotel's English)
  const [edited] = normalizeInfoSections([{ key: "checkin", icon: "🕐", title: { en: "Arrivals" }, body: { en: "Our own words" } }]);
  assert.equal(edited.body.es, undefined);
  assert.equal(edited.title.es, undefined);
  // a custom tab is untouched
  const [custom] = normalizeInfoSections([{ key: "spa", icon: "💆", title: { en: "Spa" }, body: { en: "Open 10–18" } }]);
  assert.deepEqual(Object.keys(custom.body), ["en"]);
});

test("review: a default translation is dropped once the hotel changes the English; Greek is never filled; old upgrades still apply", () => {
  const def = defaultInfoSections.find((s) => s.key === "checkout")!;
  // saved after the first deploy: English default + the default Spanish; then the hotel rewrites the English
  const [changed] = normalizeInfoSections([{ key: "checkout", icon: "🧳", title: { en: def.title.en, es: def.title.es }, body: { en: "Leave the key in the box.", es: def.body.es, fr: "Texte de l'hôtel" } }]);
  assert.equal(changed.body.es, undefined, "the stale default Spanish is dropped → the guest reads the hotel's English");
  assert.equal(changed.body.fr, "Texte de l'hôtel", "a text the hotel wrote stays");
  assert.equal(changed.title.es, def.title.es, "the title is untouched, so its translation stays");
  // Greek is not filled from the default
  const [noGreek] = normalizeInfoSections([{ key: "checkout", icon: "🧳", title: { en: def.title.en }, body: { en: def.body.en } }]);
  assert.equal(noGreek.body.el, undefined);
  assert.equal(noGreek.body.it, def.body.it);
  // v178 «Important information» title → «Information», then the translations follow
  const imp = defaultInfoSections.find((s) => s.key === "important")!;
  const [old] = normalizeInfoSections([{ key: "important", icon: "❗", title: { en: "Important information" }, body: { en: imp.body.en } }]);
  assert.equal(old.title.en, imp.title.en);
  assert.equal(old.title.fr, imp.title.fr);
  assert.equal(old.body.de, imp.body.de);
  // v76: the rates text without the cards line is upgraded first, then gains the translations
  const rates = defaultInfoSections.find((s) => s.key === "rates")!;
  const [r] = normalizeInfoSections([{ key: "rates", icon: "💶", title: { en: rates.title.en }, body: { en: rates.body.en!.replace("\n**Accepted cards:** Visa, Mastercard, Maestro", "") } }]);
  assert.equal(r.body.en, rates.body.en);
  assert.equal(r.body.es, rates.body.es);
  // v93: a retired untouched Reception text is still replaced by the current default (all languages)
  const rec = defaultInfoSections.find((s) => s.key === "reception")!;
  const [rr] = normalizeInfoSections([{ key: "reception", icon: "🛎️", title: rec.title, body: { en: "Reception is open daily: **07:30 – 21:00**\nPlease do not hesitate to contact us if you need assistance or experience any problem during your stay. We will be happy to help." } }]);
  assert.equal(rr.body.en, rec.body.en);
});

test("review: the Greek beach line reads «Φυσάει Βοριάς 6 Μποφόρ»", async () => {
  const { beachTodayTexts, windNames } = await import("../lib/tv-beaches.ts");
  assert.equal(beachTodayTexts.el.windy.replace("{dir}", windNames.N.el).replace("{b}", "6").split(" — ")[0], "Φυσάει Βοριάς 6 Μποφόρ");
  assert.equal(beachTodayTexts.fr.windy.replace("{dir}", windNames.E.fr).replace("{b}", "5").split(" — ")[0], "Vent de 5 Beaufort secteur est");
});

test("review 2: an English the hotel clears drops the untouched default translations; the editor explains the rule", async () => {
  const def = defaultInfoSections.find((s) => s.key === "housekeeping")!;
  const [cleared] = normalizeInfoSections([{ key: "housekeeping", icon: "🧹", title: { en: def.title.en }, body: { el: "Δικό μας κείμενο", fr: def.body.fr, de: "Unser Text" } }]);
  assert.equal(cleared.body.fr, undefined);
  assert.equal(cleared.body.de, "Unser Text");
  assert.equal(cleared.body.el, "Δικό μας κείμενο");
  const { pmsT } = await import("../lib/pms-i18n.ts");
  assert.match(pmsT("el")("tv.infoHelp"), /αν αλλάξετε το αγγλικό, οι έτοιμες μεταφράσεις φεύγουν/);
  assert.match(pmsT("en")("tv.infoHelp"), /once you change the English, those ready-made translations are removed/);
  assert.match(readFileSync("app/tv/[token]/tv-screen.tsx", "utf8"), /aria-label=\{TABS_LABEL\[data\.lang as keyof typeof TABS_LABEL\] \?\? TABS_LABEL\.en\}/);
});
