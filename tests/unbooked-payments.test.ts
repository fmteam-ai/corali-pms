// T6 (27/12/2026): «Πληρωμή χωρίς κράτηση» — an online payment that ended `paid_no_room` (paid after its hold ended,
// the room sold meanwhile) is resolved from the PMS: one Stripe refund of the whole amount (stable idempotency key from
// the hold), the refund webhook closes / reopens it, «Επιλύθηκε εκτός PMS» needs a note, the reconcile closes one
// refunded at Stripe and flags an old open one. Real schema (PGlite), Stripe faked: no network. No folio is ever touched.
/* eslint-disable @typescript-eslint/no-explicit-any -- dynamic modules loaded from source for PGlite tests */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { createRequire } from "node:module";
import ts from "typescript";
import { PGlite } from "@electric-sql/pglite";
import * as core from "../scripts/unbooked-payment-core.mjs";
import { reviewUnbookedPayments, stripeReconcile } from "../scripts/stripe-reconcile-core.mjs";
import { checkReliability } from "../scripts/reliability-core.mjs";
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
const notes: string[] = [];
const notifications = { pushNotification: async (c: Q, owner: string, n: { kind: string; titleEl: string; titleEn: string; link?: string }) => { notes.push(n.titleEl); await c.query(`INSERT INTO pms_notifications(owner_id,kind,title_el,title_en,link,created_at) VALUES($1,$2,$3,$4,$5,$6)`, [owner, n.kind, n.titleEl, n.titleEn, n.link ?? "/pms", Date.now()]); } };
const folio = moduleFromSource("lib/folio.ts");
const folioDb = moduleFromSource("lib/folio-db.ts", { "@/lib/folio": folio });
const refunds = moduleFromSource("lib/stripe-refunds.ts", { "@/lib/folio-db": folioDb, "@/lib/pms-notifications": notifications, "../scripts/unbooked-payment-core.mjs": core, "@/lib/ota-booking": moduleFromSource("lib/ota-booking.ts") });
const permissions = moduleFromSource("lib/security/permissions.ts");
const unbooked = moduleFromSource("lib/unbooked-payments.ts", { "@/lib/security/permissions": permissions, "@/lib/stripe-refunds": refunds, "../scripts/unbooked-payment-core.mjs": core });

const owner = { id: 7, role: "owner" };
const sec = () => Math.floor(Date.now() / 1000);
const event = (type: string, object: Record<string, unknown>) => ({ type, data: { object } });

async function setup() {
  const database = new PGlite();
  await database.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const pool = adapter(database);
  const tx = async (fn: (c: Q) => Promise<any>): Promise<any> => database.transaction((t) => fn(adapter(t as never)));
  let seq = 0;
  /** A hold that ended `paid_no_room` (as lib/booking-session-lifecycle recordPaidWithoutRoom leaves it). */
  async function paidNoRoom(x: { pi?: string; cents?: number; paidAgoMs?: number; provider?: string } = {}) {
    seq++;
    const at = Date.now() - (x.paidAgoMs ?? 60_000);
    const r = await pool.query(
      `INSERT INTO booking_sessions(owner_id,token,guest_first_name,guest_last_name,guest_email,guest_phone,country,check_in,check_out,guests,rooms_count,room_allocations,room_key,room_subtotal_cents,total_cents,status,recovery_due_at,created_at,updated_at,payment_gateway,payable_cents,unbooked_payment_provider,unbooked_payment_reference,unbooked_payment_cents)
       VALUES($1,$2,'Anna',$3,'anna@example.com','+300000000','GR','2027-07-10','2027-07-14',2,1,'[1]','double',40000,40000,'paid_no_room',$4,$4,$4,'stripe',40000,$5,$6,$7) RETURNING id`,
      [o, `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`, `Guest${seq}`, at, x.provider ?? "stripe", x.pi ?? `pi_late${seq}`, x.cents ?? 40000],
    );
    return { id: Number(r.rows[0].id), pi: x.pi ?? `pi_late${seq}` };
  }
  const resolution = async (id: number) => (await pool.query(`SELECT * FROM unbooked_payment_resolutions WHERE owner_id=$1 AND session_id=$2`, [o, id])).rows[0];
  const view = async (id: number): Promise<any> => (await core.listUnbookedPayments(pool, o)).find((x: any) => x.sessionId === id);
  const untouched = async () => {
    for (const t of ["bookings", "folio_entries", "stripe_refunds", "payment_transactions"]) assert.equal(Number((await pool.query(`SELECT count(*)::int n FROM ${t}`)).rows[0].n), 0, `${t}: nothing written`);
  };
  return { database, pool, tx, paidNoRoom, resolution, view, untouched };
}

