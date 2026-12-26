// Booking history (owner 26/12/2026): where / when / by whom a booking was made and every change since, by name.
// Pure parts (actor naming, source per channel, before → after, merged timeline order) plus PGlite checks of the
// history writes (online booking, upgrade, savepoint, 'move' reserved), the loader (names, redaction), the reception
// create audit (entity_id = the reservation) and the cron write points.
/* eslint-disable @typescript-eslint/no-explicit-any -- dynamic modules loaded from source for PGlite tests */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { createRequire } from "node:module";
import ts from "typescript";
import { PGlite } from "@electric-sql/pglite";
import { actorOf, athensDateTime, bookingSource, buildTimeline, changedFields, historyValue, otaName } from "../lib/booking-history-core.ts";
import { recordBookingHistory, historySnapshot } from "../scripts/room-hold-core.mjs";

const require = createRequire(import.meta.url);
function moduleFromSource(path: string, dependencies: Record<string, unknown> = {}) {
  const compiled = ts.transpileModule(readFileSync(path, "utf8"), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  const exports: Record<string, unknown> = {};
  vm.runInNewContext(compiled, { exports, require: (name: string) => (name in dependencies ? dependencies[name] : require(name)), console: { ...console, error: () => undefined }, Date, JSON, String, Number, Math, Map, Set, Array, Error, Promise, Object, Buffer, Intl, crypto, Response, Request, URL }, { filename: path });
  return exports as Record<string, any>;
}
type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, any>[]; rowCount: number }> };
const adapter = (d: { query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[]; affectedRows?: number }> }): Q => ({ query: async (sql, params = []) => { const r = await d.query(sql, params); return { rows: r.rows as Record<string, any>[], rowCount: r.affectedRows || r.rows.length }; } });
const o = "hotel-corali";
const plain = <T,>(v: T): T => JSON.parse(JSON.stringify(v));

async function database() {
  const d = new PGlite();
  await d.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  return { d, pool: adapter(d) };
}
async function staff(pool: Q, name: string) {
  return Number((await pool.query(`INSERT INTO pms_staff_users(owner_id,username,display_name,email,password_hash,totp_secret,role,active,created_at,updated_at) VALUES($1,$2,$3,$4,'x','x','reception',1,1,1) RETURNING id`, [o, name.toLowerCase().replace(/\W/g, ""), name, `${name.length}@example.com`])).rows[0].id);
}
async function booking(pool: Q, extra: Record<string, unknown> = {}) {
  const cols = { owner_id: o, reference: "CR-1", guest_name: "Anna Rossi", check_in: "2027-07-10", check_out: "2027-07-14", channel: "direct", status: "confirmed", total_cents: 40000, balance_cents: 40000, created_at: 1_800_000_000_000, ...extra };
  const keys = Object.keys(cols);
  return (await pool.query(`INSERT INTO bookings(${keys.join(",")}) VALUES(${keys.map((_, i) => `$${i + 1}`).join(",")}) RETURNING *`, Object.values(cols))).rows[0];
}

// ───────── pure ─────────

test("actors are named: staff by their name, the fixed tags as Guest / Stripe / System / Channex / API", () => {
  assert.deepEqual(plain(actorOf("7", {}, "Maria P.")), { kind: "staff", name: "Maria P." });
  assert.deepEqual(plain(actorOf("7")), { kind: "staff", name: "#7" }, "a deleted user still shows their number");
  for (const [id, kind] of [["guest", "guest"], ["guest-change", "guest"], ["online", "online"], ["stripe-webhook", "stripe"], ["stripe", "stripe"], ["auto-balance", "stripe"], ["system", "system"], ["cron", "system"], ["channex", "channex"], ["api:k1", "api"]] as const) {
    assert.equal(actorOf(id).kind, kind, id);
  }
  assert.equal(actorOf("api:k1").name, "k1");
  assert.deepEqual(plain(actorOf("guestbook")), { kind: "unknown", name: "guestbook" }, "only the guest tags count as the guest");
});

