// C0.1 (commercial 2027): every payment outcome of the booking engine against a real schema (PGlite).
// Success, duplicate webhook, guest cancel, provider expiry, failed/async payments, late confirmation with and
// without a free room, conflicting holds and bookings: never two bookings, never an overbooking, money always visible.
/* eslint-disable @typescript-eslint/no-explicit-any -- dynamic modules loaded from source for PGlite tests */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { createRequire } from "node:module";
import ts from "typescript";
import { PGlite } from "@electric-sql/pglite";

const require = createRequire(import.meta.url);
function moduleFromSource(path: string, dependencies: Record<string, unknown> = {}) {
  const compiled = ts.transpileModule(readFileSync(path, "utf8"), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  const exports: Record<string, unknown> = {};
  vm.runInNewContext(compiled, { exports, require: (name: string) => (name in dependencies ? dependencies[name] : require(name)), console: { ...console, error: () => undefined }, Date, JSON, String, Number, Math, Map, Set, Array, Error, Promise, Object, Buffer, Intl, crypto }, { filename: path });
  return exports as Record<string, any>;
}
type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, any>[]; rowCount: number }> };
const adapter = (d: { query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[]; affectedRows?: number }> }): Q => ({ query: async (sql, params = []) => { const r = await d.query(sql, params); return { rows: r.rows as Record<string, any>[], rowCount: r.affectedRows || r.rows.length }; } });

const o = "hotel-corali", IN = "2027-07-10", OUT = "2027-07-14";

async function setup() {
  const database = new PGlite();
  await database.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const pool = adapter(database);
  const tx = <T,>(fn: (c: Q) => Promise<T>) => database.transaction((t) => fn(adapter(t as never))) as Promise<T>;
  const notes: string[] = [], availability: string[] = [];
  const notifications = { pushNotification: async (_c: unknown, _o: string, n: { titleEl: string }) => { notes.push(n.titleEl); return 1; } };
  const channel = { enqueueAvailability: async (_c: unknown, _o: string, from: string, to: string, reason: string) => { availability.push(`${from}..${to}:${reason}`); } };
  const stripeFulfillment = moduleFromSource("lib/stripe-fulfillment.ts");
  const fulfillment = moduleFromSource("lib/booking-fulfillment.ts", { "@/lib/folio-db": { postOnlineFolio: async () => undefined }, "@/lib/pms-notifications": notifications, "@/lib/stripe-fulfillment": stripeFulfillment, "@/lib/channel-sync": channel });
  const lifecycle = moduleFromSource("lib/booking-session-lifecycle.ts", { "@/lib/channel-sync": channel, "@/lib/pms-notifications": notifications });
  const webhook = moduleFromSource("lib/stripe-booking-webhook.ts", { "@/lib/booking-fulfillment": fulfillment, "@/lib/stripe-fulfillment": stripeFulfillment, "@/lib/booking-session-lifecycle": lifecycle });
  for (const [id, code] of [[1, "101"], [2, "102"]] as const) await database.query(`INSERT INTO rooms(id,owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,$2,$3,'double',2,1,10000,'available')`, [id, o, code]);
  let seq = 0;
  async function hold(rooms: number[], opts: { status?: string; dueIn?: number } = {}) {
    seq++;
    const token = `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`, now = Date.now();
    const r = await database.query(
      `INSERT INTO booking_sessions(owner_id,token,guest_first_name,guest_last_name,guest_email,guest_phone,country,check_in,check_out,guests,rooms_count,room_allocations,room_key,room_subtotal_cents,total_cents,status,recovery_due_at,created_at,updated_at,payment_gateway,payable_cents,provider_session_id)
       VALUES($1,$2,'Anna',$3,'anna@example.com','+300000000','GR',$4,$5,2,$6,$7,'double',40000,40000,$8,$9,$10,$10,'stripe',40000,$11) RETURNING id`,
      [o, token, `Guest${seq}`, IN, OUT, rooms.length, JSON.stringify(rooms), opts.status ?? "payment_pending", now + (opts.dueIn ?? 31 * 60_000), now, `cs_test_${seq}`],
    );
    return { id: Number((r.rows[0] as { id: number }).id), token };
  }
  const paid = (h: { id: number; token: string }, amount = 40000, ref = `pi_${h.id}`) => ({
    kind: "secured", sessionId: h.id, secured: "paid",
    session: { mode: "payment", payment_status: "paid", currency: "eur", amount_total: amount, metadata: { owner_id: o, booking_session_id: String(h.id), token: h.token } },
    payment: { provider: "stripe", reference: ref, amountCents: amount, status: "succeeded" },
  });
  const bookings = async () => (await pool.query(`SELECT id,room_id,reference FROM bookings WHERE owner_id=$1 ORDER BY id`, [o])).rows;
  const status = async (id: number) => (await pool.query(`SELECT * FROM booking_sessions WHERE id=$1`, [id])).rows[0];
  return { database, pool, tx, lifecycle, webhook, hold, paid, bookings, status, notes, availability };
}

