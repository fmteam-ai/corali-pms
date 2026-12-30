// Owner 30/12/2026: the online check-in «Your preferences (optional)» fields managed in the PMS — built-ins on/off and
// relabelled (never deleted), the owner's own fields (text / yes-no / list) added and removed. Pure rules + the real
// routes on the real schema (PGlite).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  BUILTIN_FIELDS, LIMITS, checkinPrefsFromSubmission, defaultCheckinPrefsConfig, normalizeCheckinPrefsConfig, validateCheckinPrefsConfig,
} from "../scripts/checkin-prefs-core.mjs";
import { checkinPrefsForm, emptyPrefs, hasPrefs, mergePrefs, normalizePrefs, prefFormTexts, prefLines } from "../lib/guest-prefs-core.ts";
import { freshDb, get, harness, loadModule, loadRoute, owner, ORIGIN, OWNER as o } from "./helpers/route-harness.ts";

const TODAY = ["pillow", "bed", "floor", "extraPillows", "extraBlankets", "babyCot", "dietary", "allergies", "drink", "occasion"];
const wine = { id: "c_wine", builtin: false, type: "select", enabled: true, label: { el: "Κρασί", en: "Wine" }, options: [{ id: "red", label: { el: "Κόκκινο", en: "Red" } }, { id: "white", label: { el: "Λευκό", en: "White" } }] };
const towels = { id: "c_towels", builtin: false, type: "checkbox", enabled: true, label: { el: "Επιπλέον πετσέτες", en: "Extra towels" }, room: true };
const pet = { id: "c_pet", builtin: false, type: "text", enabled: true, label: { el: "Κατοικίδιο", en: "Pet" } };

test("default config = today's form: every built-in, enabled, in today's order, with today's texts in all 6 languages", () => {
  const d = defaultCheckinPrefsConfig();
  assert.equal(d.enabled, true);
  assert.deepEqual(d.fields.map((f) => f.id), TODAY);
  assert.ok(d.fields.every((f) => f.builtin && f.enabled));
  assert.deepEqual(normalizeCheckinPrefsConfig(null), d, "no row = default");
  assert.deepEqual(normalizeCheckinPrefsConfig("not json"), d);
  for (const lang of ["el", "en", "fr", "de", "it", "es"] as const) {
    const t = prefFormTexts[lang], form = checkinPrefsForm(null, lang);
    assert.equal(form.enabled, true);
    assert.deepEqual([form.title, form.hint, form.any], [t.title, t.hint, t.any]);
    assert.deepEqual(form.fields.map((f) => [f.id, f.type, f.label]), BUILTIN_FIELDS.map((f) => [f.id, f.type, t[f.id]]));
    assert.deepEqual(form.fields[0].options, [{ id: "soft", label: t.soft }, { id: "firm", label: t.firm }, { id: "hypoallergenic", label: t.hypoallergenic }]);
  }
  // the guest form renders consecutive lists in one grid and consecutive yes/no in one row (today's markup)
  const src = readFileSync("app/check-in/prefs-fields.tsx", "utf8");
  assert.match(src, /className="prefsGrid"/); assert.match(src, /className="prefsChecks"/);
  assert.match(src, /f\.id === "dietary" \|\| f\.id === "allergies" \? f\.id : `pref_\$\{f\.id\}`/, "built-ins keep their form names");
});

