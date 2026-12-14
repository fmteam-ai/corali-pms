import assert from "node:assert/strict";
import test from "node:test";
import { buildDocument, invoiceXml, nextAttemptAt, parseResponse, sendInvoice, splitGross } from "../scripts/mydata-core.mjs";

const settings = { issuerVat: "123456789", accommodationVatCategory: "2", extrasVatCategory: "1", climateTaxCategory: "19" };

test("VAT-inclusive amounts split exactly", () => {
  assert.deepEqual(splitGross(45000, 2), { net: 39823, vat: 5177 });
  assert.deepEqual(splitGross(1240, 1), { net: 1000, vat: 240 });
  assert.throws(() => splitGross(100, 99));
});

test("receipt with accommodation, extras and the climate fee as other tax", () => {
  const doc = buildDocument({ invoiceType: "11.2", series: "A", aa: 17, issueDate: "2026-10-05", settings, buckets: { accommodation: 45000, extras: 2480, fees: 0, climate: 1000 }, payments: [{ method: "stripe", amountCents: 20000 }, { method: "cash", amountCents: 10000 }] });
  assert.equal(doc.lines.length, 2);
  assert.equal(doc.lines[0].otherTaxesAmount, 1000);
  assert.equal(doc.totals.gross, 45000 + 2480 + 1000);
  assert.deepEqual(doc.paymentMethods, [{ type: 7, amount: 20000 }, { type: 3, amount: 10000 }, { type: 5, amount: 18480 }], "unpaid remainder reported on credit");
  assert.equal(doc.paymentMethods.reduce((s, p) => s + p.amount, 0), doc.totals.gross);
  const xml = invoiceXml(doc);
  assert.match(xml, /<invoiceType>11\.2<\/invoiceType>/);
  assert.match(xml, /<series>A<\/series><aa>17<\/aa>/);
  assert.match(xml, /<otherTaxesPercentCategory>19<\/otherTaxesPercentCategory><otherTaxesAmount>10\.00<\/otherTaxesAmount>/);
  assert.match(xml, /<totalGrossValue>484\.80<\/totalGrossValue>/);
  assert.doesNotMatch(xml, /<counterpart>/);
  assert.match(xml, /E3_561_003/);
});

test("company invoice carries the counterpart VAT number", () => {
  const doc = buildDocument({ invoiceType: "2.1", series: "T", aa: 1, issueDate: "2026-10-05", settings, counterpart: { vatNumber: "987654321" }, buckets: { accommodation: 10000, extras: 0, fees: 0, climate: 0 } });
  const xml = invoiceXml(doc);
  assert.match(xml, /<counterpart><vatNumber>987654321<\/vatNumber><country>GR<\/country><branch>0<\/branch><\/counterpart>/);
  assert.match(xml, /E3_561_001/);
});

test("unsafe or incomplete documents are refused", () => {
  assert.throws(() => buildDocument({ invoiceType: "11.2", series: "A", aa: 1, issueDate: "2026-10-05", settings: { ...settings, climateTaxCategory: "" }, buckets: { accommodation: 10000, extras: 0, fees: 0, climate: 400 } }), /CLIMATE_TAX_CATEGORY_REQUIRED/);
  assert.throws(() => buildDocument({ invoiceType: "11.2", series: "A", aa: 1, issueDate: "2026-10-05", settings, buckets: { accommodation: 0, extras: 0, fees: 0, climate: 0 } }), /NOTHING_TO_ISSUE/);
  const doc = buildDocument({ invoiceType: "11.2", series: "A<&>", aa: 1, issueDate: "2026-10-05", settings: { ...settings, issuerVat: "" }, buckets: { accommodation: 100, extras: 0, fees: 0, climate: 0 } });
  assert.throws(() => invoiceXml(doc), /ISSUER_VAT_REQUIRED/);
  assert.match(invoiceXml({ ...doc, issuer: { vatNumber: "123456789", branch: 0 } }), /<series>A&lt;&amp;&gt;<\/series>/);
});

