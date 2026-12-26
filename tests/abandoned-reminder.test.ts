// Owner 26/12/2026: the reminder for an online booking left unpaid (scripts/abandoned-reminder-core.mjs) — one e-mail
// after N minutes (default 10), the same Stripe page while open, otherwise the booking form with the same search; never
// when paid, booked or started again with the same e-mail and dates; once per session, also with two runs at once.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { ABANDONED_TEXT, rebookUrl, runAbandonedReminders } from "../scripts/abandoned-reminder-core.mjs";

const MIN = 60_000, NOW = Date.parse("2027-01-10T10:00:00Z");
async function db() {
  const pg = new PGlite();
  await pg.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const query = async (sql: string, params: unknown[] = []) => { const r = await pg.query<Record<string, unknown>>(sql, params); return { rows: r.rows, rowCount: r.affectedRows || r.rows.length }; };
  await pg.exec(`INSERT INTO room_categories(id,owner_id,name_el,name_en,name_translations_json,created_at,updated_at) VALUES (1,'h','Δίκλινο','Double Room','{"de":"Doppelzimmer"}',1,1);
    INSERT INTO rooms(id,owner_id,code,room_type,category_id) VALUES (11,'h','112','Double',1);`);
  return { pg, query };
}
let seq = 0;
async function session(query: (s: string, p?: unknown[]) => Promise<unknown>, o: { status?: string; ageMin?: number; email?: string; lang?: string; provider?: string | null; holdLeftMin?: number; checkIn?: string; fulfilled?: number | null }) {
  const id = ++seq, created = NOW - (o.ageMin ?? 12) * MIN;
  await query(`INSERT INTO booking_sessions(id,owner_id,token,guest_first_name,guest_last_name,guest_email,guest_phone,country,check_in,check_out,guests,children,rooms_count,room_allocations,room_key,room_subtotal_cents,total_cents,payable_cents,status,recovery_due_at,created_at,updated_at,language,provider_session_id,fulfilled_booking_id)
    VALUES($1,'h',$2,'Maria','Papa',$3,'+3069','GR',$4,'2027-03-12',2,1,1,'[11]','double',20000,21000,6300,$5,$6,$7,$7,$8,$9,$10)`,
    [id, `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`, o.email ?? "maria@example.test", o.checkIn ?? "2027-03-10", o.status ?? "payment_pending", NOW + (o.holdLeftMin ?? 19) * MIN, created, o.lang ?? "el", o.provider === undefined ? `cs_test_${id}` : o.provider, o.fulfilled ?? null]);
  return id;
}

function harness(pages: Record<string, unknown> = {}) {
  const sent: { to: string; subject: string; text: string; html: string }[] = [];
  return { sent, run: (pool: unknown, extra: Record<string, unknown> = {}) => runAbandonedReminders({ pool: pool as never, owner: "h", now: NOW, bookingOrigin: "https://booking.example", readCheckout: async (id: string) => (pages[id] ?? null) as never, sendEmail: async (to: string, subject: string, text: string, html: string) => { sent.push({ to, subject, text, html }); return "msg-1"; }, ...extra }) };
}

test("page still open: one e-mail in the guest's language, held until HH:MM (Athens), the same Stripe page; never twice — also with two runs at once", async () => {
  const { pg, query } = await db();
  const id = await session(query, { status: "payment_pending", ageMin: 11, lang: "de", holdLeftMin: 20 });
  const h = harness({ [`cs_test_${id}`]: { status: "open", payment_status: "unpaid", url: "https://checkout.stripe.com/c/pay/cs_test_x", expires_at: Math.floor((NOW + 20 * MIN) / 1000) } });
  const [a, b] = await Promise.all([h.run({ query }), h.run({ query })]);
  assert.equal(a.sent + b.sent, 1, "two runs at the same moment: one e-mail");
  assert.equal(h.sent.length, 1);
  const m = h.sent[0];
  assert.equal(m.to, "maria@example.test");
  assert.equal(m.subject, "Ihre Buchung ist nicht abgeschlossen — das Zimmer ist bis 12:20 Uhr für Sie reserviert");
  for (const s of ["Zahlung abschließen", "https://checkout.stripe.com/c/pay/cs_test_x", "Doppelzimmer", "2 Erwachsene", "1 Kinder", "210,00", "63,00"]) assert.ok(m.html.includes(s), s);
  assert.deepEqual((await query(`SELECT status,reason FROM abandoned_reminders WHERE session_id=$1`, [id])).rows, [{ status: "sent", reason: "page_open" }]);
  // the hotel is told
  await query(`INSERT INTO booking_notice_settings(owner_id,emails_json,updated_at) VALUES('h','["desk@hotel.test"]',1)`);
  const id2 = await session(query, { status: "payment_pending", ageMin: 30, email: "other@example.test", provider: null });
  await harness().run({ query });
  assert.equal((await query(`SELECT event,session_id FROM hotel_alerts`)).rows[0]?.event, "abandoned_booking");
  assert.equal(Number((await query(`SELECT session_id FROM hotel_alerts`)).rows[0]?.session_id), id2);
  // later runs: nothing more
  const again = harness();
  await again.run({ query });
  assert.equal(again.sent.length, 0);
  await pg.close();
});

