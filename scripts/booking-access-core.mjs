// Public booking form «Important access information» box (the yellow box in the guest-details step), managed by the
// owner in the PMS (owner 30/12/2026: «να μπορώ να επεξεργαστώ … Important access information, απενεργοποίηση»).
// Pure; unit tested (tests/booking-access-config.test.ts).
//
// • enabled  — the box is shown at all.
// • required — the guest must tick «I have read and understood…» (checkout refuses the booking otherwise).
//              Off = the box is information only, without a checkbox.
// • title / text / checkbox — the owner's own wording in Greek and English. An empty value = the built-in text.
//   Greek guests see the Greek, English guests the English; fr/de/it/es guests see the owner's English text when the
//   owner changed it, otherwise the existing built-in translation (same rule as the check-in preference fields).
// The default config is today's box exactly: shown, required, built-in texts.

export const BOOKING_ACCESS_LANGS = /** @type {const} */ (["el", "en", "fr", "de", "it", "es"]);
export const ACCESS_TEXT_KEYS = /** @type {const} */ (["title", "text", "checkbox"]);
export const LIMITS = Object.freeze({ title: 80, text: 600, checkbox: 160 });

const obj = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : {});
/** One line (title, checkbox): spaces collapsed. The text keeps its line breaks (at most one empty line). */
function cleanText(v, key) {
  if (typeof v !== "string") return "";
  const s = key === "text"
    ? v.replace(/\r\n?/g, "\n").split("\n").map((l) => l.replace(/[ \t\f\v]+/g, " ").trim()).join("\n").replace(/\n{3,}/g, "\n\n").trim()
    : v.replace(/\s+/g, " ").trim();
  return s;
}

export function defaultBookingAccessConfig() {
  return { enabled: true, required: true, title: {}, text: {}, checkbox: {} };
}

/**
 * Tolerant normalisation (what is stored, what is loaded): unknown keys stripped, booleans default to true, texts trimmed
 * and cut to their limits. With `builtin` (the built-in texts per language), a value equal to the built-in text is
 * dropped — saving the form unchanged never counts as «changed» (so fr/de/it/es keep their translation).
 * `raw` may be a JSON string, an object, or null (→ the default).
 */
export function normalizeBookingAccessConfig(raw, builtin) {
  let r = raw;
  if (typeof r === "string") { try { r = JSON.parse(r || "null"); } catch { r = null; } }
  if (!r || typeof r !== "object" || Array.isArray(r)) return defaultBookingAccessConfig();
  const out = { enabled: r.enabled !== false, required: r.required !== false, title: {}, text: {}, checkbox: {} };
  for (const key of ACCESS_TEXT_KEYS) {
    const given = obj(r[key]);
    for (const lang of ["el", "en"]) {
      const v = cleanText(given[lang], key).slice(0, LIMITS[key]);
      if (!v) continue;
      if (builtin && cleanText(builtin[lang]?.[key], key) === v) continue;
      out[key][lang] = v;
    }
  }
  return out;
}

/**
 * Strict check of what the PMS sends (the owner sees why it was not saved): booleans must be booleans, texts strings
 * within their limits. Returns the normalised config or the problems.
 */
export function validateBookingAccessConfig(raw, builtin) {
  const r = obj(raw), errors = [];
  for (const key of ["enabled", "required"]) if (r[key] !== undefined && typeof r[key] !== "boolean") errors.push({ code: "NOT_BOOLEAN", field: key });
  for (const key of ACCESS_TEXT_KEYS) {
    if (r[key] === undefined) continue;
    if (!r[key] || typeof r[key] !== "object" || Array.isArray(r[key])) { errors.push({ code: "BAD_TEXT", field: key }); continue; }
    for (const lang of ["el", "en"]) {
      const v = r[key][lang];
      if (v === undefined || v === null) continue;
      if (typeof v !== "string") errors.push({ code: "BAD_TEXT", field: key, lang });
      else if (cleanText(v, key).length > LIMITS[key]) errors.push({ code: "TOO_LONG", field: key, lang, max: LIMITS[key] });
    }
  }
  if (errors.length) return { ok: false, errors };
  return { ok: true, config: normalizeBookingAccessConfig(r, builtin) };
}

/** The guest must tick the box (and the checkout requires it) only when the box is shown and the owner wants it. */
export function accessRequired(config) {
  const c = normalizeBookingAccessConfig(config);
  return c.enabled && c.required;
}

/**
 * What the booking form shows in `lang`: { lang, enabled, required, title, text, checkbox }.
 * `builtin` = the built-in texts per language ({ el: { title, text, checkbox }, en: …, fr: … }).
 */
export function resolveBookingAccess(config, lang, builtin) {
  const c = normalizeBookingAccessConfig(config);
  const l = BOOKING_ACCESS_LANGS.includes(lang) ? lang : "en";
  const own = l === "el" ? "el" : "en";
  const base = obj(builtin?.[l] ?? builtin?.en);
  const pick = (key) => c[key][own] || String(base[key] ?? "");
  return { lang: l, enabled: c.enabled, required: c.enabled && c.required, title: pick("title"), text: pick("text"), checkbox: pick("checkbox") };
}