/** Stripe faked: one refund per idempotency key (as Stripe does for 24 h). */
function fakeStripe(x: { received?: number; refunded?: number; status?: string; refundStatus?: string; failFirst?: number; list?: any[] } = {}) {
  const calls: { params: any; key: string }[] = [];
  const byKey = new Map<string, any>();
  let n = 0, failures = x.failFirst ?? 0;
  return {
    calls, byKey,
    listRefunds: async () => x.list ?? [...byKey.values()],
    retrieveIntent: async (id: string) => ({ id, status: x.status ?? "succeeded", amount_received: x.received ?? 40000, latest_charge: { id: "ch_1", amount_refunded: x.refunded ?? 0, disputed: false } }),
    createRefund: async (params: any, key: string) => {
      calls.push({ params, key });
      if (!byKey.has(key)) byKey.set(key, { id: `re_u${++n}`, object: "refund", amount: params.amount, currency: "eur", status: x.refundStatus ?? "succeeded", payment_intent: params.payment_intent, created: sec(), metadata: params.metadata });
      // an unsure answer: Stripe made the refund but the reply was lost (timeout / 5xx)
      if (failures > 0) { failures--; throw Object.assign(Error("timeout"), { statusCode: 500 }); }
      return byKey.get(key);
    },
  };
}

test("T6 refund: a double click sends ONE Stripe refund (one idempotency key), the item is refunded, audited; no folio, booking or payment written", async () => {
  const t = await setup();
  const s = await t.paidNoRoom({ pi: "pi_late" });
  assert.equal((await t.view(s.id)).state, "open");
  const stripe = fakeStripe();
  const input = { ownerId: o, user: owner, sessionId: s.id };
  const both = await Promise.allSettled([unbooked.refundUnbookedPayment(t.tx, stripe, input), unbooked.refundUnbookedPayment(t.tx, stripe, input)]);
  assert.ok(both.some((x) => x.status === "fulfilled"), JSON.stringify(both.map((x: any) => x.reason?.message)));
  for (const x of both) if (x.status === "rejected") assert.match((x.reason as Error).message, /UNBOOKED_CLOSED:refunded/, "the second press, once the first finished: closed");
  assert.equal(new Set(stripe.calls.map((c) => c.key)).size, 1, "one key");
  assert.equal(stripe.byKey.size, 1, "one refund at Stripe");
  assert.equal(stripe.calls[0].params.amount, 40000, "the whole amount");
  assert.deepEqual(JSON.parse(JSON.stringify(stripe.calls[0].params.metadata)), { kind: "unbooked_refund", owner_id: o, booking_session_id: String(s.id), attempt: "1", actor: "7" });
  const v = await t.view(s.id);
  assert.deepEqual([v.state, v.refundId, v.refundCents], ["refunded", "re_u1", 40000]);
  // a third press: refused before Stripe
  await assert.rejects(unbooked.refundUnbookedPayment(t.tx, stripe, input), /UNBOOKED_CLOSED:refunded/);
  assert.equal(stripe.byKey.size, 1);
  const audit = (await t.pool.query(`SELECT action,user_id FROM audit_logs WHERE entity_name='unbooked_payment' AND entity_id=$1 ORDER BY id`, [String(s.id)])).rows.map((r) => r.action);
  assert.deepEqual(audit, ["unbooked_payment.refund_requested", "unbooked_payment.refunded"]);
  await t.untouched();
  await t.database.close();
});