test("paid before the 10 minutes (or paid at Stripe, webhook late): no e-mail; too early: not yet", async () => {
  const { pg, query } = await db();
  await session(query, { status: "completed", ageMin: 15, fulfilled: 5 });
  const early = await session(query, { status: "payment_pending", ageMin: 5, email: "early@example.test" });
  const late = await session(query, { status: "payment_pending", ageMin: 15, email: "late@example.test" });
  const h = harness({ [`cs_test_${late}`]: { status: "complete", payment_status: "paid", url: null } });
  const r = await h.run({ query });
  assert.equal(h.sent.length, 0);
  assert.deepEqual(r, { sent: 0, skipped: 1, failed: 0, retry: 0 });
  assert.equal((await query(`SELECT reason FROM abandoned_reminders WHERE session_id=$1`, [late])).rows[0].reason, "paid");
  assert.equal((await query(`SELECT count(*)::int AS n FROM abandoned_reminders WHERE session_id=$1`, [early])).rows[0].n, 0, "5 minutes: not yet");
  await pg.close();
});

test("card declined / page expired: the booking form with the same search (availability and price checked again), no «held until»", async () => {
  const { pg, query } = await db();
  const failed = await session(query, { status: "payment_failed", ageMin: 12, lang: "en", email: "fail@example.test" });
  const expired = await session(query, { status: "expired", ageMin: 40, lang: "it", email: "exp@example.test", holdLeftMin: -9 });
  const h = harness({ [`cs_test_${expired}`]: { status: "expired", payment_status: "unpaid", url: null } });
  await h.run({ query });
  assert.equal(h.sent.length, 2);
  const en = h.sent.find((m) => m.to === "fail@example.test")!, it = h.sent.find((m) => m.to === "exp@example.test")!;
  assert.equal(en.subject, ABANDONED_TEXT.en.subject);
  const back = "https://booking.example/book?checkIn=2027-03-10&amp;checkOut=2027-03-12&amp;adults=2&amp;children=1&amp;rooms=1&amp;lang=en";
  assert.ok(en.html.includes(back), "rebook link");
  assert.ok(!en.html.includes("held for you"));
  assert.ok(it.html.includes("Completa il pagamento") && it.subject === ABANDONED_TEXT.it.subject);
  assert.equal(rebookUrl("https://b.example/", { check_in: "2027-03-10", check_out: "2027-03-12", guests: 2, children: 0, rooms_count: 1 }, "fr"), "https://b.example/book?checkIn=2027-03-10&checkOut=2027-03-12&adults=2&children=0&rooms=1&lang=fr");
  assert.ok(failed > 0);
  await pg.close();
});

