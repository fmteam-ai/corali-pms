// Next package 26/12/2026 (payments): Stripe refunds on the folio (webhook + «Επιστροφή μέσω Stripe»), the refund owed
// on a cancelled reservation, the reconcile with booked refunds, the Stripe page texts and the guest's «Πληρωμή υπολοίπου».
// Real schema (PGlite), Stripe faked: no network.
/* eslint-disable @typescript-eslint/no-explicit-any -- dynamic modules loaded from source for PGlite tests */
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { createRequire } from "node:module";
import ts from "typescript";
import { PGlite } from "@electric-sql/pglite";
import * as progress from "../scripts/payment-progress-core.mjs";
import * as automation from "../scripts/automation-core.mjs";
import { stripeReconcile } from "../scripts/stripe-reconcile-core.mjs";
import * as balanceCore from "../scripts/balance-collection-core.mjs";
const { balanceChargeForm } = balanceCore;
import { pmsDictionaries } from "../lib/pms-i18n.ts";

const require = createRequire(import.meta.url);
function moduleFromSource(path: string, dependencies: Record<string, unknown> = {}) {
  const compiled = ts.transpileModule(readFileSync(path, "utf8"), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  const exports: Record<string, unknown> = {};
  vm.runInNewContext(compiled, { exports, require: (name: string) => (name in dependencies ? dependencies[name] : require(name)), console: { ...console, warn: () => undefined, error: () => undefined }, Date, JSON, String, Number, Math, Map, Set, Array, Error, Promise, Object, Buffer, Intl, crypto, encodeURIComponent, Response, Request, URLSearchParams }, { filename: path });
  return exports as Record<string, any>;
}
type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, any>[]; rowCount: number }> };
const adapter = (d: { query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[]; affectedRows?: number }> }): Q => ({ query: async (sql, params = []) => { const r = await d.query(sql, params); return { rows: r.rows as Record<string, any>[], rowCount: r.affectedRows || r.rows.length }; } });

const o = "hotel-corali";
const notifications = { pushNotification: async (c: Q, owner: string, n: { kind: string; titleEl: string; titleEn: string; link?: string }) => { await c.query(`INSERT INTO pms_notifications(owner_id,kind,title_el,title_en,link,created_at) VALUES($1,$2,$3,$4,$5,$6)`, [owner, n.kind, n.titleEl, n.titleEn, n.link ?? "/pms", Date.now()]); } };
const folio = moduleFromSource("lib/folio.ts");
const folioDb = moduleFromSource("lib/folio-db.ts", { "@/lib/folio": folio });
const otaMod = moduleFromSource("lib/ota-booking.ts");
const refunds = moduleFromSource("lib/stripe-refunds.ts", { "@/lib/folio-db": folioDb, "@/lib/pms-notifications": notifications, "@/lib/ota-booking": otaMod, "../scripts/automation-core.mjs": automation });
const dueCore = moduleFromSource("lib/refund-due-core.ts", { "../scripts/automation-core.mjs": automation });
const due = moduleFromSource("lib/refund-due.ts", { "@/lib/folio": folio, "@/lib/refund-due-core": dueCore, "@/lib/ota-booking": otaMod, "../scripts/automation-core.mjs": automation });
const wait = moduleFromSource("lib/payment-wait-i18n.ts");
const balancePayment = moduleFromSource("lib/balance-payment.ts", { "../scripts/payment-progress-core.mjs": progress, "./payment-wait-i18n.ts": wait });
const guestPay = moduleFromSource("lib/guest-balance-payment.ts", { "@/lib/balance-payment": balancePayment, "@/lib/security/tokens": moduleFromSource("lib/security/tokens.ts"), "../scripts/payment-progress-core.mjs": progress, "../scripts/automation-core.mjs": automation, "../scripts/balance-collection-core.mjs": balanceCore });