test("source of a booking for each channel", () => {
  assert.deepEqual(plain(bookingSource({ channel: "booking.com", external_channel: "booking.com" })), { kind: "ota", channel: null, ota: "Booking.com", by: { kind: "channex", name: null } });
  assert.equal(bookingSource({ channel: "expedia", external_channel: "expedia" }).ota, "Expedia");
  assert.deepEqual(plain(bookingSource({ channel: "direct", booking_session_id: 12 })), { kind: "online", channel: null, ota: null, by: { kind: "online", name: null } });
  // reception: the staff user of the 'created' row, and the channel when it is not plain «direct»
  assert.deepEqual(plain(bookingSource({ channel: "phone" }, { actor_id: "3", actor_name: "Eleni" })), { kind: "reception", channel: "phone", ota: null, by: { kind: "staff", name: "Eleni" } });
  assert.deepEqual(plain(bookingSource({ channel: "walk_in" }, { actor_id: "3", actor_name: "Eleni" })).channel, "walk_in");
  assert.equal(bookingSource({ channel: "direct" }, { actor_id: "3", actor_name: "Eleni" }).channel, null);
  // online / OTA / guest told by the creation row's actor (new rows of fulfilment and the channel sync)
  assert.equal(bookingSource({ channel: "direct" }, { actor_id: "online" }).kind, "online");
  assert.equal(bookingSource({ channel: "airbnb" }, { actor_id: "channex" }).ota, "Airbnb");
  assert.equal(bookingSource({ channel: "direct" }, { actor_id: "guest" }).kind, "guest");
  // older bookings without a creation row
  assert.deepEqual(plain(bookingSource({ channel: "walk_in" })), { kind: "reception", channel: "walk_in", ota: null, by: null });
  assert.equal(bookingSource({ channel: "direct", payment_provider: "stripe" }).kind, "online");
  assert.equal(bookingSource({ channel: "direct" }).kind, "unknown");
  assert.equal(otaName("hotels.com"), "Hotels.com");
  assert.equal(otaName("trivago"), "Trivago");
});

test("before → after: only real changes of the history fields, rooms by code, money and status formatted", () => {
  const before = { status: "confirmed", room_id: 1, check_in: "2027-07-10", total_cents: 40000, guest_phone: "", payment_method_ref: "pm_1", reference: "CR-1" };
  const after = { status: "cancelled", room_id: 2, check_in: "2027-07-10", total_cents: 45000, guest_phone: "+30 69", payment_method_ref: "pm_2", reference: "CR-1", adults: 3 };
  const c = plain(changedFields(JSON.stringify(before), JSON.stringify(after), { 1: "101", 2: "202" }));
  assert.deepEqual(c, [
    { field: "status", from: "confirmed", to: "cancelled" },
    { field: "room_id", from: "101", to: "202" },
    { field: "total_cents", from: "40000", to: "45000" },
    { field: "guest_phone", from: "", to: "+30 69" },
  ], "adults is on one side only; card refs and the reference are not history fields");
  const fmt = { money: (n: number) => `€${(n / 100).toFixed(2)}`, status: (s: string) => s.toUpperCase() };
  assert.equal(historyValue("total_cents", "45000", fmt), "€450.00");
  assert.equal(historyValue("status", "cancelled", fmt), "CANCELLED");
  assert.equal(historyValue("guest_phone", "", fmt), "—");
  assert.deepEqual(changedFields("not json", "{}"), []);
  // times in the hotel's zone: 12:30 UTC in July is 15:30 in Athens
  assert.match(athensDateTime(Date.UTC(2027, 6, 1, 12, 30), "en-GB"), /01\/07\/2027,? 15:30/);
  assert.equal(athensDateTime(0, "en-GB"), "—");
});

