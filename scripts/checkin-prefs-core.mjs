// Online check-in «Your preferences (optional)» — which fields the guest sees, managed by the owner in the PMS
// (owner 30/12/2026: «να προσθέτω, αφαιρώ και να απενεργοποιώ»). Pure; unit tested (tests/checkin-prefs-config.test.ts).
//
// • The built-in fields keep their storage (guest_preferences.prefs_json keys pillow/bed/floor/extraPillows/
//   extraBlankets/babyCot/drink/occasion; dietary/allergies columns). They can be disabled and relabelled, never deleted.
// • Custom fields (text / checkbox / select) are answered into prefs_json.custom[<field id>] with a snapshot of the
//   label (and of the chosen option), so a later rename or removal never loses what the guest meant.
// • The default config is today's form exactly: every built-in enabled, in today's order, no custom field.

export const CHECKIN_PREFS_LANGS = /** @type {const} */ (["el", "en", "fr", "de", "it", "es"]);
export const CUSTOM_TYPES = /** @type {const} */ (["text", "checkbox", "select"]);
export const LIMITS = Object.freeze({ customFields: 20, label: 80, options: 12, option: 60, answer: 200 });

/** Built-in fields, in today's order. `options` = the fixed stored values of a select. */
export const BUILTIN_FIELDS = Object.freeze([
  { id: "pillow", type: "select", options: ["soft", "firm", "hypoallergenic"] },
  { id: "bed", type: "select", options: ["double", "twin"] },
  { id: "floor", type: "select", options: ["high", "low", "quiet"] },
  { id: "extraPillows", type: "checkbox" },
  { id: "extraBlankets", type: "checkbox" },
  { id: "babyCot", type: "checkbox" },
  { id: "dietary", type: "text", max: 300 },
  { id: "allergies", type: "text", max: 300 },
  { id: "drink", type: "text", max: 120 },
  { id: "occasion", type: "text", max: 120 },
].map((f) => Object.freeze(f)));
const builtinById = new Map(BUILTIN_FIELDS.map((f) => [f.id, f]));

const CUSTOM_ID = /^c_[a-z0-9_]{1,30}$/;
const OPTION_ID = /^[a-z0-9_]{1,30}$/;