async function setup() {
  const database = new PGlite();
  await database.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const pool = adapter(database);
  const tx = async (fn: (c: Q) => Promise<any>): Promise<any> => database.transaction((t) => fn(adapter(t as never)));
  let n = 0;
  /** A reservation with an opened folio: 2 nights of `total` and the Stripe payments given (receipt `pi` or `pi#n`). */
  async function booking(x: { total?: number; status?: string; payments?: { pi: string; cents: number; at?: number; method?: string }[]; ratePolicy?: string; cancellationDays?: number; checkIn?: string; cancelledAt?: number | null; channel?: string; email?: string | null } = {}) {
    const total = x.total ?? 40000, paid = (x.payments ?? []).reduce((s, p) => s + p.cents, 0);
    const r = await pool.query(
      `INSERT INTO bookings(owner_id,reference,guest_name,guest_email,check_in,check_out,status,total_cents,balance_cents,created_at,rate_policy,cancellation_days,cancelled_at,channel,folio_initialized_at) VALUES($1,$2,'Maria',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$9) RETURNING id,reference`,
      [o, `CR-2027-TEST${String(++n).padStart(4, "0")}`, x.email === undefined ? "maria@example.com" : x.email, x.checkIn ?? "2027-07-10", x.checkIn ? addDays(x.checkIn, 2) : "2027-07-12", x.status ?? "confirmed", total, Math.max(0, total - paid), Date.now() - 86_400_000, x.ratePolicy ?? "flexible", x.cancellationDays ?? 7, x.cancelledAt ?? null, x.channel ?? "direct"],
    );
    const id = Number(r.rows[0].id);
    const checkIn = x.checkIn ?? "2027-07-10";
    for (const [i, d] of [checkIn, addDays(checkIn, 1)].entries()) await pool.query(`INSERT INTO booking_nightly_rates(owner_id,booking_id,stay_date,amount_cents,original_cents,payer,updated_by,updated_at) VALUES($1,$2,$3,$4,$4,'guest','system',1)`, [o, id, d, i === 0 ? Math.ceil(total / 2) : Math.floor(total / 2)]);
    for (const p of x.payments ?? []) await pool.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,category,description,amount_cents,payer,actor_id,created_at,payment_method,receipt_reference) VALUES($1,$2,'payment','other','Stripe online',$3,'guest','system',$4,$5,$6)`, [o, id, -p.cents, p.at ?? Date.now() - 3_600_000, p.method ?? "stripe", p.pi]);
    return { id, reference: String(r.rows[0].reference) };
  }
  const row = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows[0];
  const refundLines = async (id: number) => (await pool.query(`SELECT amount_cents,receipt_reference,payment_method,actor_id FROM folio_entries WHERE booking_id=$1 AND entry_type='refund' ORDER BY id`, [id])).rows.map((r) => [Number(r.amount_cents), String(r.receipt_reference), String(r.payment_method), String(r.actor_id)]);
  const balance = async (id: number) => Number((await row(`SELECT balance_cents FROM bookings WHERE id=$1`, [id])).balance_cents);
  return { database, pool, tx, booking, row, refundLines, balance };
}
const plain = <T>(x: T): T => JSON.parse(JSON.stringify(x));
const addDays = (d: string, k: number) => new Date(Date.parse(`${d}T00:00:00Z`) + k * 86_400_000).toISOString().slice(0, 10);
const sec = () => Math.floor(Date.now() / 1000);
const refund = (id: string, pi: string, amount: number, x: { status?: string; created?: number; booking?: number } = {}) => ({ id, amount, currency: "eur", status: x.status ?? "succeeded", payment_intent: pi, created: x.created ?? sec(), metadata: x.booking ? { booking_id: String(x.booking) } : {} });
const event = (type: string, object: Record<string, unknown>) => ({ type, data: { object } });

// ---------------- the webhook ----------------

test("Π2 webhook: a full refund in Stripe writes one «Επιστροφή» line (method Stripe, refund id), audit by stripe-webhook; a duplicate event writes nothing", async () => {
  const t = await setup();
  const b = await t.booking({ total: 40000, payments: [{ pi: "pi_A", cents: 40000 }] });
  assert.equal(await t.balance(b.id), 0);
  const list = [refund("re_1", "pi_A", 40000)];
  const stripe = { listRefunds: async (pi: string) => (assert.equal(pi, "pi_A"), list) };
  const r = await refunds.applyStripeRefundEvent(t.tx, stripe, o, event("charge.refunded", { id: "ch_1", payment_intent: "pi_A", amount_refunded: 40000 }));
  assert.equal(r.status, 200);
  assert.deepEqual(await t.refundLines(b.id), [[40000, "re_1", "stripe", "stripe-webhook"]]);
  assert.equal(await t.balance(b.id), 40000, "balance recomputed from the folio");
  const audit = await t.row(`SELECT actor_id,action,after_json FROM reservation_audit WHERE booking_id=$1`, [b.id]);
  assert.equal(audit.actor_id, "stripe-webhook");
  assert.equal(audit.action, "stripe_refund");
  assert.match(audit.after_json, /re_1/);
  // the same event again, and the refund.updated of the same refund: nothing more
  await refunds.applyStripeRefundEvent(t.tx, stripe, o, event("charge.refunded", { id: "ch_1", payment_intent: "pi_A" }));
  await refunds.applyStripeRefundEvent(t.tx, stripe, o, event("refund.updated", refund("re_1", "pi_A", 40000)));
  assert.equal((await t.refundLines(b.id)).length, 1);
  await t.database.close();
});

test("Π2 webhook: partial refunds write only each new refund; an unknown payment is ignored; Stripe unreadable → 503 (sent again), not found → ignored", async () => {
  const t = await setup();
  const b = await t.booking({ total: 40000, payments: [{ pi: "pi_B", cents: 40000 }] });
  const list = [refund("re_a", "pi_B", 10000)];
  const stripe = { listRefunds: async () => list };
  await refunds.applyStripeRefundEvent(t.tx, stripe, o, event("charge.refunded", { payment_intent: "pi_B", amount_refunded: 10000 }));
  list.push(refund("re_b", "pi_B", 5000));
  await refunds.applyStripeRefundEvent(t.tx, stripe, o, event("charge.refunded", { payment_intent: "pi_B", amount_refunded: 15000 }));
  assert.deepEqual((await t.refundLines(b.id)).map((l) => [l[0], l[1]]), [[10000, "re_a"], [5000, "re_b"]]);
  assert.equal(await t.balance(b.id), 15000);
  // a payment no reservation has: 200, nothing written
  const unknown = await refunds.applyStripeRefundEvent(t.tx, { listRefunds: async () => [refund("re_x", "pi_OTHER", 100)] }, o, event("charge.refunded", { payment_intent: "pi_OTHER" }));
  assert.deepEqual([unknown.status, unknown.body.reason], [200, "UNKNOWN_PAYMENT"]);
  assert.equal(Number((await t.row(`SELECT count(*)::int AS n FROM stripe_refunds WHERE payment_intent_id='pi_OTHER'`)).n), 0);
  // no PaymentIntent on the object (e.g. a refund of a non-PI charge): ignored
  assert.equal((await refunds.applyStripeRefundEvent(t.tx, stripe, o, event("charge.refunded", { id: "ch_9" }))).body.reason, "NO_PAYMENT_INTENT");
  const down = await refunds.applyStripeRefundEvent(t.tx, { listRefunds: async () => { throw Object.assign(Error("down"), { statusCode: 500 }); } }, o, event("charge.refunded", { payment_intent: "pi_B" }));
  assert.equal(down.status, 503);
  const gone = await refunds.applyStripeRefundEvent(t.tx, { listRefunds: async () => { throw Object.assign(Error("missing"), { statusCode: 404 }); } }, o, event("charge.refunded", { payment_intent: "pi_B" }));
  assert.equal(gone.status, 200);
  assert.equal((await t.refundLines(b.id)).length, 2);
  await t.database.close();
});

test("Π2 webhook: a refund that fails after it was booked is cancelled by a line of its own and staff are told; once only", async () => {
  const t = await setup();
  const b = await t.booking({ total: 40000, payments: [{ pi: "pi_F", cents: 40000 }] });
  const stripe = { listRefunds: async () => [refund("re_f", "pi_F", 12000, { status: "pending" })] };
  await refunds.applyStripeRefundEvent(t.tx, stripe, o, event("refund.created", refund("re_f", "pi_F", 12000, { status: "pending" })));
  assert.equal(await t.balance(b.id), 12000);
  const failed = refund("re_f", "pi_F", 12000, { status: "failed" });
  await refunds.applyStripeRefundEvent(t.tx, { listRefunds: async () => [refund("re_f", "pi_F", 12000, { status: "pending" })] }, o, event("refund.failed", failed));
  assert.deepEqual((await t.refundLines(b.id)).map((l) => [l[0], l[1]]), [[12000, "re_f"], [-12000, "re_f:failed"]]);
  assert.equal(await t.balance(b.id), 0);
  assert.match(String((await t.row(`SELECT title_el FROM pms_notifications ORDER BY id DESC LIMIT 1`)).title_el), /ΑΠΕΤΥΧΕ/);
  await refunds.applyStripeRefundEvent(t.tx, { listRefunds: async () => [failed] }, o, event("refund.updated", failed));
  assert.equal((await t.refundLines(b.id)).length, 2, "the failure is booked once");
  assert.equal(Number((await t.row(`SELECT count(*)::int AS n FROM pms_notifications`)).n), 1);
  await t.database.close();
});

test("Π2 webhook: a refund older than the folio payment is not booked again (the payment was recorded at the amount kept)", async () => {
  const t = await setup();
  const b = await t.booking({ total: 40000, payments: [{ pi: "pi_P", cents: 30000, at: Date.now() }] });
  await refunds.applyStripeRefundEvent(t.tx, { listRefunds: async () => [refund("re_old", "pi_P", 10000, { created: sec() - 7200 })] }, o, event("charge.refunded", { payment_intent: "pi_P" }));
  assert.deepEqual(await t.refundLines(b.id), []);
  assert.equal((await t.row(`SELECT status FROM stripe_refunds WHERE refund_id='re_old'`)).status, "predates");
  await t.database.close();
});

test("Π2 webhook: one payment for two rooms — the refund goes to the room named in its metadata, else by what each still holds", async () => {
  const t = await setup();
  const a = await t.booking({ total: 20000, payments: [{ pi: "pi_M#1", cents: 20000 }] });
  const b = await t.booking({ total: 20000, payments: [{ pi: "pi_M#2", cents: 20000 }] });
  assert.deepEqual(plain(refunds.allocateRefund(25000, [{ bookingId: a.id, paid: 20000, refunded: 0 }, { bookingId: b.id, paid: 20000, refunded: 0 }], null)), [{ bookingId: a.id, cents: 20000 }, { bookingId: b.id, cents: 5000 }]);
  await refunds.applyStripeRefundEvent(t.tx, { listRefunds: async () => [refund("re_m1", "pi_M", 7000, { booking: b.id })] }, o, event("charge.refunded", { payment_intent: "pi_M" }));
  assert.deepEqual((await t.refundLines(b.id)).map((l) => l[0]), [7000]);
  assert.deepEqual(await t.refundLines(a.id), []);
  await refunds.applyStripeRefundEvent(t.tx, { listRefunds: async () => [refund("re_m1", "pi_M", 7000, { booking: b.id }), refund("re_m2", "pi_M", 25000)] }, o, event("charge.refunded", { payment_intent: "pi_M" }));
  assert.deepEqual((await t.refundLines(a.id)).map((l) => l[0]), [20000]);
  assert.deepEqual((await t.refundLines(b.id)).map((l) => l[0]), [7000, 5000]);
  await t.database.close();
});

test("Π2 webhook route: refund events go to the refund booking, before the checkout filter; signature check unchanged", () => {
  const src = readFileSync("app/api/webhooks/stripe/route.ts", "utf8");
  const constructAt = src.indexOf("constructEvent("), refundAt = src.indexOf("REFUND_EVENTS.includes(event.type)"), filterAt = src.indexOf('if(event.type!=="checkout.session.completed"');
  assert.ok(constructAt > 0 && refundAt > constructAt && filterAt > refundAt, "verified first, then refunds, then the checkout events");
  assert.deepEqual(plain(refunds.REFUND_EVENTS), ["charge.refunded", "charge.refund.updated", "refund.created", "refund.updated", "refund.failed"]);
});

// ---------------- «Επιστροφή μέσω Stripe» ----------------

function fakeStripe(x: { received?: number; refunded?: number; status?: string } = {}) {
  const calls: { params: any; key: string }[] = [];
  const byKey = new Map<string, any>();
  let n = 0;
  return {
    calls,
    listRefunds: async () => [],
    retrieveIntent: async (id: string) => ({ id, status: x.status ?? "succeeded", amount_received: x.received ?? 40000, latest_charge: { id: "ch_1", amount_refunded: x.refunded ?? 0, disputed: false } }),
    createRefund: async (params: any, key: string) => {
      calls.push({ params, key });
      if (!byKey.has(key)) byKey.set(key, { id: `re_pms${++n}`, amount: params.amount, currency: "eur", status: "succeeded", payment_intent: params.payment_intent, created: sec(), metadata: params.metadata });
      return byKey.get(key);
    },
  };
}

test("Π2 PMS refund: needs the second confirmation, stays within what was paid and what Stripe holds; written once — the webhook that follows adds nothing", async () => {
  const t = await setup();
  const b = await t.booking({ total: 40000, status: "cancelled", payments: [{ pi: "pi_R", cents: 40000 }] });
  const s = fakeStripe();
  const base = { ownerId: o, actor: "7", bookingId: b.id, paymentIntent: "pi_R", requestId: "req-0000-pms1" };
  await assert.rejects(refunds.refundFromPms(t.tx, s, { ...base, requestId: undefined, amountCents: 15000, confirmAmountCents: 15000 }), /REQUEST_ID_REQUIRED/, "2nd review: no refund without a request id");
  await assert.rejects(refunds.refundFromPms(t.tx, s, { ...base, amountCents: 15000 }), /CONFIRM_REFUND:15000/);
  await assert.rejects(refunds.refundFromPms(t.tx, s, { ...base, amountCents: 15000, confirmAmountCents: 1500 }), /CONFIRM_REFUND/);
  await assert.rejects(refunds.refundFromPms(t.tx, s, { ...base, amountCents: 50000, confirmAmountCents: 50000 }), /REFUND_EXCEEDS_PAID:40000/);
  await assert.rejects(refunds.refundFromPms(t.tx, fakeStripe({ refunded: 30000 }), { ...base, amountCents: 15000, confirmAmountCents: 15000 }), /REFUND_EXCEEDS_STRIPE:10000/);
  await assert.rejects(refunds.refundFromPms(t.tx, s, { ...base, paymentIntent: "pi_NOPE", amountCents: 100, confirmAmountCents: 100 }), /REFUND_NO_PAYMENT/);
  assert.equal(s.calls.length, 0, "nothing sent to Stripe");
  const r = await refunds.refundFromPms(t.tx, s, { ...base, amountCents: 15000, confirmAmountCents: 15000 });
  assert.deepEqual([r.refundId, r.booked], ["re_pms1", 15000]);
  assert.equal(s.calls[0].key, `corali-refund-pi_R-${b.id}-15000-rreq-0000-pms1`, "payment, reservation, amount and the panel's request id");
  assert.deepEqual(plain(s.calls[0].params.metadata), { kind: "pms_refund", owner_id: o, booking_id: String(b.id), booking_reference: b.reference, actor: "7" });
  assert.deepEqual(await t.refundLines(b.id), [[15000, "re_pms1", "stripe", "7"]]);
  // Stripe's webhook for the same refund: no second line
  await refunds.applyStripeRefundEvent(t.tx, { listRefunds: async () => [refund("re_pms1", "pi_R", 15000, { booking: b.id })] }, o, event("charge.refunded", { payment_intent: "pi_R" }));
  assert.equal((await t.refundLines(b.id)).length, 1);
  // what is left to refund from this payment
  assert.deepEqual(plain((await refunds.stripePaymentsOfBooking(t.pool, o, b.id)).map((p: any) => [p.paymentIntent, p.refundableCents])), [["pi_R", 25000]]);
  await t.database.close();
});

test("Π2 PMS refund: a double click sends one refund (same idempotency key → the same Stripe refund, booked once)", async () => {
  const t = await setup();
  const b = await t.booking({ total: 40000, status: "cancelled", payments: [{ pi: "pi_D", cents: 40000 }] });
  const s = fakeStripe();
  const input = { ownerId: o, actor: "7", bookingId: b.id, paymentIntent: "pi_D", amountCents: 40000, confirmAmountCents: 40000, requestId: "req-0000-double", now: 1_800_000_000_000 };
  const both = await Promise.allSettled([refunds.refundFromPms(t.tx, s, input), refunds.refundFromPms(t.tx, s, input)]);
  assert.ok(both.some((x) => x.status === "fulfilled"));
  assert.equal(new Set(s.calls.map((c) => c.key)).size, 1, "one key");
  assert.deepEqual((await t.refundLines(b.id)).map((l) => l[0]), [40000]);
  // after it: nothing left — a third press is refused before Stripe
  await assert.rejects(refunds.refundFromPms(t.tx, s, input), /REFUND_EXCEEDS_PAID:0/);
  await t.database.close();
});

test("Π2 PMS refund: wiring — permission, route action, panel with double confirmation", () => {
  const route = readFileSync("app/api/pms/reservations/[id]/stripe/route.ts", "utf8");
  assert.match(route, /requireApiUser\("folios\.write"\)/);
  assert.match(route, /action: z\.literal\("refund"\)/);
  assert.match(route, /refundFromPms\(withTransaction/);
  const panel = readFileSync("app/pms/reservations/[id]/stripe-panel.tsx", "utf8");
  assert.match(panel, /confirm\(t\("stp\.refund\.confirm"/);
  assert.match(panel, /prompt\(t\("stp\.refund\.typeAmount"/);
  for (const lang of ["el", "en"] as const) for (const k of ["stp.refund.button", "stp.err.CONFIRM_REFUND", "stp.err.REFUND_EXCEEDS_STRIPE", "res.refundDue", "res.refundCash", "refunds.title", "res.sendBalanceLink"]) assert.ok((pmsDictionaries[lang] as Record<string, string>)[k], `${lang} ${k}`);
});

// ---------------- reconcile ----------------

test("Π2 reconcile: a refund the folio shows is no difference; one the PMS never booked still is", async () => {
  const t = await setup();
  const at = Date.now();
  const b = await t.booking({ total: 40000, payments: [{ pi: "pi_K", cents: 40000 }] });
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pi_K','payment','succeeded',40000,$3),($1,$2,'stripe','pi_L','payment','succeeded',10000,$3)`, [o, b.id, at]);
  const intents = [
    { id: "pi_K", status: "succeeded", amount_received: 40000, created: sec(), latest_charge: { amount_refunded: 10000 } },
    { id: "pi_L", status: "succeeded", amount_received: 10000, created: sec(), latest_charge: { amount_refunded: 4000 } },
  ];
  const fetchImpl = (async () => new Response(JSON.stringify({ data: intents, has_more: false }), { status: 200 })) as unknown as typeof fetch;
  const before = await stripeReconcile({ pool: t.pool, owner: o, secretKey: "sk_test_x", fromMs: at - 86_400_000, toMs: at + 60_000, fetchImpl });
  assert.deepEqual(plain(before.issues.filter((i: any) => i.kind === "amount_differs").map((i: any) => i.providerRef).sort()), ["pi_K", "pi_L"]);
  await refunds.applyStripeRefundEvent(t.tx, { listRefunds: async () => [refund("re_k", "pi_K", 10000)] }, o, event("charge.refunded", { payment_intent: "pi_K" }));
  const after = await stripeReconcile({ pool: t.pool, owner: o, secretKey: "sk_test_x", fromMs: at - 86_400_000, toMs: at + 60_000, fetchImpl });
  assert.deepEqual(plain(after.issues.filter((i: any) => i.kind === "amount_differs").map((i: any) => i.providerRef)), ["pi_L"]);
  await t.database.close();
});