test("responses and transmission", async () => {
  const ok = `<ResponseDoc><response><index>1</index><invoiceUid>ABC</invoiceUid><invoiceMark>400001234567890</invoiceMark><qrUrl>https://mydata.aade.gr/qr/x</qrUrl><statusCode>Success</statusCode></response></ResponseDoc>`;
  assert.deepEqual(parseResponse(ok), { statusCode: "Success", mark: "400001234567890", uid: "ABC", qrUrl: "https://mydata.aade.gr/qr/x", cancellationMark: null, errors: [] });
  const bad = parseResponse(`<ResponseDoc><response><statusCode>ValidationError</statusCode><errors><error><message>Wrong VAT</message><code>101</code></error></errors></response></ResponseDoc>`);
  assert.deepEqual([bad.statusCode, bad.errors], ["ValidationError", ["101 Wrong VAT"]]);
  let seen: { url?: string; headers?: Record<string, string> } = {};
  const fake = (async (url: string, init: { headers: Record<string, string> }) => { seen = { url, headers: init.headers }; return new Response(ok, { status: 200 }); }) as unknown as typeof fetch;
  const result = await sendInvoice("<x/>", { username: "user", subscriptionKey: "key" }, "dev", fake);
  assert.equal(result.mark, "400001234567890");
  assert.equal(seen.url, "https://mydataapidev.aade.gr/SendInvoices");
  assert.equal(seen.headers?.["aade-user-id"], "user");
  const failed = await sendInvoice("<x/>", { username: "u", subscriptionKey: "k" }, "prod", (async () => new Response("down", { status: 503 })) as unknown as typeof fetch);
  assert.equal(failed.statusCode, "HTTP_503");
  assert.equal(nextAttemptAt(1, 0), 5 * 60_000);
  assert.equal(nextAttemptAt(20, 0), 12 * 3_600_000);
});

test("documents cover only what is not yet documented for the payer", async () => {
  const { payerBuckets, remainingBuckets, remainingPayments } = await import("../lib/fiscal-core.ts");
  const nights = [{ amount_cents: 10000, payer: "guest" }, { amount_cents: 10000, payer: "company" }];
  const entries = [
    { entry_type: "charge", category: "extra", amount_cents: 2000, payer: "guest", payment_method: null },
    { entry_type: "charge", category: "tax", amount_cents: 400, payer: "guest", payment_method: null },
    { entry_type: "discount", category: "other", amount_cents: -1000, payer: "guest", payment_method: null },
    { entry_type: "payment", category: "other", amount_cents: -5000, payer: "guest", payment_method: "stripe" },
    { entry_type: "payment", category: "other", amount_cents: -3000, payer: "guest", payment_method: "cash" },
    { entry_type: "refund", category: "other", amount_cents: 1000, payer: "guest", payment_method: "cash" },
  ];
  const guest = payerBuckets(nights, entries, "guest");
  assert.deepEqual(guest, { accommodation: 9000, extras: 2000, fees: 0, climate: 400 });
  assert.deepEqual(payerBuckets(nights, entries, "company"), { accommodation: 10000, extras: 0, fees: 0, climate: 0 });
  assert.deepEqual(remainingBuckets(guest, [{ accommodation: 9000, extras: 0, fees: 0, climate: 400 }]), { accommodation: 0, extras: 2000, fees: 0, climate: 0 });
  assert.deepEqual(remainingPayments(entries, "guest", []), [{ method: "stripe", amountCents: 5000 }, { method: "cash", amountCents: 2000 }]);
  assert.deepEqual(remainingPayments(entries, "guest", [[{ type: 7, amount: 5000 }, { type: 5, amount: 999 }]]), [{ method: "cash", amountCents: 2000 }], "declared payments are not declared twice; on-credit parts are ignored");
});