test("the merged timeline: newest first, creation last at the same instant, actors named, one creation only", () => {
  const ev = plain(buildTimeline({
    booking: { created_at: 1000, channel: "direct" },
    audit: [
      { id: 1, actor_id: "5", actor_name: "Eleni", action: "created", before_json: "{}", after_json: "{}", created_at: 1000 },
      { id: 2, actor_id: "5", actor_name: "Eleni", action: "move", before_json: JSON.stringify({ room_id: 1 }), after_json: JSON.stringify({ room_id: 2 }), created_at: 3000 },
      { id: 3, actor_id: "system", action: "auto_cancel_unpaid", before_json: JSON.stringify({ status: "confirmed" }), after_json: JSON.stringify({ status: "cancelled" }), created_at: 5000 },
      { id: 4, actor_id: "channex", action: "created", before_json: "{}", after_json: "{}", created_at: 1500 },
    ],
    folio: [
      { id: 1, entry_type: "charge", description: "Minibar", amount_cents: 1200, actor_id: "6", actor_name: "Nikos", created_at: 1000 },
      { id: 2, entry_type: "payment", description: "Stripe", amount_cents: -1200, actor_id: "stripe-webhook", created_at: 4000 },
      { id: 3, entry_type: "payment", description: "prior", amount_cents: -100, actor_id: "system", created_at: 0 },
    ],
    logs: [
      { id: 1, entity_name: "guest_identity", action: "post", user_id: 5, display_name: "Eleni", created_at: 4500 },
      { id: 2, entity_name: "checkin_link", action: "post", user_id: 6, display_name: "Nikos", created_at: 2000, channel: "whatsapp" },
      { id: 3, entity_name: "fiscal_document", action: "issue", user_id: 6, created_at: 2500 },
      { id: 4, entity_name: "manage_link", action: "post", user_id: 6, created_at: 2600, channel: "AB12345 secret" },
    ],
    checkins: [{ submitted_at: 2200 }],
    fiscal: [{ id: 1, invoice_type: "11.1", series: "A", aa: 7, total_cents: 40000, status: "sent", created_by: "6", actor_name: "Nikos", created_at: 2500 }],
    rooms: { 1: "101", 2: "202" },
  }));
  assert.deepEqual(ev.map((e: any) => [e.at, e.kind, e.action]), [
    [5000, "change", "auto_cancel_unpaid"], [4500, "log", "guest_identity"], [4000, "folio", "payment"], [3000, "change", "move"],
    [2600, "log", "manage_link"], [2500, "fiscal", "sent"], [2200, "checkin", "checkin_online"], [2000, "log", "checkin_link"],
    [1000, "folio", "charge"], [1000, "created", "created"],
  ], "newest first; the fiscal «issue» click and the undated line are left out; only the first creation row counts");
  assert.deepEqual(ev[0].actor, { kind: "system", name: null });
  assert.deepEqual(ev[0].changes, [{ field: "status", from: "confirmed", to: "cancelled" }]);
  assert.deepEqual(ev[3].changes, [{ field: "room_id", from: "101", to: "202" }]);
  assert.deepEqual(ev[9].actor, { kind: "staff", name: "Eleni" });
  assert.deepEqual(ev[2].actor, { kind: "stripe", name: null });
  assert.equal(ev[7].detail, "post · whatsapp");
  assert.equal(ev[4].detail, "post", "only a known channel word is shown from a log payload");
  assert.equal(ev[5].detail, "11.1 A-7");
  // no creation row (older booking): the creation is still listed, by its source
  const old = plain(buildTimeline({ booking: { created_at: 10, channel: "direct", booking_session_id: 3 }, audit: [], folio: [], logs: [], checkins: [] }));
  assert.deepEqual(old, [{ at: 10, actor: { kind: "online", name: null }, kind: "created", action: "created", changes: [], amountCents: null, detail: "", ip: "" }]);
});

// ───────── history writes ─────────