// ---------------- refund owed on a cancelled reservation ----------------

test("Π2 refund due: policy refund less refunds made; default refund method follows the payment; the list of cancelled reservations", async () => {
  assert.deepEqual(dueCore.refundDue({ status: "cancelled", paymentsCents: 20000, refundsCents: 0, ratePolicy: "flexible", cancellationDays: 7, refundPercent: null, checkIn: "2027-07-20", cancelledOn: "2027-07-01" }).dueCents, 20000);
  assert.equal(dueCore.refundDue({ status: "cancelled", paymentsCents: 20000, refundsCents: 5000, ratePolicy: "flexible", cancellationDays: 7, refundPercent: null, checkIn: "2027-07-20", cancelledOn: "2027-07-01" }).dueCents, 15000);
  assert.equal(dueCore.refundDue({ status: "cancelled", paymentsCents: 20000, refundsCents: 0, ratePolicy: "non_refundable", cancellationDays: 7, refundPercent: null, checkIn: "2027-07-20", cancelledOn: "2027-07-01" }).dueCents, 0);
  assert.equal(dueCore.refundDue({ status: "confirmed", paymentsCents: 20000, refundsCents: 0, ratePolicy: "flexible", cancellationDays: 7, refundPercent: null, checkIn: "2027-07-20", cancelledOn: "2027-07-01" }).dueCents, 0);
  const methods = ["cash", "pos", "bank", "stripe", "viva", "other"];
  assert.equal(dueCore.defaultRefundMethod([{ entry_type: "payment", amount_cents: -10000, payment_method: "cash", created_at: 1 }, { entry_type: "payment", amount_cents: -20000, payment_method: "stripe", created_at: 2 }], methods), "stripe");
  assert.equal(dueCore.defaultRefundMethod([{ entry_type: "payment", amount_cents: -10000, payment_method: "cash", created_at: 1 }, { entry_type: "payment", amount_cents: -20000, payment_method: "stripe", created_at: 2 }, { entry_type: "refund", amount_cents: 20000, payment_method: "stripe", created_at: 3 }], methods), "cash", "the Stripe money already went back");
  assert.equal(dueCore.defaultRefundMethod([], methods), "cash");
  const t = await setup();
  const day = 86_400_000, now = Date.now();
  const owed = await t.booking({ status: "cancelled", total: 20000, payments: [{ pi: "pi_C", cents: 20000 }], checkIn: addDays(new Date(now).toISOString().slice(0, 10), 60), cancelledAt: now - 3 * day });
  await t.booking({ status: "cancelled", total: 20000, payments: [{ pi: "pi_N", cents: 20000 }], ratePolicy: "non_refundable", cancelledAt: now - day });
  await t.booking({ status: "confirmed", total: 20000, payments: [{ pi: "pi_Y", cents: 20000 }] });
  const list = await due.refundsDueList(t.pool, o, now);
  assert.deepEqual(plain(list.map((r: any) => [r.id, r.dueCents, r.days])), [[owed.id, 20000, 3]]);
  // refunded through Stripe: off the list
  await refunds.applyStripeRefundEvent(t.tx, { listRefunds: async () => [refund("re_c", "pi_C", 20000)] }, o, event("charge.refunded", { payment_intent: "pi_C" }));
  assert.deepEqual(plain(await due.refundsDueList(t.pool, o, now)), []);
  await t.database.close();
});

