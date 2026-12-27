// Payments review fixes against a real schema (PGlite), Stripe mocked:
// F1 payment deadline never cancels a paid booking; F2 a verified Stripe balance payment is always recorded (mismatches
// flagged «ΕΛΕΓΞΤΕ … πιθανή επιστροφή»), open Stripe pages are not replaced or left payable; F6 card charges are made
// outside database transactions with a stable key, and `processing` is neither a failure nor a payment.
/* eslint-disable @typescript-eslint/no-explicit-any -- dynamic modules loaded from source for PGlite tests */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { createRequire } from "node:module";
import ts from "typescript";
import { PGlite } from "@electric-sql/pglite";
import { attemptAllowed } from "../scripts/balance-collection-core.mjs";
import * as collection from "../scripts/balance-collection-db.mjs";
import * as progress from "../scripts/payment-progress-core.mjs";
import { pmsDictionaries } from "../lib/pms-i18n.ts";

const require = createRequire(import.meta.url);
function moduleFromSource(path: string, dependencies: Record<string, unknown> = {}) {
  const compiled = ts.transpileModule(readFileSync(path, "utf8"), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  const exports: Record<string, unknown> = {};
  vm.runInNewContext(compiled, { exports, require: (name: string) => (name in dependencies ? dependencies[name] : require(name)), console: { ...console, error: () => undefined }, Date, JSON, String, Number, Math, Map, Set, Array, Error, Promise, Object, Buffer, Intl, crypto, encodeURIComponent, Response, Request, URLSearchParams }, { filename: path });
  return exports as Record<string, any>;
}
type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, any>[]; rowCount: number }> };
const adapter = (d: { query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[]; affectedRows?: number }> }): Q => ({ query: async (sql, params = []) => { const r = await d.query(sql, params); return { rows: r.rows as Record<string, any>[], rowCount: r.affectedRows || r.rows.length }; } });

const o = "hotel-corali";
const notifications = { pushNotification: async (c: Q, owner: string, n: { kind: string; titleEl: string; titleEn: string; link?: string }) => { await c.query(`INSERT INTO pms_notifications(owner_id,kind,title_el,title_en,link,created_at) VALUES($1,$2,$3,$4,$5,$6)`, [owner, n.kind, n.titleEl, n.titleEn, n.link ?? "/pms", Date.now()]); } };
const folioDb = moduleFromSource("lib/folio-db.ts", { "@/lib/folio": moduleFromSource("lib/folio.ts") });
const progressDep = { "../scripts/payment-progress-core.mjs": progress };
const balancePayment = moduleFromSource("lib/balance-payment.ts", { ...progressDep, "./payment-wait-i18n.ts": moduleFromSource("lib/payment-wait-i18n.ts") });
const webhook = moduleFromSource("lib/balance-webhook.ts", { "@/lib/balance-payment": balancePayment, "@/lib/folio-db": folioDb, "@/lib/pms-notifications": notifications, ...progressDep });
const fulfillment = moduleFromSource("lib/booking-fulfillment.ts", { "@/lib/folio-db": folioDb, "@/lib/pms-notifications": notifications, "@/lib/stripe-fulfillment": moduleFromSource("lib/stripe-fulfillment.ts"), "@/lib/channel-sync": { enqueueAvailability: async () => undefined } });
const cardCharge = moduleFromSource("lib/pms-card-charge.ts", { "@/lib/folio-db": folioDb, "@/lib/pms-notifications": notifications, "@/lib/booking-fulfillment": fulfillment, ...progressDep, "./payment-wait-i18n.ts": moduleFromSource("lib/payment-wait-i18n.ts") });

async function setup() {
  const database = new PGlite();
  await database.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const pool = adapter(database);
  const state = { inTx: false, failNextTx: false };
  const tx = async (fn: (c: Q) => Promise<any>): Promise<any> => {
    if (state.failNextTx) { state.failNextTx = false; throw Error("DB_DOWN"); }
    state.inTx = true;
    try { return await database.transaction((t) => fn(adapter(t as never))); } finally { state.inTx = false; }
  };
  async function booking(x: { total?: number; balance?: number; status?: string; deadline?: number | null; card?: boolean } = {}) {
    const r = await pool.query(
      `INSERT INTO bookings(owner_id,reference,guest_name,guest_email,check_in,check_out,status,total_cents,balance_cents,created_at,balance_deadline_at,payment_provider,payment_customer_ref,payment_method_ref) VALUES($1,'CR-'||(floor(random()*1e6))::text,'Maria','maria@example.com','2027-07-10','2027-07-14',$2,$3,$4,$5,$6,'stripe',$7,$8) RETURNING id,reference`,
      [o, x.status ?? "confirmed", x.total ?? 40000, x.balance ?? 20000, Date.now(), x.deadline ?? null, x.card ? "cus_1" : null, x.card ? "pm_1" : null],
    );
    return { id: Number(r.rows[0].id), reference: String(r.rows[0].reference) };
  }
  async function link(bookingId: number, x: { status?: string; session?: string | null; expires?: number; amount?: number; hash?: string } = {}) {
    const r = await pool.query(`INSERT INTO balance_payment_links(owner_id,booking_id,token_hash,status,expires_at,created_at,checkout_session_id,amount_cents,checkout_expires_at,checkout_url) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`, [o, bookingId, x.hash ?? `h${Math.random()}`, x.status ?? "checkout_pending", x.expires ?? Date.now() + 86_400_000, Date.now(), x.session === undefined ? "cs_1" : x.session, x.amount ?? 20000, Date.now() + 30 * 60_000, "https://checkout.stripe.test/old"]);
    return Number(r.rows[0].id);
  }
  const row = async (sql: string, params: unknown[]) => (await pool.query(sql, params)).rows[0];
  const bookingRow = (id: number) => row(`SELECT * FROM bookings WHERE id=$1`, [id]);
  const notes = async () => (await pool.query(`SELECT title_el FROM pms_notifications ORDER BY id`)).rows.map((r) => String(r.title_el));
  const folioPayments = async (id: number) => (await pool.query(`SELECT amount_cents,receipt_reference FROM folio_entries WHERE booking_id=$1 AND entry_type='payment' ORDER BY id`, [id])).rows.map((r) => [Number(r.amount_cents), r.receipt_reference]);
  return { database, pool, tx, state, booking, link, row, bookingRow, notes, folioPayments };
}
const session = (b: { id: number }, linkId: number, x: { id?: string; pi?: string; amount?: number; owner?: string } = {}) => ({ id: x.id ?? "cs_1", amount_total: x.amount ?? 20000, currency: "eur", payment_intent: x.pi ?? "pi_1", metadata: { kind: "balance", owner_id: x.owner ?? o, booking_id: String(b.id), balance_link_id: String(linkId), amount_cents: String(x.amount ?? 20000) } });

// ---------------- F1: payment deadline ----------------

test("F1: a balance that reaches zero in the folio ends the payment deadline (recalcBooking)", async () => {
  const t = await setup();
  const b = await t.booking({ deadline: Date.now() + 3_600_000 });
  await t.tx(async (c) => {
    const locked = (await c.query(`SELECT * FROM bookings WHERE id=$1 FOR UPDATE`, [b.id])).rows[0];
    await folioDb.ensureFolio(c, o, locked);
    await c.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,description,amount_cents,payer,actor_id,created_at,payment_method) VALUES($1,$2,'payment','cash',-10000,'guest','1',$3,'cash')`, [o, b.id, Date.now()]);
    await folioDb.recalcBooking(c, o, b.id);
  });
  assert.notEqual((await t.bookingRow(b.id)).balance_deadline_at, null, "partly paid: the deadline stays");
  await t.tx(async (c) => {
    await c.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,description,amount_cents,payer,actor_id,created_at,payment_method) VALUES($1,$2,'payment','cash',-10000,'guest','1',$3,'cash')`, [o, b.id, Date.now()]);
    await folioDb.recalcBooking(c, o, b.id);
  });
  const after = await t.bookingRow(b.id);
  assert.equal(Number(after.balance_cents), 0);
  assert.equal(after.balance_deadline_at, null, "paid in full: no automatic cancellation any more");
});

test("F1/R8: paid in full through the deadline's link, then a new charge: no deadline, never cancelled; a partial payment keeps it", async () => {
  const t = await setup();
  const deadline = Date.now() + 60_000;
  const b = await t.booking({ deadline });
  const l = await t.link(b.id, { expires: deadline });
  await t.tx((c) => webhook.recordBalanceCheckout(c, o, session(b, l)));
  assert.equal((await t.bookingRow(b.id)).balance_deadline_at, null, "paid in full: the deadline ends");
  await t.pool.query(`UPDATE bookings SET balance_cents=3000 WHERE id=$1`, [b.id]); // a new €30 charge afterwards
  assert.equal(await t.tx((c) => collection.cancelVerdict(c, o, b.id, deadline + 1)), "skip");
  // a link paid for less than the balance (old amount) does NOT end the deadline: past it, unpaid, the booking is cancelled
  const p = await t.booking({ balance: 25000, total: 45000, deadline });
  const pl = await t.link(p.id, { expires: deadline });
  await t.tx((c) => webhook.recordBalanceCheckout(c, o, session(p, pl, { pi: "pi_part" })));
  assert.equal(Number((await t.bookingRow(p.id)).balance_deadline_at), deadline);
  assert.equal(await t.tx((c) => collection.cancelVerdict(c, o, p.id, deadline + 1)), "cancel");
});

test("F1: deadline passed but a payment is on its way (Stripe page open/completed, card processing): wait; otherwise cancel", async () => {
  const t = await setup();
  const deadline = Date.now() - 60_000;
  const open = await t.booking({ deadline });
  await t.link(open.id, { status: "checkout_pending", expires: deadline });
  assert.equal(await t.tx((c) => collection.cancelVerdict(c, o, open.id)), "skip");
  const processing = await t.booking({ deadline });
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pi_p','payment','processing',20000,$3)`, [o, processing.id, Date.now()]);
  assert.equal(await t.tx((c) => collection.cancelVerdict(c, o, processing.id)), "skip");
  const unpaid = await t.booking({ deadline });
  await t.link(unpaid.id, { status: "active", expires: deadline, session: null });
  assert.equal(await t.tx((c) => collection.cancelVerdict(c, o, unpaid.id)), "cancel");
  // R5 / review 19A: a Stripe page long expired whose `expired` webhook never arrived holds the cancellation only until
  // Stripe confirms it expired (the guest may have paid while the webhook is late)
  const missed = await t.booking({ deadline });
  const ml = await t.link(missed.id, { status: "checkout_pending", expires: deadline });
  await t.pool.query(`UPDATE balance_payment_links SET checkout_expires_at=$1 WHERE id=$2`, [Date.now() - progress.CHECKOUT_GRACE_MS - 1, ml]);
  assert.equal(await t.tx((c) => collection.cancelVerdict(c, o, missed.id)), "skip");
  assert.equal(await progress.releaseStaleCheckouts(t.tx, o, missed.id, Date.now(), { retrieve: async (id: string) => ({ id, status: "expired" }), expire: async () => ({}) }), 1);
  assert.equal(await t.tx((c) => collection.cancelVerdict(c, o, missed.id)), "cancel");
  // R1/R5: a PMS card charge with an unknown result (pending operation, < 24 h) also waits
  const pendingOp = await t.booking({ deadline });
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pmsop_w','payment','pending',20000,$3)`, [o, pendingOp.id, Date.now()]);
  assert.equal(await t.tx((c) => collection.cancelVerdict(c, o, pendingOp.id)), "skip");
  const future = await t.booking({ deadline: Date.now() + 3_600_000 });
  assert.equal(await t.tx((c) => collection.cancelVerdict(c, o, future.id)), "skip");
});

test("F1: the hourly run removes deadlines of bookings that owe nothing (any payment path)", async () => {
  const t = await setup();
  const paid = await t.booking({ balance: 0, deadline: Date.now() - 1 });
  const owing = await t.booking({ balance: 500, deadline: Date.now() + 1 });
  assert.equal(await collection.clearSettledDeadlines(t.pool, o), 1);
  assert.equal((await t.bookingRow(paid.id)).balance_deadline_at, null);
  assert.notEqual((await t.bookingRow(owing.id)).balance_deadline_at, null);
});

test("F1: a successful automatic charge that pays the balance ends the deadline", async () => {
  const t = await setup();
  const b = await t.booking({ deadline: Date.now() + 1000 });
  assert.equal(await t.tx((c) => collection.recordAutoCharge(c, o, b, "pi_auto", 20000)), true);
  assert.equal(await t.tx((c) => collection.recordAutoCharge(c, o, b, "pi_auto", 20000)), false, "idempotent");
  const after = await t.bookingRow(b.id);
  assert.equal(Number(after.balance_cents), 0);
  assert.equal(after.balance_deadline_at, null);
  // on the ledger (R4b): the payment at booking made explicit (ensureFolio) + the automatic charge, once
  assert.deepEqual(await t.folioPayments(b.id), [[-20000, null], [-20000, "pi_auto"]]);
});

// ---------------- F2: balance webhook always records ----------------

test("F2: a clean balance payment: recorded once, balance 0, deadline cleared, plain notification; duplicate event changes nothing", async () => {
  const t = await setup();
  const b = await t.booking({ deadline: Date.now() + 1000 });
  const l = await t.link(b.id);
  const r = await t.tx((c) => webhook.recordBalanceCheckout(c, o, session(b, l)));
  assert.equal(r.status, 200);
  assert.equal(r.body.recorded, true);
  assert.equal(r.body.check, undefined);
  const after = await t.bookingRow(b.id);
  assert.equal(Number(after.balance_cents), 0);
  assert.equal(after.balance_deadline_at, null);
  assert.equal((await t.row(`SELECT status FROM balance_payment_links WHERE id=$1`, [l])).status, "paid");
  const dup = await t.tx((c) => webhook.recordBalanceCheckout(c, o, session(b, l)));
  assert.equal(dup.body.duplicate, true);
  assert.deepEqual((await t.folioPayments(b.id)).filter((p) => p[1] === "pi_1"), [[-20000, "pi_1"]]);
  assert.deepEqual((await t.notes()).filter((n) => n.includes(b.reference)), [`Πληρωμή υπολοίπου €200.00 · ${b.reference}`]);
});

test("F2/R8: balance changed while the guest was on the Stripe page: recorded with Stripe's amount and flagged; the deadline stays for the rest, the link pays it", async () => {
  const t = await setup();
  const deadline = Date.now() + 1000;
  const b = await t.booking({ total: 45000, balance: 25000, deadline }); // €50 extra added after the page opened
  const l = await t.link(b.id, { expires: deadline });
  const r = await t.tx((c) => webhook.recordBalanceCheckout(c, o, session(b, l)));
  assert.equal(r.status, 200, "never a 409 for a verified payment");
  assert.deepEqual([...r.body.check], ["amount"]);
  const after = await t.bookingRow(b.id);
  assert.equal(Number(after.balance_cents), 5000);
  assert.equal(Number(after.balance_deadline_at), deadline, "€50 still owed: the deadline stays");
  assert.equal((await t.row(`SELECT status FROM balance_payment_links WHERE id=$1`, [l])).status, "active", "the same link pays the rest");
  const n = (await t.notes()).find((x) => x.startsWith("ΕΛΕΓΞΤΕ"));
  assert.match(String(n), /ΕΛΕΓΞΤΕ: πληρωμή υπολοίπου €200\.00 · CR-\d+ — το ποσό διαφέρει από το υπόλοιπο · υπόλοιπο €50\.00 · η προθεσμία πληρωμής παραμένει · πιθανή επιστροφή/);
  assert.equal(Number((await t.row(`SELECT count(*)::int n FROM payment_transactions WHERE booking_id=$1 AND status='succeeded'`, [b.id])).n), 1);
});

test("F2: an old Stripe page (session replaced), a cancelled booking and an overpayment are all recorded and flagged", async () => {
  const t = await setup();
  const replaced = await t.booking();
  const l1 = await t.link(replaced.id, { session: "cs_2" });
  const r1 = await t.tx((c) => webhook.recordBalanceCheckout(c, o, session(replaced, l1, { id: "cs_1", pi: "pi_a" })));
  assert.deepEqual([...r1.body.check], ["stale_session"]);
  assert.equal(Number((await t.bookingRow(replaced.id)).balance_cents), 0);

  const cancelled = await t.booking({ status: "cancelled" });
  const l2 = await t.link(cancelled.id, { status: "revoked" });
  const r2 = await t.tx((c) => webhook.recordBalanceCheckout(c, o, session(cancelled, l2, { pi: "pi_b" })));
  assert.deepEqual([...r2.body.check], ["cancelled", "stale_session"]);
  assert.deepEqual(await t.folioPayments(cancelled.id).then((p) => p.filter((x) => x[1] === "pi_b")), [[-20000, "pi_b"]]);

  const over = await t.booking({ balance: 15000 });
  const l3 = await t.link(over.id);
  const r3 = await t.tx((c) => webhook.recordBalanceCheckout(c, o, session(over, l3, { pi: "pi_c" })));
  assert.deepEqual([...r3.body.check], ["amount"]);
  assert.ok((await t.notes()).some((n) => n.includes(over.reference) && n.includes("υπερπληρωμή €50.00") && n.endsWith("πιθανή επιστροφή")));
});

test("F2: auto-charge and link paid in the same window (double payment): both recorded, the second flagged", async () => {
  const t = await setup();
  const b = await t.booking();
  const l = await t.link(b.id);
  await t.tx((c) => collection.recordAutoCharge(c, o, b, "pi_auto", 20000));
  const r = await t.tx((c) => webhook.recordBalanceCheckout(c, o, session(b, l, { pi: "pi_link" })));
  assert.deepEqual([...r.body.check], ["amount"]);
  assert.equal((await t.folioPayments(b.id)).filter((p) => p[1] === "pi_auto" || p[1] === "pi_link").length, 2);
  assert.ok((await t.notes()).some((n) => n.includes("υπερπληρωμή €200.00")));
  // a second paid page of the same link (async payment + new page) is also money: recorded and flagged
  const r2 = await t.tx((c) => webhook.recordBalanceCheckout(c, o, session(b, l, { id: "cs_9", pi: "pi_link2" })));
  assert.deepEqual([...r2.body.check], ["already_paid", "amount"]);
});

test("F2/R7: only a page that cannot be put on one of our bookings is refused, and reception is told once per page", async () => {
  const t = await setup();
  const b = await t.booking(), other = await t.booking();
  const l = await t.link(b.id), lo = await t.link(other.id);
  const refused = [session(b, l, { owner: "someone-else", id: "cs_owner" }), { ...session(b, l, { id: "cs_nobooking" }), metadata: { ...session(b, l).metadata, booking_id: "999999" } }, session(b, lo, { id: "cs_otherlink" }), { ...session(b, l, { id: "cs_usd" }), currency: "usd" }];
  for (const s of [...refused, ...refused]) { // Stripe retries a refused event
    const r = await t.tx((c) => webhook.recordBalanceCheckout(c, o, s));
    assert.equal(r.status, 400);
  }
  assert.equal(Number((await t.row(`SELECT count(*)::int n FROM payment_transactions`, [])).n), 0);
  const unmatched = (await t.notes()).filter((n) => n.startsWith("ΕΛΕΓΞΤΕ: πληρωμή Stripe"));
  assert.equal(unmatched.length, 4, "one notification per Stripe page");
  for (const id of ["cs_owner", "cs_nobooking", "cs_otherlink", "cs_usd"]) assert.ok(unmatched.some((n) => n.includes(id) && n.includes("δεν αντιστοιχίστηκε")), id);
  assert.ok(unmatched.some((n) => n.includes("200.00 USD (cs_usd)")));
  // our booking, unknown link: the money is recorded on the booking and flagged
  const r = await t.tx((c) => webhook.recordBalanceCheckout(c, o, session(b, 999999, { id: "cs_lost", pi: "pi_lost" })));
  assert.equal(r.status, 200);
  assert.deepEqual([...r.body.check], ["unknown_link"]);
  assert.equal(Number((await t.bookingRow(b.id)).balance_cents), 0);
  assert.equal((await t.row(`SELECT status FROM balance_payment_links WHERE id=$1`, [l])).status, "revoked", "other open links can no longer be paid");
});

test("F2: paying revokes the booking's other open links and returns their Stripe pages to close", async () => {
  const t = await setup();
  const b = await t.booking();
  const l = await t.link(b.id);
  const active = await t.link(b.id, { status: "active", session: null });
  const pending = await t.link(b.id, { status: "checkout_pending", session: "cs_other" });
  const r = await t.tx((c) => webhook.recordBalanceCheckout(c, o, session(b, l)));
  assert.deepEqual([...r.expire], ["cs_other"]);
  for (const id of [active, pending]) assert.equal((await t.row(`SELECT status FROM balance_payment_links WHERE id=$1`, [id])).status, "revoked");
});

test("F2: an expired or failed balance page frees its link for a new page (only the matching page)", async () => {
  const t = await setup();
  const b = await t.booking();
  const l = await t.link(b.id);
  await t.tx((c) => webhook.releaseBalanceCheckout(c, o, { id: "cs_other", metadata: { owner_id: o, balance_link_id: String(l) } }));
  assert.equal((await t.row(`SELECT status FROM balance_payment_links WHERE id=$1`, [l])).status, "checkout_pending");
  await t.tx((c) => webhook.releaseBalanceCheckout(c, o, { id: "cs_1", metadata: { owner_id: o, balance_link_id: String(l) } }));
  assert.equal((await t.row(`SELECT status FROM balance_payment_links WHERE id=$1`, [l])).status, "active");
});

function fakeSessions(current: Record<string, any> | null, opts: { expireFails?: boolean } = {}) {
  const calls = { created: [] as any[], expired: [] as string[] };
  return {
    calls,
    retrieve: async () => { if (!current) throw Error("network"); return current; },
    expire: async (id: string) => { calls.expired.push(id); if (opts.expireFails) throw Error("already complete"); return {}; },
    create: async (params: any, options: any) => { calls.created.push({ params, options }); return { id: "cs_new", url: "https://checkout.stripe.test/new" }; },
  };
}

test("F2 pay-balance: an open page is reused, a complete one is never replaced, a new page only once the old one is expired", async () => {
  const t = await setup();
  const b = await t.booking();
  const hash = createHash("sha256").update("tok").digest("hex");
  const l = await t.link(b.id, { hash });
  const start = (s: any) => balancePayment.startBalanceCheckout(t.tx, s, { ownerId: o, origin: "https://booking.test", token: "tok", tokenHash: hash });
  const open = fakeSessions({ id: "cs_1", status: "open", amount_total: 20000, url: "https://checkout.stripe.test/old" });
  assert.equal(await start(open), "https://checkout.stripe.test/old");
  assert.equal(open.calls.created.length, 0);
  const complete = fakeSessions({ id: "cs_1", status: "complete", amount_total: 20000 }); // paid or async payment processing
  await assert.rejects(start(complete), /PAYMENT_IN_PROGRESS/);
  assert.equal(complete.calls.created.length, 0);
  assert.equal((await t.row(`SELECT checkout_session_id FROM balance_payment_links WHERE id=$1`, [l])).checkout_session_id, "cs_1", "the paying session is kept");
  await assert.rejects(start(fakeSessions(null)), /CHECKOUT_FAILED/, "Stripe unreachable: no new page");
  const stale = fakeSessions({ id: "cs_1", status: "open", amount_total: 15000, url: "x" }, { expireFails: true });
  await assert.rejects(start(stale), /PAYMENT_IN_PROGRESS/, "old amount page could not be closed");
  const changed = fakeSessions({ id: "cs_1", status: "open", amount_total: 15000, url: "x" });
  assert.equal(await start(changed), "https://checkout.stripe.test/new");
  assert.deepEqual(changed.calls.expired, ["cs_1"], "old-amount page closed before the new one");
  const expired = fakeSessions({ id: "cs_new", status: "expired", amount_total: 20000 });
  assert.equal(await start(expired), "https://checkout.stripe.test/new");
  assert.equal(expired.calls.created.length, 1);
  assert.equal(expired.calls.created[0].params.metadata.balance_link_id, String(l));
});

test("F2 guest self-service: cancel revokes active AND checkout_pending links and closes their Stripe pages after commit", async () => {
  const t = await setup();
  const expired: string[][] = [];
  const guest = moduleFromSource("lib/guest-self-service.ts", {
    "@/lib/ota-booking": moduleFromSource("lib/ota-booking.ts"), "../scripts/room-hold-core.mjs": {}, "@/lib/climate-fee": {}, "@/lib/channel-sync": { enqueueAvailability: async () => undefined },
    "@/lib/db": { db: () => t.pool, withTransaction: t.tx }, "@/lib/env": { env: () => ({ PMS_OWNER_ID: o }) },
    "@/lib/folio": {}, "@/lib/folio-db": folioDb, "@/lib/guest-changes": { guestChangePolicy: () => ({ canCancel: true, refundCents: 0 }), validNewStay: () => true },
    "@/lib/pms-notifications": notifications, "@/lib/balance-payment": balancePayment, "@/lib/stripe-expire": { expireCheckoutSessions: async (_o: string, ids: string[]) => { assert.equal(t.state.inTx, false, "Stripe after commit"); expired.push(ids); } },
    "@/lib/public-rate": {}, "@/lib/security/tokens": { hashToken: (x: string) => createHash("sha256").update(x).digest("hex"), newOpaqueToken: () => "n" },
    "@/lib/guest-messages": { cancellationPayload: () => ({}), queueGuestMessage: async () => undefined }, "@/lib/tape-chart": { hotelToday: () => "2027-01-01" }, "@/lib/booking-gate-core": {},
  });
  const b = await t.booking();
  const active = await t.link(b.id, { status: "active", session: null }), pending = await t.link(b.id, { status: "checkout_pending", session: "cs_guest" });
  await t.pool.query(`INSERT INTO booking_manage_tokens(owner_id,booking_id,token_hash,status,expires_at,created_by,created_at) VALUES($1,$2,$3,'active',$4,'guest',$5)`, [o, b.id, createHash("sha256").update("manage").digest("hex"), Date.now() + 3_600_000, Date.now()]);
  const r = await guest.cancelBooking("manage");
  assert.equal(r.booking.status, "cancelled");
  assert.equal(r.expire, undefined, "internal list not returned to the guest API");
  for (const id of [active, pending]) assert.equal((await t.row(`SELECT status FROM balance_payment_links WHERE id=$1`, [id])).status, "revoked");
  assert.deepEqual(expired, [["cs_guest"]]);
  const src = readFileSync("lib/guest-self-service.ts", "utf8");
  assert.equal((src.match(/revokeOpenBalanceLinks\(c, owner/g) ?? []).length, 1, "cancel");
  assert.equal((src.match(/revokeLinksForNewAmount\(c, owner/g) ?? []).length, 1, "date change (R21A: keeps a page in progress)");
  assert.doesNotMatch(src, /status='revoked' WHERE owner_id=\$1 AND booking_id=\$2 AND status='active'/);
});

test("F2 wiring: webhook records via the helper, treats async_payment_succeeded like completed, closes pages after commit; no 409 for mismatches", () => {
  const hook = readFileSync("app/api/webhooks/stripe/route.ts", "utf8");
  assert.match(hook, /checkout\.session\.async_payment_succeeded/);
  assert.match(hook, /recordBalanceCheckout\(client/);
  assert.match(hook, /releaseBalanceCheckout\(client/);
  assert.match(hook, /BALANCE_FULFILLMENT_FAILED"\},\{status:409\}\)\}\s*\/\/ after commit[^\n]*\n\s*for\(const id of r\.expire\)await stripe\.checkout\.sessions\.expire/);
  assert.doesNotMatch(hook, /BALANCE_PAYMENT_MISMATCH|assertBalanceCheckout/);
  const route = readFileSync("app/api/public/pay-balance/route.ts", "utf8");
  assert.match(route, /startBalanceCheckout\(withTransaction,stripe\.checkout\.sessions/);
  const run = readFileSync("scripts/run-balance-collection.mjs", "utf8");
  assert.match(run, /openPaymentRequest\(client/);
  assert.match(readFileSync("scripts/balance-collection-db.mjs", "utf8"), /status IN \('active','checkout_pending'\) RETURNING checkout_session_id/);
});

// ---------------- F6: card charges outside transactions ----------------

function fakeIntents(script: { create?: (params: any, key: string) => any; retrieve?: (id: string) => any; capture?: () => any; list?: (params: any) => any[] | null }, state: { inTx: boolean }) {
  const calls = { keys: [] as string[], created: 0, retrieved: 0, listed: [] as any[], retrieveParams: [] as any[] };
  const byKey = new Map<string, any>(), byOperation = new Map<string, any>();
  return {
    calls,
    // a list (by customer, from a time) is consistent right after a create; null = Stripe unreachable
    list: async (params: { customer: string; created: { gte: number }; limit: number }) => {
      assert.equal(state.inTx, false);
      calls.listed.push(params);
      const data = script.list ? script.list(params) : [...byOperation.values()];
      if (data === null) throw Error("Stripe unreachable");
      // expanded as asked (data.latest_charge): a succeeded one carries its charge object (clean when none was scripted)
      const expand = (params as any)?.expand?.includes("data.latest_charge");
      return { data: expand ? data.map((x: any) => (x?.status === "succeeded" && (x.latest_charge === undefined || typeof x.latest_charge === "string") ? { ...x, latest_charge: { amount_refunded: 0, refunded: false, disputed: false } } : x)) : data, has_more: false };
    },
    create: async (params: any, options: { idempotencyKey: string }) => {
      assert.equal(state.inTx, false, "Stripe is never called inside a database transaction");
      calls.keys.push(options.idempotencyKey);
      if (byKey.has(options.idempotencyKey)) return byKey.get(options.idempotencyKey); // Stripe idempotent replay
      calls.created++;
      const intent = script.create ? script.create(params, options.idempotencyKey) : { id: `pi_${calls.created}`, status: "succeeded", amount_received: params.amount };
      byKey.set(options.idempotencyKey, intent);
      byOperation.set(params.metadata?.pms_operation, { metadata: { pms_operation: params.metadata?.pms_operation }, ...intent });
      return intent;
    },
    // retrieve: scripted, else the PaymentIntent made with that id; asked with latest_charge expanded, a succeeded one
    // carries its charge object (a clean one when the script gave none / an id), as Stripe does
    retrieve: async (id: string, params?: any) => {
      assert.equal(state.inTx, false); calls.retrieved++; calls.retrieveParams.push(params);
      const r = script.retrieve ? script.retrieve(id) : [...byKey.values()].find((x) => x?.id === id);
      if (!r) throw Object.assign(Error("No such payment_intent"), { code: "resource_missing" });
      return params?.expand?.includes("latest_charge") && r.status === "succeeded" && (r.latest_charge === undefined || typeof r.latest_charge === "string") ? { ...r, latest_charge: { amount_refunded: 0, refunded: false, disputed: false } } : r;
    },
    capture: async () => { assert.equal(state.inTx, false); return script.capture!(); },
    cancel: async () => { assert.equal(state.inTx, false); return { id: "pi_h", status: "canceled" }; },
  };
}
const chargeInput = (bookingId: number, amountCents = 20000) => ({ ownerId: o, actor: "7", bookingId, amountCents, companyName: "Hotel Corali", metadata: { kind: "pms_charge" } });

test("F6: Stripe charged but saving failed: the retry replays the same Stripe key and records once (no double charge)", async () => {
  const t = await setup();
  const b = await t.booking({ card: true });
  const intents = fakeIntents({}, t.state);
  let txCalls = 0;
  const flakyTx = async (fn: (c: Q) => Promise<any>) => { txCalls++; if (txCalls === 2) throw Error("DB_DOWN"); return t.tx(fn); };
  await assert.rejects(cardCharge.chargeSavedCard(flakyTx, intents, chargeInput(b.id)), /DB_DOWN/);
  assert.equal(Number((await t.bookingRow(b.id)).balance_cents), 20000, "nothing recorded yet");
  assert.equal((await t.row(`SELECT status FROM payment_transactions WHERE booking_id=$1`, [b.id])).status, "pending");
  const r = await cardCharge.chargeSavedCard(t.tx, intents, chargeInput(b.id));
  assert.equal(r.status, "succeeded");
  assert.equal(intents.calls.created, 1, "one real charge");
  assert.equal(intents.calls.keys[0], intents.calls.keys[1], "same idempotency key on retry");
  assert.match(intents.calls.keys[0], /^corali-pmsop_[0-9a-f-]{36}$/, "one key per operation, not a time-window key");
  assert.equal(Number((await t.bookingRow(b.id)).balance_cents), 0);
  assert.deepEqual((await t.folioPayments(b.id)).filter((p) => p[1] === "pi_1"), [[-20000, "pi_1"]]);
});

test("F6: an unfinished charge of another amount, a guest paying by link, or a declined card", async () => {
  const t = await setup();
  const b = await t.booking({ card: true });
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pmsop_x','payment','pending',15000,$3)`, [o, b.id, Date.now()]);
  await assert.rejects(cardCharge.chargeSavedCard(t.tx, fakeIntents({}, t.state), chargeInput(b.id)), /PAYMENT_PENDING:15000/);
  const old = await t.booking({ card: true });
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pmsop_old','payment','pending',20000,$3)`, [o, old.id, Date.now() - 24 * 3600_000]);
  await assert.rejects(cardCharge.chargeSavedCard(t.tx, fakeIntents({ list: () => null }, t.state), chargeInput(old.id)), /PAYMENT_UNKNOWN/, "older than Stripe's key window and Stripe cannot tell: never replayed blindly");
  assert.ok((await t.notes()).some((n) => n.startsWith("ΕΛΕΓΞΤΕ στο Stripe τη χρέωση €200.00")));
  const paying = await t.booking({ card: true });
  await t.link(paying.id);
  await assert.rejects(cardCharge.chargeSavedCard(t.tx, fakeIntents({}, t.state), chargeInput(paying.id)), /CONFIRM_PAYMENT_IN_PROGRESS:20000/, "guest paying by link: staff confirm first");
  const declined = await t.booking({ card: true });
  const decline = fakeIntents({ create: () => { throw Object.assign(Error("declined"), { type: "StripeCardError", code: "card_declined" }); } }, t.state);
  await assert.rejects(cardCharge.chargeSavedCard(t.tx, decline, chargeInput(declined.id)), /declined/);
  assert.equal((await t.row(`SELECT status FROM payment_transactions WHERE booking_id=$1`, [declined.id])).status, "failed", "closed: a new try gets a new key");
});

test("F6: `processing` is recorded as processing, blocks new charges, and is recorded when Stripe completes it", async () => {
  const t = await setup();
  const b = await t.booking({ card: true });
  let final = "processing";
  const intents = fakeIntents({ create: (p) => ({ id: "pi_slow", status: "processing", amount: p.amount }), retrieve: () => ({ id: "pi_slow", status: final, amount_received: 20000 }) }, t.state);
  const r = await cardCharge.chargeSavedCard(t.tx, intents, chargeInput(b.id));
  assert.equal(r.status, "processing");
  assert.equal(Number((await t.bookingRow(b.id)).balance_cents), 20000, "not counted as paid yet");
  assert.equal((await t.row(`SELECT status,provider_reference FROM payment_transactions WHERE booking_id=$1`, [b.id])).provider_reference, "pi_slow");
  await assert.rejects(cardCharge.chargeSavedCard(t.tx, intents, chargeInput(b.id)), /PAYMENT_PROCESSING/);
  assert.equal(intents.calls.created, 1, "no second charge while processing");
  final = "succeeded";
  await assert.rejects(cardCharge.chargeSavedCard(t.tx, intents, chargeInput(b.id)), /PREVIOUS_PAYMENT_SETTLED/);
  assert.equal(Number((await t.bookingRow(b.id)).balance_cents), 0);
  assert.deepEqual((await t.folioPayments(b.id)).filter((p) => p[1] === "pi_slow"), [[-20000, "pi_slow"]]);
});

test("F6: capture already done at Stripe (retry after a failed save) is recorded instead of failing", async () => {
  const t = await setup();
  const b = await t.booking();
  await t.pool.query(`UPDATE bookings SET stripe_authorization_ref='pi_h',stripe_authorized_cents=20000 WHERE id=$1`, [b.id]);
  const intents = fakeIntents({ capture: () => { throw Object.assign(Error("already captured"), { code: "payment_intent_unexpected_state" }); }, retrieve: () => ({ id: "pi_h", status: "succeeded", amount_received: 20000 }) }, t.state);
  await cardCharge.captureAuthorization(t.tx, intents, { ownerId: o, actor: "7", bookingId: b.id });
  const after = await t.bookingRow(b.id);
  assert.equal(Number(after.balance_cents), 0);
  assert.equal(after.stripe_authorization_ref, null);
  const route = readFileSync("app/api/pms/reservations/[id]/stripe/route.ts", "utf8");
  assert.doesNotMatch(route, /withTransaction\(async/, "no Stripe call inside a route transaction");
  assert.doesNotMatch(route, /Math\.floor\(now \/ 120_000\)/);
});

test("F6 automatic collection: `processing` is not a failure (no link, no deadline) and blocks retries until resolved", async () => {
  const t = await setup();
  const b = await t.booking({ card: true });
  await t.tx((c) => collection.recordProcessing(c, o, b, "pi_bank", 20000));
  const after = await t.bookingRow(b.id);
  assert.equal(after.balance_deadline_at, null);
  assert.equal(Number((await t.row(`SELECT count(*)::int n FROM balance_payment_links WHERE booking_id=$1`, [b.id])).n), 0);
  const attempts = (await t.pool.query(`SELECT status,created_at FROM balance_collection_attempts WHERE booking_id=$1 ORDER BY created_at DESC`, [b.id])).rows as { status: string; created_at: number }[];
  assert.equal(attemptAllowed(attempts, Date.now() + 2 * 86_400_000), false, "processing blocks new attempts");
  const open = await collection.processingPayments(t.pool, o);
  assert.deepEqual(open.map((r: any) => r.provider_reference), ["pi_bank"]);
  assert.equal(await t.tx((c) => collection.recordAutoCharge(c, o, b, "pi_bank", 20000)), true);
  assert.equal((await t.row(`SELECT status FROM payment_transactions WHERE provider_reference='pi_bank'`, [])).status, "succeeded");
  assert.equal((await t.row(`SELECT status FROM balance_collection_attempts WHERE booking_id=$1 AND provider_reference='pi_bank' ORDER BY id LIMIT 1`, [b.id])).status, "succeeded");
  assert.equal(Number((await t.bookingRow(b.id)).balance_cents), 0);
  // a processing payment that fails in the end is reported (the run then sends the payment link)
  const f = await t.booking({ card: true });
  await t.tx((c) => collection.recordProcessing(c, o, f, "pi_fail", 20000));
  const [row] = (await collection.processingPayments(t.pool, o)).filter((r: any) => r.provider_reference === "pi_fail");
  assert.equal(await t.tx((c) => collection.recordProcessingFailed(c, o, row, "insufficient_funds")), true);
  assert.equal((await t.row(`SELECT status FROM balance_collection_attempts WHERE provider_reference='pi_fail'`, [])).status, "failed");
  const run = readFileSync("scripts/run-balance-collection.mjs", "utf8");
  assert.match(run, /const r = await collectBooking\(tx, stripe, owner, candidate\.id/);
  assert.match(run, /else if \(r\.kind === "processing"\) processing\+\+;/);
  assert.match(run, /AND NOT \$\{paymentInProgressSql\(\{ owner: "bookings\.owner_id", booking: "bookings\.id", now: "\$4", authorization: false \}\)\}/);
  assert.match(run, /cancelVerdict\(client, owner, booking\.id/);
});

// ---------------- Review 2 follow-ups (R1–R8) ----------------

test("R1/R4: automatic collection skips a booking whose PMS card charge has an unknown result (pending operation, until resolved — not for a fixed 24 h)", async () => {
  const t = await setup();
  const now = Date.now();
  const fresh = await t.booking({ card: true }), old = await t.booking({ card: true }), free = await t.booking({ card: true });
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pmsop_fresh','payment','pending',20000,$3),($1,$4,'stripe','pmsop_old','payment','pending',20000,$5)`, [o, fresh.id, now - 3_600_000, old.id, now - 25 * 3_600_000]);
  // the same condition as the run's candidate query
  const due = async () => (await t.pool.query(`SELECT id FROM bookings WHERE owner_id=$1 AND id IN ($2,$3,$4) AND NOT ${progress.paymentInProgressSql({ owner: "bookings.owner_id", booking: "bookings.id", now: "$5" })} ORDER BY id`, [o, fresh.id, old.id, free.id, now])).rows.map((r) => Number(r.id));
  assert.deepEqual(await due(), [free.id], "a PMS charge with no answer is still «in progress» after 24 h");
  // resolved by the run (unknown after 23 h): no longer in progress, but its `unknown` attempt stops automatic retries
  const [row] = (await collection.pendingCardOperations(t.pool, o)).filter((r: any) => r.provider_reference === "pmsop_old");
  assert.equal((await collection.resolveCardOperation(t.tx, fakeAutoStripe(t.state, { list: () => null }), o, row, now)).kind, "unknown");
  assert.deepEqual(await due(), [old.id, free.id]);
  assert.equal(await t.tx((c) => collection.beginAutoCharge(c, o, old.id, { now })).then((r: any) => r.reason), "unknown", "no automatic charge of a charge that may have gone through (R7: refused while unknown)");
  const run = readFileSync("scripts/run-balance-collection.mjs", "utf8");
  assert.match(run, /AND NOT \$\{paymentInProgressSql\(/);
  assert.match(run, /\[owner, today, policy\.days, Date\.now\(\)\]/);
});

test("R2: staff resolving the cron's processing auto-charge close its collection attempt (success, or failure → payment link on the next run)", async () => {
  const t = await setup();
  const ok = await t.booking({ card: true });
  await t.tx((c) => collection.recordProcessing(c, o, ok, "pi_auto_ok", 20000));
  const okIntents = fakeIntents({ retrieve: () => ({ id: "pi_auto_ok", status: "succeeded", amount_received: 20000, metadata: { kind: "balance_auto" } }) }, t.state);
  await assert.rejects(cardCharge.chargeSavedCard(t.tx, okIntents, chargeInput(ok.id)), /PREVIOUS_PAYMENT_SETTLED/);
  const okAttempts = (await t.pool.query(`SELECT status,created_at FROM balance_collection_attempts WHERE booking_id=$1 ORDER BY created_at DESC`, [ok.id])).rows as any[];
  assert.deepEqual(okAttempts.map((a) => a.status), ["succeeded"]);
  assert.equal(Number((await t.bookingRow(ok.id)).balance_cents), 0);

  const bad = await t.booking({ card: true });
  await t.tx((c) => collection.recordProcessing(c, o, bad, "pi_auto_bad", 20000));
  const badIntents = fakeIntents({
    retrieve: () => ({ id: "pi_auto_bad", status: "requires_payment_method", metadata: { kind: "balance_auto" }, last_payment_error: { decline_code: "insufficient_funds" } }),
    create: () => { throw Object.assign(Error("declined"), { type: "StripeCardError", code: "card_declined" }); },
  }, t.state);
  await assert.rejects(cardCharge.chargeSavedCard(t.tx, badIntents, chargeInput(bad.id)), /declined/, "the earlier charge failed: staff's own charge is tried");
  const attempts = (await t.pool.query(`SELECT status,error FROM balance_collection_attempts WHERE booking_id=$1 ORDER BY id`, [bad.id])).rows as any[];
  assert.deepEqual(attempts.map((a) => a.status), ["failed", "request_due"], "no longer `processing` forever");
  assert.equal(attemptAllowed(attempts.map((a) => ({ ...a, created_at: 0 })), Date.now()), true);
  // the run sends the payment link + deadline for it, once
  const [due] = await collection.dueRequests(t.pool, o);
  assert.equal(due.id, bad.id);
  assert.equal(due.error, "insufficient_funds");
  const opened = await t.tx((c) => collection.openPaymentRequest(c, o, due, Number(due.balance_cents), due.error, { tokenHash: "th", tokenSealed: "ts", deadline: Date.now() + 1000 }));
  assert.ok(opened);
  await collection.closeDueRequest(t.pool, o, due.attempt_id);
  assert.deepEqual(await collection.dueRequests(t.pool, o), []);
  assert.notEqual((await t.bookingRow(bad.id)).balance_deadline_at, null);
  const run = readFileSync("scripts/run-balance-collection.mjs", "utf8");
  assert.match(run, /for \(const row of await dueRequests\(pool, owner\)\) \{\n\s*try \{\n\s*await requestPayment\(row, Number\(row\.balance_cents\)[^\n]*\n\s*await closeDueRequest\(pool, owner, row\.attempt_id\)/);
});

test("R3: the guest cannot pay by link while a card charge is processing or has an unknown result; overpaying card charges are flagged", async () => {
  const t = await setup();
  for (const [status, ref] of [["processing", "pi_proc"], ["pending", "pmsop_r3"]]) {
    const b = await t.booking({ card: true });
    const hash = createHash("sha256").update(`tok-${ref}`).digest("hex");
    await t.link(b.id, { status: "active", session: null, hash });
    await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe',$3,'payment',$4,20000,$5)`, [o, b.id, ref, status, Date.now()]);
    const s = fakeSessions(null);
    await assert.rejects(balancePayment.startBalanceCheckout(t.tx, s, { ownerId: o, origin: "https://booking.test", token: "tok", tokenHash: hash }), /PAYMENT_IN_PROGRESS/);
    assert.equal(s.calls.created.length, 0);
  }
  assert.match(readFileSync("app/pay-balance/payment-balance.tsx", "utf8"), /j\.error==="PAYMENT_IN_PROGRESS"\)\{setError\(t\.busy\)/);
  assert.match(readFileSync("app/pay-balance/payment-balance.tsx", "utf8"), /busy:"Μια προηγούμενη πληρωμή για την κράτηση βρίσκεται ακόμη σε επεξεργασία/);
  // PMS charge processing, then the guest paid in cash: the charge completes → recorded and flagged
  const b = await t.booking({ card: true });
  let final = "processing";
  const intents = fakeIntents({ create: (p) => ({ id: "pi_late", status: "processing", amount: p.amount }), retrieve: () => ({ id: "pi_late", status: final, amount_received: 20000 }) }, t.state);
  await cardCharge.chargeSavedCard(t.tx, intents, chargeInput(b.id));
  await t.tx(async (c) => {
    const locked = (await c.query(`SELECT * FROM bookings WHERE id=$1 FOR UPDATE`, [b.id])).rows[0];
    await folioDb.ensureFolio(c, o, locked);
    await c.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,description,amount_cents,payer,actor_id,created_at,payment_method) VALUES($1,$2,'payment','cash',-20000,'guest','1',$3,'cash')`, [o, b.id, Date.now()]);
    await folioDb.recalcBooking(c, o, b.id);
  });
  final = "succeeded";
  await assert.rejects(cardCharge.chargeSavedCard(t.tx, intents, chargeInput(b.id)), /PREVIOUS_PAYMENT_SETTLED/);
  assert.ok((await t.notes()).includes(`ΕΛΕΓΞΤΕ: χρέωση κάρτας €200.00 · ${b.reference} — μεγαλύτερη από το υπόλοιπο · υπερπληρωμή €200.00 · πιθανή επιστροφή`));
  // the cron's card payment too
  const c2 = await t.booking({ card: true, balance: 5000 });
  assert.equal(await t.tx((c) => collection.recordCardPayment(c, o, c2.id, "pi_cron_over", 20000, { description: "x", actor: "stripe" })), true);
  assert.ok((await t.notes()).some((n) => n.startsWith(`ΕΛΕΓΞΤΕ: χρέωση κάρτας €200.00 · ${c2.reference}`) && n.includes("υπερπληρωμή €150.00") && n.endsWith("πιθανή επιστροφή")));
  const exact = await t.booking({ card: true });
  await t.tx((c) => collection.recordCardPayment(c, o, exact.id, "pi_exact", 20000, { description: "x", actor: "stripe" }));
  assert.ok(!(await t.notes()).some((n) => n.includes(exact.reference)), "no flag for an exact payment");
});

test("R4: repeating an unfinished charge that now exceeds the balance looks it up at Stripe and never charges again", async () => {
  const t = await setup();
  const op = async (bookingId: number, ref: string, amount: number, age: number) => t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe',$3,'payment','pending',$4,$5)`, [o, bookingId, ref, amount, Date.now() - age]);
  const pay = (bookingId: number) => t.pool.query(`UPDATE bookings SET balance_cents=0 WHERE id=$1`, [bookingId]); // e.g. paid in cash meanwhile
  // timed out before Stripe, then paid in cash: never reached Stripe → closed as abandoned, refused
  const a = await t.booking({ card: true });
  await op(a.id, "pmsop_a", 20000, 3_600_000);
  await pay(a.id);
  const none = fakeIntents({}, t.state);
  await assert.rejects(cardCharge.chargeSavedCard(t.tx, none, chargeInput(a.id)), /AMOUNT_EXCEEDS_BALANCE/);
  assert.equal(none.calls.created, 0, "no new charge");
  assert.equal((await t.row(`SELECT status FROM payment_transactions WHERE provider_reference='pmsop_a'`, [])).status, "abandoned");
  // it did reach Stripe: recorded (and flagged as more than the balance), no new charge
  const b = await t.booking({ card: true });
  await op(b.id, "pmsop_b", 20000, 3_600_000);
  await pay(b.id);
  const found = fakeIntents({ list: () => [{ id: "pi_other", status: "succeeded", metadata: { pms_operation: "pmsop_x" } }, { id: "pi_found", status: "succeeded", amount_received: 20000, metadata: { pms_operation: "pmsop_b" } }] }, t.state);
  await assert.rejects(cardCharge.chargeSavedCard(t.tx, found, chargeInput(b.id)), /PREVIOUS_PAYMENT_SETTLED/);
  assert.equal(found.calls.created, 0);
  assert.equal(found.calls.listed[0].customer, "cus_1", "looked up by the booking's Stripe customer");
  assert.deepEqual((await t.folioPayments(b.id)).filter((p) => p[1] === "pi_found"), [[-20000, "pi_found"]]);
  assert.ok((await t.notes()).some((n) => n.startsWith(`ΕΛΕΓΞΤΕ: χρέωση κάρτας €200.00 · ${b.reference}`)));
  // too recent to trust "not found": neither replayed nor dropped
  const c = await t.booking({ card: true });
  await op(c.id, "pmsop_c", 20000, 60_000);
  await pay(c.id);
  const recent = fakeIntents({}, t.state);
  await assert.rejects(cardCharge.chargeSavedCard(t.tx, recent, chargeInput(c.id)), /PAYMENT_PROCESSING/);
  assert.equal(recent.calls.created, 0);
  assert.equal((await t.row(`SELECT status FROM payment_transactions WHERE provider_reference='pmsop_c'`, [])).status, "pending");
  // another amount: an operation that provably never reached Stripe is abandoned before 23 h and the new charge goes ahead
  const d = await t.booking({ card: true });
  await op(d.id, "pmsop_d", 15000, 3_600_000);
  const fresh = fakeIntents({}, t.state);
  assert.equal((await cardCharge.chargeSavedCard(t.tx, fresh, chargeInput(d.id, 20000))).status, "succeeded");
  assert.equal(fresh.calls.created, 1);
  assert.equal((await t.row(`SELECT status FROM payment_transactions WHERE provider_reference='pmsop_d'`, [])).status, "abandoned");
  // the panel shows the amount to repeat
  const panel = readFileSync("app/pms/reservations/[id]/stripe-panel.tsx", "utf8");
  assert.match(panel, /const \[code, detail\] = String\(d\.error \?\? ""\)\.split\(":"\)/);
  assert.match(panel, /t\(`stp\.err\.\$\{code\}` as PmsKey, \{ amount: pendingCents === null \? "" : pendingAmount\(pendingCents, lang\) \}\)/);
  assert.match(panel, /return `€\$\{lang === "el" \? n\.replace\("\.", ","\) : n\}`/);
  assert.match(readFileSync("lib/pms-i18n.ts", "utf8"), /"stp\.err\.PAYMENT_PENDING": "Μια προηγούμενη χρέωση δεν ολοκληρώθηκε\. Επαναλάβετε με το ίδιο ποσό: \{amount\}"/);
});

test("R5: one rule for «payment in progress»: open page until expiry + grace, completed page awaiting the bank, stale pages released", async () => {
  const t = await setup();
  const now = Date.now();
  const b = await t.booking({ card: true });
  const l = await t.link(b.id, { session: "cs_async" });
  const at = (ms: number) => t.pool.query(`UPDATE balance_payment_links SET checkout_expires_at=$1 WHERE id=$2`, [ms, l]);
  await at(now - 60_000); // expired a minute ago, webhook not yet here: still in grace
  assert.equal(await progress.paymentInProgress(t.pool, o, b.id, now), true);
  await assert.rejects(cardCharge.chargeSavedCard(t.tx, fakeIntents({}, t.state), chargeInput(b.id)), /CONFIRM_PAYMENT_IN_PROGRESS/);
  // the guest completed the page; the bank debit takes days
  assert.equal((await t.tx((c) => webhook.holdBalanceCheckout(c, o, { id: "cs_async", metadata: { owner_id: o, balance_link_id: String(l) } }, now))).held, 1);
  assert.equal(await progress.paymentInProgress(t.pool, o, b.id, now + 5 * 86_400_000), true);
  assert.equal(await t.tx((c) => webhook.holdBalanceCheckout(c, o, { id: "cs_other", metadata: { owner_id: o, balance_link_id: String(l) } }, now)).then((r: any) => r.held), 0, "only the link's own page");
  // an expired page whose `expired` webhook was missed: still «in progress» until Stripe confirms it expired (review
  // 19A), then released and the card can be charged
  await at(now - progress.CHECKOUT_GRACE_MS - 1);
  assert.equal(await progress.paymentInProgress(t.pool, o, b.id, now), true);
  const expiredAtStripe = { retrieve: async (id: string) => ({ id, status: "expired" }), expire: async () => { throw Error("not called"); } };
  assert.equal((await cardCharge.chargeSavedCard(t.tx, fakeIntents({}, t.state), { ...chargeInput(b.id), checkoutSessions: expiredAtStripe })).status, "succeeded");
  assert.equal((await t.row(`SELECT status FROM balance_payment_links WHERE id=$1`, [l])).status, "active");
  const hook = readFileSync("app/api/webhooks/stripe/route.ts", "utf8");
  // (R22A: the PaymentIntent is read first — a failed one releases the link, a succeeded one waits for the paid event)
  assert.match(hook, /if\(session\.payment_status!=="paid"\)\{\s*if\(event\.type!=="checkout\.session\.completed"\)return Response\.json\(\{ok:true,pending:true\}\);[\s\S]*?if\(pendingStatus!=="succeeded"\)await withTransaction\(client=>holdBalanceCheckout\(/);
  for (const f of ["lib/pms-card-charge.ts", "scripts/balance-collection-db.mjs", "lib/balance-payment.ts"]) assert.match(readFileSync(f, "utf8"), /paymentInProgress\(/, f);
  assert.match(readFileSync("app/api/pms/reservations/[id]/folio/route.ts", "utf8"), /paymentsInProgress\(/);
  assert.match(readFileSync("scripts/run-balance-collection.mjs", "utf8"), /await releaseStaleCheckouts\(tx, owner, null, Date\.now\(\), stripe\.checkoutSessions\)[^\n]*;\n\s*const candidates/);
});

test("R6: pay-balance calls Stripe outside the lock, re-checks after, and its Stripe key follows the page expiry", async () => {
  const t = await setup();
  const hash = createHash("sha256").update("tok6").digest("hex");
  const b = await t.booking({ card: true });
  const l = await t.link(b.id, { status: "active", session: null, hash, expires: Date.UTC(2030, 0, 1) });
  const start = (s: any, now: number) => balancePayment.startBalanceCheckout(t.tx, s, { ownerId: o, origin: "https://booking.test", token: "tok6", tokenHash: hash, now });
  const keys: string[] = [], expiries: number[] = [];
  const sessions = (onCreate?: () => Promise<void>) => {
    const calls = { expired: [] as string[] };
    return {
      calls,
      retrieve: async () => { assert.equal(t.state.inTx, false); return { id: "cs_prev", status: "expired" }; },
      expire: async (id: string) => { assert.equal(t.state.inTx, false); calls.expired.push(id); return {}; },
      create: async (params: any, options: any) => {
        assert.equal(t.state.inTx, false, "Stripe outside the booking lock");
        keys.push(options.idempotencyKey); expiries.push(params.expires_at);
        if (onCreate) await onCreate();
        return { id: `cs_${keys.length}`, url: `https://checkout.stripe.test/${keys.length}` };
      },
    };
  };
  const t0 = Date.UTC(2027, 0, 1, 10, 0, 5);
  assert.equal(await start(sessions(), t0), "https://checkout.stripe.test/1");
  await t.pool.query(`UPDATE balance_payment_links SET status='active' WHERE id=$1`, [l]); // page released
  await start(sessions(), t0 + 20_000);
  assert.equal(keys[1].replace(/-cs_1-/, "-first-"), keys[0], "same minute: same expiry in the key");
  assert.equal(expiries[0], expiries[1]);
  assert.equal(expiries[0], (Date.UTC(2027, 0, 1, 10, 0) + 31 * 60_000) / 1000);
  assert.match(keys[0], new RegExp(`-${expiries[0] * 1000}$`));
  // a staff card charge started while Stripe made the page: refused, and the new page is closed
  await t.pool.query(`UPDATE balance_payment_links SET status='active' WHERE id=$1`, [l]);
  const racing = sessions(async () => { await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pmsop_race','payment','pending',20000,$3)`, [o, b.id, t0 + 100_000]); });
  await assert.rejects(start(racing, t0 + 120_000), /PAYMENT_IN_PROGRESS/);
  assert.deepEqual(racing.calls.expired, ["cs_3"]);
  assert.equal((await t.row(`SELECT checkout_session_id FROM balance_payment_links WHERE id=$1`, [l])).checkout_session_id, "cs_2", "link unchanged");
  // another «Pay» stored its page first: the guest is sent there, ours is closed
  await t.pool.query(`DELETE FROM payment_transactions WHERE provider_reference='pmsop_race'`);
  const other = sessions(async () => { await t.pool.query(`UPDATE balance_payment_links SET status='checkout_pending',checkout_session_id='cs_win',checkout_url='https://checkout.stripe.test/win',amount_cents=20000 WHERE id=$1`, [l]); });
  assert.equal(await start(other, t0 + 180_000), "https://checkout.stripe.test/win");
  assert.deepEqual(other.calls.expired, ["cs_4"]);
  const src = readFileSync("lib/balance-payment.ts", "utf8");
  assert.doesNotMatch(src, /FOR UPDATE OF l,b/);
  assert.match(src, /FROM bookings WHERE owner_id=\$1 AND id=\$2 FOR UPDATE`[^\n]*\n\s*const link = [^\n]*FOR UPDATE/, "booking locked before link, as in the webhook");
});

// ---------------- Review 3: automatic charge as an operation, «in progress» never blocks the desk, list lookup ----------------

/** Stripe for the automatic run (scripts/balance-collection-db collectBooking); fails if called inside a transaction. */
function fakeAutoStripe(state: { inTx: boolean }, script: { create?: (form: URLSearchParams) => "network" | "down" | { ok: boolean; status: number; body: any } | undefined; onCreate?: () => Promise<void>; list?: () => any[] | null; retrieve?: (id: string) => any } = {}) {
  const calls = { created: 0, keys: [] as string[], forms: [] as URLSearchParams[], listed: [] as any[] };
  const byKey = new Map<string, any>(), made: any[] = [];
  const make = (form: URLSearchParams, key: string) => {
    calls.created++;
    const intent: any = { id: `pi_auto_${calls.created}`, status: "succeeded", amount_received: Number(form.get("amount")), metadata: { kind: "balance_auto", pms_operation: form.get("metadata[pms_operation]") } };
    // expanded as asked (expand[]=latest_charge), as Stripe answers
    if (form.getAll("expand[]").includes("latest_charge")) intent.latest_charge = { amount_refunded: 0, refunded: false, disputed: false };
    made.push(intent);
    const res = { ok: true, status: 200, body: intent };
    byKey.set(key, res);
    return res;
  };
  return {
    calls, made,
    createIntent: async (form: URLSearchParams, key: string) => {
      assert.equal(state.inTx, false, "Stripe is never called inside a database transaction");
      calls.keys.push(key); calls.forms.push(form);
      if (script.onCreate) await script.onCreate();
      if (byKey.has(key)) return byKey.get(key);
      const scripted = script.create?.(form);
      if (scripted === "network") { make(form, key); throw Error("socket hang up"); } // charged at Stripe, answer lost
      if (scripted === "down") throw Error("ECONNREFUSED"); // never reached Stripe
      return scripted ?? make(form, key);
    },
    listIntents: async (p: { customer: string; createdGte: number }) => {
      assert.equal(state.inTx, false);
      calls.listed.push(p);
      const data = script.list ? script.list() : made;
      // the run lists with data.latest_charge expanded: a succeeded one carries its charge object (clean when none scripted)
      return data === null ? null : { data: data.map((x: any) => (x?.status === "succeeded" && (x.latest_charge === undefined || typeof x.latest_charge === "string") ? { ...x, latest_charge: { amount_refunded: 0, refunded: false, disputed: false } } : x)), has_more: false };
    },
    // a money hold that is a PaymentIntent: retrieved by id (null = Stripe did not answer)
    retrieveIntent: async (id: string) => {
      assert.equal(state.inTx, false);
      calls.listed.push({ retrieve: id });
      return script.retrieve ? script.retrieve(id) : null;
    },
  };
}

async function cashPayment(t: Awaited<ReturnType<typeof setup>>, bookingId: number, cents: number) {
  await t.tx(async (c) => {
    const locked = (await c.query(`SELECT * FROM bookings WHERE id=$1 FOR UPDATE`, [bookingId])).rows[0];
    await folioDb.ensureFolio(c, o, locked);
    await c.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,description,amount_cents,payer,actor_id,created_at,payment_method) VALUES($1,$2,'payment','cash',$3,'guest','1',$4,'cash')`, [o, bookingId, -cents, Date.now()]);
    await folioDb.recalcBooking(c, o, bookingId);
  });
}
const autoOps = async (t: Awaited<ReturnType<typeof setup>>, bookingId: number) => (await t.pool.query(`SELECT provider_reference,status,amount_cents FROM payment_transactions WHERE booking_id=$1 ORDER BY id`, [bookingId])).rows;

test("MED2-A: the run re-reads the balance under the lock: paid meanwhile (cash, PMS charge, link) → no charge, or only what is still owed", async () => {
  const t = await setup();
  // the run selected the booking (balance €200) … then reception took cash for all of it
  const cash = await t.booking({ card: true });
  await cashPayment(t, cash.id, 20000);
  const s1 = fakeAutoStripe(t.state);
  assert.equal((await collection.collectBooking(t.tx, s1, o, cash.id)).kind, "skip");
  assert.equal(s1.calls.created, 0, "no second payment");
  // reception charged €50 by card from the PMS meanwhile: the run charges the remaining €150, once
  const part = await t.booking({ card: true });
  await cardCharge.chargeSavedCard(t.tx, fakeIntents({}, t.state), chargeInput(part.id, 5000));
  const s2 = fakeAutoStripe(t.state);
  assert.equal((await collection.collectBooking(t.tx, s2, o, part.id)).kind, "succeeded");
  assert.equal(s2.calls.forms[0].get("amount"), "15000");
  assert.match(s2.calls.keys[0], /^corali-autoop_[0-9a-f-]{36}$/, "key derived from the operation");
  assert.equal(s2.calls.forms[0].get("metadata[pms_operation]"), s2.calls.keys[0].slice("corali-".length));
  assert.equal(Number((await t.bookingRow(part.id)).balance_cents), 0);
  assert.equal((await collection.collectBooking(t.tx, s2, o, part.id)).kind, "skip", "a second pass changes nothing");
  assert.equal(s2.calls.created, 1);
  const rows = await autoOps(t, part.id);
  assert.deepEqual(rows.map((r) => r.status), ["succeeded", "succeeded"]);
  assert.ok(!rows.some((r) => String(r.provider_reference).startsWith("autoop_")), "the operation row became the PaymentIntent's row");
  assert.deepEqual((await t.pool.query(`SELECT status FROM balance_collection_attempts WHERE booking_id=$1`, [part.id])).rows.map((r) => r.status), ["succeeded"]);
  // the guest paid by link meanwhile (webhook): nothing left to charge
  const link = await t.booking({ card: true });
  const l = await t.link(link.id);
  await t.tx((c) => webhook.recordBalanceCheckout(c, o, session(link, l, { pi: "pi_link_a" })));
  const s3 = fakeAutoStripe(t.state);
  assert.equal((await collection.collectBooking(t.tx, s3, o, link.id)).kind, "skip");
  assert.equal(s3.calls.created, 0);
});

test("MED2-B: while the run's Stripe call is in flight, a PMS charge and the guest's link are refused; folio cash asks for confirmation", async () => {
  const t = await setup();
  const b = await t.booking({ card: true });
  const hash = createHash("sha256").update("tok-b").digest("hex");
  await t.link(b.id, { status: "active", session: null, hash });
  const pms = fakeIntents({}, t.state);
  const route = folioRoute(t);
  const s = fakeAutoStripe(t.state, {
    onCreate: async () => {
      await assert.rejects(cardCharge.chargeSavedCard(t.tx, pms, chargeInput(b.id)), /STRIPE_PAYMENT_IN_PROGRESS/);
      await assert.rejects(cardCharge.chargeSavedCard(t.tx, pms, { ...chargeInput(b.id), confirmInProgress: true }), /STRIPE_PAYMENT_IN_PROGRESS/, "no override for a card charge in flight");
      await assert.rejects(balancePayment.startBalanceCheckout(t.tx, fakeSessions(null), { ownerId: o, origin: "https://booking.test", token: "tok-b", tokenHash: hash }), /PAYMENT_IN_PROGRESS/);
      const warn = await route.post(b.id, { entryType: "payment", description: "cash at desk", amountCents: 20000, paymentMethod: "cash" });
      assert.equal(warn.status, 409);
      assert.deepEqual(warn.body.inProgress, [{ kind: "card", amountCents: 20000 }]);
    },
  });
  assert.equal((await collection.collectBooking(t.tx, s, o, b.id)).kind, "succeeded");
  assert.equal(pms.calls.created, 0, "one charge only");
  assert.equal(s.calls.created, 1);
  assert.equal(Number((await t.bookingRow(b.id)).balance_cents), 0);
  // the PMS never replays an automatic operation as its own (pending autoop_ → in progress)
  const p = await t.booking({ card: true });
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','autoop_x','payment','pending',20000,$3)`, [o, p.id, Date.now() - 3_600_000]);
  const pms2 = fakeIntents({}, t.state);
  await assert.rejects(cardCharge.chargeSavedCard(t.tx, pms2, chargeInput(p.id)), /STRIPE_PAYMENT_IN_PROGRESS/);
  assert.equal(pms2.calls.keys.length, 0, "Stripe not called");
  assert.equal(await progress.paymentInProgress(t.pool, o, p.id), true);
  assert.equal(await t.tx((c) => collection.cancelVerdict(c, o, p.id)), "skip");
  // older than Stripe's key window and Stripe cannot tell: unknown, and automatic collection stops for it too
  const q = await t.booking({ card: true });
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','autoop_old','payment','pending',20000,$3)`, [o, q.id, Date.now() - 24 * 3_600_000]);
  await assert.rejects(cardCharge.chargeSavedCard(t.tx, fakeIntents({ list: () => null }, t.state), chargeInput(q.id)), /PAYMENT_UNKNOWN/);
  assert.deepEqual((await t.pool.query(`SELECT status FROM balance_collection_attempts WHERE booking_id=$1`, [q.id])).rows.map((r) => r.status), ["unknown"]);
});

test("MED2: no answer from Stripe → the operation stays pending and blocks; the next run finds it by list and records it once", async () => {
  const t = await setup();
  const b = await t.booking({ card: true });
  const s = fakeAutoStripe(t.state, { create: () => "network" });
  assert.equal((await collection.collectBooking(t.tx, s, o, b.id)).kind, "pending");
  const [op] = await autoOps(t, b.id);
  assert.match(String(op.provider_reference), /^autoop_/);
  assert.equal(op.status, "pending");
  assert.equal(await progress.paymentInProgress(t.pool, o, b.id), true, "blocks other charges, the link and cancellation");
  assert.equal((await collection.collectBooking(t.tx, s, o, b.id)).kind, "skip", "not charged again in the meantime");
  // next run (11 min later): found by list on the booking's customer, recorded
  const [row] = await collection.pendingCardOperations(t.pool, o);
  const later = Number(row.created_at) + 11 * 60_000;
  assert.equal((await collection.resolveCardOperation(t.tx, s, o, row, later)).kind, "succeeded");
  assert.equal(s.calls.listed[0].customer, "cus_1");
  assert.equal(s.calls.listed[0].createdGte, Math.floor(Number(row.created_at) / 1000) - 3600, "an hour of clock skew allowed");
  assert.equal(s.calls.created, 1);
  assert.equal(Number((await t.bookingRow(b.id)).balance_cents), 0);
  assert.deepEqual((await autoOps(t, b.id)).map((r) => [r.provider_reference, r.status]), [["pi_auto_1", "succeeded"]]);
  assert.deepEqual(await collection.pendingCardOperations(t.pool, o), []);
  // never reached Stripe: provably absent after 10 min → abandoned; the booking is due again and charged once
  const d = await t.booking({ card: true });
  const down = fakeAutoStripe(t.state, { create: () => "down" });
  assert.equal((await collection.collectBooking(t.tx, down, o, d.id)).kind, "pending");
  const [drow] = await collection.pendingCardOperations(t.pool, o);
  assert.equal((await collection.resolveCardOperation(t.tx, down, o, drow, Number(drow.created_at) + 60_000)).kind, "pending", "too recent to trust «not found»");
  assert.equal((await collection.resolveCardOperation(t.tx, down, o, drow, Number(drow.created_at) + 11 * 60_000)).kind, "abandoned");
  const ok = fakeAutoStripe(t.state);
  assert.equal((await collection.collectBooking(t.tx, ok, o, d.id)).kind, "succeeded");
  // a declined card: failed attempt, the run sends the payment link
  const f = await t.booking({ card: true });
  const decl = fakeAutoStripe(t.state, { create: () => ({ ok: false, status: 402, body: { error: { type: "card_error", code: "card_declined", decline_code: "insufficient_funds", payment_intent: { id: "pi_decl" } } } }) });
  const r = await collection.collectBooking(t.tx, decl, o, f.id);
  assert.equal(r.kind, "failed");
  assert.equal(r.reason, "insufficient_funds");
  assert.deepEqual((await t.pool.query(`SELECT status,provider_reference FROM balance_collection_attempts WHERE booking_id=$1`, [f.id])).rows.map((x) => [x.status, x.provider_reference]), [["failed", "pi_decl"]]);
  assert.equal(await progress.paymentInProgress(t.pool, o, f.id), false);
  // processing at the bank: recorded as processing (attempt too), the processing loop picks it up
  const pr = await t.booking({ card: true });
  const slow = fakeAutoStripe(t.state, { create: (form) => ({ ok: true, status: 200, body: { id: "pi_slow_auto", status: "processing", amount: Number(form.get("amount")) } }) });
  assert.equal((await collection.collectBooking(t.tx, slow, o, pr.id)).kind, "processing");
  assert.ok((await collection.processingPayments(t.pool, o)).some((x: any) => x.provider_reference === "pi_slow_auto"));
  assert.deepEqual((await t.pool.query(`SELECT status FROM balance_collection_attempts WHERE booking_id=$1`, [pr.id])).rows.map((x) => x.status), ["processing"]);
});

test("MED2/LOW4: an operation that cannot be looked up (customer unknown, Stripe down) is never abandoned: unknown after 23 h, with a notice, no new attempt", async () => {
  const t = await setup();
  const b = await t.booking({ card: true });
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','autoop_nocus','payment','pending',20000,$3)`, [o, b.id, Date.now() - 3_600_000]);
  await t.pool.query(`UPDATE bookings SET payment_customer_ref=NULL WHERE id=$1`, [b.id]);
  const s = fakeAutoStripe(t.state);
  let [row] = await collection.pendingCardOperations(t.pool, o);
  assert.equal((await collection.resolveCardOperation(t.tx, s, o, row)).kind, "pending");
  assert.equal(s.calls.listed.length, 0, "no customer: cannot be looked up");
  const down = fakeAutoStripe(t.state, { list: () => null });
  await t.pool.query(`UPDATE bookings SET payment_customer_ref='cus_1' WHERE id=$1`, [b.id]);
  [row] = await collection.pendingCardOperations(t.pool, o);
  assert.equal((await collection.resolveCardOperation(t.tx, down, o, row)).kind, "pending", "Stripe unreachable");
  assert.equal((await collection.resolveCardOperation(t.tx, down, o, row, Number(row.created_at) + 23.5 * 3_600_000)).kind, "unknown");
  assert.equal((await t.row(`SELECT status FROM payment_transactions WHERE provider_reference='autoop_nocus'`, [])).status, "unknown");
  assert.ok((await t.notes()).some((n) => n.startsWith(`ΕΛΕΓΞΤΕ στο Stripe την αυτόματη χρέωση υπολοίπου €200.00 · ${b.reference}`)));
  const attempts = (await t.pool.query(`SELECT status,created_at FROM balance_collection_attempts WHERE booking_id=$1`, [b.id])).rows as any[];
  assert.equal(attemptAllowed(attempts, Date.now() + 7 * 86_400_000), false, "unknown result: no automatic retry");
  // the PMS charge with Stripe's list unavailable: its own unfinished operation is not dropped either
  const p = await t.booking({ card: true });
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pmsop_nolist','payment','pending',15000,$3)`, [o, p.id, Date.now() - 3_600_000]);
  const unreachable = fakeIntents({ list: () => null }, t.state);
  await assert.rejects(cardCharge.chargeSavedCard(t.tx, unreachable, chargeInput(p.id)), /PAYMENT_PENDING:15000/);
  assert.equal(unreachable.calls.created, 0);
  assert.equal((await t.row(`SELECT status FROM payment_transactions WHERE provider_reference='pmsop_nolist'`, [])).status, "pending");
});

test("LOW4: a PMS operation that went through but is missing from search is found by list and recorded, not abandoned", async () => {
  const t = await setup();
  const b = await t.booking({ card: true });
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pmsop_late','payment','pending',15000,$3)`, [o, b.id, Date.now() - 3_600_000]);
  const intents = fakeIntents({ list: () => [{ id: "pi_late_ok", status: "succeeded", amount_received: 15000, metadata: { pms_operation: "pmsop_late" } }] }, t.state);
  await assert.rejects(cardCharge.chargeSavedCard(t.tx, intents, chargeInput(b.id)), /PREVIOUS_PAYMENT_SETTLED/);
  assert.equal(intents.calls.created, 0, "no second charge");
  assert.equal((await t.row(`SELECT status FROM payment_transactions WHERE provider_reference='pi_late_ok'`, [])).status, "succeeded");
  assert.equal(Number((await t.bookingRow(b.id)).balance_cents), 5000);
  assert.doesNotMatch(readFileSync("lib/pms-card-charge.ts", "utf8"), /paymentIntents\.search|intents\.search/);
});

function folioRoute(t: Awaited<ReturnType<typeof setup>>) {
  const route = moduleFromSource("app/api/pms/reservations/[id]/folio/route.ts", {
    "@/lib/audit": { audited: (_k: string, fn: unknown) => fn },
    "@/lib/auth": { requireApiUser: async () => ({ id: 1, ownerId: o, role: "admin", permissions: [] }), forbidden: () => new Response(null, { status: 403 }) },
    "@/lib/db": { db: () => t.pool, withTransaction: t.tx },
    "@/lib/folio": moduleFromSource("lib/folio.ts"), "@/lib/folio-db": folioDb,
    "@/lib/security/permissions": { can: () => true }, "@/lib/security/origin": { assertTrustedOrigin: () => undefined },
    "../../../../../../scripts/payment-progress-core.mjs": progress, "@/lib/ota-booking": moduleFromSource("lib/ota-booking.ts"),
  });
  return {
    post: async (id: number, body: object) => {
      const r: Response = await route.POST(new Request(`https://pms.test/api/pms/reservations/${id}/folio`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }), { params: Promise.resolve({ id: String(id) }) });
      return { status: r.status, body: await r.json() };
    },
  };
}

test("MED3a: folio cash/terminal payment with a completed-but-unpaid balance page: a warning, then recorded on confirm; the late link payment is flagged", async () => {
  const t = await setup();
  const b = await t.booking({ card: true });
  const l = await t.link(b.id, { session: "cs_sepa" });
  await t.tx((c) => webhook.holdBalanceCheckout(c, o, { id: "cs_sepa", metadata: { owner_id: o, balance_link_id: String(l) } })); // SEPA: 15 days
  const route = folioRoute(t);
  const entry = { entryType: "payment", description: "POS at check-in", amountCents: 20000, paymentMethod: "pos" };
  const warn = await route.post(b.id, entry);
  assert.equal(warn.status, 409);
  assert.equal(warn.body.error, "PAYMENT_IN_PROGRESS_CONFIRM");
  assert.deepEqual(warn.body.inProgress, [{ kind: "link", amountCents: 20000 }]);
  assert.equal(Number((await t.bookingRow(b.id)).balance_cents), 20000, "nothing recorded without confirmation");
  const ok = await route.post(b.id, { ...entry, confirmInProgress: true });
  assert.equal(ok.status, 201);
  assert.equal(Number((await t.bookingRow(b.id)).balance_cents), 0);
  // charges are never asked to confirm
  assert.equal((await route.post(b.id, { entryType: "charge", category: "extra", description: "minibar", amountCents: 500 })).status, 201);
  // the bank debit arrives after all: recorded and flagged for a refund
  await t.tx((c) => webhook.recordBalanceCheckout(c, o, session(b, l, { id: "cs_sepa", pi: "pi_sepa" })));
  assert.ok((await t.notes()).some((n) => n.startsWith(`ΕΛΕΓΞΤΕ: πληρωμή υπολοίπου €200.00 · ${b.reference}`) && n.includes("πιθανή επιστροφή")));
  // the UI asks and resends with confirmInProgress
  const panel = readFileSync("app/pms/reservations/[id]/folio-panel.tsx", "utf8");
  assert.match(panel, /d\.error === "PAYMENT_IN_PROGRESS_CONFIRM"/);
  assert.match(panel, /confirm\(t\("folio\.confirmInProgress", \{ what \}\)\)/);
  assert.match(panel, /return send\(method, \{ \.\.\.body, confirmInProgress: true \}, success\)/);
  assert.match(readFileSync("lib/pms-i18n.ts", "utf8"), /"folio\.confirmInProgress": "Υπάρχει πληρωμή σε εξέλιξη \(\{what\}\)\. Αν την καταχωρίσετε, μπορεί να προκύψει διπλή πληρωμή — θα ειδοποιηθείτε για επιστροφή\."/);
});

test("MED3b: PMS card charge: the guest's balance page can be overridden with confirmation; a card charge in flight cannot", async () => {
  const t = await setup();
  const b = await t.booking({ card: true });
  const l = await t.link(b.id, { session: "cs_sepa2" });
  await t.tx((c) => webhook.holdBalanceCheckout(c, o, { id: "cs_sepa2", metadata: { owner_id: o, balance_link_id: String(l) } }));
  const intents = fakeIntents({}, t.state);
  await assert.rejects(cardCharge.chargeSavedCard(t.tx, intents, chargeInput(b.id)), /CONFIRM_PAYMENT_IN_PROGRESS:20000/);
  assert.equal(intents.calls.created, 0);
  assert.equal((await cardCharge.chargeSavedCard(t.tx, intents, { ...chargeInput(b.id), confirmInProgress: true })).status, "succeeded");
  assert.equal(intents.calls.created, 1);
  // processing card charge: no override
  const p = await t.booking({ card: true });
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pi_proc_b','payment','processing',20000,$3)`, [o, p.id, Date.now()]);
  const proc = fakeIntents({ retrieve: () => ({ id: "pi_proc_b", status: "processing" }) }, t.state);
  await assert.rejects(cardCharge.chargeSavedCard(t.tx, proc, { ...chargeInput(p.id), confirmInProgress: true }), /PAYMENT_PROCESSING/);
  assert.equal(proc.calls.created, 0);
  // wiring: route passes the confirmation, the panel asks
  const route = readFileSync("app/api/pms/reservations/[id]/stripe/route.ts", "utf8");
  assert.match(route, /confirmInProgress: x\.confirmInProgress === true/);
  assert.match(route, /m\.startsWith\("CONFIRM_PAYMENT_IN_PROGRESS:"\)/);
  const panel = readFileSync("app/pms/reservations/[id]/stripe-panel.tsx", "utf8");
  assert.match(panel, /code === "CONFIRM_PAYMENT_IN_PROGRESS"/);
  assert.match(panel, /act\(\{ \.\.\.body, confirmInProgress: true \}, null\)/);
});

test("MED3c: the balance page offers the same methods as the booking checkout (cards only when the hotel chose cards only)", async () => {
  const t = await setup();
  const hash = createHash("sha256").update("tok-c").digest("hex");
  const b = await t.booking();
  await t.link(b.id, { status: "active", session: null, hash });
  const s = fakeSessions(null);
  await balancePayment.startBalanceCheckout(t.tx, s, { ownerId: o, origin: "https://booking.test", token: "tok-c", tokenHash: hash, cardOnly: true });
  assert.deepEqual([...s.calls.created[0].params.payment_method_types], ["card"]);
  const b2 = await t.booking();
  const hash2 = createHash("sha256").update("tok-c2").digest("hex");
  await t.link(b2.id, { status: "active", session: null, hash: hash2 });
  const s2 = fakeSessions(null);
  await balancePayment.startBalanceCheckout(t.tx, s2, { ownerId: o, origin: "https://booking.test", token: "tok-c2", tokenHash: hash2 });
  assert.equal(s2.calls.created[0].params.payment_method_types, undefined, "automatic methods: Stripe's dashboard choice");
  assert.match(readFileSync("app/api/public/pay-balance/route.ts", "utf8"), /cardOnly:!credentials\.options\.automaticMethods/);
});

// ---------------- Review 4 ----------------

/** A PMS charge that Stripe made while its answer never reached the PMS (timeout after the charge, or the save failed). */
async function lostPmsCharge(t: Awaited<ReturnType<typeof setup>>, bookingId: number, amountCents = 20000) {
  const intents = fakeIntents({}, t.state);
  let calls = 0;
  const flaky = async (fn: (c: Q) => Promise<any>) => { if (++calls === 2) throw Error("DB_DOWN"); return t.tx(fn); };
  await assert.rejects(cardCharge.chargeSavedCard(flaky, intents, chargeInput(bookingId, amountCents)), /DB_DOWN/);
  const op = await t.row(`SELECT id,provider_reference,status,created_at FROM payment_transactions WHERE booking_id=$1 ORDER BY id DESC LIMIT 1`, [bookingId]);
  assert.equal(op.status, "pending");
  assert.equal(intents.calls.created, 1, "Stripe took the charge");
  return { intents, op, made: { id: "pi_1", status: "succeeded", amount_received: amountCents, created: Math.floor(Number(op.created_at) / 1000), metadata: { kind: "pms_charge", pms_operation: String(op.provider_reference) } } };
}

test("R4-MED: a PMS charge Stripe took but never recorded (no staff retry) stays «in progress» past 24 h; the run finds it and records it like the PMS; never charged again", async () => {
  const t = await setup();
  const b = await t.booking({ card: true });
  const { op, made } = await lostPmsCharge(t, b.id);
  const later = Number(op.created_at) + 25 * 3_600_000;
  assert.equal(await progress.paymentInProgress(t.pool, o, b.id, later), true, "not released after 24 h");
  assert.equal(await t.tx((c) => collection.cancelVerdict(c, o, b.id, later)), "skip");
  const auto = fakeAutoStripe(t.state, { list: () => [made] });
  assert.equal((await t.tx((c) => collection.beginAutoCharge(c, o, b.id, { now: later }))).kind, "skip", "the run does not charge again");
  // the run looks the pending PMS operation up (list by customer, metadata.pms_operation) and records it
  const rows = await collection.pendingCardOperations(t.pool, o);
  assert.deepEqual(rows.map((r: any) => r.provider_reference), [op.provider_reference]);
  assert.equal((await collection.resolveCardOperation(t.tx, auto, o, rows[0], later)).kind, "succeeded");
  assert.equal(auto.calls.created, 0);
  assert.equal((await t.row(`SELECT status,provider_reference FROM payment_transactions WHERE id=$1`, [op.id])).status, "succeeded");
  const after = await t.bookingRow(b.id);
  assert.equal(Number(after.balance_cents), 0);
  assert.notEqual(after.folio_initialized_at, null, "folio set up as the PMS does (ensureFolio)");
  assert.deepEqual(await t.folioPayments(b.id), [[-20000, null], [-20000, "pi_1"]], "payment at booking (ensureFolio) + the card charge");
  assert.ok((await t.notes()).some((n) => n.startsWith("Καταγράφηκε η χρέωση κάρτας από το PMS €200.00")));
  assert.equal(await progress.paymentInProgress(t.pool, o, b.id, later), false);
  assert.deepEqual(await collection.pendingCardOperations(t.pool, o), []);
  // the same booking recorded by the PMS itself (staff pressed again) ends identical: nights, lines, total, balance
  const p = await t.booking({ card: true });
  await cardCharge.chargeSavedCard(t.tx, fakeIntents({ create: (x) => ({ id: "pi_p", status: "succeeded", amount_received: x.amount }) }, t.state), chargeInput(p.id));
  const shape = async (id: number) => ({
    nights: (await t.pool.query(`SELECT stay_date,amount_cents,original_cents,payer FROM booking_nightly_rates WHERE booking_id=$1 ORDER BY stay_date`, [id])).rows,
    lines: (await t.pool.query(`SELECT entry_type,category,description,amount_cents,payer,payment_method FROM folio_entries WHERE booking_id=$1 ORDER BY id`, [id])).rows,
    totals: (await t.pool.query(`SELECT total_cents,balance_cents,balance_deadline_at FROM bookings WHERE id=$1`, [id])).rows,
  });
  assert.deepEqual(await shape(b.id), await shape(p.id));
});

test("R4-MED: the run's PMS recording flags an overpayment (paid in cash meanwhile) and closes a declined one without a payment link", async () => {
  const t = await setup();
  const b = await t.booking({ card: true });
  const { op, made } = await lostPmsCharge(t, b.id);
  await cashPayment(t, b.id, 20000); // staff took cash after the warning
  const [row] = await collection.pendingCardOperations(t.pool, o);
  assert.equal((await collection.resolveCardOperation(t.tx, fakeAutoStripe(t.state, { list: () => [made] }), o, row, Number(op.created_at) + 3_600_000)).kind, "succeeded");
  assert.ok((await t.notes()).some((n) => n.startsWith("ΕΛΕΓΞΤΕ: χρέωση κάρτας €200.00") && n.includes("υπερπληρωμή €200.00")));
  // Stripe declined it: closed (failed), staff told, no payment link / deadline (staff were charging by hand)
  const d = await t.booking({ card: true });
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pmsop_decl','payment','pending',20000,$3)`, [o, d.id, Date.now() - 3_600_000]);
  const [drow] = await collection.pendingCardOperations(t.pool, o);
  const r = await collection.resolveCardOperation(t.tx, fakeAutoStripe(t.state, { list: () => [{ id: "pi_d", status: "requires_payment_method", last_payment_error: { decline_code: "insufficient_funds" }, metadata: { pms_operation: "pmsop_decl" } }] }), o, drow);
  assert.equal(r.kind, "closed");
  assert.equal((await t.row(`SELECT status FROM payment_transactions WHERE provider_reference='pmsop_decl'`, [])).status, "failed");
  assert.equal(Number((await t.row(`SELECT count(*)::int n FROM balance_payment_links WHERE booking_id=$1`, [d.id])).n), 0);
  assert.ok((await t.notes()).some((n) => n.startsWith("Η χρέωση κάρτας από το PMS €200.00") && n.includes("insufficient_funds")));
  const run = readFileSync("scripts/run-balance-collection.mjs", "utf8");
  assert.match(run, /const open = \[\.\.\.\(await pendingCardOperations\(pool, owner\)\), \.\.\.\(await unknownCardOperations\(pool, owner\)\)\];\s*for \(const row of open\)/);
  assert.match(run, /if \(r\.kind === "failed"\) await requestPayment/, "only a failed automatic charge sends the link");
});

test("R4-MED/R5/R6: nothing blocks forever — a pending PMS charge Stripe provably never saw is abandoned by the run only after PMS_ABANDON_AFTER_MS (60 min; the PMS replays blindly only < 10 min); one that cannot be looked up becomes unknown at 23 h (notice + blocking attempt)", async () => {
  const t = await setup();
  const a = await t.booking({ card: true });
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pmsop_never','payment','pending',20000,$3)`, [o, a.id, Date.now()]);
  let [row] = await collection.pendingCardOperations(t.pool, o);
  const empty = fakeAutoStripe(t.state, { list: () => [] });
  assert.equal(collection.PMS_ABANDON_AFTER_MS, 60 * 60_000);
  assert.ok(collection.PMS_ABANDON_AFTER_MS > cardCharge.LOOKUP_TRUSTED_AFTER_MS * 5, "far beyond the PMS's blind-replay window");
  assert.equal((await collection.resolveCardOperation(t.tx, empty, o, row, Number(row.created_at) + 60_000)).kind, "pending", "too recent to trust «not found»");
  assert.equal((await collection.resolveCardOperation(t.tx, empty, o, row, Number(row.created_at) + 11 * 60_000)).kind, "pending", "race safety: a PMS replay may still be on its way");
  assert.equal((await collection.resolveCardOperation(t.tx, empty, o, row, Number(row.created_at) + 59 * 60_000)).kind, "pending");
  assert.equal(await progress.paymentInProgress(t.pool, o, a.id), true);
  assert.equal((await collection.resolveCardOperation(t.tx, empty, o, row, Number(row.created_at) + 61 * 60_000)).kind, "abandoned", "provably absent and old: closed, collection not blocked");
  assert.equal(await progress.paymentInProgress(t.pool, o, a.id), false);
  assert.deepEqual((await t.pool.query(`SELECT status FROM balance_collection_attempts WHERE booking_id=$1`, [a.id])).rows, [], "no blocking `unknown` attempt");
  // provably absent at 23 h (no run in between): abandoned too, never `unknown`
  const late = await t.booking({ card: true });
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pmsop_late23','payment','pending',20000,$3)`, [o, late.id, Date.now()]);
  [row] = (await collection.pendingCardOperations(t.pool, o)).filter((r: any) => r.provider_reference === "pmsop_late23");
  assert.equal((await collection.resolveCardOperation(t.tx, empty, o, row, Number(row.created_at) + 23.5 * 3_600_000)).kind, "abandoned");
  assert.equal(attemptAllowed((await t.pool.query(`SELECT status,created_at FROM balance_collection_attempts WHERE booking_id=$1 ORDER BY created_at DESC`, [late.id])).rows as any[], Date.now()), true);
  const u = await t.booking({ card: true });
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pmsop_dark','payment','pending',20000,$3)`, [o, u.id, Date.now()]);
  [row] = await collection.pendingCardOperations(t.pool, o);
  const down = fakeAutoStripe(t.state, { list: () => null });
  assert.equal((await collection.resolveCardOperation(t.tx, down, o, row, Number(row.created_at) + 22 * 3_600_000)).kind, "pending");
  assert.equal(await progress.paymentInProgress(t.pool, o, u.id), true);
  assert.equal((await collection.resolveCardOperation(t.tx, down, o, row, Number(row.created_at) + 23.5 * 3_600_000)).kind, "unknown");
  assert.equal(await progress.paymentInProgress(t.pool, o, u.id), false, "resolved: no longer in progress");
  assert.ok((await t.notes()).some((n) => n.startsWith(`ΕΛΕΓΞΤΕ στο Stripe τη χρέωση κάρτας από το PMS €200.00 · ${u.reference}`)));
  assert.deepEqual((await t.pool.query(`SELECT status FROM balance_collection_attempts WHERE booking_id=$1`, [u.id])).rows.map((x) => x.status), ["unknown"]);
  // staff can still act: the PMS charges (a new operation) — after confirming the unknown charge warning (R9 N1)
  const pms = fakeIntents({}, t.state);
  await assert.rejects(cardCharge.chargeSavedCard(t.tx, pms, chargeInput(u.id)), /CONFIRM_UNKNOWN_CHARGE:20000/);
  assert.equal((await cardCharge.chargeSavedCard(t.tx, pms, { ...chargeInput(u.id), confirmUnknown: true })).status, "succeeded");
  assert.equal(pms.calls.created, 1);
});

test("R4-MED: the PMS looks a stale (> 23 h) operation up before calling it unknown: found → recorded, never made → closed and charged anew", async () => {
  const t = await setup();
  const b = await t.booking({ card: true });
  const { op, made } = await lostPmsCharge(t, b.id);
  const later = { ...chargeInput(b.id), now: Number(op.created_at) + 24 * 3_600_000 };
  const found = fakeIntents({ list: () => [made] }, t.state);
  await assert.rejects(cardCharge.chargeSavedCard(t.tx, found, later), /PREVIOUS_PAYMENT_SETTLED/);
  assert.equal(found.calls.created, 0, "not charged again");
  assert.equal(Number((await t.bookingRow(b.id)).balance_cents), 0);
  assert.equal((await t.row(`SELECT status FROM payment_transactions WHERE id=$1`, [op.id])).status, "succeeded");
  // provably never made at Stripe: closed as abandoned, and the press charges with a new operation (new key)
  const n = await t.booking({ card: true });
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pmsop_gone','payment','pending',20000,$3)`, [o, n.id, Date.now() - 24 * 3_600_000]);
  const fresh = fakeIntents({ list: () => [], create: (x) => ({ id: "pi_new", status: "succeeded", amount_received: x.amount }) }, t.state);
  assert.equal((await cardCharge.chargeSavedCard(t.tx, fresh, chargeInput(n.id))).status, "succeeded");
  assert.equal((await t.row(`SELECT status FROM payment_transactions WHERE provider_reference='pmsop_gone'`, [])).status, "abandoned");
  assert.notEqual(fresh.calls.keys[0], "corali-pmsop_gone");
  assert.equal(Number((await t.bookingRow(n.id)).balance_cents), 0);
});

test("R4-MED: a replay that meets an operation closed meanwhile (abandoned) never loses Stripe's charge", async () => {
  const t = await setup();
  const b = await t.booking({ card: true });
  // recent (blind replay of the same key); closed while the replay is on its way to Stripe
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pmsop_race','payment','pending',20000,$3)`, [o, b.id, Date.now() - 60_000]);
  let calls = 0;
  const racy = async (fn: (c: Q) => Promise<any>) => {
    const r = await t.tx(fn);
    if (++calls === 1) await t.pool.query(`UPDATE payment_transactions SET status='abandoned' WHERE provider_reference='pmsop_race'`);
    return r;
  };
  const intents = fakeIntents({}, t.state);
  assert.equal((await cardCharge.chargeSavedCard(racy, intents, chargeInput(b.id))).status, "succeeded");
  assert.deepEqual(intents.calls.keys, ["corali-pmsop_race"], "the replay of the same operation");
  assert.equal(Number((await t.bookingRow(b.id)).balance_cents), 0, "Stripe's charge is recorded");
  assert.equal((await t.row(`SELECT status FROM payment_transactions WHERE provider_reference='pi_1'`, [])).status, "succeeded");
});

// ---------------- Review 5 ----------------

test("R5: the hourly run never abandons a pending PMS charge (> 10 min, not found): it keeps blocking the automatic charge, so a staff replay can never add a second charge", async () => {
  const t = await setup();
  const b = await t.booking({ card: true });
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pmsop_slow','payment','pending',20000,$3)`, [o, b.id, Date.now() - 15 * 60_000]);
  const [row] = await collection.pendingCardOperations(t.pool, o);
  const auto = fakeAutoStripe(t.state, { list: () => [] });
  assert.equal((await collection.resolveCardOperation(t.tx, auto, o, row)).kind, "pending");
  assert.equal((await t.row(`SELECT status FROM payment_transactions WHERE provider_reference='pmsop_slow'`, [])).status, "pending");
  assert.equal(await progress.paymentInProgress(t.pool, o, b.id), true);
  assert.equal((await collection.collectBooking(t.tx, auto, o, b.id)).kind, "skip", "no automatic charge while the PMS charge is open");
  assert.equal(auto.calls.created, 0);
  // found later (the replay reached Stripe): recorded once, never charged by the run
  const made = { id: "pi_slow", status: "succeeded", amount_received: 20000, metadata: { pms_operation: "pmsop_slow" } };
  assert.equal((await collection.resolveCardOperation(t.tx, fakeAutoStripe(t.state, { list: () => [made] }), o, row)).kind, "succeeded");
  assert.equal(Number((await t.bookingRow(b.id)).balance_cents), 0);
  // an automatic operation provably never made is still abandoned (the run owns it; nothing replays it)
  const a = await t.booking({ card: true });
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','autoop_slow','payment','pending',20000,$3)`, [o, a.id, Date.now() - 15 * 60_000]);
  const [arow] = await collection.pendingCardOperations(t.pool, o);
  assert.equal((await collection.resolveCardOperation(t.tx, auto, o, arow)).kind, "abandoned");
});

test("R5: the PMS replays an open same-amount charge blindly only while recent; older than LOOKUP_TRUSTED_AFTER_MS it is looked up first", async () => {
  const t = await setup();
  const old = Date.now() - cardCharge.LOOKUP_TRUSTED_AFTER_MS - 60_000;
  // found at Stripe: recorded, not charged again, no create with the old key
  const f = await t.booking({ card: true });
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pmsop_old','payment','pending',20000,$3)`, [o, f.id, old]);
  const found = fakeIntents({ list: () => [{ id: "pi_old", status: "succeeded", amount_received: 20000, metadata: { pms_operation: "pmsop_old" } }] }, t.state);
  await assert.rejects(cardCharge.chargeSavedCard(t.tx, found, chargeInput(f.id)), /PREVIOUS_PAYMENT_SETTLED/);
  assert.deepEqual(found.calls.keys, [], "no blind replay");
  assert.equal(found.calls.listed.length, 1);
  assert.equal(Number((await t.bookingRow(f.id)).balance_cents), 0);
  // provably never made: closed as abandoned, the press charges with a new operation (new key)
  const n = await t.booking({ card: true });
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pmsop_none','payment','pending',20000,$3)`, [o, n.id, old]);
  const none = fakeIntents({ list: () => [] }, t.state);
  assert.equal((await cardCharge.chargeSavedCard(t.tx, none, chargeInput(n.id))).status, "succeeded");
  assert.equal((await t.row(`SELECT status FROM payment_transactions WHERE provider_reference='pmsop_none'`, [])).status, "abandoned");
  assert.equal(none.calls.keys.length, 1);
  assert.notEqual(none.calls.keys[0], "corali-pmsop_none");
  // Stripe cannot tell: neither replayed nor dropped
  const d = await t.booking({ card: true });
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pmsop_dark5','payment','pending',20000,$3)`, [o, d.id, old]);
  const dark = fakeIntents({ list: () => null }, t.state);
  await assert.rejects(cardCharge.chargeSavedCard(t.tx, dark, chargeInput(d.id)), /PAYMENT_PROCESSING/);
  assert.deepEqual(dark.calls.keys, []);
  assert.equal((await t.row(`SELECT status FROM payment_transactions WHERE provider_reference='pmsop_dark5'`, [])).status, "pending");
});

test("R5: automatic cancellation waits for staff when a card charge has an unknown result (it may have gone through); one notice; «keep» clears it", async () => {
  const t = await setup();
  const deadline = Date.now() - 60_000;
  for (const ref of ["pmsop_unk", "autoop_unk"]) {
    const b = await t.booking({ deadline });
    await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe',$3,'payment','unknown',20000,$4)`, [o, b.id, ref, Date.now() - 24 * 3_600_000]);
    assert.equal(await progress.paymentInProgress(t.pool, o, b.id), false, "an unknown result is not «in progress»");
    assert.equal(await t.tx((c) => collection.cancelVerdict(c, o, b.id)), "skip", `${ref}: staff decide`);
    assert.equal(await t.tx((c) => collection.cancelVerdict(c, o, b.id)), "skip");
    const notices = (await t.notes()).filter((n) => n.includes(`${b.reference} · η αυτόματη ακύρωση`));
    assert.equal(notices.length, 1, "told once per deadline");
    assert.ok(notices[0].startsWith(progress.UNKNOWN_CHARGE_NOTICE.el), notices[0]);
    // staff press «keep» (clear_deadline, the existing action): no deadline, never cancelled
    await t.pool.query(`UPDATE bookings SET balance_deadline_at=NULL WHERE id=$1`, [b.id]);
    assert.equal(await t.tx((c) => collection.cancelVerdict(c, o, b.id)), "skip");
  }
  // a failed / abandoned card charge does not hold the cancellation
  const f = await t.booking({ deadline });
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pmsop_f','payment','failed',20000,$3),($1,$2,'stripe','pmsop_ab','payment','abandoned',20000,$3)`, [o, f.id, Date.now()]);
  assert.equal(await t.tx((c) => collection.cancelVerdict(c, o, f.id)), "cancel");
  assert.match(readFileSync("app/api/pms/reservations/[id]/stripe/route.ts", "utf8"), /action === "clear_deadline"/, "the «keep» action exists");
});

test("R5 ledger: a payment always lowers the balance — a stay without nights, by the PMS card charge (TS) and by the run (JS), identically", async () => {
  const t = await setup();
  const zero = async () => {
    const r = await t.pool.query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,total_cents,balance_cents,created_at,balance_deadline_at,payment_provider,payment_customer_ref,payment_method_ref) VALUES($1,'Z-'||floor(random()*1e6)::text,'Day use','2027-07-10','2027-07-10','confirmed',30000,20000,$2,$3,'stripe','cus_1','pm_1') RETURNING id`, [o, Date.now(), Date.now() + 3_600_000]);
    return Number(r.rows[0].id);
  };
  const ts = await zero(), js = await zero();
  await cardCharge.chargeSavedCard(t.tx, fakeIntents({ create: (x) => ({ id: "pi_zero_ts", status: "succeeded", amount_received: x.amount }) }, t.state), chargeInput(ts, 15000));
  await t.tx((c) => collection.recordCardPayment(c, o, js, "pi_zero_js", 15000, { description: "Stripe card charge (PMS)", actor: "7" }));
  const after = async (id: number) => { const b = await t.bookingRow(id); return { total: Number(b.total_cents), balance: Number(b.balance_cents), deadline: b.balance_deadline_at === null ? null : "set" }; };
  assert.deepEqual(await after(ts), { total: 30000, balance: 5000, deadline: "set" }, "TS: lowered by the payment");
  assert.deepEqual(await after(js), await after(ts), "JS = TS");
  // the rest paid: the balance reaches zero and the deadline ends, on both sides
  await cardCharge.chargeSavedCard(t.tx, fakeIntents({ create: (x) => ({ id: "pi_zero_ts2", status: "succeeded", amount_received: x.amount }) }, t.state), chargeInput(ts, 5000));
  await t.tx((c) => collection.recordCardPayment(c, o, js, "pi_zero_js2", 5000, { description: "Stripe card charge (PMS)", actor: "7" }));
  assert.deepEqual(await after(ts), { total: 30000, balance: 0, deadline: null });
  assert.deepEqual(await after(js), await after(ts));
  // a duplicate of the same PaymentIntent changes nothing
  await t.tx((c) => collection.recordCardPayment(c, o, js, "pi_zero_js2", 5000, { description: "Stripe card charge (PMS)", actor: "7" }));
  assert.equal(Number((await t.bookingRow(js)).balance_cents), 0);
});

/** Stripe's list by customer: `created` ≥ gte, newest first, pages of `per` (starting_after = last id of the previous page). */
function pagedList(all: any[], per = 2) {
  return (gte: number, after?: string) => {
    const rows = all.filter((x) => x.created >= gte).sort((x, y) => y.created - x.created);
    const start = after ? rows.findIndex((x) => x.id === after) + 1 : 0;
    const data = rows.slice(start, start + per);
    return { data, has_more: start + per < rows.length };
  };
}

test("R4-LOW: lookup window allows an hour of clock skew and pages through the list; «never made» only after every page", async () => {
  const t = await setup();
  const createdAt = Date.now();
  // our clock 5 minutes ahead of Stripe's: the PaymentIntent is «older» than the operation row
  const target = { id: "pi_skew", status: "succeeded", amount_received: 20000, created: Math.floor(createdAt / 1000) - 300, metadata: { pms_operation: "autoop_skew" } };
  const others = Array.from({ length: 7 }, (_, i) => ({ id: `pi_o${i}`, status: "succeeded", created: Math.floor(createdAt / 1000) + i, metadata: { pms_operation: `other_${i}` } }));
  const list = pagedList([target, ...others]);
  const seen: any[] = [];
  const stripe = { createIntent: async () => null, listIntents: async (p: { createdGte: number; startingAfter?: string }) => { seen.push(p); return list(p.createdGte, p.startingAfter); } } as any;
  assert.deepEqual((await collection.findOperationByList(stripe, "cus_1", "autoop_skew", createdAt))?.intent?.id, "pi_skew");
  assert.equal(seen[0].createdGte, Math.floor(createdAt / 1000) - 3600);
  assert.deepEqual(seen.map((p) => p.startingAfter ?? null), [null, "pi_o5", "pi_o3", "pi_o1"], "followed has_more to the 4th page");
  // absent after reading every page → provably absent; more pages than the cap → cannot tell (never abandoned)
  assert.deepEqual(await collection.findOperationByList(stripe, "cus_1", "autoop_none", createdAt), { intent: null });
  const many = pagedList(Array.from({ length: 30 }, (_, i) => ({ id: `pi_m${i}`, status: "succeeded", created: Math.floor(createdAt / 1000) + i, metadata: {} })));
  const big = { createIntent: async () => null, listIntents: async (p: any) => many(p.createdGte, p.startingAfter) } as any;
  assert.equal(await collection.findOperationByList(big, "cus_1", "autoop_none", createdAt), null);
  // the PMS lookup: same window and paging (Stripe SDK `created.gte` / `starting_after`)
  const b = await t.booking({ card: true });
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pmsop_skew','payment','pending',15000,$3)`, [o, b.id, createdAt - 3_600_000]);
  const pmsTarget = { ...target, id: "pi_pms_skew", amount_received: 15000, created: Math.floor((createdAt - 3_600_000) / 1000) - 300, metadata: { pms_operation: "pmsop_skew" }, latest_charge: { amount_refunded: 0, refunded: false, disputed: false } };
  const pmsList = pagedList([pmsTarget, ...others.map((x) => ({ ...x, created: x.created - 3600 }))]);
  const params: any[] = [];
  const intents = { ...fakeIntents({}, t.state), list: async (p: any) => { assert.equal(t.state.inTx, false); params.push(p); return pmsList(p.created.gte, p.starting_after); } };
  await assert.rejects(cardCharge.chargeSavedCard(t.tx, intents as any, chargeInput(b.id)), /PREVIOUS_PAYMENT_SETTLED/, "found despite the skew: recorded, not abandoned");
  assert.equal(params[0].created.gte, Math.floor((createdAt - 3_600_000) / 1000) - 3600);
  assert.ok(params.length > 1 && params[1].starting_after, "paged");
  assert.equal((await t.row(`SELECT status FROM payment_transactions WHERE provider_reference='pi_pms_skew'`, [])).status, "succeeded");
  assert.match(readFileSync("scripts/run-balance-collection.mjs", "utf8"), /q\.set\("starting_after", startingAfter\)/);
});

test("R4-NIT: the folio route no longer maps STRIPE_PAYMENT_IN_PROGRESS (nothing on its path throws it)", () => {
  const route = readFileSync("app/api/pms/reservations/[id]/folio/route.ts", "utf8");
  assert.doesNotMatch(route, /STRIPE_PAYMENT_IN_PROGRESS/);
});

// ---------------- Review 4b: every card payment the run records is on the ledger ----------------

/** Nights, folio lines and stored totals of a booking (ids, times, actors and references left out). */
async function ledgerShape(t: Awaited<ReturnType<typeof setup>>, id: number) {
  return {
    nights: (await t.pool.query(`SELECT stay_date,amount_cents,original_cents,payer FROM booking_nightly_rates WHERE booking_id=$1 ORDER BY stay_date`, [id])).rows,
    lines: (await t.pool.query(`SELECT entry_type,category,description,amount_cents,payer,payment_method FROM folio_entries WHERE booking_id=$1 ORDER BY id`, [id])).rows,
    totals: (await t.pool.query(`SELECT total_cents,balance_cents,balance_deadline_at FROM bookings WHERE id=$1`, [id])).rows,
  };
}
/** The stored balance is the folio's balance, and each PaymentIntent has exactly one payment line. */
async function assertLedgerConsistent(t: Awaited<ReturnType<typeof setup>>, id: number) {
  const b = await t.bookingRow(id);
  assert.notEqual(b.folio_initialized_at, null, "folio set up");
  const folio = await folioDb.loadFolio(t.pool, o, id);
  assert.equal(Number(b.balance_cents), Math.max(0, folio.summary.balance), "stored balance = folio balance");
  assert.equal(Number(b.total_cents), folio.summary.charges, "stored total = folio charges");
  const refs = (await t.pool.query(`SELECT receipt_reference,count(*)::int n FROM folio_entries WHERE booking_id=$1 AND entry_type='payment' AND receipt_reference IS NOT NULL GROUP BY receipt_reference`, [id])).rows;
  for (const r of refs) assert.equal(r.n, 1, `one line for ${r.receipt_reference}`);
}

test("R4b: a staff charge still processing, completed and recorded by the run: folio line, totals and lines identical to one the PMS records; idempotent", async () => {
  const t = await setup();
  const proc = (id: string) => fakeIntents({ create: (p) => ({ id, status: "processing", amount: p.amount }), retrieve: () => ({ id, status: "succeeded", amount_received: 20000 }) }, t.state);
  // by the run (processing loop: recordCardPayment for a non-automatic PaymentIntent)
  const b = await t.booking({ card: true });
  assert.equal((await cardCharge.chargeSavedCard(t.tx, proc("pi_run"), chargeInput(b.id))).status, "processing");
  const [row] = (await collection.processingPayments(t.pool, o)).filter((r: any) => r.provider_reference === "pi_run");
  const record = () => t.tx((c) => collection.recordCardPayment(c, o, Number(row.booking_id), "pi_run", 20000, { description: "Stripe card charge (PMS)", actor: "stripe" }));
  assert.equal(await record(), true);
  assert.equal(await record(), false, "a second run changes nothing");
  // the same charge completed and recorded by the PMS (staff pressed again)
  const p = await t.booking({ card: true });
  const pms = proc("pi_desk");
  await cardCharge.chargeSavedCard(t.tx, pms, chargeInput(p.id));
  await assert.rejects(cardCharge.chargeSavedCard(t.tx, pms, chargeInput(p.id)), /PREVIOUS_PAYMENT_SETTLED/);
  assert.deepEqual(await ledgerShape(t, b.id), await ledgerShape(t, p.id));
  assert.equal(Number((await t.bookingRow(b.id)).balance_cents), 0);
  assert.deepEqual(await t.folioPayments(b.id), [[-20000, null], [-20000, "pi_run"]]);
  await assertLedgerConsistent(t, b.id);
  assert.match(readFileSync("scripts/balance-collection-db.mjs", "utf8"), /recordCardPayment\(client, owner, row\.booking_id, intent\.id, amount, \{ description: "Stripe card charge \(PMS\)"/);
});

test("R4b: automatic charges (immediate, found pending, completed after processing) are on the ledger: one folio line, balance = folio balance; idempotent", async () => {
  const t = await setup();
  // charged at once
  const a = await t.booking({ card: true });
  assert.equal((await collection.collectBooking(t.tx, fakeAutoStripe(t.state), o, a.id)).kind, "succeeded");
  await assertLedgerConsistent(t, a.id);
  assert.deepEqual(await t.folioPayments(a.id), [[-20000, null], [-20000, "pi_auto_1"]]);
  assert.equal(await t.tx((c) => collection.recordAutoCharge(c, o, a, "pi_auto_1", 20000)), false, "re-run: nothing new");
  assert.equal((await t.folioPayments(a.id)).length, 2);
  // answer lost, found by the next run (own database: the fake numbers its PaymentIntents from 1)
  const t2 = await setup();
  const l = await t2.booking({ card: true });
  const lost = fakeAutoStripe(t2.state, { create: () => "network" });
  assert.equal((await collection.collectBooking(t2.tx, lost, o, l.id)).kind, "pending");
  const [op] = await collection.pendingCardOperations(t2.pool, o);
  assert.equal((await collection.resolveCardOperation(t2.tx, lost, o, op, Number(op.created_at) + 11 * 60_000)).kind, "succeeded");
  await assertLedgerConsistent(t2, l.id);
  assert.deepEqual(await t2.folioPayments(l.id), [[-20000, null], [-20000, "pi_auto_1"]]);
  // processing at the bank, completed on a later run; a booking whose folio is already in use (cash taken earlier)
  const pr = await t.booking({ card: true, balance: 30000 });
  await cashPayment(t, pr.id, 10000);
  await t.tx((c) => collection.recordProcessing(c, o, pr, "pi_bank_b", 20000));
  assert.equal(await t.tx((c) => collection.recordAutoCharge(c, o, pr, "pi_bank_b", 20000)), true);
  assert.equal(await t.tx((c) => collection.recordAutoCharge(c, o, pr, "pi_bank_b", 20000)), false);
  assert.equal(Number((await t.bookingRow(pr.id)).balance_cents), 0);
  await assertLedgerConsistent(t, pr.id);
  // the ledger recompute ends the payment deadline too
  const d = await t.booking({ card: true, deadline: Date.now() + 3_600_000 });
  assert.equal(await t.tx((c) => collection.recordAutoCharge(c, o, d, "pi_dl", 20000)), true);
  assert.equal((await t.bookingRow(d.id)).balance_deadline_at, null);
  await assertLedgerConsistent(t, d.id);
});

// ---------------- Review 6 ----------------

test("R6 MED-2 → R7: cancelVerdict waits for ANY unresolved `unknown` card op, whenever it was made (it can no longer linger silently: the run re-looks it up, staff resolve it)", async () => {
  const t = await setup();
  const now = Date.now();
  const opAt = async (bookingId: number, ref: string, at: number) => t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe',$3,'payment','unknown',20000,$4)`, [o, bookingId, ref, at]);
  const requested = async (bookingId: number, at: number) => t.pool.query(`INSERT INTO balance_collection_attempts(owner_id,booking_id,amount_cents,status,error,created_at) VALUES($1,$2,20000,'payment_requested','card_declined',$3)`, [o, bookingId, at]);
  // unknown op from before the current deadline: still held (R6 let this one through)
  const old = await t.booking({ deadline: now - 60_000 });
  await opAt(old.id, "pmsop_before", now - 5 * 86_400_000);
  await requested(old.id, now - 2 * 86_400_000);
  assert.equal(await t.tx((c) => collection.cancelVerdict(c, o, old.id, now)), "skip");
  const fresh = await t.booking({ deadline: now - 60_000 });
  await requested(fresh.id, now - 2 * 86_400_000);
  await opAt(fresh.id, "pmsop_after", now - 86_400_000);
  assert.equal(await t.tx((c) => collection.cancelVerdict(c, o, fresh.id, now)), "skip");
  // resolved ones (reviewed / abandoned / succeeded) no longer hold it
  await t.pool.query(`UPDATE payment_transactions SET status='reviewed' WHERE booking_id=$1`, [old.id]);
  assert.equal(await t.tx((c) => collection.cancelVerdict(c, o, old.id, now)), "cancel");
});

test("R6 NIT: the «cancellation on hold» notice is deduplicated on a stable key (one per deadline), not on its wording", async () => {
  const t = await setup();
  const now = Date.now();
  const b = await t.booking({ deadline: now - 60_000 });
  await t.pool.query(`INSERT INTO balance_collection_attempts(owner_id,booking_id,amount_cents,status,error,created_at) VALUES($1,$2,20000,'payment_requested','x',$3)`, [o, b.id, now - 86_400_000]);
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pmsop_n1','payment','unknown',20000,$3)`, [o, b.id, now - 3_600_000]);
  assert.equal(await t.tx((c) => collection.cancelVerdict(c, o, b.id, now)), "skip");
  // a second unknown op with another amount: still one notice for this deadline
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pmsop_n2','payment','unknown',7000,$3)`, [o, b.id, now - 60_000]);
  assert.equal(await t.tx((c) => collection.cancelVerdict(c, o, b.id, now)), "skip");
  assert.equal((await t.notes()).filter((n) => n.startsWith(progress.UNKNOWN_CHARGE_NOTICE.el) && n.includes("η αυτόματη ακύρωση")).length, 1);
});

// ---------------- Review 7: an `unknown` card charge is never resolved silently ----------------

const unknownCharge = moduleFromSource("lib/unknown-card-charge.ts", { "@/lib/booking-fulfillment": fulfillment, "@/lib/pms-card-charge": cardCharge, "@/lib/pms-notifications": notifications, ...progressDep });
async function unknownOp(t: Awaited<ReturnType<typeof setup>>, bookingId: number, ref: string, x: { amount?: number; at?: number } = {}) {
  const at = x.at ?? Date.now() - 24 * 3_600_000;
  const r = await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe',$3,'payment','unknown',$4,$5) RETURNING id`, [o, bookingId, ref, x.amount ?? 20000, at]);
  await t.pool.query(`INSERT INTO balance_collection_attempts(owner_id,booking_id,amount_cents,status,provider_reference,created_at) VALUES($1,$2,$3,'unknown',$4,$5)`, [o, bookingId, x.amount ?? 20000, ref, at + 23 * 3_600_000]);
  return Number(r.rows[0].id);
}
const opStatus = async (t: Awaited<ReturnType<typeof setup>>, id: number) => String((await t.row(`SELECT status FROM payment_transactions WHERE id=$1`, [id])).status);
const piLines = async (t: Awaited<ReturnType<typeof setup>>, bookingId: number) => (await t.folioPayments(bookingId)).filter(([, ref]) => ref !== null);
const attemptStatuses = async (t: Awaited<ReturnType<typeof setup>>, bookingId: number) => (await t.pool.query(`SELECT status FROM balance_collection_attempts WHERE booking_id=$1 ORDER BY id`, [bookingId])).rows.map((r) => r.status);
/** Stripe for staff resolution: list = the customer's PaymentIntents (null = unreachable), retrieve by id. */
function staffIntents(state: { inTx: boolean }, pis: any[] | null) {
  const calls = { listed: 0, retrieved: 0 };
  return {
    calls,
    list: async () => { assert.equal(state.inTx, false); calls.listed++; if (pis === null) throw Error("Stripe unreachable"); return { data: pis, has_more: false }; },
    retrieve: async (id: string) => { assert.equal(state.inTx, false); calls.retrieved++; const pi = (pis ?? []).find((x) => x.id === id); if (!pi) throw Object.assign(Error("No such payment_intent"), { code: "resource_missing" }); return { currency: "eur", latest_charge: okCharge, created: Math.floor(Date.now() / 1000), ...pi }; },
  };
}

test("R7 HIGH: «Keep the booking» does NOT resolve an unknown card op — the hourly run never charges the card again (no double charge)", async () => {
  const t = await setup();
  const b = await t.booking({ card: true, deadline: Date.now() - 1 });
  const op = await unknownOp(t, b.id, "pmsop_keep");
  assert.equal(await t.tx((c) => unknownCharge.keepBooking(c, o, b.id)), 1);
  assert.equal((await t.bookingRow(b.id)).balance_deadline_at, null, "deadline removed");
  assert.equal(await opStatus(t, op), "unknown", "the unknown op stays for staff");
  assert.deepEqual(await attemptStatuses(t, b.id), ["unknown"]);
  const stripe = fakeAutoStripe(t.state);
  assert.deepEqual(await collection.collectBooking(t.tx, stripe, o, b.id, { now: Date.now() + 3 * 86_400_000 }), { kind: "skip", reason: "unknown" });
  assert.equal(stripe.calls.created, 0, "no automatic charge");
  const route = readFileSync("app/api/pms/reservations/[id]/stripe/route.ts", "utf8");
  assert.doesNotMatch(route, /reviewUnknownOperations/);
  assert.match(route, /keepBooking\(c, u\.ownerId, id\)/);
});

test("R7 MED-1: a balance paid to zero (folio or the run's ledger) does NOT resolve an unknown card op; a later balance is not charged automatically", async () => {
  const t = await setup();
  const ts = await t.booking({ card: true });
  const op = await unknownOp(t, ts.id, "pmsop_ts0");
  await cashPayment(t, ts.id, 20000);
  assert.equal(Number((await t.bookingRow(ts.id)).balance_cents), 0);
  assert.equal(await opStatus(t, op), "unknown");
  const js = await t.booking({ card: true });
  const op2 = await unknownOp(t, js.id, "pmsop_js0");
  await t.tx((c) => collection.recordCardPayment(c, o, js.id, "pi_r7_js", 20000, { description: "Stripe card charge (PMS)", actor: "7" }));
  assert.equal(await opStatus(t, op2), "unknown");
  assert.deepEqual(await attemptStatuses(t, js.id), ["unknown"]);
  // a new charge later: still never charged automatically
  await t.tx(async (c) => { await c.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,category,description,amount_cents,payer,actor_id,created_at) VALUES($1,$2,'charge','other','Minibar',5000,'guest','1',$3)`, [o, ts.id, Date.now()]); await folioDb.recalcBooking(c, o, ts.id); });
  assert.equal(Number((await t.bookingRow(ts.id)).balance_cents), 5000);
  const stripe = fakeAutoStripe(t.state);
  assert.equal((await collection.collectBooking(t.tx, stripe, o, ts.id)).kind, "skip");
  assert.equal(stripe.calls.created, 0);
  for (const f of ["lib/folio-db.ts", "scripts/balance-collection-db.mjs"]) assert.doesNotMatch(readFileSync(f, "utf8"), /status='reviewed'/, `${f} never reviews`);
});

test("R7 HIGH: the hourly run re-looks up unknown ops — found → recorded once (repeat runs add no line), attempt closed", async () => {
  const t = await setup();
  for (const ref of ["pmsop_found", "autoop_found"]) {
    const b = await t.booking({ card: true });
    const op = await unknownOp(t, b.id, ref);
    const pi = { id: `pi_${ref}`, status: "succeeded", amount: 20000, amount_received: 20000, metadata: { pms_operation: ref, ...(ref.startsWith("autoop") ? { kind: "balance_auto" } : {}) } };
    const stripe = fakeAutoStripe(t.state, { list: () => [pi] });
    const rows = (await collection.unknownCardOperations(t.pool, o)).filter((r: any) => r.provider_reference === ref);
    assert.equal(rows.length, 1);
    assert.equal((await collection.resolveCardOperation(t.tx, stripe, o, rows[0])).kind, "succeeded");
    assert.deepEqual(await piLines(t, b.id), [[-20000, pi.id]]);
    assert.equal(await opStatus(t, op), "succeeded");
    assert.ok(!(await attemptStatuses(t, b.id)).includes("unknown"), "attempt closed");
    // the next run: nothing unknown any more; replaying the old row is a no-op
    assert.equal((await collection.unknownCardOperations(t.pool, o)).filter((r: any) => r.provider_reference === ref).length, 0);
    assert.equal((await collection.resolveCardOperation(t.tx, stripe, o, rows[0])).kind, "settled");
    assert.deepEqual(await piLines(t, b.id), [[-20000, pi.id]], "one line");
    assert.equal(Number((await t.bookingRow(b.id)).balance_cents), 0);
    await assertLedgerConsistent(t, b.id);
  }
  assert.match(readFileSync("scripts/run-balance-collection.mjs", "utf8"), /unknownCardOperations\(pool, owner\)/, "the run looks unknown ops up every hour");
});

test("R7 HIGH: unknown op provably absent at Stripe → closed (abandoned, attempt reviewed) only after 60 min and every page read; Stripe unable to tell → stays unknown", async () => {
  const t = await setup();
  const empty = fakeAutoStripe(t.state, { list: () => [] });
  const young = await t.booking({ card: true });
  const yop = await unknownOp(t, young.id, "pmsop_young", { at: Date.now() - 30 * 60_000 });
  let [row] = (await collection.unknownCardOperations(t.pool, o)).filter((r: any) => r.provider_reference === "pmsop_young");
  assert.equal((await collection.resolveCardOperation(t.tx, empty, o, row)).kind, "unknown", "< 60 min: stays");
  assert.equal(await opStatus(t, yop), "unknown");
  const old = await t.booking({ card: true });
  const oop = await unknownOp(t, old.id, "autoop_old");
  [row] = (await collection.unknownCardOperations(t.pool, o)).filter((r: any) => r.provider_reference === "autoop_old");
  assert.equal((await collection.resolveCardOperation(t.tx, fakeAutoStripe(t.state, { list: () => null }), o, row)).kind, "unknown", "Stripe unreachable");
  const paged: any = { createIntent: async () => null, listIntents: async () => ({ data: [{ id: "pi_other", metadata: {} }], has_more: true }) };
  assert.equal((await collection.resolveCardOperation(t.tx, paged, o, row)).kind, "unknown", "too many pages: cannot tell");
  assert.equal((await collection.resolveCardOperation(t.tx, empty, o, row)).kind, "abandoned");
  assert.equal(await opStatus(t, oop), "abandoned");
  assert.deepEqual(await attemptStatuses(t, old.id), ["reviewed"]);
  assert.equal(attemptAllowed((await t.pool.query(`SELECT status,created_at FROM balance_collection_attempts WHERE booking_id=$1`, [old.id])).rows as any[], Date.now() + 25 * 3_600_000), true, "collection goes on");
  // no saved customer: never closed automatically
  const nocard = await t.booking({});
  await unknownOp(t, nocard.id, "pmsop_nocus");
  [row] = (await collection.unknownCardOperations(t.pool, o)).filter((r: any) => r.provider_reference === "pmsop_nocus");
  assert.equal((await collection.resolveCardOperation(t.tx, empty, o, row)).kind, "unknown");
});

test("R7: while an unknown op is unresolved — no openPaymentRequest (staff told once), no cancellation", async () => {
  const t = await setup();
  const b = await t.booking({ card: true });
  const op = await unknownOp(t, b.id, "autoop_nolink");
  const open = () => t.tx((c) => collection.openPaymentRequest(c, o, { ...b, channel: "direct" }, 20000, "card_declined", { tokenHash: `h_${Math.random()}`, tokenSealed: "sealed", deadline: Date.now() + 1000 }));
  assert.equal(await open(), null);
  assert.equal(await open(), null);
  assert.equal((await t.bookingRow(b.id)).balance_deadline_at, null, "no deadline");
  assert.equal(Number((await t.row(`SELECT count(*)::int AS n FROM balance_payment_links WHERE booking_id=$1`, [b.id])).n), 0, "no link");
  assert.equal((await t.notes()).filter((n) => n.startsWith(progress.UNKNOWN_CHARGE_NOTICE.el)).length, 1, "staff told once");
  assert.ok(progress.UNKNOWN_CHARGE_NOTICE.el.includes("Άγνωστη χρέωση κάρτας — ελέγξτε το Stripe και επιλέξτε «Η χρέωση έγινε» ή «Δεν έγινε χρέωση»"));
  // no automatic charge either (no_card path included)
  const nocard = await t.booking({});
  await unknownOp(t, nocard.id, "pmsop_nocard");
  assert.equal((await collection.collectBooking(t.tx, fakeAutoStripe(t.state), o, nocard.id)).kind, "skip");
  // cancellation waits
  const d = await t.booking({ deadline: Date.now() - 1 });
  await unknownOp(t, d.id, "pmsop_cancel", { at: Date.now() - 30 * 86_400_000 });
  assert.equal(await t.tx((c) => collection.cancelVerdict(c, o, d.id)), "skip");
  // resolved: the request opens normally
  await t.pool.query(`UPDATE payment_transactions SET status='reviewed' WHERE id=$1`, [op]);
  assert.notEqual(await open(), null);
});

test("R7: staff «Η χρέωση έγινε» — verified at Stripe (status, amount, customer, operation, not recorded); recorded once, a double click posts one line", async () => {
  const t = await setup();
  const b = await t.booking({ card: true });
  const op = await unknownOp(t, b.id, "pmsop_staff");
  const pis = [
    { id: "pi_ok", status: "succeeded", amount: 20000, amount_received: 20000, customer: "cus_1", metadata: { pms_operation: "pmsop_staff" } },
    { id: "pi_amount", status: "succeeded", amount: 15000, amount_received: 15000, customer: "cus_1", metadata: {} },
    { id: "pi_customer", status: "succeeded", amount: 20000, amount_received: 20000, customer: "cus_other", metadata: {} },
    { id: "pi_processing", status: "processing", amount: 20000, amount_received: 0, customer: "cus_1", metadata: {} },
    { id: "pi_otherop", status: "succeeded", amount: 20000, amount_received: 20000, customer: { id: "cus_1" }, metadata: { pms_operation: "pmsop_else" } },
  ];
  const intents = staffIntents(t.state, pis);
  const confirm = (pi: string) => unknownCharge.confirmUnknownCharged(t.tx, intents, { ownerId: o, actor: "7", bookingId: b.id, opId: op, paymentIntentId: pi });
  await assert.rejects(confirm("pi_amount"), /PI_AMOUNT_MISMATCH/);
  await assert.rejects(confirm("pi_customer"), /PI_CUSTOMER_MISMATCH/);
  await assert.rejects(confirm("pi_processing"), /PI_NOT_SUCCEEDED/);
  await assert.rejects(confirm("pi_otherop"), /PI_OTHER_OPERATION/);
  await assert.rejects(confirm("pi_missing"), /PI_NOT_FOUND/);
  await assert.rejects(confirm("ch_123"), /INVALID_PAYMENT_ID/);
  assert.deepEqual(await piLines(t, b.id), [], "nothing recorded by a rejected id");
  assert.equal(await opStatus(t, op), "unknown");
  const [r1, r2] = await Promise.all([confirm("pi_ok"), confirm("pi_ok")]);
  assert.deepEqual([r1.already, r2.already].sort(), [false, true]);
  assert.deepEqual((await confirm("pi_ok")).already, true);
  assert.deepEqual(await piLines(t, b.id), [[-20000, "pi_ok"]], "one line");
  assert.equal(await opStatus(t, op), "succeeded");
  assert.deepEqual(await attemptStatuses(t, b.id), ["reviewed"]);
  assert.equal(Number((await t.bookingRow(b.id)).balance_cents), 0);
  await assertLedgerConsistent(t, b.id);
  // a PaymentIntent already on the ledger (another charge) is never recorded twice
  const b2 = await t.booking({ card: true });
  const op2 = await unknownOp(t, b2.id, "pmsop_staff2");
  const dup = staffIntents(t.state, [{ id: "pi_ok", status: "succeeded", amount: 20000, amount_received: 20000, customer: "cus_1", metadata: {} }]);
  await assert.rejects(unknownCharge.confirmUnknownCharged(t.tx, dup, { ownerId: o, actor: "7", bookingId: b2.id, opId: op2, paymentIntentId: "pi_ok" }), /PI_ALREADY_RECORDED/);
  // the run's re-lookup after staff recorded it: nothing more
  const [row] = (await collection.pendingCardOperations(t.pool, o)).concat(await collection.unknownCardOperations(t.pool, o)).filter((r: any) => Number(r.id) === op);
  assert.equal(row, undefined);
});

test("R7: staff «Δεν έγινε χρέωση» — blocked when a fresh lookup finds a matching charge; allowed when none (reviewed, staff id in the notice); typed confirmation when Stripe cannot be asked", async () => {
  const t = await setup();
  const b = await t.booking({ card: true });
  const op = await unknownOp(t, b.id, "pmsop_not");
  const notCharged = (intents: any, confirmText?: string, opId = op, bookingId = b.id) => unknownCharge.confirmUnknownNotCharged(t.tx, intents, { ownerId: o, actor: "9", bookingId, opId, confirmText });
  // matched on the operation
  await assert.rejects(notCharged(staffIntents(t.state, [{ id: "pi_m", status: "succeeded", amount_received: 20000, customer: "cus_1", metadata: { pms_operation: "pmsop_not" } }])), /UNKNOWN_CHARGE_FOUND:pi_m/);
  // an unrecorded succeeded charge of the same amount
  await assert.rejects(notCharged(staffIntents(t.state, [{ id: "pi_same", status: "succeeded", amount_received: 20000, customer: "cus_1", metadata: {} }])), /UNKNOWN_CHARGE_FOUND:pi_same/);
  assert.equal(await opStatus(t, op), "unknown");
  // Stripe unreachable: typed confirmation required
  await assert.rejects(notCharged(staffIntents(t.state, null)), /CONFIRM_NO_CHARGE/);
  await assert.rejects(notCharged(null, "yes"), /CONFIRM_NO_CHARGE/);
  // no match (a failed attempt of this operation, a recorded payment of the same amount): allowed
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pi_recorded','payment','succeeded',20000,$3)`, [o, b.id, Date.now()]);
  const r = await notCharged(staffIntents(t.state, [{ id: "pi_failed", status: "requires_payment_method", amount_received: 0, customer: "cus_1", metadata: { pms_operation: "pmsop_not" } }, { id: "pi_recorded", status: "succeeded", amount_received: 20000, customer: "cus_1", metadata: {} }]));
  assert.equal(r.checkedAtStripe, true);
  assert.equal(await opStatus(t, op), "reviewed");
  assert.deepEqual(await attemptStatuses(t, b.id), ["reviewed"]);
  assert.ok((await t.notes()).some((n) => n.startsWith("«Δεν έγινε χρέωση»") && n.includes("#9")));
  await assert.rejects(notCharged(staffIntents(t.state, [])), /NOT_UNKNOWN/);
  // typed confirmation when Stripe is unreachable
  const b2 = await t.booking({ card: true });
  const op2 = await unknownOp(t, b2.id, "pmsop_not2");
  assert.equal((await notCharged(null, " δεν εγινε ".toUpperCase(), op2, b2.id)).checkedAtStripe, false);
  assert.equal(await opStatus(t, op2), "reviewed");
  // now the booking is charged automatically again
  assert.equal((await collection.collectBooking(t.tx, fakeAutoStripe(t.state), o, b2.id, { now: Date.now() + 25 * 3_600_000 })).kind, "succeeded");
  // the PMS route mirrors the card charge: folios.write, trusted origin, audited
  const route = readFileSync("app/api/pms/reservations/[id]/stripe/route.ts", "utf8");
  assert.match(route, /requireApiUser\("folios\.write"\)[\s\S]*assertTrustedOrigin\(request\)[\s\S]*unknown_not_charged/);
  assert.match(route, /export const POST = audited\(/);
});

// ───────────── review 8: no second way to take money while a card op is `unknown` ─────────────

const REVIEW_EL = "Η πληρωμή σας ελέγχεται από τη ρεσεψιόν — θα επικοινωνήσουμε μαζί σας";
const okCharge = { amount_refunded: 0, refunded: false, disputed: false };
/** A PaymentIntent as Stripe returns it to staff (retrieve with expand latest_charge). */
const staffPi = (x: Record<string, any>): any => ({ currency: "eur", customer: "cus_1", metadata: {}, latest_charge: okCharge, created: Math.floor(Date.now() / 1000), ...x });

test("R8 MED-1: the guest's balance checkout is refused while a card op is unknown (neutral message), staff told once; GET hides the button", async () => {
  const t = await setup();
  const b = await t.booking({ card: true });
  const hash = createHash("sha256").update("tok-r8-review").digest("hex");
  await t.link(b.id, { status: "active", session: null, hash });
  const op = await unknownOp(t, b.id, "pmsop_r8_guest");
  const s = fakeSessions(null);
  const start = () => balancePayment.startBalanceCheckout(t.tx, s, { ownerId: o, origin: "https://booking.test", token: "tok", tokenHash: hash });
  await assert.rejects(start(), /PAYMENT_UNDER_REVIEW/);
  await assert.rejects(start(), /PAYMENT_UNDER_REVIEW/);
  assert.equal(s.calls.created.length, 0, "no Stripe page");
  assert.equal((await t.notes()).filter((n) => n.startsWith(progress.UNKNOWN_CHARGE_NOTICE.el)).length, 1, "staff told once");
  // resolved: the guest can pay again
  await t.pool.query(`UPDATE payment_transactions SET status='reviewed' WHERE id=$1`, [op]);
  assert.equal(await start(), "https://checkout.stripe.test/new");
  const page = readFileSync("app/pay-balance/payment-balance.tsx", "utf8");
  assert.match(page, /PAYMENT_UNDER_REVIEW/);
  assert.match(page, /underReview/);
  assert.ok(readFileSync("lib/payment-review-text.ts", "utf8").includes(REVIEW_EL));
  const route = readFileSync("app/api/public/pay-balance/route.ts", "utf8");
  assert.match(route, /paymentReview\(/, "R13: moneyHeld with its reason (an open card hold too)");
  assert.match(route, /PAYMENT_UNDER_REVIEW"\?409/);
});

test("R8 MED-1: the automatic «balance» reminder never creates or sends a link while a card op is unknown (deferred, staff told once)", async () => {
  const t = await setup();
  const b = await t.booking({ card: true });
  assert.equal(await t.tx((c) => progress.unknownChargeHold(c, o, b.id)), null, "nothing unknown: go on");
  await unknownOp(t, b.id, "autoop_r8_msg");
  const held = await t.tx((c) => progress.unknownChargeHold(c, o, b.id));
  assert.equal(held.reference, "autoop_r8_msg");
  await t.tx((c) => progress.unknownChargeHold(c, o, b.id));
  assert.equal((await t.notes()).filter((n) => n.startsWith(progress.UNKNOWN_CHARGE_NOTICE.el) && n.includes(b.reference)).length, 1, "one notice");
  assert.equal(collection.unknownChargeNotice, progress.unknownChargeNotice, "one notice helper for every path (same dedup key)");
  const worker = readFileSync("scripts/run-message-automations.mjs", "utf8");
  // secureLink: under the booking lock, before reusing or creating any balance link
  assert.match(worker, /if\(await unknownChargeHold\(client,owner,booking\.id\)\)\{await client\.query\("COMMIT"\);return null\}\s*(?:\/\/[^\n]*\n\s*)*\{const deferral=await balanceLinkDeferral\(client,owner,booking\.id\);[^\n]*\n\s*const row=await client\.query\(`SELECT id,token_encrypted,expires_at,status FROM balance_payment_links/); // (R21A: then the balance-page deferral)
  assert.match(worker, /if\(link===null\)throw Error\("UNKNOWN_CARD_CHARGE"\)/);
  assert.match(worker, /\["UNKNOWN_CARD_CHARGE",(?:"\w+",?)*\]\.includes\(e\.message\)/); // (R21A: deferred alongside the balance-page reasons)
  assert.match(worker, /import \{(?:\w+,)*unknownChargeHold(?:,\w+)*\} from "\.\/payment-progress-core\.mjs"/);
  assert.doesNotMatch(readFileSync("scripts/payment-progress-core.mjs", "utf8"), /export function unknownCardChargeSql/, "unused export removed (NIT-4)");
});

test("R8 MED-2: staff «Η χρέωση έγινε» refuses a refunded / disputed PaymentIntent or one in another currency; retrieved with latest_charge expanded", async () => {
  const t = await setup();
  const b = await t.booking({ card: true });
  const op = await unknownOp(t, b.id, "pmsop_r8_ref");
  const base = { status: "succeeded", amount: 20000, amount_received: 20000, metadata: { pms_operation: "pmsop_r8_ref" } };
  const pis = [
    staffPi({ id: "pi_part", ...base, latest_charge: { amount_refunded: 5000, refunded: false, disputed: false } }),
    staffPi({ id: "pi_full", ...base, latest_charge: { amount_refunded: 20000, refunded: true, disputed: false } }),
    staffPi({ id: "pi_disp", ...base, latest_charge: { amount_refunded: 0, refunded: false, disputed: true } }),
    staffPi({ id: "pi_usd", ...base, currency: "usd" }),
    staffPi({ id: "pi_good", ...base }),
  ];
  const seen: any[] = [];
  const intents = { list: async () => ({ data: pis, has_more: false }), retrieve: async (id: string, params?: any) => { seen.push(params); const pi = pis.find((x) => x.id === id); if (!pi) throw Object.assign(Error("missing"), { code: "resource_missing" }); return pi; } };
  const confirm = (pi: string) => unknownCharge.confirmUnknownCharged(t.tx, intents, { ownerId: o, actor: "7", bookingId: b.id, opId: op, paymentIntentId: pi });
  // (R9: a partial refund records the net kept after confirmation — see R9 LOW-1; a dispute is PI_DISPUTED)
  await assert.rejects(confirm("pi_part"), /CONFIRM_PARTIAL_REFUND:15000,5000/);
  await assert.rejects(confirm("pi_full"), /PI_REFUNDED/);
  await assert.rejects(confirm("pi_disp"), /PI_DISPUTED/);
  await assert.rejects(confirm("pi_usd"), /PI_CURRENCY_MISMATCH/);
  assert.equal(JSON.stringify(seen[0]), JSON.stringify({ expand: ["latest_charge"] }));
  assert.equal(await opStatus(t, op), "unknown");
  assert.deepEqual(await piLines(t, b.id), []);
  assert.equal((await confirm("pi_good")).already, false);
  for (const lang of ["el", "en"] as const) for (const k of ["stp.err.PI_REFUNDED", "stp.err.PI_CURRENCY_MISMATCH", "stp.err.PI_TOO_OLD"]) assert.ok((pmsDictionaries as any)[lang][k], `${lang} ${k}`);
  const route = readFileSync("app/api/pms/reservations/[id]/stripe/route.ts", "utf8");
  for (const k of ["PI_REFUNDED", "PI_CURRENCY_MISMATCH", "PI_TOO_OLD"]) assert.ok(route.includes(`"${k}"`), k);
});

test("R8 MED-2: the run never records a refunded / disputed match of a pending or unknown op — staff told once, the op stays (or becomes) unknown", async () => {
  const t = await setup();
  for (const status of ["pending", "unknown"]) {
    for (const ref of [`pmsop_r8run_${status}`, `autoop_r8run_${status}`]) {
      const b = await t.booking({ card: true });
      const at = Date.now() - 24 * 3_600_000;
      const id = status === "unknown" ? await unknownOp(t, b.id, ref) : Number((await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe',$3,'payment','pending',20000,$4) RETURNING id`, [o, b.id, ref, at])).rows[0].id);
      const pi = { id: `pi_${ref}`, status: "succeeded", amount: 20000, amount_received: 20000, currency: "eur", latest_charge: { id: "ch_1", amount_refunded: 20000, refunded: true, disputed: false }, metadata: { pms_operation: ref } };
      const stripe = fakeAutoStripe(t.state, { list: () => [pi] });
      const rows = [...(await collection.pendingCardOperations(t.pool, o)), ...(await collection.unknownCardOperations(t.pool, o))].filter((r: any) => r.provider_reference === ref);
      assert.equal((await collection.resolveCardOperation(t.tx, stripe, o, rows[0])).kind, "refunded");
      assert.equal((await collection.resolveCardOperation(t.tx, stripe, o, { ...rows[0], status: "unknown" })).kind, "refunded");
      assert.equal(await opStatus(t, id), "unknown", `${ref}: left unknown`);
      assert.deepEqual(await piLines(t, b.id), [], "not recorded as a payment");
      assert.ok((await attemptStatuses(t, b.id)).includes("unknown"), "automatic collection stays blocked");
      assert.equal((await t.notes()).filter((n) => n.includes(b.reference) && n.includes("πλήρη επιστροφή χρημάτων")).length, 1, "staff told once");
    }
  }
  const run = readFileSync("scripts/run-balance-collection.mjs", "utf8");
  assert.match(run, /q\.append\("expand\[\]", "data\.latest_charge"\)/);
});

test("R8 LOW-1: more pages than allowed = `too_many` (not «unreachable»); paging stops once this op's match is found; typed prompt + notice say so", async () => {
  const t = await setup();
  const b = await t.booking({ card: true });
  const op = await unknownOp(t, b.id, "pmsop_r8_many");
  let pages = 0;
  const endless = { retrieve: async () => { throw Error("x"); }, list: async () => { pages++; return { data: [{ id: `pi_x${pages}`, status: "requires_payment_method", metadata: {} }], has_more: true }; } };
  const r = await unknownCharge.lookupUnknownCharge(t.tx, endless, { ownerId: o, bookingId: b.id, opId: op });
  assert.equal(r.unreachable, true);
  assert.equal(r.reason, "too_many");
  assert.equal((await unknownCharge.lookupUnknownCharge(t.tx, null, { ownerId: o, bookingId: b.id, opId: op })).reason, "unreachable");
  await assert.rejects(unknownCharge.confirmUnknownNotCharged(t.tx, endless, { ownerId: o, actor: "9", bookingId: b.id, opId: op }), /CONFIRM_NO_CHARGE:too_many/);
  assert.equal((await unknownCharge.confirmUnknownNotCharged(t.tx, endless, { ownerId: o, actor: "9", bookingId: b.id, opId: op, confirmText: "ΔΕΝ ΕΓΙΝΕ" })).checkedAtStripe, false);
  assert.ok((await t.notes()).some((n) => n.includes("Ο έλεγχος στο Stripe δεν ολοκληρώθηκε (πολλές πληρωμές)")));
  // a match on the first page: no further page is read
  const b2 = await t.booking({ card: true });
  const op2 = await unknownOp(t, b2.id, "pmsop_r8_early");
  pages = 0;
  const early = { retrieve: async () => { throw Error("x"); }, list: async () => { pages++; return { data: [{ id: "pi_early", status: "succeeded", amount_received: 20000, metadata: { pms_operation: "pmsop_r8_early" } }], has_more: true }; } };
  const found = await unknownCharge.lookupUnknownCharge(t.tx, early, { ownerId: o, bookingId: b2.id, opId: op2 });
  assert.equal(pages, 1);
  assert.equal(JSON.stringify(found.candidates.map((c: any) => c.id)), JSON.stringify(["pi_early"]));
  for (const lang of ["el", "en"] as const) assert.ok((pmsDictionaries as any)[lang]["stp.unknown.typeConfirmTooMany"]);
  assert.match(readFileSync("app/pms/reservations/[id]/stripe-panel.tsx", "utf8"), /too_many: "stp\.unknown\.typeConfirmTooMany"[\s\S]*prompt\(t\(TYPE_CONFIRM\[detail \?\? ""\] \?\? "stp\.unknown\.typeConfirm"\)\)/);
});

test("R8 LOW-2: lookup never offers a sibling room's charge (metadata.pms_operation of another op), even of the same amount", async () => {
  const t = await setup();
  const room1 = await t.booking({ card: true });
  const room2 = await t.booking({ card: true });
  const op1 = await unknownOp(t, room1.id, "pmsop_room1");
  await unknownOp(t, room2.id, "pmsop_room2");
  const pis = [{ id: "pi_room2", status: "succeeded", amount_received: 20000, customer: "cus_1", metadata: { pms_operation: "pmsop_room2" } }];
  const r = await unknownCharge.lookupUnknownCharge(t.tx, staffIntents(t.state, pis), { ownerId: o, bookingId: room1.id, opId: op1 });
  assert.equal(r.candidates.length, 0);
  assert.equal((await unknownCharge.confirmUnknownNotCharged(t.tx, staffIntents(t.state, pis), { ownerId: o, actor: "9", bookingId: room1.id, opId: op1 })).checkedAtStripe, true);
});

test("R8 LOW-3: «Η χρέωση έγινε» refuses a PaymentIntent made before the operation (minus the clock skew)", async () => {
  const t = await setup();
  const b = await t.booking({ card: true });
  const at = Date.now() - 24 * 3_600_000;
  const op = await unknownOp(t, b.id, "pmsop_r8_old", { at });
  const createdS = Math.floor(at / 1000);
  const pis = [
    staffPi({ id: "pi_old", status: "succeeded", amount_received: 20000, created: createdS - progress.STRIPE_LOOKUP_SKEW_S - 60 }),
    staffPi({ id: "pi_skew", status: "succeeded", amount_received: 20000, created: createdS - progress.STRIPE_LOOKUP_SKEW_S + 60 }),
  ];
  const intents = staffIntents(t.state, pis);
  const confirm = (pi: string) => unknownCharge.confirmUnknownCharged(t.tx, intents, { ownerId: o, actor: "7", bookingId: b.id, opId: op, paymentIntentId: pi });
  await assert.rejects(confirm("pi_old"), /PI_TOO_OLD/);
  assert.equal((await confirm("pi_skew")).already, false);
});

test("R8 LOW-4: staff and the run resolve an `autoop_` attempt the same way — charged → `succeeded` attempt; not charged → `reviewed`; attemptAllowed agrees", async () => {
  const t = await setup();
  const later = Date.now() + 3 * 86_400_000;
  const allowed = async (id: number) => attemptAllowed((await t.pool.query(`SELECT status,created_at FROM balance_collection_attempts WHERE booking_id=$1 ORDER BY created_at DESC`, [id])).rows as any[], later);
  // charged: by the run
  const byRun = await t.booking({ card: true });
  await unknownOp(t, byRun.id, "autoop_r8_run");
  const pi = { id: "pi_r8_run", status: "succeeded", amount: 20000, amount_received: 20000, currency: "eur", metadata: { pms_operation: "autoop_r8_run", kind: "balance_auto" } };
  const [row] = (await collection.unknownCardOperations(t.pool, o)).filter((r: any) => r.provider_reference === "autoop_r8_run");
  await collection.resolveCardOperation(t.tx, fakeAutoStripe(t.state, { list: () => [pi] }), o, row);
  // charged: by staff
  const byStaff = await t.booking({ card: true });
  const op = await unknownOp(t, byStaff.id, "autoop_r8_staff");
  await unknownCharge.confirmUnknownCharged(t.tx, staffIntents(t.state, [staffPi({ id: "pi_r8_staff", status: "succeeded", amount_received: 20000, metadata: { pms_operation: "autoop_r8_staff" } })]), { ownerId: o, actor: "7", bookingId: byStaff.id, opId: op, paymentIntentId: "pi_r8_staff" });
  assert.deepEqual((await attemptStatuses(t, byStaff.id)).sort(), (await attemptStatuses(t, byRun.id)).sort());
  assert.ok((await attemptStatuses(t, byStaff.id)).includes("succeeded"));
  assert.equal(await allowed(byStaff.id), await allowed(byRun.id));
  // not charged: by the run (provably absent) and by staff
  const absent = await t.booking({ card: true });
  await unknownOp(t, absent.id, "autoop_r8_absent");
  const [arow] = (await collection.unknownCardOperations(t.pool, o)).filter((r: any) => r.provider_reference === "autoop_r8_absent");
  assert.equal((await collection.resolveCardOperation(t.tx, fakeAutoStripe(t.state, { list: () => [] }), o, arow)).kind, "abandoned");
  const no = await t.booking({ card: true });
  const nop = await unknownOp(t, no.id, "autoop_r8_no");
  await unknownCharge.confirmUnknownNotCharged(t.tx, staffIntents(t.state, []), { ownerId: o, actor: "9", bookingId: no.id, opId: nop });
  assert.deepEqual(await attemptStatuses(t, no.id), ["reviewed"]);
  assert.deepEqual(await attemptStatuses(t, absent.id), ["reviewed"]);
  assert.equal(await allowed(no.id), await allowed(absent.id));
});

test("R8 NIT-1: typed confirmation ignores accents and case (ΔΕΝ ΕΓΙΝΕ / ΔΕΝ ΈΓΙΝΕ / δεν έγινε / no charge)", async () => {
  const t = await setup();
  for (const typed of ["ΔΕΝ ΕΓΙΝΕ", "ΔΕΝ ΈΓΙΝΕ", "δεν έγινε", "  Δεν Έγινε ", "no charge", "NO CHARGE"]) {
    const b = await t.booking({ card: true });
    const op = await unknownOp(t, b.id, `pmsop_r8_typed_${Math.random()}`);
    assert.equal((await unknownCharge.confirmUnknownNotCharged(t.tx, null, { ownerId: o, actor: "9", bookingId: b.id, opId: op, confirmText: typed })).checkedAtStripe, false, typed);
  }
  const b = await t.booking({ card: true });
  const op = await unknownOp(t, b.id, "pmsop_r8_typed_bad");
  await assert.rejects(unknownCharge.confirmUnknownNotCharged(t.tx, null, { ownerId: o, actor: "9", bookingId: b.id, opId: op, confirmText: "ΔΕΝ" }), /CONFIRM_NO_CHARGE/);
});

test("R8 NIT-2/3: panel — «Η χρέωση έγινε» only with Stripe configured; manual «Χρέωση» warns about an unknown charge first", () => {
  const panel = readFileSync("app/pms/reservations/[id]/stripe-panel.tsx", "utf8");
  assert.match(panel, /\{state\.configured && <button type="button" disabled=\{busy\} onClick=\{\(\) => void recordUnknown\(op\)\}>/);
  assert.match(panel, /unknown\.length \? t\("stp\.confirmChargeUnknown"/);
  for (const lang of ["el", "en"] as const) assert.ok((pmsDictionaries as any)[lang]["stp.confirmChargeUnknown"]);
});

// ───────────── review 9: refunded / disputed matches, no_customer, unknown-op guards ─────────────

test("R9 LOW-1: intentMoneyProblem says why, with the net kept on a partial refund", () => {
  const pi = (c: any, x: any = {}) => ({ amount_received: 20000, currency: "eur", latest_charge: c, ...x });
  assert.equal(progress.intentMoneyProblem(pi(okCharge)), null);
  assert.deepEqual(progress.intentMoneyProblem(pi({ amount_refunded: 5000, refunded: false, disputed: false })), { reason: "partial_refund", keptCents: 15000, refundedCents: 5000 });
  assert.equal(progress.intentMoneyProblem(pi({ amount_refunded: 20000, refunded: true, disputed: false }))?.reason, "refunded");
  assert.equal(progress.intentMoneyProblem(pi({ amount_refunded: 0, refunded: false, disputed: true }))?.reason, "disputed");
  assert.equal(progress.intentMoneyProblem(pi(okCharge, { currency: "usd" }))?.reason, "currency");
});

test("R9 LOW-1: staff «Η χρέωση έγινε» on a partial refund records the NET kept (after confirming the stated amounts); disputed → PI_DISPUTED; fully refunded → PI_REFUNDED", async () => {
  const t = await setup();
  const b = await t.booking({ card: true });
  const op = await unknownOp(t, b.id, "pmsop_r9_part");
  const base = { status: "succeeded", amount: 20000, amount_received: 20000, metadata: { pms_operation: "pmsop_r9_part" } };
  const pis = [
    staffPi({ id: "pi_r9_part", ...base, latest_charge: { amount_refunded: 5000, refunded: false, disputed: false } }),
    staffPi({ id: "pi_r9_full", ...base, latest_charge: { amount_refunded: 20000, refunded: true, disputed: false } }),
    staffPi({ id: "pi_r9_disp", ...base, latest_charge: { amount_refunded: 0, refunded: false, disputed: true } }),
  ];
  const intents = staffIntents(t.state, pis);
  const confirm = (pi: string, confirmPartial?: string) => unknownCharge.confirmUnknownCharged(t.tx, intents, { ownerId: o, actor: "7", bookingId: b.id, opId: op, paymentIntentId: pi, confirmPartial });
  await assert.rejects(confirm("pi_r9_disp"), /PI_DISPUTED/);
  await assert.rejects(confirm("pi_r9_full"), /PI_REFUNDED/);
  await assert.rejects(confirm("pi_r9_part"), /CONFIRM_PARTIAL_REFUND:15000,5000/);
  assert.equal(await opStatus(t, op), "unknown");
  assert.equal((await confirm("pi_r9_part", "15000,5000")).already, false);
  assert.deepEqual(await piLines(t, b.id), [[-15000, "pi_r9_part"]], "the net kept, under the PaymentIntent id");
  assert.equal(Number((await t.row(`SELECT amount_cents FROM payment_transactions WHERE id=$1`, [op])).amount_cents), 15000);
  assert.equal(await opStatus(t, op), "succeeded");
  assert.equal(Number((await t.bookingRow(b.id)).balance_cents), 5000);
  assert.ok((await t.notes()).some((n) => n.includes("€150.00") && n.includes("επιστροφή €50.00")));
  await assertLedgerConsistent(t, b.id);
  assert.equal((await confirm("pi_r9_part", "15000,5000")).already, true, "idempotent");
  // lookup: the partly refunded match is live (money kept); «Δεν έγινε» is then refused
  const b2 = await t.booking({ card: true });
  const op2 = await unknownOp(t, b2.id, "pmsop_r9_part2");
  const part2 = staffPi({ id: "pi_r9_part2", ...base, metadata: { pms_operation: "pmsop_r9_part2" }, latest_charge: { amount_refunded: 5000, refunded: false, disputed: false } });
  const l = await unknownCharge.lookupUnknownCharge(t.tx, staffIntents(t.state, [part2]), { ownerId: o, bookingId: b2.id, opId: op2 });
  assert.equal(l.candidates[0].live, true);
  assert.equal(l.candidates[0].problem, "partial_refund");
  assert.equal(l.candidates[0].keptCents, 15000);
  await assert.rejects(unknownCharge.confirmUnknownNotCharged(t.tx, staffIntents(t.state, [part2]), { ownerId: o, actor: "9", bookingId: b2.id, opId: op2 }), /UNKNOWN_CHARGE_FOUND:pi_r9_part2/);
  // wiring: route + panel + texts
  const route = readFileSync("app/api/pms/reservations/[id]/stripe/route.ts", "utf8");
  assert.ok(route.includes(`"PI_DISPUTED"`));
  assert.match(route, /m\.startsWith\("CONFIRM_PARTIAL_REFUND:"\)/);
  const panel = readFileSync("app/pms/reservations/[id]/stripe-panel.tsx", "utf8");
  assert.ok(panel.includes(`"PI_DISPUTED"`));
  assert.ok((pmsDictionaries as any).el["stp.unknown.confirmPartial"].includes("Καταχωρείται το ποσό που κρατήθηκε: {kept} (έγινε επιστροφή {refunded})"));
  for (const lang of ["el", "en"] as const) for (const k of ["stp.err.PI_DISPUTED", "stp.unknown.confirmPartial"]) assert.ok((pmsDictionaries as any)[lang][k], `${lang} ${k}`);
  assert.match((pmsDictionaries as any).el["stp.err.PI_DISPUTED"], /αμφισβήτηση/);
});

test("R9 LOW-1: «Δεν έγινε» with only a fully refunded match needs no typed confirmation (Stripe's refund is the proof), with a notice; disputed needs it", async () => {
  const t = await setup();
  const b = await t.booking({ card: true });
  const op = await unknownOp(t, b.id, "pmsop_r9_fullno");
  const full = staffPi({ id: "pi_r9_fullno", status: "succeeded", amount_received: 20000, metadata: { pms_operation: "pmsop_r9_fullno" }, latest_charge: { amount_refunded: 20000, refunded: true, disputed: false } });
  const r = await unknownCharge.confirmUnknownNotCharged(t.tx, staffIntents(t.state, [full]), { ownerId: o, actor: "9", bookingId: b.id, opId: op });
  assert.equal(r.reason, "refunded");
  assert.equal(await opStatus(t, op), "reviewed");
  assert.ok((await t.notes()).some((n) => n.startsWith("«Δεν έγινε χρέωση»") && n.includes("πλήρη επιστροφή")));
  const b2 = await t.booking({ card: true });
  const op2 = await unknownOp(t, b2.id, "pmsop_r9_dispno");
  const disp = staffPi({ id: "pi_r9_dispno", status: "succeeded", amount_received: 20000, metadata: { pms_operation: "pmsop_r9_dispno" }, latest_charge: { amount_refunded: 0, refunded: false, disputed: true } });
  await assert.rejects(unknownCharge.confirmUnknownNotCharged(t.tx, staffIntents(t.state, [disp]), { ownerId: o, actor: "9", bookingId: b2.id, opId: op2 }), /CONFIRM_NO_CHARGE:disputed/);
});

test("R9 LOW-1: the run holds a partly refunded / disputed match as unknown, the notice states the amount kept (staff record it with one click)", async () => {
  const t = await setup();
  const cases = [
    { ref: "pmsop_r9run_part", charge: { amount_refunded: 5000, refunded: false, disputed: false }, text: "κρατήθηκε €150.00" },
    { ref: "autoop_r9run_disp", charge: { amount_refunded: 0, refunded: false, disputed: true }, text: "αμφισβήτηση" },
    { ref: "pmsop_r9run_full", charge: { amount_refunded: 20000, refunded: true, disputed: false }, text: "πλήρη επιστροφή" },
  ];
  for (const x of cases) {
    const b = await t.booking({ card: true });
    const id = Number((await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe',$3,'payment','pending',20000,$4) RETURNING id`, [o, b.id, x.ref, Date.now() - 24 * 3_600_000])).rows[0].id);
    const pi = { id: `pi_${x.ref}`, status: "succeeded", amount: 20000, amount_received: 20000, currency: "eur", latest_charge: x.charge, metadata: { pms_operation: x.ref } };
    const [row] = (await collection.pendingCardOperations(t.pool, o)).filter((r: any) => r.provider_reference === x.ref);
    assert.equal((await collection.resolveCardOperation(t.tx, fakeAutoStripe(t.state, { list: () => [pi] }), o, row)).kind, "refunded");
    assert.equal(await opStatus(t, id), "unknown");
    assert.deepEqual(await piLines(t, b.id), []);
    assert.equal((await t.notes()).filter((n) => n.includes(b.reference) && n.includes(x.text)).length, 1, x.ref);
  }
});

test("R9 LOW-2: a staff press that finds an earlier operation's PaymentIntent refunded holds it (unknown + one notice) instead of recording it; the list expands latest_charge", async () => {
  const t = await setup();
  const b = await t.booking({ card: true });
  const ref = "pmsop_r9_stale";
  const id = Number((await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe',$3,'payment','pending',20000,$4) RETURNING id`, [o, b.id, ref, Date.now() - 24 * 3_600_000])).rows[0].id);
  const intents = fakeIntents({ list: () => [{ id: "pi_r9_stale", status: "succeeded", amount: 20000, amount_received: 20000, currency: "eur", latest_charge: { amount_refunded: 20000, refunded: true, disputed: false }, metadata: { pms_operation: ref } }] }, t.state);
  await assert.rejects(cardCharge.chargeSavedCard(t.tx, intents, chargeInput(b.id)), /PAYMENT_UNKNOWN/);
  assert.equal(JSON.stringify(intents.calls.listed[0].expand), JSON.stringify(["data.latest_charge"]));
  assert.equal(await opStatus(t, id), "unknown");
  assert.deepEqual(await piLines(t, b.id), [], "not recorded");
  assert.equal(intents.calls.created, 0, "no new charge");
  assert.ok((await attemptStatuses(t, b.id)).includes("unknown"));
  await assert.rejects(cardCharge.chargeSavedCard(t.tx, intents, { ...chargeInput(b.id), confirmUnknown: false }), /CONFIRM_UNKNOWN_CHARGE:20000/);
  assert.equal((await t.notes()).filter((n) => n.includes(b.reference) && n.includes("pi_r9_stale")).length, 1, "staff told once");
});

test("R9 LOW-3/N3: lookup — a match in another currency is not live (typed `currency` confirmation); no Stripe customer → `no_customer`; distinct typed texts", async () => {
  const t = await setup();
  const b = await t.booking({ card: true });
  const op = await unknownOp(t, b.id, "pmsop_r9_usd");
  const usd = staffPi({ id: "pi_r9_usd", status: "succeeded", amount_received: 20000, currency: "usd", metadata: { pms_operation: "pmsop_r9_usd" } });
  const l = await unknownCharge.lookupUnknownCharge(t.tx, staffIntents(t.state, [usd]), { ownerId: o, bookingId: b.id, opId: op });
  assert.equal(l.candidates[0].live, false);
  assert.equal(l.candidates[0].problem, "currency");
  await assert.rejects(unknownCharge.confirmUnknownNotCharged(t.tx, staffIntents(t.state, [usd]), { ownerId: o, actor: "9", bookingId: b.id, opId: op }), /CONFIRM_NO_CHARGE:currency/);
  assert.equal((await unknownCharge.confirmUnknownNotCharged(t.tx, staffIntents(t.state, [usd]), { ownerId: o, actor: "9", bookingId: b.id, opId: op, confirmText: "NO CHARGE" })).reason, "currency");
  assert.ok((await t.notes()).some((n) => n.startsWith("«Δεν έγινε χρέωση»") && n.includes("άλλο νόμισμα")));
  // no saved Stripe customer
  const nc = await t.booking({ card: false });
  const op2 = await unknownOp(t, nc.id, "pmsop_r9_nocus");
  const l2 = await unknownCharge.lookupUnknownCharge(t.tx, staffIntents(t.state, []), { ownerId: o, bookingId: nc.id, opId: op2 });
  assert.equal(l2.reason, "no_customer");
  await assert.rejects(unknownCharge.confirmUnknownNotCharged(t.tx, staffIntents(t.state, []), { ownerId: o, actor: "9", bookingId: nc.id, opId: op2 }), /CONFIRM_NO_CHARGE:no_customer/);
  const keys = ["stp.unknown.typeConfirm", "stp.unknown.typeConfirmNoCustomer", "stp.unknown.typeConfirmTooMany", "stp.unknown.typeConfirmCurrency", "stp.unknown.typeConfirmDisputed"];
  for (const lang of ["el", "en"] as const) {
    const texts = keys.map((k) => (pmsDictionaries as any)[lang][k]);
    assert.ok(texts.every(Boolean), lang);
    assert.equal(new Set(texts).size, keys.length, `${lang}: distinct`);
  }
  const panel = readFileSync("app/pms/reservations/[id]/stripe-panel.tsx", "utf8");
  for (const r of ["no_customer", "too_many", "currency", "disputed"]) assert.ok(panel.includes(`${r}: "stp.unknown.typeConfirm`), r);
});

test("R9 N1: a staff «Χρέωση» while a card charge is unknown is refused server-side unless confirmed (CONFIRM_UNKNOWN_CHARGE:<amounts>)", async () => {
  const t = await setup();
  const b = await t.booking({ card: true, balance: 30000 });
  await unknownOp(t, b.id, "pmsop_r9_n1a", { amount: 7000 });
  await unknownOp(t, b.id, "autoop_r9_n1b", { amount: 5000 });
  const intents = fakeIntents({}, t.state);
  await assert.rejects(cardCharge.chargeSavedCard(t.tx, intents, chargeInput(b.id, 10000)), /CONFIRM_UNKNOWN_CHARGE:5000,7000/);
  assert.equal(intents.calls.created, 0);
  assert.equal((await cardCharge.chargeSavedCard(t.tx, intents, { ...chargeInput(b.id, 10000), confirmUnknown: true })).status, "succeeded");
  const route = readFileSync("app/api/pms/reservations/[id]/stripe/route.ts", "utf8");
  assert.match(route, /m\.startsWith\("CONFIRM_UNKNOWN_CHARGE:"\)/);
  assert.match(route, /confirmUnknown: x\.confirmUnknown === true/);
  const panel = readFileSync("app/pms/reservations/[id]/stripe-panel.tsx", "utf8");
  assert.match(panel, /code === "CONFIRM_UNKNOWN_CHARGE" && !\("confirmUnknown" in body\)/);
  assert.match(panel, /confirmUnknown: true/);
});

test("R9 N4: a guest cancellation while a card charge is unknown tells staff to check Stripe before any refund", async () => {
  const t = await setup();
  const guest = moduleFromSource("lib/guest-self-service.ts", {
    "@/lib/ota-booking": moduleFromSource("lib/ota-booking.ts"), "../scripts/room-hold-core.mjs": {}, "@/lib/climate-fee": {}, "@/lib/channel-sync": { enqueueAvailability: async () => undefined },
    "@/lib/db": { db: () => t.pool, withTransaction: t.tx }, "@/lib/env": { env: () => ({ PMS_OWNER_ID: o }) },
    "@/lib/folio": {}, "@/lib/folio-db": folioDb, "@/lib/guest-changes": { guestChangePolicy: () => ({ canCancel: true, refundCents: 0 }), validNewStay: () => true },
    "@/lib/pms-notifications": notifications, "@/lib/balance-payment": balancePayment, "@/lib/stripe-expire": { expireCheckoutSessions: async () => undefined },
    "@/lib/public-rate": {}, "@/lib/security/tokens": { hashToken: (x: string) => createHash("sha256").update(x).digest("hex"), newOpaqueToken: () => "n" },
    "@/lib/guest-messages": { cancellationPayload: () => ({}), queueGuestMessage: async () => undefined }, "@/lib/tape-chart": { hotelToday: () => "2027-01-01" }, "@/lib/booking-gate-core": {},
    ...progressDep,
  });
  const text = "Υπάρχει χρέωση κάρτας με άγνωστο αποτέλεσμα — ελέγξτε το Stripe πριν την επιστροφή χρημάτων";
  for (const withUnknown of [true, false]) {
    const b = await t.booking({ card: true });
    if (withUnknown) await unknownOp(t, b.id, `pmsop_r9_n4_${b.id}`);
    const tok = `manage-r9-${b.id}`;
    await t.pool.query(`INSERT INTO booking_manage_tokens(owner_id,booking_id,token_hash,status,expires_at,created_by,created_at) VALUES($1,$2,$3,'active',$4,'guest',$5)`, [o, b.id, createHash("sha256").update(tok).digest("hex"), Date.now() + 3_600_000, Date.now()]);
    await guest.cancelBooking(tok);
    const note = (await t.notes()).find((n) => n.startsWith("Ακύρωση από τον επισκέπτη") && n.includes(b.reference))!;
    assert.equal(note.includes(text), withUnknown, String(withUnknown));
  }
});

test("R9 N2: a deferred payment_failed message is skipped once its deadline has passed (never sent with a past deadline)", () => {
  const worker = readFileSync("scripts/run-message-automations.mjs", "utf8");
  // checked before any balance link is reused or made (secureLink)
  assert.match(worker, /if\(event==="payment_failed"&&payload\.deadline&&Number\(payload\.deadline\)<=Date\.now\(\)\)throw Error\("SKIPPED_NOT_ELIGIBLE"\);[\s\S]*?await secureLink\(b,"balance"\)/);
});

// ---------------- Review 10: no path records a refunded / disputed PaymentIntent as paid ----------------

const refundedCharge = { amount_refunded: 20000, refunded: true, disputed: false };
const disputedCharge = { amount_refunded: 0, refunded: false, disputed: true };
const expandedLatest = (p: any) => JSON.stringify(p?.expand) === JSON.stringify(["latest_charge"]);

test("R10 LOW-1 → R11: a staff press that resolves a processing charge now succeeded but refunded holds it (money hold under its PaymentIntent id, one notice) — never recorded; retrieve expands latest_charge", async () => {
  const t = await setup();
  const b = await t.booking({ card: true });
  let final: any = { id: "pi_r10_proc", status: "processing", amount: 20000 };
  const intents = fakeIntents({ create: (p) => ({ id: "pi_r10_proc", status: "processing", amount: p.amount, metadata: p.metadata }), retrieve: () => final }, t.state);
  assert.equal((await cardCharge.chargeSavedCard(t.tx, intents, chargeInput(b.id))).status, "processing");
  const op = await t.row(`SELECT id,provider_reference FROM payment_transactions WHERE booking_id=$1`, [b.id]);
  assert.equal(op.provider_reference, "pi_r10_proc");
  const pmsop = intents.calls.keys[0].replace(/^corali-/, "");
  final = { id: "pi_r10_proc", status: "succeeded", amount: 20000, amount_received: 20000, currency: "eur", latest_charge: refundedCharge, metadata: { kind: "pms_charge", pms_operation: pmsop } };
  await assert.rejects(cardCharge.chargeSavedCard(t.tx, intents, chargeInput(b.id)), /PAYMENT_UNKNOWN/);
  assert.ok(expandedLatest(intents.calls.retrieveParams.at(-1)), "retrieved with latest_charge expanded");
  const after = await t.row(`SELECT status,provider_reference FROM payment_transactions WHERE id=$1`, [op.id]);
  assert.deepEqual([after.status, after.provider_reference], ["unknown", "pi_r10_proc"], "a money hold under its PaymentIntent id (staff and the run retrieve it)");
  assert.ok(pmsop.startsWith("pmsop_"));
  assert.deepEqual(await piLines(t, b.id), [], "not recorded");
  assert.equal(Number((await t.bookingRow(b.id)).balance_cents), 20000);
  assert.ok((await attemptStatuses(t, b.id)).includes("unknown"));
  assert.equal((await progress.unknownCardCharges(t.pool, o, b.id)).length, 1);
  assert.equal(intents.calls.created, 1, "no new charge");
  await assert.rejects(cardCharge.chargeSavedCard(t.tx, intents, chargeInput(b.id)), /CONFIRM_UNKNOWN_CHARGE:20000/);
  assert.equal((await t.notes()).filter((n) => n.includes(b.reference) && n.includes("pi_r10_proc")).length, 1, "staff told once");
  // staff then resolve it: only a fully refunded match → «Δεν έγινε» without typing
  const r = await unknownCharge.confirmUnknownNotCharged(t.tx, staffIntents(t.state, [staffPi(final)]), { ownerId: o, actor: "9", bookingId: b.id, opId: Number(op.id) });
  assert.equal(r.reason, "refunded");
});

test("R10 LOW-2 → R11: the run's processing loop holds a processing → succeeded PaymentIntent that is refunded / disputed (automatic or PMS) instead of recording it; fetched with latest_charge expanded", async () => {
  const t = await setup();
  for (const [kind, charge, text] of [["balance_auto", disputedCharge, "αμφισβήτηση"], ["pms_charge", refundedCharge, "πλήρη επιστροφή"]] as const) {
    const b = await t.booking({ card: true });
    const pi = `pi_r10_run_${kind}`, opRef = `${kind === "balance_auto" ? "autoop" : "pmsop"}_r10${b.id}`;
    if (kind === "balance_auto") await t.tx((c) => collection.recordProcessing(c, o, b, pi, 20000));
    else await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe',$3,'payment','processing',20000,$4)`, [o, b.id, pi, Date.now()]);
    const [row] = (await collection.processingPayments(t.pool, o)).filter((r: any) => r.provider_reference === pi);
    const intent = { id: pi, status: "succeeded", amount: 20000, amount_received: 20000, currency: "eur", latest_charge: charge, metadata: { kind, pms_operation: opRef } };
    assert.equal((await collection.settleProcessingIntent(t.tx, o, row, intent)).kind, "refunded");
    const after = await t.row(`SELECT status,provider_reference FROM payment_transactions WHERE id=$1`, [row.id]);
    assert.deepEqual([after.status, after.provider_reference], ["unknown", pi]);
    assert.ok(opRef);
    assert.deepEqual(await piLines(t, b.id), [], kind);
    const attempts = await attemptStatuses(t, b.id);
    assert.ok(attempts.includes("unknown") && !attempts.includes("processing") && !attempts.includes("succeeded"), `${kind}: ${attempts}`);
    assert.equal((await t.notes()).filter((n) => n.includes(b.reference) && n.includes(text)).length, 1);
    // a later run (re-lookup of the unknown op) finds the same problem: no second notice, nothing recorded
    const [u] = (await collection.unknownCardOperations(t.pool, o)).filter((r: any) => r.provider_reference === pi);
    assert.equal((await collection.resolveCardOperation(t.tx, fakeAutoStripe(t.state, { retrieve: () => intent }), o, u)).kind, "refunded");
    assert.equal((await t.notes()).filter((n) => n.includes(b.reference) && n.includes(text)).length, 1);
    assert.deepEqual(await piLines(t, b.id), []);
  }
  // a clean one is still recorded (automatic and PMS)
  const c1 = await t.booking({ card: true });
  await t.tx((c) => collection.recordProcessing(c, o, c1, "pi_r10_ok", 20000));
  const [okRow] = (await collection.processingPayments(t.pool, o)).filter((r: any) => r.provider_reference === "pi_r10_ok");
  assert.equal((await collection.settleProcessingIntent(t.tx, o, okRow, { id: "pi_r10_ok", status: "succeeded", amount_received: 20000, currency: "eur", latest_charge: okCharge, metadata: { kind: "balance_auto" } })).kind, "succeeded");
  assert.deepEqual(await piLines(t, c1.id), [[-20000, "pi_r10_ok"]]);
  const run = readFileSync("scripts/run-balance-collection.mjs", "utf8");
  assert.match(run, /payment_intents\/\$\{encodeURIComponent\(row\.provider_reference\)\}\?expand\[\]=latest_charge/);
  assert.match(run, /settleProcessingIntent\(tx, owner, row, intent\)/);
});

test("R10: holdProblemOperation accepts a processing op (→ unknown + unknown attempt + notice), re-notifies only when the reason changes", async () => {
  const t = await setup();
  const b = await t.booking({ card: true });
  const id = Number((await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pi_r10_hold','payment','processing',20000,$3) RETURNING id`, [o, b.id, Date.now()])).rows[0].id);
  const row = { id, booking_id: b.id, amount_cents: 20000, provider_reference: "pi_r10_hold", reference: b.reference };
  const pi = (charge: any) => ({ id: "pi_r10_hold", status: "succeeded", amount_received: 20000, currency: "eur", latest_charge: charge, metadata: { pms_operation: "pmsop_r10_hold" } });
  assert.equal((await t.tx((c) => progress.holdProblemOperation(c, o, row, pi({ amount_refunded: 5000, refunded: false, disputed: false })))).kind, "refunded");
  assert.equal(await opStatus(t, id), "unknown");
  assert.deepEqual(await attemptStatuses(t, b.id), ["unknown"]);
  const count = async () => (await t.notes()).filter((n) => n.includes("pi_r10_hold")).length;
  assert.equal(await count(), 1);
  await t.tx((c) => progress.holdProblemOperation(c, o, row, pi({ amount_refunded: 5000, refunded: false, disputed: false })));
  assert.equal(await count(), 1, "same reason: told once");
  await t.tx((c) => progress.holdProblemOperation(c, o, row, pi(disputedCharge)));
  assert.equal(await count(), 2, "the reason changed (now disputed): told again");
  assert.ok((await t.notes()).at(-1)!.includes("αμφισβήτηση"));
  assert.deepEqual(await attemptStatuses(t, b.id), ["unknown"], "no second attempt");
  // R11: a processing op keeps its PaymentIntent id (no `_held_` reference); the run retrieves it — still refunded → stays unknown
  const b2 = await t.booking({ card: true });
  const id2 = Number((await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pi_r10_legacy','payment','processing',20000,$3) RETURNING id`, [o, b2.id, Date.now() - 2 * 3_600_000])).rows[0].id);
  await t.tx((c) => progress.holdProblemOperation(c, o, { id: id2, booking_id: b2.id, amount_cents: 20000, provider_reference: "pi_r10_legacy", reference: b2.reference }, { id: "pi_r10_legacy", status: "succeeded", amount_received: 20000, currency: "eur", latest_charge: refundedCharge, metadata: {} }));
  const legacy = await t.row(`SELECT status,provider_reference FROM payment_transactions WHERE id=$1`, [id2]);
  assert.deepEqual([legacy.status, legacy.provider_reference], ["unknown", "pi_r10_legacy"]);
  const [u] = (await collection.unknownCardOperations(t.pool, o)).filter((r: any) => r.id === String(id2) || Number(r.id) === id2);
  assert.equal((await collection.resolveCardOperation(t.tx, fakeAutoStripe(t.state, { list: () => [] }), o, u)).kind, "unknown", "Stripe did not answer: never abandoned as «not at Stripe»");
  assert.equal((await collection.resolveCardOperation(t.tx, fakeAutoStripe(t.state, { list: () => [], retrieve: () => ({ id: "pi_r10_legacy", status: "succeeded", amount_received: 20000, currency: "eur", latest_charge: refundedCharge }) }), o, u)).kind, "refunded");
  assert.equal(await opStatus(t, id2), "unknown");
});

test("R10 NIT: confirmPartial carries the confirmed figures; a mismatch (refunded more meanwhile) returns a fresh CONFIRM_PARTIAL_REFUND", async () => {
  const t = await setup();
  const b = await t.booking({ card: true });
  const op = await unknownOp(t, b.id, "pmsop_r10_part");
  const pi = staffPi({ id: "pi_r10_part", status: "succeeded", amount: 20000, amount_received: 20000, metadata: { pms_operation: "pmsop_r10_part" }, latest_charge: { amount_refunded: 8000, refunded: false, disputed: false } });
  const confirm = (confirmPartial?: string) => unknownCharge.confirmUnknownCharged(t.tx, staffIntents(t.state, [pi]), { ownerId: o, actor: "7", bookingId: b.id, opId: op, paymentIntentId: "pi_r10_part", confirmPartial });
  await assert.rejects(confirm(), /CONFIRM_PARTIAL_REFUND:12000,8000/);
  await assert.rejects(confirm("15000,5000"), /CONFIRM_PARTIAL_REFUND:12000,8000/, "the figures staff saw are stale");
  assert.equal(await opStatus(t, op), "unknown");
  assert.equal((await confirm("12000,8000")).already, false);
  assert.deepEqual(await piLines(t, b.id), [[-12000, "pi_r10_part"]]);
  const route = readFileSync("app/api/pms/reservations/[id]/stripe/route.ts", "utf8");
  assert.match(route, /confirmPartial: z\.string\(\)\.regex\(\/\^\\d\+,\\d\+\$\/\)\.optional\(\)/);
  assert.match(route, /confirmPartial: x\.confirmPartial \}/);
  const panel = readFileSync("app/pms/reservations/[id]/stripe-panel.tsx", "utf8");
  assert.match(panel, /code === "CONFIRM_PARTIAL_REFUND" && \(body as \{ confirmPartial\?: string \}\)\.confirmPartial !== detail/);
  assert.match(panel, /confirmPartial: detail/);
});

test("R10 NIT: dispute — PI_DISPUTED spells out the steps; «Δεν έγινε» on a disputed charge blocks automatic charging of the booking until staff act", async () => {
  // (R12 LOW-1: a won dispute is recorded with «Η χρέωση έγινε», a lost one is «Δεν έγινε χρέωση» — no manual folio line)
  assert.equal((pmsDictionaries as any).el["stp.err.PI_DISPUTED"], "Η πληρωμή έχει ανοιχτή αμφισβήτηση στο Stripe — δεν καταχωρείται ακόμη. Όταν κλείσει: αν κερδίσατε, πατήστε «Η χρέωση έγινε» (καταχωρείται)· αν χάσατε, πατήστε «Δεν έγινε χρέωση».");
  assert.match((pmsDictionaries as any).en["stp.err.PI_DISPUTED"], /if you won, press «Charge made» \(it is recorded\); if you lost, press «No charge»/);
  const t = await setup();
  const b = await t.booking({ card: true });
  const op = await unknownOp(t, b.id, "pmsop_r10_disp");
  const disp = staffPi({ id: "pi_r10_disp", status: "succeeded", amount_received: 20000, metadata: { pms_operation: "pmsop_r10_disp" }, latest_charge: disputedCharge });
  const r = await unknownCharge.confirmUnknownNotCharged(t.tx, staffIntents(t.state, [disp]), { ownerId: o, actor: "9", bookingId: b.id, opId: op, confirmText: "ΔΕΝ ΕΓΙΝΕ" });
  assert.equal(r.reason, "disputed");
  assert.equal(await opStatus(t, op), "reviewed");
  assert.deepEqual(await attemptStatuses(t, b.id), ["reviewed", "dispute_hold"]);
  const attempts = (await t.pool.query(`SELECT status,created_at FROM balance_collection_attempts WHERE booking_id=$1 ORDER BY created_at DESC`, [b.id])).rows as any[];
  assert.equal(attemptAllowed(attempts, Date.now() + 30 * 86_400_000), false, "still blocked a month later");
  assert.deepEqual(await t.tx((c) => collection.beginAutoCharge(c, o, b.id)), { kind: "skip", reason: "dispute" });
  assert.ok((await t.notes()).some((n) => n.startsWith("«Δεν έγινε χρέωση»") && n.includes("αυτόματη χρέωση")));
  // a refunded / no-match «Δεν έγινε» leaves automatic collection on
  const b2 = await t.booking({ card: true });
  const op2 = await unknownOp(t, b2.id, "pmsop_r10_none");
  await unknownCharge.confirmUnknownNotCharged(t.tx, staffIntents(t.state, []), { ownerId: o, actor: "9", bookingId: b2.id, opId: op2 });
  assert.deepEqual(await attemptStatuses(t, b2.id), ["reviewed"]);
});

// ───────────── review 11: ONE money hold — an `unknown` payment row, whatever its reference ─────────────

const partialCharge = { amount_refunded: 5000, refunded: false, disputed: false };
const linkStatus = async (t: Awaited<ReturnType<typeof setup>>, id: number) => String((await t.row(`SELECT status FROM balance_payment_links WHERE id=$1`, [id])).status);

test("R11 MED-1 (C): a replayed capture answering a stale `succeeded` while the PaymentIntent is refunded now → money hold (its row unknown, notice), PAYMENT_UNKNOWN, hold no longer capturable; staff record the net kept without typing an id", async () => {
  const t = await setup();
  const b = await t.booking({ card: true });
  await t.pool.query(`UPDATE bookings SET stripe_authorization_ref='pi_r11_cap',stripe_authorized_cents=20000,stripe_authorized_at=$2 WHERE id=$1`, [b.id, Date.now()]);
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pi_r11_cap','payment','authorized',20000,$3)`, [o, b.id, Date.now()]);
  // Stripe's idempotent replay of the earlier capture: `succeeded`, charge not expanded; the charge is partly refunded now
  const cap = fakeIntents({ capture: () => ({ id: "pi_r11_cap", status: "succeeded", amount_received: 20000, currency: "eur", latest_charge: "ch_1" }), retrieve: () => ({ id: "pi_r11_cap", status: "succeeded", amount_received: 20000, currency: "eur", customer: "cus_other", latest_charge: partialCharge }) }, t.state);
  await assert.rejects(cardCharge.captureAuthorization(t.tx, cap, { ownerId: o, actor: "7", bookingId: b.id }), /PAYMENT_UNKNOWN/);
  assert.ok(expandedLatest(cap.calls.retrieveParams.at(-1)), "re-read with latest_charge expanded");
  const row = await t.row(`SELECT id,status,amount_cents FROM payment_transactions WHERE provider_reference='pi_r11_cap'`, []);
  assert.deepEqual([row.status, Number(row.amount_cents)], ["unknown", 20000], "the authorized row became the money hold");
  assert.equal((await t.row(`SELECT count(*)::int n FROM payment_transactions WHERE booking_id=$1`, [b.id])).n, 1);
  assert.equal((await t.bookingRow(b.id)).stripe_authorization_ref, null, "LOW-4: no longer offered for capture");
  assert.deepEqual(await piLines(t, b.id), []);
  assert.equal(Number((await t.bookingRow(b.id)).balance_cents), 20000);
  assert.deepEqual((await progress.unknownCardCharges(t.pool, o, b.id)).map((x: any) => x.reference), ["pi_r11_cap"]);
  assert.deepEqual(await t.tx((c) => collection.beginAutoCharge(c, o, b.id)), { kind: "skip", reason: "unknown" });
  assert.equal((await t.notes()).filter((n) => n.includes("pi_r11_cap")).length, 1, "staff told once");
  // the panel offers it with its PaymentIntent: «Η χρέωση έγινε» needs no typed id, the partial refund is confirmed
  const view = await unknownCharge.unknownChargesView(t.pool, o, b.id);
  assert.equal(view[0].paymentIntent, "pi_r11_cap");
  const staff = staffIntents(t.state, [staffPi({ id: "pi_r11_cap", status: "succeeded", amount_received: 20000, customer: "cus_other", created: 1, latest_charge: partialCharge })]);
  const confirm = (confirmPartial?: string) => unknownCharge.confirmUnknownCharged(t.tx, staff, { ownerId: o, actor: "7", bookingId: b.id, opId: Number(row.id), confirmPartial });
  await assert.rejects(confirm(), /CONFIRM_PARTIAL_REFUND:15000,5000/);
  assert.equal((await confirm("15000,5000")).already, false);
  assert.equal((await confirm("15000,5000")).already, true, "a double click posts one line");
  assert.deepEqual(await piLines(t, b.id), [[-15000, "pi_r11_cap"]]);
  assert.deepEqual([await opStatus(t, Number(row.id)), Number((await t.row(`SELECT amount_cents FROM payment_transactions WHERE id=$1`, [row.id])).amount_cents)], ["succeeded", 15000]);
  assert.equal(Number((await t.bookingRow(b.id)).balance_cents), 5000);
  assert.deepEqual(await attemptStatuses(t, b.id), ["reviewed"]);
  // a clean capture is still recorded (re-read, then posted)
  const c2 = await t.booking();
  await t.pool.query(`UPDATE bookings SET stripe_authorization_ref='pi_r11_ok',stripe_authorized_cents=20000 WHERE id=$1`, [c2.id]);
  const ok = fakeIntents({ capture: () => ({ id: "pi_r11_ok", status: "succeeded", amount_received: 20000 }), retrieve: () => ({ id: "pi_r11_ok", status: "succeeded", amount_received: 20000, currency: "eur", latest_charge: okCharge }) }, t.state);
  assert.deepEqual({ ...(await cardCharge.captureAuthorization(t.tx, ok, { ownerId: o, actor: "7", bookingId: c2.id })) }, { action: "capture" });
  assert.deepEqual(await piLines(t, c2.id), [[-20000, "pi_r11_ok"]]);
  // Stripe cannot be asked after the capture: nothing recorded — R12 MED-1: a money hold (`unverified`), no longer
  // offered for capture (never left `authorized` for a second charge)
  const c3 = await t.booking();
  await t.pool.query(`UPDATE bookings SET stripe_authorization_ref='pi_r11_down',stripe_authorized_cents=20000 WHERE id=$1`, [c3.id]);
  const down = fakeIntents({ capture: () => ({ id: "pi_r11_down", status: "succeeded", amount_received: 20000 }), retrieve: () => { throw Error("network"); } }, t.state);
  await assert.rejects(cardCharge.captureAuthorization(t.tx, down, { ownerId: o, actor: "7", bookingId: c3.id }), /PAYMENT_UNKNOWN/);
  assert.deepEqual(await piLines(t, c3.id), []);
  assert.equal((await t.bookingRow(c3.id)).stripe_authorization_ref, null);
  assert.equal((await t.row(`SELECT status FROM payment_transactions WHERE provider_reference='pi_r11_down'`, [])).status, "unknown");
  const src = readFileSync("lib/pms-card-charge.ts", "utf8");
  assert.doesNotMatch(src, /CAPTURE_MONEY_PROBLEM/);
  assert.doesNotMatch(src, /typeof intent\.latest_charge === "object" && intent\.latest_charge && intentMoneyProblem/, "the dead guard is gone");
  for (const f of ["app/pms/reservations/[id]/stripe-panel.tsx", "app/api/pms/reservations/[id]/stripe/route.ts"]) assert.doesNotMatch(readFileSync(f, "utf8"), /CAPTURE_MONEY_PROBLEM/, f);
});

test("R11 MED-1 (C): a replayed create answering a stale `succeeded` (charge id only) while the PaymentIntent is refunded now → money hold under the PaymentIntent id, never recorded", async () => {
  const t = await setup();
  const b = await t.booking({ card: true });
  let now: any = null;
  const intents = fakeIntents({ create: (p) => ({ id: "pi_r11_new", status: "succeeded", amount_received: p.amount, currency: "eur", latest_charge: "ch_1", metadata: p.metadata }), retrieve: () => now }, t.state);
  // Stripe charged, the save failed; meanwhile the charge was refunded in full; the retry replays the same key
  let txCalls = 0;
  const flakyTx = async (fn: (c: Q) => Promise<any>) => { txCalls++; if (txCalls === 2) throw Error("DB_DOWN"); return t.tx(fn); };
  now = { id: "pi_r11_new", status: "succeeded", amount_received: 20000, currency: "eur", latest_charge: okCharge };
  await assert.rejects(cardCharge.chargeSavedCard(flakyTx, intents, chargeInput(b.id)), /DB_DOWN/);
  now = { id: "pi_r11_new", status: "succeeded", amount_received: 20000, currency: "eur", latest_charge: refundedCharge, metadata: { kind: "pms_charge" } };
  await assert.rejects(cardCharge.chargeSavedCard(t.tx, intents, chargeInput(b.id)), /PAYMENT_UNKNOWN/);
  assert.equal(intents.calls.created, 1, "one real charge (the retry was Stripe's replay)");
  assert.equal(intents.calls.keys[0], intents.calls.keys[1]);
  const row = await t.row(`SELECT id,status,provider_reference FROM payment_transactions WHERE booking_id=$1`, [b.id]);
  assert.deepEqual([row.status, row.provider_reference], ["unknown", "pi_r11_new"]);
  assert.deepEqual(await piLines(t, b.id), []);
  assert.equal(Number((await t.bookingRow(b.id)).balance_cents), 20000);
  assert.deepEqual(await attemptStatuses(t, b.id), ["unknown"]);
  // staff: fully refunded → «Δεν έγινε» without typing (Stripe's refund is the proof); «Η χρέωση έγινε» refused
  const staff = staffIntents(t.state, [staffPi(now)]);
  await assert.rejects(unknownCharge.confirmUnknownCharged(t.tx, staff, { ownerId: o, actor: "7", bookingId: b.id, opId: Number(row.id) }), /PI_REFUNDED/);
  assert.equal((await unknownCharge.confirmUnknownNotCharged(t.tx, staff, { ownerId: o, actor: "7", bookingId: b.id, opId: Number(row.id) })).reason, "refunded");
  assert.equal(await opStatus(t, Number(row.id)), "reviewed");
  assert.deepEqual(await attemptStatuses(t, b.id), ["reviewed"]);
  // Stripe cannot be asked after a succeeded create: the operation stays pending (nothing recorded, the run looks it up)
  const c2 = await t.booking({ card: true });
  const down = fakeIntents({ create: (p) => ({ id: "pi_r11_down2", status: "succeeded", amount_received: p.amount }), retrieve: () => { throw Error("network"); } }, t.state);
  await assert.rejects(cardCharge.chargeSavedCard(t.tx, down, chargeInput(c2.id)), /STRIPE_UNREACHABLE/);
  assert.equal((await t.row(`SELECT status FROM payment_transactions WHERE booking_id=$1`, [c2.id])).status, "pending");
  assert.deepEqual(await piLines(t, c2.id), []);
});

test("R11 MED-2 (A): a balance-link payment found partly refunded is a money hold — link not reactivated, auto-charge blocked, cancellation skipped, guest checkout refused (409), staff record the kept amount once", async () => {
  const t = await setup();
  const b = await t.booking({ card: true, deadline: Date.now() - 1 });
  const l = await t.link(b.id);
  const other = await t.link(b.id, { status: "active", session: null });
  const intent = { id: "pi_r11_wh", status: "succeeded", amount_received: 20000, currency: "eur", latest_charge: partialCharge };
  const r = await t.tx((c) => webhook.recordBalanceCheckout(c, o, session(b, l, { pi: "pi_r11_wh" }), intent));
  assert.deepEqual([r.status, r.body.held, r.body.problem], [200, true, "partial_refund"]);
  const row = await t.row(`SELECT id,status,amount_cents FROM payment_transactions WHERE provider_reference='pi_r11_wh'`, []);
  assert.deepEqual([row.status, Number(row.amount_cents)], ["unknown", 20000]);
  assert.deepEqual(await t.folioPayments(b.id), []);
  assert.equal(Number((await t.bookingRow(b.id)).balance_cents), 20000);
  assert.equal(await linkStatus(t, l), "revoked", "the paid link is never payable again");
  assert.equal(await linkStatus(t, other), "revoked");
  const dup = await t.tx((c) => webhook.recordBalanceCheckout(c, o, session(b, l, { pi: "pi_r11_wh" }), intent));
  assert.equal(dup.body.duplicate, true);
  assert.equal((await t.notes()).filter((n) => n.includes("pi_r11_wh")).length, 1, "staff told once");
  // every guard sees it
  await t.pool.query(`UPDATE bookings SET balance_deadline_at=NULL WHERE id=$1`, [b.id]);
  assert.deepEqual(await t.tx((c) => collection.beginAutoCharge(c, o, b.id)), { kind: "skip", reason: "unknown" });
  await t.pool.query(`UPDATE bookings SET balance_deadline_at=$2 WHERE id=$1`, [b.id, Date.now() - 1]);
  assert.equal(await t.tx((c) => collection.cancelVerdict(c, o, b.id)), "skip");
  const hash = createHash("sha256").update("tok-r11-wh").digest("hex");
  await t.link(b.id, { status: "active", session: null, hash });
  await assert.rejects(balancePayment.startBalanceCheckout(t.tx, fakeSessions(null), { ownerId: o, origin: "https://booking.test", token: "tok", tokenHash: hash }), /PAYMENT_UNDER_REVIEW/);
  await assert.rejects(cardCharge.chargeSavedCard(t.tx, fakeIntents({}, t.state), chargeInput(b.id)), /CONFIRM_UNKNOWN_CHARGE:20000/);
  // staff «Η χρέωση έγινε» (no id typed): the kept amount, after confirming the figures; once
  const staff = staffIntents(t.state, [staffPi({ ...intent, customer: null, created: 1 })]);
  const confirm = (confirmPartial?: string) => unknownCharge.confirmUnknownCharged(t.tx, staff, { ownerId: o, actor: "5", bookingId: b.id, opId: Number(row.id), confirmPartial });
  await assert.rejects(confirm(), /CONFIRM_PARTIAL_REFUND:15000,5000/);
  await confirm("15000,5000");
  await confirm("15000,5000");
  assert.deepEqual(await piLines(t, b.id), [[-15000, "pi_r11_wh"]]);
  assert.equal(await opStatus(t, Number(row.id)), "succeeded");
  assert.equal(Number((await t.bookingRow(b.id)).balance_cents), 5000);
  assert.deepEqual(await progress.unknownCardCharges(t.pool, o, b.id), []);
  // a disputed one also stops automatic charging of the booking's card after it is resolved
  const d = await t.booking({ card: true });
  const dl = await t.link(d.id, { session: "cs_d" });
  await t.tx((c) => webhook.recordBalanceCheckout(c, o, session(d, dl, { id: "cs_d", pi: "pi_r11_whd" }), { ...intent, id: "pi_r11_whd", latest_charge: disputedCharge }));
  assert.ok((await attemptStatuses(t, d.id)).includes("dispute_hold"));
  // a clean one is recorded as before
  const ok = await t.booking();
  const ol = await t.link(ok.id, { session: "cs_ok" });
  assert.equal((await t.tx((c) => webhook.recordBalanceCheckout(c, o, session(ok, ol, { id: "cs_ok", pi: "pi_r11_ok2" }), { ...intent, id: "pi_r11_ok2", latest_charge: okCharge }))).body.recorded, true);
  assert.doesNotMatch(readFileSync("lib/balance-webhook.ts", "utf8"), /'held'/);
});

/** The Stripe webhook route, run with Stripe and the database mocked (the PGlite schema for the balance path). */
function webhookRoute(t: Awaited<ReturnType<typeof setup>>, event: any, retrieve: () => Promise<any>, opts: { setupRetrieve?: () => Promise<any> } = {}) {
  const calls = { tx: 0, retrieved: [] as any[] };
  class FakeStripe {
    webhooks = { constructEvent: () => event };
    paymentIntents = { retrieve: async (id: string, p: any) => { calls.retrieved.push([id, p]); return retrieve(); } };
    setupIntents = { retrieve: async () => (opts.setupRetrieve ? opts.setupRetrieve() : null) };
    checkout = { sessions: { expire: async () => ({}) } };
  }
  const route = moduleFromSource("app/api/webhooks/stripe/route.ts", {
    stripe: { default: FakeStripe },
    "@/lib/stripe-booking-webhook": { applyBookingCheckoutEvent: async (_tx: unknown, _o: string, ev: any) => { calls.retrieved.push(["booking", ev]); return { status: 200, body: { ok: true } }; } },
    "@/lib/env": { env: () => ({ PMS_OWNER_ID: o }) },
    "@/lib/db": { withTransaction: (fn: any) => { calls.tx++; return t.tx(fn); } },
    "@/lib/balance-webhook": webhook,
    "@/lib/provider-connections": { stripeCredentials: async () => ({ secretKey: "sk_test_x", webhookSecret: "whsec_x" }) },
    "@/lib/stripe-options": { checkoutSecured: (s: any, i: string | null) => (s.mode === "payment" && s.payment_status === "paid" ? "paid" : i === "requires_capture" ? "authorized" : null) },
    "../../../../scripts/payment-progress-core.mjs": progress,
    "@/lib/stripe-dispute": moduleFromSource("lib/stripe-dispute.ts", progressDep),
    "@/lib/request-limit": { clientIp: () => "1.1.1.1" },
    "@/lib/security-center": { recordSecurityEvent: async () => undefined },
    "@/lib/stripe-refunds": { REFUND_EVENTS: ["charge.refunded"], applyStripeRefundEvent: async () => { throw Error("not a refund event"); } },
  });
  const post = () => route.POST(new Request("https://hotel.test/api/webhooks/stripe", { method: "POST", headers: { "stripe-signature": "sig" }, body: "{}" }));
  return { calls, post };
}

test("R11 LOW-1 (D): the webhook never records a paid page unchecked — Stripe not answering → 503 (Stripe retries), nothing written; the retry with the charge records or holds it", async () => {
  const t = await setup();
  const b = await t.booking();
  const l = await t.link(b.id);
  const event = { type: "checkout.session.completed", data: { object: { ...session(b, l, { pi: "pi_r11_d" }), mode: "payment", status: "complete", payment_status: "paid" } } };
  let answer: () => Promise<any> = async () => { throw Error("Stripe down"); };
  const hook = webhookRoute(t, event, () => answer());
  const first = await hook.post();
  assert.equal(first.status, 503);
  assert.equal((await first.json()).error, "STRIPE_UNREACHABLE");
  assert.equal(hook.calls.tx, 0, "nothing written: the event is processed only when Stripe sends it again");
  assert.equal((await t.pool.query(`SELECT 1 FROM payment_transactions WHERE provider_reference='pi_r11_d'`)).rows.length, 0);
  assert.equal(await linkStatus(t, l), "checkout_pending");
  assert.deepEqual(JSON.parse(JSON.stringify(hook.calls.retrieved[0])), ["pi_r11_d", { expand: ["latest_charge"] }]);
  answer = async () => ({ id: "pi_r11_d", status: "succeeded", amount_received: 20000, currency: "eur", latest_charge: okCharge });
  const retry = await hook.post();
  assert.equal(retry.status, 200);
  assert.deepEqual((await t.folioPayments(b.id)).filter((p) => p[1] !== null), [[-20000, "pi_r11_d"]]);
  assert.equal((await (await hook.post()).json()).duplicate, true, "Stripe's further retries change nothing");
  // the deposit path too: no answer → 503, never «paid» unchecked; with the charge → the money problem goes along
  const dep = { type: "checkout.session.completed", data: { object: { id: "cs_dep", mode: "payment", status: "complete", payment_status: "paid", amount_total: 40000, currency: "eur", payment_intent: "pi_r11_dep", metadata: { owner_id: o, booking_session_id: "7" } } } };
  let depAnswer: () => Promise<any> = async () => { throw Error("Stripe down"); };
  const depHook = webhookRoute(t, dep, () => depAnswer());
  assert.equal((await depHook.post()).status, 503);
  assert.equal(depHook.calls.retrieved.filter((x) => x[0] === "booking").length, 0);
  depAnswer = async () => ({ id: "pi_r11_dep", status: "succeeded", amount_received: 40000, currency: "eur", latest_charge: partialCharge });
  assert.equal((await depHook.post()).status, 200);
  const ev = depHook.calls.retrieved.find((x) => x[0] === "booking")![1];
  assert.deepEqual([ev.secured, ev.moneyProblem, ev.intent.id], ["paid", { reason: "partial_refund", keptCents: 35000, refundedCents: 5000 }, "pi_r11_dep"]);
  assert.deepEqual(JSON.parse(JSON.stringify(depHook.calls.retrieved.find((x) => x[0] === "pi_r11_dep")![1])), { expand: ["latest_charge"] });
});

test("R11 LOW-5 (G): a dispute hold stops automatic charging AND payment links / requests / reminders; visible in the panel with «Άρση» (audited); staff told once per balance when the run skips", async () => {
  const t = await setup();
  const b = await t.booking({ card: true });
  await t.pool.query(`INSERT INTO balance_collection_attempts(owner_id,booking_id,amount_cents,status,provider_reference,created_at) VALUES($1,$2,20000,'dispute_hold','pi_r11_disp',$3)`, [o, b.id, Date.now()]);
  const skipNotes = async () => (await t.notes()).filter((n) => n.startsWith(progress.DISPUTE_HOLD_NOTICE.el) && n.includes("δεν χρεώθηκε αυτόματα")).length;
  assert.deepEqual(await t.tx((c) => collection.beginAutoCharge(c, o, b.id)), { kind: "skip", reason: "dispute" });
  assert.deepEqual(await t.tx((c) => collection.beginAutoCharge(c, o, b.id)), { kind: "skip", reason: "dispute" });
  assert.equal(await skipNotes(), 1, "once per balance");
  await cashPayment(t, b.id, 5000);
  assert.deepEqual(await t.tx((c) => collection.beginAutoCharge(c, o, b.id)), { kind: "skip", reason: "dispute" });
  assert.equal(await skipNotes(), 2, "a new balance tells staff again");
  assert.equal(await progress.moneyHeld(t.pool, o, b.id), true);
  // no payment request (link + deadline), no guest checkout, no reminder link
  const booking = await t.bookingRow(b.id);
  assert.equal(await t.tx((c) => collection.openPaymentRequest(c, o, { ...booking, id: b.id } as any, 15000, "card_declined", { tokenHash: "h-r11", tokenSealed: "s", deadline: Date.now() + 1000 })), null);
  assert.equal((await t.bookingRow(b.id)).balance_deadline_at, null);
  const hash = createHash("sha256").update("tok-r11-disp").digest("hex");
  await t.link(b.id, { status: "active", session: null, hash });
  const sessions = fakeSessions(null);
  await assert.rejects(balancePayment.startBalanceCheckout(t.tx, sessions, { ownerId: o, origin: "https://booking.test", token: "tok", tokenHash: hash }), /PAYMENT_UNDER_REVIEW/);
  assert.equal(sessions.calls.created.length, 0);
  assert.equal((await t.tx((c) => progress.unknownChargeHold(c, o, b.id)))?.dispute, true, "the automatic «balance» reminder is deferred");
  assert.equal((await t.notes()).filter((n) => n.startsWith(progress.DISPUTE_HOLD_NOTICE.el) && n.includes("δεν στάλθηκε σύνδεσμος")).length, 1, "staff told once");
  assert.match(readFileSync("scripts/run-message-automations.mjs", "utf8"), /if\(await unknownChargeHold\(client,owner,booking\.id\)\)/);
  // the panel shows it; «Άρση» lifts it (audited route, folios.write, trusted origin), with a notice
  assert.equal((await unknownCharge.disputeHoldView(t.pool, o, b.id))?.amountCents, 20000);
  assert.equal((pmsDictionaries as any).el["stp.dispute.title"], "Αμφισβήτηση πληρωμής — η αυτόματη είσπραξη είναι σταματημένη");
  assert.equal((pmsDictionaries as any).el["stp.dispute.release"], "Άρση");
  for (const lang of ["el", "en"] as const) for (const k of ["stp.dispute.help", "stp.dispute.confirmRelease", "stp.done.dispute_release", "stp.err.NO_DISPUTE_HOLD", "stp.unknown.confirmChargedPi"]) assert.ok((pmsDictionaries as any)[lang][k], `${lang} ${k}`);
  const route = readFileSync("app/api/pms/reservations/[id]/stripe/route.ts", "utf8");
  assert.match(route, /z\.literal\("dispute_release"\)/);
  assert.match(route, /releaseDisputeHold\(c, u\.ownerId, id, String\(u\.id\)\)/);
  assert.match(route, /requireApiUser\("folios\.write"\)[\s\S]*assertTrustedOrigin\(request\)[\s\S]*dispute_release/);
  assert.match(route, /export const POST = audited\("reservation_payment", handlePOST/);
  assert.match(route, /const dispute = await disputeHoldView\(/);
  const panel = readFileSync("app/pms/reservations/[id]/stripe-panel.tsx", "utf8");
  // (R16: a close hold has its own confirm text)
  assert.match(panel, /act\(\{ action: "dispute_release" \}, t\(state\.dispute\?\.kind === "close_hold" \? "stp\.closeHold\.confirmRelease" : "stp\.dispute\.confirmRelease"\)\)/);
  assert.match(panel, /data-dispute-hold/);
  assert.equal((await t.tx((c) => unknownCharge.releaseDisputeHold(c, o, b.id, "9"))).released, 1);
  await assert.rejects(t.tx((c) => unknownCharge.releaseDisputeHold(c, o, b.id, "9")), /NO_DISPUTE_HOLD/);
  assert.ok((await t.notes()).some((n) => n.startsWith("Άρση αμφισβήτησης") && n.includes("#9")));
  assert.equal(await progress.moneyHeld(t.pool, o, b.id), false);
  assert.equal((await t.tx((c) => collection.beginAutoCharge(c, o, b.id, { now: Date.now() + 2 * 86_400_000 }))).kind, "charge", "automatic collection resumes");
});

test("R11 NIT (H/B): a held operation keeps its PaymentIntent id — the run retrieves it by id (a changed Stripe customer never makes it «absent»); clean → recorded once; canceled → closed", async () => {
  const t = await setup();
  const b = await t.booking({ card: true });
  const at = Date.now() - 2 * 86_400_000;
  const id = Number((await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pmsop_r11_h','payment','pending',20000,$3) RETURNING id`, [o, b.id, at])).rows[0].id);
  const found = { id: "pi_r11_h", status: "succeeded", amount_received: 20000, currency: "eur", latest_charge: disputedCharge, metadata: { kind: "pms_charge", pms_operation: "pmsop_r11_h" } };
  const [p] = (await collection.pendingCardOperations(t.pool, o)).filter((r: any) => Number(r.id) === id);
  assert.equal((await collection.resolveCardOperation(t.tx, fakeAutoStripe(t.state, { list: () => [found] }), o, p)).kind, "refunded");
  assert.deepEqual([await opStatus(t, id), (await t.row(`SELECT provider_reference FROM payment_transactions WHERE id=$1`, [id])).provider_reference], ["unknown", "pi_r11_h"]);
  assert.deepEqual((await t.pool.query(`SELECT status,provider_reference FROM balance_collection_attempts WHERE booking_id=$1`, [b.id])).rows.map((r) => `${r.status}:${r.provider_reference}`), ["unknown:pi_r11_h"]);
  // the booking's saved card / customer changes: the list by customer no longer shows it — never abandoned
  await t.pool.query(`UPDATE bookings SET payment_customer_ref='cus_new' WHERE id=$1`, [b.id]);
  const [u] = (await collection.unknownCardOperations(t.pool, o)).filter((r: any) => Number(r.id) === id);
  const stillDisputed = fakeAutoStripe(t.state, { list: () => [], retrieve: () => found });
  assert.equal((await collection.resolveCardOperation(t.tx, stillDisputed, o, u)).kind, "refunded");
  assert.equal(await opStatus(t, id), "unknown");
  assert.equal((await t.notes()).filter((n) => n.includes("pi_r11_h")).length, 1, "same reason: told once");
  assert.equal((await collection.resolveCardOperation(t.tx, fakeAutoStripe(t.state, { list: () => [] }), o, u)).kind, "unknown", "Stripe did not answer");
  // clean at Stripe → recorded once by the run
  const clean = fakeAutoStripe(t.state, { retrieve: () => ({ ...found, latest_charge: okCharge }) });
  assert.equal((await collection.resolveCardOperation(t.tx, clean, o, u)).kind, "succeeded");
  assert.equal((await collection.resolveCardOperation(t.tx, clean, o, u)).kind, "settled");
  assert.deepEqual(await piLines(t, b.id), [[-20000, "pi_r11_h"]]);
  assert.deepEqual(await attemptStatuses(t, b.id), ["reviewed"]);
  // canceled at Stripe → closed (no money moved)
  const c = await t.booking({ card: true });
  const cid = Number((await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pi_r11_cx','payment','unknown',20000,$3) RETURNING id`, [o, c.id, at])).rows[0].id);
  const [cu] = (await collection.unknownCardOperations(t.pool, o)).filter((r: any) => Number(r.id) === cid);
  assert.equal((await collection.resolveCardOperation(t.tx, fakeAutoStripe(t.state, { retrieve: () => ({ id: "pi_r11_cx", status: "canceled" }) }), o, cu)).kind, "closed");
  assert.equal(await opStatus(t, cid), "failed");
  // a reference that is neither ours nor a PaymentIntent is never «provably absent»
  const x = await t.booking({ card: true });
  const xid = Number((await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','cs_r11_x','payment','unknown',20000,$3) RETURNING id`, [o, x.id, at])).rows[0].id);
  const [xu] = (await collection.unknownCardOperations(t.pool, o)).filter((r: any) => Number(r.id) === xid);
  assert.equal((await collection.resolveCardOperation(t.tx, fakeAutoStripe(t.state, { list: () => [] }), o, xu)).kind, "unknown");
  assert.match(readFileSync("scripts/run-balance-collection.mjs", "utf8"), /async retrieveIntent\(id[^)]*\)[\s\S]*payment_intents\/\$\{encodeURIComponent\(id\)\}\?expand\[\]=latest_charge/);
  assert.doesNotMatch(readFileSync("scripts/balance-collection-db.mjs", "utf8"), /HELD_REFERENCE/);
});

test("R11 (A): every money hold counts, whatever its reference — guards built on unknownCardCharges see a `pi_` / `cs_` unknown row; it is never counted as paid", async () => {
  const t = await setup();
  const b = await t.booking({ card: true, deadline: Date.now() - 1 });
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pi_r11_any','payment','unknown',20000,$3)`, [o, b.id, Date.now()]);
  assert.equal((await progress.unknownCardCharges(t.pool, o, b.id)).length, 1);
  await t.pool.query(`UPDATE bookings SET balance_deadline_at=NULL WHERE id=$1`, [b.id]);
  assert.deepEqual(await t.tx((c) => collection.beginAutoCharge(c, o, b.id)), { kind: "skip", reason: "unknown" });
  await t.pool.query(`UPDATE bookings SET balance_deadline_at=$2 WHERE id=$1`, [b.id, Date.now() - 1]);
  assert.equal(await t.tx((c) => collection.cancelVerdict(c, o, b.id)), "skip");
  assert.equal(await progress.moneyHeld(t.pool, o, b.id), true);
  await assert.rejects(cardCharge.chargeSavedCard(t.tx, fakeIntents({}, t.state), chargeInput(b.id)), /CONFIRM_UNKNOWN_CHARGE:20000/);
  assert.ok((await t.tx((c) => progress.unknownChargeHold(c, o, b.id)))?.reference === "pi_r11_any");
  assert.equal(Number((await t.bookingRow(b.id)).balance_cents), 20000, "not paid");
});

// ───────────── review 12 ─────────────

const wonCharge = { id: "ch_won", amount_refunded: 0, refunded: false, disputed: true, dispute: { id: "dp_1", status: "won" } };
const lostCharge = { id: "ch_lost", amount_refunded: 0, refunded: false, disputed: true, dispute: { id: "dp_2", status: "lost" } };
const openCharge = (status = "needs_response") => ({ id: "ch_open", amount_refunded: 0, refunded: false, disputed: true, dispute: { id: "dp_3", status } });
/** Stripe for a capture: `capture(params)` answers (or throws), `retrieve` re-reads (missing = Stripe not answering). */
function captureIntents(state: { inTx: boolean }, x: { capture: (params: any) => any; retrieve?: (id: string) => any }) {
  const calls = { capture: [] as any[], retrieve: 0 };
  return {
    calls,
    capture: async (_id: string, params: any) => { assert.equal(state.inTx, false); calls.capture.push(params); return x.capture(params); },
    retrieve: async (id: string) => { assert.equal(state.inTx, false); calls.retrieve++; if (!x.retrieve) throw Error("network"); return x.retrieve(id); },
    create: async () => { throw Error("not used"); }, list: async () => ({ data: [], has_more: false }), cancel: async () => ({}),
  };
}
async function heldBooking(t: Awaited<ReturnType<typeof setup>>, pi: string) {
  const b = await t.booking({ card: true });
  await t.pool.query(`UPDATE bookings SET stripe_authorization_ref=$2,stripe_authorized_cents=20000,stripe_authorized_at=$3 WHERE id=$1`, [b.id, pi, Date.now()]);
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe',$3,'payment','authorized',20000,$4)`, [o, b.id, pi, Date.now()]);
  return b;
}

test("R12 MED-1: a capture that succeeded at Stripe but cannot be verified is a money hold (unknown under the PaymentIntent id, authorization cleared) — every guard blocks, the run re-reads it by id and records it once", async () => {
  const t = await setup();
  // fresh answer with its charge (expand on the capture itself): recorded without a second call
  const a = await heldBooking(t, "pi_r12_fresh");
  const fresh = captureIntents(t.state, { capture: () => ({ id: "pi_r12_fresh", status: "succeeded", amount_received: 20000, currency: "eur", latest_charge: okCharge }) });
  assert.equal((await cardCharge.captureAuthorization(t.tx, fresh, { ownerId: o, actor: "7", bookingId: a.id })).action, "capture");
  assert.deepEqual(JSON.parse(JSON.stringify(fresh.calls.capture[0])), { amount_to_capture: 20000, expand: ["latest_charge"] });
  assert.equal(fresh.calls.retrieve, 0, "no follow-up read needed");
  assert.deepEqual(await piLines(t, a.id), [[-20000, "pi_r12_fresh"]]);
  // captured, the answer lacks its charge and the re-read fails: never left `authorized`
  const b = await heldBooking(t, "pi_r12_lost");
  const lost = captureIntents(t.state, { capture: () => ({ id: "pi_r12_lost", status: "succeeded", amount_received: 20000, latest_charge: "ch_1" }) });
  await assert.rejects(cardCharge.captureAuthorization(t.tx, lost, { ownerId: o, actor: "7", bookingId: b.id }), /PAYMENT_UNKNOWN/);
  assert.equal(lost.calls.retrieve, 1);
  const row = await t.row(`SELECT id,status,amount_cents FROM payment_transactions WHERE provider_reference='pi_r12_lost'`, []);
  assert.deepEqual([row.status, Number(row.amount_cents)], ["unknown", 20000]);
  assert.equal((await t.row(`SELECT count(*)::int n FROM payment_transactions WHERE booking_id=$1`, [b.id])).n, 1);
  assert.equal((await t.bookingRow(b.id)).stripe_authorization_ref, null, "no longer offered for capture");
  assert.deepEqual(await piLines(t, b.id), []);
  assert.ok((await t.notes()).some((n) => n.includes("pi_r12_lost") && n.includes("δεν μπόρεσε να επαληθευτεί")), "staff told why");
  assert.deepEqual(await t.tx((c) => collection.beginAutoCharge(c, o, b.id)), { kind: "skip", reason: "unknown" }, "the hourly run never charges the balance again");
  await assert.rejects(cardCharge.chargeSavedCard(t.tx, fakeIntents({}, t.state), chargeInput(b.id)), /CONFIRM_UNKNOWN_CHARGE:20000/);
  assert.equal(await progress.moneyHeld(t.pool, o, b.id), true);
  // the run re-reads it by its PaymentIntent id: Stripe down → stays; clean → recorded once
  const [u] = (await collection.unknownCardOperations(t.pool, o)).filter((r: any) => r.provider_reference === "pi_r12_lost");
  assert.equal((await collection.resolveCardOperation(t.tx, fakeAutoStripe(t.state, {}), o, u)).kind, "unknown");
  const clean = fakeAutoStripe(t.state, { retrieve: () => ({ id: "pi_r12_lost", status: "succeeded", amount_received: 20000, currency: "eur", latest_charge: okCharge }) });
  assert.equal((await collection.resolveCardOperation(t.tx, clean, o, u)).kind, "succeeded");
  assert.equal((await collection.resolveCardOperation(t.tx, clean, o, u)).kind, "settled");
  assert.deepEqual(await piLines(t, b.id), [[-20000, "pi_r12_lost"]]);
  assert.equal(Number((await t.bookingRow(b.id)).balance_cents), 0);
  // Stripe's idempotent replay (stale, even with a clean charge) is re-read: refunded meanwhile → held, not recorded
  const c = await heldBooking(t, "pi_r12_replay");
  const replay = captureIntents(t.state, { capture: () => ({ id: "pi_r12_replay", status: "succeeded", amount_received: 20000, currency: "eur", latest_charge: okCharge, lastResponse: { headers: { "idempotent-replayed": "true" } } }), retrieve: () => ({ id: "pi_r12_replay", status: "succeeded", amount_received: 20000, currency: "eur", latest_charge: partialCharge }) });
  await assert.rejects(cardCharge.captureAuthorization(t.tx, replay, { ownerId: o, actor: "7", bookingId: c.id }), /PAYMENT_UNKNOWN/);
  assert.equal(replay.calls.retrieve, 1);
  assert.equal(await opStatus(t, Number((await t.row(`SELECT id FROM payment_transactions WHERE provider_reference='pi_r12_replay'`, [])).id)), "unknown");
  // not capturable (already captured by an earlier try) and Stripe cannot be read: a hold too; canceled → Stripe's error
  const d = await heldBooking(t, "pi_r12_state");
  const stateErr = Object.assign(Error("unexpected state"), { code: "payment_intent_unexpected_state" });
  await assert.rejects(cardCharge.captureAuthorization(t.tx, captureIntents(t.state, { capture: () => { throw stateErr; } }), { ownerId: o, actor: "7", bookingId: d.id }), /PAYMENT_UNKNOWN/);
  assert.equal((await t.row(`SELECT status FROM payment_transactions WHERE provider_reference='pi_r12_state'`, [])).status, "unknown");
  const e = await heldBooking(t, "pi_r12_cx");
  await assert.rejects(cardCharge.captureAuthorization(t.tx, captureIntents(t.state, { capture: () => { throw stateErr; }, retrieve: () => ({ id: "pi_r12_cx", status: "canceled" }) }), { ownerId: o, actor: "7", bookingId: e.id }), /unexpected state/);
  // R13: a canceled hold is released (no longer blocks collection as an open authorization), Stripe's error still shown
  assert.equal((await t.bookingRow(e.id)).stripe_authorization_ref, null);
  assert.equal((await t.row(`SELECT status FROM payment_transactions WHERE provider_reference='pi_r12_cx'`, [])).status, "released");
});

/** A three-room online booking whose deposit (27000 of 90000) came back partly refunded: confirmed, the deposit a money hold. */
async function threeRoomHeldDeposit(t: Awaited<ReturnType<typeof setup>>, pi = "pi_r12_dep") {
  for (let i = 1; i <= 3; i++) await t.pool.query(`INSERT INTO rooms(id,owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,$2,$3,'double',2,1,10000,'available') ON CONFLICT DO NOTHING`, [i, o, `10${i}`]);
  const source = (await t.pool.query(`INSERT INTO booking_sessions(owner_id,token,guest_first_name,guest_last_name,guest_email,guest_phone,country,check_in,check_out,guests,rooms_count,room_allocations,room_key,room_subtotal_cents,total_cents,recovery_due_at,created_at,updated_at,room_prices_json,status,payable_cents)
    VALUES($1,$2,'Maria','K','maria@example.com','+30','GR','2027-08-10','2027-08-14',6,3,'[1,2,3]','double',90000,90000,0,$3,$3,$4,'payment_pending',27000) RETURNING *`, [o, `tok-${pi}`, Date.now(), JSON.stringify([{ roomId: 1, cents: 40000 }, { roomId: 2, cents: 30000 }, { roomId: 3, cents: 20000 }])])).rows[0];
  const intent = { id: pi, status: "succeeded", amount: 27000, amount_received: 27000, currency: "eur", customer: "cus_1", created: 1, latest_charge: { amount_refunded: 9000, refunded: false, disputed: false }, metadata: { booking_session_id: String(source.id), owner_id: o } };
  // what lib/stripe-booking-webhook does for a paid deposit found refunded: fulfilled with nothing paid + holdIntent
  const first = await t.tx(async (c) => {
    const id = await fulfillment.fulfillBookingSession(c, o, source, { provider: "stripe", reference: pi, amountCents: 27000, status: "unknown", customerRef: "cus_1", paymentMethodRef: "pm_1" });
    const reference = String((await c.query(`SELECT reference FROM bookings WHERE id=$1`, [id])).rows[0].reference);
    await progress.holdIntent(c, o, { bookingId: id, bookingReference: reference, intent, amountCents: 27000, what: { el: "η προκαταβολή της κράτησης", en: "the booking deposit" } });
    return id;
  });
  const rooms = (await t.pool.query(`SELECT id,total_cents,balance_cents FROM bookings WHERE booking_session_id=$1 ORDER BY id`, [source.id])).rows.map((r) => ({ id: Number(r.id), total: Number(r.total_cents), balance: Number(r.balance_cents) }));
  return { source, intent, first, rooms };
}

test("R12 MED-2: a multi-room deposit hold holds the whole stay — no sibling is auto-charged, sent a link or a request, or cancelled; staff resolve it from any room, split per room as at booking, once, no overpayment", async () => {
  const t = await setup();
  const { intent, first, rooms } = await threeRoomHeldDeposit(t);
  assert.deepEqual(rooms.map((r) => [r.total, r.balance]), [[40000, 40000], [30000, 30000], [20000, 20000]], "nothing counted as paid");
  assert.equal(rooms[0].id, first);
  const hold = await t.row(`SELECT id,booking_id,status FROM payment_transactions WHERE provider_reference='pi_r12_dep'`, []);
  assert.deepEqual([Number(hold.booking_id), hold.status], [first, "unknown"], "the deposit row sits on the first room");
  for (const r of rooms) {
    assert.deepEqual((await progress.unknownCardCharges(t.pool, o, r.id)).map((x: any) => [x.reference, x.bookingId]), [["pi_r12_dep", first]], `room ${r.id} sees the hold`);
    assert.equal(await progress.moneyHeld(t.pool, o, r.id), true);
    assert.deepEqual(await t.tx((c) => collection.beginAutoCharge(c, o, r.id)), { kind: "skip", reason: "unknown" }, `room ${r.id}: not auto-charged`);
    const booking = await t.bookingRow(r.id);
    assert.equal(await t.tx((c) => collection.openPaymentRequest(c, o, { ...booking, id: r.id } as any, r.balance, "card_declined", { tokenHash: `h-r12-${r.id}`, tokenSealed: "s", deadline: Date.now() + 1000 })), null, `room ${r.id}: no request`);
    assert.ok(await t.tx((c) => progress.unknownChargeHold(c, o, r.id)), `room ${r.id}: no link / reminder`);
    await t.pool.query(`UPDATE bookings SET balance_deadline_at=$2 WHERE id=$1`, [r.id, Date.now() - 1]);
    assert.equal(await t.tx((c) => collection.cancelVerdict(c, o, r.id)), "skip", `room ${r.id}: not cancelled`);
    await t.pool.query(`UPDATE bookings SET balance_deadline_at=NULL WHERE id=$1`, [r.id]);
    await assert.rejects(cardCharge.chargeSavedCard(t.tx, fakeIntents({}, t.state), chargeInput(r.id, 1000)), /CONFIRM_UNKNOWN_CHARGE:27000/);
  }
  assert.equal((await t.pool.query(`SELECT 1 FROM balance_payment_links`)).rows.length, 0, "no link anywhere");
  assert.deepEqual((await unknownCharge.unknownChargesView(t.pool, o, rooms[2].id)).map((x: any) => x.paymentIntent), ["pi_r12_dep"], "shown on every room's panel");
  // the run never records a (now clean) multi-room deposit on one room: staff are told once to record it per room
  const [u] = (await collection.unknownCardOperations(t.pool, o)).filter((r: any) => r.provider_reference === "pi_r12_dep");
  const won = fakeAutoStripe(t.state, { retrieve: () => ({ ...intent, latest_charge: wonCharge }) });
  assert.equal((await collection.resolveCardOperation(t.tx, won, o, u)).kind, "unknown");
  assert.equal((await collection.resolveCardOperation(t.tx, won, o, u)).kind, "unknown");
  assert.equal((await t.notes()).filter((n) => n.includes("pi_r12_dep") && n.includes("ανά δωμάτιο")).length, 1);
  for (const r of rooms) assert.deepEqual(await piLines(t, r.id), []);
  // staff «Η χρέωση έγινε» from the third room's panel: kept 18000 confirmed, split 40000:30000:20000 → 8000/6000/4000
  const staff = staffIntents(t.state, [staffPi(intent)]);
  const confirm = (confirmPartial?: string) => unknownCharge.confirmUnknownCharged(t.tx, staff, { ownerId: o, actor: "5", bookingId: rooms[2].id, opId: Number(hold.id), confirmPartial });
  await assert.rejects(confirm(), /CONFIRM_PARTIAL_REFUND:18000,9000/);
  assert.equal((await confirm("18000,9000")).already, false);
  assert.equal((await confirm("18000,9000")).already, true, "a double click posts nothing more");
  assert.deepEqual(await Promise.all(rooms.map((r) => piLines(t, r.id))), [[[-8000, "pi_r12_dep#1"]], [[-6000, "pi_r12_dep#2"]], [[-4000, "pi_r12_dep#3"]]]);
  assert.deepEqual((await Promise.all(rooms.map((r) => t.bookingRow(r.id)))).map((b) => Number(b.balance_cents)), [32000, 24000, 16000]);
  assert.equal(await opStatus(t, Number(hold.id)), "succeeded");
  assert.deepEqual(await attemptStatuses(t, first), ["reviewed"]);
  assert.equal((await t.notes()).filter((n) => n.includes("υπερπληρωμή")).length, 0, "no overpayment");
  for (const r of rooms) assert.equal(await progress.moneyHeld(t.pool, o, r.id), false);
  // the split is the one online fulfilment uses for a paid deposit
  const parts = fulfillment.allocateOnlineRooms(await t.row(`SELECT * FROM booking_sessions WHERE id=(SELECT booking_session_id FROM bookings WHERE id=$1)`, [first]), [1, 2, 3], fulfillment.splitGuests(6, 0, 3), 18000).map((m: any) => m.paidCents);
  assert.deepEqual(parts, [8000, 6000, 4000]);
});

test("R12 MED-2: a dispute hold on one room of a multi-room booking holds every room; «Άρση» lifts it for all", async () => {
  const t = await setup();
  const { first, rooms } = await threeRoomHeldDeposit(t, "pi_r12_dep2");
  await t.pool.query(`UPDATE payment_transactions SET status='reviewed' WHERE provider_reference='pi_r12_dep2'`);
  await t.pool.query(`INSERT INTO balance_collection_attempts(owner_id,booking_id,amount_cents,status,provider_reference,created_at) VALUES($1,$2,27000,'dispute_hold','pi_r12_dep2',$3)`, [o, first, Date.now()]);
  for (const r of rooms) {
    assert.equal((await progress.disputeHold(t.pool, o, r.id))?.bookingId, first);
    assert.deepEqual(await t.tx((c) => collection.beginAutoCharge(c, o, r.id)), { kind: "skip", reason: "dispute" });
  }
  assert.equal((await t.tx((c) => unknownCharge.releaseDisputeHold(c, o, rooms[1].id, "4"))).released, 1);
  for (const r of rooms) assert.equal(await progress.disputeHold(t.pool, o, r.id), null);
});

test("R12 MED-3: automatic cancellation waits while a dispute hold is active — one notice per deadline", async () => {
  const t = await setup();
  const deadline = Date.now() - 1;
  const b = await t.booking({ card: true, deadline });
  await t.pool.query(`INSERT INTO balance_collection_attempts(owner_id,booking_id,amount_cents,status,provider_reference,created_at) VALUES($1,$2,20000,'dispute_hold','pi_r12_m3',$3)`, [o, b.id, Date.now()]);
  assert.equal(await t.tx((c) => collection.cancelVerdict(c, o, b.id)), "skip");
  assert.equal(await t.tx((c) => collection.cancelVerdict(c, o, b.id)), "skip");
  const notes = (await t.notes()).filter((n) => n.startsWith(progress.DISPUTE_HOLD_NOTICE.el) && n.includes("αυτόματη ακύρωση"));
  assert.equal(notes.length, 1, "told once per deadline");
  await t.tx((c) => unknownCharge.releaseDisputeHold(c, o, b.id, "9"));
  assert.equal(await t.tx((c) => collection.cancelVerdict(c, o, b.id)), "cancel", "lifted: the cancellation goes on");
  assert.match(readFileSync("scripts/payment-progress-core.mjs", "utf8"), /payment links, payment requests and automatic cancellation \(moneyHeld \/\s*\n?\s*\* unknownChargeHold \/ cancelVerdict\)/);
  assert.match(readFileSync("scripts/balance-collection-db.mjs", "utf8"), /Also "skip" while the booking's stay has an active dispute hold/);
});

test("R12 LOW-1: a dispute's status decides — won → recordable (staff and the run), lost → like a full refund, open → PI_DISPUTED; texts agree", async () => {
  const pi = (c: any) => ({ id: "pi_x", amount_received: 20000, currency: "eur", latest_charge: c });
  assert.equal(progress.intentMoneyProblem(pi(wonCharge)), null);
  assert.equal(progress.intentMoneyProblem(pi({ ...wonCharge, dispute: { status: "warning_closed" } })), null);
  assert.deepEqual(progress.intentMoneyProblem(pi(lostCharge)), { reason: "refunded", refundedCents: 20000, disputeLost: true });
  for (const s of ["warning_needs_response", "needs_response", "under_review", "warning_under_review"]) assert.equal(progress.intentMoneyProblem(pi(openCharge(s)))?.reason, "disputed", s);
  assert.equal(progress.intentMoneyProblem(pi(disputedCharge))?.reason, "disputed", "dispute not readable → open");
  assert.deepEqual(progress.DISPUTE_OPEN, ["warning_needs_response", "needs_response", "under_review", "warning_under_review"]);
  // the dispute is read from Stripe (the charge carries only `disputed`): newest wins, unreadable → unchanged
  const asked: string[] = [];
  const read = await progress.withDisputeStatus(pi({ ...disputedCharge, id: "ch_9" }), (charge: string) => { asked.push(charge); return [{ id: "dp_old", status: "lost", created: 1 }, { id: "dp_new", status: "won", created: 2 }]; });
  assert.deepEqual([asked, (read as any).latest_charge.dispute], [["ch_9"], { id: "dp_new", status: "won" }]);
  assert.equal(progress.intentMoneyProblem(read), null);
  const failed = await progress.withDisputeStatus(pi(disputedCharge), () => { throw Error("down"); });
  assert.equal(progress.intentMoneyProblem(failed)?.reason, "disputed");
  let called = false;
  await progress.withDisputeStatus(pi(okCharge), () => { called = true; return []; });
  assert.equal(called, false, "only a disputed charge is looked up");
  // the PMS wrapper attaches it to every PaymentIntent read
  const wrap = moduleFromSource("lib/stripe-dispute.ts", progressDep);
  const fake = { paymentIntents: { retrieve: async () => pi({ ...disputedCharge, id: "ch_w" }), list: async () => ({ data: [pi({ ...disputedCharge, id: "ch_w" })], has_more: false }), create: async () => pi(okCharge), capture: async () => pi(okCharge), cancel: async () => ({}) }, disputes: { list: async (p: any) => ({ data: p.charge === "ch_w" ? [{ id: "dp_w", status: "lost", created: 5 }] : [] }) } };
  const intents = wrap.disputeAwareIntents(fake as any);
  assert.equal((await intents.retrieve("pi_x")).latest_charge.dispute.status, "lost");
  assert.equal((await intents.list({})).data[0].latest_charge.dispute.status, "lost");
  // staff: won → «Η χρέωση έγινε» records it; lost → refused, «Δεν έγινε» without typing; open → PI_DISPUTED
  const t = await setup();
  for (const [ref, charge] of [["pi_r12_won", wonCharge], ["pi_r12_lost", lostCharge], ["pi_r12_open", openCharge()]] as const) {
    const b = await t.booking({ card: true });
    const op = await unknownOp(t, b.id, ref);
    const staff = staffIntents(t.state, [staffPi({ id: ref, status: "succeeded", amount_received: 20000, customer: null, created: 1, latest_charge: charge })]);
    const charged = unknownCharge.confirmUnknownCharged(t.tx, staff, { ownerId: o, actor: "7", bookingId: b.id, opId: op });
    if (ref === "pi_r12_won") {
      assert.equal((await charged).already, false);
      assert.deepEqual(await piLines(t, b.id), [[-20000, ref]]);
    } else if (ref === "pi_r12_lost") {
      await assert.rejects(charged, /PI_REFUNDED/);
      assert.equal((await unknownCharge.confirmUnknownNotCharged(t.tx, staff, { ownerId: o, actor: "7", bookingId: b.id, opId: op })).reason, "refunded", "no typing: the lost dispute is the proof");
      assert.deepEqual(await attemptStatuses(t, b.id), ["reviewed"], "no dispute hold after a lost dispute");
    } else {
      await assert.rejects(charged, /PI_DISPUTED/);
      assert.equal(await opStatus(t, op), "unknown");
    }
  }
  // the run: a held PaymentIntent whose dispute was won is recorded; a lost one stays for staff
  const r = await t.booking({ card: true });
  const rid = Number((await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pi_r12_runwon','payment','unknown',20000,$3) RETURNING id`, [o, r.id, Date.now()])).rows[0].id);
  const [u] = (await collection.unknownCardOperations(t.pool, o)).filter((x: any) => Number(x.id) === rid);
  assert.equal((await collection.resolveCardOperation(t.tx, fakeAutoStripe(t.state, { retrieve: () => ({ id: "pi_r12_runwon", status: "succeeded", amount_received: 20000, currency: "eur", latest_charge: lostCharge }) }), o, u)).kind, "refunded");
  assert.equal((await collection.resolveCardOperation(t.tx, fakeAutoStripe(t.state, { retrieve: () => ({ id: "pi_r12_runwon", status: "succeeded", amount_received: 20000, currency: "eur", latest_charge: wonCharge }) }), o, u)).kind, "succeeded");
  assert.deepEqual(await piLines(t, r.id), [[-20000, "pi_r12_runwon"]]);
  // one set of instructions everywhere: open → wait; won → «Η χρέωση έγινε»; lost → «Δεν έγινε χρέωση»
  const open = progress.moneyProblemText({ reason: "disputed" }, null);
  assert.match(open.el, /κερδισμένη → «Η χρέωση έγινε», χαμένη → «Δεν έγινε χρέωση»/);
  assert.match(open.en, /won → «Charge made», lost → «No charge»/);
  assert.match(progress.moneyProblemText({ reason: "refunded", refundedCents: 20000, disputeLost: true }, null).el, /χαμένη αμφισβήτηση.*«Δεν έγινε χρέωση» χωρίς πληκτρολόγηση/);
  for (const lang of ["el", "en"] as const) {
    const text = (pmsDictionaries as any)[lang]["stp.err.PI_DISPUTED"];
    assert.doesNotMatch(text, /folio|ΔΕΝ ΕΓΙΝΕ|NO CHARGE/, `${lang}: no manual folio line, no typed «no charge» for a won dispute`);
  }
  assert.match((pmsDictionaries as any).el["stp.err.PI_DISPUTED"], /αν κερδίσατε, πατήστε «Η χρέωση έγινε»/);
  const run = readFileSync("scripts/run-balance-collection.mjs", "utf8");
  assert.match(run, /https:\/\/api\.stripe\.com\/v1\/disputes\?/);
  assert.match(run, /withDisputeStatus\(/);
  assert.match(readFileSync("app/api/pms/reservations/[id]/stripe/route.ts", "utf8"), /disputeAwareIntents\(new Stripe\(credentials\.secretKey\)\)/);
  assert.match(readFileSync("app/api/webhooks/stripe/route.ts", "utf8"), /withDisputeStatus\(intent,disputeLister\(stripe\)\)/);
});

test("R12 LOW-3: the webhook answers 503 only for a passing Stripe failure; a PaymentIntent Stripe refuses for good, or a paid one without its charge, is a money hold (200)", async () => {
  const t = await setup();
  const stripeErr = (x: Record<string, unknown>) => Object.assign(Error("stripe"), x);
  for (const [i, err] of [stripeErr({ type: "StripeAPIError", statusCode: 500 }), stripeErr({ type: "StripeRateLimitError", statusCode: 429, code: "rate_limit" }), stripeErr({ type: "StripeConnectionError" }), Error("socket hang up")].entries()) {
    const b = await t.booking();
    const l = await t.link(b.id, { session: `cs_r12_t${i}` });
    const hook = webhookRoute(t, { type: "checkout.session.completed", data: { object: { ...session(b, l, { id: `cs_r12_t${i}`, pi: `pi_r12_t${i}` }), mode: "payment", status: "complete", payment_status: "paid" } } }, async () => { throw err; });
    assert.equal((await hook.post()).status, 503, `transient ${i}`);
    assert.equal(hook.calls.tx, 0);
  }
  for (const [i, err] of [stripeErr({ type: "StripeInvalidRequestError", statusCode: 404, code: "resource_missing" }), stripeErr({ type: "StripePermissionError", statusCode: 403 }), stripeErr({ type: "StripeAuthenticationError", statusCode: 401 })].entries()) {
    const b = await t.booking();
    const l = await t.link(b.id, { session: `cs_r12_p${i}` });
    const pi = `pi_r12_p${i}`;
    const hook = webhookRoute(t, { type: "checkout.session.completed", data: { object: { ...session(b, l, { id: `cs_r12_p${i}`, pi }), mode: "payment", status: "complete", payment_status: "paid" } } }, async () => { throw err; });
    const r = await hook.post();
    assert.equal(r.status, 200, `permanent ${i}`);
    assert.deepEqual([(await r.json()).problem], ["unverified"]);
    assert.equal((await t.row(`SELECT status FROM payment_transactions WHERE provider_reference=$1`, [pi])).status, "unknown");
    assert.deepEqual(await t.folioPayments(b.id), [], "never recorded as paid");
    assert.equal(await progress.moneyHeld(t.pool, o, b.id), true);
    assert.equal((await t.notes()).filter((n) => n.includes(pi) && n.includes("δεν μπόρεσε να επαληθευτεί")).length, 1);
    assert.equal((await (await hook.post()).json()).duplicate, true, "Stripe's retries change nothing");
  }
  // a paid balance page whose PaymentIntent comes back without its charge: held, not recorded clean
  const nb = await t.booking();
  const nl = await t.link(nb.id, { session: "cs_r12_nc" });
  const nc = webhookRoute(t, { type: "checkout.session.completed", data: { object: { ...session(nb, nl, { id: "cs_r12_nc", pi: "pi_r12_nc" }), mode: "payment", status: "complete", payment_status: "paid" } } }, async () => ({ id: "pi_r12_nc", status: "succeeded", amount_received: 20000, currency: "eur", latest_charge: "ch_1" }));
  assert.equal((await (await nc.post()).json()).problem, "unverified");
  assert.deepEqual(await t.folioPayments(nb.id), []);
  // the deposit: refused for good, or paid without its charge → the booking is confirmed with the deposit held
  const dep = (pi: string) => ({ type: "checkout.session.completed", data: { object: { id: `cs_${pi}`, mode: "payment", status: "complete", payment_status: "paid", amount_total: 40000, currency: "eur", payment_intent: pi, metadata: { owner_id: o, booking_session_id: "7" } } } });
  const gone = webhookRoute(t, dep("pi_r12_dg"), async () => { throw stripeErr({ type: "StripeInvalidRequestError", statusCode: 404, code: "resource_missing" }); });
  assert.equal((await gone.post()).status, 200);
  const ev = gone.calls.retrieved.find((x) => x[0] === "booking")![1];
  assert.deepEqual([ev.secured, ev.moneyProblem, ev.intent.id, ev.intent.unverified], ["paid", { reason: "unverified" }, "pi_r12_dg", true]);
  const bare = webhookRoute(t, dep("pi_r12_db"), async () => ({ id: "pi_r12_db", status: "succeeded", amount_received: 40000, currency: "eur", latest_charge: null }));
  assert.equal((await bare.post()).status, 200);
  assert.deepEqual(bare.calls.retrieved.find((x) => x[0] === "booking")![1].moneyProblem, { reason: "unverified" });
  // a lost dispute on the deposit is held like a full refund
  const lostDep = webhookRoute(t, dep("pi_r12_dl"), async () => ({ id: "pi_r12_dl", status: "succeeded", amount_received: 40000, currency: "eur", latest_charge: lostCharge }));
  await lostDep.post();
  assert.equal(lostDep.calls.retrieved.find((x) => x[0] === "booking")![1].moneyProblem.reason, "refunded");
});

test("R12 LOW-4: a staff «Χρέωση» during a dispute hold needs CONFIRM_DISPUTE_HOLD (server-enforced, panel prompt)", async () => {
  const t = await setup();
  const b = await t.booking({ card: true });
  await t.pool.query(`INSERT INTO balance_collection_attempts(owner_id,booking_id,amount_cents,status,provider_reference,created_at) VALUES($1,$2,15000,'dispute_hold','pi_r12_l4',$3)`, [o, b.id, Date.now()]);
  const intents = fakeIntents({}, t.state);
  await assert.rejects(cardCharge.chargeSavedCard(t.tx, intents, chargeInput(b.id, 10000)), /CONFIRM_DISPUTE_HOLD:15000/);
  assert.equal(intents.calls.created, 0);
  assert.equal((await cardCharge.chargeSavedCard(t.tx, intents, { ...chargeInput(b.id, 10000), confirmDisputeHold: true })).status, "succeeded");
  const route = readFileSync("app/api/pms/reservations/[id]/stripe/route.ts", "utf8");
  assert.match(route, /confirmDisputeHold: z\.boolean\(\)\.optional\(\)/);
  assert.match(route, /confirmDisputeHold: x\.confirmDisputeHold === true/);
  assert.match(route, /m\.startsWith\("CONFIRM_DISPUTE_HOLD:"\)/);
  const panel = readFileSync("app/pms/reservations/[id]/stripe-panel.tsx", "utf8");
  assert.match(panel, /code === "CONFIRM_DISPUTE_HOLD" && !\("confirmDisputeHold" in body\)/);
  assert.match(panel, /state\.dispute \? \{ action: "charge", amountCents: cents\(charge\), confirmDisputeHold: true \}/);
  for (const lang of ["el", "en"] as const) assert.match((pmsDictionaries as any)[lang]["stp.confirmChargeDispute"], /\{disputed\}[\s\S]*\{amount\}/);
  assert.match(readFileSync("scripts/payment-progress-core.mjs", "utf8"), /`CONFIRM_DISPUTE_HOLD`/);
});

test("R12 NITs: recordCardPayment never overwrites a settled row; settleProcessingIntent / settleFound never record without the charge; collectBooking re-reads a create answer without its charge", async () => {
  const t = await setup();
  for (const status of ["unknown", "reviewed", "failed"]) {
    const b = await t.booking();
    await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe',$3,'payment',$4,20000,$5)`, [o, b.id, `pi_r12_n_${status}`, status, Date.now()]);
    assert.equal(await t.tx((c) => collection.recordCardPayment(c, o, b.id, `pi_r12_n_${status}`, 20000, { description: "x", actor: "stripe" })), false, status);
    assert.equal((await t.row(`SELECT status FROM payment_transactions WHERE provider_reference=$1`, [`pi_r12_n_${status}`])).status, status);
    assert.deepEqual(await piLines(t, b.id), []);
  }
  // processing → succeeded without its charge object: stays processing (asked again next run)
  const p = await t.booking({ card: true });
  await t.tx((c) => collection.recordProcessing(c, o, p, "pi_r12_proc", 20000));
  const [row] = (await collection.processingPayments(t.pool, o)).filter((r: any) => r.provider_reference === "pi_r12_proc");
  assert.equal((await collection.settleProcessingIntent(t.tx, o, row, { id: "pi_r12_proc", status: "succeeded", amount_received: 20000, latest_charge: "ch_1", metadata: { kind: "balance_auto" } })).kind, "processing");
  assert.equal((await t.row(`SELECT status FROM payment_transactions WHERE provider_reference='pi_r12_proc'`, [])).status, "processing");
  // settleFound: a match listed without its charge object is not settled (the operation stays pending)
  const f = await t.booking({ card: true });
  const at = Date.now() - 30 * 60_000;
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pmsop_r12_nf','payment','pending',20000,$3)`, [o, f.id, at]);
  const bare = { ...fakeIntents({}, t.state), list: async () => ({ data: [{ id: "pi_r12_nf", status: "succeeded", amount_received: 20000, latest_charge: "ch_1", metadata: { pms_operation: "pmsop_r12_nf" } }], has_more: false }) };
  await assert.rejects(cardCharge.chargeSavedCard(t.tx, bare as any, chargeInput(f.id)), /STRIPE_UNREACHABLE/);
  assert.equal((await t.row(`SELECT status FROM payment_transactions WHERE provider_reference='pmsop_r12_nf'`, [])).status, "pending");
  assert.deepEqual(await piLines(t, f.id), []);
  // collectBooking: the create asks for its charge; an answer without it is re-read before recording
  const autoBody = (form: URLSearchParams) => ({ ok: true, status: 200, body: { id: "pi_r12_cb", status: "succeeded", amount_received: Number(form.get("amount")), latest_charge: "ch_1", metadata: { kind: "balance_auto" } } });
  const c1 = await t.booking({ card: true });
  const noRead = fakeAutoStripe(t.state, { create: autoBody });
  assert.equal((await collection.collectBooking(t.tx, noRead, o, c1.id)).kind, "pending", "not readable now: left pending for the next run");
  assert.equal(noRead.calls.forms[0].getAll("expand[]").includes("latest_charge"), true);
  assert.equal((await t.row(`SELECT status FROM payment_transactions WHERE booking_id=$1`, [c1.id])).status, "pending");
  assert.deepEqual(await piLines(t, c1.id), []);
  const c2 = await t.booking({ card: true });
  const refundedRead = fakeAutoStripe(t.state, { create: (form) => ({ ...autoBody(form), body: { ...autoBody(form).body, id: "pi_r12_cb2" } }), retrieve: () => ({ id: "pi_r12_cb2", status: "succeeded", amount_received: 20000, currency: "eur", latest_charge: refundedCharge, metadata: { kind: "balance_auto" } }) });
  await collection.collectBooking(t.tx, refundedRead, o, c2.id);
  assert.deepEqual([(await t.row(`SELECT status,provider_reference FROM payment_transactions WHERE booking_id=$1`, [c2.id])).status], ["unknown"], "refunded meanwhile: a money hold");
  assert.deepEqual(await piLines(t, c2.id), []);
  const c3 = await t.booking({ card: true });
  const cleanRead = fakeAutoStripe(t.state, { create: (form) => ({ ...autoBody(form), body: { ...autoBody(form).body, id: "pi_r12_cb3" } }), retrieve: () => ({ id: "pi_r12_cb3", status: "succeeded", amount_received: 20000, currency: "eur", latest_charge: okCharge, metadata: { kind: "balance_auto" } }) });
  assert.equal((await collection.collectBooking(t.tx, cleanRead, o, c3.id)).kind, "succeeded");
  assert.deepEqual(await piLines(t, c3.id), [[-20000, "pi_r12_cb3"]]);
});


// ───────────── review 13 ─────────────

const capturedClean = (id: string, x: Record<string, any> = {}) => ({ id, status: "succeeded", amount_received: 20000, currency: "eur", capture_method: "manual", latest_charge: okCharge, ...x });
const later = () => Date.now() + progress.CAPTURE_REREAD_AFTER_MS + 1000;
const authRow = async (t: Awaited<ReturnType<typeof setup>>, pi: string): Promise<Record<string, unknown>> => (await collection.openAuthorizationRows(t.pool, o)).find((r: any) => r.provider_reference === pi)!;
const authStatus = async (t: Awaited<ReturnType<typeof setup>>, pi: string) => String((await t.row(`SELECT status FROM payment_transactions WHERE provider_reference=$1`, [pi])).status);

test("R13 MED-1: a capture whose answer never arrived stays `capturing` — no auto-charge, no link, no guest checkout; a second press re-reads (no second capture); the run re-reads it by id and records it once", async () => {
  const t = await setup();
  const b = await heldBooking(t, "pi_r13_net");
  const net = captureIntents(t.state, { capture: () => { throw Object.assign(Error("socket hang up"), { type: "StripeConnectionError" }); } });
  await assert.rejects(cardCharge.captureAuthorization(t.tx, net, { ownerId: o, actor: "7", bookingId: b.id }), /CAPTURE_PENDING/);
  assert.equal(await authStatus(t, "pi_r13_net"), "capturing");
  assert.equal((await t.bookingRow(b.id)).stripe_authorization_ref, "pi_r13_net", "the PaymentIntent id is kept for the re-read");
  assert.deepEqual(await piLines(t, b.id), []);
  // every collection path sees money on its way
  assert.deepEqual(await t.tx((c) => collection.beginAutoCharge(c, o, b.id)), { kind: "skip", reason: "authorization" }, "the hourly run never charges the balance");
  assert.deepEqual(await t.tx((c) => collection.beginAutoCharge(c, o, b.id)), { kind: "skip", reason: "authorization" });
  assert.equal((await t.notes()).filter((n) => n.includes("Ανοιχτή εγγύηση κάρτας") && n.includes("δεν χρεώθηκε αυτόματα")).length, 1, "staff told once");
  assert.equal(await progress.paymentInProgress(t.pool, o, b.id), true);
  assert.equal(await progress.paymentReview(t.pool, o, b.id), "authorization");
  const hash = createHash("sha256").update("tok-r13").digest("hex");
  await t.link(b.id, { status: "active", session: null, hash });
  const sessions = fakeSessions(null);
  await assert.rejects(balancePayment.startBalanceCheckout(t.tx, sessions, { ownerId: o, origin: "https://booking.test", token: "tok-r13", tokenHash: hash }), /PAYMENT_UNDER_REVIEW/, "guest checkout refused");
  assert.equal(sessions.calls.created.length, 0);
  const bRow = await t.bookingRow(b.id);
  assert.equal(await t.tx((c) => collection.openPaymentRequest(c, o, { ...bRow, id: b.id } as any, 20000, "card_declined", { tokenHash: "h-r13", tokenSealed: "s", deadline: Date.now() + 1000 })), null, "no payment request");
  assert.equal((await t.tx((c) => progress.unknownChargeHold(c, o, b.id)))?.authorization, true, "no reminder link");
  await assert.rejects(cardCharge.chargeSavedCard(t.tx, fakeIntents({}, t.state), chargeInput(b.id)), /CAPTURE_PENDING/, "staff «Χρέωση» refused while the capture is unconfirmed");
  await assert.rejects(cardCharge.releaseAuthorization(t.tx, captureIntents(t.state, { capture: () => ({}) }), { ownerId: o, bookingId: b.id }), /CAPTURE_PENDING/);
  // staff press «Είσπραξη» again: Stripe asked first (once CAPTURE_REREAD_AFTER_MS passed), never a second capture
  const again = captureIntents(t.state, { capture: () => { throw Error("never a second capture"); } });
  await assert.rejects(cardCharge.captureAuthorization(t.tx, again, { ownerId: o, actor: "7", bookingId: b.id, amountCents: 15000, now: later() }), /CAPTURE_PENDING/);
  assert.deepEqual([again.calls.capture.length, again.calls.retrieve], [0, 1]);
  // the run: too fresh → left alone; then captured and clean → recorded once
  const row = await authRow(t, "pi_r13_net");
  const clean = fakeAutoStripe(t.state, { retrieve: () => capturedClean("pi_r13_net") });
  assert.equal((await collection.resolveAuthorization(t.tx, clean, o, row)).kind, "pending");
  assert.equal((await collection.resolveAuthorization(t.tx, clean, o, row, later())).kind, "succeeded");
  assert.equal((await collection.resolveAuthorization(t.tx, clean, o, row, later())).kind, "settled");
  assert.deepEqual(await piLines(t, b.id), [[-20000, "pi_r13_net"]]);
  assert.equal(Number((await t.bookingRow(b.id)).balance_cents), 0);
  assert.equal((await t.bookingRow(b.id)).stripe_authorization_ref, null);
  assert.equal(await authStatus(t, "pi_r13_net"), "succeeded");
  assert.equal(await progress.moneyHeld(t.pool, o, b.id), false);
  assert.ok((await t.notes()).some((n) => n.startsWith("Καταγράφηκε η είσπραξη της εγγύησης €200.00")));
  // a staff re-read finds it captured and clean: recorded once
  const c = await heldBooking(t, "pi_r13_staff");
  await assert.rejects(cardCharge.captureAuthorization(t.tx, captureIntents(t.state, { capture: () => { throw Object.assign(Error("timeout"), { type: "StripeAPIError", statusCode: 500 }); } }), { ownerId: o, actor: "7", bookingId: c.id }), /CAPTURE_PENDING/);
  const reread = captureIntents(t.state, { capture: () => { throw Error("never"); }, retrieve: () => capturedClean("pi_r13_staff") });
  assert.equal((await cardCharge.captureAuthorization(t.tx, reread, { ownerId: o, actor: "7", bookingId: c.id, now: later() })).action, "capture");
  assert.equal(reread.calls.capture.length, 0);
  assert.equal((await collection.resolveAuthorization(t.tx, fakeAutoStripe(t.state, { retrieve: () => capturedClean("pi_r13_staff") }), o, { ...(await t.row(`SELECT t.*,b.reference FROM payment_transactions t JOIN bookings b ON b.id=t.booking_id WHERE t.provider_reference='pi_r13_staff'`, [])), status: "capturing", created_at: 0, capture_sent_at: 0 })).kind, "settled", "the run then finds it recorded");
  assert.deepEqual(await piLines(t, c.id), [[-20000, "pi_r13_staff"]]);
  // a Stripe refusal (nothing captured) is offered again
  const d = await heldBooking(t, "pi_r13_refused");
  await assert.rejects(cardCharge.captureAuthorization(t.tx, captureIntents(t.state, { capture: () => { throw Object.assign(Error("amount_too_large"), { type: "StripeInvalidRequestError", code: "amount_too_large" }); } }), { ownerId: o, actor: "7", bookingId: d.id }), /amount_too_large/);
  assert.equal(await authStatus(t, "pi_r13_refused"), "authorized");
  // the route maps the new codes; the panel shows the unconfirmed capture
  const route = readFileSync("app/api/pms/reservations/[id]/stripe/route.ts", "utf8");
  for (const code of ["CAPTURE_PENDING", "CAPTURE_NOT_DONE", "CONFIRM_AUTHORIZATION_OPEN:", "CONFIRM_CAPTURE_EXCEEDS_BALANCE:"]) assert.ok(route.includes(`"${code}"`), code);
  const panel = readFileSync("app/pms/reservations/[id]/stripe-panel.tsx", "utf8");
  assert.match(panel, /code === "CONFIRM_AUTHORIZATION_OPEN" && !\("confirmAuthorizationOpen" in body\)/);
  assert.match(panel, /code === "CONFIRM_CAPTURE_EXCEEDS_BALANCE" && !\("confirmExceedsBalance" in body\)/);
  for (const lang of ["el", "en"] as const) for (const key of ["stp.err.CAPTURE_PENDING", "stp.err.CAPTURE_NOT_DONE", "stp.confirmChargeAuthorization", "stp.confirmCaptureExceeds", "stp.capturePending"]) assert.ok((pmsDictionaries as any)[lang][key], `${lang} ${key}`);
  assert.match((pmsDictionaries as any).el["stp.err.CAPTURE_PENDING"], /^Η είσπραξη της εγγύησης δεν επιβεβαιώθηκε — ελέγχεται αυτόματα/);
});

test("R13 MED-1: the re-read of a `capturing` hold — still held → `authorized` again (ref kept, staff may capture again); canceled → released; refunded → money hold", async () => {
  const t = await setup();
  const fail = () => captureIntents(t.state, { capture: () => { throw Error("network"); } });
  // run: still requires_capture → authorized, held amount restored
  const a = await heldBooking(t, "pi_r13_held");
  await assert.rejects(cardCharge.captureAuthorization(t.tx, fail(), { ownerId: o, actor: "7", bookingId: a.id, amountCents: 15000 }), /CAPTURE_PENDING/);
  assert.equal(Number((await t.row(`SELECT amount_cents FROM payment_transactions WHERE provider_reference='pi_r13_held'`, [])).amount_cents), 15000);
  const held = fakeAutoStripe(t.state, { retrieve: () => ({ id: "pi_r13_held", status: "requires_capture", amount: 20000, amount_capturable: 20000, latest_charge: okCharge }) });
  assert.equal((await collection.resolveAuthorization(t.tx, held, o, await authRow(t, "pi_r13_held"), later())).kind, "authorized");
  assert.deepEqual([await authStatus(t, "pi_r13_held"), Number((await t.row(`SELECT amount_cents FROM payment_transactions WHERE provider_reference='pi_r13_held'`, [])).amount_cents), (await t.bookingRow(a.id)).stripe_authorization_ref], ["authorized", 20000, "pi_r13_held"]);
  assert.deepEqual(await piLines(t, a.id), []);
  assert.deepEqual(await t.tx((c) => collection.beginAutoCharge(c, o, a.id)), { kind: "skip", reason: "authorization" }, "still an open hold");
  assert.equal((await collection.resolveAuthorization(t.tx, held, o, await authRow(t, "pi_r13_held"), later())).kind, "authorized", "an `authorized` row still held: nothing to do");
  // then captured normally
  const ok = captureIntents(t.state, { capture: () => capturedClean("pi_r13_held") });
  assert.equal((await cardCharge.captureAuthorization(t.tx, ok, { ownerId: o, actor: "7", bookingId: a.id })).action, "capture");
  assert.deepEqual(await piLines(t, a.id), [[-20000, "pi_r13_held"]]);
  // staff: a second press finds it still held → CAPTURE_NOT_DONE, no capture call, offered again
  const b = await heldBooking(t, "pi_r13_staffheld");
  await assert.rejects(cardCharge.captureAuthorization(t.tx, fail(), { ownerId: o, actor: "7", bookingId: b.id }), /CAPTURE_PENDING/);
  const look = captureIntents(t.state, { capture: () => { throw Error("never"); }, retrieve: () => ({ id: "pi_r13_staffheld", status: "requires_capture" }) });
  await assert.rejects(cardCharge.captureAuthorization(t.tx, look, { ownerId: o, actor: "7", bookingId: b.id, now: later() }), /CAPTURE_NOT_DONE/);
  assert.deepEqual([look.calls.capture.length, await authStatus(t, "pi_r13_staffheld")], [0, "authorized"]);
  // canceled (hold expired or released at Stripe) → released, collection goes on
  const c = await heldBooking(t, "pi_r13_cx");
  await assert.rejects(cardCharge.captureAuthorization(t.tx, fail(), { ownerId: o, actor: "7", bookingId: c.id }), /CAPTURE_PENDING/);
  assert.equal((await collection.resolveAuthorization(t.tx, fakeAutoStripe(t.state, { retrieve: () => ({ id: "pi_r13_cx", status: "canceled" }) }), o, await authRow(t, "pi_r13_cx"), later())).kind, "released");
  assert.deepEqual([await authStatus(t, "pi_r13_cx"), (await t.bookingRow(c.id)).stripe_authorization_ref], ["released", null]);
  assert.equal(await progress.paymentInProgress(t.pool, o, c.id), false);
  assert.equal((await t.tx((c2) => collection.beginAutoCharge(c2, o, c.id))).kind, "charge", "collection resumes");
  // an `authorized` hold that expired at Stripe is released by the run too (never blocks collection forever)
  const e = await heldBooking(t, "pi_r13_expired");
  assert.equal((await collection.resolveAuthorization(t.tx, fakeAutoStripe(t.state, { retrieve: () => ({ id: "pi_r13_expired", status: "canceled" }) }), o, await authRow(t, "pi_r13_expired"))).kind, "released");
  assert.equal(await progress.paymentReview(t.pool, o, e.id), null);
  // captured but refunded meanwhile → money hold (unknown), not recorded
  const f = await heldBooking(t, "pi_r13_ref");
  await assert.rejects(cardCharge.captureAuthorization(t.tx, fail(), { ownerId: o, actor: "7", bookingId: f.id }), /CAPTURE_PENDING/);
  assert.equal((await collection.resolveAuthorization(t.tx, fakeAutoStripe(t.state, { retrieve: () => capturedClean("pi_r13_ref", { latest_charge: partialCharge }) }), o, await authRow(t, "pi_r13_ref"), later())).kind, "unknown");
  assert.deepEqual([await authStatus(t, "pi_r13_ref"), (await t.bookingRow(f.id)).stripe_authorization_ref], ["unknown", null]);
  assert.deepEqual(await piLines(t, f.id), []);
  assert.deepEqual((await progress.unknownCardCharges(t.pool, o, f.id)).map((x: any) => x.reference), ["pi_r13_ref"]);
  // Stripe does not answer: stays capturing
  const g = await heldBooking(t, "pi_r13_down");
  await assert.rejects(cardCharge.captureAuthorization(t.tx, fail(), { ownerId: o, actor: "7", bookingId: g.id }), /CAPTURE_PENDING/);
  assert.equal((await collection.resolveAuthorization(t.tx, fakeAutoStripe(t.state, {}), o, await authRow(t, "pi_r13_down"), later())).kind, "pending");
  assert.equal(await authStatus(t, "pi_r13_down"), "capturing");
});

test("R13 MED-1: an open authorization (stay-wide) blocks the automatic charge, links and reminders; staff «Χρέωση» needs CONFIRM_AUTHORIZATION_OPEN; capture beyond the balance needs CONFIRM_CAPTURE_EXCEEDS_BALANCE", async () => {
  const t = await setup();
  const b = await heldBooking(t, "pi_r13_open");
  assert.equal(await progress.paymentInProgress(t.pool, o, b.id), true);
  assert.equal(await progress.paymentInProgress(t.pool, o, b.id, Date.now(), { authorization: false }), false);
  assert.deepEqual(await progress.openAuthorization(t.pool, o, b.id), { bookingId: b.id, reference: "pi_r13_open", amountCents: 20000, status: "authorized" });
  assert.deepEqual(await t.tx((c) => collection.beginAutoCharge(c, o, b.id)), { kind: "skip", reason: "authorization" });
  const bRow = await t.bookingRow(b.id);
  assert.equal(await t.tx((c) => collection.openPaymentRequest(c, o, { ...bRow, id: b.id } as any, 20000, "card_declined", { tokenHash: "h-r13o", tokenSealed: "s", deadline: Date.now() + 1000 })), null);
  assert.ok(await t.tx((c) => progress.unknownChargeHold(c, o, b.id)));
  assert.equal((await t.notes()).filter((n) => n.includes("δεν στάλθηκε σύνδεσμος πληρωμής") && n.includes("εγγύηση")).length, 1, "the reminder / link path tells staff once");
  await t.tx((c) => progress.unknownChargeHold(c, o, b.id));
  assert.equal((await t.notes()).filter((n) => n.includes("δεν στάλθηκε σύνδεσμος πληρωμής") && n.includes("εγγύηση")).length, 1);
  // a legacy hold carried only on the booking counts too
  const legacy = await t.booking({ card: true });
  await t.pool.query(`UPDATE bookings SET stripe_authorization_ref='pi_r13_legacy',stripe_authorized_cents=5000 WHERE id=$1`, [legacy.id]);
  assert.equal(await progress.paymentReview(t.pool, o, legacy.id), "authorization");
  // staff «Χρέωση»: confirmed first, then charged
  await assert.rejects(cardCharge.chargeSavedCard(t.tx, fakeIntents({}, t.state), chargeInput(b.id)), /CONFIRM_AUTHORIZATION_OPEN:20000/);
  assert.equal((await cardCharge.chargeSavedCard(t.tx, fakeIntents({}, t.state), { ...chargeInput(b.id, 5000), confirmAuthorizationOpen: true })).status, "succeeded");
  // capture: the stay now owes 15000 — capturing 20000 asks first
  await assert.rejects(cardCharge.captureAuthorization(t.tx, captureIntents(t.state, { capture: () => { throw Error("never"); } }), { ownerId: o, actor: "7", bookingId: b.id }), /CONFIRM_CAPTURE_EXCEEDS_BALANCE:15000/);
  assert.equal(await authStatus(t, "pi_r13_open"), "authorized", "nothing marked before staff confirm");
  const ok = captureIntents(t.state, { capture: () => capturedClean("pi_r13_open", { amount_received: 15000 }) });
  assert.equal((await cardCharge.captureAuthorization(t.tx, ok, { ownerId: o, actor: "7", bookingId: b.id, amountCents: 15000 })).action, "capture", "up to the balance: no question");
  assert.equal(Number((await t.bookingRow(b.id)).balance_cents), 0);
  const c = await heldBooking(t, "pi_r13_over");
  const over = captureIntents(t.state, { capture: () => capturedClean("pi_r13_over", { amount_received: 20000 }) });
  await t.pool.query(`UPDATE bookings SET balance_cents=10000 WHERE id=$1`, [c.id]);
  assert.equal((await cardCharge.captureAuthorization(t.tx, over, { ownerId: o, actor: "7", bookingId: c.id, confirmExceedsBalance: true })).action, "capture");
  // the guest pages show the guarantee text in every language
  const text = moduleFromSource("lib/payment-review-text.ts");
  for (const lang of ["el", "en", "fr", "de", "it", "es"]) {
    assert.ok(text.paymentReviewText(lang, "authorization") !== text.paymentReviewText(lang, "review"), lang);
    assert.ok(text.AUTHORIZATION_REVIEW_TEXT[lang]);
  }
  assert.match(text.paymentReviewText("el", "authorization"), /εγγύηση/);
  assert.match(readFileSync("app/pay-balance/payment-balance.tsx", "utf8"), /paymentReviewText\(lang,reviewReason\)/);
  assert.match(readFileSync("app/manage-booking/manage-booking.tsx", "utf8"), /paymentReviewText\(lang,d\.paymentReviewReason\)/);
  assert.match(readFileSync("app/api/public/pay-balance/route.ts", "utf8"), /reviewReason/);
  // the run's candidate query leaves the hold to beginAutoCharge (which tells staff)
  assert.match(readFileSync("scripts/run-balance-collection.mjs", "utf8"), /authorization: false \}\)/);
  assert.match(readFileSync("scripts/run-balance-collection.mjs", "utf8"), /openAuthorizationRows\(pool, owner\)/);
});

/** A three-room online booking secured by a card hold (27000 of 90000 authorized on the first room). */
async function threeRoomAuthorized(t: Awaited<ReturnType<typeof setup>>, pi: string, month = "09") {
  for (let i = 1; i <= 3; i++) await t.pool.query(`INSERT INTO rooms(id,owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,$2,$3,'double',2,1,10000,'available') ON CONFLICT DO NOTHING`, [i, o, `10${i}`]);
  const source = (await t.pool.query(`INSERT INTO booking_sessions(owner_id,token,guest_first_name,guest_last_name,guest_email,guest_phone,country,check_in,check_out,guests,rooms_count,room_allocations,room_key,room_subtotal_cents,total_cents,recovery_due_at,created_at,updated_at,room_prices_json,status,payable_cents)
    VALUES($1,$2,'Maria','K','maria@example.com','+30','GR',$5,$6,6,3,'[1,2,3]','double',90000,90000,0,$3,$3,$4,'payment_pending',27000) RETURNING *`, [o, `tok-${pi}`, Date.now(), JSON.stringify([{ roomId: 1, cents: 40000 }, { roomId: 2, cents: 30000 }, { roomId: 3, cents: 20000 }]), `2027-${month}-10`, `2027-${month}-14`])).rows[0];
  const first = await t.tx(async (c) => {
    const id = await fulfillment.fulfillBookingSession(c, o, source, { provider: "stripe", reference: pi, amountCents: 0, status: "authorized", authorizedCents: 27000, customerRef: "cus_1", paymentMethodRef: "pm_1" });
    await c.query(`UPDATE bookings SET stripe_authorization_ref=$1,stripe_authorized_cents=27000,stripe_authorized_at=$2 WHERE id=$3`, [pi, Date.now(), id]);
    return id;
  });
  const rooms = (await t.pool.query(`SELECT id FROM bookings WHERE booking_session_id=$1 ORDER BY id`, [source.id])).rows.map((r) => Number(r.id));
  return { source, first, rooms };
}

test("R13 LOW-1: a multi-room hold blocks every room; its clean capture is split per room (pi#n) as the held / unverified path does; the run leaves a multi-room capture to staff, told it is «η εγγύηση»", async () => {
  const t = await setup();
  const { first, rooms } = await threeRoomAuthorized(t, "pi_r13_multi");
  assert.equal(await authStatus(t, "pi_r13_multi"), "authorized");
  for (const r of rooms) {
    assert.equal(await progress.paymentReview(t.pool, o, r), "authorization", `room ${r}`);
    assert.deepEqual(await t.tx((c) => collection.beginAutoCharge(c, o, r)), { kind: "skip", reason: "authorization" });
  }
  await assert.rejects(cardCharge.chargeSavedCard(t.tx, fakeIntents({}, t.state), chargeInput(rooms[2], 1000)), /CONFIRM_AUTHORIZATION_OPEN:27000/, "a sibling room asks too");
  const ok = captureIntents(t.state, { capture: () => capturedClean("pi_r13_multi", { amount_received: 27000 }) });
  assert.equal((await cardCharge.captureAuthorization(t.tx, ok, { ownerId: o, actor: "7", bookingId: first })).action, "capture");
  assert.deepEqual(await Promise.all(rooms.map((r) => piLines(t, r))), [[[-12000, "pi_r13_multi#1"]], [[-9000, "pi_r13_multi#2"]], [[-6000, "pi_r13_multi#3"]]]);
  assert.deepEqual((await Promise.all(rooms.map((r) => t.bookingRow(r)))).map((b) => Number(b.balance_cents)), [28000, 21000, 14000]);
  assert.equal(await authStatus(t, "pi_r13_multi"), "succeeded");
  for (const r of rooms) assert.equal(await progress.paymentReview(t.pool, o, r), null);
  // the run: a multi-room capture found clean is not recorded on one room — a money hold, staff told it is the card hold
  const m = await threeRoomAuthorized(t, "pi_r13_multi2", "10");
  await assert.rejects(cardCharge.captureAuthorization(t.tx, captureIntents(t.state, { capture: () => { throw Error("network"); } }), { ownerId: o, actor: "7", bookingId: m.first }), /CAPTURE_PENDING/);
  const run = fakeAutoStripe(t.state, { retrieve: () => capturedClean("pi_r13_multi2", { amount_received: 27000, metadata: { booking_session_id: String(m.source.id) } }) });
  assert.equal((await collection.resolveAuthorization(t.tx, run, o, await authRow(t, "pi_r13_multi2"), later())).kind, "unknown");
  assert.equal(await authStatus(t, "pi_r13_multi2"), "unknown");
  for (const r of m.rooms) assert.deepEqual(await piLines(t, r), []);
  assert.equal((await t.notes()).filter((n) => n.includes("pi_r13_multi2") && n.startsWith("Η εγγύηση (δέσμευση κάρτας) €270.00") && n.includes("ανά δωμάτιο")).length, 1);
  // the next run's re-read of the hold does not tell again; staff record it split per room
  const [u] = (await collection.unknownCardOperations(t.pool, o)).filter((r: any) => r.provider_reference === "pi_r13_multi2");
  assert.equal((await collection.resolveCardOperation(t.tx, run, o, u)).kind, "unknown");
  assert.equal((await t.notes()).filter((n) => n.includes("pi_r13_multi2") && n.includes("ανά δωμάτιο")).length, 1);
  const staff = staffIntents(t.state, [staffPi(capturedClean("pi_r13_multi2", { amount: 27000, amount_received: 27000, metadata: { booking_session_id: String(m.source.id) } }))]);
  assert.equal((await unknownCharge.confirmUnknownCharged(t.tx, staff, { ownerId: o, actor: "5", bookingId: m.rooms[1], opId: Number(u.id) })).already, false);
  assert.deepEqual(await Promise.all(m.rooms.map((r) => piLines(t, r))), [[[-12000, "pi_r13_multi2#1"]], [[-9000, "pi_r13_multi2#2"]], [[-6000, "pi_r13_multi2#3"]]]);
  // a paid deposit keeps «η προκαταβολή» (resolveHeldIntent)
  const { intent } = await threeRoomHeldDeposit(t, "pi_r13_dep");
  const [d] = (await collection.unknownCardOperations(t.pool, o)).filter((r: any) => r.provider_reference === "pi_r13_dep");
  await collection.resolveCardOperation(t.tx, fakeAutoStripe(t.state, { retrieve: () => ({ ...intent, latest_charge: okCharge }) }), o, d);
  assert.ok((await t.notes()).some((n) => n.includes("pi_r13_dep") && n.startsWith("Η προκαταβολή €270.00")));
});

test("R13 LOW-2: sessionDepositShares leave cancelled rooms out (the rest split by their totals, own #n); all cancelled → on the booking itself", async () => {
  const t = await setup();
  const { first, rooms } = await threeRoomAuthorized(t, "pi_r13_shares");
  const shares = async (amount: number) => JSON.parse(JSON.stringify(await t.tx((c) => fulfillment.sessionDepositShares(c, o, first, amount))));
  assert.deepEqual(await shares(27000), [{ bookingId: rooms[0], cents: 12000, index: 0 }, { bookingId: rooms[1], cents: 9000, index: 1 }, { bookingId: rooms[2], cents: 6000, index: 2 }]);
  await t.pool.query(`UPDATE bookings SET status='cancelled' WHERE id=$1`, [rooms[1]]);
  assert.deepEqual(await shares(27000), [{ bookingId: rooms[0], cents: 18000, index: 0 }, { bookingId: rooms[2], cents: 9000, index: 2 }], "40000:20000 of the rooms still booked");
  await t.pool.query(`UPDATE bookings SET status='cancelled' WHERE id=$1`, [rooms[0]]);
  assert.deepEqual(await shares(27000), [{ bookingId: rooms[2], cents: 27000, index: 2 }]);
  await t.pool.query(`UPDATE bookings SET status='cancelled' WHERE id=$1`, [rooms[2]]);
  assert.equal(await shares(27000), null, "every room cancelled: recorded on the booking itself");
});

test("R13 NITs: dispute `prevented` is won (a refund still caught); release only from `authorized`; the booking-session index", async () => {
  assert.ok(progress.DISPUTE_WON.includes("prevented"));
  const prevented = { id: "pi_p", status: "succeeded", amount_received: 20000, currency: "eur", latest_charge: { amount_refunded: 0, refunded: false, disputed: true, dispute: { id: "dp", status: "prevented" } } };
  assert.equal(progress.disputeOutcome(prevented.latest_charge), "won");
  assert.equal(progress.intentMoneyProblem(prevented), null, "recordable");
  assert.equal(progress.intentMoneyProblem({ ...prevented, latest_charge: { ...prevented.latest_charge, amount_refunded: 20000, refunded: true } })?.reason, "refunded", "prevented by refunding: still a refund");
  const t = await setup();
  for (const status of ["capturing", "unknown", "succeeded"]) {
    const b = await heldBooking(t, `pi_r13_rel_${status}`);
    await t.pool.query(`UPDATE payment_transactions SET status=$2 WHERE provider_reference=$1`, [`pi_r13_rel_${status}`, status]);
    let cancelled = 0;
    const intents = { ...captureIntents(t.state, { capture: () => ({}) }), cancel: async () => { cancelled++; return {}; } };
    // (R14: a succeeded row only has its left-over reference cleared — `authorization_settled`)
    if (status === "succeeded") assert.deepEqual({ ...(await cardCharge.releaseAuthorization(t.tx, intents, { ownerId: o, bookingId: b.id })) }, { action: "authorization_settled", status });
    else await assert.rejects(cardCharge.releaseAuthorization(t.tx, intents, { ownerId: o, bookingId: b.id }), status === "capturing" ? /CAPTURE_PENDING/ : /PAYMENT_UNKNOWN/);
    assert.equal(cancelled, 0, `${status}: never released at Stripe`);
    assert.equal(await authStatus(t, `pi_r13_rel_${status}`), status);
  }
  const b = await heldBooking(t, "pi_r13_rel_ok");
  assert.equal((await cardCharge.releaseAuthorization(t.tx, captureIntents(t.state, { capture: () => ({}) }), { ownerId: o, bookingId: b.id })).action, "release");
  assert.deepEqual([await authStatus(t, "pi_r13_rel_ok"), (await t.bookingRow(b.id)).stripe_authorization_ref], ["released", null]);
  const idx = await t.row(`SELECT indexdef FROM pg_indexes WHERE indexname='idx_bookings_session'`, []);
  assert.match(String(idx?.indexdef), /\(owner_id, booking_session_id\) WHERE \(booking_session_id IS NOT NULL\)/);
});

// ───────────── review 14 ─────────────

const notFound = () => Object.assign(Error("No such payment_intent"), { type: "StripeInvalidRequestError", code: "resource_missing", statusCode: 404 });
const r14Row = async (t: Awaited<ReturnType<typeof setup>>, pi: string) => t.row(`SELECT id,status,amount_cents,created_at,capture_sent_at FROM payment_transactions WHERE provider_reference=$1`, [pi]);

test("R14 MED-1 → R15: a PaymentIntent Stripe no longer finds (404 + resource_missing only) → `missing`: the hold becomes a money hold with the account notice — staff press (authorized + capturing) and the run (authorized + capturing)", async () => {
  assert.equal(progress.authorizationVerdict(progress.missingIntent("pi_x"), "pi_x"), "missing");
  assert.equal(progress.authorizationVerdict(progress.missingIntent("pi_y"), "pi_x"), "wait");
  for (const e of [notFound(), { statusCode: 404, code: "resource_missing" }]) assert.equal(progress.stripeReadMissing(e), true);
  // R15: a permission / authentication refusal, or a 404 without resource_missing, says nothing about the payment
  for (const e of [{ type: "StripePermissionError", statusCode: 403 }, { statusCode: 403 }, { statusCode: 404 }, { code: "resource_missing" }, { type: "StripeConnectionError" }, { statusCode: 500 }, { statusCode: 401 }, { type: "StripeRateLimitError", statusCode: 429 }, null]) assert.equal(progress.stripeReadMissing(e), false, JSON.stringify(e));
  const t = await setup();
  const accountNote = (pi: string) => t.notes().then((n) => n.filter((x) => x.includes(pi) && x.includes(progress.PAYMENT_MISSING_NOTICE.el)).length);
  // staff «Είσπραξη» of an `authorized` hold: the capture answers 404
  const a = await heldBooking(t, "pi_r14_gone");
  await assert.rejects(cardCharge.captureAuthorization(t.tx, captureIntents(t.state, { capture: () => { throw notFound(); } }), { ownerId: o, actor: "7", bookingId: a.id }), /AUTHORIZATION_MISSING/);
  assert.deepEqual([(await r14Row(t, "pi_r14_gone")).status, (await t.bookingRow(a.id)).stripe_authorization_ref], ["unknown", null], "a money hold: the money may be under the other account");
  assert.deepEqual((await progress.unknownCardCharges(t.pool, o, a.id)).map((x: any) => x.reference), ["pi_r14_gone"]);
  assert.equal(await accountNote("pi_r14_gone"), 1);
  assert.deepEqual(await piLines(t, a.id), [], "nothing posted");
  // staff re-read of a `capturing` hold: the retrieve answers 404
  const b = await heldBooking(t, "pi_r14_gone_cap");
  await assert.rejects(cardCharge.captureAuthorization(t.tx, captureIntents(t.state, { capture: () => { throw Error("network"); } }), { ownerId: o, actor: "7", bookingId: b.id }), /CAPTURE_PENDING/);
  await assert.rejects(cardCharge.captureAuthorization(t.tx, captureIntents(t.state, { capture: () => { throw Error("never"); }, retrieve: () => { throw notFound(); } }), { ownerId: o, actor: "7", bookingId: b.id, now: later() }), /AUTHORIZATION_MISSING/);
  assert.deepEqual([(await r14Row(t, "pi_r14_gone_cap")).status, (await t.bookingRow(b.id)).stripe_authorization_ref], ["unknown", null]);
  // the run: an `authorized` and a `capturing` hold Stripe does not find → money hold, once
  const c = await heldBooking(t, "pi_r14_run_auth");
  const d = await heldBooking(t, "pi_r14_run_cap");
  await assert.rejects(cardCharge.captureAuthorization(t.tx, captureIntents(t.state, { capture: () => { throw Error("network"); } }), { ownerId: o, actor: "7", bookingId: d.id }), /CAPTURE_PENDING/);
  const missing = fakeAutoStripe(t.state, { retrieve: (id) => progress.missingIntent(id) });
  for (const pi of ["pi_r14_run_auth", "pi_r14_run_cap"]) {
    assert.equal((await collection.resolveAuthorization(t.tx, missing, o, await authRow(t, pi), later())).kind, "unknown", pi);
    assert.equal((await r14Row(t, pi)).status, "unknown");
    assert.equal(await accountNote(pi), 1);
  }
  assert.equal((await t.bookingRow(c.id)).stripe_authorization_ref, null);
  assert.equal(await progress.paymentReview(t.pool, o, c.id), "review", "held for staff (no link, no auto-charge) — not released");
  assert.equal(await authStatus(t, "pi_r14_run_auth"), "unknown");
  // the run's Stripe client answers «missing» only when asked (card holds) and only for 404 + the body's resource_missing;
  // 401 / 403 → forbidden (waits); other reads stay «no answer»
  const run = readFileSync("scripts/run-balance-collection.mjs", "utf8");
  assert.match(run, /async retrieveIntent\(id, \{ reportMissing = false \} = \{\}\)[\s\S]{0,800}code: body\?\.error\?\.code[\s\S]{0,200}stripeReadMissing\(answer\) \? missingIntent\(id\) : stripeReadForbidden\(answer\) \? forbiddenIntent\(id\) : null/);
  assert.match(readFileSync("scripts/balance-collection-db.mjs", "utf8"), /stripe\.retrieveIntent\(ref, \{ reportMissing: true \}\)/);
});

test("R14 escape «Κλείσιμο ελέγχου»: typed ΚΛΕΙΣΙΜΟ / CLOSE, only after a definitive Stripe read (missing / over without money); money kept → refused (record it); open or no answer → refused; audited route + panel", async () => {
  const t = await setup();
  const gone = () => captureIntents(t.state, { capture: () => { throw Error("never"); }, retrieve: () => { throw notFound(); } });
  // the money hold left by MED-1
  const a = await heldBooking(t, "pi_r14_esc");
  await assert.rejects(cardCharge.captureAuthorization(t.tx, captureIntents(t.state, { capture: () => { throw notFound(); } }), { ownerId: o, actor: "7", bookingId: a.id }), /AUTHORIZATION_MISSING/);
  const opId = Number((await r14Row(t, "pi_r14_esc")).id);
  await assert.rejects(unknownCharge.closeCheck(t.tx, gone(), { ownerId: o, actor: "7", bookingId: a.id, opId }), /CONFIRM_CLOSE_CHECK/);
  await assert.rejects(unknownCharge.closeCheck(t.tx, gone(), { ownerId: o, actor: "7", bookingId: a.id, opId, confirmText: "ΔΕΝ ΕΓΙΝΕ" }), /CONFIRM_CLOSE_CHECK/);
  await assert.rejects(unknownCharge.closeCheck(t.tx, null, { ownerId: o, actor: "7", bookingId: a.id, opId, confirmText: "κλείσιμο" }), /STRIPE_UNREACHABLE/, "a fresh Stripe read is required");
  await assert.rejects(unknownCharge.closeCheck(t.tx, captureIntents(t.state, { capture: () => ({}) }), { ownerId: o, actor: "7", bookingId: a.id, opId, confirmText: "κλείσιμο" }), /STRIPE_UNREACHABLE/, "no answer is not definitive");
  // the account came back: Stripe shows the money kept → refused, recorded instead
  await assert.rejects(unknownCharge.closeCheck(t.tx, captureIntents(t.state, { capture: () => ({}), retrieve: () => capturedClean("pi_r14_esc") }), { ownerId: o, actor: "7", bookingId: a.id, opId, confirmText: "close" }), /CLOSE_CHECK_MONEY:pi_r14_esc/);
  // R15: a capture Stripe no longer finds may have gone through under a previous account — a second acknowledgement,
  // then the stay's automatic collection is paused (close_hold) until «Άρση»
  await assert.rejects(unknownCharge.closeCheck(t.tx, gone(), { ownerId: o, actor: "7", bookingId: a.id, opId, confirmText: " κλεΙσιμο " }), /CONFIRM_CLOSE_CAPTURE/);
  assert.equal((await r14Row(t, "pi_r14_esc")).status, "unknown");
  assert.deepEqual({ ...(await unknownCharge.closeCheck(t.tx, gone(), { ownerId: o, actor: "7", bookingId: a.id, opId, confirmText: " κλεΙσιμο ", confirmCapture: true })) }, { closed: true, reason: "missing", paused: true });
  assert.equal((await r14Row(t, "pi_r14_esc")).status, "reviewed");
  assert.equal(await progress.moneyHeld(t.pool, o, a.id), true, "paused until staff lift it");
  await unknownCharge.releaseDisputeHold(t.pool, o, a.id, "7");
  assert.equal(await progress.moneyHeld(t.pool, o, a.id), false, "the stay is free again");
  assert.equal(Number((await t.row(`SELECT count(*)::int AS n FROM balance_collection_attempts WHERE booking_id=$1 AND status='unknown'`, [a.id])).n), 0);
  assert.ok((await t.notes()).some((n) => n.startsWith("«Κλείσιμο ελέγχου»: €200.00") && n.includes("χρήστης #7") && n.includes("δεν καταχωρήθηκε πληρωμή")));
  assert.deepEqual(await piLines(t, a.id), []);
  await assert.rejects(unknownCharge.closeCheck(t.tx, gone(), { ownerId: o, actor: "7", bookingId: a.id, opId, confirmText: "CLOSE" }), /NOT_UNKNOWN/);
  // an open card hold (authorized): still held → refused (release it); canceled → closed; clean capture → refused
  const b = await heldBooking(t, "pi_r14_esc_auth");
  const read = (r: any) => captureIntents(t.state, { capture: () => ({}), retrieve: () => r });
  await assert.rejects(unknownCharge.closeCheck(t.tx, read({ id: "pi_r14_esc_auth", status: "requires_capture" }), { ownerId: o, actor: "7", bookingId: b.id, confirmText: "CLOSE" }), /CLOSE_CHECK_OPEN/);
  await assert.rejects(unknownCharge.closeCheck(t.tx, read(capturedClean("pi_r14_esc_auth")), { ownerId: o, actor: "7", bookingId: b.id, confirmText: "CLOSE" }), /CLOSE_CHECK_MONEY:pi_r14_esc_auth/);
  await assert.rejects(unknownCharge.closeCheck(t.tx, read(capturedClean("pi_r14_esc_auth", { latest_charge: openCharge() })), { ownerId: o, actor: "7", bookingId: b.id, confirmText: "CLOSE" }), /CLOSE_CHECK_OPEN/, "an open dispute is not over");
  assert.equal((await unknownCharge.closeCheck(t.tx, read(capturedClean("pi_r14_esc_auth", { latest_charge: refundedCharge })), { ownerId: o, actor: "7", bookingId: b.id, confirmText: "CLOSE" })).reason, "terminal", "fully refunded: no money kept");
  assert.deepEqual([await authStatus(t, "pi_r14_esc_auth"), (await t.bookingRow(b.id)).stripe_authorization_ref], ["reviewed", null]);
  assert.equal(await progress.paymentInProgress(t.pool, o, b.id), false);
  // a capturing hold and a reference alone (no row) Stripe does not find
  const c = await heldBooking(t, "pi_r14_esc_cap");
  await assert.rejects(cardCharge.captureAuthorization(t.tx, captureIntents(t.state, { capture: () => { throw Error("network"); } }), { ownerId: o, actor: "7", bookingId: c.id }), /CAPTURE_PENDING/);
  assert.equal((await unknownCharge.closeCheck(t.tx, read({ id: "pi_r14_esc_cap", status: "canceled" }), { ownerId: o, actor: "7", bookingId: c.id, confirmText: "close" })).reason, "terminal");
  assert.equal(await authStatus(t, "pi_r14_esc_cap"), "reviewed");
  const d = await t.booking({ card: true });
  await t.pool.query(`UPDATE bookings SET stripe_authorization_ref='pi_r14_esc_ref',stripe_authorized_cents=9000,stripe_authorized_at=$2 WHERE id=$1`, [d.id, Date.now()]);
  assert.equal((await unknownCharge.closeCheck(t.tx, gone(), { ownerId: o, actor: "7", bookingId: d.id, confirmText: "ΚΛΕΙΣΙΜΟ" })).reason, "missing");
  assert.equal((await t.bookingRow(d.id)).stripe_authorization_ref, null);
  assert.equal(await progress.openAuthorization(t.pool, o, d.id), null);
  // an unknown operation: a complete lookup without a live match → closed; a live match → refused
  const e = await t.booking({ card: true });
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pmsop_r14','payment','unknown',20000,$3)`, [o, e.id, Date.now() - 3_600_000]);
  const eOp = Number((await r14Row(t, "pmsop_r14")).id);
  await assert.rejects(unknownCharge.closeCheck(t.tx, fakeIntents({ list: () => [{ id: "pi_r14_live", status: "succeeded", amount_received: 20000, currency: "eur", metadata: { pms_operation: "pmsop_r14" }, created: Math.floor(Date.now() / 1000) }] }, t.state), { ownerId: o, actor: "7", bookingId: e.id, opId: eOp, confirmText: "CLOSE" }), /CLOSE_CHECK_MONEY:pi_r14_live/);
  await assert.rejects(unknownCharge.closeCheck(t.tx, fakeIntents({ list: () => null }, t.state), { ownerId: o, actor: "7", bookingId: e.id, opId: eOp, confirmText: "CLOSE" }), /STRIPE_UNREACHABLE/);
  assert.equal((await unknownCharge.closeCheck(t.tx, fakeIntents({ list: () => [] }, t.state), { ownerId: o, actor: "7", bookingId: e.id, opId: eOp, confirmText: "CLOSE" })).reason, "terminal");
  assert.equal((await r14Row(t, "pmsop_r14")).status, "reviewed");
  // a reference Stripe cannot read definitively (a Checkout session id): «Δεν έγινε χρέωση» is its path
  const f = await t.booking({ card: true });
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','cs_r14','payment','unknown',20000,$3)`, [o, f.id, Date.now()]);
  await assert.rejects(unknownCharge.closeCheck(t.tx, fakeIntents({}, t.state), { ownerId: o, actor: "7", bookingId: f.id, opId: Number((await r14Row(t, "cs_r14")).id), confirmText: "CLOSE" }), /CLOSE_CHECK_NOT_DEFINITIVE/);
  // the route: folios.write + trusted origin (the POST), audited, Stripe required; the panel offers it with a typed prompt
  const route = readFileSync("app/api/pms/reservations/[id]/stripe/route.ts", "utf8");
  assert.match(route, /z\.literal\("check_close"\), opId: z\.number\(\)\.int\(\)\.positive\(\)\.optional\(\), confirmText/);
  assert.match(route, /requireApiUser\("folios\.write"\)[\s\S]*assertTrustedOrigin\(request\)[\s\S]*PAYMENT_NOT_CONFIGURED[\s\S]*x\.action === "check_close"[\s\S]*closeCheck\(/);
  assert.match(route, /export const POST = audited\("reservation_payment", handlePOST/);
  for (const code of ["AUTHORIZATION_MISSING", "CONFIRM_CLOSE_CHECK", "CLOSE_CHECK_OPEN", "CLOSE_CHECK_NOT_DEFINITIVE"]) assert.ok(route.includes(`"${code}"`), code);
  assert.ok(route.includes(`m.startsWith("CLOSE_CHECK_MONEY:")`));
  const panel = readFileSync("app/pms/reservations/[id]/stripe-panel.tsx", "utf8");
  assert.equal((panel.match(/onClick=\{\(\) => closeCheck\(/g) ?? []).length, 2, "one escape on each money hold and on the card hold");
  assert.match(panel, /prompt\(t\("stp\.closeCheck\.typeConfirm"/);
  for (const lang of ["el", "en"] as const) for (const key of ["stp.closeCheck", "stp.closeCheck.typeConfirm", "stp.done.check_close", "stp.err.CONFIRM_CLOSE_CHECK", "stp.err.CLOSE_CHECK_MONEY", "stp.err.CLOSE_CHECK_OPEN", "stp.err.CLOSE_CHECK_NOT_DEFINITIVE", "stp.err.AUTHORIZATION_MISSING"]) assert.ok((pmsDictionaries as any)[lang][key], `${lang} ${key}`);
  assert.match((pmsDictionaries as any).el["stp.closeCheck.typeConfirm"], /ΚΛΕΙΣΙΜΟ/);
  assert.match((pmsDictionaries as any).en["stp.closeCheck.typeConfirm"], /CLOSE/);
});

test("R14 MED-2: releasing a hold Stripe refuses to cancel (expired / captured / gone) re-reads it — canceled → released; captured clean → recorded; refunded → money hold; 404 → money hold; still held → Stripe's error", async () => {
  const t = await setup();
  const unexpected = () => Object.assign(Error("This PaymentIntent's status is canceled"), { type: "StripeInvalidRequestError", code: "payment_intent_unexpected_state", statusCode: 400 });
  const releasing = (cancel: () => any, retrieve?: (id: string) => any) => ({ ...captureIntents(t.state, { capture: () => { throw Error("never"); }, retrieve }), cancel: async () => { assert.equal(t.state.inTx, false); return cancel(); } });
  const a = await heldBooking(t, "pi_r14_rel_exp");
  assert.equal((await cardCharge.releaseAuthorization(t.tx, releasing(() => { throw unexpected(); }, (id) => ({ id, status: "canceled" })), { ownerId: o, bookingId: a.id })).action, "release");
  assert.deepEqual([await authStatus(t, "pi_r14_rel_exp"), (await t.bookingRow(a.id)).stripe_authorization_ref], ["released", null]);
  const b = await heldBooking(t, "pi_r14_rel_cap");
  assert.deepEqual({ ...(await cardCharge.releaseAuthorization(t.tx, releasing(() => { throw unexpected(); }, (id) => capturedClean(id)), { ownerId: o, bookingId: b.id, actor: "7" })) }, { action: "capture", foundCaptured: true });
  assert.deepEqual(await piLines(t, b.id), [[-20000, "pi_r14_rel_cap"]], "captured outside the PMS: recorded, never released");
  assert.equal((await t.bookingRow(b.id)).stripe_authorization_ref, null);
  const c = await heldBooking(t, "pi_r14_rel_ref");
  await assert.rejects(cardCharge.releaseAuthorization(t.tx, releasing(() => { throw unexpected(); }, (id) => capturedClean(id, { latest_charge: partialCharge })), { ownerId: o, bookingId: c.id }), /PAYMENT_UNKNOWN/);
  assert.equal(await authStatus(t, "pi_r14_rel_ref"), "unknown");
  const d = await heldBooking(t, "pi_r14_rel_gone");
  await assert.rejects(cardCharge.releaseAuthorization(t.tx, releasing(() => { throw notFound(); }, () => { throw notFound(); }), { ownerId: o, bookingId: d.id }), /AUTHORIZATION_MISSING/);
  assert.deepEqual([await authStatus(t, "pi_r14_rel_gone"), (await t.bookingRow(d.id)).stripe_authorization_ref], ["unknown", null]);
  const e = await heldBooking(t, "pi_r14_rel_held");
  await assert.rejects(cardCharge.releaseAuthorization(t.tx, releasing(() => { throw Object.assign(Error("rate"), { type: "StripeRateLimitError", statusCode: 429 }); }, (id) => ({ id, status: "requires_capture" })), { ownerId: o, bookingId: e.id }), /rate/);
  await assert.rejects(cardCharge.releaseAuthorization(t.tx, releasing(() => { throw Error("network"); }), { ownerId: o, bookingId: e.id }), /network/, "no answer: Stripe's error");
  assert.deepEqual([await authStatus(t, "pi_r14_rel_held"), (await t.bookingRow(e.id)).stripe_authorization_ref], ["authorized", "pi_r14_rel_held"]);
  // the run re-reads a reference alone (no authorized / capturing row) too
  const f = await t.booking({ card: true });
  await t.pool.query(`UPDATE bookings SET stripe_authorization_ref='pi_r14_refonly',stripe_authorized_cents=20000,stripe_authorized_at=$2 WHERE id=$1`, [f.id, Date.now()]);
  const refOnly = await authRow(t, "pi_r14_refonly");
  assert.ok(refOnly && refOnly.id === null, "listed by its reference");
  assert.equal((await collection.resolveAuthorization(t.tx, fakeAutoStripe(t.state, { retrieve: (id) => ({ id, status: "requires_capture" }) }), o, refOnly)).kind, "authorized");
  assert.equal(await t.row(`SELECT 1 FROM payment_transactions WHERE provider_reference='pi_r14_refonly'`, []), undefined, "still held: nothing written");
  assert.equal((await collection.resolveAuthorization(t.tx, fakeAutoStripe(t.state, { retrieve: (id) => ({ id, status: "canceled" }) }), o, refOnly)).kind, "released");
  assert.deepEqual([await authStatus(t, "pi_r14_refonly"), (await t.bookingRow(f.id)).stripe_authorization_ref], ["released", null]);
  const g = await t.booking({ card: true });
  await t.pool.query(`UPDATE bookings SET stripe_authorization_ref='pi_r14_refonly_cap',stripe_authorized_cents=20000,stripe_authorized_at=$2 WHERE id=$1`, [g.id, Date.now()]);
  assert.equal((await collection.resolveAuthorization(t.tx, fakeAutoStripe(t.state, { retrieve: (id) => capturedClean(id) }), o, await authRow(t, "pi_r14_refonly_cap"))).kind, "succeeded");
  assert.deepEqual(await piLines(t, g.id), [[-20000, "pi_r14_refonly_cap"]]);
  const h = await t.booking({ card: true });
  await t.pool.query(`UPDATE bookings SET stripe_authorization_ref='pi_r14_refonly_gone',stripe_authorized_cents=20000,stripe_authorized_at=$2 WHERE id=$1`, [h.id, Date.now()]);
  assert.equal((await collection.resolveAuthorization(t.tx, fakeAutoStripe(t.state, { retrieve: (id) => progress.missingIntent(id) }), o, await authRow(t, "pi_r14_refonly_gone"))).kind, "unknown");
  assert.deepEqual([await authStatus(t, "pi_r14_refonly_gone"), (await t.bookingRow(h.id)).stripe_authorization_ref], ["unknown", null]);
  // a settled row whose reference was left: cleared by the run without asking Stripe
  const k = await heldBooking(t, "pi_r14_left");
  await t.pool.query(`UPDATE payment_transactions SET status='succeeded' WHERE provider_reference='pi_r14_left'`);
  const noCall = fakeAutoStripe(t.state, { retrieve: () => { throw Error("never asked"); } });
  assert.equal((await collection.resolveAuthorization(t.tx, noCall, o, await authRow(t, "pi_r14_left"))).kind, "settled");
  assert.equal((await t.bookingRow(k.id)).stripe_authorization_ref, null);
});

test("R14 MED-3: a capture keeps the row's created_at (the hold's time) and marks capture_sent_at; the run waits from capture_sent_at", async () => {
  const t = await setup();
  const b = await heldBooking(t, "pi_r14_time");
  const fiveDays = Date.now() - 5 * 86_400_000;
  await t.pool.query(`UPDATE payment_transactions SET created_at=$1 WHERE provider_reference='pi_r14_time'`, [fiveDays]);
  await assert.rejects(cardCharge.captureAuthorization(t.tx, captureIntents(t.state, { capture: () => { throw Error("network"); } }), { ownerId: o, actor: "7", bookingId: b.id }), /CAPTURE_PENDING/);
  const r = await r14Row(t, "pi_r14_time");
  assert.equal(Number(r.created_at), fiveDays, "created_at untouched");
  assert.ok(Number(r.capture_sent_at) >= Date.now() - 60_000, "capture_sent_at = now");
  const clean = fakeAutoStripe(t.state, { retrieve: () => capturedClean("pi_r14_time") });
  assert.equal((await collection.resolveAuthorization(t.tx, clean, o, await authRow(t, "pi_r14_time"))).kind, "pending", "the capture was just sent (an old created_at does not count)");
  assert.equal((await collection.resolveAuthorization(t.tx, clean, o, await authRow(t, "pi_r14_time"), later())).kind, "succeeded");
  assert.equal(Number((await r14Row(t, "pi_r14_time")).created_at), fiveDays);
  // a clean capture straight away keeps it too
  const c = await heldBooking(t, "pi_r14_time2");
  await t.pool.query(`UPDATE payment_transactions SET created_at=$1 WHERE provider_reference='pi_r14_time2'`, [fiveDays]);
  assert.equal((await cardCharge.captureAuthorization(t.tx, captureIntents(t.state, { capture: () => capturedClean("pi_r14_time2") }), { ownerId: o, actor: "7", bookingId: c.id })).action, "capture");
  assert.deepEqual([(await r14Row(t, "pi_r14_time2")).status, Number((await r14Row(t, "pi_r14_time2")).created_at)], ["succeeded", fiveDays]);
  assert.doesNotMatch(readFileSync("lib/pms-card-charge.ts", "utf8"), /status='capturing',amount_cents=\$2,created_at=/);
});

test("R14 MED-4: a capture while money is on its way or held asks first — card charge processing / unanswered or balance page open → CONFIRM_PAYMENT_IN_PROGRESS; unknown charge → CONFIRM_UNKNOWN_CHARGE; dispute hold → CONFIRM_DISPUTE_HOLD; confirmed → captured", async () => {
  const t = await setup();
  const ok = (pi: string) => captureIntents(t.state, { capture: () => capturedClean(pi) });
  const a = await heldBooking(t, "pi_r14_busy");
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pi_r14_proc','payment','processing',5000,$3)`, [o, a.id, Date.now()]);
  const none = captureIntents(t.state, { capture: () => { throw Error("never captured before staff confirm"); } });
  await assert.rejects(cardCharge.captureAuthorization(t.tx, none, { ownerId: o, actor: "7", bookingId: a.id }), /CONFIRM_PAYMENT_IN_PROGRESS:5000/);
  assert.equal(await authStatus(t, "pi_r14_busy"), "authorized", "nothing marked before staff confirm");
  await t.pool.query(`UPDATE payment_transactions SET status='pending',provider_reference='pmsop_r14_busy' WHERE provider_reference='pi_r14_proc'`);
  await assert.rejects(cardCharge.captureAuthorization(t.tx, none, { ownerId: o, actor: "7", bookingId: a.id }), /CONFIRM_PAYMENT_IN_PROGRESS:5000/, "an unanswered charge too");
  await t.pool.query(`UPDATE payment_transactions SET status='failed' WHERE provider_reference='pmsop_r14_busy'`);
  await t.link(a.id, { amount: 7000 });
  await assert.rejects(cardCharge.captureAuthorization(t.tx, none, { ownerId: o, actor: "7", bookingId: a.id }), /CONFIRM_PAYMENT_IN_PROGRESS:7000/, "the guest's balance page is open");
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pmsop_r14_unk','payment','unknown',3000,$3)`, [o, a.id, Date.now()]);
  await assert.rejects(cardCharge.captureAuthorization(t.tx, none, { ownerId: o, actor: "7", bookingId: a.id, confirmInProgress: true }), /CONFIRM_UNKNOWN_CHARGE:3000/);
  await t.pool.query(`INSERT INTO balance_collection_attempts(owner_id,booking_id,amount_cents,status,provider_reference,created_at) VALUES($1,$2,4000,'dispute_hold','pi_r14_dsp',$3)`, [o, a.id, Date.now()]);
  await assert.rejects(cardCharge.captureAuthorization(t.tx, none, { ownerId: o, actor: "7", bookingId: a.id, confirmInProgress: true, confirmUnknown: true }), /CONFIRM_DISPUTE_HOLD:4000/);
  assert.equal((await cardCharge.captureAuthorization(t.tx, ok("pi_r14_busy"), { ownerId: o, actor: "7", bookingId: a.id, confirmInProgress: true, confirmUnknown: true, confirmDisputeHold: true, confirmExceedsBalance: true })).action, "capture");
  // the route passes the confirmations, the panel asks with capture wording
  const route = readFileSync("app/api/pms/reservations/[id]/stripe/route.ts", "utf8");
  assert.match(route, /z\.literal\("capture"\)[^\n]*confirmInProgress: z\.boolean\(\)\.optional\(\), confirmUnknown: z\.boolean\(\)\.optional\(\), confirmDisputeHold: z\.boolean\(\)\.optional\(\)/);
  assert.match(route, /captureAuthorization\([^\n]*confirmInProgress: x\.confirmInProgress === true, confirmUnknown: x\.confirmUnknown === true, confirmDisputeHold: x\.confirmDisputeHold === true/);
  const panel = readFileSync("app/pms/reservations/[id]/stripe-panel.tsx", "utf8");
  for (const k of ["stp.confirmCaptureInProgress", "stp.confirmCaptureUnknown", "stp.confirmCaptureDispute"]) {
    assert.ok(panel.includes(`"${k}"`), k);
    for (const lang of ["el", "en"] as const) assert.ok((pmsDictionaries as any)[lang][k], `${lang} ${k}`);
  }
});

test("R14 LOWs: in-flight Stripe codes keep the capture `capturing`; a settled row with its reference left is cleared on capture / release; cancellation blocked by an open hold tells staff once; old holds of past stays are listed, not re-read; NITs", async () => {
  const t = await setup();
  // in-flight answers are not refusals: the capture may be at work at Stripe
  for (const [i, err] of [{ type: "StripeInvalidRequestError", code: "idempotency_key_in_use", statusCode: 409 }, { type: "StripeInvalidRequestError", code: "lock_timeout", statusCode: 429 }, { type: "StripeInvalidRequestError", code: "rate_limit", statusCode: 429 }, { type: "StripeIdempotencyError", statusCode: 409 }].entries()) {
    const b = await heldBooking(t, `pi_r14_inflight_${i}`);
    await assert.rejects(cardCharge.captureAuthorization(t.tx, captureIntents(t.state, { capture: () => { throw Object.assign(Error("busy"), err); } }), { ownerId: o, actor: "7", bookingId: b.id }), /CAPTURE_PENDING/, String(err.code ?? err.type));
    assert.equal(await authStatus(t, `pi_r14_inflight_${i}`), "capturing");
  }
  // a settled row with the reference left: cleared, a clear answer, Stripe never called
  for (const status of ["succeeded", "released", "reviewed"]) {
    for (const action of ["capture", "release"] as const) {
      const pi = `pi_r14_left_${status}_${action}`;
      const b = await heldBooking(t, pi);
      await t.pool.query(`UPDATE payment_transactions SET status=$2 WHERE provider_reference=$1`, [pi, status]);
      const never = { ...captureIntents(t.state, { capture: () => { throw Error("never"); } }), cancel: async () => { throw Error("never"); } };
      const r = action === "capture" ? await cardCharge.captureAuthorization(t.tx, never, { ownerId: o, actor: "7", bookingId: b.id }) : await cardCharge.releaseAuthorization(t.tx, never, { ownerId: o, bookingId: b.id });
      assert.deepEqual({ ...r }, { action: "authorization_settled", status }, `${action} ${status}`);
      assert.equal((await t.bookingRow(b.id)).stripe_authorization_ref, null);
      assert.equal(await authStatus(t, pi), status);
    }
  }
  // automatic cancellation waits for an open hold of the stay: staff told once per deadline
  const c = await t.booking({ deadline: Date.now() - 60_000 });
  await t.pool.query(`UPDATE bookings SET stripe_authorization_ref='pi_r14_cxl',stripe_authorized_cents=20000,stripe_authorized_at=$2 WHERE id=$1`, [c.id, Date.now()]);
  assert.equal(await t.tx((cl) => collection.cancelVerdict(cl, o, c.id)), "skip");
  assert.equal(await t.tx((cl) => collection.cancelVerdict(cl, o, c.id)), "skip");
  assert.equal((await t.notes()).filter((n) => n.startsWith("Ανοιχτή εγγύηση κάρτας") && n.includes("η αυτόματη ακύρωση")).length, 1);
  // old holds (over 30 days) of stays already over: not re-read by the run, one notice listing them
  const old = Date.now() - 40 * 86_400_000;
  const d = await heldBooking(t, "pi_r14_old");
  await t.pool.query(`UPDATE payment_transactions SET created_at=$1 WHERE provider_reference='pi_r14_old'`, [old]);
  await t.pool.query(`UPDATE bookings SET status='checked_out' WHERE id=$1`, [d.id]);
  await heldBooking(t, "pi_r14_old_future");
  await t.pool.query(`UPDATE payment_transactions SET created_at=$1 WHERE provider_reference='pi_r14_old_future'`, [old]);
  const refs = (await collection.openAuthorizationRows(t.pool, o)).map((r: any) => r.provider_reference);
  assert.ok(!refs.includes("pi_r14_old"), "an old hold of a past stay is not re-read");
  assert.ok(refs.includes("pi_r14_old_future"), "an old hold of a stay not over is still re-read");
  assert.equal(await collection.staleAuthorizationNotice(t.pool, o), 1);
  assert.equal(await collection.staleAuthorizationNotice(t.pool, o), 1);
  assert.equal((await t.notes()).filter((n) => n.startsWith("ΕΛΕΓΞΤΕ στο Stripe 1 παλιές εγγυήσεις κάρτας") && n.includes("pi_r14_old")).length, 1, "told once");
  assert.equal(await authStatus(t, "pi_r14_old"), "authorized", "never resolved automatically");
  assert.match(readFileSync("scripts/run-balance-collection.mjs", "utf8"), /if \(key\) await staleAuthorizationNotice\(pool, owner\)/);
  // NITs: the unused notice export is gone; CAPTURE_FAILED is a known error with el + en text
  assert.equal("CAPTURE_PENDING_NOTICE" in progress, false);
  assert.match(readFileSync("app/pms/reservations/[id]/stripe-panel.tsx", "utf8"), /"CAPTURE_FAILED"/);
  for (const lang of ["el", "en"] as const) assert.ok((pmsDictionaries as any)[lang]["stp.err.CAPTURE_FAILED"]);
});

// ---------------- Review 15: a permission refusal is never «missing»; closing a lost capture pauses collection ----------------

const forbidden = () => Object.assign(Error("The provided key does not have the required permissions"), { type: "StripePermissionError", statusCode: 403 });
const unknownRow = async (t: Awaited<ReturnType<typeof setup>>, pi: string): Promise<Record<string, unknown>> => (await collection.unknownCardOperations(t.pool, o)).find((r: any) => r.provider_reference === pi)!;

test("R15 MED-1: the run — a hold the key may not read (403) waits (never held, ref kept), staff told once a day; only 404 + resource_missing is «missing»", async () => {
  for (const e of [forbidden(), { statusCode: 401, type: "StripeAuthenticationError" }, { statusCode: 403 }]) assert.equal(progress.stripeReadForbidden(e), true);
  for (const e of [notFound(), { statusCode: 500 }, null]) assert.equal(progress.stripeReadForbidden(e), false);
  assert.equal(progress.authorizationVerdict(progress.forbiddenIntent("pi_x"), "pi_x"), "wait");
  assert.equal(progress.closeVerdict(progress.forbiddenIntent("pi_x"), "pi_x"), "wait");
  const t = await setup();
  const a = await heldBooking(t, "pi_r15_perm");
  const b = await heldBooking(t, "pi_r15_perm_cap");
  await assert.rejects(cardCharge.captureAuthorization(t.tx, captureIntents(t.state, { capture: () => { throw Error("network"); } }), { ownerId: o, actor: "7", bookingId: b.id }), /CAPTURE_PENDING/);
  const denied = fakeAutoStripe(t.state, { retrieve: (id) => progress.forbiddenIntent(id) });
  const day = later();
  assert.equal((await collection.resolveAuthorization(t.tx, denied, o, await authRow(t, "pi_r15_perm"), day)).kind, "authorized");
  assert.equal((await collection.resolveAuthorization(t.tx, denied, o, await authRow(t, "pi_r15_perm_cap"), day)).kind, "pending");
  assert.deepEqual([await authStatus(t, "pi_r15_perm"), (await t.bookingRow(a.id)).stripe_authorization_ref], ["authorized", "pi_r15_perm"], "not a money hold, still offered");
  assert.deepEqual([await authStatus(t, "pi_r15_perm_cap"), (await t.bookingRow(b.id)).stripe_authorization_ref], ["capturing", "pi_r15_perm_cap"]);
  assert.deepEqual(await progress.unknownCardCharges(t.pool, o, a.id), []);
  const permNotes = async () => (await t.notes()).filter((n) => n === progress.STRIPE_PERMISSION_NOTICE.el).length;
  assert.equal(await permNotes(), 1, "one notice per owner per day");
  await collection.resolveAuthorization(t.tx, denied, o, await authRow(t, "pi_r15_perm"), day + 86_400_000);
  assert.equal(await permNotes(), 2, "told again the next day");
  assert.match(progress.STRIPE_PERMISSION_NOTICE.el, /Το κλειδί Stripe δεν έχει δικαίωμα ανάγνωσης πληρωμών — ελέγξτε τις ρυθμίσεις/);
  // the wording names both accounts
  assert.match(progress.PAYMENT_MISSING_NOTICE.el, /τρέχοντα ή σε προηγούμενο λογαριασμό/);
  assert.match(progress.PAYMENT_MISSING_NOTICE.en, /current or a previous Stripe account/);
});

test("R15 MED-1: «Κλείσιμο ελέγχου» — 403 → STRIPE_PERMISSION (nothing closed); a missing capture needs CONFIRM_CLOSE_CAPTURE, then clears the deadline and pauses collection (close_hold) until «Άρση»", async () => {
  const t = await setup();
  const read = (r: () => any) => captureIntents(t.state, { capture: () => ({}), retrieve: r });
  // an open hold the key may not read: refused, untouched
  const a = await heldBooking(t, "pi_r15_cc_perm");
  await assert.rejects(unknownCharge.closeCheck(t.tx, read(() => { throw forbidden(); }), { ownerId: o, actor: "7", bookingId: a.id, confirmText: "CLOSE" }), /STRIPE_PERMISSION/);
  assert.deepEqual([await authStatus(t, "pi_r15_cc_perm"), (await t.bookingRow(a.id)).stripe_authorization_ref], ["authorized", "pi_r15_cc_perm"]);
  // a 404 without resource_missing is not definitive either
  await assert.rejects(unknownCharge.closeCheck(t.tx, read(() => { throw Object.assign(Error("Not found"), { statusCode: 404 }); }), { ownerId: o, actor: "7", bookingId: a.id, confirmText: "CLOSE" }), /STRIPE_UNREACHABLE/);
  // a `capturing` hold Stripe no longer finds
  const b = await heldBooking(t, "pi_r15_cc_cap");
  await t.pool.query(`UPDATE bookings SET balance_deadline_at=$2 WHERE id=$1`, [b.id, Date.now() - 60_000]);
  await assert.rejects(cardCharge.captureAuthorization(t.tx, captureIntents(t.state, { capture: () => { throw Error("network"); } }), { ownerId: o, actor: "7", bookingId: b.id }), /CAPTURE_PENDING/);
  await assert.rejects(unknownCharge.closeCheck(t.tx, read(() => { throw notFound(); }), { ownerId: o, actor: "7", bookingId: b.id, confirmText: "CLOSE" }), /CONFIRM_CLOSE_CAPTURE/);
  assert.equal(await authStatus(t, "pi_r15_cc_cap"), "capturing", "nothing closed before the second acknowledgement");
  assert.deepEqual({ ...(await unknownCharge.closeCheck(t.tx, read(() => { throw notFound(); }), { ownerId: o, actor: "7", bookingId: b.id, confirmText: "CLOSE", confirmCapture: true })) }, { closed: true, reason: "missing", paused: true });
  assert.deepEqual([await authStatus(t, "pi_r15_cc_cap"), (await t.bookingRow(b.id)).stripe_authorization_ref, (await t.bookingRow(b.id)).balance_deadline_at], ["reviewed", null, null]);
  // every guard is paused: automatic charge, links, cancellation, attempts; the panel shows it; staff told
  assert.deepEqual(await t.tx((c) => collection.beginAutoCharge(c, o, b.id)), { kind: "skip", reason: "dispute" });
  assert.ok((await t.notes()).some((n) => n.startsWith(progress.CLOSE_HOLD_NOTICE.el)), "the skip names the close hold");
  assert.equal((await t.tx((c) => progress.unknownChargeHold(c, o, b.id)))?.dispute, true);
  assert.equal(attemptAllowed([{ status: "close_hold", created_at: 0 }], Date.now()), false);
  await t.pool.query(`UPDATE bookings SET balance_deadline_at=$2 WHERE id=$1`, [b.id, Date.now() - 60_000]);
  assert.equal(await t.tx((c) => collection.cancelVerdict(c, o, b.id)), "skip");
  assert.equal((await unknownCharge.disputeHoldView(t.pool, o, b.id))?.kind, "close_hold");
  assert.ok((await t.notes()).some((n) => n.startsWith("«Κλείσιμο ελέγχου»") && n.includes("pi_r15_cc_cap") && n.includes("δεν καταχωρήθηκε πληρωμή") && n.includes("προηγούμενο λογαριασμό")));
  // «Άρση» lifts it
  assert.equal((await t.tx((c) => unknownCharge.releaseDisputeHold(c, o, b.id, "7"))).released, 1);
  assert.equal(await progress.disputeHold(t.pool, o, b.id), null);
  // a money hold made from a card hold whose capture was sent (the run found it missing): the same second acknowledgement
  // (R16: an `authorized` hold never captured is not — see «R16 NIT»)
  const c = await heldBooking(t, "pi_r15_cc_run");
  await assert.rejects(cardCharge.captureAuthorization(t.tx, captureIntents(t.state, { capture: () => { throw Error("network"); } }), { ownerId: o, actor: "7", bookingId: c.id }), /CAPTURE_PENDING/);
  assert.equal((await collection.resolveAuthorization(t.tx, fakeAutoStripe(t.state, { retrieve: (id) => progress.missingIntent(id) }), o, await authRow(t, "pi_r15_cc_run"), later())).kind, "unknown");
  const cOp = Number((await r14Row(t, "pi_r15_cc_run")).id);
  await assert.rejects(unknownCharge.closeCheck(t.tx, read(() => { throw notFound(); }), { ownerId: o, actor: "7", bookingId: c.id, opId: cOp, confirmText: "CLOSE" }), /CONFIRM_CLOSE_CAPTURE/);
  assert.equal((await unknownCharge.closeCheck(t.tx, read(() => { throw notFound(); }), { ownerId: o, actor: "7", bookingId: c.id, opId: cOp, confirmText: "CLOSE", confirmCapture: true })).paused, true);
  // a money hold that is not a card hold (e.g. a balance-link payment) and an authorized hold: no second acknowledgement
  const d = await t.booking({ card: true });
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pi_r15_cc_link','payment','unknown',20000,$3)`, [o, d.id, Date.now()]);
  assert.deepEqual({ ...(await unknownCharge.closeCheck(t.tx, read(() => { throw notFound(); }), { ownerId: o, actor: "7", bookingId: d.id, opId: Number((await r14Row(t, "pi_r15_cc_link")).id), confirmText: "CLOSE" })) }, { closed: true, reason: "missing" });
  assert.equal((await unknownCharge.closeCheck(t.tx, read(() => { throw notFound(); }), { ownerId: o, actor: "7", bookingId: a.id, confirmText: "CLOSE" })).reason, "missing");
  assert.equal(await progress.disputeHold(t.pool, o, a.id), null);
  // route + panel + texts
  const route = readFileSync("app/api/pms/reservations/[id]/stripe/route.ts", "utf8");
  assert.match(route, /z\.literal\("check_close"\)[^\n]*confirmCapture: z\.boolean\(\)\.optional\(\)/);
  assert.match(route, /closeCheck\([^\n]*confirmCapture: x\.confirmCapture === true/);
  for (const code of ["STRIPE_PERMISSION", "CONFIRM_CLOSE_CAPTURE"]) assert.ok(route.includes(`"${code}"`), code);
  const panel = readFileSync("app/pms/reservations/[id]/stripe-panel.tsx", "utf8");
  assert.match(panel, /code === "CONFIRM_CLOSE_CAPTURE" && !\("confirmCapture" in body\)[\s\S]{0,200}stp\.closeCheck\.confirmCapture/);
  assert.match(panel, /"STRIPE_PERMISSION"\]\.includes\(code\)/);
  assert.match(panel, /state\.dispute\.kind === "close_hold" \? "stp\.closeHold\.title"/);
  for (const lang of ["el", "en"] as const) for (const key of ["stp.err.STRIPE_PERMISSION", "stp.err.CONFIRM_CLOSE_CAPTURE", "stp.closeCheck.confirmCapture", "stp.closeHold.title", "stp.closeHold.help"]) assert.ok((pmsDictionaries as any)[lang][key], `${lang} ${key}`);
  assert.match((pmsDictionaries as any).el["stp.closeCheck.confirmCapture"], /προηγούμενο λογαριασμό Stripe/);
});

test("R15 MED-2: a capture refused with 403 is a refusal (authorized again, STRIPE_PERMISSION), never a money hold; re-read / release 403 too; a held row whose PaymentIntent is still requires_capture is handed back as an open hold", async () => {
  const t = await setup();
  const a = await heldBooking(t, "pi_r15_cap403");
  await assert.rejects(cardCharge.captureAuthorization(t.tx, captureIntents(t.state, { capture: () => { throw forbidden(); } }), { ownerId: o, actor: "7", bookingId: a.id }), /STRIPE_PERMISSION/);
  assert.deepEqual([await authStatus(t, "pi_r15_cap403"), (await t.bookingRow(a.id)).stripe_authorization_ref], ["authorized", "pi_r15_cap403"], "still capturable");
  assert.deepEqual(await progress.unknownCardCharges(t.pool, o, a.id), []);
  // a capturing hold whose re-read answers 403: stays capturing
  const b = await heldBooking(t, "pi_r15_reread403");
  await assert.rejects(cardCharge.captureAuthorization(t.tx, captureIntents(t.state, { capture: () => { throw Error("network"); } }), { ownerId: o, actor: "7", bookingId: b.id }), /CAPTURE_PENDING/);
  await assert.rejects(cardCharge.captureAuthorization(t.tx, captureIntents(t.state, { capture: () => { throw Error("never"); }, retrieve: () => { throw forbidden(); } }), { ownerId: o, actor: "7", bookingId: b.id, now: later() }), /STRIPE_PERMISSION/);
  assert.equal(await authStatus(t, "pi_r15_reread403"), "capturing");
  // release refused with 403: nothing changes
  const releasing = { ...captureIntents(t.state, { capture: () => { throw Error("never"); }, retrieve: () => { throw forbidden(); } }), cancel: async () => { throw forbidden(); } };
  await assert.rejects(cardCharge.releaseAuthorization(t.tx, releasing, { ownerId: o, bookingId: a.id }), /STRIPE_PERMISSION/);
  assert.deepEqual([await authStatus(t, "pi_r15_cap403"), (await t.bookingRow(a.id)).stripe_authorization_ref], ["authorized", "pi_r15_cap403"]);
  // a money hold under a hold's PaymentIntent (capture answered 404) that Stripe later shows still held on the card
  const c = await heldBooking(t, "pi_r15_back");
  await assert.rejects(cardCharge.captureAuthorization(t.tx, captureIntents(t.state, { capture: () => { throw notFound(); } }), { ownerId: o, actor: "7", bookingId: c.id }), /AUTHORIZATION_MISSING/);
  assert.deepEqual([await authStatus(t, "pi_r15_back"), (await t.bookingRow(c.id)).stripe_authorization_ref], ["unknown", null]);
  const held = fakeAutoStripe(t.state, { retrieve: (id) => ({ id, status: "requires_capture", amount: 20000, amount_capturable: 20000, capture_method: "manual", created: Math.floor(Date.now() / 1000) }) });
  assert.equal((await collection.resolveCardOperation(t.tx, held, o, await unknownRow(t, "pi_r15_back"))).kind, "authorized");
  assert.deepEqual([await authStatus(t, "pi_r15_back"), (await t.bookingRow(c.id)).stripe_authorization_ref, Number((await t.bookingRow(c.id)).stripe_authorized_cents)], ["authorized", "pi_r15_back", 20000]);
  assert.deepEqual(await progress.unknownCardCharges(t.pool, o, c.id), []);
  assert.equal(Number((await t.row(`SELECT count(*)::int AS n FROM balance_collection_attempts WHERE booking_id=$1 AND status='unknown'`, [c.id])).n), 0, "its money hold attempt closed");
  assert.equal((await progress.openAuthorization(t.pool, o, c.id))?.reference, "pi_r15_back", "an open hold again: blocks other collection, offered for capture");
  assert.equal((await cardCharge.captureAuthorization(t.tx, captureIntents(t.state, { capture: () => capturedClean("pi_r15_back") }), { ownerId: o, actor: "7", bookingId: c.id, confirmExceedsBalance: true })).action, "capture");
  assert.deepEqual(await piLines(t, c.id), [[-20000, "pi_r15_back"]]);
});

test("R15 LOW-1: any settled hold row (failed, refunded…) with its reference left is cleared on capture / release / «Κλείσιμο ελέγχου» — authorization_settled, Stripe never called", async () => {
  const t = await setup();
  for (const status of ["failed", "refunded", "abandoned"]) {
    for (const action of ["capture", "release", "close"] as const) {
      const pi = `pi_r15_left_${status}_${action}`;
      const b = await heldBooking(t, pi);
      await t.pool.query(`UPDATE payment_transactions SET status=$2 WHERE provider_reference=$1`, [pi, status]);
      const never = { ...captureIntents(t.state, { capture: () => { throw Error("never"); }, retrieve: () => { throw Error("never"); } }), cancel: async () => { throw Error("never"); } };
      const r = action === "capture" ? await cardCharge.captureAuthorization(t.tx, never, { ownerId: o, actor: "7", bookingId: b.id }) : action === "release" ? await cardCharge.releaseAuthorization(t.tx, never, { ownerId: o, bookingId: b.id }) : await unknownCharge.closeCheck(t.tx, never, { ownerId: o, actor: "7", bookingId: b.id, confirmText: "CLOSE" });
      assert.deepEqual({ ...r }, { action: "authorization_settled", status }, `${action} ${status}`);
      assert.equal((await t.bookingRow(b.id)).stripe_authorization_ref, null);
      assert.equal(await authStatus(t, pi), status);
    }
  }
  assert.equal(cardCharge.settledHold("unknown"), false);
  assert.equal(cardCharge.settledHold("capturing"), false);
});

test("R15 LOW-2: a capture or a staff charge asks first while a sibling room of the stay has a balance page open", async () => {
  const t = await setup();
  const { first, rooms } = await threeRoomAuthorized(t, "pi_r15_sib", "10");
  await t.link(rooms[1], { amount: 6500 });
  const none = captureIntents(t.state, { capture: () => { throw Error("never captured before staff confirm"); } });
  await assert.rejects(cardCharge.captureAuthorization(t.tx, none, { ownerId: o, actor: "7", bookingId: first }), /CONFIRM_PAYMENT_IN_PROGRESS:6500/);
  await assert.rejects(cardCharge.chargeSavedCard(t.tx, fakeIntents({}, t.state), chargeInput(rooms[2], 1000)), /CONFIRM_PAYMENT_IN_PROGRESS:6500/);
  assert.deepEqual(await progress.paymentsInProgress(t.pool, o, first), [], "per booking: nothing on the first room");
  assert.deepEqual(await progress.paymentsInProgress(t.pool, o, first, Date.now(), { stay: true }), [{ kind: "link", amountCents: 6500 }]);
});

test("R15 LOW-3: a PaymentIntent still payable by the guest (requires_payment_method / action / confirmation, younger than 7 days) is open, not over; the operation's own such PaymentIntent blocks the close too", async () => {
  const now = Date.now(), sec = Math.floor(now / 1000), old = sec - 8 * 86_400;
  for (const status of ["requires_payment_method", "requires_action", "requires_confirmation"]) {
    assert.equal(progress.closeVerdict({ id: "pi_x", status, created: sec - 3600 }, "pi_x", now), "open", status);
    assert.equal(progress.closeVerdict({ id: "pi_x", status }, "pi_x", now), "open", `${status}, age unknown`);
    assert.equal(progress.closeVerdict({ id: "pi_x", status, created: old }, "pi_x", now), "terminal", `${status}, expired`);
  }
  assert.equal(progress.closeVerdict({ id: "pi_x", status: "canceled", created: sec }, "pi_x", now), "terminal");
  const t = await setup();
  const b = await t.booking({ card: true });
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pi_r15_rpm','payment','unknown',20000,$3)`, [o, b.id, now]);
  const opPi = Number((await r14Row(t, "pi_r15_rpm")).id);
  const read = (r: any) => captureIntents(t.state, { capture: () => ({}), retrieve: () => r });
  await assert.rejects(unknownCharge.closeCheck(t.tx, read({ id: "pi_r15_rpm", status: "requires_action", created: sec }), { ownerId: o, actor: "7", bookingId: b.id, opId: opPi, confirmText: "CLOSE" }), /CLOSE_CHECK_OPEN/);
  assert.equal((await unknownCharge.closeCheck(t.tx, read({ id: "pi_r15_rpm", status: "requires_payment_method", created: old }), { ownerId: o, actor: "7", bookingId: b.id, opId: opPi, confirmText: "CLOSE" })).reason, "terminal");
  // one of our operations: its own PaymentIntent awaiting the guest blocks; once expired the close goes on
  const e = await t.booking({ card: true });
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pmsop_r15','payment','unknown',20000,$3)`, [o, e.id, now - 3_600_000]);
  const eOp = Number((await r14Row(t, "pmsop_r15")).id);
  const own = (created: number) => fakeIntents({ list: () => [{ id: "pi_r15_own", status: "requires_action", amount: 20000, currency: "eur", metadata: { pms_operation: "pmsop_r15" }, created }] }, t.state);
  await assert.rejects(unknownCharge.closeCheck(t.tx, own(sec), { ownerId: o, actor: "7", bookingId: e.id, opId: eOp, confirmText: "CLOSE" }), /CLOSE_CHECK_OPEN/);
  // («Δεν έγινε χρέωση» keeps its own rules: such a PaymentIntent is no charge)
  assert.equal((await unknownCharge.lookupUnknownCharge(t.tx, own(sec), { ownerId: o, bookingId: e.id, opId: eOp })).candidates.length, 0);
  assert.equal((await unknownCharge.closeCheck(t.tx, own(old), { ownerId: o, actor: "7", bookingId: e.id, opId: eOp, confirmText: "CLOSE" })).reason, "terminal");
});

test("R15 NITs: «Κλείσιμο ελέγχου» on a hold the run settled meanwhile answers authorization_settled; the old-holds notice is keyed on every reference; old holds of past stays still block cancellation and every guard", async () => {
  const t = await setup();
  // the run captured it between closeCheck's read and its write
  const a = await heldBooking(t, "pi_r15_race");
  const racing = captureIntents(t.state, { capture: () => ({}), retrieve: async (id: string) => {
    await t.pool.query(`UPDATE payment_transactions SET status='succeeded' WHERE provider_reference=$1`, [id]);
    await t.pool.query(`UPDATE bookings SET stripe_authorization_ref=NULL WHERE stripe_authorization_ref=$1`, [id]);
    return { id, status: "canceled" };
  } });
  assert.deepEqual({ ...(await unknownCharge.closeCheck(t.tx, racing, { ownerId: o, actor: "7", bookingId: a.id, confirmText: "CLOSE" })) }, { action: "authorization_settled", status: "succeeded" });
  assert.equal(await authStatus(t, "pi_r15_race"), "succeeded", "never overwritten");
  // old holds of past stays: same count and same last reference, another first one → a new list, a new notice
  const old = Date.now() - 40 * 86_400_000;
  const stale = async (pi: string) => {
    const b = await heldBooking(t, pi);
    await t.pool.query(`UPDATE payment_transactions SET created_at=$1 WHERE provider_reference=$2`, [old, pi]);
    await t.pool.query(`UPDATE bookings SET status='checked_out',balance_deadline_at=$2 WHERE id=$1`, [b.id, Date.now() - 60_000]);
    return b;
  };
  const s1 = await stale("pi_r15_old_a");
  await stale("pi_r15_old_z");
  assert.equal(await collection.staleAuthorizationNotice(t.pool, o), 2);
  await t.pool.query(`UPDATE payment_transactions SET status='released' WHERE provider_reference='pi_r15_old_a'`);
  await t.pool.query(`UPDATE bookings SET stripe_authorization_ref=NULL WHERE stripe_authorization_ref='pi_r15_old_a'`);
  await stale("pi_r15_old_b");
  assert.equal(await collection.staleAuthorizationNotice(t.pool, o), 2);
  assert.equal(await collection.staleAuthorizationNotice(t.pool, o), 2);
  assert.equal((await t.notes()).filter((n) => n.startsWith("ΕΛΕΓΞΤΕ στο Stripe 2 παλιές εγγυήσεις κάρτας")).length, 2, "two different lists, each told once");
  // a stale hold (not re-read by the run) still blocks every guard and the automatic cancellation
  const s3 = await stale("pi_r15_old_c");
  await t.pool.query(`UPDATE bookings SET status='confirmed' WHERE id=$1`, [s3.id]);
  assert.ok(!(await collection.openAuthorizationRows(t.pool, o)).some((r: any) => r.provider_reference === "pi_r15_old_a"));
  assert.equal(await t.tx((c) => collection.cancelVerdict(c, o, s3.id)), "skip");
  assert.equal(await progress.paymentReview(t.pool, o, s3.id), "authorization");
  assert.equal(await progress.paymentInProgress(t.pool, o, s1.id), false, "a released one no longer blocks");
  assert.equal(await progress.paymentInProgress(t.pool, o, s3.id), true);
  await t.pool.query(`UPDATE bookings SET balance_deadline_at=NULL WHERE id=$1`, [s3.id]);
  assert.deepEqual(await t.tx((c) => collection.beginAutoCharge(c, o, s3.id)), { kind: "skip", reason: "authorization" });
});

// ---------------- Review 16 ----------------

const attemptError = async (t: Awaited<ReturnType<typeof setup>>, pi: string) => (await t.row(`SELECT error FROM balance_collection_attempts WHERE provider_reference=$1 AND status='unknown' ORDER BY id DESC LIMIT 1`, [pi]))?.error ?? null;
const holdOf = async (t: Awaited<ReturnType<typeof setup>>, bookingId: number, pi: string) => {
  const id = Number((await r14Row(t, pi)).id);
  return t.tx((c: Q) => unknownCharge.holdFromCardHold(c, o, { id, bookingId, reference: pi }));
};

test("R16 MED-1: «Δεν έγινε χρέωση» on a money hold made from a card hold whose PaymentIntent Stripe no longer finds → USE_CLOSE_CHECK (403 → STRIPE_PERMISSION); nothing closed, deadline kept", async () => {
  const t = await setup();
  const read = (r: () => any) => captureIntents(t.state, { capture: () => ({}), retrieve: r });
  // a capture sent (answer lost), then the run finds the PaymentIntent missing: a money hold whose capture may have gone through
  const a = await heldBooking(t, "pi_r16_m1");
  await t.pool.query(`UPDATE bookings SET balance_deadline_at=$2 WHERE id=$1`, [a.id, Date.now() + 86_400_000]);
  await assert.rejects(cardCharge.captureAuthorization(t.tx, captureIntents(t.state, { capture: () => { throw Error("network"); } }), { ownerId: o, actor: "7", bookingId: a.id }), /CAPTURE_PENDING/);
  assert.equal((await collection.resolveAuthorization(t.tx, fakeAutoStripe(t.state, { retrieve: (id) => progress.missingIntent(id) }), o, await authRow(t, "pi_r16_m1"), later())).kind, "unknown");
  assert.equal(await holdOf(t, a.id, "pi_r16_m1"), true);
  const opId = Number((await r14Row(t, "pi_r16_m1")).id);
  for (const confirmText of [undefined, "NO CHARGE"]) {
    await assert.rejects(unknownCharge.confirmUnknownNotCharged(t.tx, read(() => { throw notFound(); }), { ownerId: o, actor: "7", bookingId: a.id, opId, confirmText }), /^Error: USE_CLOSE_CHECK$/);
    await assert.rejects(unknownCharge.confirmUnknownNotCharged(t.tx, read(() => { throw forbidden(); }), { ownerId: o, actor: "7", bookingId: a.id, opId, confirmText }), /^Error: STRIPE_PERMISSION$/);
  }
  assert.equal((await r14Row(t, "pi_r16_m1")).status, "unknown", "the money hold stays");
  assert.notEqual((await t.bookingRow(a.id)).balance_deadline_at, null, "deadline kept until «Κλείσιμο ελέγχου»");
  assert.equal(Number((await t.row(`SELECT count(*)::int AS n FROM balance_collection_attempts WHERE booking_id=$1 AND status='unknown'`, [a.id])).n), 1, "automatic collection stays stopped");
  // «Κλείσιμο ελέγχου» is the path: second acknowledgement, then paused
  await assert.rejects(unknownCharge.closeCheck(t.tx, read(() => { throw notFound(); }), { ownerId: o, actor: "7", bookingId: a.id, opId, confirmText: "CLOSE" }), /CONFIRM_CLOSE_CAPTURE/);
  // a money hold marked as a card hold only by its attempt (no capture_sent_at): same refusal
  const b = await t.booking({ card: true });
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pi_r16_m1_mark','payment','unknown',20000,$3)`, [o, b.id, Date.now()]);
  await t.pool.query(`INSERT INTO balance_collection_attempts(owner_id,booking_id,amount_cents,status,provider_reference,error,created_at) VALUES($1,$2,20000,'unknown','pi_r16_m1_mark',$3,$4)`, [o, b.id, progress.HOLD_FROM_AUTHORIZATION, Date.now()]);
  assert.equal(await holdOf(t, b.id, "pi_r16_m1_mark"), true);
  await assert.rejects(unknownCharge.confirmUnknownNotCharged(t.tx, read(() => { throw notFound(); }), { ownerId: o, actor: "7", bookingId: b.id, opId: Number((await r14Row(t, "pi_r16_m1_mark")).id) }), /USE_CLOSE_CHECK/);
  // not a card hold (a balance-link payment) Stripe does not find: «Δεν έγινε χρέωση» with the typed confirmation (R18 LOW-1:
  // not found with the current key is no proof of «no charge»)
  const c = await t.booking({ card: true });
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pi_r16_m1_link','payment','unknown',20000,$3)`, [o, c.id, Date.now()]);
  assert.equal(await holdOf(t, c.id, "pi_r16_m1_link"), false);
  await assert.rejects(unknownCharge.confirmUnknownNotCharged(t.tx, read(() => { throw notFound(); }), { ownerId: o, actor: "7", bookingId: c.id, opId: Number((await r14Row(t, "pi_r16_m1_link")).id) }), /^Error: CONFIRM_NO_CHARGE:missing$/);
  assert.equal((await unknownCharge.confirmUnknownNotCharged(t.tx, read(() => { throw notFound(); }), { ownerId: o, actor: "7", bookingId: c.id, opId: Number((await r14Row(t, "pi_r16_m1_link")).id), confirmText: "NO CHARGE" })).checkedAtStripe, true);
  assert.equal((await r14Row(t, "pi_r16_m1_link")).status, "reviewed");
  // the lookup says why it found nothing
  const d = await t.booking({ card: true });
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pi_r16_m1_look','payment','unknown',20000,$3)`, [o, d.id, Date.now()]);
  const dOp = Number((await r14Row(t, "pi_r16_m1_look")).id);
  assert.equal((await unknownCharge.lookupUnknownCharge(t.tx, read(() => { throw notFound(); }), { ownerId: o, bookingId: d.id, opId: dOp })).missing, true);
  assert.equal((await unknownCharge.lookupUnknownCharge(t.tx, read(() => { throw forbidden(); }), { ownerId: o, bookingId: d.id, opId: dOp })).forbidden, true);
  // route, panel and texts
  assert.ok(readFileSync("app/api/pms/reservations/[id]/stripe/route.ts", "utf8").includes(`"USE_CLOSE_CHECK"`));
  assert.match(readFileSync("app/pms/reservations/[id]/stripe-panel.tsx", "utf8"), /"USE_CLOSE_CHECK"/);
  assert.match((pmsDictionaries as any).el["stp.err.USE_CLOSE_CHECK"], /Αυτή η εγγύηση δεν βρίσκεται στο Stripe — χρησιμοποιήστε «Κλείσιμο ελέγχου»/);
  assert.match((pmsDictionaries as any).en["stp.err.USE_CLOSE_CHECK"], /not at Stripe — use «Close check»/);
});

test("R16 NIT: an authorized hold never captured that Stripe no longer finds is not a «capture may have gone through» — no second acknowledgement, no close hold; restoreAuthorization clears capture_sent_at", async () => {
  const t = await setup();
  const read = (r: () => any) => captureIntents(t.state, { capture: () => ({}), retrieve: r });
  const a = await heldBooking(t, "pi_r16_unc");
  assert.equal((await collection.resolveAuthorization(t.tx, fakeAutoStripe(t.state, { retrieve: (id) => progress.missingIntent(id) }), o, await authRow(t, "pi_r16_unc"), later())).kind, "unknown");
  assert.equal(await attemptError(t, "pi_r16_unc"), progress.AUTHORIZATION_UNCAPTURED);
  assert.notEqual(progress.AUTHORIZATION_UNCAPTURED, progress.HOLD_FROM_AUTHORIZATION);
  assert.equal(await holdOf(t, a.id, "pi_r16_unc"), false);
  const opId = Number((await r14Row(t, "pi_r16_unc")).id);
  assert.deepEqual({ ...(await unknownCharge.closeCheck(t.tx, read(() => { throw notFound(); }), { ownerId: o, actor: "7", bookingId: a.id, opId, confirmText: "CLOSE" })) }, { closed: true, reason: "missing" });
  assert.equal(await progress.disputeHold(t.pool, o, a.id), null, "no close hold");
  // released by staff: Stripe refuses the cancel and does not find it → the same uncaptured marker
  const r = await heldBooking(t, "pi_r16_unc_rel");
  const releasing = { ...read(() => { throw notFound(); }), cancel: async () => { throw notFound(); } };
  await assert.rejects(cardCharge.releaseAuthorization(t.tx, releasing, { ownerId: o, bookingId: r.id }), /AUTHORIZATION_MISSING/);
  assert.equal(await attemptError(t, "pi_r16_unc_rel"), progress.AUTHORIZATION_UNCAPTURED);
  // «Δεν έγινε χρέωση» is its path (nothing was captured by the PMS) — typed, as any payment not found with the current key (R18)
  assert.equal((await unknownCharge.confirmUnknownNotCharged(t.tx, read(() => { throw notFound(); }), { ownerId: o, actor: "7", bookingId: r.id, opId: Number((await r14Row(t, "pi_r16_unc_rel")).id), confirmText: "NO CHARGE" })).checkedAtStripe, true);
  // a capture Stripe refused: the hold is `authorized` again with no capture time; found missing later → uncaptured
  // (R17 LOW-1: refused outright — a requires_capture re-read after a timeout keeps the capture time instead)
  const b = await heldBooking(t, "pi_r16_restore");
  await assert.rejects(cardCharge.captureAuthorization(t.tx, captureIntents(t.state, { capture: () => { throw Object.assign(Error("refused"), { type: "StripeInvalidRequestError", code: "amount_too_large", statusCode: 400 }); } }), { ownerId: o, actor: "7", bookingId: b.id }), /refused/);
  assert.deepEqual([(await r14Row(t, "pi_r16_restore")).status, (await r14Row(t, "pi_r16_restore")).capture_sent_at], ["authorized", null]);
  assert.equal((await collection.resolveAuthorization(t.tx, fakeAutoStripe(t.state, { retrieve: (id) => progress.missingIntent(id) }), o, await authRow(t, "pi_r16_restore"), later())).kind, "unknown");
  assert.equal(await holdOf(t, b.id, "pi_r16_restore"), false);
  // a capture whose answer never came, found missing by the run: still the «may have gone through» path
  const c = await heldBooking(t, "pi_r16_cap");
  await assert.rejects(cardCharge.captureAuthorization(t.tx, captureIntents(t.state, { capture: () => { throw Error("network"); } }), { ownerId: o, actor: "7", bookingId: c.id }), /CAPTURE_PENDING/);
  assert.equal((await collection.resolveAuthorization(t.tx, fakeAutoStripe(t.state, { retrieve: (id) => progress.missingIntent(id) }), o, await authRow(t, "pi_r16_cap"), later())).kind, "unknown");
  assert.equal(await attemptError(t, "pi_r16_cap"), progress.HOLD_FROM_AUTHORIZATION);
  assert.equal(await holdOf(t, c.id, "pi_r16_cap"), true);
});

test("R16 LOW-1: a money hold still held on the card while the reservation already has another card hold stays a money hold, staff told once with its reference", async () => {
  const t = await setup();
  const a = await heldBooking(t, "pi_r16_first");
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pi_r16_second','payment','unknown',15000,$3)`, [o, a.id, Date.now()]);
  await t.pool.query(`INSERT INTO balance_collection_attempts(owner_id,booking_id,amount_cents,status,provider_reference,created_at) VALUES($1,$2,15000,'unknown','pi_r16_second',$3)`, [o, a.id, Date.now()]);
  const held = fakeAutoStripe(t.state, { retrieve: (id) => ({ id, status: "requires_capture", amount: 15000, amount_capturable: 15000, capture_method: "manual", created: Math.floor(Date.now() / 1000) }) });
  for (let i = 0; i < 2; i++) assert.equal((await collection.resolveCardOperation(t.tx, held, o, await unknownRow(t, "pi_r16_second"))).kind, "unknown");
  assert.equal(await authStatus(t, "pi_r16_second"), "unknown", "never an orphan `authorized` row");
  assert.equal((await t.bookingRow(a.id)).stripe_authorization_ref, "pi_r16_first", "the reservation's hold untouched");
  assert.deepEqual((await progress.unknownCardCharges(t.pool, o, a.id)).map((x: any) => x.reference), ["pi_r16_second"], "shown in the panel with «Κλείσιμο ελέγχου»");
  const told = (await t.notes()).filter((n) => n.includes("pi_r16_second") && n.includes("δεύτερη εγγύηση κάρτας") && n.includes("«Κλείσιμο ελέγχου»"));
  assert.equal(told.length, 1, "told once");
  // released at Stripe: «Κλείσιμο ελέγχου» closes it (or the run, which finds it canceled)
  assert.equal((await unknownCharge.closeCheck(t.tx, captureIntents(t.state, { capture: () => ({}), retrieve: (id) => ({ id, status: "canceled" }) }), { ownerId: o, actor: "7", bookingId: a.id, opId: Number((await r14Row(t, "pi_r16_second")).id), confirmText: "CLOSE" })).reason, "terminal");
});

test("R16 LOW-2: the run keeps a PaymentIntent money hold awaiting the guest open while it may still be paid (7 days), then closes it as failed", async () => {
  const t = await setup();
  const b = await t.booking({ card: true });
  const now = Date.now(), sec = Math.floor(now / 1000);
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pi_r16_rpm','payment','unknown',20000,$3)`, [o, b.id, now]);
  const rpm = (created: number) => fakeAutoStripe(t.state, { retrieve: (id) => ({ id, status: "requires_payment_method", amount: 20000, created }) });
  assert.equal((await collection.resolveCardOperation(t.tx, rpm(sec - 3600), o, await unknownRow(t, "pi_r16_rpm"), now)).kind, "unknown");
  assert.equal(await authStatus(t, "pi_r16_rpm"), "unknown", "the guest may still pay it");
  assert.equal((await collection.resolveCardOperation(t.tx, rpm(sec - 8 * 86_400), o, await unknownRow(t, "pi_r16_rpm"), now)).kind, "closed");
  assert.equal(await authStatus(t, "pi_r16_rpm"), "failed");
});

test("R16 LOW-3: «Η χρέωση έγινε» and «Κλείσιμο ελέγχου» of an operation answer STRIPE_PERMISSION when the key may not read payments", async () => {
  const t = await setup();
  const b = await t.booking({ card: true });
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pi_r16_l3','payment','unknown',20000,$3)`, [o, b.id, Date.now()]);
  const opPi = Number((await r14Row(t, "pi_r16_l3")).id);
  await assert.rejects(unknownCharge.confirmUnknownCharged(t.tx, captureIntents(t.state, { capture: () => ({}), retrieve: () => { throw forbidden(); } }), { ownerId: o, actor: "7", bookingId: b.id, opId: opPi }), /^Error: STRIPE_PERMISSION$/);
  await assert.rejects(unknownCharge.confirmUnknownCharged(t.tx, captureIntents(t.state, { capture: () => ({}), retrieve: () => { throw Error("network"); } }), { ownerId: o, actor: "7", bookingId: b.id, opId: opPi }), /^Error: STRIPE_UNREACHABLE$/);
  const e = await t.booking({ card: true });
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pmsop_r16_l3','payment','unknown',20000,$3)`, [o, e.id, Date.now() - 3_600_000]);
  const eOp = Number((await r14Row(t, "pmsop_r16_l3")).id);
  await assert.rejects(unknownCharge.closeCheck(t.tx, fakeIntents({ list: () => { throw forbidden(); } }, t.state), { ownerId: o, actor: "7", bookingId: e.id, opId: eOp, confirmText: "CLOSE" }), /^Error: STRIPE_PERMISSION$/);
  await assert.rejects(unknownCharge.closeCheck(t.tx, fakeIntents({ list: () => null }, t.state), { ownerId: o, actor: "7", bookingId: e.id, opId: eOp, confirmText: "CLOSE" }), /^Error: STRIPE_UNREACHABLE$/);
  assert.equal((await r14Row(t, "pmsop_r16_l3")).status, "unknown");
});

test("R16 NITs: a close hold is named as such — «Άρση» notice, CONFIRM_DISPUTE_HOLD prompts (charge / capture) and the panel's confirm text", async () => {
  const t = await setup();
  const b = await t.booking({ card: true });
  await t.pool.query(`INSERT INTO balance_collection_attempts(owner_id,booking_id,amount_cents,status,provider_reference,created_at) VALUES($1,$2,15000,'close_hold','pi_r16_nit',$3)`, [o, b.id, Date.now()]);
  await assert.rejects(cardCharge.chargeSavedCard(t.tx, fakeIntents({}, t.state), chargeInput(b.id, 10000)), /^Error: CONFIRM_DISPUTE_HOLD:15000:close$/);
  const h = await heldBooking(t, "pi_r16_nit_cap");
  await t.pool.query(`INSERT INTO balance_collection_attempts(owner_id,booking_id,amount_cents,status,provider_reference,created_at) VALUES($1,$2,9000,'close_hold','pi_r16_nit_x',$3)`, [o, h.id, Date.now()]);
  await assert.rejects(cardCharge.captureAuthorization(t.tx, captureIntents(t.state, { capture: () => { throw Error("never"); } }), { ownerId: o, actor: "7", bookingId: h.id }), /^Error: CONFIRM_DISPUTE_HOLD:9000:close$/);
  // a dispute hold keeps its code
  const d = await t.booking({ card: true });
  await t.pool.query(`INSERT INTO balance_collection_attempts(owner_id,booking_id,amount_cents,status,provider_reference,created_at) VALUES($1,$2,15000,'dispute_hold','pi_r16_nit_d',$3)`, [o, d.id, Date.now()]);
  await assert.rejects(cardCharge.chargeSavedCard(t.tx, fakeIntents({}, t.state), chargeInput(d.id, 10000)), /^Error: CONFIRM_DISPUTE_HOLD:15000$/);
  // «Άρση»: the notice names the hold
  await unknownCharge.releaseDisputeHold(t.pool, o, b.id, "7");
  await unknownCharge.releaseDisputeHold(t.pool, o, d.id, "7");
  const n = await t.notes();
  assert.ok(n.some((x) => x.startsWith("Άρση παύσης είσπραξης (κλείσιμο ελέγχου)") && x.includes(b.reference)), "close hold");
  assert.ok(n.some((x) => x.startsWith("Άρση αμφισβήτησης πληρωμής") && x.includes(d.reference)), "dispute hold");
  assert.ok(!n.some((x) => x.startsWith("Άρση αμφισβήτησης πληρωμής") && x.includes(b.reference)));
  // panel: the prompts and the «Άρση» confirm follow the kind
  const panel = readFileSync("app/pms/reservations/[id]/stripe-panel.tsx", "utf8");
  assert.match(panel, /stp\.confirmChargeCloseHold/);
  assert.match(panel, /stp\.confirmCaptureCloseHold/);
  assert.match(panel, /state\.dispute\?\.kind === "close_hold" \? "stp\.closeHold\.confirmRelease" : "stp\.dispute\.confirmRelease"/);
  for (const lang of ["el", "en"] as const) for (const key of ["stp.confirmChargeCloseHold", "stp.confirmCaptureCloseHold", "stp.closeHold.confirmRelease"]) assert.ok((pmsDictionaries as any)[lang][key], `${lang} ${key}`);
  for (const lang of ["el", "en"] as const) assert.doesNotMatch((pmsDictionaries as any)[lang]["stp.closeHold.confirmRelease"], /αμφισβήτ|dispute/i);
});

// ---------------- Review 17 ----------------

test("R17 MED-1: «Δεν έγινε χρέωση» on a money hold made from a card hold when Stripe cannot be asked — configured: STRIPE_UNREACHABLE (nothing closed); no Stripe key: typed close that also pauses the stay (close hold, deadline removed)", async () => {
  const t = await setup();
  const read = (r: () => any) => captureIntents(t.state, { capture: () => ({}), retrieve: r });
  const sentThenMissing = async (pi: string) => {
    const b = await heldBooking(t, pi);
    await t.pool.query(`UPDATE bookings SET balance_deadline_at=$2 WHERE id=$1`, [b.id, Date.now() + 86_400_000]);
    await assert.rejects(cardCharge.captureAuthorization(t.tx, captureIntents(t.state, { capture: () => { throw Error("network"); } }), { ownerId: o, actor: "7", bookingId: b.id }), /CAPTURE_PENDING/);
    assert.equal((await collection.resolveAuthorization(t.tx, fakeAutoStripe(t.state, { retrieve: (id) => progress.missingIntent(id) }), o, await authRow(t, pi), later())).kind, "unknown");
    assert.equal(await holdOf(t, b.id, pi), true);
    return { b, opId: Number((await r14Row(t, pi)).id) };
  };
  // Stripe configured but not answering (network error, or a succeeded answer without its charge): retried later, never typed
  const a = await sentThenMissing("pi_r17_m1_net");
  for (const confirmText of [undefined, "NO CHARGE"]) {
    await assert.rejects(unknownCharge.confirmUnknownNotCharged(t.tx, read(() => { throw Error("network"); }), { ownerId: o, actor: "7", bookingId: a.b.id, opId: a.opId, confirmText }), /^Error: STRIPE_UNREACHABLE$/);
    await assert.rejects(unknownCharge.confirmUnknownNotCharged(t.tx, read(() => ({ id: "pi_r17_m1_net", status: "succeeded", amount_received: 20000 })), { ownerId: o, actor: "7", bookingId: a.b.id, opId: a.opId, confirmText }), /^Error: STRIPE_UNREACHABLE$/);
  }
  assert.equal((await r14Row(t, "pi_r17_m1_net")).status, "unknown", "the money hold stays");
  assert.notEqual((await t.bookingRow(a.b.id)).balance_deadline_at, null, "deadline kept");
  assert.equal(await progress.disputeHold(t.pool, o, a.b.id), null);
  // no Stripe key: the typed confirmation closes it, and the stay's automatic collection is paused as «Κλείσιμο ελέγχου» does
  const k = await sentThenMissing("pi_r17_m1_nokey");
  await assert.rejects(unknownCharge.confirmUnknownNotCharged(t.tx, null, { ownerId: o, actor: "7", bookingId: k.b.id, opId: k.opId }), /^Error: CONFIRM_NO_CHARGE:unreachable$/);
  const r = await unknownCharge.confirmUnknownNotCharged(t.tx, null, { ownerId: o, actor: "7", bookingId: k.b.id, opId: k.opId, confirmText: "ΔΕΝ ΕΓΙΝΕ" });
  assert.deepEqual({ ...r }, { checkedAtStripe: false, reason: "unreachable", paused: true });
  assert.equal((await r14Row(t, "pi_r17_m1_nokey")).status, "reviewed");
  assert.equal((await t.bookingRow(k.b.id)).balance_deadline_at, null, "deadline removed");
  assert.equal((await progress.disputeHold(t.pool, o, k.b.id))?.kind, "close_hold", "automatic collection paused until «Άρση»");
  assert.ok((await t.notes()).some((n) => n.startsWith("«Δεν έγινε χρέωση»") && n.includes(k.b.reference) && n.includes("η αυτόματη είσπραξη σταμάτησε")));
  // not a card hold, no key: typed close as before, nothing paused
  const c = await t.booking({ card: true, deadline: Date.now() + 86_400_000 });
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pi_r17_m1_link','payment','unknown',20000,$3)`, [o, c.id, Date.now()]);
  const plain = await unknownCharge.confirmUnknownNotCharged(t.tx, null, { ownerId: o, actor: "7", bookingId: c.id, opId: Number((await r14Row(t, "pi_r17_m1_link")).id), confirmText: "NO CHARGE" });
  assert.equal(plain.paused, undefined);
  assert.equal(await progress.disputeHold(t.pool, o, c.id), null);
  assert.notEqual((await t.bookingRow(c.id)).balance_deadline_at, null);
});

test("R17 LOW-1: a capture just sent (its answer lost) is not re-read by staff before CAPTURE_REREAD_AFTER_MS — CAPTURE_PENDING without asking Stripe; a later requires_capture read keeps capture_sent_at, only an outright refusal clears it", async () => {
  const t = await setup();
  const b = await heldBooking(t, "pi_r17_l1");
  await assert.rejects(cardCharge.captureAuthorization(t.tx, captureIntents(t.state, { capture: () => { throw Error("timeout"); } }), { ownerId: o, actor: "7", bookingId: b.id }), /CAPTURE_PENDING/);
  const sent = (await r14Row(t, "pi_r17_l1")).capture_sent_at;
  assert.notEqual(sent, null);
  // the capture may still be on its way at Stripe: a re-read now would see requires_capture and mislabel it
  const early = captureIntents(t.state, { capture: () => { throw Error("never"); }, retrieve: (id) => ({ id, status: "requires_capture", amount: 20000 }) });
  await assert.rejects(cardCharge.captureAuthorization(t.tx, early, { ownerId: o, actor: "7", bookingId: b.id }), /^Error: CAPTURE_PENDING$/);
  assert.deepEqual([early.calls.retrieve, early.calls.capture.length], [0, 0], "Stripe not asked");
  await assert.rejects(cardCharge.releaseAuthorization(t.tx, { ...early, cancel: async () => { throw Error("never"); } }, { ownerId: o, bookingId: b.id }), /^Error: CAPTURE_PENDING$/);
  assert.equal((await r14Row(t, "pi_r17_l1")).status, "capturing");
  // after the wait: still held → `authorized` again, the capture time kept (the capture may still land)
  await assert.rejects(cardCharge.captureAuthorization(t.tx, early, { ownerId: o, actor: "7", bookingId: b.id, now: later() }), /CAPTURE_NOT_DONE/);
  assert.equal(early.calls.retrieve, 1);
  assert.deepEqual([(await r14Row(t, "pi_r17_l1")).status, Number((await r14Row(t, "pi_r17_l1")).capture_sent_at)], ["authorized", Number(sent)]);
  assert.equal((await collection.resolveAuthorization(t.tx, fakeAutoStripe(t.state, { retrieve: (id) => progress.missingIntent(id) }), o, await authRow(t, "pi_r17_l1"), later())).kind, "unknown");
  assert.equal(await attemptError(t, "pi_r17_l1"), progress.HOLD_FROM_AUTHORIZATION, "still «may have gone through»");
  // the run's restore after a requires_capture read keeps it too
  const r = await heldBooking(t, "pi_r17_l1_run");
  await assert.rejects(cardCharge.captureAuthorization(t.tx, captureIntents(t.state, { capture: () => { throw Error("timeout"); } }), { ownerId: o, actor: "7", bookingId: r.id }), /CAPTURE_PENDING/);
  assert.equal((await collection.resolveAuthorization(t.tx, fakeAutoStripe(t.state, { retrieve: (id) => ({ id, status: "requires_capture", amount: 20000 }) }), o, await authRow(t, "pi_r17_l1_run"), later())).kind, "authorized");
  assert.notEqual((await r14Row(t, "pi_r17_l1_run")).capture_sent_at, null);
  // refused outright by Stripe: nothing captured — no capture time
  const x = await heldBooking(t, "pi_r17_l1_ref");
  const refusal = () => Object.assign(Error("Amount too large"), { type: "StripeInvalidRequestError", code: "amount_too_large", statusCode: 400 });
  await assert.rejects(cardCharge.captureAuthorization(t.tx, captureIntents(t.state, { capture: () => { throw refusal(); } }), { ownerId: o, actor: "7", bookingId: x.id }), /Amount too large/);
  assert.deepEqual([(await r14Row(t, "pi_r17_l1_ref")).status, (await r14Row(t, "pi_r17_l1_ref")).capture_sent_at], ["authorized", null]);
});

test("R17 LOW-2: «Δεν έγινε χρέωση» of a PaymentIntent the guest may still pay (awaiting payment, younger than 7 days) → CLOSE_CHECK_OPEN; once past, allowed", async () => {
  const t = await setup();
  const b = await t.booking({ card: true });
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pi_r17_l2','payment','unknown',20000,$3)`, [o, b.id, Date.now()]);
  const opId = Number((await r14Row(t, "pi_r17_l2")).id), sec = Math.floor(Date.now() / 1000);
  const read = (status: string, created: number) => captureIntents(t.state, { capture: () => ({}), retrieve: (id) => ({ id, status, amount: 20000, created }) });
  for (const status of ["requires_payment_method", "requires_action", "requires_confirmation"]) for (const confirmText of [undefined, "NO CHARGE"]) {
    await assert.rejects(unknownCharge.confirmUnknownNotCharged(t.tx, read(status, sec - 3600), { ownerId: o, actor: "7", bookingId: b.id, opId, confirmText }), /^Error: CLOSE_CHECK_OPEN$/);
  }
  assert.equal((await unknownCharge.lookupUnknownCharge(t.tx, read("requires_payment_method", sec - 3600), { ownerId: o, bookingId: b.id, opId })).stillPayable, true);
  assert.equal((await r14Row(t, "pi_r17_l2")).status, "unknown");
  assert.equal((await unknownCharge.confirmUnknownNotCharged(t.tx, read("requires_payment_method", sec - 8 * 86_400), { ownerId: o, actor: "7", bookingId: b.id, opId })).checkedAtStripe, true);
  assert.equal((await r14Row(t, "pi_r17_l2")).status, "reviewed");
});

test("R17 NIT-1: «Δεν έγινε χρέωση» of a money hold not made from a card hold answers STRIPE_PERMISSION when the key may not read payments (no typed close)", async () => {
  const t = await setup();
  const b = await t.booking({ card: true });
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pi_r17_n1','payment','unknown',20000,$3)`, [o, b.id, Date.now()]);
  const opId = Number((await r14Row(t, "pi_r17_n1")).id);
  assert.equal(await holdOf(t, b.id, "pi_r17_n1"), false);
  for (const confirmText of [undefined, "NO CHARGE"]) await assert.rejects(unknownCharge.confirmUnknownNotCharged(t.tx, captureIntents(t.state, { capture: () => ({}), retrieve: () => { throw forbidden(); } }), { ownerId: o, actor: "7", bookingId: b.id, opId, confirmText }), /^Error: STRIPE_PERMISSION$/);
  const e = await t.booking({ card: true });
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pmsop_r17_n1','payment','unknown',20000,$3)`, [o, e.id, Date.now() - 3_600_000]);
  await assert.rejects(unknownCharge.confirmUnknownNotCharged(t.tx, fakeIntents({ list: () => { throw forbidden(); } }, t.state), { ownerId: o, actor: "7", bookingId: e.id, opId: Number((await r14Row(t, "pmsop_r17_n1")).id), confirmText: "NO CHARGE" }), /^Error: STRIPE_PERMISSION$/);
  assert.deepEqual([(await r14Row(t, "pi_r17_n1")).status, (await r14Row(t, "pmsop_r17_n1")).status], ["unknown", "unknown"]);
});

test("R17 NIT-3: the run's re-lookup of a PaymentIntent money hold the key may not read (403) keeps it `unknown` and tells staff once a day", async () => {
  const t = await setup();
  const b = await t.booking({ card: true });
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pi_r17_n3','payment','unknown',20000,$3)`, [o, b.id, Date.now()]);
  const asked: any[] = [];
  const marker = fakeAutoStripe(t.state, { retrieve: (id) => progress.forbiddenIntent(id) });
  const thrown = { ...fakeAutoStripe(t.state), retrieveIntent: async (id: string, opts: any) => { asked.push(opts); throw forbidden(); } };
  for (const s of [marker, thrown, marker]) assert.equal((await collection.resolveCardOperation(t.tx, s, o, await unknownRow(t, "pi_r17_n3"))).kind, "unknown");
  assert.equal(await authStatus(t, "pi_r17_n3"), "unknown");
  assert.equal(asked[0]?.reportMissing, true, "Stripe's 404 / 403 answers are told apart");
  assert.equal((await t.notes()).filter((n) => n === progress.STRIPE_PERMISSION_NOTICE.el).length, 1, "told once a day");
  // no answer at all: still unknown, no permission notice
  const t2 = await setup();
  const b2 = await t2.booking({ card: true });
  await t2.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pi_r17_n3b','payment','unknown',20000,$3)`, [o, b2.id, Date.now()]);
  assert.equal((await collection.resolveCardOperation(t2.tx, fakeAutoStripe(t2.state, { retrieve: () => null }), o, (await collection.unknownCardOperations(t2.pool, o)).find((r: any) => r.provider_reference === "pi_r17_n3b")!)).kind, "unknown");
  assert.equal((await t2.notes()).filter((n) => n === progress.STRIPE_PERMISSION_NOTICE.el).length, 0);
});

// ---------------- Review 18 ----------------

test("R18 LOW-1: «Δεν έγινε χρέωση» of a PaymentIntent money hold (not a card hold) that Stripe does not find with the current key needs the typed confirmation (CONFIRM_NO_CHARGE:missing); the notice says so, never «καμία χρέωση»", async () => {
  const t = await setup();
  const read = (r: () => any) => captureIntents(t.state, { capture: () => ({}), retrieve: r });
  const c = await t.booking({ card: true, deadline: Date.now() + 86_400_000 });
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pi_r18_l1','payment','unknown',20000,$3)`, [o, c.id, Date.now()]);
  await t.pool.query(`INSERT INTO balance_collection_attempts(owner_id,booking_id,amount_cents,status,provider_reference,created_at) VALUES($1,$2,20000,'unknown','pi_r18_l1',$3)`, [o, c.id, Date.now()]);
  const opId = Number((await r14Row(t, "pi_r18_l1")).id);
  assert.equal(await holdOf(t, c.id, "pi_r18_l1"), false);
  for (const confirmText of [undefined, "", "yes"]) await assert.rejects(unknownCharge.confirmUnknownNotCharged(t.tx, read(() => { throw notFound(); }), { ownerId: o, actor: "7", bookingId: c.id, opId, confirmText }), /^Error: CONFIRM_NO_CHARGE:missing$/);
  assert.equal((await r14Row(t, "pi_r18_l1")).status, "unknown", "nothing closed without typing");
  assert.equal(Number((await t.row(`SELECT count(*)::int AS n FROM balance_collection_attempts WHERE booking_id=$1 AND status='unknown'`, [c.id])).n), 1, "automatic collection stays stopped");
  // typed (accents and case ignored): closed, the notice carries the «not found with this key» text
  const r = await unknownCharge.confirmUnknownNotCharged(t.tx, read(() => { throw notFound(); }), { ownerId: o, actor: "7", bookingId: c.id, opId, confirmText: " δεν  εγινε " });
  assert.deepEqual({ ...r }, { checkedAtStripe: true, reason: "missing" });
  assert.equal((await r14Row(t, "pi_r18_l1")).status, "reviewed");
  const note = (await t.notes()).find((n) => n.startsWith("«Δεν έγινε χρέωση»") && n.includes(c.reference));
  assert.ok(note?.includes("Το Stripe δεν βρίσκει την πληρωμή με το τρέχον κλειδί"), note);
  assert.ok(note?.includes(progress.PAYMENT_MISSING_NOTICE.el), note);
  assert.ok(!note?.includes("καμία χρέωση"), note);
  const en = (await t.row(`SELECT title_en FROM pms_notifications WHERE title_el=$1`, [note])).title_en;
  assert.ok(en.includes(progress.PAYMENT_MISSING_NOTICE.en), en);
  // route passes the reason through; the panel prompts with its own text (the same typed path as `unreachable`)
  assert.ok(readFileSync("app/api/pms/reservations/[id]/stripe/route.ts", "utf8").includes(`m.startsWith("CONFIRM_NO_CHARGE:")`));
  assert.match(readFileSync("app/pms/reservations/[id]/stripe-panel.tsx", "utf8"), /missing: "stp\.unknown\.typeConfirmMissing"/);
  assert.ok((pmsDictionaries as any).el["stp.unknown.typeConfirmMissing"].includes(progress.PAYMENT_MISSING_NOTICE.el));
  assert.ok((pmsDictionaries as any).el["stp.unknown.typeConfirmMissing"].includes("ΔΕΝ ΕΓΙΝΕ"));
  assert.ok((pmsDictionaries as any).en["stp.unknown.typeConfirmMissing"].includes(progress.PAYMENT_MISSING_NOTICE.en));
  assert.ok((pmsDictionaries as any).en["stp.unknown.typeConfirmMissing"].includes("NO CHARGE"));
});

test("R18 NIT-2: releasing a hold restored after a capture whose answer was lost (capture_sent_at kept) that Stripe no longer finds is a «capture may have gone through» hold, not AUTHORIZATION_UNCAPTURED", async () => {
  const t = await setup();
  const b = await heldBooking(t, "pi_r18_n2");
  await assert.rejects(cardCharge.captureAuthorization(t.tx, captureIntents(t.state, { capture: () => { throw Error("timeout"); } }), { ownerId: o, actor: "7", bookingId: b.id }), /CAPTURE_PENDING/);
  await assert.rejects(cardCharge.captureAuthorization(t.tx, captureIntents(t.state, { capture: () => { throw Error("never"); }, retrieve: (id) => ({ id, status: "requires_capture", amount: 20000 }) }), { ownerId: o, actor: "7", bookingId: b.id, now: later() }), /CAPTURE_NOT_DONE/);
  assert.deepEqual([(await r14Row(t, "pi_r18_n2")).status, (await r14Row(t, "pi_r18_n2")).capture_sent_at !== null], ["authorized", true]);
  const releasing = { ...captureIntents(t.state, { capture: () => ({}), retrieve: () => { throw notFound(); } }), cancel: async () => { throw notFound(); } };
  await assert.rejects(cardCharge.releaseAuthorization(t.tx, releasing, { ownerId: o, bookingId: b.id }), /AUTHORIZATION_MISSING/);
  assert.equal(await attemptError(t, "pi_r18_n2"), progress.HOLD_FROM_AUTHORIZATION);
  assert.equal(await holdOf(t, b.id, "pi_r18_n2"), true);
});

/** Stripe for a capture that records each press's idempotency key; `answer(n)` answers the n-th capture. No inTx check (used concurrently). */
function keyedCapture(answer: (n: number) => any, retrieve?: (id: string) => any) {
  const keys: string[] = [];
  return {
    keys,
    capture: async (_id: string, _params: any, opts: { idempotencyKey: string }) => { keys.push(opts.idempotencyKey); await new Promise((r) => setTimeout(r, 5)); return answer(keys.length); },
    retrieve: async (id: string) => { if (!retrieve) throw Error("network"); return retrieve(id); },
    create: async () => { throw Error("not used"); }, list: async () => ({ data: [], has_more: false }), cancel: async () => ({}),
  };
}

test("R18 NIT-3: a capture pressed again after a restore (its first answer lost) uses a new idempotency key (a stored 5xx is not replayed); the same press stays idempotent, and two concurrent presses capture once", async () => {
  const t = await setup();
  const captured = (id: string) => ({ id, status: "succeeded", amount_received: 20000, currency: "eur", latest_charge: okCharge });
  const b = await heldBooking(t, "pi_r18_n3");
  const first = keyedCapture(() => { throw Error("timeout"); });
  await assert.rejects(cardCharge.captureAuthorization(t.tx, first, { ownerId: o, actor: "7", bookingId: b.id }), /CAPTURE_PENDING/);
  assert.deepEqual(first.keys, ["corali-capture-pi_r18_n3-20000"], "a first capture keeps its key");
  const sent = Number((await r14Row(t, "pi_r18_n3")).capture_sent_at);
  await assert.rejects(cardCharge.captureAuthorization(t.tx, keyedCapture(() => { throw Error("never"); }, (id) => ({ id, status: "requires_capture", amount: 20000 })), { ownerId: o, actor: "7", bookingId: b.id, now: later() }), /CAPTURE_NOT_DONE/);
  const second = keyedCapture(() => captured("pi_r18_n3"));
  assert.equal((await cardCharge.captureAuthorization(t.tx, second, { ownerId: o, actor: "7", bookingId: b.id })).action, "capture");
  assert.equal(second.keys.length, 1);
  assert.notEqual(second.keys[0], first.keys[0], "a re-capture after a restore is a new request at Stripe");
  assert.equal(second.keys[0], `corali-capture-pi_r18_n3-20000-${sent}`, "deterministic: from the previous capture's time");
  assert.deepEqual(await piLines(t, b.id), [[-20000, "pi_r18_n3"]]);
  // two presses at once after a restore: the row lock and `capturing` let only one reach Stripe
  const d = await heldBooking(t, "pi_r18_n3_dup");
  await assert.rejects(cardCharge.captureAuthorization(t.tx, keyedCapture(() => { throw Error("timeout"); }), { ownerId: o, actor: "7", bookingId: d.id }), /CAPTURE_PENDING/);
  await assert.rejects(cardCharge.captureAuthorization(t.tx, keyedCapture(() => { throw Error("never"); }, (id) => ({ id, status: "requires_capture", amount: 20000 })), { ownerId: o, actor: "7", bookingId: d.id, now: later() }), /CAPTURE_NOT_DONE/);
  const both = keyedCapture(() => captured("pi_r18_n3_dup"));
  const results = await Promise.allSettled([1, 2].map(() => cardCharge.captureAuthorization(t.tx, both, { ownerId: o, actor: "7", bookingId: d.id })));
  assert.equal(both.keys.length, 1, "one capture call");
  assert.equal(results.filter((r) => r.status === "fulfilled" && (r.value as any).action === "capture").length, 1);
  const other = results.find((r) => !(r.status === "fulfilled" && (r.value as any).action === "capture"))!;
  assert.ok(other.status === "rejected" ? /CAPTURE_PENDING/.test(String(other.reason)) : (other.value as any).action === "authorization_settled", String((other as any).reason ?? JSON.stringify((other as any).value)));
  assert.deepEqual(await piLines(t, d.id), [[-20000, "pi_r18_n3_dup"]]);
});

// ---------------- Review 19A: stale balance pages are asked at Stripe; setup / canceled booking pages ----------------

/** Stripe Checkout Sessions for a stale balance page: retrieve answers `script`, expire confirms (or not). */
function staleSessions(state: { inTx: boolean }, script: { status?: string; payment_status?: string; pi?: string | null; piStatus?: string; expiresAt?: number; fail?: boolean | number; expireStatus?: string; expireFails?: boolean }) {
  const calls = { retrieved: [] as string[], expired: [] as string[] };
  return {
    calls,
    retrieve: async (id: string, params?: { expand?: string[] }) => {
      assert.equal(state.inTx, false, "Stripe is never called inside a database transaction");
      calls.retrieved.push(id);
      if (script.fail) throw Object.assign(Error(script.fail === 404 ? "No such checkout.session" : "Stripe down"), { statusCode: typeof script.fail === "number" ? script.fail : 500, type: script.fail === 404 ? "StripeInvalidRequestError" : script.fail === 403 ? "StripePermissionError" : "StripeAPIError", code: script.fail === 404 ? "resource_missing" : undefined });
      // the PaymentIntent comes as an object only when the caller expands it
      const pi = script.pi && script.piStatus && params?.expand?.includes("payment_intent") ? { id: script.pi, status: script.piStatus } : script.pi ?? null;
      return { id, status: script.status, payment_status: script.payment_status ?? (script.status === "complete" ? "paid" : "unpaid"), payment_intent: pi, amount_total: 20000, currency: "eur", expires_at: script.expiresAt ?? Math.floor(Date.now() / 1000) - 3 * 3600 };
    },
    expire: async (id: string) => {
      assert.equal(state.inTx, false, "Stripe is never called inside a database transaction");
      calls.expired.push(id);
      if (script.expireFails) throw Error("already complete");
      return { id, status: script.expireStatus ?? "expired" };
    },
  };
}

test("R19A MED-1: a stale balance page is released only when Stripe says it expired; open → expired at Stripe first; complete → money hold, never charged again; Stripe error / no key → kept (staff told once a day after 24 h)", async () => {
  const t = await setup();
  const now = Date.now();
  const stale = async (session: string, ago = progress.CHECKOUT_GRACE_MS + 60_000) => {
    const b = await t.booking({ card: true });
    const l = await t.link(b.id, { session });
    await t.pool.query(`UPDATE balance_payment_links SET checkout_expires_at=$1 WHERE id=$2`, [now - ago, l]);
    return { b, l };
  };
  // complete (the guest paid; the webhook is late): not released, the automatic and the PMS charge are blocked
  const c = await stale("cs_r19_c");
  const paid = staleSessions(t.state, { status: "complete", pi: "pi_r19_c" });
  assert.equal(await progress.releaseStaleCheckouts(t.tx, o, c.b.id, now, paid), 0);
  assert.deepEqual(paid.calls.retrieved, ["cs_r19_c"]);
  assert.notEqual(await linkStatus(t, c.l), "active");
  const held = await t.row(`SELECT status,amount_cents,booking_id FROM payment_transactions WHERE provider_reference='pi_r19_c'`, []);
  assert.deepEqual([held.status, Number(held.amount_cents), Number(held.booking_id)], ["unknown", 20000, c.b.id], "a money hold under the PaymentIntent (the hourly run re-reads it)");
  assert.equal(await progress.moneyHeld(t.pool, o, c.b.id), true);
  const auto = fakeAutoStripe(t.state);
  const r = await collection.collectBooking(t.tx, { ...auto, checkoutSessions: paid }, o, c.b.id, { now });
  assert.equal(r.kind, "skip");
  assert.equal(auto.calls.created, 0, "never charged automatically");
  await assert.rejects(cardCharge.chargeSavedCard(t.tx, fakeIntents({}, t.state), { ...chargeInput(c.b.id), checkoutSessions: paid }), /CONFIRM_UNKNOWN_CHARGE/);
  await progress.releaseStaleCheckouts(t.tx, o, c.b.id, now, paid);
  assert.equal((await t.notes()).filter((n) => n.includes("pi_r19_c")).length, 1, "staff told once");
  // the late webhook changes nothing on the ledger (the hold decides)
  assert.equal((await t.tx((x) => webhook.recordBalanceCheckout(x, o, session(c.b, c.l, { id: "cs_r19_c", pi: "pi_r19_c" }), { id: "pi_r19_c", status: "succeeded", amount_received: 20000, currency: "eur", latest_charge: okCharge }))).body.duplicate, true);
  assert.equal(Number((await t.bookingRow(c.b.id)).balance_cents), 20000);
  // expired at Stripe → released
  const e = await stale("cs_r19_e");
  assert.equal(await progress.releaseStaleCheckouts(t.tx, o, e.b.id, now, staleSessions(t.state, { status: "expired" })), 1);
  assert.equal(await linkStatus(t, e.l), "active");
  assert.equal(await progress.paymentInProgress(t.pool, o, e.b.id, now), false);
  // open at Stripe → expired there first, released once Stripe confirms; not confirmed → kept
  const op = await stale("cs_r19_o");
  const refused = staleSessions(t.state, { status: "open", expireFails: true });
  assert.equal(await progress.releaseStaleCheckouts(t.tx, o, op.b.id, now, refused), 0);
  assert.equal(await linkStatus(t, op.l), "checkout_pending");
  const open = staleSessions(t.state, { status: "open" });
  assert.equal(await progress.releaseStaleCheckouts(t.tx, o, op.b.id, now, open), 1);
  assert.deepEqual(open.calls.expired, ["cs_r19_o"]);
  assert.equal(await linkStatus(t, op.l), "active");
  // Stripe error / no key → kept and still «in progress» (no automatic charge); staff told once a day past 24 h
  const x = await stale("cs_r19_x");
  const down = staleSessions(t.state, { fail: true });
  assert.equal(await progress.releaseStaleCheckouts(t.tx, o, x.b.id, now, down), 0);
  assert.equal(await progress.releaseStaleCheckouts(t.tx, o, x.b.id, now, null), 0);
  assert.equal(await linkStatus(t, x.l), "checkout_pending");
  assert.equal(await progress.paymentInProgress(t.pool, o, x.b.id, now), true);
  const staleNotes = async () => (await t.pool.query(`SELECT 1 FROM pms_notifications WHERE link LIKE $1`, [`/pms/reservations/${x.b.id}#stale-checkout-%`])).rows.length;
  assert.equal(await staleNotes(), 0, "not within the first 24 h");
  await t.pool.query(`UPDATE balance_payment_links SET checkout_expires_at=$1 WHERE id=$2`, [now - 25 * 3600_000, x.l]);
  await progress.releaseStaleCheckouts(t.tx, o, x.b.id, now, down);
  await progress.releaseStaleCheckouts(t.tx, o, x.b.id, now + 60_000, null);
  assert.equal(await staleNotes(), 1, "once a day");
  await progress.releaseStaleCheckouts(t.tx, o, x.b.id, now + 86_400_000, down);
  assert.equal(await staleNotes(), 2);
  const autoX = fakeAutoStripe(t.state);
  assert.equal((await collection.collectBooking(t.tx, { ...autoX, checkoutSessions: down }, o, x.b.id, { now })).kind, "skip");
  assert.equal(autoX.calls.created, 0);
  // complete but the bank debit is still on its way: kept «in progress» (awaiting the bank), no hold
  const a = await stale("cs_r19_a");
  assert.equal(await progress.releaseStaleCheckouts(t.tx, o, a.b.id, now, staleSessions(t.state, { status: "complete", payment_status: "unpaid", pi: "pi_r19_a", piStatus: "processing" })), 0);
  assert.equal(await linkStatus(t, a.l), "checkout_pending");
  assert.equal(await progress.paymentInProgress(t.pool, o, a.b.id, now + 5 * 86_400_000), true);
  assert.equal((await t.pool.query(`SELECT 1 FROM payment_transactions WHERE provider_reference='pi_r19_a'`)).rows.length, 0);
  // every caller passes Stripe: the hourly run, the automatic charge, the PMS charge and capture
  assert.match(readFileSync("scripts/run-balance-collection.mjs", "utf8"), /await releaseStaleCheckouts\(tx, owner, null, Date\.now\(\), stripe\.checkoutSessions\)[^\n]*;\n\s*const candidates/);
  assert.match(readFileSync("app/api/pms/reservations/[id]/stripe/route.ts", "utf8"), /captureAuthorization\(withTransaction, stripe\.paymentIntents, \{[^\n]*checkoutSessions: stripe\.checkout\.sessions/);
  assert.match(readFileSync("app/api/pms/reservations/[id]/stripe/route.ts", "utf8"), /chargeSavedCard\(withTransaction, stripe\.paymentIntents, \{[^\n]*checkoutSessions: stripe\.checkout\.sessions/);
});

test("R19A MED-1: pay-balance with an old page of the link (active, no payment recorded) re-reads it: completed → never a new page (money hold, PAYMENT_UNDER_REVIEW); recorded → a new page as before", async () => {
  const t = await setup();
  const b = await t.booking({ card: true });
  const hash = createHash("sha256").update("tok-r19").digest("hex");
  const l = await t.link(b.id, { status: "active", session: "cs_r19_old", hash });
  const start = (s: any) => balancePayment.startBalanceCheckout(t.tx, s, { ownerId: o, origin: "https://booking.test", token: "tok-r19", tokenHash: hash });
  const old = fakeSessions({ id: "cs_r19_old", status: "complete", payment_status: "paid", payment_intent: "pi_r19_old", amount_total: 20000, currency: "eur" });
  await assert.rejects(start(old), /PAYMENT_UNDER_REVIEW/);
  assert.equal(old.calls.created.length, 0, "no new page");
  assert.equal((await t.row(`SELECT status FROM payment_transactions WHERE provider_reference='pi_r19_old'`, [])).status, "unknown");
  assert.equal(await linkStatus(t, l), "revoked");
  await assert.rejects(start(fakeSessions(null)), /INVALID_LINK|PAYMENT_UNDER_REVIEW/);
  // the old page's payment is recorded (a partial payment, the link kept for the rest): a new page for what is left
  const p = await t.booking({ card: true });
  const hash2 = createHash("sha256").update("tok-r19b").digest("hex");
  await t.link(p.id, { status: "active", session: "cs_r19_paid", hash: hash2 });
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pi_r19_paid','payment','succeeded',5000,$3)`, [o, p.id, Date.now()]);
  const recorded = fakeSessions({ id: "cs_r19_paid", status: "complete", payment_status: "paid", payment_intent: "pi_r19_paid", amount_total: 5000, currency: "eur" });
  assert.equal(await balancePayment.startBalanceCheckout(t.tx, recorded, { ownerId: o, origin: "https://booking.test", token: "tok-r19b", tokenHash: hash2 }), "https://checkout.stripe.test/new");
  // Stripe cannot tell: no new page
  const q = await t.booking({ card: true });
  const hash3 = createHash("sha256").update("tok-r19c").digest("hex");
  await t.link(q.id, { status: "active", session: "cs_r19_q", hash: hash3 });
  const unreachable = fakeSessions(null);
  await assert.rejects(balancePayment.startBalanceCheckout(t.tx, unreachable, { ownerId: o, origin: "https://booking.test", token: "tok-r19c", tokenHash: hash3 }), /CHECKOUT_FAILED/);
  assert.equal(unreachable.calls.created.length, 0);
});

test("R19A LOW-4: a setup-mode booking page whose SetupIntent Stripe refuses for good → 200, not confirmed, staff told once; Stripe failing → 503", async () => {
  const t = await setup();
  const event = { type: "checkout.session.completed", data: { object: { id: "cs_r19_setup", mode: "setup", status: "complete", payment_status: "no_payment_required", setup_intent: "seti_r19", metadata: { owner_id: o, booking_session_id: "9" } } } };
  let setupAnswer: () => Promise<any> = async () => { throw Object.assign(Error("No such setupintent"), { statusCode: 404, code: "resource_missing", type: "StripeInvalidRequestError" }); };
  const hook = webhookRoute(t, event, async () => null, { setupRetrieve: () => setupAnswer() });
  const notices = async () => (await t.notes()).filter((n) => n.includes("seti_r19")).length;
  const first = await hook.post();
  assert.equal(first.status, 200);
  assert.equal((await first.json()).unverified, true);
  assert.equal(hook.calls.retrieved.filter((x) => x[0] === "booking").length, 0, "the booking is not confirmed");
  assert.equal((await hook.post()).status, 200);
  assert.equal(await notices(), 1, "staff told once");
  setupAnswer = async () => { throw Object.assign(Error("forbidden"), { statusCode: 403, type: "StripePermissionError" }); };
  assert.equal((await hook.post()).status, 200);
  setupAnswer = async () => { throw Object.assign(Error("Stripe down"), { statusCode: 500, type: "StripeAPIError" }); };
  assert.equal((await hook.post()).status, 503);
  setupAnswer = async () => { throw Error("socket hang up"); };
  assert.equal((await hook.post()).status, 503);
  setupAnswer = async () => { throw Object.assign(Error("slow down"), { statusCode: 429, type: "StripeRateLimitError" }); };
  assert.equal((await hook.post()).status, 503);
});

test("R19A NIT-5: a completed manual-capture booking page whose PaymentIntent was canceled releases the hold (as failed); every other status but succeeded (R20A MED-1: requires_action, processing, …) keeps the rooms 72 h", async () => {
  const t = await setup();
  const page = (pi: string) => ({ type: "checkout.session.completed", data: { object: { id: `cs_${pi}`, mode: "payment", status: "complete", payment_status: "unpaid", amount_total: 40000, currency: "eur", payment_intent: pi, metadata: { owner_id: o, booking_session_id: "11" } } } });
  const kinds = async (pi: string, status: string) => {
    const hook = webhookRoute(t, page(pi), async () => ({ id: pi, status, amount: 40000, currency: "eur", capture_method: "manual" }));
    assert.equal((await hook.post()).status, 200);
    return hook.calls.retrieved.filter((x) => x[0] === "booking").map((x) => x[1].kind);
  };
  assert.deepEqual(await kinds("pi_r19_cancel", "canceled"), ["failed"]);
  assert.deepEqual(await kinds("pi_r19_proc", "processing"), ["processing"]);
  // R20A MED-1: every other status of a completed page keeps the rooms (voucher / bank transfer: requires_action);
  // succeeded with an unpaid page waits for the paid event (the normal flow)
  // R21A LOW-1: requires_payment_method (the bank debit failed) releases like canceled (asyncPageIntent `failed`)
  assert.deepEqual(await kinds("pi_r21_rpm", "requires_payment_method"), ["failed"]);
  for (const status of ["requires_action", "requires_confirmation"]) assert.deepEqual(await kinds(`pi_r20_${status}`, status), ["processing"], status);
  assert.deepEqual(await kinds("pi_r20_succ", "succeeded"), [], "succeeded + unpaid waits for the paid event");
});

test("R19B MED-1: «Κλείσιμο ελέγχου» on the reservation's hold restored after a lost capture answer (authorized, capture_sent_at kept) that Stripe no longer finds needs CONFIRM_CLOSE_CAPTURE, then writes close_hold and clears the deadline", async () => {
  const t = await setup();
  const b = await heldBooking(t, "pi_r19b_m1");
  await t.pool.query(`UPDATE bookings SET balance_deadline_at=$2 WHERE id=$1`, [b.id, Date.now() + 86_400_000]);
  await assert.rejects(cardCharge.captureAuthorization(t.tx, captureIntents(t.state, { capture: () => { throw Error("timeout"); } }), { ownerId: o, actor: "7", bookingId: b.id }), /CAPTURE_PENDING/);
  await assert.rejects(cardCharge.captureAuthorization(t.tx, captureIntents(t.state, { capture: () => { throw Error("never"); }, retrieve: (id) => ({ id, status: "requires_capture", amount: 20000 }) }), { ownerId: o, actor: "7", bookingId: b.id, now: later() }), /CAPTURE_NOT_DONE/);
  assert.deepEqual([(await r14Row(t, "pi_r19b_m1")).status, (await r14Row(t, "pi_r19b_m1")).capture_sent_at !== null], ["authorized", true]);
  const read = captureIntents(t.state, { capture: () => ({}), retrieve: () => { throw notFound(); } });
  await assert.rejects(unknownCharge.closeCheck(t.tx, read, { ownerId: o, actor: "7", bookingId: b.id, confirmText: "CLOSE" }), /CONFIRM_CLOSE_CAPTURE/);
  assert.equal(await authStatus(t, "pi_r19b_m1"), "authorized", "nothing closed before the second acknowledgement");
  assert.deepEqual({ ...(await unknownCharge.closeCheck(t.tx, read, { ownerId: o, actor: "7", bookingId: b.id, confirmText: "CLOSE", confirmCapture: true })) }, { closed: true, reason: "missing", paused: true });
  assert.deepEqual([await authStatus(t, "pi_r19b_m1"), (await t.bookingRow(b.id)).balance_deadline_at], ["reviewed", null]);
  assert.equal((await unknownCharge.disputeHoldView(t.pool, o, b.id))?.kind, "close_hold");
  assert.deepEqual(await t.tx((c) => collection.beginAutoCharge(c, o, b.id)), { kind: "skip", reason: "dispute" });
});

test("R19B LOW-6: a guest cancellation with an open card hold names the hold in the staff notice («Δέσμευση κάρτας €X παραμένει ανοιχτή — αποδεσμεύστε την»); the hold is not released automatically", async () => {
  const t = await setup();
  const guest = moduleFromSource("lib/guest-self-service.ts", {
    "@/lib/ota-booking": moduleFromSource("lib/ota-booking.ts"), "../scripts/room-hold-core.mjs": {}, "@/lib/climate-fee": {}, "@/lib/channel-sync": { enqueueAvailability: async () => undefined },
    "@/lib/db": { db: () => t.pool, withTransaction: t.tx }, "@/lib/env": { env: () => ({ PMS_OWNER_ID: o }) },
    "@/lib/folio": {}, "@/lib/folio-db": folioDb, "@/lib/guest-changes": { guestChangePolicy: () => ({ canCancel: true, refundCents: 0 }), validNewStay: () => true },
    "@/lib/pms-notifications": notifications, "@/lib/balance-payment": balancePayment, "@/lib/stripe-expire": { expireCheckoutSessions: async () => undefined },
    "@/lib/public-rate": {}, "@/lib/security/tokens": { hashToken: (x: string) => createHash("sha256").update(x).digest("hex"), newOpaqueToken: () => "n" },
    "@/lib/guest-messages": { cancellationPayload: () => ({}), queueGuestMessage: async () => undefined }, "@/lib/tape-chart": { hotelToday: () => "2027-01-01" }, "@/lib/booking-gate-core": {},
    ...progressDep,
  });
  for (const withHold of [true, false]) {
    const b = withHold ? await heldBooking(t, "pi_r19b_l6") : await t.booking({ card: true });
    const tok = `manage-r19b-${b.id}`;
    await t.pool.query(`INSERT INTO booking_manage_tokens(owner_id,booking_id,token_hash,status,expires_at,created_by,created_at) VALUES($1,$2,$3,'active',$4,'guest',$5)`, [o, b.id, createHash("sha256").update(tok).digest("hex"), Date.now() + 3_600_000, Date.now()]);
    await guest.cancelBooking(tok);
    const note = (await t.notes()).find((n) => n.startsWith("Ακύρωση από τον επισκέπτη") && n.includes(b.reference))!;
    const cents = Number((await t.bookingRow(b.id)).stripe_authorized_cents ?? 0);
    assert.equal(note.includes(`Δέσμευση κάρτας €${(cents / 100).toFixed(2)} παραμένει ανοιχτή — αποδεσμεύστε την`), withHold, note);
    if (withHold) assert.deepEqual([await authStatus(t, "pi_r19b_l6"), (await t.bookingRow(b.id)).stripe_authorization_ref], ["authorized", "pi_r19b_l6"], "not released");
  }
});

test("R19B LOW-5: a capture refused outright after a restore (an earlier capture's answer was lost) keeps capture_sent_at — that earlier capture may still land — and the next press uses a fresh key", async () => {
  const t = await setup();
  const b = await heldBooking(t, "pi_r19b_l5");
  const first = keyedCapture(() => { throw Error("timeout"); });
  await assert.rejects(cardCharge.captureAuthorization(t.tx, first, { ownerId: o, actor: "7", bookingId: b.id }), /CAPTURE_PENDING/);
  const t1 = Number((await r14Row(t, "pi_r19b_l5")).capture_sent_at);
  await assert.rejects(cardCharge.captureAuthorization(t.tx, keyedCapture(() => { throw Error("never"); }, (id) => ({ id, status: "requires_capture", amount: 20000 })), { ownerId: o, actor: "7", bookingId: b.id, now: later() }), /CAPTURE_NOT_DONE/);
  assert.equal(Number((await r14Row(t, "pi_r19b_l5")).capture_sent_at), t1, "restore kept T1");
  const refusal = () => Object.assign(Error("Amount too large"), { type: "StripeInvalidRequestError", code: "amount_too_large", statusCode: 400 });
  const refused = keyedCapture(() => { throw refusal(); });
  const t2 = later() + 60_000;
  await assert.rejects(cardCharge.captureAuthorization(t.tx, refused, { ownerId: o, actor: "7", bookingId: b.id, now: t2 }), /Amount too large/);
  assert.equal(refused.keys[0], `corali-capture-pi_r19b_l5-20000-${t1}`);
  const row = await r14Row(t, "pi_r19b_l5");
  assert.equal(row.status, "authorized");
  assert.notEqual(row.capture_sent_at, null, "the lost capture may still land");
  assert.equal(await t.tx((c) => unknownCharge.holdFromCardHold(c, o, { id: Number(row.id), bookingId: b.id, reference: "pi_r19b_l5" })), true);
  const next = keyedCapture(() => ({ id: "pi_r19b_l5", status: "succeeded", amount_received: 20000, currency: "eur", latest_charge: okCharge }));
  assert.equal((await cardCharge.captureAuthorization(t.tx, next, { ownerId: o, actor: "7", bookingId: b.id, now: t2 + 60_000 })).action, "capture");
  assert.notEqual(next.keys[0], refused.keys[0], "a fresh key after the refusal");
});

/** A card hold whose first capture answer was lost, then restored by a requires_capture re-read (capture_sent_at T1 kept). */
async function restoredAfterLostCapture(t: Awaited<ReturnType<typeof setup>>, pi: string) {
  const b = await heldBooking(t, pi);
  await assert.rejects(cardCharge.captureAuthorization(t.tx, keyedCapture(() => { throw Error("timeout"); }), { ownerId: o, actor: "7", bookingId: b.id }), /CAPTURE_PENDING/);
  await assert.rejects(cardCharge.captureAuthorization(t.tx, keyedCapture(() => { throw Error("never"); }, (id) => ({ id, status: "requires_capture", amount: 20000 })), { ownerId: o, actor: "7", bookingId: b.id, now: later() }), /CAPTURE_NOT_DONE/);
  assert.notEqual((await r14Row(t, pi)).capture_sent_at, null);
  return b;
}
const unexpectedState = () => Object.assign(Error("unexpected state"), { type: "StripeInvalidRequestError", code: "payment_intent_unexpected_state", statusCode: 400 });
// each restore branch of captureAuthorization: [name, capture answer, retrieve, expected rejection]
const restoreBranches: [string, () => any, ((id: string) => any) | undefined, RegExp][] = [
  ["requires_capture answer", () => ({ id: "x", status: "requires_capture" }), undefined, /CAPTURE_FAILED/],
  ["403", () => { throw forbidden(); }, undefined, /STRIPE_PERMISSION/],
  ["unexpected_state, still held", () => { throw unexpectedState(); }, (id) => ({ id, status: "requires_capture", amount: 20000 }), /unexpected state/],
];
for (const [name, answer, retrieve, error] of restoreBranches) {
  test(`R19B2: capture restored by «${name}» keeps capture_sent_at after a restore (an earlier capture's answer was lost), clears it on a first capture; the next key differs`, async () => {
    const t = await setup();
    const tag = name.replace(/\W+/g, "_");
    const b = await restoredAfterLostCapture(t, `pi_r19b2_${tag}`);
    const t2 = later() + 60_000;
    const second = keyedCapture(answer, retrieve);
    await assert.rejects(cardCharge.captureAuthorization(t.tx, second, { ownerId: o, actor: "7", bookingId: b.id, now: t2 }), error);
    const row = await r14Row(t, `pi_r19b2_${tag}`);
    assert.deepEqual([row.status, Number(row.capture_sent_at)], ["authorized", t2], "the lost capture may still land");
    assert.equal(await t.tx((c) => unknownCharge.holdFromCardHold(c, o, { id: Number(row.id), bookingId: b.id, reference: `pi_r19b2_${tag}` })), true);
    const next = keyedCapture(() => capturedClean(`pi_r19b2_${tag}`));
    assert.equal((await cardCharge.captureAuthorization(t.tx, next, { ownerId: o, actor: "7", bookingId: b.id, now: t2 + 60_000 })).action, "capture");
    assert.notEqual(next.keys[0], second.keys[0]);
    // a first capture restored the same way: no capture outstanding — cleared
    const f = await heldBooking(t, `pi_r19b2_first_${tag}`);
    await assert.rejects(cardCharge.captureAuthorization(t.tx, keyedCapture(answer, retrieve), { ownerId: o, actor: "7", bookingId: f.id }), error);
    assert.deepEqual([(await r14Row(t, `pi_r19b2_first_${tag}`)).status, (await r14Row(t, `pi_r19b2_first_${tag}`)).capture_sent_at], ["authorized", null]);
  });
}

test("R19B2: the run handing a money hold back as an open hold (Stripe: requires_capture) keeps capture_sent_at of a staff capture whose answer was lost — «Κλείσιμο ελέγχου» still asks CONFIRM_CLOSE_CAPTURE", async () => {
  const t = await setup();
  const b = await heldBooking(t, "pi_r19b2_run");
  await assert.rejects(cardCharge.captureAuthorization(t.tx, captureIntents(t.state, { capture: () => { throw Error("timeout"); } }), { ownerId: o, actor: "7", bookingId: b.id }), /CAPTURE_PENDING/);
  const t1 = Number((await r14Row(t, "pi_r19b2_run")).capture_sent_at);
  assert.equal((await collection.resolveAuthorization(t.tx, fakeAutoStripe(t.state, { retrieve: (id) => progress.missingIntent(id) }), o, await authRow(t, "pi_r19b2_run"), later())).kind, "unknown");
  const held = fakeAutoStripe(t.state, { retrieve: (id) => ({ id, status: "requires_capture", amount: 20000, amount_capturable: 20000, capture_method: "manual", created: Math.floor(Date.now() / 1000) }) });
  assert.equal((await collection.resolveCardOperation(t.tx, held, o, await unknownRow(t, "pi_r19b2_run"))).kind, "authorized");
  assert.deepEqual([await authStatus(t, "pi_r19b2_run"), Number((await r14Row(t, "pi_r19b2_run")).capture_sent_at)], ["authorized", t1]);
  await assert.rejects(unknownCharge.closeCheck(t.tx, captureIntents(t.state, { capture: () => ({}), retrieve: () => { throw notFound(); } }), { ownerId: o, actor: "7", bookingId: b.id, confirmText: "CLOSE" }), /CONFIRM_CLOSE_CAPTURE/);
});

test("R20A MED-2: a stale balance page completed but unpaid is decided by its PaymentIntent: requires_payment_method / canceled → released (nothing recorded); processing → extended; succeeded → money hold; unreadable → kept (daily notice after 24 h)", async () => {
  const t = await setup();
  const now = Date.now();
  const stale = async (sessionId: string, ago = progress.CHECKOUT_GRACE_MS + 60_000) => {
    const b = await t.booking({ card: true });
    const l = await t.link(b.id, { session: sessionId });
    await t.pool.query(`UPDATE balance_payment_links SET checkout_expires_at=$1 WHERE id=$2`, [now - ago, l]);
    return { b, l };
  };
  const unpaid = (pi: string, piStatus?: string, expiresAt?: number) => staleSessions(t.state, { status: "complete", payment_status: "unpaid", pi, piStatus, expiresAt });
  for (const status of ["requires_payment_method", "canceled"]) {
    const x = await stale(`cs_r20_${status}`);
    assert.equal(await progress.releaseStaleCheckouts(t.tx, o, x.b.id, now, unpaid(`pi_r20_${status}`, status)), 1, status);
    assert.equal(await linkStatus(t, x.l), "active");
    assert.equal(await progress.paymentInProgress(t.pool, o, x.b.id, now), false);
    assert.equal((await t.pool.query(`SELECT 1 FROM payment_transactions WHERE provider_reference=$1`, [`pi_r20_${status}`])).rows.length, 0, "nothing recorded");
  }
  // processing → extended by ASYNC_CHECKOUT_MS, no notice within the first window
  const p = await stale("cs_r20_proc");
  assert.equal(await progress.releaseStaleCheckouts(t.tx, o, p.b.id, now, unpaid("pi_r20_proc", "processing")), 0);
  assert.equal(await linkStatus(t, p.l), "checkout_pending");
  assert.equal(Number((await t.row(`SELECT checkout_expires_at FROM balance_payment_links WHERE id=$1`, [p.l])).checkout_expires_at), now + progress.ASYNC_CHECKOUT_MS);
  const staleNotes = async (bookingId: number) => (await t.pool.query(`SELECT title_en FROM pms_notifications WHERE link LIKE $1`, [`/pms/reservations/${bookingId}#stale-checkout-%`])).rows.map((r) => String(r.title_en));
  assert.equal((await staleNotes(p.b.id)).length, 0);
  // still processing past its first ASYNC window → extended again, staff told once a day
  const long = await stale("cs_r20_long");
  const oldPage = Math.floor((now - progress.ASYNC_CHECKOUT_MS - 3600_000) / 1000);
  assert.equal(await progress.releaseStaleCheckouts(t.tx, o, long.b.id, now, unpaid("pi_r20_long", "processing", oldPage)), 0);
  await t.pool.query(`UPDATE balance_payment_links SET checkout_expires_at=$1 WHERE id=$2`, [now - progress.CHECKOUT_GRACE_MS - 60_000, long.l]);
  assert.equal(await progress.releaseStaleCheckouts(t.tx, o, long.b.id, now + 60_000, unpaid("pi_r20_long", "processing", oldPage)), 0);
  assert.equal((await staleNotes(long.b.id)).length, 1, "once a day");
  assert.match((await staleNotes(long.b.id))[0], /pending|bank/i);
  await t.pool.query(`UPDATE balance_payment_links SET checkout_expires_at=$1 WHERE id=$2`, [now - progress.CHECKOUT_GRACE_MS - 60_000, long.l]);
  await progress.releaseStaleCheckouts(t.tx, o, long.b.id, now + 86_400_000, unpaid("pi_r20_long", "processing", oldPage));
  assert.equal((await staleNotes(long.b.id)).length, 2);
  // succeeded (the paid event is late) → the money-hold path
  const s = await stale("cs_r20_succ");
  assert.equal(await progress.releaseStaleCheckouts(t.tx, o, s.b.id, now, unpaid("pi_r20_succ", "succeeded")), 0);
  assert.equal((await t.row(`SELECT status FROM payment_transactions WHERE provider_reference='pi_r20_succ'`, [])).status, "unknown");
  assert.equal(await linkStatus(t, s.l), "revoked");
  assert.equal(await progress.moneyHeld(t.pool, o, s.b.id), true);
  // the PaymentIntent cannot be read (not expanded) → kept, not extended; notice once past 24 h
  const u = await stale("cs_r20_unk", 25 * 3600_000);
  assert.equal(await progress.releaseStaleCheckouts(t.tx, o, u.b.id, now, unpaid("pi_r20_unk")), 0);
  assert.equal(await linkStatus(t, u.l), "checkout_pending");
  assert.equal(Number((await t.row(`SELECT checkout_expires_at FROM balance_payment_links WHERE id=$1`, [u.l])).checkout_expires_at), now - 25 * 3600_000);
  assert.equal((await staleNotes(u.b.id)).length, 1);
  // the hourly run's own Stripe client passes the expansion on
  assert.match(readFileSync("scripts/run-balance-collection.mjs", "utf8"), /async retrieve\(id, params = \{\}\) \{\n\s*const expand = \(params\.expand/);
});

test("R20A MED-2: pay-balance with a completed page whose bank payment failed (PaymentIntent requires_payment_method / canceled) lets the guest pay again; processing / unreadable → PAYMENT_IN_PROGRESS", async () => {
  const t = await setup();
  let n = 0;
  const run = async (linkStatusValue: string, piStatus: string | null) => {
    const b = await t.booking({ card: true });
    const token = `tok-r20-${++n}`;
    const hash = createHash("sha256").update(token).digest("hex");
    await t.link(b.id, { status: linkStatusValue, session: `cs_r20_pay${n}`, hash });
    const page = { id: `cs_r20_pay${n}`, status: "complete", payment_status: "unpaid", payment_intent: piStatus ? { id: `pi_r20_pay${n}`, status: piStatus } : `pi_r20_pay${n}`, amount_total: 20000, currency: "eur" };
    const s = fakeSessions(page);
    const r = await balancePayment.startBalanceCheckout(t.tx, s, { ownerId: o, origin: "https://booking.test", token, tokenHash: hash }).catch((e: Error) => e.message);
    return { r, created: s.calls.created.length };
  };
  for (const status of ["checkout_pending", "active"]) {
    for (const pi of ["requires_payment_method", "canceled"]) assert.deepEqual(await run(status, pi), { r: "https://checkout.stripe.test/new", created: 1 }, `${status} ${pi}`);
    for (const pi of ["processing", null]) assert.deepEqual(await run(status, pi), { r: "PAYMENT_IN_PROGRESS", created: 0 }, `${status} ${pi}`);
  }
});

test("R20A LOW-3: one stale balance page that fails to settle does not stop the others (logged, next run retries); the hourly run goes on to due charges and cancellations", async () => {
  const t = await setup();
  const now = Date.now();
  const rows = [] as { b: { id: number }; l: number }[];
  for (const id of ["cs_r20_l1", "cs_r20_l2", "cs_r20_l3"]) {
    const b = await t.booking({ card: true });
    const l = await t.link(b.id, { session: id });
    await t.pool.query(`UPDATE balance_payment_links SET checkout_expires_at=$1 WHERE id=$2`, [now - progress.CHECKOUT_GRACE_MS - 60_000, l]);
    rows.push({ b, l });
  }
  const sessions = staleSessions(t.state, { status: "expired" });
  const retrieve = sessions.retrieve;
  // the first page's settle fails (database down for that one transaction)
  sessions.retrieve = async (id: string, params?: any) => { const page = await retrieve(id, params); if (id === "cs_r20_l1") t.state.failNextTx = true; return page; };
  const errors = console.error;
  const logged: unknown[] = [];
  console.error = (...a: unknown[]) => { logged.push(a); };
  try { assert.equal(await progress.releaseStaleCheckouts(t.tx, o, null, now, sessions), 2); } finally { console.error = errors; }
  assert.equal(logged.length, 1, "the failure is logged");
  assert.equal(await linkStatus(t, rows[0].l), "checkout_pending", "kept for the next run");
  assert.equal(await linkStatus(t, rows[1].l), "active");
  assert.equal(await linkStatus(t, rows[2].l), "active");
  // the run never stops at the stale pages: the due charges and cancellations follow
  assert.match(readFileSync("scripts/run-balance-collection.mjs", "utf8"), /await releaseStaleCheckouts\(tx, owner, null, Date\.now\(\), stripe\.checkoutSessions\)\.catch\(/);
});

test("R20A NIT-4: collectBooking asks Stripe about stale pages once; the re-check (staleAsked) never returns stale_checkout again — a kept page is skipped as «in progress» by beginAutoCharge itself", async () => {
  const src = readFileSync("scripts/balance-collection-db.mjs", "utf8");
  assert.equal((src.match(/step\.kind === "stale_checkout"/g) ?? []).length, 1, "no unreachable second check");
  const t = await setup();
  const b = await t.booking({ card: true });
  const l = await t.link(b.id, { session: "cs_r20_n4" });
  await t.pool.query(`UPDATE balance_payment_links SET checkout_expires_at=$1 WHERE id=$2`, [Date.now() - progress.CHECKOUT_GRACE_MS - 60_000, l]);
  const auto = fakeAutoStripe(t.state);
  assert.deepEqual(await collection.collectBooking(t.tx, { ...auto, checkoutSessions: staleSessions(t.state, { fail: true }) }, o, b.id), { kind: "skip", reason: "in_progress" });
  assert.equal(auto.calls.created, 0);
});

test("R20B NIT: holdCompletedCheckout counts only this hotel's payment rows as «recorded» (owner_id); another owner's row is never touched", async () => {
  const t = await setup();
  const b = await t.booking({ card: true });
  const l = await t.link(b.id, { session: "cs_r20b_own" });
  await t.pool.query(`INSERT INTO bookings(owner_id,reference,guest_name,guest_email,check_in,check_out,status,total_cents,balance_cents,created_at) VALUES('another','CR-OTHER','x','x@x.x','2030-01-01','2030-01-02','confirmed',1,0,1)`);
  const other = Number((await t.row(`SELECT id FROM bookings WHERE owner_id='another'`, [])).id);
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES('another',$1,'stripe','pi_r20b_own','payment','succeeded',20000,1)`, [other]);
  const r = await t.tx((c) => progress.holdCompletedCheckout(c, o, { linkId: l, bookingId: b.id, amountCents: 20000 }, { id: "cs_r20b_own", payment_intent: "pi_r20b_own", amount_total: 20000 }));
  assert.notEqual(r.kind, "recorded", "another hotel's row is not ours");
  assert.equal(await linkStatus(t, l), "revoked", "never released: the guest cannot pay again");
  assert.deepEqual(await t.row(`SELECT owner_id,status FROM payment_transactions WHERE provider_reference='pi_r20b_own'`, []), { owner_id: "another", status: "succeeded" });
});

test("R20B MED: a stale balance page Stripe cannot confirm (404 / no key / error) is released by staff only with a typed confirmation (revoked, staff notice); expired at Stripe → released at once; paid → never released (money hold); processing → refused", async () => {
  const t = await setup();
  const now = Date.now();
  const stale = async (sessionId: string) => {
    const b = await t.booking({ card: true });
    const l = await t.link(b.id, { session: sessionId });
    await t.pool.query(`UPDATE balance_payment_links SET checkout_expires_at=$1 WHERE id=$2`, [now - progress.CHECKOUT_GRACE_MS - 60_000, l]);
    return { b, l };
  };
  const release = (bookingId: number, sessions: any, confirmText?: string) => progress.staffReleaseStaleLink(t.tx, sessions, { ownerId: o, actor: "7", bookingId, confirmText, now });
  // nothing stale
  const none = await t.booking({ card: true });
  await assert.rejects(release(none.id, staleSessions(t.state, { status: "expired" })), /NO_STALE_LINK/);
  // 404 (a page of another account / a rotated key): typed confirmation, then revoked
  const nf = await stale("cs_r20b_404");
  await assert.rejects(release(nf.b.id, staleSessions(t.state, { fail: 404 })), /CONFIRM_RELEASE_LINK:not_found/);
  await assert.rejects(release(nf.b.id, staleSessions(t.state, { fail: 404 }), "yes"), /CONFIRM_RELEASE_LINK:not_found/);
  assert.equal(await linkStatus(t, nf.l), "checkout_pending");
  assert.deepEqual(await release(nf.b.id, staleSessions(t.state, { fail: 404 }), "ΑΠΟΔΕΣΜΕΥΣΗ"), { released: 0, revoked: 1 });
  assert.equal(await linkStatus(t, nf.l), "revoked");
  assert.equal(await progress.paymentInProgress(t.pool, o, nf.b.id, now), false, "automatic collection / cancellation resume");
  assert.equal((await t.notes()).filter((n) => n.includes("cs_r20b_404") && n.includes("προσωπικό")).length, 1, "staff notice");
  // no key / Stripe failing: the same typed path
  const nk = await stale("cs_r20b_nokey");
  await assert.rejects(release(nk.b.id, null), /CONFIRM_RELEASE_LINK:no_key/);
  assert.deepEqual(await release(nk.b.id, null, "release"), { released: 0, revoked: 1 });
  const er = await stale("cs_r20b_err");
  await assert.rejects(release(er.b.id, staleSessions(t.state, { fail: true })), /CONFIRM_RELEASE_LINK:error/);
  // expired at Stripe: released at once, the link usable again
  const ex = await stale("cs_r20b_exp");
  assert.deepEqual(await release(ex.b.id, staleSessions(t.state, { status: "expired" })), { released: 1, revoked: 0 });
  assert.equal(await linkStatus(t, ex.l), "active");
  // paid at Stripe: never released, even typed — the money-hold path
  const pd = await stale("cs_r20b_paid");
  await assert.rejects(release(pd.b.id, staleSessions(t.state, { status: "complete", pi: "pi_r20b_paid" }), "ΑΠΟΔΕΣΜΕΥΣΗ"), /BALANCE_PAGE_PAID/);
  assert.equal((await t.row(`SELECT status FROM payment_transactions WHERE provider_reference='pi_r20b_paid'`, [])).status, "unknown");
  assert.notEqual(await linkStatus(t, pd.l), "active");
  assert.equal(await progress.moneyHeld(t.pool, o, pd.b.id), true);
  // bank debit still processing: refused, kept
  const pr = await stale("cs_r20b_proc");
  await assert.rejects(release(pr.b.id, staleSessions(t.state, { status: "complete", payment_status: "unpaid", pi: "pi_r20b_proc", piStatus: "processing" }), "ΑΠΟΔΕΣΜΕΥΣΗ"), /BALANCE_PAGE_PROCESSING/);
  assert.equal(await linkStatus(t, pr.l), "checkout_pending");
  // the route and the panel offer it; el + en texts
  const route = readFileSync("app/api/pms/reservations/[id]/stripe/route.ts", "utf8");
  assert.match(route, /z\.literal\("release_link"\)/);
  assert.match(route, /staffReleaseStaleLink\(withTransaction, /);
  assert.match(route, /staleLink/);
  const panel = readFileSync("app/pms/reservations/[id]/stripe-panel.tsx", "utf8");
  assert.match(panel, /action: "release_link"/);
  for (const lang of ["el", "en"] as const) for (const key of ["stp.releaseLink", "stp.releaseLink.title", "stp.releaseLink.help", "stp.releaseLink.typeConfirm", "stp.done.release_link", "stp.err.NO_STALE_LINK", "stp.err.BALANCE_PAGE_PAID", "stp.err.BALANCE_PAGE_PROCESSING"]) assert.ok((pmsDictionaries as any)[lang][key], `${lang} ${key}`);
  assert.match((pmsDictionaries as any).el["stp.releaseLink"], /Αποδέσμευση συνδέσμου πληρωμής/);
});

test("R20B MED: the stale-page notice says why — «δεν βρίσκει τη σελίδα με το τρέχον κλειδί» (404) or «δεν απάντησε» — and that automatic cancellation waits too; reminders never send a link whose page is stale", async () => {
  const t = await setup();
  const now = Date.now();
  const notesFor = async (bookingId: number) => (await t.pool.query(`SELECT title_el,title_en FROM pms_notifications WHERE link LIKE $1`, [`/pms/reservations/${bookingId}#stale-checkout-%`])).rows;
  for (const [fail, el] of [[404, /δεν βρίσκει τη σελίδα με το τρέχον κλειδί/], [true, /δεν απάντησε/]] as const) {
    const b = await t.booking({ card: true });
    const l = await t.link(b.id, { session: `cs_r20b_n${String(fail)}` });
    await t.pool.query(`UPDATE balance_payment_links SET checkout_expires_at=$1 WHERE id=$2`, [now - 25 * 3600_000, l]);
    await progress.releaseStaleCheckouts(t.tx, o, b.id, now, staleSessions(t.state, { fail }));
    const [n] = await notesFor(b.id);
    assert.match(n.title_el, el);
    assert.match(n.title_el, /αυτόματη ακύρωση/);
    assert.match(n.title_en, /automatic cancellation/);
  }
  // (R21A: any stale or in-progress page of the booking defers the message — balanceLinkDeferral, tested below)
  assert.match(readFileSync("scripts/run-message-automations.mjs", "utf8"), /const deferral=await balanceLinkDeferral\(client,owner,booking\.id\);if\(deferral\)\{await client\.query\("COMMIT"\);return \{deferred:deferral\}\}/);
});

// ---------------- Review 21A ----------------

/** The automatic message's secureLink, run from the script's own source against PGlite (seal / unseal stubbed). */
function automationSecureLink(t: Awaited<ReturnType<typeof setup>>) {
  const src = readFileSync("scripts/run-message-automations.mjs", "utf8");
  const start = src.indexOf("async function secureLink(");
  const end = src.indexOf("finally{client.release()}}", start) + "finally{client.release()}}".length;
  const ctx: Record<string, any> = { pool: { connect: async () => ({ query: t.pool.query, release: () => undefined }) }, owner: o, process: { env: { BOOKING_ORIGIN: "https://booking.test" } }, seal: (x: string) => `sealed:${x}`, unseal: (x: string) => x.replace(/^sealed:/, ""), randomBytes, createHash, Date, Number, Math, encodeURIComponent, ...progress };
  vm.runInNewContext(`${src.slice(start, end)}\nthis.secureLink = secureLink;`, ctx);
  return async (b: { id: number }) => { const r = await ctx.secureLink({ id: b.id, guest_language: "en", check_in: "2027-07-10", check_out: "2027-07-14" }, "balance"); return r && typeof r === "object" ? { ...r } : r; };
}

test("R21A MED (a) + R21B LOW-5: the balance message never reuses or makes a link while any balance page of the booking is in progress — SEPA debit pending (expiry extended), newest link without a token or expired; stale → STALE_PAYMENT_LINK", async () => {
  const t = await setup();
  const now = Date.now();
  const secureLink = automationSecureLink(t);
  const links = async (bookingId: number) => (await t.pool.query(`SELECT id,status FROM balance_payment_links WHERE booking_id=$1 ORDER BY id`, [bookingId])).rows.map((r) => String(r.status));
  // link A: its page completed, the bank debit still pending — checkout_expires_at extended by ASYNC_CHECKOUT_MS (so no stale page)
  const sepa = async () => {
    const b = await t.booking({ card: true });
    const a = await t.link(b.id, { session: `cs_r21_sepa${b.id}` });
    await t.pool.query(`UPDATE balance_payment_links SET checkout_expires_at=$1 WHERE id=$2`, [now + progress.ASYNC_CHECKOUT_MS, a]);
    return { b, a };
  };
  // A alone (R21B LOW-5): the reminder is deferred, no link
  const only = await sepa();
  assert.equal((await progress.staleCheckouts(t.pool, o, only.b.id, now)).length, 0, "not stale: extended");
  assert.deepEqual(await secureLink(only.b), { deferred: "PAYMENT_IN_PROGRESS" });
  assert.deepEqual(await links(only.b.id), ["checkout_pending"], "no new link");
  // a newer link B: with a token, without one, expired — never sent, never replaced beside A
  for (const variant of ["token", "no_token", "expired"] as const) {
    const { b } = await sepa();
    await t.pool.query(`INSERT INTO balance_payment_links(owner_id,booking_id,token_hash,token_encrypted,status,expires_at,created_at) VALUES($1,$2,$3,$4,'active',$5,$6)`, [o, b.id, `h-r21-${variant}-${b.id}`, variant === "no_token" ? null : "sealed:tokB", variant === "expired" ? now - 1 : now + 86_400_000, now]);
    assert.deepEqual(await secureLink(b), { deferred: "PAYMENT_IN_PROGRESS" }, variant);
    assert.deepEqual(await links(b.id), ["checkout_pending", "active"], `${variant}: nothing revoked or added`);
  }
  // a stale page (past expiry + grace, not confirmed expired at Stripe) behind a newer usable link → STALE_PAYMENT_LINK
  const st = await t.booking({ card: true });
  const sl = await t.link(st.id, { session: "cs_r21_stale" });
  await t.pool.query(`UPDATE balance_payment_links SET checkout_expires_at=$1 WHERE id=$2`, [now - progress.CHECKOUT_GRACE_MS - 60_000, sl]);
  await t.pool.query(`INSERT INTO balance_payment_links(owner_id,booking_id,token_hash,token_encrypted,status,expires_at,created_at) VALUES($1,$2,'h-r21-st','sealed:tokS','active',$3,$4)`, [o, st.id, now + 86_400_000, now]);
  assert.deepEqual(await secureLink(st), { deferred: "STALE_PAYMENT_LINK" });
  // nothing in progress: the open link is sent as before; none → a new one
  const free = await t.booking({ card: true });
  await t.pool.query(`INSERT INTO balance_payment_links(owner_id,booking_id,token_hash,token_encrypted,status,expires_at,created_at) VALUES($1,$2,'h-r21-free','sealed:tokF','active',$3,$4)`, [o, free.id, now + 86_400_000, now]);
  assert.equal(await secureLink(free), "https://booking.test/pay-balance?token=tokF&lang=en");
  const fresh = await t.booking({ card: true });
  assert.match(await secureLink(fresh), /^https:\/\/booking\.test\/pay-balance\?token=/);
  assert.deepEqual(await links(fresh.id), ["active"]);
  // the run defers the message (not counted as an attempt, hourly), with its own reason; the history shows it in words
  const worker = readFileSync("scripts/run-message-automations.mjs", "utf8");
  assert.match(worker, /if\(typeof link==="object"\)throw Error\(link\.deferred\);/);
  assert.match(worker, /\["UNKNOWN_CARD_CHARGE","STALE_PAYMENT_LINK","PAYMENT_IN_PROGRESS"\]\.includes\(e\.message\)\)\{await pool\.query\(`UPDATE message_deliveries SET status='pending',attempts=GREATEST\(attempts-1,0\),scheduled_at=\$1,last_error=\$4,/);
  assert.ok(worker.indexOf("balanceLinkDeferral(client,owner,booking.id)") < worker.indexOf("SELECT id,token_encrypted,expires_at,status FROM balance_payment_links"), "checked before any link is reused or made");
  // (46th review: the words live in lib/delivery-reasons.ts, used by the history table)
  const reasons = readFileSync("lib/delivery-reasons.ts", "utf8");
  assert.match(reasons, /STALE_PAYMENT_LINK:"[^"]*«Αποδέσμευση συνδέσμου πληρωμής»[^"]*«Release payment link»/);
  assert.match(reasons, /PAYMENT_IN_PROGRESS:"[^"]*πληρωμή σε εξέλιξη[^"]*payment in progress/);
  assert.match(readFileSync("app/pms/automations/automations-manager.tsx", "utf8"), /\{deliveryReason\(x\.last_error\)\}/);
});

test("R21A MED (b): the guest's «Pay» on link B is refused (PAYMENT_IN_PROGRESS, no Stripe page) while another link's page is in progress — SEPA pending or stale", async () => {
  const t = await setup();
  const now = Date.now();
  for (const expires of [now + progress.ASYNC_CHECKOUT_MS, now - progress.CHECKOUT_GRACE_MS - 60_000]) {
    const b = await t.booking({ card: true });
    const a = await t.link(b.id, { session: `cs_r21_b${b.id}` });
    await t.pool.query(`UPDATE balance_payment_links SET checkout_expires_at=$1 WHERE id=$2`, [expires, a]);
    const token = `tok-r21-b${b.id}`, hash = createHash("sha256").update(token).digest("hex");
    await t.link(b.id, { status: "active", session: null, hash });
    const s = fakeSessions(null);
    await assert.rejects(balancePayment.startBalanceCheckout(t.tx, s, { ownerId: o, origin: "https://booking.test", token, tokenHash: hash }), /PAYMENT_IN_PROGRESS/);
    assert.equal(s.calls.created.length, 0);
  }
  // the link's own page is not «another» link: an open page of the same link is reused as before
  const own = await t.booking({ card: true });
  const hash = createHash("sha256").update("tok-r21-own").digest("hex");
  await t.link(own.id, { hash, session: "cs_r21_own" });
  assert.equal(await balancePayment.startBalanceCheckout(t.tx, fakeSessions({ id: "cs_r21_own", status: "open", amount_total: 20000, url: "https://checkout.stripe.test/own" }), { ownerId: o, origin: "https://booking.test", token: "tok-r21-own", tokenHash: hash }), "https://checkout.stripe.test/own");
});

test("R21A NIT-2: a stale page Stripe refuses with 401 / 403 is `forbidden` — the notice and the staff prompt say the key may not read payments", async () => {
  const t = await setup();
  const now = Date.now();
  const b = await t.booking({ card: true });
  const l = await t.link(b.id, { session: "cs_r21_403" });
  await t.pool.query(`UPDATE balance_payment_links SET checkout_expires_at=$1 WHERE id=$2`, [now - 25 * 3600_000, l]);
  await progress.releaseStaleCheckouts(t.tx, o, b.id, now, staleSessions(t.state, { fail: 403 }));
  const [n] = (await t.pool.query(`SELECT title_el,title_en FROM pms_notifications WHERE link LIKE $1`, [`/pms/reservations/${b.id}#stale-checkout-%`])).rows;
  assert.match(n.title_el, /δεν έχει δικαίωμα ανάγνωσης πληρωμών/);
  assert.match(n.title_en, /may not read payments/);
  await assert.rejects(progress.staffReleaseStaleLink(t.tx, staleSessions(t.state, { fail: 403 }), { ownerId: o, actor: "7", bookingId: b.id, now }), /CONFIRM_RELEASE_LINK:forbidden/);
  assert.deepEqual(await progress.staffReleaseStaleLink(t.tx, staleSessions(t.state, { fail: 403 }), { ownerId: o, actor: "7", bookingId: b.id, now, confirmText: "RELEASE" }), { released: 0, revoked: 1 });
  assert.equal((await t.notes()).filter((x) => x.includes("cs_r21_403") && x.includes("δικαίωμα")).length, 2, "the staff notice names the permission too");
  for (const lang of ["el", "en"] as const) assert.match((pmsDictionaries as any)[lang]["stp.releaseLink.typeConfirm.forbidden"], lang === "el" ? /δικαίωμα ανάγνωσης πληρωμών/ : /may not read payments/);
  assert.match(readFileSync("app/pms/reservations/[id]/stripe-panel.tsx", "utf8"), /detail === "forbidden" \? "stp\.releaseLink\.typeConfirm\.forbidden" : "stp\.releaseLink\.typeConfirm"/);
});

test("R21A NIT-1: a wrong typed word (CONFIRM_RELEASE_LINK / CONFIRM_NO_CHARGE answered again) shows «λάθος λέξη επιβεβαίωσης», not the generic error", () => {
  const panel = readFileSync("app/pms/reservations/[id]/stripe-panel.tsx", "utf8");
  const list = panel.match(/text: \[([^\]]*)\]\.includes\(code\) \? t\(`stp\.err\.\$\{code\}`/)?.[1] ?? "";
  assert.match(list, /"CONFIRM_RELEASE_LINK"/);
  assert.match(list, /"CONFIRM_CLOSE_CHECK"/);
  assert.match(panel, /const UNKNOWN_ERRORS = \[[^\]]*"CONFIRM_NO_CHARGE"/);
  for (const key of ["stp.err.CONFIRM_RELEASE_LINK", "stp.err.CONFIRM_NO_CHARGE"]) {
    assert.match((pmsDictionaries as any).el[key], /Λάθος λέξη επιβεβαίωσης/, key);
    assert.match((pmsDictionaries as any).en[key], /Wrong confirmation word/, key);
  }
});

test("R21A NIT-3: staff release while the link changed meanwhile (webhook, new page) → LINK_CHANGED, not BALANCE_PAGE_PAID; nothing held", async () => {
  const t = await setup();
  const now = Date.now();
  const b = await t.booking({ card: true });
  const l = await t.link(b.id, { session: "cs_r21_chg" });
  await t.pool.query(`UPDATE balance_payment_links SET checkout_expires_at=$1 WHERE id=$2`, [now - progress.CHECKOUT_GRACE_MS - 60_000, l]);
  for (const script of [{ status: "complete", pi: "pi_r21_chg" }, { status: "expired" }]) {
    await t.pool.query(`UPDATE balance_payment_links SET status='checkout_pending',checkout_session_id='cs_r21_chg' WHERE id=$1`, [l]);
    const sessions = staleSessions(t.state, script);
    const retrieve = sessions.retrieve;
    // the webhook frees the link while staff wait for Stripe
    sessions.retrieve = async (id: string, params?: any) => { const page = await retrieve(id, params); await t.pool.query(`UPDATE balance_payment_links SET status='active',checkout_session_id=NULL WHERE id=$1`, [l]); return page; };
    await assert.rejects(progress.staffReleaseStaleLink(t.tx, sessions, { ownerId: o, actor: "7", bookingId: b.id, now }), /^Error: LINK_CHANGED$/, script.status);
  }
  assert.equal((await t.pool.query(`SELECT 1 FROM payment_transactions WHERE provider_reference='pi_r21_chg'`)).rows.length, 0, "no money hold");
  for (const lang of ["el", "en"] as const) assert.ok((pmsDictionaries as any)[lang]["stp.err.LINK_CHANGED"]);
  assert.match((pmsDictionaries as any).el["stp.err.LINK_CHANGED"], /άλλαξε στο μεταξύ — ανανεώστε τη σελίδα/);
  assert.match(readFileSync("app/api/pms/reservations/[id]/stripe/route.ts", "utf8"), /"LINK_CHANGED"\]\.includes\(m\)/);
});

test("R21A NIT-4: the notice of a bank debit still pending says it repeats at each extension (every 15 days), as the run does", async () => {
  const t = await setup();
  const now = Date.now();
  const b = await t.booking({ card: true });
  const l = await t.link(b.id, { session: "cs_r21_async" });
  await t.pool.query(`UPDATE balance_payment_links SET checkout_expires_at=$1 WHERE id=$2`, [now - progress.CHECKOUT_GRACE_MS - 60_000, l]);
  const oldPage = Math.floor((now - progress.ASYNC_CHECKOUT_MS - 3600_000) / 1000);
  await progress.releaseStaleCheckouts(t.tx, o, b.id, now, staleSessions(t.state, { status: "complete", payment_status: "unpaid", pi: "pi_r21_async", piStatus: "processing", expiresAt: oldPage }));
  const [n] = (await t.pool.query(`SELECT title_el,title_en FROM pms_notifications WHERE link LIKE $1`, [`/pms/reservations/${b.id}#stale-checkout-%`])).rows;
  assert.match(n.title_el, /σε κάθε παράταση/);
  assert.match(n.title_en, /repeats at each extension/);
  assert.match(n.title_el, /αυτόματη ακύρωση/, "the blocked part still fits");
  // the next notice only once the extended expiry has passed (not the next day)
  assert.equal(Number((await t.row(`SELECT checkout_expires_at FROM balance_payment_links WHERE id=$1`, [l])).checkout_expires_at), now + progress.ASYNC_CHECKOUT_MS);
  assert.equal((await progress.staleCheckouts(t.pool, o, b.id, now + 86_400_000)).length, 0);
});

// ---------------- Review 22A ----------------

test("R22A LOW-1: the `expired` webhook releasing the old-amount page BEFORE revokeClosedPages runs → the link still ends revoked (never left active for the old amount); another page on the link is left alone", async () => {
  const t = await setup();
  const b = await t.booking();
  const l = await t.link(b.id, { session: "cs_r22a_old" });
  // Stripe closed the page (after the date change committed); its `checkout.session.expired` webhook arrives first
  assert.equal((await t.tx((c) => webhook.releaseBalanceCheckout(c, o, session(b, l, { id: "cs_r22a_old" })))).released, 1);
  assert.equal(await linkStatus(t, l), "active");
  await t.tx((c) => balancePayment.revokeClosedPages(c, o, [{ linkId: l, sessionId: "cs_r22a_old" }]));
  assert.equal(await linkStatus(t, l), "revoked");
  // the usual order (still checkout_pending) as before
  const l2 = await t.link(b.id, { session: "cs_r22a_pending" });
  await t.tx((c) => balancePayment.revokeClosedPages(c, o, [{ linkId: l2, sessionId: "cs_r22a_pending" }]));
  assert.equal(await linkStatus(t, l2), "revoked");
  // a link showing another page (a new one made on it meanwhile): untouched
  const l3 = await t.link(b.id, { status: "active", session: "cs_r22a_other" });
  await t.tx((c) => balancePayment.revokeClosedPages(c, o, [{ linkId: l3, sessionId: "cs_r22a_closed" }]));
  assert.equal(await linkStatus(t, l3), "active");
});

test("R22A NIT-2: staff release of a stale page Stripe shows paid whose payment is already recorded counts it as released", async () => {
  const t = await setup();
  const now = Date.now();
  const b = await t.booking({ card: true });
  const l = await t.link(b.id, { session: "cs_r22a_rec" });
  await t.pool.query(`UPDATE balance_payment_links SET checkout_expires_at=$1 WHERE id=$2`, [now - progress.CHECKOUT_GRACE_MS - 60_000, l]);
  await t.pool.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,$2,'stripe','pi_r22a_rec','payment','succeeded',20000,$3)`, [o, b.id, now]);
  assert.deepEqual(await progress.staffReleaseStaleLink(t.tx, staleSessions(t.state, { status: "complete", pi: "pi_r22a_rec" }), { ownerId: o, actor: "7", bookingId: b.id, now }), { released: 1, revoked: 0 });
  assert.equal(await linkStatus(t, l), "active", "the link pays what is left");
});

test("R22A NIT-3: a completed-unpaid balance page — its PaymentIntent failed (requires_payment_method / canceled) → the link is released; still on its way → extended; succeeded → waits for the paid event; Stripe failing → 503, nothing written", async () => {
  const t = await setup();
  const run = async (answer: () => Promise<any>, type = "checkout.session.completed") => {
    const b = await t.booking();
    const l = await t.link(b.id, { session: `cs_r22a_${b.id}` });
    const before = Number((await t.row(`SELECT checkout_expires_at FROM balance_payment_links WHERE id=$1`, [l])).checkout_expires_at);
    const event = { type, data: { object: { ...session(b, l, { id: `cs_r22a_${b.id}`, pi: `pi_r22a_${b.id}` }), mode: "payment", status: "complete", payment_status: "unpaid" } } };
    const hook = webhookRoute(t, event, answer);
    const res = await hook.post();
    const after = await t.row(`SELECT status,checkout_expires_at FROM balance_payment_links WHERE id=$1`, [l]);
    return { status: res.status, body: await res.json(), link: String(after.status), extended: Number(after.checkout_expires_at) > before, calls: hook.calls };
  };
  for (const piStatus of ["requires_payment_method", "canceled"]) {
    const r = await run(async () => ({ id: "pi", status: piStatus }));
    assert.equal(r.status, 200, piStatus);
    assert.equal(r.link, "active", `${piStatus}: the guest can pay again`);
    assert.equal(r.body.released, 1, piStatus);
  }
  for (const piStatus of ["processing", "requires_action"]) {
    const r = await run(async () => ({ id: "pi", status: piStatus }));
    assert.deepEqual([r.status, r.link, r.extended], [200, "checkout_pending", true], piStatus);
  }
  const paid = await run(async () => ({ id: "pi", status: "succeeded", latest_charge: okCharge }));
  assert.deepEqual([paid.status, paid.link, paid.extended, paid.body.pending], [200, "checkout_pending", false, true], "succeeded: the paid event records it");
  const down = await run(async () => { throw Error("Stripe down"); });
  assert.deepEqual([down.status, down.body.error, down.calls.tx, down.link, down.extended], [503, "STRIPE_UNREACHABLE", 0, "checkout_pending", false]);
  assert.deepEqual(JSON.parse(JSON.stringify(down.calls.retrieved[0])).slice(1), [{ expand: ["latest_charge"] }]);
  // Stripe refusing for good (unverified): kept in progress as before (extended)
  const refused = await run(async () => { throw Object.assign(Error("No such payment_intent"), { statusCode: 404, type: "StripeInvalidRequestError" }); });
  assert.deepEqual([refused.status, refused.link, refused.extended], [200, "checkout_pending", true]);
  // async_payment_succeeded with an unpaid page: nothing read, nothing written (as before)
  const late = await run(async () => { throw Error("not asked"); }, "checkout.session.async_payment_succeeded");
  assert.deepEqual([late.status, late.calls.retrieved.length, late.calls.tx], [200, 0, 0]);
});

test("R23A NIT-4: a stale page open at Stripe whose expire is refused — read again: `expired` (closed meanwhile) → released; still open / complete → kept", async () => {
  const t = await setup();
  const now = Date.now();
  const stale = async (session: string) => {
    const b = await t.booking({ card: true });
    const l = await t.link(b.id, { session });
    await t.pool.query(`UPDATE balance_payment_links SET checkout_expires_at=$1 WHERE id=$2`, [now - progress.CHECKOUT_GRACE_MS - 60_000, l]);
    return { b, l };
  };
  // open on the first read, the expire refused (Stripe or another caller expired it meanwhile), expired on the second read
  const gone = await stale("cs_r23_gone");
  let reads = 0;
  const raced = {
    retrieve: async (id: string) => { assert.equal(t.state.inTx, false); reads++; return { id, status: reads === 1 ? "open" : "expired", payment_status: "unpaid" }; },
    expire: async () => { assert.equal(t.state.inTx, false); throw Error("This Checkout Session is already expired"); },
  };
  assert.equal(await progress.releaseStaleCheckouts(t.tx, o, gone.b.id, now, raced), 1);
  assert.equal(reads, 2, "read again after the refused expire");
  assert.equal(await linkStatus(t, gone.l), "active");
  // still open on the second read: kept
  const open = await stale("cs_r23_open");
  const refused = staleSessions(t.state, { status: "open", expireFails: true });
  assert.equal(await progress.releaseStaleCheckouts(t.tx, o, open.b.id, now, refused), 0);
  assert.equal(await linkStatus(t, open.l), "checkout_pending");
});