test("history write: compact snapshot (no card / payment / ID values), 'move' refused, a failure inside a transaction does not abort it", async () => {
  const { d, pool } = await database();
  const b = await booking(pool, { payment_customer_ref: "cus_SECRET", payment_method_ref: "pm_SECRET", stripe_authorization_ref: "pi_SECRET" });
  assert.equal(await recordBookingHistory(pool, { ownerId: o, bookingId: b.id, actor: "system", action: "auto_cancel_unpaid", before: { ...b, document_number: "AB123" }, after: { ...b, status: "cancelled" } }), true);
  const row = (await pool.query(`SELECT * FROM reservation_audit WHERE booking_id=$1`, [b.id])).rows[0];
  assert.equal(row.actor_id, "system");
  assert.doesNotMatch(row.before_json + row.after_json, /SECRET|AB123|document/);
  assert.equal(JSON.parse(row.after_json).status, "cancelled");
  assert.deepEqual(Object.keys(historySnapshot({ status: "x", card: "4242", payment_method_ref: "pm" })), ["status"]);
  // 'move' is the TV / room features' own action: never written here
  assert.equal(await recordBookingHistory(pool, { ownerId: o, bookingId: b.id, actor: "1", action: "move", before: b, after: b }), false);
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM reservation_audit WHERE action='move'`)).rows[0].n, 0);
  // inside a transaction a failing history insert (bad booking id) rolls back to its savepoint; the booking change commits
  await d.transaction(async (tx) => {
    const c = adapter(tx as never);
    await c.query(`UPDATE bookings SET status='cancelled' WHERE id=$1`, [b.id]);
    assert.equal(await recordBookingHistory(c, { ownerId: o, bookingId: "not-a-number", actor: "system", action: "auto_cancel_unpaid", before: b, after: b }), false);
    await c.query(`UPDATE bookings SET balance_cents=0 WHERE id=$1`, [b.id]);
  });
  const after = (await pool.query(`SELECT status,balance_cents FROM bookings WHERE id=$1`, [b.id])).rows[0];
  assert.deepEqual([after.status, Number(after.balance_cents)], ["cancelled", 0]);
});

test("online booking (booking engine / Stripe fulfilment) writes its creation row in the same transaction, actor 'online'", async () => {
  const { d, pool } = await database();
  await d.query(`INSERT INTO rooms(id,owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES(1,$1,'101','double',2,1,10000,'available')`, [o]);
  const fulfillment = moduleFromSource("lib/booking-fulfillment.ts", { "@/lib/folio-db": { postOnlineFolio: async () => undefined }, "@/lib/pms-notifications": { pushNotification: async () => 1 }, "@/lib/stripe-fulfillment": moduleFromSource("lib/stripe-fulfillment.ts"), "@/lib/channel-sync": { enqueueAvailability: async () => undefined } });
  const s = (await pool.query(
    `INSERT INTO booking_sessions(owner_id,token,guest_first_name,guest_last_name,guest_email,guest_phone,country,check_in,check_out,guests,children,rooms_count,room_allocations,room_key,rate_policy,room_subtotal_cents,total_cents,status,recovery_due_at,created_at,updated_at,payment_gateway,payable_cents,cancellation_days,refund_percent)
     VALUES($1,'tok','Anna','G','anna@example.com','+300000000','GR','2027-07-10','2027-07-14',2,0,1,'[1]','double','flexible',40000,40000,'payment_pending',$2,$2,$2,'stripe',40000,7,100) RETURNING *`, [o, Date.now()])).rows[0];
  const id = await d.transaction(async (tx) => fulfillment.fulfillBookingSession(adapter(tx as never), o, s, { provider: "stripe", reference: "pi_1", amountCents: 40000, customerRef: "cus_SECRET", paymentMethodRef: "pm_SECRET" }));
  const rows = (await pool.query(`SELECT actor_id,action,before_json,after_json FROM reservation_audit WHERE booking_id=$1`, [id])).rows;
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].actor_id, rows[0].action], ["online", "created"]);
  const after = JSON.parse(rows[0].after_json);
  assert.equal(Number(after.booking_session_id), Number(s.id));
  assert.equal(after.payment_provider, "stripe");
  assert.doesNotMatch(rows[0].after_json, /SECRET/, "no customer / payment-method reference in the history");
  const b = (await pool.query(`SELECT * FROM bookings WHERE id=$1`, [id])).rows[0];
  assert.equal(bookingSource(b, { actor_id: rows[0].actor_id }).kind, "online");
});

test("pre-arrival upgrade writes an 'upgrade' row (room before → after), never a 'move' row", async () => {
  const { d, pool } = await database();
  await d.query(`INSERT INTO rooms(id,owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES(1,$1,'101','double',2,1,10000,'available'),(2,$1,'201','suite',2,1,20000,'available')`, [o]);
  const b = await booking(pool, { room_id: 1, check_in: "2099-07-10", check_out: "2099-07-14" });
  const user = await staff(pool, "Eleni Reception");
  const order = (await pool.query(`INSERT INTO guest_orders(owner_id,booking_id,kind,room_type,title_el,title_guest,amount_cents,status,created_at) VALUES($1,$2,'upgrade','suite','Αναβάθμιση σε σουίτα','Suite upgrade',8000,'pending',1) RETURNING id`, [o, b.id])).rows[0];
  const stub = new Proxy({}, { get: () => async () => undefined });
  const orders = moduleFromSource("lib/guest-orders.ts", {
    "@/lib/guest-push": { pushHotelMessageAfter: () => undefined },
    "@/lib/db": { db: () => pool, withTransaction: (fn: (c: Q) => Promise<unknown>) => d.transaction((tx) => fn(adapter(tx as never))) },
    "@/lib/tv-power": stub, "@/lib/room-free": { afterGuestMove: () => undefined }, "@/lib/room-ac": stub, "@/lib/channel-sync": stub,
    "@/lib/folio-db": { ensureFolio: async () => undefined, recalcBooking: async () => undefined },
    "@/lib/guest-orders-core": moduleFromSource("lib/guest-orders-core.ts"),
    "@/lib/pms-notifications": stub, "@/lib/public-rate": stub, "@/lib/tape-chart": { hotelToday: () => "2099-01-01" }, "@/lib/upsell-db": stub, "@/lib/tv-commands": stub,
  });
  await orders.confirmOrder(o, Number(order.id), user);
  const rows = (await pool.query(`SELECT actor_id,action,before_json,after_json FROM reservation_audit WHERE booking_id=$1 ORDER BY id`, [b.id])).rows;
  assert.deepEqual(rows.map((r) => [r.actor_id, r.action]), [[String(user), "upgrade"]]);
  assert.deepEqual(plain(changedFields(rows[0].before_json, rows[0].after_json, { 1: "101", 2: "201" })), [{ field: "room_id", from: "101", to: "201" }]);
  const ev = plain(buildTimeline({ booking: b as any, audit: rows.map((r, i) => ({ ...(r as any), id: i, created_at: Number(b.created_at) + 5, actor_name: "Eleni Reception" })), folio: [], logs: [], checkins: [] }));
  assert.equal(ev[0].action, "upgrade");
  assert.deepEqual(ev[0].actor, { kind: "staff", name: "Eleni Reception" });
});

test("the history loader names staff, lists folio / fiscal / ID views / links, and never exposes ID numbers or card data", async () => {
  const { pool } = await database();
  const eleni = await staff(pool, "Eleni"), nikos = await staff(pool, "Nikos");
  const b = await booking(pool, { channel: "phone", payment_method_ref: "pm_SECRET" });
  await pool.query(`INSERT INTO reservation_audit(owner_id,booking_id,actor_id,action,before_json,after_json,created_at) VALUES($1,$2,$3,'created','{}',$4,1000),($1,$2,$3,'cancel',$5,$4,9000)`, [o, b.id, String(eleni), JSON.stringify({ ...b, status: "cancelled" }), JSON.stringify(b)]);
  await pool.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,category,description,amount_cents,payer,actor_id,created_at) VALUES($1,$2,'charge','extra','Minibar',1200,'guest',$3,2000),($1,$2,'payment','other','Stripe',-1200,'guest','stripe-webhook',3000)`, [o, b.id, String(nikos)]);
  await pool.query(`INSERT INTO guest_checkins(owner_id,booking_id,first_name,last_name,email,phone,arrival_time,document_number,submitted_at) VALUES($1,$2,'Anna','R','a@example.com','1','15:00','v1.ENCRYPTED.AB987654',4000)`, [o, b.id]);
  await pool.query(`INSERT INTO audit_logs(owner_id,user_id,action,entity_name,entity_id,payload_after,ip_address,created_at) VALUES($1,$2,'post','guest_identity',$3,$4,'10.0.0.1',5000),($1,$2,'post','checkin_link',$3,$5,'',6000),($1,$2,'post','reservation',$3,'{}','',6500)`,
    [o, nikos, String(b.id), JSON.stringify({ documentNumber: "AB987654" }), JSON.stringify({ channel: "email" })]);
  await pool.query(`INSERT INTO fiscal_documents(owner_id,booking_id,payer,invoice_type,series,aa,issue_date,buckets_json,document_json,total_cents,status,created_by,created_at,updated_at) VALUES($1,$2,'guest','11.2','B',3,'2027-07-14','[]','{}',1200,'sent',$3,7000,7000)`, [o, b.id, String(nikos)]);
  const lib = moduleFromSource("lib/booking-history.ts", { "./booking-history-core": await import("../lib/booking-history-core.ts") });
  const h = plain(await lib.bookingHistory(pool, o, b));
  assert.deepEqual(h.source, { kind: "reception", channel: "phone", ota: null, by: { kind: "staff", name: "Eleni" } });
  assert.deepEqual(h.events.map((e: any) => [e.kind, e.action, e.actor.name ?? e.actor.kind]), [
    ["change", "cancel", "Eleni"], ["fiscal", "sent", "Nikos"], ["log", "checkin_link", "Nikos"], ["log", "guest_identity", "Nikos"],
    ["checkin", "checkin_online", "guest"], ["folio", "payment", "stripe"], ["folio", "charge", "Nikos"], ["created", "created", "Eleni"],
  ], "the 'reservation' audit-log row is not repeated (it is in reservation_audit)");
  assert.deepEqual(h.events[0].changes, [{ field: "status", from: "confirmed", to: "cancelled" }]);
  assert.equal(h.events[2].detail, "post · email");
  assert.doesNotMatch(JSON.stringify(h), /AB987654|ENCRYPTED|SECRET|documentNumber/);
});

test("folio «Καταχώρησε»: the folio lines carry the staff user's name", async () => {
  const { pool } = await database();
  const nikos = await staff(pool, "Nikos");
  const b = await booking(pool);
  await pool.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,category,description,amount_cents,payer,actor_id,created_at) VALUES($1,$2,'charge','extra','Minibar',1200,'guest',$3,2000),($1,$2,'payment','other','Stripe',-1200,'guest','stripe-webhook',3000),($1,$2,'charge','extra','Spa',500,'guest','guest',3500)`, [o, b.id, String(nikos)]);
  const folio = moduleFromSource("lib/folio-db.ts", { "@/lib/folio": moduleFromSource("lib/folio.ts") });
  const f = await folio.loadFolio(pool, o, Number(b.id));
  assert.deepEqual(f.entries.map((e: any) => actorOf(e.actor_id, {}, e.actor_name)).map((a: any) => a.name ?? a.kind), ["Nikos", "stripe", "guest"]);
  const panel = readFileSync("app/pms/reservations/[id]/folio-panel.tsx", "utf8");
  assert.match(panel, /<th>\{t\("folio\.by"\)\}<\/th>/);
  assert.match(panel, /actorText\(t, actorOf\(e\.actor_id, \{\}, e\.actor_name\)\)/);
});

test("reception create: audit_logs.entity_id is the new reservation's id (the room stays in the payload)", async () => {
  const { pool } = await database();
  const audit = moduleFromSource("lib/audit.ts", {
    "next/headers": { headers: async () => new Headers({ "user-agent": "test" }) },
    "@/lib/db": { db: () => pool },
    "@/lib/audit-redact": moduleFromSource("lib/audit-redact.ts"),
    "@/lib/auth": { currentUser: async () => ({ ownerId: o, id: 9 }) },
  });
  const handler = async () => Response.json({ ok: true, booking: { id: "42", room_id: 7 } }, { status: 201 });
  const post = audited(audit, handler, { entityIdFromResponse: (json: any) => json.booking?.id });
  const r = await post(new Request("https://pms.example/api/pms/reservations", { method: "POST", body: JSON.stringify({ roomId: 7, guestName: "Anna" }) }), { params: Promise.resolve({}) });
  assert.equal(r.status, 201);
  const row = (await pool.query(`SELECT entity_name,entity_id,payload_after FROM audit_logs`)).rows[0];
  assert.deepEqual([row.entity_name, row.entity_id], ["reservation", "42"]);
  assert.equal((typeof row.payload_after === "string" ? JSON.parse(row.payload_after) : row.payload_after).roomId, 7);
  // without the option the old fallback (request body ids) is unchanged for every other route
  const other = audited(audit, async () => Response.json({ ok: true }));
  await other(new Request("https://pms.example/x", { method: "POST", body: JSON.stringify({ roomId: 7 }) }), { params: Promise.resolve({}) });
  assert.equal((await pool.query(`SELECT entity_id FROM audit_logs ORDER BY id DESC LIMIT 1`)).rows[0].entity_id, "7");
  assert.match(readFileSync("app/api/pms/reservations/route.ts", "utf8"), /export const POST = audited\("reservation", handlePOST, \{ entityIdFromResponse: \(json\) => \(json\.booking as \{ id\?: unknown \} \| undefined\)\?\.id \}\);/);
});
function audited(audit: Record<string, any>, handler: () => Promise<Response>, options: Record<string, unknown> = {}) {
  return audit.audited("reservation", handler, options) as (req: Request, ctx: unknown) => Promise<Response>;
}

test("cron write points: OTA new / cancel / dropped room and the automatic unpaid cancellation write history inside their transaction", () => {
  const sync = readFileSync("scripts/run-channel-sync.mjs", "utf8");
  const importRev = sync.slice(sync.indexOf("async function importRevision"), sync.indexOf('await client.query("COMMIT");', sync.indexOf("async function importRevision")));
  assert.ok(importRev.includes('await client.query("BEGIN");'));
  assert.equal(importRev.match(/recordBookingHistory\(client, \{ ownerId: owner, bookingId: b\.id, actor: "channex", action: "ota_cancel"/g)?.length, 2, "full cancellation + a room the guest dropped");
  assert.match(importRev, /recordBookingHistory\(client, \{ ownerId: owner, bookingId: inserted\.rows\[0\]\.id, actor: "channex", action: "created"/);
  // the OTA modification is recorded by applyOtaStayChange ('ota_modify', tests/ota-modify-d17.test.ts)
  assert.match(readFileSync("scripts/ota-modify-core.mjs", "utf8"), /'channex','ota_modify'/);
  const bal = readFileSync("scripts/run-balance-collection.mjs", "utf8");
  const cancel = bal.slice(bal.indexOf("async function cancelExpired"), bal.indexOf("cancelled++;", bal.indexOf("async function cancelExpired")));
  assert.match(cancel, /UPDATE bookings SET status='cancelled'[^\n]*\n\s*await recordBookingHistory\(client, \{ ownerId: owner, bookingId: booking\.id, actor: "system", action: "auto_cancel_unpaid"/);
  assert.ok(cancel.indexOf('await client.query("BEGIN");') < cancel.indexOf("recordBookingHistory") && cancel.indexOf("recordBookingHistory") < cancel.lastIndexOf('await client.query("COMMIT");'));
  // guest self-service already records its own changes
  const self = readFileSync("lib/guest-self-service.ts", "utf8");
  assert.match(self, /'guest','guest_change_dates'/);
  assert.match(self, /'guest','guest_cancel'/);
});

test("no new 'move' rows: every new history write uses its own action name", () => {
  const files = ["lib/booking-fulfillment.ts", "lib/guest-orders.ts", "scripts/run-channel-sync.mjs", "scripts/run-balance-collection.mjs"];
  for (const f of files) {
    const calls = readFileSync(f, "utf8").match(/recordBookingHistory\([^;]*?action: "([a-z_]+)"/g) ?? [];
    assert.ok(calls.length > 0, f);
    for (const c of calls) assert.doesNotMatch(c, /action: "move"/, f);
  }
  // the one 'move' write in guest-orders (checked-in upgrade) is unchanged
  assert.match(readFileSync("lib/guest-orders.ts", "utf8"), /VALUES\(\$1,\$2,\$3,'move',\$4,\$5,\$6\)`,\n\s*\[ownerId, b\.id, String\(actor\), JSON\.stringify\(b\), JSON\.stringify\(\{ \.\.\.b, room_id: Number\(free\.id\) \}\), now\]\);/);
});