test("Π2 refund due: wiring — reservation page, Reliability center and PMS home, hotel «refund due» alert wired", () => {
  const page = readFileSync("app/pms/reservations/[id]/page.tsx", "utf8");
  assert.match(page, /refundDueView\(/);
  assert.match(page, /t\("res\.refundDue"\)/);
  assert.match(page, /href="#stripe-refund"/);
  assert.match(readFileSync("app/pms/reservations/[id]/folio-panel.tsx", "utf8"), /defaultRefundMethod\(folio\.entries, refundMethods\)/);
  assert.match(readFileSync("app/pms/reliability/page.tsx", "utf8"), /<RefundsDueList/);
  assert.match(readFileSync("app/pms/page.tsx", "utf8"), /<RefundsDueList/);
  assert.match(readFileSync("lib/guest-self-service.ts", "utf8"), /afterBookingCancel\(/);
  assert.match(readFileSync("app/api/pms/reservations/[id]/route.ts", "utf8"), /afterBookingCancel\(/);
});

// ---------------- Stripe page texts ----------------

test("Stripe pages: booking number first, in metadata and in the statement suffix; «do not close» in 6 languages", () => {
  for (const lang of ["el", "en", "fr", "de", "it", "es"]) {
    for (const kind of ["booking", "balance"] as const) {
      const m = wait.submitMessage(lang, kind, "Note");
      assert.ok(m.startsWith("Note\n\n") && m.length <= 1200, `${lang} ${kind}`);
    }
    assert.ok(wait.returnWaitText[lang].title && wait.returnWaitText[lang].body);
    assert.ok(wait.balancePayText[lang].pay.includes("{amount}") && wait.balancePayText[lang].autoCharge.includes("{date}"));
  }
  assert.equal(wait.submitMessage("xx", "booking"), wait.checkoutWaitText.en);
  assert.equal(wait.submitMessage("el", "booking", "x".repeat(1300)), wait.checkoutWaitText.el, "too long for Stripe: the waiting text alone");
  assert.equal(wait.statementSuffix("CR-2026-B8592CB3"), "CRB8592CB3");
  assert.equal(wait.statementSuffix("RES-1"), null);
  const form = balanceChargeForm({ id: 7, reference: "CR-2026-B8592CB3", payment_customer_ref: "cus_1", payment_method_ref: "pm_1" }, 100);
  assert.equal(form.get("description"), "CR-2026-B8592CB3 · Hotel Corali balance");
  assert.equal(form.get("statement_descriptor_suffix"), "CRB8592CB3");
  assert.equal(form.get("metadata[booking_reference]"), "CR-2026-B8592CB3");
  const checkout = readFileSync("app/api/public/checkout/route.ts", "utf8");
  assert.match(checkout, /booking_reference:reference/);
  assert.match(checkout, /name:`\$\{reference\} · /);
  assert.match(checkout, /submitMessage\(i\.language,"booking"/);
  assert.match(readFileSync("lib/booking-fulfillment.ts", "utf8"), /source\.booking_reference/);
  assert.match(readFileSync("lib/pms-card-charge.ts", "utf8"), /description: `\$\{b\.reference\} · /);
  assert.match(readFileSync("app/book/result/result.tsx", "utf8"), /returnWaitText\[lang\]/);
});

// ---------------- «Πληρωμή υπολοίπου» in «Η κράτησή μου» ----------------

function fakeSessions() {
  const created: any[] = [], store = new Map<string, any>();
  return {
    created,
    create: async (params: any, opts: { idempotencyKey: string }) => {
      const id = `cs_${created.length + 1}`, s = { id, url: `https://checkout.stripe.test/${id}`, status: "open", amount_total: params.line_items[0].price_data.unit_amount, payment_status: "unpaid" };
      created.push({ params, key: opts.idempotencyKey });
      store.set(id, s);
      return s;
    },
    retrieve: async (id: string) => store.get(id),
    expire: async (id: string) => ({ ...store.get(id), status: "expired" }),
  };
}
const payInput = (bookingId: number) => ({ ownerId: o, origin: "https://book.test", bookingId, lang: "de", seal: (token: string) => `sealed:${token.length}` });

test("Πληρωμή υπολοίπου: a double click opens one Stripe page (the live link reused), with the booking number and the German «do not close»", async () => {
  const t = await setup();
  const b = await t.booking({ total: 40000, payments: [{ pi: "pi_G", cents: 10000 }] });
  const sessions = fakeSessions();
  const [u1, u2] = [await guestPay.startGuestBalancePayment(t.tx, sessions, payInput(b.id)), await guestPay.startGuestBalancePayment(t.tx, sessions, payInput(b.id))];
  assert.equal(u1, u2);
  assert.equal(sessions.created.length, 1);
  const p = sessions.created[0].params;
  assert.equal(p.line_items[0].price_data.unit_amount, 30000);
  assert.ok(p.line_items[0].price_data.product_data.name.startsWith(b.reference));
  assert.equal(p.payment_intent_data.metadata.booking_reference, b.reference);
  assert.equal(p.custom_text.submit.message, wait.balanceWaitText.de);
  assert.equal(p.cancel_url, "https://book.test/manage-booking?lang=de&payment=cancelled");
  const links = (await t.pool.query(`SELECT status,token_encrypted FROM balance_payment_links WHERE booking_id=$1`, [b.id])).rows;
  assert.deepEqual(links.map((l) => [l.status, l.token_encrypted]), [["checkout_pending", "sealed:43"]], "one link, sealed like the emailed ones");
  await t.database.close();
});

test("Πληρωμή υπολοίπου: not while a card payment is in progress or under review; nothing after the automatic charge took the balance", async () => {
  const t = await setup();
  const today = new Date().toISOString().slice(0, 10);
  const b = await t.booking({ total: 40000, payments: [{ pi: "pi_H", cents: 10000 }] });
  const sessions = fakeSessions();
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pi_proc','payment','processing',30000,$3)`, [o, b.id, Date.now()]);
  await assert.rejects(guestPay.startGuestBalancePayment(t.tx, sessions, payInput(b.id)), /PAYMENT_IN_PROGRESS/);
  const state = await guestPay.guestBalanceState(t.pool, o, b.id, today);
  assert.deepEqual([state.canPay, state.reason], [false, "in_progress"]);
  // the automatic charge went through: the balance is 0 — nothing to pay, no page
  await t.pool.query(`DELETE FROM payment_transactions WHERE provider_reference='pi_proc'`);
  await t.pool.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,category,description,amount_cents,payer,actor_id,created_at,payment_method,receipt_reference) VALUES($1,$2,'payment','other','auto',-30000,'guest','system',$3,'stripe','pi_auto')`, [o, b.id, Date.now()]);
  await t.tx((c) => folioDb.recalcBooking(c, o, b.id));
  await assert.rejects(guestPay.startGuestBalancePayment(t.tx, sessions, payInput(b.id)), /NOTHING_DUE/);
  assert.equal((await guestPay.guestBalanceState(t.pool, o, b.id, today)).canPay, false);
  assert.equal(sessions.created.length, 0);
  await t.database.close();
});

test("Πληρωμή υπολοίπου: the automatic charge day is shown (and paying earlier stays possible)", async () => {
  const t = await setup();
  const b = await t.booking({ total: 40000, payments: [{ pi: "pi_J", cents: 10000 }], checkIn: "2099-08-20" });
  await t.pool.query(`UPDATE bookings SET payment_customer_ref='cus_1',payment_method_ref='pm_1',balance_charge_days=10 WHERE id=$1`, [b.id]);
  const s = await guestPay.guestBalanceState(t.pool, o, b.id, "2099-07-01");
  assert.deepEqual([s.canPay, s.autoChargeOn, s.balanceCents], [true, "2099-08-10", 30000]);
  assert.equal(guestPay.autoChargeDay({ status: "confirmed", balance_cents: 1, check_in: "2099-08-20", balance_charge_days: 10, payment_customer_ref: null, payment_method_ref: "pm" }, { active: true, days: 7 }, "2099-07-01"), null, "no saved card: no automatic charge");
  assert.equal(guestPay.autoChargeDay({ status: "confirmed", balance_cents: 1, check_in: "2099-08-20", balance_charge_days: null, payment_customer_ref: "c", payment_method_ref: "p" }, { active: true, days: 7 }, "2099-08-18"), "2099-08-18", "a day already past: the next run");
  await t.database.close();
});

test("Αποστολή συνδέσμου πληρωμής υπολοίπου: queues the existing «balance» message (email, WhatsApp with consent); again after it was sent", async () => {
  const t = await setup();
  const b = await t.booking({ total: 40000, payments: [{ pi: "pi_Q", cents: 10000 }] });
  assert.deepEqual(plain(await t.tx((c) => guestPay.queueBalanceLinkMessage(c, o, b.id))), ["email"]);
  await t.pool.query(`UPDATE message_deliveries SET status='sent' WHERE booking_id=$1`, [b.id]);
  await t.pool.query(`UPDATE bookings SET whatsapp_opt_in=1,guest_phone='+30 000' WHERE id=$1`, [b.id]);
  await t.pool.query(`INSERT INTO message_automation_settings(owner_id,whatsapp_enabled,updated_at) VALUES($1,1,1)`, [o]);
  assert.deepEqual(plain(await t.tx((c) => guestPay.queueBalanceLinkMessage(c, o, b.id))), ["email", "whatsapp"]);
  const rows = (await t.pool.query(`SELECT event_key,channel,status FROM message_deliveries WHERE booking_id=$1 ORDER BY channel`, [b.id])).rows.map((r) => [r.event_key, r.channel, r.status]);
  assert.deepEqual(rows, [["balance", "email", "pending"], ["balance", "whatsapp", "pending"]]);
  const none = await t.booking({ total: 40000, payments: [{ pi: "pi_Z", cents: 40000 }] });
  await assert.rejects(t.tx((c) => guestPay.queueBalanceLinkMessage(c, o, none.id)), /NOTHING_DUE/);
  const ota = await t.booking({ total: 40000, channel: "booking.com" });
  await assert.rejects(t.tx((c) => guestPay.queueBalanceLinkMessage(c, o, ota.id)), /OTA/);
  const noMail = await t.booking({ total: 40000, email: null });
  await t.pool.query(`UPDATE message_automation_settings SET whatsapp_enabled=0 WHERE owner_id=$1`, [o]);
  await assert.rejects(t.tx((c) => guestPay.queueBalanceLinkMessage(c, o, noMail.id)), /NO_CHANNEL/);
  await t.database.close();
});

test("a refunded reservation is neither charged again nor cancelled as unpaid by the balance cron", async () => {
  const { refundedBookingSql } = await import("../scripts/balance-collection-core.mjs");
  const { PGlite } = await import("@electric-sql/pglite");
  const pg = new PGlite();
  await pg.exec(`CREATE TABLE bookings(id bigint, owner_id text); CREATE TABLE stripe_refunds(owner_id text, booking_id bigint, status text);
    INSERT INTO bookings VALUES (1,'o'),(2,'o'),(3,'o'),(4,'x');
    INSERT INTO stripe_refunds VALUES ('o',1,'succeeded'),('o',2,'failed'),('o',3,'pending'),('o',4,'succeeded');`);
  const free = (await pg.query(`SELECT id FROM bookings WHERE NOT ${refundedBookingSql("bookings.owner_id", "bookings.id")} ORDER BY id`)).rows.map((r: any) => Number(r.id));
  assert.deepEqual(free, [2, 4], "succeeded / pending refunds hold the booking; a failed one does not; another owner's refund never matches");
  const run = readFileSync("scripts/run-balance-collection.mjs", "utf8");
  assert.equal(run.match(/AND NOT \$\{refundedBookingSql\("bookings\.owner_id", "bookings\.id"\)\}/g)?.length, 2, "both the deadline cancellation and the automatic card charge skip it");
  await pg.close();
});

test("a manual folio refund with method «stripe» is refused (the refund button / Stripe event books it): never counted twice", () => {
  const route = readFileSync("app/api/pms/reservations/[id]/folio/route.ts", "utf8");
  assert.match(route, /if \(x\.entryType === "refund"\) \{\n(?:\s*\/\/[^\n]*\n)*\s*if \(\(x\.paymentMethod \?\? ""\)\.trim\(\)\.toLowerCase\(\) === "stripe"\) throw Error\("STRIPE_REFUND_USE_BUTTON"\);/);
  assert.match(route, /"STRIPE_REFUND_USE_BUTTON"\]\.includes\(m\) \? 409/);
  const panel = readFileSync("app/pms/reservations/[id]/folio-panel.tsx", "utf8");
  assert.match(panel, /const refundMethods = methods\.filter\(\(m\) => m !== "stripe"\);/);
  assert.match(panel, /\(entryType === "refund" \? refundMethods : methods\)\.map/);
  assert.match(panel, /defaultRefundMethod\(folio\.entries, refundMethods\)/);
});

// ---------------- review fixes 26/12/2026 ----------------

test("review 1: refunds Stripe made before the feature went live (typed on the folio by hand) are recorded `before_live`, never booked; refund due counts the hand-typed line once", async () => {
  const t = await setup();
  const now = Date.now(), hour = 3_600_000;
  // the install recorded the moment (scripts/migrate-core) half an hour ago
  await t.pool.query(`INSERT INTO schema_data_migrations(key,applied_at,how) VALUES($1,$2,'applied')`, [refunds.liveKey(o), now - hour / 2]);
  const b = await t.booking({ total: 40000, status: "cancelled", cancelledAt: now - 86_400_000, checkIn: addDays(new Date(now).toISOString().slice(0, 10), 60), payments: [{ pi: "pi_H", cents: 40000, at: now - 3 * hour }] });
  // staff typed the old Stripe refund on the folio by hand (method POS), before the feature
  await t.pool.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,category,description,amount_cents,payer,actor_id,created_at,payment_method) VALUES($1,$2,'refund','other','Επιστροφή',10000,'guest','7',$3,'pos')`, [o, b.id, now - 2 * hour]);
  const view = async () => due.refundDueView({ status: "cancelled", rate_policy: "flexible", cancellation_days: 7, refund_percent: null, check_in: addDays(new Date(now).toISOString().slice(0, 10), 60), cancelled_at: now - 86_400_000 }, await t.tx(async (c) => folioDb.folioView(c, o, (await c.query(`SELECT * FROM bookings WHERE id=$1`, [b.id])).rows[0])), now);
  assert.equal((await view()).dueCents, 30000);
  // the first refund event of this payment lists the old refund too, and a new one
  const list = [refund("re_hist", "pi_H", 10000, { created: Math.floor((now - 2 * hour) / 1000) }), refund("re_new", "pi_H", 5000)];
  const r = await refunds.applyStripeRefundEvent(t.tx, { listRefunds: async () => list }, o, event("charge.refunded", { payment_intent: "pi_H" }));
  assert.deepEqual(plain(r.body), { ok: true, refunds: 1, reversed: 0 });
  assert.deepEqual((await t.refundLines(b.id)).map((l) => [l[0], l[1], l[2]]), [[10000, "null", "pos"], [5000, "re_new", "stripe"]], "only the new refund is booked");
  assert.equal((await t.row(`SELECT status FROM stripe_refunds WHERE refund_id='re_hist'`)).status, "before_live");
  // staff see it; Stripe no longer holds that money
  assert.deepEqual(plain(await refunds.unbookedStripeRefunds(t.pool, o, b.id)), [{ refundId: "re_hist", paymentIntent: "pi_H", cents: 10000, status: "before_live" }]);
  assert.deepEqual(plain((await refunds.stripePaymentsOfBooking(t.pool, o, b.id)).map((p: any) => [p.refundedCents, p.refundableCents])), [[15000, 25000]]);
  // refund due: the hand-typed line and the booked new refund, each once
  assert.equal((await view()).dueCents, 25000);
  assert.deepEqual(plain((await due.refundsDueList(t.pool, o, now)).map((x: any) => [x.id, x.dueCents])), [[b.id, 25000]]);
  // the same event again: nothing more
  await refunds.applyStripeRefundEvent(t.tx, { listRefunds: async () => list }, o, event("charge.refunded", { payment_intent: "pi_H" }));
  assert.equal((await t.refundLines(b.id)).length, 2);
  // the old refund reported failed later: recorded, no folio line (none was booked), staff told
  await refunds.applyStripeRefundEvent(t.tx, { listRefunds: async () => list }, o, event("refund.failed", { ...list[0], status: "failed" }));
  assert.equal((await t.row(`SELECT status FROM stripe_refunds WHERE refund_id='re_hist'`)).status, "failed");
  assert.equal((await t.refundLines(b.id)).length, 2);
  assert.match(String((await t.row(`SELECT title_el FROM pms_notifications ORDER BY id DESC LIMIT 1`)).title_el), /re_hist/);
  await t.database.close();
});

test("review 1: the live moment is recorded once by the installer (migrate-core) and, on a database never migrated, on first use at that very moment (no grace) — never moved", async () => {
  const t = await setup();
  const first = await t.tx((c) => refunds.stripeRefundsLiveSince(c, o, 1_800_000_000_000));
  assert.equal(first, 1_800_000_000_000, "2nd review: exactly now, not an hour back");
  assert.match(readFileSync("lib/stripe-refunds.ts", "utf8"), /if \(!warnedLazyLive\) \{ warnedLazyLive = true; console\.warn\(/, "a warning, once");
  assert.equal(await t.tx((c) => refunds.stripeRefundsLiveSince(c, o, 1_900_000_000_000)), first, "never moved");
  assert.notEqual(await t.tx((c) => refunds.stripeRefundsLiveSince(c, "other-owner", 1_900_000_000_000)), first, "per owner");
  const migrate = readFileSync("scripts/migrate-core.mjs", "utf8");
  assert.match(migrate, /INSERT INTO schema_data_migrations\(key,applied_at,how\) VALUES\(\$1,\$2,'applied'\) ON CONFLICT \(key\) DO NOTHING`, \[`feature:stripe-refunds-live:\$\{o\.ownerId\}`, now\]/);
  assert.equal(refunds.liveKey(o), `feature:stripe-refunds-live:${o}`);
  await t.database.close();
});

test("review 2: a retry after a timed-out refund that went through sends the same idempotency key — Stripe refunds once, booked once", async () => {
  const t = await setup();
  const b = await t.booking({ total: 40000, status: "cancelled", payments: [{ pi: "pi_T", cents: 40000 }] });
  const byKey = new Map<string, any>(), keys: string[] = [];
  let refunded = 0, timeout = true;
  const stripe = {
    listRefunds: async () => [...byKey.values()],
    retrieveIntent: async (id: string) => ({ id, status: "succeeded", amount_received: 40000, latest_charge: { amount_refunded: refunded, disputed: false } }),
    createRefund: async (params: any, key: string) => {
      keys.push(key);
      if (!byKey.has(key)) { byKey.set(key, { id: `re_t${byKey.size + 1}`, amount: params.amount, currency: "eur", status: "succeeded", payment_intent: params.payment_intent, created: sec(), metadata: params.metadata }); refunded += params.amount; }
      if (timeout) { timeout = false; throw Object.assign(Error("timeout"), { type: "StripeConnectionError" }); }
      return byKey.get(key);
    },
  };
  const input = { ownerId: o, actor: "7", bookingId: b.id, paymentIntent: "pi_T", amountCents: 15000, confirmAmountCents: 15000, requestId: "3f1c2a9e-1111-4bbb-8ccc-0123456789ab" };
  await assert.rejects(refunds.refundFromPms(t.tx, stripe, input), /STRIPE_UNREACHABLE/);
  const r = await refunds.refundFromPms(t.tx, stripe, input);
  assert.equal(keys.length, 2);
  assert.equal(keys[0], keys[1], "the same key although Stripe's refunded amount changed in between");
  assert.equal(keys[0], `corali-refund-pi_T-${b.id}-15000-r3f1c2a9e-1111-4bbb-8ccc-0123456789ab`);
  assert.equal(byKey.size, 1, "one refund at Stripe");
  assert.deepEqual([r.refundId, r.booked], ["re_t1", 15000]);
  assert.deepEqual((await t.refundLines(b.id)).map((l) => l[0]), [15000]);
  // 2nd review: no time-window fallback — without a (well-formed) request id there is no key, hence no refund
  assert.throws(() => refunds.refundIdempotencyKey({ paymentIntent: "pi_X", bookingId: 4, amountCents: 100 }), /REQUEST_ID_REQUIRED/);
  assert.throws(() => refunds.refundIdempotencyKey({ paymentIntent: "pi_X", bookingId: 4, amountCents: 100, requestId: "bad id!" }), /REQUEST_ID_REQUIRED/);
  // wiring: the panel keeps the request id until a definite answer; the route passes it on
  const panel = readFileSync("app/pms/reservations/[id]/stripe-panel.tsx", "utf8");
  assert.match(panel, /refundRequests\.current\.set\(key, crypto\.randomUUID\(\)\)/);
  assert.match(panel, /requestId && r\.status < 500 && code !== "STRIPE_UNREACHABLE"/);
  const route = readFileSync("app/api/pms/reservations/[id]/stripe/route.ts", "utf8");
  assert.match(route, /requestId: z\.string\(\)\.regex\(/);
  assert.match(route, /requestId: x\.requestId \}\)/);
  await t.database.close();
});

test("review 3: the refund-due list filters what is owed in SQL before its limit — new and old owed reservations show past 300 settled ones", async () => {
  const t = await setup();
  const now = Date.now(), day = 86_400_000, checkIn = addDays(new Date(now).toISOString().slice(0, 10), 60);
  const oldOwed = await t.booking({ status: "cancelled", total: 20000, payments: [{ pi: "pi_O1", cents: 20000 }], checkIn, cancelledAt: now - 400 * day });
  // 320 settled cancelled reservations (paid, refunded in full) — in between
  await t.pool.query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,total_cents,balance_cents,created_at,rate_policy,cancellation_days,cancelled_at,channel,folio_initialized_at)
    SELECT $1,'CR-2027-S'||g,'Settled',$2,$3,'cancelled',20000,0,1,'flexible',7,$4::bigint-g*60000,'direct',1 FROM generate_series(1,320) g`, [o, checkIn, addDays(checkIn, 2), now - 10 * day]);
  await t.pool.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,category,description,amount_cents,payer,actor_id,created_at,payment_method) SELECT $1,id,'payment','other','x',-20000,'guest','s',1,'cash' FROM bookings WHERE owner_id=$1 AND guest_name='Settled'`, [o]);
  await t.pool.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,category,description,amount_cents,payer,actor_id,created_at,payment_method) SELECT $1,id,'refund','other','x',20000,'guest','s',2,'cash' FROM bookings WHERE owner_id=$1 AND guest_name='Settled'`, [o]);
  // kept by the policy (cancelled too late / non-refundable / 0 %): never owed, never listed
  await t.booking({ status: "cancelled", total: 20000, payments: [{ pi: "pi_L1", cents: 20000 }], checkIn: addDays(new Date(now).toISOString().slice(0, 10), 3), cancelledAt: now - day });
  await t.booking({ status: "cancelled", total: 20000, payments: [{ pi: "pi_L2", cents: 20000 }], ratePolicy: "non_refundable", checkIn, cancelledAt: now - day });
  const newOwed = await t.booking({ status: "cancelled", total: 20000, payments: [{ pi: "pi_O2", cents: 20000 }], checkIn, cancelledAt: now - day });
  // partly refundable (50 %): 10000 owed, 4000 already back → 6000
  const half = await t.booking({ status: "cancelled", total: 20000, payments: [{ pi: "pi_O3", cents: 20000 }], checkIn, cancelledAt: now - 2 * day });
  await t.pool.query(`UPDATE bookings SET refund_percent=50 WHERE id=$1`, [half.id]);
  await t.pool.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,category,description,amount_cents,payer,actor_id,created_at,payment_method) VALUES($1,$2,'refund','other','x',4000,'guest','s',1,'cash')`, [o, half.id]);
  // partly refundable and its share already back: settled
  const halfDone = await t.booking({ status: "cancelled", total: 20000, payments: [{ pi: "pi_O4", cents: 20000 }], checkIn, cancelledAt: now - 2 * day });
  await t.pool.query(`UPDATE bookings SET refund_percent=50 WHERE id=$1`, [halfDone.id]);
  await t.pool.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,category,description,amount_cents,payer,actor_id,created_at,payment_method) VALUES($1,$2,'refund','other','x',10000,'guest','s',1,'cash')`, [o, halfDone.id]);
  const list = plain((await due.refundsDueList(t.pool, o, now)).map((x: any) => [x.id, x.dueCents]));
  assert.deepEqual(list, [[oldOwed.id, 20000], [half.id, 6000], [newOwed.id, 20000]], "longest waiting first; nothing settled or kept by the policy");
  assert.match(readFileSync("lib/refund-due.ts", "utf8"), /ORDER BY x\.cancelled_at DESC NULLS FIRST,x\.id DESC LIMIT 300/);
  await t.database.close();
});

