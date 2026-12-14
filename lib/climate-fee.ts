// The Greek Climate Crisis Resilience Fee is charged per room per night by law (pure; unit tested).
// Names are compared with JavaScript case folding, which (unlike a C-locale database) handles Greek capitals.

type ChargeLike = { category?: unknown; name?: unknown; name_el?: unknown; name_en?: unknown; name_translations_json?: unknown };
// Matched on the folded text (no accents, lower case). R22B: positive stems of the fee only, never a bare «κλιματ» /
// «klima» / «climat»: air-conditioning words (κλιματιστικό, κλιματιζόμενο, κλιματισμός, Klimaanlage, Klimagerät,
// Klimatisierung, klimatyzacja, klimatizace, climatisation, climatización, air condition) are never the climate fee.
// R23 N2: "climate" only as a fee name (climate crisis / resilience / fee / tax / levy / change), never "climate control"
// or "climate-controlled"; the German fee names (Klimasteuer, Klimagebühr, Klimataxe, Klimaabgabe) are back.
const stems = [/κλιματικ/, /ανθεκτικοτητ/, /climate[\s-]*(?:crisis|resilien|fee|tax|levy|change)/, /climatic/, /climatiq/, /resilien/,
  /klimaresilien/, /klimaabgabe/, /klimasteuer/, /klimagebuhr/, /klimataxe/, /klimatyczn/, /klimatick/];
const fold = (v: unknown) => String(v ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

export function isClimateFee(c: ChargeLike): boolean {
  if (["climate_resilience", "climate_tax"].includes(String(c.category ?? ""))) return true;
  const text = [c.name, c.name_el, c.name_en, c.name_translations_json].map(fold).join(" ");
  return stems.some((s) => s.test(text));
}

/** Calculation mode actually used: the climate fee is always per room per night. */
export function chargeMode(c: ChargeLike & { calculation_mode?: unknown }): string {
  return isClimateFee(c) ? "per_room_night" : String(c.calculation_mode ?? "per_booking");
}

/**
 * R23 L3: is a charge row valid on this night (YYYY-MM-DD)? valid_from / valid_to are inclusive night dates; an empty
 * end is open. Shared by the booking price (lib/public-rate) and the date-change quote (quoteChange), so both agree.
 */
export function chargeValidOn(r: { valid_from?: unknown; valid_to?: unknown }, night: string): boolean {
  return (!r.valid_from || String(r.valid_from) <= night) && (!r.valid_to || String(r.valid_to) >= night);
}