test("reservations list: «Κράτηση έγινε» from the creation row, sortable; texts in Greek and English", async () => {
  const { pool } = await database();
  const eleni = await staff(pool, "Eleni");
  const a = await booking(pool, { reference: "A", channel: "walk_in", created_at: 3000, check_in: "2027-01-01" });
  await booking(pool, { reference: "B", channel: "booking.com", external_channel: "booking.com", created_at: 1000, check_in: "2027-09-01" });
  await pool.query(`INSERT INTO reservation_audit(owner_id,booking_id,actor_id,action,before_json,after_json,created_at) VALUES($1,$2,$3,'created','{}','{}',3000)`, [o, a.id, String(eleni)]);
  const lib = moduleFromSource("lib/reservations.ts", { "@/lib/db": { db: () => ({ query: (q: any, p?: unknown[]) => (typeof q === "string" ? pool.query(q, p) : pool.query(q.text, q.values)) }) }, "@/lib/reservation-search": moduleFromSource("lib/reservation-search.ts") });
  const byStay = await lib.listReservations(o, "");
  assert.deepEqual(byStay.map((r: any) => r.reference), ["B", "A"]);
  const byCreated = await lib.listReservations(o, "", "created");
  assert.deepEqual(byCreated.map((r: any) => r.reference), ["A", "B"]);
  const rowA = byCreated[0];
  assert.deepEqual(plain(bookingSource(rowA, { actor_id: rowA.created_actor_id, actor_name: rowA.created_actor_name })), { kind: "reception", channel: "walk_in", ota: null, by: { kind: "staff", name: "Eleni" } });
  assert.equal(bookingSource(byCreated[1], { actor_id: byCreated[1].created_actor_id }).ota, "Booking.com");
  const { pmsT } = await import("../lib/pms-i18n.ts");
  assert.equal(pmsT("el")("list.created"), "Κράτηση έγινε");
  assert.equal(pmsT("en")("folio.by"), "Entered by");
  assert.equal(pmsT("el")("hist.actor.system"), "Σύστημα");
  const page = readFileSync("app/pms/reservations/page.tsx", "utf8");
  assert.match(page, /listReservations\(user\.ownerId,q,sort\)/);
  assert.match(page, /t\("list\.created"\)/);
});