test("review 4+5: after a Stripe refund the guest is not told of an automatic charge, and the reservation page says the balance is not charged automatically", async () => {
  const t = await setup();
  const b = await t.booking({ total: 40000, payments: [{ pi: "pi_W", cents: 40000 }], checkIn: "2099-08-20" });
  await t.pool.query(`UPDATE bookings SET payment_customer_ref='cus_1',payment_method_ref='pm_1',balance_charge_days=10 WHERE id=$1`, [b.id]);
  await refunds.applyStripeRefundEvent(t.tx, { listRefunds: async () => [refund("re_w", "pi_W", 10000)] }, o, event("charge.refunded", { payment_intent: "pi_W" }));
  assert.equal(await t.balance(b.id), 10000);
  const s = await guestPay.guestBalanceState(t.pool, o, b.id, "2099-07-01");
  assert.deepEqual([s.balanceCents, s.canPay, s.autoChargeOn], [10000, true, null], "still payable by the guest, no automatic charge announced");
  assert.equal(guestPay.autoChargeDay({ status: "confirmed", balance_cents: 1, check_in: "2099-08-20", balance_charge_days: 10, payment_customer_ref: "c", payment_method_ref: "p", stripe_refunded: true }, { active: true, days: 7 }, "2099-07-01"), null);
  // a failed refund holds nothing: the charge day is shown again
  await refunds.applyStripeRefundEvent(t.tx, { listRefunds: async () => [refund("re_w", "pi_W", 10000, { status: "failed" })] }, o, event("charge.refund.updated", { ...refund("re_w", "pi_W", 10000, { status: "failed" }) }));
  await t.pool.query(`UPDATE bookings SET balance_cents=10000 WHERE id=$1`, [b.id]);
  assert.equal((await guestPay.guestBalanceState(t.pool, o, b.id, "2099-07-01")).autoChargeOn, "2099-08-10");
  const route = readFileSync("app/api/pms/reservations/[id]/stripe/route.ts", "utf8");
  assert.match(route, /refundHold = \["confirmed", "checked_in"\]\.includes\(String\(b\.status\)\) && Number\(b\.balance_cents\) > 0/);
  assert.match(route, /refundedBookingSql\("bookings\.owner_id", "bookings\.id"\)/);
  const panel = readFileSync("app/pms/reservations/[id]/stripe-panel.tsx", "utf8");
  assert.match(panel, /state\.refundHold && <p className="deadlineWarn" data-refund-hold role="note"><b>⚠️ \{t\("stp\.refundHold"\)\}/);
  assert.match(panel, /data-stripe-unbooked/);
  assert.equal(pmsDictionaries.el["stp.refundHold" as never], "Μετά την επιστροφή χρημάτων το υπόλοιπο δεν χρεώνεται αυτόματα — εισπράξτε στη ρεσεψιόν ή στείλτε σύνδεσμο πληρωμής.");
  for (const k of ["stp.refundHold", "stp.unbooked.title", "stp.unbooked.before_live", "stp.unbooked.predates"]) assert.ok((pmsDictionaries.en as Record<string, string>)[k], `en ${k}`);
  await t.database.close();
});

