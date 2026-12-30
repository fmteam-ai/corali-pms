// Owner 30/12/2026: the booking form «Important access information» box managed in the PMS — shown or not, guest
// confirmation required or not, the owner's own title / text / checkbox wording (Greek + English; fr/de/it/es get the
// English when changed, else today's translation). Pure rules + the real routes on the real schema (PGlite).
/* eslint-disable @typescript-eslint/no-explicit-any -- dynamic modules loaded from source for PGlite tests */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  LIMITS, accessRequired, defaultBookingAccessConfig, normalizeBookingAccessConfig, resolveBookingAccess, validateBookingAccessConfig,
} from "../scripts/booking-access-core.mjs";
import { bookingText, bookingLanguages } from "../lib/booking-i18n.ts";
import { availabilityModule, availabilityRoute, bookingAccess, checkoutBody, checkoutRoute, depositPolicy, o as bookingOwner, postJson, setup } from "./helpers/booking-modules.ts";
import { freshDb, get, harness, loadRoute, owner, ORIGIN, OWNER as o } from "./helpers/route-harness.ts";

const builtin = Object.fromEntries(bookingLanguages.map((l) => [l, { title: bookingText[l].accessTitle, text: bookingText[l].accessDescription, checkbox: bookingText[l].access }]));
const own = {
  enabled: true, required: true,
  title: { el: "Πρόσβαση με σκάλα", en: "Access by stairs" },
  text: { el: "Περίπου 50 σκαλοπάτια.\nΘα σας βοηθήσουμε με τις βαλίτσες.", en: "About 50 steps.\nWe will help with your luggage." },
  checkbox: { en: "Understood" },
};

test("default = today's box in all 6 languages: shown, confirmation required, today's texts", () => {
  const d = defaultBookingAccessConfig();
  assert.deepEqual(d, { enabled: true, required: true, title: {}, text: {}, checkbox: {} });
  assert.deepEqual(normalizeBookingAccessConfig(null), d, "no row = default");
  assert.deepEqual(normalizeBookingAccessConfig("not json"), d);
  assert.deepEqual(normalizeBookingAccessConfig("{}"), d);
  assert.equal(accessRequired(null), true);
  for (const lang of bookingLanguages) {
    const r = resolveBookingAccess(null, lang, builtin);
    assert.deepEqual(r, { lang, enabled: true, required: true, title: bookingText[lang].accessTitle, text: bookingText[lang].accessDescription, checkbox: bookingText[lang].access }, lang);
    assert.deepEqual(bookingAccess.bookingAccessNotice(null, lang), r, `lib/booking-access-db.ts uses lib/booking-i18n.ts (${lang})`);
  }
  assert.match(bookingText.en.accessDescription, /50 steps/, "today's English text");
  assert.match(bookingText.el.accessDescription, /σκαλοπατιών/, "today's Greek text");
});

