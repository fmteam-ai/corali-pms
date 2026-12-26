// Owner 26/12/2026: a PMS badge when an extra or a room category is missing a text in one of the 6 booking languages
// (the guest would see Greek or English instead). Greek and English come from name_el / name_en (description_el / _en),
// French, German, Italian and Spanish from the translations JSON (⚙️ Μεταφράσεις), as lib/public-rate.ts translatedText reads them.
export const BOOKING_LANGS = ["el", "en", "fr", "de", "it", "es"] as const;
export type BookingLang = (typeof BOOKING_LANGS)[number];

const GREEK = /[\u0370-\u03ff\u1f00-\u1fff]/;
const text = (v: unknown) => (v === null || v === undefined ? "" : String(v).trim());
function parse(v: unknown): Record<string, unknown> {
  if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
  try { const x = JSON.parse(text(v) || "{}"); return x && typeof x === "object" && !Array.isArray(x) ? x : {}; } catch { return {}; }
}

/** Languages without their own text: empty, or (for any language but Greek) a copy of the Greek text or Greek letters. */
export function missingLanguages(el: unknown, en: unknown, translations: unknown): BookingLang[] {
  const greek = text(el), english = text(en), json = parse(translations);
  const missing: BookingLang[] = [];
  const bad = (value: string) => !value || (greek !== "" && value === greek) || GREEK.test(value);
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