test("T6 refund: the idempotency key is stable (hold + PaymentIntent + attempt); an unsure Stripe answer keeps it — the retry sends the SAME refund", async () => {
  const t = await setup();
  const s = await t.paidNoRoom({ pi: "pi_unsure" });
  const key = core.unbookedRefundKey({ ownerId: o, sessionId: s.id, paymentIntent: "pi_unsure", attempt: 1 });
  assert.equal(key, `corali-unbooked-refund-${o}-${s.id}-pi_unsure-a1`);
  assert.equal(core.unbookedRefundKey({ ownerId: o, sessionId: s.id, paymentIntent: "pi_unsure", attempt: 1 }), key, "same input, same key");
  assert.throws(() => core.unbookedRefundKey({ ownerId: o, sessionId: s.id, paymentIntent: "seti_1", attempt: 1 }), /UNBOOKED_BAD_KEY/);
  const stripe = fakeStripe({ failFirst: 1 });
  await assert.rejects(unbooked.refundUnbookedPayment(t.tx, stripe, { ownerId: o, user: owner, sessionId: s.id }), /STRIPE_UNREACHABLE/);
  assert.equal((await t.view(s.id)).state, "refund_pending", "may have gone through: «refund in progress», not open");
  await assert.rejects(unbooked.resolveUnbookedManually(t.tx, { ownerId: o, user: owner, sessionId: s.id, note: "refunded by bank" }), /UNBOOKED_REFUND_PENDING/, "not closed by hand while Stripe may hold a refund");
  const r = await unbooked.refundUnbookedPayment(t.tx, stripe, { ownerId: o, user: owner, sessionId: s.id });
  assert.deepEqual(stripe.calls.map((c) => c.key), [key, key], "the retry used the same key");
  assert.equal(stripe.byKey.size, 1, "one refund");
  assert.deepEqual([r.refundId, r.state], ["re_u1", "refunded"]);
  // not a Stripe payment (card saved only): nothing to refund from here
  const card = await t.paidNoRoom({ pi: "seti_x" });
  await assert.rejects(unbooked.refundUnbookedPayment(t.tx, stripe, { ownerId: o, user: owner, sessionId: card.id }), /UNBOOKED_NOT_REFUNDABLE/);
  await t.untouched();
  await t.database.close();
});

test("T6 webhook: a pending refund then refund.updated succeeded closes the item (state follows Stripe, duplicate event changes nothing, no folio)", async () => {
  const t = await setup();
  const s = await t.paidNoRoom({ pi: "pi_wh" });
  const stripe = fakeStripe({ refundStatus: "pending" });
  const r = await unbooked.refundUnbookedPayment(t.tx, stripe, { ownerId: o, user: owner, sessionId: s.id });
  assert.equal(r.state, "refund_pending");
  const done = { ...[...stripe.byKey.values()][0], status: "succeeded" };
  const ans = await refunds.applyStripeRefundEvent(t.tx, { listRefunds: async () => [done] }, o, event("refund.updated", done));
  assert.equal(ans.status, 200);
  assert.deepEqual([ans.body.unbooked, ans.body.state, ans.body.changed], [true, "refunded", true], "not «UNKNOWN_PAYMENT» any more");
  assert.equal((await t.view(s.id)).state, "refunded");
  const again = await refunds.applyStripeRefundEvent(t.tx, { listRefunds: async () => [done] }, o, event("charge.refunded", { payment_intent: "pi_wh" }));
  assert.equal(again.body.changed, false);
  // a refund made in the Stripe Dashboard (no PMS metadata) for the whole amount closes it too
  const d = await t.paidNoRoom({ pi: "pi_dash" });
  await refunds.applyStripeRefundEvent(t.tx, { listRefunds: async () => [{ id: "re_dash", amount: 40000, currency: "eur", status: "succeeded", payment_intent: "pi_dash", created: sec(), metadata: {} }] }, o, event("charge.refunded", { payment_intent: "pi_dash" }));
  assert.deepEqual([(await t.view(d.id)).state, (await t.view(d.id)).refundId], ["refunded", "re_dash"]);
  // a payment that is neither a reservation's nor a paid_no_room: still ignored as before
  const unknown = await refunds.applyStripeRefundEvent(t.tx, { listRefunds: async () => [{ id: "re_x", amount: 100, status: "succeeded", payment_intent: "pi_OTHER" }] }, o, event("charge.refunded", { payment_intent: "pi_OTHER" }));
  assert.equal(unknown.body.reason, "UNKNOWN_PAYMENT");
  await t.untouched();
  await t.database.close();
});