const obj = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : {});
const clean = (v, max) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");
const slug = (v) => String(v ?? "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 24);
/** {el,en} label; an empty language is left out. */
function labelOf(raw, max) {
  const r = obj(raw), out = {};
  const el = clean(r.el, max), en = clean(r.en, max);
  if (el) out.el = el;
  if (en) out.en = en;
  return out;
}
const unique = (base, taken) => { let id = base, n = 2; while (taken.has(id)) id = `${base.slice(0, 27)}_${n++}`; taken.add(id); return id; };

export function defaultCheckinPrefsConfig() {
  return { enabled: true, fields: BUILTIN_FIELDS.map((f) => ({ id: f.id, builtin: true, enabled: true })) };
}

/**
 * Tolerant normalisation (what is stored, what is loaded): unknown keys are stripped, limits applied, every built-in
 * present exactly once (a missing one is added back, enabled, at the end), custom fields that cannot be shown are dropped.
 * `raw` may be a JSON string, an object, or null (→ the default).
 */
export function normalizeCheckinPrefsConfig(raw) {
  let r = raw;
  if (typeof r === "string") { try { r = JSON.parse(r || "null"); } catch { r = null; } }
  if (!r || typeof r !== "object" || Array.isArray(r)) return defaultCheckinPrefsConfig();
  const fields = [], seenBuiltin = new Set(), ids = new Set(BUILTIN_FIELDS.map((f) => f.id));
  let customs = 0;
  for (const item of Array.isArray(r.fields) ? r.fields : []) {
    const f = obj(item);
    const def = typeof f.id === "string" ? builtinById.get(f.id) : undefined;
    if (def) {
      if (seenBuiltin.has(def.id)) continue;
      seenBuiltin.add(def.id);
      const out = { id: def.id, builtin: true, enabled: f.enabled !== false };
      const label = labelOf(f.label, LIMITS.label);
      if (label.el || label.en) out.label = label;
      if (def.type === "select") {
        // built-in options are fixed values: only their labels can change, and each can be hidden
        const given = new Map((Array.isArray(f.options) ? f.options : []).map((o) => [obj(o).id, obj(o)]));
        const opts = [];
        for (const id of def.options) {
          const o = given.get(id);
          if (!o) continue;
          const ol = labelOf(o.label, LIMITS.option);
          const entry = { id };
          if (ol.el || ol.en) entry.label = ol;
          if (o.enabled === false) entry.enabled = false;
          if (entry.label || entry.enabled === false) opts.push(entry);
        }
        if (opts.length) out.options = opts;
      }
      fields.push(out);
      continue;
    }
    if (customs >= LIMITS.customFields) continue;
    if (!CUSTOM_TYPES.includes(f.type)) continue;
    const label = labelOf(f.label, LIMITS.label);
    if (!label.el || !label.en) continue;
    const id = unique(typeof f.id === "string" && CUSTOM_ID.test(f.id) ? f.id : `c_${slug(label.en) || "field"}`, ids);
    const out = { id, builtin: false, type: f.type, enabled: f.enabled !== false, label };
    if (f.type === "select") {
      const optIds = new Set(), options = [];
      for (const o of Array.isArray(f.options) ? f.options : []) {
        if (options.length >= LIMITS.options) break;
        const ol = labelOf(obj(o).label, LIMITS.option);
        if (!ol.el || !ol.en) continue;
        const oid = unique(typeof obj(o).id === "string" && OPTION_ID.test(obj(o).id) ? obj(o).id : slug(ol.en) || `o${options.length + 1}`, optIds);
        options.push({ id: oid, label: ol });
      }
      if (!options.length) continue;
      out.options = options;
    }
    if (f.room === true) out.room = true;
    fields.push(out);
    customs++;
  }
  for (const def of BUILTIN_FIELDS) if (!seenBuiltin.has(def.id)) fields.push({ id: def.id, builtin: true, enabled: true });
  return { enabled: r.enabled !== false, fields };
}

/**
 * Strict check of what the PMS sends (the owner sees why it was not saved). Returns the normalised config or the
 * problems: too many custom fields, a custom field / option without its Greek and English label, a list without options.
 */
export function validateCheckinPrefsConfig(raw) {
  const r = obj(raw), errors = [];
  const list = Array.isArray(r.fields) ? r.fields : [];
  if (!Array.isArray(r.fields)) errors.push({ code: "FIELDS_MISSING" });
  const customs = list.filter((f) => !builtinById.has(obj(f).id));
  if (customs.length > LIMITS.customFields) errors.push({ code: "TOO_MANY_FIELDS", max: LIMITS.customFields });
  customs.forEach((item, i) => {
    const f = obj(item);
    if (!CUSTOM_TYPES.includes(f.type)) errors.push({ code: "BAD_TYPE", index: i });
    const l = obj(f.label);
    if (!clean(l.el, LIMITS.label) || !clean(l.en, LIMITS.label)) errors.push({ code: "LABEL_REQUIRED", index: i });
    if (clean(l.el, 1000).length > LIMITS.label || clean(l.en, 1000).length > LIMITS.label) errors.push({ code: "LABEL_TOO_LONG", index: i, max: LIMITS.label });
    if (f.type === "select") {
      const opts = Array.isArray(f.options) ? f.options : [];
      if (!opts.length) errors.push({ code: "OPTIONS_REQUIRED", index: i });
      if (opts.length > LIMITS.options) errors.push({ code: "TOO_MANY_OPTIONS", index: i, max: LIMITS.options });
      opts.forEach((o) => {
        const ol = obj(obj(o).label);
        if (!clean(ol.el, LIMITS.option) || !clean(ol.en, LIMITS.option)) errors.push({ code: "OPTION_LABEL_REQUIRED", index: i });
        if (clean(ol.el, 1000).length > LIMITS.option || clean(ol.en, 1000).length > LIMITS.option) errors.push({ code: "OPTION_TOO_LONG", index: i, max: LIMITS.option });
      });
    }
  });
  if (errors.length) return { ok: false, errors };
  return { ok: true, config: normalizeCheckinPrefsConfig(r) };
}

const langOf = (lang) => (CHECKIN_PREFS_LANGS.includes(lang) ? lang : "en");
/** Owner text for a guest language: el / en as written, other languages the English text. */
const ownerText = (label, lang) => (lang === "el" ? label?.el : label?.en) || "";

/**
 * What the guest form shows in `lang`. `texts` = the built-in translations (lib/guest-prefs-core prefFormTexts).
 * A built-in label the owner changed: el → the Greek, any other language → the English (when changed), else the
 * existing translation. Only labels and options leave the server (nothing about guests).
 */
export function resolveCheckinPrefsForm(config, lang, texts) {
  const l = langOf(lang), c = normalizeCheckinPrefsConfig(config), t = texts[l] ?? texts.en ?? {};
  const builtinLabel = (override, key) => (l === "el" ? override?.el : override?.en) || t[key] || key;
  const fields = [];
  if (c.enabled) for (const f of c.fields) {
    if (!f.enabled) continue;
    if (f.builtin) {
      const def = builtinById.get(f.id);
      const out = { id: f.id, builtin: true, type: def.type, label: builtinLabel(f.label, f.id) };
      if (def.type === "select") {
        const custom = new Map((f.options ?? []).map((o) => [o.id, o]));
        out.options = def.options.filter((id) => custom.get(id)?.enabled !== false).map((id) => ({ id, label: builtinLabel(custom.get(id)?.label, id) }));
      }
      if (def.max) out.max = def.max;
      fields.push(out);
    } else {
      const out = { id: f.id, builtin: false, type: f.type, label: ownerText(f.label, l) };
      if (f.type === "select") out.options = f.options.map((o) => ({ id: o.id, label: ownerText(o.label, l) }));
      if (f.type === "text") out.max = LIMITS.answer;
      fields.push(out);
    }
  }
  return { enabled: c.enabled && fields.length > 0, title: t.title ?? "", hint: t.hint ?? "", any: t.any ?? "", fields };
}

const yes = (v) => v === true || v === "on" || v === "true" || v === 1;

/**
 * The submitted check-in preferences → what is stored. Disabled (or unknown) fields are ignored; a built-in select
 * value must be one of its shown options; a custom select value must be one of the field's options; texts are trimmed
 * and capped. `input` = { prefs: {pillow, …, custom: {<id>: value}}, dietary, allergies }.
 * Returns { prefs (built-ins + custom answers with label snapshots), dietary, allergies }.
 */
export function checkinPrefsFromSubmission(config, input) {
  const c = normalizeCheckinPrefsConfig(config), i = obj(input), p = obj(i.prefs), sent = obj(p.custom);
  const prefs = { pillow: "", bed: "", floor: "", extraPillows: false, extraBlankets: false, babyCot: false, drink: "", occasion: "", custom: {} };
  let dietary = "", allergies = "";
  if (!c.enabled) return { prefs, dietary, allergies };
  for (const f of c.fields) {
    if (!f.enabled) continue;
    if (f.builtin) {
      const def = builtinById.get(f.id);
      if (def.type === "select") {
        const hidden = new Set((f.options ?? []).filter((o) => o.enabled === false).map((o) => o.id));
        const v = p[f.id];
        if (typeof v === "string" && def.options.includes(v) && !hidden.has(v)) prefs[f.id] = v;
      } else if (def.type === "checkbox") prefs[f.id] = yes(p[f.id]);
      else if (f.id === "dietary") dietary = clean(i.dietary, def.max);
      else if (f.id === "allergies") allergies = clean(i.allergies, def.max);
      else prefs[f.id] = clean(p[f.id], def.max);
      continue;
    }
    const v = sent[f.id];
    const answer = { type: f.type, label: { ...f.label } };
    if (f.room) answer.room = true;
    if (f.type === "checkbox") { if (!yes(v)) continue; answer.value = true; }
    else if (f.type === "text") { const s = clean(v, LIMITS.answer); if (!s) continue; answer.value = s; }
    else { const o = f.options.find((x) => x.id === v); if (!o) continue; answer.value = o.id; answer.option = { ...o.label }; }
    prefs.custom[f.id] = answer;
  }
  return { prefs, dietary, allergies };
}

/** A stored custom answer, cleaned (prefs_json.custom[<id>]); null when it holds nothing. */
export function normalizeCustomAnswer(raw) {
  const a = obj(raw);
  if (!CUSTOM_TYPES.includes(a.type)) return null;
  const label = labelOf(a.label, LIMITS.label);
  if (!label.el && !label.en) return null;
  const out = { type: a.type, label };
  if (a.type === "checkbox") { if (a.value !== true) return null; out.value = true; }
  else if (a.type === "text") { const s = clean(a.value, LIMITS.answer); if (!s) return null; out.value = s; }
  else {
    const s = clean(a.value, 40);
    const option = labelOf(a.option, LIMITS.option);
    if (!s && !option.el && !option.en) return null;
    out.value = s;
    if (option.el || option.en) out.option = option;
  }
  if (a.room === true) out.room = true;
  return out;
}

/** prefs_json.custom cleaned: valid ids, at most 40 answers. */
export function normalizeCustomAnswers(raw) {
  const out = {};
  let n = 0;
  for (const [id, v] of Object.entries(obj(raw))) {
    if (n >= 40) break;
    if (!CUSTOM_ID.test(id)) continue;
    const a = normalizeCustomAnswer(v);
    if (a) { out[id] = a; n++; }
  }
  return out;
}

/** «Label: answer» for staff, in el / en (the snapshot taken when the guest answered). */
export function customAnswerLine(a, lang) {
  const pickL = (x) => (lang === "el" ? x?.el || x?.en : x?.en || x?.el) || "";
  const label = pickL(a.label);
  if (a.type === "checkbox") return label;
  return `${label}: ${a.type === "select" ? pickL(a.option) || a.value : a.value}`;
}