test("validation: limits, required Greek + English labels, unknown keys stripped, stable ids, built-ins never removed", () => {
  const many = Array.from({ length: LIMITS.customFields + 1 }, (_, i) => ({ id: `c_f${i}`, type: "text", label: { el: `Π${i}`, en: `F${i}` } }));
  assert.deepEqual(validateCheckinPrefsConfig({ fields: many }), { ok: false, errors: [{ code: "TOO_MANY_FIELDS", max: LIMITS.customFields }] });
  assert.equal(normalizeCheckinPrefsConfig({ fields: many }).fields.filter((f) => !f.builtin).length, LIMITS.customFields, "tolerant load keeps the first 20");
  const bad = validateCheckinPrefsConfig({ fields: [{ type: "text", label: { el: "Μόνο ελληνικά" } }, { type: "select", label: { el: "Λ", en: "L" }, options: [] }, { type: "radio", label: { el: "x", en: "x" } }, { type: "text", label: { el: "x".repeat(81), en: "y" } }] });
  assert.equal(bad.ok, false);
  assert.deepEqual(!bad.ok && bad.errors.map((e) => e.code), ["LABEL_REQUIRED", "OPTIONS_REQUIRED", "BAD_TYPE", "LABEL_TOO_LONG"]);
  const opts = validateCheckinPrefsConfig({ fields: [{ type: "select", label: { el: "Λ", en: "L" }, options: Array.from({ length: 13 }, (_, i) => ({ label: { el: `${i}`, en: `${i}` } })) }] });
  assert.deepEqual(!opts.ok && opts.errors.map((e) => e.code), ["TOO_MANY_OPTIONS"]);

  const ok = validateCheckinPrefsConfig({ enabled: true, secret: "x", fields: [{ id: "bed", builtin: true, enabled: false, hack: 1 }, { ...wine, extra: "drop me", options: [...wine.options, { id: "Bad Id!", label: { el: "Ροζέ", en: "Rosé" } }] }, { type: "text", label: { el: "Δεύτερο", en: "Second field" } }, { id: "pillow", enabled: true }, { id: "pillow", enabled: false }] });
  assert.ok(ok.ok);
  const c = ok.config;
  assert.deepEqual(Object.keys(c), ["enabled", "fields"]);
  assert.deepEqual(c.fields.map((f) => f.id), ["bed", "c_wine", "c_second_field", "pillow", "floor", "extraPillows", "extraBlankets", "babyCot", "dietary", "allergies", "drink", "occasion"], "order kept; a duplicate dropped; missing built-ins added back");
  assert.deepEqual(c.fields[0], { id: "bed", builtin: true, enabled: false });
  assert.deepEqual(c.fields[1], { ...wine, options: [...wine.options, { id: "rose", label: { el: "Ροζέ", en: "Rosé" } }] });
  assert.deepEqual(normalizeCheckinPrefsConfig(c), c, "stable: normalising again changes nothing (ids included)");
  // a built-in select: only its fixed options, relabelled or hidden
  const pil = normalizeCheckinPrefsConfig({ fields: [{ id: "pillow", label: { en: "Pillow type" }, options: [{ id: "firm", enabled: false }, { id: "memory", label: { el: "x", en: "x" } }, { id: "soft", label: { el: "Πούπουλο" } }] }] }).fields[0];
  assert.deepEqual(pil, { id: "pillow", builtin: true, enabled: true, label: { en: "Pillow type" }, options: [{ id: "soft", label: { el: "Πούπουλο" } }, { id: "firm", enabled: false }] });
});

test("labels for the guest: el / en as the owner wrote them; fr/de/it/es get the English when changed, else the existing translation", () => {
  const cfg = { fields: [{ id: "drink", label: { el: "Αγαπημένο κρασί", en: "Favourite wine" } }, { id: "occasion", label: { el: "Περίσταση" } }, { id: "pillow", options: [{ id: "firm", enabled: false }, { id: "soft", label: { en: "Feather" } }] }, wine, { ...pet, enabled: false }] };
  const field = (lang: string, id: string) => checkinPrefsForm(cfg, lang).fields.find((f) => f.id === id);
  assert.equal(field("el", "drink")?.label, "Αγαπημένο κρασί");
  assert.equal(field("en", "drink")?.label, "Favourite wine");
  for (const l of ["fr", "de", "it", "es"] as const) {
    assert.equal(field(l, "drink")?.label, "Favourite wine", l);
    assert.equal(field(l, "occasion")?.label, prefFormTexts[l].occasion, `${l}: only Greek changed → the existing translation`);
    assert.equal(field(l, "c_wine")?.label, "Wine");
    assert.deepEqual(field(l, "c_wine")?.options?.map((x) => x.label), ["Red", "White"]);
    assert.deepEqual(field(l, "pillow")?.options?.map((x) => x.label), ["Feather", prefFormTexts[l].hypoallergenic], "a hidden option is not offered");
  }
  assert.equal(field("en", "occasion")?.label, prefFormTexts.en.occasion);
  assert.deepEqual(field("el", "c_wine")?.options?.map((x) => x.label), ["Κόκκινο", "Λευκό"]);
  assert.deepEqual(field("el", "pillow")?.options?.map((x) => x.label), [prefFormTexts.el.soft, prefFormTexts.el.hypoallergenic]);
  assert.equal(field("en", "c_pet"), undefined, "a disabled field is not shown");
  assert.equal(checkinPrefsForm({ enabled: false, fields: [] }, "en").enabled, false, "the whole section off");
  assert.equal(checkinPrefsForm({ fields: TODAY.map((id) => ({ id, enabled: false })) }, "en").enabled, false, "nothing to ask → no section");
});