// ---------------- second review ----------------

test("2nd review B2: a refund that failed / was canceled before the live moment is recorded quietly (no «FAILED» alert); one after it still alerts", async () => {
  const t = await setup();
  const now = Date.now(), hour = 3_600_000;
  await t.pool.query(`INSERT INTO schema_data_migrations(key,applied_at,how) VALUES($1,$2,'applied')`, [refunds.liveKey(o), now - hour]);
  const b = await t.booking({ total: 40000, payments: [{ pi: "pi_Q", cents: 40000, at: now - 5 * hour }] });
  const old = refund("re_oldfail", "pi_Q", 10000, { status: "failed", created: Math.floor((now - 3 * hour) / 1000) });
  const oldCanceled = refund("re_oldcanc", "pi_Q", 5000, { status: "canceled", created: Math.floor((now - 2 * hour) / 1000) });
  const r = await refunds.applyStripeRefundEvent(t.tx, { listRefunds: async () => [old, oldCanceled] }, o, event("charge.refunded", { payment_intent: "pi_Q" }));
  assert.equal(r.status, 200);
  assert.deepEqual((await t.pool.query(`SELECT refund_id,status FROM stripe_refunds ORDER BY refund_id`)).rows.map((x) => [x.refund_id, x.status]), [["re_oldcanc", "canceled"], ["re_oldfail", "failed"]], "recorded");
  assert.equal((await t.pool.query(`SELECT 1 FROM pms_notifications`)).rows.length, 0, "no alert for history");
  assert.equal((await t.refundLines(b.id)).length, 0);
  // a refund after the live moment that fails: announced
  const fresh = refund("re_newfail", "pi_Q", 7000, { status: "failed" });
  await refunds.applyStripeRefundEvent(t.tx, { listRefunds: async () => [old, oldCanceled, fresh] }, o, event("refund.failed", fresh));
  const notes = (await t.pool.query(`SELECT title_el FROM pms_notifications`)).rows.map((x) => String(x.title_el));
  assert.equal(notes.length, 1);
  assert.match(notes[0], /re_newfail/);
  await t.database.close();
});

