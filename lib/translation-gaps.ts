// Owner 26/12/2026: a PMS badge when an extra or a room category is missing a text in one of the 6 booking languages
// (the guest would see Greek or English instead). Greek and English come from name_el / name_en (description_el / _en),
// French, German, Italian and Spanish from the translations JSON (⚙️ Μεταφράσεις), as lib/public-rate.ts translatedText reads them.
export const BOOKING_LANGS = ["el", "en", "fr", "de", "it", "es"] as const;
export type BookingLang = (typeof BOOKING_LANGS)[number];

const LETTER_ONE = /\p{L}/u;
const GREEK_ONE = /[\u0370-\u03ff\u1f00-\u1fff]/u;
const text = (v: unknown) => (v === null || v === undefined ? "" : String(v).trim());
function parse(v: unknown): Record<string, unknown> {
  if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
  try { const x = JSON.parse(text(v) || "{}"); return x && typeof x === "object" && !Array.isArray(x) ? x : {}; } catch { return {}; }
}
/** Mostly Greek: more than half of its words are Greek (a Greek name such as «Suite Αφροδίτη» inside a translated text is fine). */
export function mostlyGreek(value: string): boolean {
  const words = value.split(/\s+/).filter((w) => LETTER_ONE.test(w));
  return words.length > 0 && words.filter((w) => GREEK_ONE.test(w)).length / words.length > 0.5;
}

/** Languages without their own text: empty, or (for any language but Greek) a copy of the Greek text or mostly Greek.
 *  As translatedText (lib/public-rate.ts): the translations JSON's own el / en win over name_el / name_en. */
export function missingLanguages(el: unknown, en: unknown, translations: unknown): BookingLang[] {
  const json = parse(translations);
  const greek = text(json.el) || text(el), english = text(json.en) || text(en);
  const missing: BookingLang[] = [];
  const bad = (value: string) => !value || (greek !== "" && value === greek) || mostlyGreek(value);
  if (!greek && !english) return [];
  if (!greek) missing.push("el");
  if (bad(english)) missing.push("en");
  for (const lang of ["fr", "de", "it", "es"] as const) if (bad(text(json[lang]))) missing.push(lang);
  return missing;
}

/** Name and (when there is one) description of a row: the union of the missing languages, in booking order. */
export function rowTranslationGaps(row: Record<string, unknown>): BookingLang[] {
  const name = missingLanguages(row.name_el ?? row.name, row.name_en, row.name_translations_json);
  const hasDescription = Boolean(text(row.description_el ?? row.description) || text(row.description_en));
  const description = hasDescription ? missingLanguages(row.description_el ?? row.description, row.description_en, row.description_translations_json) : [];
  return BOOKING_LANGS.filter((l) => name.includes(l) || description.includes(l));
}