test("T6 webhook: a failed refund puts the item back to open with the reason (staff told once); the next refund is a new attempt (new key)", async () => {
  const t = await setup();
  notes.length = 0;
  const s = await t.paidNoRoom({ pi: "pi_fail" });
  const stripe = fakeStripe({ refundStatus: "pending" });
  await unbooked.refundUnbookedPayment(t.tx, stripe, { ownerId: o, user: owner, sessionId: s.id });
  const failed = { ...[...stripe.byKey.values()][0], status: "failed", failure_reason: "expired_or_canceled_card" };
  await refunds.applyStripeRefundEvent(t.tx, { listRefunds: async () => [failed] }, o, event("refund.failed", failed));
  let v = await t.view(s.id);
  assert.deepEqual([v.state, v.lastError, v.attempt], ["failed", "expired_or_canceled_card", 2], "open again, with the reason");
  assert.equal((await t.resolution(s.id)).state, "open");
  assert.equal(notes.filter((n) => n.includes("ΑΠΕΤΥΧΕ")).length, 1);
  // the same failure again (refund.updated after refund.failed): nothing more
  await refunds.applyStripeRefundEvent(t.tx, { listRefunds: async () => [failed] }, o, event("refund.updated", failed));
  v = await t.view(s.id);
  assert.equal(v.attempt, 2, "a repeated event raises nothing");
  assert.equal(notes.filter((n) => n.includes("ΑΠΕΤΥΧΕ")).length, 1, "told once");
  // the next «Επιστροφή όλου του ποσού»: a new key (attempt 2) → a new refund
  const next = fakeStripe({ list: [failed] });
  const r = await unbooked.refundUnbookedPayment(t.tx, next, { ownerId: o, user: owner, sessionId: s.id });
  assert.equal(next.calls[0].key, `corali-unbooked-refund-${o}-${s.id}-pi_fail-a2`);
  assert.equal(r.state, "refunded");
  await t.untouched();
  await t.database.close();
});