test("submission: disabled built-ins ignored; custom text / yes-no / list stored with a label snapshot; an unknown list value ignored", () => {
  const cfg = { fields: [{ id: "pillow", enabled: false }, { id: "dietary", enabled: false }, { id: "bed", options: [{ id: "twin", enabled: false }] }, wine, towels, pet, { ...pet, id: "c_off", enabled: false }] };
  const r = checkinPrefsFromSubmission(cfg, {
    prefs: { pillow: "firm", bed: "twin", floor: "quiet", extraPillows: true, drink: "  Assyrtiko   ", custom: { c_wine: "white", c_towels: true, c_pet: `  dog ${"x".repeat(300)}`, c_off: "x", c_ghost: "y" } },
    dietary: "vegan", allergies: " nuts ",
  });
  assert.equal(r.prefs.pillow, "", "disabled built-in ignored");
  assert.equal(r.prefs.bed, "", "a hidden option of a built-in list is ignored");
  assert.equal(r.prefs.floor, "quiet");
  assert.equal(r.prefs.extraPillows, true);
  assert.equal(r.prefs.drink, "Assyrtiko");
  assert.equal(r.dietary, "", "disabled built-in text ignored");
  assert.equal(r.allergies, "nuts");
  assert.deepEqual(r.prefs.custom.c_wine, { type: "select", label: { el: "Κρασί", en: "Wine" }, value: "white", option: { el: "Λευκό", en: "White" } });
  assert.deepEqual(r.prefs.custom.c_towels, { type: "checkbox", label: { el: "Επιπλέον πετσέτες", en: "Extra towels" }, room: true, value: true });
  assert.equal(r.prefs.custom.c_pet.value, `dog ${"x".repeat(LIMITS.answer - 4)}`, "trimmed and capped");
  assert.deepEqual(Object.keys(r.prefs.custom), ["c_wine", "c_towels", "c_pet"], "a disabled or unknown field is ignored");
  const bad = checkinPrefsFromSubmission(cfg, { prefs: { custom: { c_wine: "rose", c_towels: false, c_pet: "   " } } });
  assert.deepEqual(bad.prefs.custom, {}, "a value that is not an option, an unticked box and an empty text are not stored");
  const off = checkinPrefsFromSubmission({ enabled: false, fields: [] }, { prefs: { pillow: "firm", custom: { c_wine: "red" } }, dietary: "vegan" });
  assert.deepEqual([off.prefs.pillow, off.dietary, off.prefs.custom], ["", "", {}], "section off: nothing accepted");
  assert.equal(checkinPrefsFromSubmission(null, { prefs: { pillow: "firm" } }).prefs.pillow, "firm", "default: as today");
});