test("review: price_override / closed_period_override — labels in el and en, engine vs manual price and the closed nights", async () => {
  const { pmsT } = await import("../lib/pms-i18n.ts");
  const { eventTitle } = await import("../lib/booking-history-labels.ts");
  const audit = [
    { id: 1, actor_id: "7", action: "created", before_json: "{}", after_json: "{}", created_at: 1000, actor_name: "Μαρία Π." },
    { id: 2, actor_id: "7", action: "price_override", before_json: JSON.stringify({ engineRoomCents: 40000, plan: "flexible" }), after_json: JSON.stringify({ manualRoomCents: 35000, by: "maria" }), created_at: 1000, actor_name: "Μαρία Π." },
    { id: 3, actor_id: "7", action: "price_override", before_json: JSON.stringify({ engineRoomCents: null, plan: null, noEnginePrice: true }), after_json: JSON.stringify({ manualRoomCents: 12345, by: "maria" }), created_at: 1001, actor_name: "Μαρία Π." },
    { id: 4, actor_id: "7", action: "closed_period_override", before_json: "{}", after_json: JSON.stringify({ from: "2027-07-14", to: "2027-07-20", dates: ["2027-07-14", "2027-07-15", "<b>x</b>"], by: "maria" }), created_at: 1002, actor_name: "Μαρία Π." },
  ];
  const events = buildTimeline({ booking: { created_at: 1000 }, audit, folio: [], logs: [], checkins: [] });
  const price = events.filter((e) => e.action === "price_override");
  assert.deepEqual(plain(price.map((e) => e.pricing)), [{ engineCents: null, manualCents: 12345, plan: null }, { engineCents: 40000, manualCents: 35000, plan: "flexible" }]);
  const closed = events.find((e) => e.action === "closed_period_override");
  assert.deepEqual(plain(closed?.closed), { from: "2027-07-14", to: "2027-07-20", dates: ["2027-07-14", "2027-07-15"] }, "only dates are kept");
  assert.equal(events.find((e) => e.kind === "created")?.pricing, undefined);
  for (const lang of ["el", "en"] as const) {
    const t = pmsT(lang);
    for (const e of [price[0], closed!]) assert.ok(!eventTitle(t, e).startsWith("hist.") && eventTitle(t, e) !== e.action, `${lang}: ${e.action}`);
    for (const k of ["hist.price.engine", "hist.price.manual", "hist.price.noEngine", "hist.closed.dates"] as const) assert.notEqual(t(k), k);
  }
  // the page hides the amounts from users without folios.read
  const page = readFileSync("app/pms/reservations/[id]/booking-history.tsx", "utf8");
  assert.match(page, /financial \? e : \{ \.\.\.e, pricing: null/);
  assert.match(page, /\{financial && e\.pricing && \(/);
});