test("T6 permission: the same as «Επιστροφή μέσω Stripe» (folios.write) — refused before Stripe and before any change", async () => {
  const t = await setup();
  const s = await t.paidNoRoom();
  const stripe = fakeStripe();
  assert.equal(unbooked.UNBOOKED_PERMISSION, "folios.write");
  for (const user of [{ id: 9, role: "readonly" }, { id: 9, role: "housekeeping" }, { id: 9, role: "admin", permissions: { "folios.write": false } }]) {
    await assert.rejects(unbooked.refundUnbookedPayment(t.tx, stripe, { ownerId: o, user, sessionId: s.id }), /FORBIDDEN/, user.role);
    await assert.rejects(unbooked.resolveUnbookedManually(t.tx, { ownerId: o, user, sessionId: s.id, note: "done outside" }), /FORBIDDEN/, user.role);
  }
  assert.equal(stripe.calls.length, 0, "nothing sent to Stripe");
  assert.equal(await t.resolution(s.id), undefined, "nothing changed");
  // wiring: the route asks the same permission as the reservation refund route, is audited and origin-checked
  const route = readFileSync("app/api/pms/payments/unbooked/route.ts", "utf8");
  assert.match(route, /requireApiUser\(UNBOOKED_PERMISSION\)/);
  assert.match(route, /assertTrustedOrigin\(request\)/);
  assert.match(route, /export const POST = audited\("unbooked_payment"/);
  assert.match(readFileSync("app/api/pms/reservations/[id]/stripe/route.ts", "utf8"), /requireApiUser\("folios\.write"\)/);
  for (const lang of ["el", "en"] as const) for (const k of ["pay.tabUnbooked", "pay.ub.refund", "pay.ub.resolve", "pay.ub.st.open", "pay.ub.st.refund_pending", "pay.ub.st.refunded", "pay.ub.st.failed", "pay.ub.st.resolved", "pay.ub.err.NOTE_REQUIRED", "pay.ub.err.STRIPE_UNREACHABLE"]) assert.ok((pmsDictionaries[lang] as Record<string, string>)[k], `${lang} ${k}`);
  assert.equal(pmsDictionaries.el["pay.tabUnbooked"], "Πληρωμή χωρίς κράτηση");
  await t.database.close();
});

test("T6 «Επιλύθηκε εκτός PMS»: a note is required; then closed (audited) — no refund afterwards, the webhook leaves it as it is, the approval center stops counting it", async () => {
  const t = await setup();
  const s = await t.paidNoRoom({ pi: "pi_manual" });
  for (const note of ["", "   ", "ok"]) await assert.rejects(unbooked.resolveUnbookedManually(t.tx, { ownerId: o, user: owner, sessionId: s.id, note }), /NOTE_REQUIRED/);
  assert.equal(await t.resolution(s.id), undefined);
  const count = async () => Number((await t.pool.query(`SELECT count(*)::int n FROM booking_sessions s WHERE owner_id=$1 AND status='paid_no_room' AND NOT EXISTS (SELECT 1 FROM unbooked_payment_resolutions u WHERE u.owner_id=s.owner_id AND u.session_id=s.id AND u.state IN ('refunded','resolved'))`, [o])).rows[0].n);
  assert.equal(await count(), 1);
  await unbooked.resolveUnbookedManually(t.tx, { ownerId: o, user: owner, sessionId: s.id, note: "  Guest moved to CR-2027-0042, paid at the desk  " });
  const v = await t.view(s.id);
  assert.deepEqual([v.state, v.note], ["resolved", "Guest moved to CR-2027-0042, paid at the desk"]);
  assert.equal(await count(), 0);
  assert.match(readFileSync("lib/approval-center-core.ts", "utf8"), /unbooked_payment_resolutions u WHERE u\.owner_id=s\.owner_id AND u\.session_id=s\.id AND u\.state IN \('refunded','resolved'\)/);
  const audit = (await t.pool.query(`SELECT action,user_id,payload_after FROM audit_logs WHERE entity_name='unbooked_payment' AND entity_id=$1`, [String(s.id)])).rows;
  assert.equal(audit.length, 1);
  assert.equal(audit[0].action, "unbooked_payment.resolved_manually");
  assert.equal(Number(audit[0].user_id), 7);
  await assert.rejects(unbooked.refundUnbookedPayment(t.tx, fakeStripe(), { ownerId: o, user: owner, sessionId: s.id }), /UNBOOKED_CLOSED:resolved/);
  await refunds.applyStripeRefundEvent(t.tx, { listRefunds: async () => [{ id: "re_late", amount: 40000, currency: "eur", status: "succeeded", payment_intent: "pi_manual", created: sec() }] }, o, event("charge.refunded", { payment_intent: "pi_manual" }));
  assert.equal((await t.view(s.id)).state, "resolved", "a resolved item stays resolved");
  await t.untouched();
  await t.database.close();
});

test("T6 reconcile: an open paid_no_room older than N hours is flagged (fail), a young one is info, one refunded at Stripe is closed; none is «not recorded»", async () => {
  const t = await setup();
  const old = await t.paidNoRoom({ pi: "pi_old", paidAgoMs: 20 * 3_600_000 });
  const young = await t.paidNoRoom({ pi: "pi_young", paidAgoMs: 3_600_000 });
  const back = await t.paidNoRoom({ pi: "pi_back", paidAgoMs: 30 * 3_600_000 });
  const now = Date.now(), fromMs = now - 2 * 86_400_000;
  const intents = ["pi_old", "pi_young", "pi_back"].map((id) => ({ id, status: "succeeded", amount: 40000, amount_received: 40000, created: sec() - 3600, metadata: {}, latest_charge: { amount_refunded: id === "pi_back" ? 40000 : 0 } }));
  const seen: string[] = [];
  const fetchImpl = (async (url: string) => {
    const u = new URL(url);
    seen.push(u.pathname);
    if (u.pathname === "/v1/payment_intents") return new Response(JSON.stringify({ data: intents, has_more: false }), { status: 200 });
    if (u.pathname === "/v1/refunds") {
      const pi = u.searchParams.get("payment_intent");
      return new Response(JSON.stringify({ data: pi === "pi_back" ? [{ id: "re_back", amount: 40000, currency: "eur", status: "succeeded", payment_intent: "pi_back", created: sec() }] : [] }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  const r = await stripeReconcile({ pool: t.pool, owner: o, secretKey: "sk_test_x", fromMs, toMs: now, fetchImpl, now });
  const by = (ref: string) => r.issues.filter((i: any) => i.providerRef === ref).map((i: any) => `${i.kind}:${i.level}`);
  assert.deepEqual(by("pi_old"), ["paid_no_room_open:fail"]);
  assert.deepEqual(by("pi_young"), ["paid_no_room_open:info"]);
  assert.deepEqual(by("pi_back"), ["paid_no_room_closed:info"]);
  assert.equal(r.issues.some((i: any) => i.kind === "stripe_not_recorded"), false, "a paid_no_room payment is not «not recorded»");
  assert.equal(r.totals.paidNoRoom, 2);
  assert.match(r.issues.find((i: any) => i.providerRef === "pi_old")!.detail, new RegExp(`πάνω από ${core.UNBOOKED_FLAG_HOURS} ώρες`));
  assert.equal((await t.view(back.id)).state, "refunded", "closed in the PMS");
  assert.deepEqual([(await t.view(old.id)).state, (await t.view(young.id)).state], ["open", "open"]);
  // the next run: the closed one is not read again
  seen.length = 0;
  await stripeReconcile({ pool: t.pool, owner: o, secretKey: "sk_test_x", fromMs, toMs: now, fetchImpl, now });
  assert.equal(seen.filter((p) => p === "/v1/refunds").length, 2);
  await t.untouched();
  await t.database.close();
});

test("T6 Operational Reliability: an open item older than N hours is a failure, a young one or a refund on its way a warning, a closed one is gone", async () => {
  const t = await setup();
  const old = await t.paidNoRoom({ pi: "pi_r_old", paidAgoMs: (core.UNBOOKED_FLAG_HOURS + 2) * 3_600_000 });
  const young = await t.paidNoRoom({ pi: "pi_r_young", paidAgoMs: 3_600_000 });
  const done = await t.paidNoRoom({ pi: "pi_r_done", paidAgoMs: 40 * 3_600_000 });
  await unbooked.resolveUnbookedManually(t.tx, { ownerId: o, user: owner, sessionId: done.id, note: "refunded by bank transfer" });
  const r = await checkReliability({ pool: t.pool, owner: o, now: Date.now() });
  const items = r.areas.find((a: any) => a.key === "payments")!.items.filter((i: any) => String(i.key).startsWith("paid-no-room:"));
  assert.deepEqual(items.map((i: any) => `${i.key}:${i.level}`).sort(), [`paid-no-room:${old.id}:fail`, `paid-no-room:${young.id}:warn`].sort());
  await t.database.close();
});

test("T6 refund refused by Stripe AFTER the request was sent: reopened with a NEW attempt (new key); refused before any Stripe call or unsure: same attempt", async () => {
  const t = await setup();
  const s = await t.paidNoRoom({ pi: "pi_refused" });
  const k = (attempt: number) => core.unbookedRefundKey({ ownerId: o, sessionId: s.id, paymentIntent: "pi_refused", attempt });
  const input = { ownerId: o, user: owner, sessionId: s.id };
  // refused before Stripe was asked for a refund (the PaymentIntent is not succeeded): the attempt is kept
  await assert.rejects(unbooked.refundUnbookedPayment(t.tx, fakeStripe({ status: "processing" }), input), /REFUND_NOT_SUCCEEDED/);
  assert.equal(Number((await t.resolution(s.id)).attempt), 1);
  // an unsure answer: the same key stays
  const unsure = fakeStripe({ failFirst: 1 });
  await assert.rejects(unbooked.refundUnbookedPayment(t.tx, unsure, input), /STRIPE_UNREACHABLE/);
  assert.equal(Number((await t.resolution(s.id)).attempt), 1);
  // Stripe answered «no» to the refund request itself (400): open again with attempt 2
  const keys: string[] = [];
  const refusing = { ...fakeStripe(), createRefund: async (_p: any, key: string) => { keys.push(key); throw Object.assign(Error("invalid"), { statusCode: 400, code: "amount_too_large" }); } };
  await assert.rejects(unbooked.refundUnbookedPayment(t.tx, refusing, input), /REFUND_REFUSED:amount_too_large/);
  const after = await t.resolution(s.id);
  assert.deepEqual([after.state, Number(after.attempt), after.last_error], ["open", 2, "REFUND_REFUSED:amount_too_large"]);
  assert.deepEqual(keys, [k(1)], "the refused request used attempt 1");
  // the retry is a new request (new idempotency key), not Stripe's stored error
  const ok = fakeStripe();
  const r = await unbooked.refundUnbookedPayment(t.tx, ok, input);
  assert.deepEqual(ok.calls.map((c) => c.key), [k(2)]);
  assert.equal(r.state, "refunded");
  await t.untouched();
  await t.database.close();
});

test("T6 reconcile: each item is applied in BEGIN/COMMIT on its own pool client (lock + write + audit together); an error rolls back and the client is released", async () => {
  const t = await setup();
  const a = await t.paidNoRoom({ pi: "pi_tx_ok", paidAgoMs: 30 * 3_600_000 });
  const b = await t.paidNoRoom({ pi: "pi_tx_bad", paidAgoMs: 30 * 3_600_000 });
  const log: string[] = [];
  let released = 0, failAudit = false;
  const pool = {
    query: t.pool.query,
    connect: async () => ({
      query: async (sql: string, params?: unknown[]) => {
        const s = sql.trim().replace(/\s+/g, " ");
        log.push(s);
        if (failAudit && /INSERT INTO audit_logs/i.test(sql)) throw Error("audit down");
        return t.pool.query(sql, params);
      },
      release: () => { released++; log.push("release"); },
    }),
  };
  const refunds = (pi: string) => pi.endsWith("_later") ? [] : [{ id: `re_${pi}`, amount: 40000, currency: "eur", status: "succeeded", payment_intent: pi, created: sec() }];
  const fetchImpl = (async (url: string) => new Response(JSON.stringify({ data: refunds(new URL(url).searchParams.get("payment_intent")!) }), { status: 200 })) as typeof fetch;
  const issues: any[] = [];
  // first only the good one (the bad one is made to fail on its audit row)
  await t.pool.query(`UPDATE booking_sessions SET unbooked_payment_reference='pi_tx_bad_later' WHERE id=$1`, [b.id]);
  await reviewUnbookedPayments({ pool, owner: o, secretKey: "sk_test_x", fetchImpl, now: Date.now(), issues });
  assert.equal((await t.view(a.id)).state, "refunded");
  const first = log.join(" | ");
  assert.match(first, /^BEGIN \| .*FOR UPDATE/);
  assert.ok(log[0] === "BEGIN" && log.includes("COMMIT") && log.indexOf("COMMIT") > log.findIndex((x) => /INSERT INTO audit_logs/i.test(x)), first);
  assert.equal(log.at(-1), "release");
  // the failing one: rolled back — no resolution written, the client still released
  await t.pool.query(`UPDATE booking_sessions SET unbooked_payment_reference='pi_tx_bad' WHERE id=$1`, [b.id]);
  log.length = 0; released = 0; failAudit = true;
  const issues2: any[] = [];
  await reviewUnbookedPayments({ pool, owner: o, secretKey: "sk_test_x", fetchImpl, now: Date.now(), issues: issues2 });
  assert.ok(log.includes("ROLLBACK") && !log.includes("COMMIT"), log.join(" | "));
  assert.equal(released, 1);
  assert.equal((await t.view(b.id)).state, "open", "nothing half-written");
  assert.equal(Number((await t.pool.query(`SELECT count(*)::int n FROM audit_logs WHERE entity_id=$1`, [String(b.id)])).rows[0].n), 0);
  assert.deepEqual(issues2.map((i) => `${i.kind}:${i.level}`), ["paid_no_room_open:fail"]);
  await t.database.close();
});