test("normalizePrefs / mergePrefs keep the custom answers; staff lines show them (housekeeping only those marked for it)", () => {
  const a = checkinPrefsFromSubmission({ fields: [wine, towels, pet] }, { prefs: { custom: { c_wine: "red", c_towels: "on", c_pet: "Cat" } } }).prefs.custom;
  const p = normalizePrefs(JSON.stringify({ pillow: "soft", custom: { ...a, "bad id": { type: "text", label: { en: "x" }, value: "y" }, c_empty: { type: "text", label: { en: "x" }, value: "" } } }));
  assert.deepEqual(p.custom, a, "valid answers kept, invalid ids / empty answers dropped");
  assert.deepEqual(emptyPrefs.custom, {});
  assert.equal(hasPrefs(emptyPrefs), false);
  assert.equal(hasPrefs({ ...emptyPrefs, custom: { c_pet: a.c_pet } }), true);
  const merged = mergePrefs(p, { extraBlankets: true, custom: { c_pet: { ...a.c_pet, value: "Dog" } } });
  assert.equal(merged.custom.c_pet.value, "Dog", "a new answer wins");
  assert.deepEqual(merged.custom.c_wine, a.c_wine, "other answers kept");
  assert.deepEqual(mergePrefs(p, { pillow: "", custom: {} }).custom, a, "an empty capture erases nothing");
  assert.deepEqual(prefLines(p, "el", {}, true), ["Μαλακό μαξιλάρι", "Επιπλέον πετσέτες"]);
  assert.deepEqual(prefLines(p, "en"), ["Soft pillow", "Extra towels", "Wine: Red", "Pet: Cat"]);
  // the field is later renamed / removed: the stored snapshot still says what the guest answered
  assert.deepEqual(prefLines(normalizePrefs({ custom: a }), "el"), ["Επιπλέον πετσέτες", "Κρασί: Κόκκινο", "Κατοικίδιο: Cat"]);
});

test("schema: one new table only (additive, PG10-safe), created by the migration", () => {
  const schema = readFileSync("server/postgres-schema.sql", "utf8");
  const block = schema.slice(schema.indexOf("CREATE TABLE IF NOT EXISTS checkin_form_settings"));
  assert.match(block, /^CREATE TABLE IF NOT EXISTS checkin_form_settings \(\s*owner_id TEXT PRIMARY KEY,\s*config_json TEXT NOT NULL DEFAULT '\{\}',\s*updated_by BIGINT,\s*updated_at BIGINT NOT NULL\s*\);/);
  assert.doesNotMatch(schema, /ALTER TABLE \w+ (DROP|ALTER) [^;]*checkin_form/i);
});

const put = async (body: unknown, headers: Record<string, string> = { Origin: ORIGIN, "Sec-Fetch-Site": "same-origin" }) => {
  const route = loadRoute("app/api/pms/checkin-form/route.ts") as unknown as { PUT: (req: Request, ctx: unknown) => Promise<Response> };
  const res = await route.PUT(new Request(`${ORIGIN}/api/pms/checkin-form`, { method: "PUT", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) }), { params: Promise.resolve({}) });
  return { status: res.status, body: await res.json() as Record<string, unknown> };
};