test("3rd review: an unsure refund reply always keeps the request id (a new id could refund twice); the route requires a request id", () => {
  const panel = readFileSync("app/pms/reservations/[id]/stripe-panel.tsx", "utf8");
  assert.doesNotMatch(panel, /refundUnsure|n >= 2/, "the id is never dropped after an unsure reply");
  assert.match(panel, /if \(requestId && r\.status < 500 && code !== "STRIPE_UNREACHABLE"\) \{ for \(const \[k, v\] of refundRequests\.current\) if \(v === requestId\) refundRequests\.current\.delete\(k\)/);
  const route = readFileSync("app/api/pms/reservations/[id]/stripe/route.ts", "utf8");
  assert.match(route, /if \(!x\.requestId\) return Response\.json\(\{ ok: false, error: "REQUEST_ID_REQUIRED" \}, \{ status: 400 \}\);\s*const r = await refundFromPms\(/);
  assert.doesNotMatch(readFileSync("lib/stripe-refunds.ts", "utf8"), /600_000/, "no 10-minute fallback key left");
});

test("2nd review B4: one reservation with a malformed check_in does not fail the refund-due list", async () => {
  const t = await setup();
  const now = Date.now();
  const good = await t.booking({ total: 40000, status: "cancelled", cancelledAt: now - 86_400_000, checkIn: addDays(new Date(now).toISOString().slice(0, 10), 60), payments: [{ pi: "pi_G", cents: 40000 }] });
  const bad = await t.booking({ total: 20000, status: "cancelled", cancelledAt: now - 86_400_000, checkIn: addDays(new Date(now).toISOString().slice(0, 10), 60), payments: [{ pi: "pi_B", cents: 20000 }] });
  await t.pool.query(`UPDATE bookings SET check_in='10/07/2027' WHERE id=$1`, [bad.id]);
  // 3rd review: an impossible date passes a YYYY-MM-DD pattern — it must not fail the list either
  const impossible = await t.booking({ total: 20000, status: "cancelled", cancelledAt: now - 86_400_000, checkIn: addDays(new Date(now).toISOString().slice(0, 10), 60), payments: [{ pi: "pi_I", cents: 20000 }] });
  await t.pool.query(`UPDATE bookings SET check_in='2099-02-30' WHERE id=$1`, [impossible.id]);
  // … and neither must a date with a time or an impossible month (JS Date throws on those)
  const timed = await t.booking({ total: 20000, status: "cancelled", cancelledAt: now - 86_400_000, checkIn: addDays(new Date(now).toISOString().slice(0, 10), 60), payments: [{ pi: "pi_T", cents: 20000 }] });
  await t.pool.query(`UPDATE bookings SET check_in='2099-07-10T15:00' WHERE id=$1`, [timed.id]);
  const month = await t.booking({ total: 20000, status: "cancelled", cancelledAt: now - 86_400_000, checkIn: addDays(new Date(now).toISOString().slice(0, 10), 60), payments: [{ pi: "pi_M", cents: 20000 }] });
  await t.pool.query(`UPDATE bookings SET check_in='2099-13-45' WHERE id=$1`, [month.id]);
  const list = await due.refundsDueList(t.pool, o, now);
  assert.ok(!list.some((x: any) => x.id === timed.id || x.id === month.id), "not plain dates: left out");
  assert.ok(list.some((x: any) => x.id === good.id), "the list still loads, the valid reservation is listed");
  assert.ok(!list.some((x: any) => x.id === bad.id), "the malformed one is left out (its policy cannot be worked out)");
  await t.database.close();
});

test("refund due: money the OTA collected («prior» at import, «ota» after a modification) is never owed by the hotel; cash taken at the hotel is", async () => {
  const t = await setup();
  const now = Date.now(), checkIn = addDays(new Date(now).toISOString().slice(0, 10), 60);
  const ota = async (reference: string) => t.row(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,channel,external_channel,status,total_cents,balance_cents,created_at,cancelled_at) VALUES($1,$2,'G',$3,$4,'booking.com','booking.com','cancelled',30000,0,$5,$5) RETURNING *`, [o, reference, checkIn, addDays(checkIn, 2), now]);
  const view = async (id: number) => { const b = await t.row(`SELECT * FROM bookings WHERE id=$1`, [id]); return due.refundDueView(b, await folioDb.folioView(t.pool, o, b), now); };
  const prepaid = await ota("BOO-1"), opened = await ota("BOO-2"), cash = await ota("BOO-3");
  await folioDb.ensureFolio(t.pool, o, opened);
  await folioDb.ensureFolio(t.pool, o, cash);
  await t.pool.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,category,description,amount_cents,payer,actor_id,created_at,payment_method) VALUES($1,$2,'payment','other','x',-5000,'guest','1',1,'cash')`, [o, cash.id]);
  assert.deepEqual(plain((await due.refundsDueList(t.pool, o, now)).map((x: any) => [x.reference, x.dueCents])), [["BOO-3", 5000]]);
  assert.equal(await view(prepaid.id), null);
  assert.equal(await view(opened.id), null);
  assert.equal((await view(cash.id)).dueCents, 5000);
  await t.database.close();
});

test("refund due: a direct booking (empty channel or «direct») keeps the payment taken at booking (folio never opened)", async () => {
  const t = await setup();
  const now = Date.now(), checkIn = addDays(new Date(now).toISOString().slice(0, 10), 60);
  const b = await t.row(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,channel,status,total_cents,balance_cents,created_at,cancelled_at) VALUES($1,'DIR-1','G',$2,$3,'','cancelled',30000,20000,$4,$4) RETURNING *`, [o, checkIn, addDays(checkIn, 2), now]);
  const direct = await t.row(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,channel,status,total_cents,balance_cents,created_at,cancelled_at) VALUES($1,'DIR-2','G',$2,$3,'direct','cancelled',30000,20000,$4,$4) RETURNING *`, [o, checkIn, addDays(checkIn, 2), now]);
  const list = plain((await due.refundsDueList(t.pool, o, now)).map((x: any) => [x.reference, x.dueCents])).sort();
  assert.deepEqual(list, [["DIR-1", 10000], ["DIR-2", 10000]], "the 100 € paid at booking is owed back");
  assert.ok(b.id && direct.id);
  await t.database.close();
});