test("validation: limits, booleans, unknown keys stripped, unchanged built-in text not stored", () => {
  const tooLong = validateBookingAccessConfig({ title: { el: "x".repeat(LIMITS.title + 1) }, text: { en: "y".repeat(LIMITS.text + 1) }, checkbox: { el: "z".repeat(LIMITS.checkbox + 1) } });
  assert.equal(tooLong.ok, false);
  assert.deepEqual(!tooLong.ok && tooLong.errors.map((e) => [e.code, e.field, e.lang, e.max]), [["TOO_LONG", "title", "el", 80], ["TOO_LONG", "text", "en", 600], ["TOO_LONG", "checkbox", "el", 160]]);
  const exact = validateBookingAccessConfig({ title: { el: "x".repeat(80) }, text: { en: "y".repeat(600) }, checkbox: { el: "z".repeat(160) } });
  assert.ok(exact.ok, "at the limit is fine");
  const types = validateBookingAccessConfig({ enabled: "yes", required: 1, title: "x", text: { el: 5 } });
  assert.deepEqual(!types.ok && types.errors.map((e) => [e.code, e.field]), [["NOT_BOOLEAN", "enabled"], ["NOT_BOOLEAN", "required"], ["BAD_TEXT", "title"], ["BAD_TEXT", "text"]]);

  const ok = validateBookingAccessConfig({ ...own, secret: "x", title: { ...own.title, fr: "Accès", hack: 1 }, checkbox: { el: "   ", en: "  Understood  " } });
  assert.ok(ok.ok);
  assert.deepEqual(ok.config, { enabled: true, required: true, title: own.title, text: own.text, checkbox: { en: "Understood" } }, "only el/en, trimmed, empty = built-in");
  assert.deepEqual(normalizeBookingAccessConfig(ok.config), ok.config, "stable");
  // the editor sends the built-in text when the owner did not touch it: not a change (fr/de/it/es keep their translation)
  const same = validateBookingAccessConfig({ enabled: true, required: false, title: { el: builtin.el.title, en: builtin.en.title }, text: { en: builtin.en.text }, checkbox: { en: builtin.en.checkbox } }, builtin as any);
  assert.ok(same.ok);
  assert.deepEqual(same.config, { enabled: true, required: false, title: {}, text: {}, checkbox: {} });
  // the long text keeps its line breaks (shown with pre-line), lines trimmed
  assert.equal(normalizeBookingAccessConfig({ text: { en: "  a  b \r\n\r\n\r\n c " } }).text.en, "a b\n\nc");
});

test("texts per language: el / en as the owner wrote them; fr/de/it/es the English when changed, else today's translation", () => {
  assert.deepEqual(resolveBookingAccess(own, "el", builtin), { lang: "el", enabled: true, required: true, title: own.title.el, text: own.text.el, checkbox: bookingText.el.access });
  assert.deepEqual(resolveBookingAccess(own, "en", builtin), { lang: "en", enabled: true, required: true, title: own.title.en, text: own.text.en, checkbox: "Understood" });
  for (const lang of ["fr", "de", "it", "es"] as const) {
    assert.deepEqual(resolveBookingAccess(own, lang, builtin), { lang, enabled: true, required: true, title: own.title.en, text: own.text.en, checkbox: "Understood" }, lang);
    // only the Greek changed: the other languages keep today's text
    const greekOnly = resolveBookingAccess({ title: { el: "Μόνο ελληνικά" } }, lang, builtin);
    assert.equal(greekOnly.title, bookingText[lang].accessTitle, lang);
  }
  assert.equal(resolveBookingAccess(null, "xx", builtin).lang, "en", "unknown language → English");
});