test("transmit: an accepted document tags each untagged payment line of the payer with its own unique reference (2 lines); a failure is reported, not swallowed", async () => {
  const { readFileSync } = await import("node:fs");
  const vm = await import("node:vm");
  const { createRequire } = await import("node:module");
  const ts = (await import("typescript")).default;
  const { PGlite } = await import("@electric-sql/pglite");
  const require = createRequire(import.meta.url);
  const database = new PGlite();
  await database.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const pool = { query: async (sql: string, params: unknown[] = []) => { const r = await database.query(sql, params); return { rows: r.rows as Record<string, unknown>[], rowCount: r.affectedRows || r.rows.length }; } };
  const notices: string[] = [], logged: unknown[] = [];
  const compiled = ts.transpileModule(readFileSync("lib/fiscal.ts", "utf8"), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  const exports: Record<string, unknown> = {};
  let fail = false;
  const deps: Record<string, unknown> = {
    "@/lib/db": { db: () => ({ query: (sql: string, params: unknown[]) => { if (fail && /UPDATE folio_entries/.test(sql)) return Promise.reject(Error("DB_DOWN")); return pool.query(sql, params); } }), withTransaction: async (fn: (c: unknown) => unknown) => fn(pool) },
    "@/lib/provider-connections": { providerCredentials: async () => ({ active: true, secrets: { username: "u", subscriptionKey: "k" }, settings: { issuerVat: "123456789" } }) },
    "@/lib/folio-db": { ensureFolio: async () => undefined, loadFolio: async () => ({}) },
    "@/lib/pms-notifications": { pushNotification: async (_c: unknown, _o: string, n: { titleEn: string }) => { notices.push(n.titleEn); } },
    "@/lib/tape-chart": { hotelToday: () => "2027-07-10" },
    "../scripts/mydata-core.mjs": { invoiceXml: () => "<x/>", sendInvoice: async () => ({ statusCode: "Success", mark: "4000", uid: "U", qrUrl: null, errors: [] }), nextAttemptAt: () => 0, buildDocument: () => ({}), cancelInvoice: async () => ({}) },
    "@/lib/fiscal-core": {},
  };
  vm.runInNewContext(compiled, { exports, require: (name: string) => (name in deps ? deps[name] : require(name)), console: { ...console, error: (...a: unknown[]) => logged.push(a) }, Date, JSON, String, Number, Error, Promise, Object, Array }, { filename: "lib/fiscal.ts" });
  const fiscal = exports as { transmit: (o: string, id: number) => Promise<Record<string, unknown>> };
  const o = "hotel-corali";
  const booking = async () => Number((await pool.query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,total_cents,balance_cents,created_at) VALUES($1,'F-'||floor(random()*1e6)::text,'x','2027-07-10','2027-07-12','confirmed',20000,0,1) RETURNING id`, [o])).rows[0].id);
  const doc = async (b: number, aa: number) => Number((await pool.query(`INSERT INTO fiscal_documents(owner_id,booking_id,payer,invoice_type,series,aa,issue_date,buckets_json,document_json,total_cents,status,created_by,created_at,updated_at) VALUES($1,$2,'guest','11.2','A',$3,'2027-07-10','{}','{}',20000,'pending','7',1,1) RETURNING id`, [o, b, aa])).rows[0].id);
  const pay = (b: number, cents: number, ref: string | null, payer = "guest") => pool.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,category,description,amount_cents,payer,actor_id,created_at,payment_method,receipt_reference) VALUES($1,$2,'payment','other','p',$3,$4,'7',1,'cash',$5) RETURNING id`, [o, b, -cents, payer, ref]);
  const refs = async (b: number) => (await pool.query(`SELECT id,payer,receipt_reference FROM folio_entries WHERE booking_id=$1 ORDER BY id`, [b])).rows.map((r) => [Number(r.id), r.payer, r.receipt_reference]);

  const b = await booking();
  const l1 = Number((await pay(b, 12000, null)).rows[0].id), l2 = Number((await pay(b, 8000, null)).rows[0].id);
  await pay(b, 500, "pi_x");
  await pay(b, 700, null, "company");
  assert.equal((await fiscal.transmit(o, await doc(b, 17))).status, "sent");
  const after = await refs(b);
  assert.deepEqual(after.map((r) => r[2]), [`A-17#${l1}`, `A-17#${l2}`, "pi_x", null], "each guest line tagged, unique and deterministic; others untouched");
  assert.equal(notices.length, 0);
  // one line: the plain number
  const one = await booking();
  await pay(one, 20000, null);
  await fiscal.transmit(o, await doc(one, 18));
  assert.deepEqual((await refs(one)).map((r) => r[2]), ["A-18"]);
  // R6: only the payments the document covers — a payment posted after the document stays untagged (next document)
  const docAt = async (b: number, aa: number, at: number, type = "11.2", payer = "guest") => Number((await pool.query(`INSERT INTO fiscal_documents(owner_id,booking_id,payer,invoice_type,series,aa,issue_date,buckets_json,document_json,total_cents,status,created_by,created_at,updated_at) VALUES($1,$2,$3,$4,'A',$5,'2027-07-10','{}','{}',20000,'pending','7',$6,$6) RETURNING id`, [o, b, payer, type, aa, at])).rows[0].id);
  const payAt = async (b: number, at: number, payer = "guest") => Number((await pool.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,category,description,amount_cents,payer,actor_id,created_at,payment_method) VALUES($1,$2,'payment','other','p',-1000,$3,'7',$4,'cash') RETURNING id`, [o, b, payer, at])).rows[0].id);
  const later = await booking();
  await payAt(later, 50);
  const docId = await docAt(later, 30, 100);
  await payAt(later, 200);
  await fiscal.transmit(o, docId);
  assert.deepEqual((await refs(later)).map((r) => r[2]), ["A-30", null], "the later payment is not on this document");
  // R6: a receipt and an invoice of the same series and number on one booking never share a tag (unique per booking)
  const both = await booking();
  await payAt(both, 50, "guest");
  await payAt(both, 50, "company");
  await fiscal.transmit(o, await docAt(both, 40, 100, "11.2", "guest"));
  await fiscal.transmit(o, await docAt(both, 40, 100, "2.1", "company"));
  assert.deepEqual((await refs(both)).map((r) => r[2]), ["A-40", "2.1/A-40"]);
  assert.equal(notices.length, 0, "no unique-index clash");
  // tagging fails: the document stays sent, staff are told and the error is logged
  const f = await booking();
  await pay(f, 20000, null);
  fail = true;
  assert.equal((await fiscal.transmit(o, await doc(f, 19))).status, "sent");
  assert.equal(notices.length, 1);
  assert.match(notices[0], /A-19 was sent, but the folio payments could not be tagged/);
  assert.equal(logged.length, 1);
});

test("R7 LOW: issueDocument stores the moment the folio was read as the document's created_at (tag cutoff): a payment posted while the document is built is not tagged", async () => {
  const { readFileSync } = await import("node:fs");
  const vm = await import("node:vm");
  const { createRequire } = await import("node:module");
  const ts = (await import("typescript")).default;
  const { PGlite } = await import("@electric-sql/pglite");
  const require = createRequire(import.meta.url);
  const database = new PGlite();
  await database.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const pool = { query: async (sql: string, params: unknown[] = []) => { const r = await database.query(sql, params); return { rows: r.rows as Record<string, unknown>[], rowCount: r.affectedRows || r.rows.length }; } };
  const o = "hotel-corali";
  // a clock that moves 1 s per reading
  let clock = 1_000_000;
  class FakeDate extends Date { static now() { clock += 1000; return clock; } }
  let paidAt = 0;
  const b = Number((await pool.query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,total_cents,balance_cents,created_at) VALUES($1,'C-1','x','2027-07-10','2027-07-12','confirmed',20000,0,1) RETURNING id`, [o])).rows[0].id);
  const pay = (at: number) => pool.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,category,description,amount_cents,payer,actor_id,created_at,payment_method) VALUES($1,$2,'payment','other','p',-1000,'guest','7',$3,'cash')`, [o, b, at]);
  const deps: Record<string, unknown> = {
    "@/lib/db": { db: () => pool, withTransaction: async (fn: (c: unknown) => unknown) => fn(pool) },
    "@/lib/provider-connections": { providerCredentials: async () => ({ active: true, secrets: { username: "u", subscriptionKey: "k" }, settings: { issuerVat: "123456789" } }) },
    // the folio is read; then a payment is posted (another till) before the document row is written
    "@/lib/folio-db": { ensureFolio: async () => undefined, loadFolio: async () => { paidAt = FakeDate.now(); await pay(paidAt); return { nights: [], entries: [] }; } },
    "@/lib/pms-notifications": { pushNotification: async () => undefined },
    "@/lib/tape-chart": { hotelToday: () => "2027-07-10" },
    "../scripts/mydata-core.mjs": { invoiceXml: () => "<x/>", sendInvoice: async () => ({ statusCode: "Success", mark: "4000", uid: "U", qrUrl: null, errors: [] }), nextAttemptAt: () => 0, buildDocument: () => ({ aa: 1, issueDate: "2027-07-10", totals: { gross: 1000 }, paymentMethods: [] }), cancelInvoice: async () => ({}) },
    "@/lib/fiscal-core": { payerBuckets: () => ({ accommodation: 1000, extras: 0, fees: 0, climate: 0 }), remainingBuckets: (x: unknown) => x, remainingPayments: () => [] },
  };
  const compiled = ts.transpileModule(readFileSync("lib/fiscal.ts", "utf8"), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  const exports: Record<string, unknown> = {};
  vm.runInNewContext(compiled, { exports, require: (name: string) => (name in deps ? deps[name] : require(name)), console, Date: FakeDate, JSON, String, Number, Error, Promise, Object, Array }, { filename: "lib/fiscal.ts" });
  await pay(clock - 10_000); // paid before the document
  const fiscal = exports as { issueDocument: (o: string, b: number, payer: string, actor: string) => Promise<number> };
  const id = await fiscal.issueDocument(o, b, "guest", "7");
  const created = Number((await pool.query(`SELECT created_at FROM fiscal_documents WHERE id=$1`, [id])).rows[0].created_at);
  assert.ok(created < paidAt, "created_at is the moment the folio was read, before the payment posted meanwhile");
  // issueDocument transmitted it: only the payment the document covers is tagged
  assert.deepEqual((await pool.query(`SELECT receipt_reference FROM folio_entries WHERE booking_id=$1 ORDER BY created_at`, [b])).rows.map((r) => r.receipt_reference), ["A-1", null]);
});