test("DB: the owner saves the fields (permission, origin, audit); the guest form gets them; check-in stores the answers", async () => {
  const db = await freshDb(); harness.db = db;
  try {
    const optionsRoute = loadRoute("app/api/public/arrival-options/route.ts");
    const before = await get(optionsRoute, "/api/public/arrival-options?lang=de");
    assert.deepEqual(before.body.prefsForm, checkinPrefsForm(null, "de"), "no row: today's form");

    harness.user = { ...owner(), role: "reception" };
    assert.equal((await put({ config: { fields: [] } })).status, 403, "reception cannot change it");
    harness.user = owner();
    assert.equal((await put({ config: { fields: [] } }, { Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" })).status, 400, "cross-site refused");
    const invalid = await put({ config: { fields: [{ type: "select", label: { el: "Λ", en: "L" }, options: [] }] } });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.error, "INVALID_CONFIG");
    const cfg = { enabled: true, fields: [{ id: "pillow", builtin: true, enabled: false }, ...TODAY.slice(1).map((id) => ({ id, builtin: true, enabled: true })), wine, towels, pet] };
    const saved = await put({ config: cfg });
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.body.config, normalizeCheckinPrefsConfig(cfg));
    const audit = (await db.query(`SELECT entity_name FROM audit_logs WHERE owner_id=$1`, [o])).rows.map((x) => x.entity_name);
    assert.deepEqual(audit, ["checkin_form_settings"], "the saved change is audited (refused attempts are not)");

    const after = (await get(optionsRoute, "/api/public/arrival-options?lang=it")).body.prefsForm;
    assert.equal(after.fields.some((f: { id: string }) => f.id === "pillow"), false);
    assert.deepEqual(after.fields.slice(-3).map((f: { id: string; label: string }) => [f.id, f.label]), [["c_wine", "Wine"], ["c_towels", "Extra towels"], ["c_pet", "Pet"]]);
    assert.doesNotMatch(JSON.stringify(after), /updated_by|owner/i, "labels and options only");

    // a guest checks in through the real route
    const { hashToken } = loadModule("lib/security/tokens.ts");
    const room = Number((await db.query(`INSERT INTO rooms(owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,'101','qa',2,1,10000,'clean') RETURNING id`, [o])).rows[0].id);
    const booking = Number((await db.query(`INSERT INTO bookings(owner_id,reference,guest_name,guest_email,guest_language,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,version,adults) VALUES($1,'CK-1','Anna Rossi','anna@example.test','it','2027-06-01','2027-06-04','confirmed',$2,30000,30000,1,1,2) RETURNING id`, [o, room])).rows[0].id);
    const token = "t".repeat(40);
    await db.query(`INSERT INTO checkin_access_tokens(owner_id,booking_id,token_hash,status,expires_at,created_by,created_at) VALUES($1,$2,$3,'active',$4,'test',1)`, [o, booking, hashToken(token), Date.now() + 86_400_000]);
    const checkin = loadRoute("app/api/public/check-in/route.ts");
    const res = await checkin.POST!(new Request(`${ORIGIN}/api/public/check-in`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
      token, firstName: "Anna", lastName: "Rossi", email: "anna@example.test", phone: "+39 333 1234567", arrivalTime: "15:00", documentType: "passport", documentNumber: "YA1234567", dateOfBirth: "1985-04-02", preferredLanguage: "it",
      prefs: { pillow: "firm", bed: "double", extraPillows: true, custom: { c_wine: "red", c_towels: true, c_pet: "Small dog", c_hack: "x" } }, dietary: "vegetarian", allergies: "",
    }) }));
    assert.equal(res.status, 200, JSON.stringify(await res.clone().json()));
    const row = (await db.query(`SELECT prefs_json,dietary FROM guest_preferences WHERE owner_id=$1 AND email='anna@example.test'`, [o])).rows[0];
    const stored = JSON.parse(String(row.prefs_json));
    assert.equal(stored.pillow, "", "the disabled pillow field was ignored");
    assert.equal(stored.bed, "double");
    assert.equal(stored.extraPillows, true);
    assert.equal(stored.arrivalTime, "15:00");
    assert.equal(row.dietary, "vegetarian");
    assert.deepEqual(Object.keys(stored.custom), ["c_wine", "c_towels", "c_pet"]);
    assert.deepEqual(stored.custom.c_wine, { type: "select", label: { el: "Κρασί", en: "Wine" }, value: "red", option: { el: "Κόκκινο", en: "Red" } });

    // the owner deletes the field later: the answer keeps its meaning on the reservation
    assert.equal((await put({ config: { fields: TODAY.map((id) => ({ id })) } })).status, 200);
    const { prefsByEmail } = loadModule("lib/guest-prefs.ts");
    const rec = (await prefsByEmail(o, ["anna@example.test"])).get("anna@example.test");
    assert.deepEqual(prefLines(rec.prefs, "el", { dietary: rec.dietary }), ["Επιπλέον μαξιλάρια", "Διπλό κρεβάτι", "Επιπλέον πετσέτες", "Άφιξη 15:00", "Διατροφή: vegetarian", "Κρασί: Κόκκινο", "Κατοικίδιο: Small dog"]);
  } finally {
    harness.user = null;
    await db.pg.close();
  }
});