test("never when the same e-mail booked or started again the same dates; switched off: nothing; Stripe not answering: tried again later", async () => {
  const { pg, query } = await db();
  const booked = await session(query, { status: "payment_cancelled", ageMin: 20, email: "Same@Example.test" });
  await query(`INSERT INTO bookings(owner_id,reference,guest_name,guest_email,check_in,check_out,status,total_cents,balance_cents,created_at) VALUES('h','CR-X','Maria','same@example.test','2027-03-10','2027-03-12','confirmed',100,0,1)`);
  const restarted = await session(query, { status: "payment_cancelled", ageMin: 20, email: "again@example.test" });
  await session(query, { status: "payment_pending", ageMin: 2, email: "again@example.test", holdLeftMin: 29 });
  const h = harness();
  await h.run({ query });
  assert.equal(h.sent.length, 0);
  assert.equal((await query(`SELECT reason FROM abandoned_reminders WHERE session_id=$1`, [booked])).rows[0].reason, "booked_same_dates");
  assert.equal((await query(`SELECT reason FROM abandoned_reminders WHERE session_id=$1`, [restarted])).rows[0].reason, "started_again");
  // Stripe could not be asked: no claim kept, tried again next run
  const unknown = await session(query, { status: "payment_pending", ageMin: 12, email: "net@example.test", checkIn: "2027-04-01" });
  const down = harness();
  const r = await down.run({ query }, { readCheckout: async () => { throw Error("STRIPE_503"); } });
  assert.equal(r.retry, 1);
  assert.equal((await query(`SELECT count(*)::int AS n FROM abandoned_reminders WHERE session_id=$1`, [unknown])).rows[0].n, 0);
  // switched off in the PMS
  await query(`INSERT INTO booking_notice_settings(owner_id,abandoned_enabled,updated_at) VALUES('h',0,1)`);
  const off = harness();
  await off.run({ query });
  assert.equal(off.sent.length, 0);
  // minutes from the settings (30): a 12-minute-old session waits
  await query(`UPDATE booking_notice_settings SET abandoned_enabled=1,abandoned_minutes=30`);
  const later = harness();
  await later.run({ query });
  assert.equal(later.sent.length, 0);
  await pg.close();
});

// ── independent review 26/12/2026 ──────────────────────────────────────────────────────────────────────────────────

test("review 2: only sessions started within the delay + 60 minutes — switching it on (or a first deploy) does not e-mail the whole last day", async () => {
  const { pg, query } = await db();
  const recent = await session(query, { status: "payment_failed", ageMin: 69, email: "recent@example.test" });
  const old = await session(query, { status: "payment_failed", ageMin: 71, email: "old@example.test", checkIn: "2027-03-20" });
  const older = await session(query, { status: "expired", ageMin: 600, email: "older@example.test", checkIn: "2027-03-21" });
  const h = harness();
  await h.run({ query });
  assert.deepEqual(h.sent.map((m) => m.to), ["recent@example.test"]);
  assert.equal((await query(`SELECT count(*)::int AS n FROM abandoned_reminders WHERE session_id = ANY($1::bigint[])`, [[old, older]])).rows[0].n, 0, "not claimed either");
  // the window follows the configured delay: 30′ → sessions up to 90′ old
  await query(`INSERT INTO booking_notice_settings(owner_id,abandoned_minutes,updated_at) VALUES('h',30,1)`);
  const h2 = harness();
  await h2.run({ query });
  assert.deepEqual(h2.sent.map((m) => m.to), ["old@example.test"]);
  assert.ok(recent > 0);
  await pg.close();
});

test("review 6: the hotel's «reminder sent» is written only after the guest's e-mail went out; a failed e-mail is told as such", async () => {
  const { pg, query } = await db();
  await query(`INSERT INTO booking_notice_settings(owner_id,emails_json,updated_at) VALUES('h','["desk@hotel.test"]',1)`);
  const ok = await session(query, { status: "payment_failed", ageMin: 12, email: "ok@example.test" });
  const bad = await session(query, { status: "payment_failed", ageMin: 12, email: "bad@example.test", checkIn: "2027-04-02" });
  const alertsWhileSending: number[] = [];
  const r = await harness().run({ query }, { sendEmail: async (to: string) => {
    alertsWhileSending.push(Number((await query(`SELECT count(*)::int AS n FROM hotel_alerts`)).rows[0].n));
    if (to === "bad@example.test") throw Error("SMTP_DOWN");
    return "msg-1";
  } });
  assert.deepEqual({ sent: r.sent, failed: r.failed }, { sent: 1, failed: 1 });
  assert.deepEqual(alertsWhileSending, [0, 1], "no alert for a session before its e-mail was tried");
  const reason = async (id: number) => String(JSON.parse(String((await query(`SELECT details_json FROM hotel_alerts WHERE session_id=$1`, [id])).rows[0].details_json)).reason);
  assert.match(await reason(ok), /στάλθηκε υπενθύμιση στον επισκέπτη$/);
  assert.match(await reason(bad), /ΔΕΝ στάλθηκε/);
  await pg.close();
});