test("successful payment creates exactly one booking; a duplicate webhook changes nothing; the return page shows the reference", async () => {
  const t = await setup();
  const h = await t.hold([1]);
  const first = await t.webhook.applyBookingCheckoutEvent(t.tx, o, t.paid(h));
  assert.equal(first.status, 200);
  const again = await t.webhook.applyBookingCheckoutEvent(t.tx, o, t.paid(h));
  assert.equal(again.status, 200);
  assert.equal(again.body.duplicate, true);
  const b = await t.bookings();
  assert.equal(b.length, 1);
  const s = await t.status(h.id);
  assert.equal(s.status, "completed");
  assert.equal(Number(s.fulfilled_booking_id), Number(b[0].id));
  const view = await t.lifecycle.checkoutStatusForGuest(t.pool, o, h.token);
  assert.equal(view.state, "confirmed");
  assert.equal(view.reference, b[0].reference);
  // Thank-you page (/book/result): the guest's own stay, amounts once confirmed.
  assert.equal(typeof view.paidCents, "number");
  assert.equal(view.totalCents - view.paidCents, view.balanceCents);
  assert.ok(view.adults >= 1 && view.rooms >= 1);
  assert.equal((await t.lifecycle.checkoutStatusForGuest(t.pool, o, "00000000-0000-4000-8000-999999999999")).state, "unknown");
});

test("guest cancels: Stripe checkout is closed first, then the room is released and can be booked again at once", async () => {
  const t = await setup();
  const h = await t.hold([1]);
  const expired: string[] = [];
  const state = await t.tx((c) => t.lifecycle.cancelCheckout(c, o, h.token, async (id: string) => { expired.push(id); return "expired"; }));
  assert.equal(state, "cancelled");
  assert.deepEqual(expired, [`cs_test_${h.id}`]);
  assert.equal((await t.status(h.id)).status, "payment_cancelled");
  // Result page «try again»: dates come back, but no name or amounts for a stay that was not booked.
  const back = await t.lifecycle.checkoutStatusForGuest(t.pool, o, h.token) as Record<string, unknown>;
  assert.equal(back.checkIn, IN);
  assert.equal(back.checkOut, OUT);
  assert.equal(back.reference, null);
  assert.equal("firstName" in back || "paidCents" in back, false);
  assert.ok(t.availability.some((x) => x.endsWith("hold_payment_cancelled")), "OTA availability re-pushed");
  // The same room is free for a new attempt (D-08: no more 31-minute block on retry).
  const retry = await t.hold([1]);
  assert.equal(await t.tx((c) => t.lifecycle.roomsStillFree(c, o, { id: retry.id, room_allocations: "[1]", check_in: IN, check_out: OUT })), true);
  // Cancelling twice is harmless.
  assert.equal(await t.tx((c) => t.lifecycle.cancelCheckout(c, o, h.token, async () => "expired")), "cancelled");
});

test("cancel is refused while Stripe reports the checkout as paid or unreachable: the hold stays, nothing is released", async () => {
  const t = await setup();
  const h = await t.hold([1]);
  assert.equal(await t.tx((c) => t.lifecycle.cancelCheckout(c, o, h.token, async () => "complete")), "processing");
  assert.equal(await t.tx((c) => t.lifecycle.cancelCheckout(c, o, h.token, async () => "unknown")), "processing");
  assert.equal((await t.status(h.id)).status, "payment_pending");
  // The confirmation that follows still creates the booking.
  assert.equal((await t.webhook.applyBookingCheckoutEvent(t.tx, o, t.paid(h))).status, 200);
  assert.equal((await t.bookings()).length, 1);
});

test("expired and failed checkouts release the hold; a release never undoes a completed booking", async () => {
  const t = await setup();
  const a = await t.hold([1]), b = await t.hold([2]);
  assert.equal((await t.webhook.applyBookingCheckoutEvent(t.tx, o, { kind: "expired", sessionId: a.id })).body.released, true);
  assert.equal((await t.webhook.applyBookingCheckoutEvent(t.tx, o, { kind: "failed", sessionId: b.id })).body.released, true);
  assert.equal((await t.status(a.id)).status, "expired");
  assert.equal((await t.status(b.id)).status, "payment_failed");
  const c = await t.hold([1]);
  await t.webhook.applyBookingCheckoutEvent(t.tx, o, t.paid(c));
  assert.equal(await t.tx((cl) => t.lifecycle.releaseHold(cl, o, c.id, "expired")), false);
  assert.equal((await t.status(c.id)).status, "completed");
});