test("confirmation required only when the box is shown AND «Υποχρεωτική επιβεβαίωση» is on", () => {
  assert.equal(accessRequired({ enabled: true, required: true }), true);
  assert.equal(accessRequired({ enabled: true, required: false }), false);
  assert.equal(accessRequired({ enabled: false, required: true }), false);
  assert.equal(accessRequired({ enabled: false, required: false }), false);
  assert.equal(resolveBookingAccess({ enabled: false, required: true }, "en", builtin).required, false);
  assert.equal(resolveBookingAccess({ enabled: true, required: false }, "en", builtin).required, false);
  // the booking form: no box when hidden, no checkbox when information only, today's box while nothing is loaded
  const src = readFileSync("app/book/booking-form.tsx", "utf8");
  assert.match(src, /\{access\.enabled&&<div className="access"><b>\{access\.title\}<\/b>/);
  assert.match(src, /\{access\.required&&<label className="check"><input name="access" type="checkbox" required\/>/);
  assert.match(src, /:\{enabled:true,required:true,title:t\.accessTitle,text:t\.accessDescription,checkbox:t\.access\}/, "today's box until loaded");
  assert.match(src, /accessNotice\.lang===lang\?/, "texts of another language are not shown after a language switch");
  // the checkout decides on the server, outside the booking transaction
  const route = readFileSync("app/api/public/checkout/route.ts", "utf8");
  assert.match(route, /accessAcknowledged:z\.boolean\(\)\.optional\(\)/);
  assert.ok(route.indexOf("bookingAccessRequired(db()") < route.indexOf("withTransaction("), "read before the transaction");
});

test("schema: one new table only (additive, PG10-safe)", () => {
  const schema = readFileSync("server/postgres-schema.sql", "utf8");
  const block = schema.slice(schema.indexOf("CREATE TABLE IF NOT EXISTS booking_access_settings"));
  assert.match(block, /^CREATE TABLE IF NOT EXISTS booking_access_settings \(\s*owner_id TEXT PRIMARY KEY,\s*config_json TEXT NOT NULL DEFAULT '\{\}',\s*updated_by BIGINT,\s*updated_at BIGINT NOT NULL\s*\);/);
  assert.doesNotMatch(schema, /ALTER TABLE \w+ (DROP|ALTER) [^;]*booking_access/i);
});

test("checkout + availability (PGlite): acknowledgement required only when shown + required; what was sent is stored", async () => {
  const { database, pool } = await setup(4);
  try {
    const checkout = checkoutRoute(pool, availabilityModule(pool), depositPolicy);
    const quote = availabilityRoute(pool, availabilityModule(pool), depositPolicy);
    const send = async (body: Record<string, unknown>) => {
      const r = await postJson(checkout, "https://booking.example/api/public/checkout", body) as Response;
      return { status: r.status, j: await r.json() as Record<string, any> };
    };
    const ack = async () => (await database.query<{ access_acknowledged: number }>(`SELECT access_acknowledged FROM booking_sessions WHERE owner_id=$1 ORDER BY id DESC LIMIT 1`, [bookingOwner])).rows[0].access_acknowledged;
    const setConfig = (c: unknown) => database.query(`INSERT INTO booking_access_settings(owner_id,config_json,updated_at) VALUES($1,$2,1) ON CONFLICT(owner_id) DO UPDATE SET config_json=$2`, [bookingOwner, JSON.stringify(c)]);
    const notice = async (lang: string) => ((await quote.GET(new Request(`https://booking.example/api/public/availability?checkIn=2027-07-10&checkOut=2027-07-11&adults=2&lang=${lang}`)) as Response).json() as Promise<Record<string, any>>).then((j) => j.accessNotice);

    // no row: today's box, acknowledgement required
    assert.deepEqual(await notice("de"), resolveBookingAccess(null, "de", builtin));
    for (const missing of [{ accessAcknowledged: false }, { accessAcknowledged: undefined }]) {
      const r = await send(checkoutBody({ ...missing, roomIds: [1] }));
      assert.equal(r.status, 400, JSON.stringify(r.j));
      assert.equal(r.j.error, "INVALID_INPUT");
      assert.deepEqual(r.j.issues[0].path, ["accessAcknowledged"]);
    }
    const ok = await send(checkoutBody({ roomIds: [1] }));
    assert.equal(ok.status, 200, JSON.stringify(ok.j));
    assert.equal(Number(await ack()), 1);

    // information only: not required; what the guest sent is stored (false / missing → 0)
    await setConfig({ enabled: true, required: false, title: { en: "Stairs" } });
    assert.deepEqual(await notice("it"), { lang: "it", enabled: true, required: false, title: "Stairs", text: bookingText.it.accessDescription, checkbox: bookingText.it.access });
    const info = await send(checkoutBody({ roomIds: [2], accessAcknowledged: false }));
    assert.equal(info.status, 200, JSON.stringify(info.j));
    assert.equal(Number(await ack()), 0);

    // hidden: not required, field may be missing altogether
    await setConfig({ enabled: false, required: true });
    assert.equal((await notice("el")).enabled, false);
    const { accessAcknowledged: _drop, ...noField } = checkoutBody({ roomIds: [3] });
    void _drop;
    const hidden = await send(noField);
    assert.equal(hidden.status, 200, JSON.stringify(hidden.j));
    assert.equal(Number(await ack()), 0);

    // shown + required again: the client cannot decide (false refused)
    await setConfig({ enabled: true, required: true });
    assert.equal((await send(checkoutBody({ roomIds: [4], accessAcknowledged: false }))).status, 400);
    // a non-boolean is still invalid input
    assert.equal((await send(checkoutBody({ roomIds: [4], accessAcknowledged: "yes" }))).status, 400);
  } finally {
    await database.close();
  }
});

test("checkout: a database without the table (not migrated yet) = today's box, never a failed booking", async () => {
  const missing = { query: async () => { throw Object.assign(new Error("relation does not exist"), { code: "42P01" }); } };
  assert.deepEqual(await bookingAccess.loadBookingAccessConfig(missing, o), defaultBookingAccessConfig());
  assert.equal(await bookingAccess.bookingAccessRequired(missing, o), true);
  const broken = { query: async () => { throw new Error("connection reset"); } };
  assert.equal(await bookingAccess.bookingAccessRequired(broken, o), true, "any read problem → today's rule (required)");
});

const put = async (body: unknown, headers: Record<string, string> = { Origin: ORIGIN, "Sec-Fetch-Site": "same-origin" }) => {
  const route = loadRoute("app/api/pms/booking-access/route.ts") as unknown as { PUT: (req: Request, ctx: unknown) => Promise<Response> };
  const res = await route.PUT(new Request(`${ORIGIN}/api/pms/booking-access`, { method: "PUT", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) }), { params: Promise.resolve({}) });
  return { status: res.status, body: await res.json() as Record<string, any> };
};

test("PMS API: permission, origin check, validation, audit; GET returns the config and the built-in texts", async () => {
  const db = await freshDb(); harness.db = db;
  try {
    const route = loadRoute("app/api/pms/booking-access/route.ts");
    harness.user = owner();
    const first = await get(route, "/api/pms/booking-access");
    assert.equal(first.status, 200);
    assert.deepEqual(first.body.config, defaultBookingAccessConfig());
    assert.equal(first.body.builtin.el.title, bookingText.el.accessTitle);

    harness.user = { ...owner(), role: "reception" };
    assert.equal((await put({ config: { enabled: false } })).status, 403, "reception cannot change it");
    harness.user = { ...owner(), role: "readonly" };
    assert.equal((await put({ config: { enabled: false } })).status, 403, "read-only cannot change it");
    harness.user = owner();
    assert.equal((await put({ config: { enabled: false } }, { Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" })).status, 400, "cross-site refused");
    const invalid = await put({ config: { title: { el: "x".repeat(81) } } });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.error, "INVALID_CONFIG");
    assert.equal((await put({ config: "nope" })).body.error, "INVALID_INPUT");
    assert.equal((await db.query(`SELECT COUNT(*)::int AS n FROM booking_access_settings`)).rows[0].n, 0, "nothing saved by refused attempts");

    const saved = await put({ config: { ...own, required: false, checkbox: { el: bookingText.el.access, en: "Understood" } } });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.deepEqual(saved.body.config, { enabled: true, required: false, title: own.title, text: own.text, checkbox: { en: "Understood" } }, "the unchanged Greek checkbox text is not stored");
    const row = (await db.query(`SELECT config_json,updated_by FROM booking_access_settings WHERE owner_id=$1`, [o])).rows[0];
    assert.deepEqual(JSON.parse(String(row.config_json)), saved.body.config);
    assert.equal(Number(row.updated_by), 1);
    const audit = (await db.query(`SELECT entity_name FROM audit_logs WHERE owner_id=$1`, [o])).rows.map((x) => x.entity_name);
    assert.deepEqual(audit, ["booking_access_settings"], "the saved change is audited (refused attempts are not)");
    assert.deepEqual((await get(route, "/api/pms/booking-access")).body.config, saved.body.config);
  } finally {
    harness.user = null;
    await db.pg.close();
  }
});