test("refund due (2nd look): a channel booking imported with any channel name (vrbo) is a channel booking; a free-text channel such as «rotary» is not", async () => {
  const t = await setup();
  const now = Date.now(), checkIn = addDays(new Date(now).toISOString().slice(0, 10), 60);
  const add = (reference: string, channel: string, external: string | null) => t.row(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,channel,external_channel,status,total_cents,balance_cents,created_at,cancelled_at) VALUES($1,$2,'G',$3,$4,$5,$6,'cancelled',30000,0,$7,$7) RETURNING *`, [o, reference, checkIn, addDays(checkIn, 2), channel, external, now]);
  const vrbo = await add("VRBO-1", "vrbo", "vrbo"), rotary = await add("ROT-1", "rotary", null);
  const view = async (id: number) => { const b = await t.row(`SELECT * FROM bookings WHERE id=$1`, [id]); return due.refundDueView(b, await folioDb.folioView(t.pool, o, b), now); };
  assert.deepEqual(plain((await due.refundsDueList(t.pool, o, now)).map((x: any) => [x.reference, x.dueCents])), [["ROT-1", 30000]]);
  assert.equal(await view(vrbo.id), null);
  assert.equal((await view(rotary.id))?.dueCents, 30000);
  await t.database.close();
});

test("folio: on a channel booking a manual refund is capped by what the hotel took itself (not the channel's «prior» / «ota» money)", () => {
  const src = readFileSync("app/api/pms/reservations/[id]/folio/route.ts", "utf8");
  assert.match(src, /const channelMoney = otaBooking\(bk\) \? ` AND COALESCE\(payment_method,''\) NOT IN \('prior','ota'\)` : "";/);
  assert.match(src, /AND payer=\$3\$\{channelMoney\}`/);
});

test("«My booking»: a channel booking is not cancelled or changed online by the guest and no refund is promised for the channel's money; a direct one is", async () => {
  const t = await setup();
  const alerts: any[] = [], hash = (x: string) => createHash("sha256").update(x).digest("hex");
  const guest = moduleFromSource("lib/guest-self-service.ts", {
    "../scripts/room-hold-core.mjs": {}, "@/lib/climate-fee": {}, "@/lib/channel-sync": { enqueueAvailability: async () => undefined },
    "@/lib/db": { db: () => t.pool, withTransaction: t.tx }, "@/lib/env": { env: () => ({ PMS_OWNER_ID: o }) }, "@/lib/folio": folio, "@/lib/folio-db": folioDb,
    "@/lib/guest-changes": moduleFromSource("lib/guest-changes.ts"), "@/lib/ota-booking": moduleFromSource("lib/ota-booking.ts"), "@/lib/pms-notifications": notifications,
    "@/lib/balance-payment": balancePayment, "@/lib/stripe-expire": { expireCheckoutSessions: async () => undefined }, "@/lib/public-rate": {}, "@/lib/security/tokens": { hashToken: hash, newOpaqueToken: () => "n" },
    "@/lib/guest-messages": { cancellationPayload: () => ({}), queueGuestMessage: async () => undefined }, "@/lib/tape-chart": { hotelToday: () => new Date().toISOString().slice(0, 10) }, "@/lib/booking-gate-core": {}, "@/lib/smart-locks": {}, "@/lib/smart-locks-db": {},
    "../scripts/booking-change-core.mjs": { afterBookingCancel: async (_c: unknown, _o: string, id: number, x: any) => { alerts.push([id, x.refundCents]); }, afterBookingChange: async () => undefined, refundDueAlert: async () => 0 },
    "../scripts/payment-progress-core.mjs": progress, "../scripts/automation-core.mjs": automation,
  });
  const checkIn = addDays(new Date().toISOString().slice(0, 10), 60);
  const add = async (reference: string, channel: string, external: string | null) => {
    const b = await t.row(`INSERT INTO bookings(owner_id,reference,guest_name,guest_email,check_in,check_out,channel,external_channel,status,total_cents,balance_cents,created_at) VALUES($1,$2,'G','g@example.com',$3,$4,$5,$6,'confirmed',30000,0,$7) RETURNING id`, [o, reference, checkIn, addDays(checkIn, 2), channel, external, Date.now()]);
    await t.pool.query(`INSERT INTO booking_manage_tokens(owner_id,booking_id,token_hash,status,expires_at,created_by,created_at) VALUES($1,$2,$3,'active',$4,'guest',$5)`, [o, b.id, hash(reference), Date.now() + 3_600_000, Date.now()]);
    return Number(b.id);
  };
  const results: Record<string, unknown> = {};
  for (const [ref, ch, ext] of [["SELF-OTA", "booking.com", null], ["SELF-VRBO", "vrbo", "vrbo"], ["SELF-DIR", "direct", null]] as const) {
    await add(ref, ch, ext);
    results[ref] = await guest.cancelBooking(ref).then((r: any) => r.refundCents, (e: Error) => e.message);
  }
  assert.deepEqual(results, { "SELF-OTA": "NOT_ALLOWED", "SELF-VRBO": "NOT_ALLOWED", "SELF-DIR": 30000 });
  assert.deepEqual(alerts.map((a) => a[1]), [30000]);
  await t.database.close();
});