test("late confirmation after the hold ended: booked only if the room is still free", async () => {
  const t = await setup();
  const h = await t.hold([1]);
  await t.webhook.applyBookingCheckoutEvent(t.tx, o, { kind: "expired", sessionId: h.id });
  const r = await t.webhook.applyBookingCheckoutEvent(t.tx, o, t.paid(h));
  assert.equal(r.status, 200);
  assert.equal(r.body.paidWithoutRoom, undefined);
  assert.equal((await t.bookings()).length, 1);
  assert.equal((await t.status(h.id)).status, "completed");
});

test("late confirmation when the room was sold meanwhile: no booking, payment kept for refund, staff alerted once", async () => {
  const t = await setup();
  const h = await t.hold([1]);
  await t.webhook.applyBookingCheckoutEvent(t.tx, o, { kind: "expired", sessionId: h.id });
  const other = await t.hold([1]);
  await t.webhook.applyBookingCheckoutEvent(t.tx, o, t.paid(other));
  const r = await t.webhook.applyBookingCheckoutEvent(t.tx, o, t.paid(h, 40000, "pi_late"));
  assert.equal(r.status, 200, "Stripe must not retry forever");
  assert.equal(r.body.paidWithoutRoom, true);
  assert.equal((await t.bookings()).length, 1, "no overbooking");
  const s = await t.status(h.id);
  assert.equal(s.status, "paid_no_room");
  assert.equal(s.unbooked_payment_reference, "pi_late");
  assert.equal(Number(s.unbooked_payment_cents), 40000);
  const alerts = t.notes.filter((n) => n.startsWith("ΠΡΟΣΟΧΗ"));
  assert.equal(alerts.length, 1);
  await t.webhook.applyBookingCheckoutEvent(t.tx, o, t.paid(h, 40000, "pi_late"));
  assert.equal(t.notes.filter((n) => n.startsWith("ΠΡΟΣΟΧΗ")).length, 1, "duplicate delivery does not alert again");
  assert.equal((await t.lifecycle.checkoutStatusForGuest(t.pool, o, h.token)).state, "needs_attention");
});

test("late confirmation while another guest is paying for the same room: that guest keeps the room", async () => {
  const t = await setup();
  const h = await t.hold([1]);
  await t.webhook.applyBookingCheckoutEvent(t.tx, o, { kind: "expired", sessionId: h.id });
  const other = await t.hold([1]);
  const r = await t.webhook.applyBookingCheckoutEvent(t.tx, o, t.paid(h));
  assert.equal(r.body.paidWithoutRoom, true);
  assert.equal((await t.bookings()).length, 0);
  assert.equal((await t.status(other.id)).status, "payment_pending");
});

test("a booking entered by staff over an active hold: the multi-room payment rolls back completely and is flagged", async () => {
  const t = await setup();
  const h = await t.hold([1, 2]);
  await t.database.query(`INSERT INTO bookings(owner_id,reference,guest_name,guest_language,check_in,check_out,status,room_id,total_cents,balance_cents,adults,children,created_at) VALUES($1,'CR-STAFF','Walk In','el',$2,$3,'confirmed',2,30000,0,2,0,$4)`, [o, IN, OUT, Date.now()]);
  const r = await t.webhook.applyBookingCheckoutEvent(t.tx, o, t.paid(h));
  assert.equal(r.body.paidWithoutRoom, true);
  assert.deepEqual((await t.bookings()).map((b) => b.reference), ["CR-STAFF"], "room 1 was not booked half-way");
  assert.equal((await t.status(h.id)).status, "paid_no_room");
});

test("wrong amount or forged metadata never creates a booking and is not acknowledged", async () => {
  const t = await setup();
  const h = await t.hold([1]);
  assert.equal((await t.webhook.applyBookingCheckoutEvent(t.tx, o, t.paid(h, 100))).status, 409);
  const forged = t.paid(h);
  forged.session.metadata.token = "someone-else";
  assert.equal((await t.webhook.applyBookingCheckoutEvent(t.tx, o, forged)).status, 409);
  assert.equal((await t.bookings()).length, 0);
  assert.equal((await t.status(h.id)).status, "payment_pending");
});

test("asynchronous payment keeps the hold while it settles, and its failure releases the room", async () => {
  const t = await setup();
  const h = await t.hold([1]);
  const before = Number((await t.status(h.id)).recovery_due_at);
  const r = await t.webhook.applyBookingCheckoutEvent(t.tx, o, { kind: "processing", sessionId: h.id });
  assert.equal(r.body.holdExtended, true);
  const s = await t.status(h.id);
  assert.ok(Number(s.recovery_due_at) >= before + 60 * 60_000);
  assert.ok(Number(s.async_pending_at) > 0);
  assert.equal((await t.lifecycle.checkoutStatusForGuest(t.pool, o, h.token)).state, "processing");
  await t.webhook.applyBookingCheckoutEvent(t.tx, o, { kind: "failed", sessionId: h.id });
  assert.equal((await t.status(h.id)).status, "payment_failed");
});

test("guest-facing states and checkout limits", async () => {
  const t = await setup();
  const now = 1_000_000;
  assert.equal(t.lifecycle.guestCheckoutState("payment_pending", now + 1, now), "processing");
  assert.equal(t.lifecycle.guestCheckoutState("payment_pending", now - 1, now), "expired");
  assert.equal(t.lifecycle.guestCheckoutState("payment_creation_failed", 0, now), "failed");
  assert.equal(t.lifecycle.guestCheckoutState("paid_no_room", 0, now), "needs_attention");
  const limits = t.lifecycle.checkoutLimits;
  assert.ok(limits.perIp <= 10 && limits.perEmail <= 5 && limits.windowMs >= 10 * 60_000);
  const route = readFileSync("app/api/public/checkout/route.ts", "utf8");
  assert.match(route, /allowAttempt\(`checkout:ip:/);
  assert.match(route, /allowAttempt\(`checkout:email:/);
  assert.match(route, /payment=success&s=\$\{token\}/);
  assert.match(route, /\/book\/result\?payment=success&s=\$\{token\}/);
  assert.match(route, /\/book\/result\?payment=cancelled&s=\$\{token\}/);
  assert.match(route, /provider_session_id=\$1/);
  const hook = readFileSync("app/api/webhooks/stripe/route.ts", "utf8");
  assert.match(hook, /checkout\.session\.expired/);
  assert.match(hook, /checkout\.session\.async_payment_failed/);
});

test("R11 LOW-2 (E): a deposit found refunded / disputed by the time Stripe tells us confirms the booking with nothing paid; the deposit is a money hold (unknown row, unknown attempt, staff told once)", async () => {
  const t = await setup();
  const h = await t.hold([1]);
  const intent = { id: "pi_dep_r11", status: "succeeded", amount_received: 40000, currency: "eur", latest_charge: { id: "ch_dep", amount_refunded: 5000, disputed: false } };
  const ev = { ...t.paid(h, 40000, "pi_dep_r11"), moneyProblem: { reason: "partial_refund", keptCents: 35000, refundedCents: 5000 }, intent };
  assert.equal((await t.webhook.applyBookingCheckoutEvent(t.tx, o, ev)).status, 200);
  const [b] = await t.bookings();
  const booking = (await t.pool.query(`SELECT status,total_cents,balance_cents FROM bookings WHERE id=$1`, [b.id])).rows[0];
  assert.deepEqual([booking.status, Number(booking.total_cents) - Number(booking.balance_cents)], ["confirmed", 0], "confirmed, nothing counted as paid");
  const rows = (await t.pool.query(`SELECT status,amount_cents FROM payment_transactions WHERE provider_reference='pi_dep_r11'`)).rows;
  assert.deepEqual(rows.map((r) => [r.status, Number(r.amount_cents)]), [["unknown", 40000]]);
  const attempts = (await t.pool.query(`SELECT status,provider_reference FROM balance_collection_attempts WHERE booking_id=$1`, [b.id])).rows;
  assert.deepEqual(attempts.map((a) => [a.status, a.provider_reference]), [["unknown", "pi_dep_r11"]]);
  const notices = async () => (await t.pool.query(`SELECT title_el FROM pms_notifications WHERE owner_id=$1 AND title_el LIKE '%pi_dep_r11%'`, [o])).rows.map((r) => String(r.title_el));
  assert.equal((await notices()).length, 1);
  assert.match((await notices())[0], /προκαταβολή/);
  // Stripe's retry changes nothing
  assert.equal((await t.webhook.applyBookingCheckoutEvent(t.tx, o, ev)).body.duplicate, true);
  assert.equal((await notices()).length, 1);
  assert.equal((await t.pool.query(`SELECT 1 FROM payment_transactions WHERE provider_reference='pi_dep_r11'`)).rows.length, 1);
  // a clean deposit is still paid as before
  const c = await t.hold([2]);
  assert.equal((await t.webhook.applyBookingCheckoutEvent(t.tx, o, { ...t.paid(c, 40000, "pi_dep_ok"), moneyProblem: null })).status, 200);
  assert.equal((await t.pool.query(`SELECT status FROM payment_transactions WHERE provider_reference='pi_dep_ok'`)).rows[0].status, "succeeded");
});
