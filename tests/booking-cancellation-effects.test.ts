// Owner 02/01/2027 — mandatory specification: when a booking is cancelled (and a no-show, the same), automatically:
//   1. online check-in off · 2. submissions through older links refused · 3. scheduled arrival reminders stopped ·
//   4. services, offers and QR codes of the stay off · 5. the cancellation, payments, cancellation charges and refunds
//   shown · 6. the booking's history kept.
// The real routes on the real schema (PGlite), whatever way the booking got cancelled (PMS, the guest, OTA, the cron).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  BOOKING_CANCELLED, CANCELLED_TEXT, bookingActive, cancellationRows, cancellationSource, cancelledText, revokeStayArtefacts, summarizeCancellation,
} from "../scripts/booking-cancellation-core.mjs";
import { eligible } from "../scripts/automation-core.mjs";
import { effectiveCard, normalizeCardSettings } from "../scripts/access-card-core.mjs";
import { afterBookingCancel } from "../scripts/booking-change-core.mjs";
import { buildTimeline, cancellationReason } from "../lib/booking-history-core.ts";
import { freshDb, get, harness, loadModule, loadRoute, owner, ORIGIN, OWNER as O, type DB } from "./helpers/route-harness.ts";

const DAY = 86_400_000;
const future = (days: number) => new Date(Date.now() + days * DAY).toISOString().slice(0, 10);

async function booking(d: DB, ref: string, extra: Record<string, unknown> = {}) {
  const row = { status: "confirmed", channel: "direct", rate_policy: "flexible", cancellation_days: 7, check_in: future(40), check_out: future(41), total_cents: 12231, balance_cents: 0, ...extra };
  return Number((await d.query(
    `INSERT INTO bookings(owner_id,reference,guest_name,guest_email,guest_language,check_in,check_out,status,channel,total_cents,balance_cents,adults,rate_policy,cancellation_days,created_at,version,folio_initialized_at)
     VALUES($1,$2,'Maria Papadopoulou','maria@example.test','el',$3,$4,$5,$6,$7,$8,2,$9,$10,1,1,1) RETURNING id`,
    [O, ref, row.check_in, row.check_out, row.status, row.channel, row.total_cents, row.balance_cents, row.rate_policy, row.cancellation_days])).rows[0].id);
}
const tokens = () => loadModule("lib/security/tokens.ts") as { hashToken: (t: string) => string };
async function checkinLink(d: DB, id: number, token: string, expires = Date.now() + 7 * DAY) {
  await d.query(`INSERT INTO checkin_access_tokens(owner_id,booking_id,token_hash,status,expires_at,created_by,created_at) VALUES($1,$2,$3,'active',$4,'test',1)`, [O, id, tokens().hashToken(token), expires]);
}
async function manageLink(d: DB, id: number, token: string) {
  await d.query(`INSERT INTO booking_manage_tokens(owner_id,booking_id,token_hash,status,expires_at,created_by,created_at) VALUES($1,$2,$3,'active',$4,'test',1)`, [O, id, tokens().hashToken(token), Date.now() + 7 * DAY]);
}
const pmsAction = async (id: number, body: Record<string, unknown>) => {
  const route = loadRoute("app/api/pms/reservations/[id]/route.ts") as unknown as { PATCH: (req: Request, ctx: unknown) => Promise<Response> };
  const res = await route.PATCH(new Request(`${ORIGIN}/api/pms/reservations/${id}`, { method: "PATCH", headers: { "Content-Type": "application/json", Origin: ORIGIN, "Sec-Fetch-Site": "same-origin" }, body: JSON.stringify({ version: 1, notifyGuest: false, ...body }) }), { params: Promise.resolve({ id: String(id) }) });
  return { status: res.status, body: await res.json() as Record<string, unknown> };
};
const submission = (token: string) => ({ token, firstName: "Maria", lastName: "Papadopoulou", email: "maria@example.test", phone: "+30 690 0000000", arrivalTime: "15:00", documentType: "passport", documentNumber: "AB123456", dateOfBirth: "1985-04-02", preferredLanguage: "de" });
const postCheckin = async (body: unknown) => {
  const res = await loadRoute("app/api/public/check-in/route.ts").POST!(new Request(`${ORIGIN}/api/public/check-in`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
  return { status: res.status, body: await res.json() as Record<string, unknown> };
};
async function withDb(fn: (d: DB) => Promise<void>) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => { throw new Error("offline in tests"); }) as typeof fetch;
  const d = await freshDb(); harness.db = d; harness.user = owner();
  try { await fn(d); } finally { globalThis.fetch = realFetch; harness.user = null; harness.db = null; await d.pg.close(); }
}

test("the shared rule: cancelled and no-show are not active; the guest message in the 6 languages", () => {
  assert.equal(bookingActive("confirmed"), true);
  assert.equal(bookingActive("checked_in"), true);
  assert.equal(bookingActive("cancelled"), false);
  assert.equal(bookingActive("no_show"), false);
  assert.equal(CANCELLED_TEXT.el, "Η κράτηση έχει ακυρωθεί.");
  assert.equal(CANCELLED_TEXT.en, "This booking has been cancelled.");
  assert.deepEqual(Object.keys(CANCELLED_TEXT).sort(), ["de", "el", "en", "es", "fr", "it"]);
  assert.ok(Object.values(CANCELLED_TEXT).every((t) => t.length > 10));
  assert.equal(cancelledText("xx"), CANCELLED_TEXT.en);
});

test("1 + 2: PMS cancel → online check-in off; the old link (GET) and a form opened before the cancellation (POST) are refused with «cancelled»; no new link", async () => {
  await withDb(async (d) => {
    const id = await booking(d, "CR-CK1"), token = "c".repeat(40);
    await checkinLink(d, id, token);
    const route = loadRoute("app/api/public/check-in/route.ts");
    assert.equal((await get(route, `/api/public/check-in?token=${token}`)).status, 200, "before: the form opens pre-filled");
    assert.equal((await pmsAction(id, { action: "cancel", reason: "hotel" })).status, 200);
    const opened = await get(route, `/api/public/check-in?token=${token}&lang=el`);
    assert.equal(opened.status, 410);
    assert.deepEqual(opened.body, { ok: false, error: BOOKING_CANCELLED, message: "Η κράτηση έχει ακυρωθεί." });
    const sent = await postCheckin(submission(token));
    assert.equal(sent.status, 410, "a form opened before the cancellation is refused");
    assert.equal(sent.body.error, BOOKING_CANCELLED);
    assert.equal(sent.body.message, CANCELLED_TEXT.de, "in the language of the form");
    assert.equal(Number((await d.query(`SELECT count(*)::int n FROM guest_checkins WHERE booking_id=$1`, [id])).rows[0].n), 0, "nothing stored");
    assert.equal((await d.query(`SELECT status FROM checkin_access_tokens WHERE booking_id=$1`, [id])).rows[0].status, "revoked", "the link itself revoked by the cancellation");
    // an expired link of the cancelled booking: still «cancelled», not «invalid link»
    const old = "o".repeat(40);
    await checkinLink(d, id, old, Date.now() - DAY);
    assert.equal((await get(route, `/api/public/check-in?token=${old}`)).status, 410);
    // reception cannot make a new check-in link for it
    const mk = loadRoute("app/api/pms/reservations/[id]/check-in-token/route.ts");
    const made = await mk.POST!(new Request(`${ORIGIN}/api/pms/reservations/${id}/check-in-token`, { method: "POST", headers: { Origin: ORIGIN, "Sec-Fetch-Site": "same-origin" } }), { params: Promise.resolve({ id: String(id) }) });
    assert.equal(made.status, 409);
    // the guest form shows the reason instead of the form on 410 (GET and POST)
    const form = readFileSync("app/check-in/form.tsx", "utf8");
    assert.match(form, /r\.status===410\)\{setCancelled\(true\)/);
    assert.match(form, /else if\(r\.status===410\)setCancelled\(true\)/);
    assert.match(form, /cancelledText\(lang\)/);
  });
});

test("1 + 2: a no-show and a booking cancelled by the guest, an OTA or the unpaid-balance cron: the same refusal (checked at the point of use)", async () => {
  await withDb(async (d) => {
    const noShow = await booking(d, "CR-NS", { check_in: future(0), check_out: future(1) }), t1 = "n".repeat(40);
    await checkinLink(d, noShow, t1);
    assert.equal((await pmsAction(noShow, { action: "no_show" })).status, 200);
    assert.equal((await postCheckin(submission(t1))).status, 410);
    assert.equal((await d.query(`SELECT status FROM checkin_access_tokens WHERE booking_id=$1`, [noShow])).rows[0].status, "revoked", "no-show: the same cleanup");
    // any other path that only changes the status (OTA import, cron, a path added later): the link is refused all the same
    const ota = await booking(d, "BOO-9", { channel: "booking.com" }), t2 = "b".repeat(40);
    await checkinLink(d, ota, t2);
    await d.query(`UPDATE bookings SET status='cancelled' WHERE id=$1`, [ota]);
    assert.equal((await get(loadRoute("app/api/public/check-in/route.ts"), `/api/public/check-in?token=${t2}`)).status, 410);
    assert.equal((await postCheckin(submission(t2))).status, 410);
    // the guest cancels on «Η κράτησή μου»
    const self = await booking(d, "CR-SELF"), t3 = "s".repeat(40), m3 = "m".repeat(40);
    await checkinLink(d, self, t3); await manageLink(d, self, m3);
    const cancel = await loadRoute("app/api/public/manage-booking/cancel/route.ts").POST!(new Request(`${ORIGIN}/api/public/manage-booking/cancel`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: m3, confirm: true }) }));
    assert.equal(cancel.status, 200);
    assert.equal((await d.query(`SELECT status FROM checkin_access_tokens WHERE booking_id=$1`, [self])).rows[0].status, "revoked");
    assert.equal((await postCheckin(submission(t3))).status, 410);
    // every cancel path runs the central cleanup
    for (const f of ["scripts/run-channel-sync.mjs", "scripts/run-balance-collection.mjs", "lib/guest-self-service.ts", "app/api/pms/reservations/[id]/route.ts"]) assert.match(readFileSync(f, "utf8"), /afterBookingCancel\(/, f);
    assert.match(readFileSync("scripts/booking-change-core.mjs", "utf8"), /await revokeStayArtefacts\(q, owner, bookingId/);
  });
});

test("3: scheduled arrival reminders stop — waiting ones skipped at the cancellation, every one re-checked at send time; the cancellation message still goes", async () => {
  for (const status of ["cancelled", "no_show"]) {
    const b = { status, check_in: future(3), check_out: future(5), balance_cents: 5000, checkin_submitted: false };
    for (const event of ["pre_arrival", "checkin", "balance", "review", "welcome", "payment_failed", "modification", "confirmation"]) assert.equal(eligible(event, b, new Date()), false, `${status}: ${event}`);
  }
  assert.equal(eligible("cancellation", { status: "cancelled", check_in: future(3), check_out: future(5), balance_cents: 0 }, new Date()), true);
  await withDb(async (d) => {
    const id = await booking(d, "CR-MSG");
    for (const [event, channel] of [["pre_arrival", "email"], ["pre_arrival", "whatsapp"], ["checkin", "email"], ["balance", "email"], ["cancellation", "email"]]) {
      await d.query(`INSERT INTO message_deliveries(owner_id,booking_id,event_key,channel,scheduled_at,status,created_at,updated_at) VALUES($1,$2,$3,$4,$5,'pending',1,1)`, [O, id, event, channel, Date.now() + DAY]);
    }
    await d.query(`UPDATE message_deliveries SET status='sent',sent_at=1 WHERE booking_id=$1 AND event_key='checkin'`, [id]);
    assert.equal((await pmsAction(id, { action: "cancel", reason: "guest_request" })).status, 200);
    const rows = (await d.query(`SELECT event_key,channel,status,last_error FROM message_deliveries WHERE booking_id=$1 ORDER BY event_key,channel`, [id])).rows;
    assert.deepEqual(rows.map((r) => [r.event_key, r.channel, r.status]), [["balance", "email", "skipped"], ["cancellation", "email", "pending"], ["checkin", "email", "sent"], ["pre_arrival", "email", "skipped"], ["pre_arrival", "whatsapp", "skipped"]], "nothing deleted; what was sent stays sent");
    assert.ok(rows.filter((r) => r.status === "skipped").every((r) => r.last_error === BOOKING_CANCELLED));
    // the send-time check in the cron (a path that skipped the cleanup is still covered)
    const cron = readFileSync("scripts/run-message-automations.mjs", "utf8");
    assert.match(cron, /b=\{\.\.\.delivery,id:delivery\.booking_id,status:delivery\.booking_status\};[\s\S]{0,120}!eligible\(event,b,new Date\(now\)\)/);
  });
});

test("4: services, offers, requests, door code, room controls, partners, push and Wi-Fi refused for a cancelled stay; QR / digital keys revoked", async () => {
  await withDb(async (d) => {
    const id = await booking(d, "CR-SRV"), m = "g".repeat(40);
    await manageLink(d, id, m);
    const routes = ["guest-portal", "guest-orders", "guest-room", "partners", "door-code", "nearby", "guest-app"];
    for (const r of routes) assert.notEqual((await get(loadRoute(`app/api/public/${r}/route.ts`), `/api/public/${r}?token=${m}&lang=el`)).status, 410, `${r}: open while confirmed`);
    // a pending request, a partner order, a digital key and a Wi-Fi password waiting to be created
    await d.query(`INSERT INTO guest_orders(owner_id,booking_id,kind,title_el,title_guest,amount_cents,status,created_at) VALUES($1,$2,'extra','Πρωινό','Frühstück',1500,'pending',1)`, [O, id]);
    await d.query(`INSERT INTO access_cards(owner_id,kind,booking_id,holder_name,valid_from,valid_until,serial,token_hash,token_encrypted,status,created_at,updated_at) VALUES($1,'booking',$2,'Maria',1,$3,'CRL-1',$4,'x','active',1,1)`, [O, id, Date.now() + 60 * DAY, "h"]);
    await d.query(`INSERT INTO guest_wifi(owner_id,booking_id,psk_name,psk_encrypted,status,created_at) VALUES($1,$2,'corali-CR-SRV','x','pending',1)`, [O, id]);
    assert.equal((await pmsAction(id, { action: "cancel", reason: "hotel" })).status, 200);
    for (const r of routes) {
      const res = await get(loadRoute(`app/api/public/${r}/route.ts`), `/api/public/${r}?token=${m}&lang=el`);
      assert.equal(res.status, 410, `${r}: refused`);
      assert.deepEqual(res.body, { ok: false, error: BOOKING_CANCELLED, message: "Η κράτηση έχει ακυρωθεί." }, r);
    }
    // ordering through the POST routes refused too
    const postJson = async (r: string, body: unknown) => (await loadRoute(`app/api/public/${r}/route.ts`).POST!(new Request(`${ORIGIN}/api/public/${r}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }))).status;
    assert.equal(await postJson("guest-orders", { token: m, kind: "late_checkout" }), 410);
    assert.equal(await postJson("guest-portal", { action: "order", token: m, itemId: 1 }), 410);
    assert.equal(await postJson("guest-room", { token: m, kind: "cleaning", on: true }), 410);
    assert.equal(await postJson("guest-app", { action: "subscribe", token: m, subscription: { endpoint: "https://push.example/x", keys: { p256dh: "p".repeat(30), auth: "a".repeat(10) } } }), 410);
    assert.equal(await postJson("guest-app", { action: "remember", token: m }), 400, "no long sign-in for the app");
    assert.equal((await d.query(`SELECT status,decline_reason FROM guest_orders WHERE booking_id=$1`, [id])).rows[0].status, "cancelled");
    const card = (await d.query(`SELECT * FROM access_cards WHERE booking_id=$1`, [id])).rows[0];
    assert.equal(card.status, "revoked");
    assert.equal(card.revoked_reason, "booking cancelled");
    // the door reader / card page decide from the booking itself as well (a card the cleanup missed is revoked)
    const settings = normalizeCardSettings({});
    assert.equal(effectiveCard({ ...card, status: "active", check_in: future(40), check_out: future(41), booking_status: "cancelled" }, settings).status, "revoked");
    assert.equal(effectiveCard({ ...card, status: "active", check_in: future(40), check_out: future(41), booking_status: "no_show" }, settings).status, "revoked");
    assert.equal((await d.query(`SELECT status FROM guest_wifi WHERE booking_id=$1`, [id])).rows[0].status, "removed", "a cancelled booking never gets a Wi-Fi password");
    // an active password (already on the controller): never shown for a cancelled booking; removed by the Wi-Fi cron
    await d.query(`UPDATE guest_wifi SET status='active',ssid='Corali',psk_encrypted='x' WHERE booking_id=$1`, [id]);
    const { guestWifiFor } = loadModule("lib/guest-wifi.ts");
    assert.equal(await guestWifiFor(O, id), null);
    // the Omada bridge never creates a queued password for a cancelled booking
    await d.query(`UPDATE guest_wifi SET status='pending' WHERE booking_id=$1`, [id]);
    const { bridgePlan } = loadModule("lib/omada-bridge.ts");
    assert.deepEqual((await bridgePlan(O)).add, []);
    assert.equal((await d.query(`SELECT status FROM guest_wifi WHERE booking_id=$1`, [id])).rows[0].status, "removed");
    // «Η κράτησή μου» hides the blocks for a cancelled stay
    const page = readFileSync("app/manage-booking/manage-booking.tsx", "utf8");
    assert.match(page, /\{live&&<><GuestPortal token=\{token\} lang=\{lang\} part="news"\/>\s*<DoorCode/);
    assert.match(page, /\{live&&<><GuestPortal token=\{token\} lang=\{lang\} part="services"\/>\s*<GuestPartners token=\{token\} lang=\{lang\}\/>\s*<GuestNearby token=\{token\} lang=\{lang\}\/>\s*<GuestOrders/);
  });
});

test("4: the central cleanup never fails the cancellation (a broken step is logged, the transaction goes on)", async () => {
  await withDb(async (d) => {
    const id = await booking(d, "CR-SP");
    await checkinLink(d, id, "p".repeat(40));
    const broken = { query: (sql: string, p?: unknown[]) => d.query(/UPDATE partner_orders/.test(sql) ? sql.replace("partner_orders", "no_such_table") : sql, p) };
    const errors: unknown[] = [];
    await d.query("BEGIN");
    await d.query(`UPDATE bookings SET status='cancelled' WHERE id=$1`, [id]);
    const out = await revokeStayArtefacts(broken, O, id, { log: { error: (...a: unknown[]) => errors.push(a) } });
    await d.query("COMMIT");
    assert.equal(out.checkinLinks, 1);
    assert.equal(out.partnerOrders, 0);
    assert.equal(errors.length, 1);
    assert.equal((await d.query(`SELECT status FROM bookings WHERE id=$1`, [id])).rows[0].status, "cancelled");
    const r = await afterBookingCancel({ query: d.query }, O, id, { source: "system", log: { error: () => {} } });
    assert.equal(typeof r.cancelled, "number");
  });
});

test("5: the breakdown of a cancelled + refunded stay — paid, refund, retained card fee, cancellation charge, balance 0 (CR-2026-5B3A12C8)", () => {
  // the owner's screenshot: €120 + €2 climate fee + €0.31 card fee = €122.31 paid by card; €122.00 refunded by Stripe
  const entries = [
    { entry_type: "payment", amount_cents: -12231, created_at: Date.parse("2026-12-20T10:00:00Z") },
    { entry_type: "refund", amount_cents: 12200, created_at: Date.parse("2027-01-02T09:00:00Z"), refund_status: "succeeded" },
  ];
  const s = summarizeCancellation({ status: "cancelled", cancelledAt: Date.parse("2027-01-02T08:30:00Z"), source: "guest", entries, dueCents: 0, cardFeeCents: 31 })!;
  assert.deepEqual({ paid: s.paidCents, refunded: s.refundedCents, due: s.refundDueCents, fee: s.cardFeeKeptCents, charge: s.cancellationChargeCents, balance: s.balanceCents }, { paid: 12231, refunded: 12200, due: 0, fee: 31, charge: 0, balance: 0 });
  const rows = cancellationRows(s, "el");
  assert.deepEqual(rows.map((r) => [r.key, r.label, r.value.replace(/\u00a0/g, " "), r.small ?? ""]), [
    ["cancelled", "Ακύρωση", "02/01/2027", "από εσάς (Η κράτησή μου)"],
    ["paid", "Πληρώθηκε", "122,31 €", ""],
    ["refund", "Επιστροφή", "−122,00 €", "02/01/2027 · ολοκληρώθηκε"],
    ["card_fee", "Χρέωση επεξεργασίας κάρτας (δεν επιστρέφεται)", "0,31 €", ""],
    ["balance", "Υπόλοιπο", "0,00 €", ""],
  ]);
  assert.deepEqual(cancellationRows(s, "en").map((r) => r.label), ["Cancelled", "Paid", "Refund", "Card processing fee (non-refundable)", "Balance"]);
  for (const l of ["fr", "de", "it", "es"]) assert.equal(cancellationRows(s, l).length, 5, l);
  // a refund still processing at Stripe, a refund still owed (staff have not refunded yet), a failed refund (nothing came back)
  const pending = summarizeCancellation({ status: "cancelled", cancelledAt: 1, source: "hotel", entries: [entries[0], { ...entries[1], refund_status: "pending" }], cardFeeCents: 31 })!;
  assert.equal(pending.refunds[0].status, "pending");
  assert.equal(cancellationRows(pending, "en").find((r) => r.key === "refund")?.small?.endsWith("processing"), true);
  const owed = summarizeCancellation({ status: "cancelled", cancelledAt: 1, source: "ota", channel: "Booking.com", entries: [entries[0]], dueCents: 12200, cardFeeCents: 31 })!;
  assert.deepEqual([owed.refundedCents, owed.refundDueCents, owed.cardFeeKeptCents, owed.balanceCents], [0, 12200, 31, 0]);
  assert.equal(cancellationRows(owed, "en")[0].small, "via Booking.com");
  assert.equal(cancellationRows(owed, "en").find((r) => r.key === "refund_due")?.label, "Refund pending");
  const failed = summarizeCancellation({ status: "cancelled", cancelledAt: 1, entries: [entries[0], { ...entries[1], refund_status: "failed" }, { entry_type: "refund", amount_cents: -12200, created_at: 2 }], cardFeeCents: 31 })!;
  assert.deepEqual([failed.refundedCents, failed.retainedCents], [0, 12231]);
  // non-refundable: everything kept — the card fee and a cancellation charge for the rest
  const kept = summarizeCancellation({ status: "cancelled", cancelledAt: 1, source: "system", entries: [entries[0]], cardFeeCents: 31 })!;
  assert.deepEqual([kept.cardFeeKeptCents, kept.cancellationChargeCents, kept.balanceCents], [31, 12200, 0]);
  assert.equal(cancellationRows(kept, "el").find((r) => r.key === "charge")?.label, "Χρέωση ακύρωσης");
  // no-show
  assert.equal(cancellationRows(summarizeCancellation({ status: "no_show", cancelledAt: 1, source: "no_show", entries: [entries[0]] }), "en")[0].label, "No-show");
  assert.equal(summarizeCancellation({ status: "confirmed", entries }), null, "a live booking has no cancellation block");
  assert.deepEqual([cancellationSource("guest_cancel", "{}"), cancellationSource("cancel", { cancellation: { source: "ota" } }), cancellationSource("cancel", "{}"), cancellationSource("auto_cancel_unpaid", "{}"), cancellationSource("no_show", "{}")], ["guest", "ota", "hotel", "system", "no_show"]);
});

test("5: «Η κράτησή μου» of a cancelled, refunded booking (real route): cancellation, paid, refund, card fee kept, balance 0; no «paid» net line", async () => {
  await withDb(async (d) => {
    const id = await booking(d, "CR-2026-5B3A12C8", { check_in: future(30), check_out: future(31), total_cents: 12231 }), m = "r".repeat(40);
    await manageLink(d, id, m);
    const entry = async (type: string, category: string, description: string, amount: number, method: string | null = null, ref: string | null = null) => Number((await d.query(
      `INSERT INTO folio_entries(owner_id,booking_id,entry_type,category,description,amount_cents,payer,payment_method,receipt_reference,actor_id,created_at) VALUES($1,$2,$3,$4,$5,$6,'guest',$7,$8,'online',$9) RETURNING id`,
      [O, id, type, category, description, amount, method, ref, Date.now() - DAY])).rows[0].id);
    await d.query(`INSERT INTO booking_nightly_rates(owner_id,booking_id,stay_date,amount_cents,original_cents,payer,updated_by,updated_at) VALUES($1,$2,$3,12000,12000,'guest','online',1)`, [O, id, future(30)]).catch(async () => {
      await entry("charge", "accommodation", "Διαμονή / Accommodation", 12000);
    });
    await entry("charge", "tax", "Τέλος ανθεκτικότητας / Climate fee", 200);
    await entry("charge", "fee", "Χρέωση επεξεργασίας κάρτας / Card processing fee", 31);
    await entry("payment", "other", "Stripe", -12231, "stripe", "pi_1");
    assert.equal((await pmsAction(id, { action: "cancel", reason: "guest_request" })).status, 200);
    const refund = await entry("refund", "other", "Επιστροφή / Refund", 12200, "stripe", "re_1");
    await d.query(`INSERT INTO stripe_refunds(owner_id,refund_id,booking_id,payment_intent_id,amount_cents,status,source,folio_entry_id,created_at,updated_at) VALUES($1,'re_1',$2,'pi_1',12200,'succeeded','pms',$3,1,1)`, [O, id, refund]);
    const res = await get(loadRoute("app/api/public/manage-booking/route.ts"), `/api/public/manage-booking?token=${m}&lang=el`);
    assert.equal(res.status, 200, "«Η κράτησή μου» still opens for a cancelled booking");
    const c = res.body.cancellation;
    assert.ok(c, JSON.stringify(res.body));
    assert.deepEqual({ paid: c.paidCents, refunded: c.refundedCents, fee: c.cardFeeKeptCents, charge: c.cancellationChargeCents, balance: c.balanceCents, source: c.source, refunds: c.refunds.map((r: { status: string }) => r.status) }, { paid: 12231, refunded: 12200, fee: 31, charge: 0, balance: 0, source: "hotel", refunds: ["succeeded"] });
    assert.ok(c.cancelledAt > Date.now() - 60_000, "the cancellation date is stored (PMS cancel sets cancelled_at)");
    assert.equal(res.body.breakdown.balanceCents, 0);
    const page = readFileSync("app/manage-booking/manage-booking.tsx", "utf8");
    assert.match(page, /breakdownRows\(data\.breakdown,lang,\{paidLabel:!data\.cancellation\}\)/, "the net «paid» line of the breakdown is replaced by the cancellation block");
    assert.match(page, /cancellationRows\(data\.cancellation,lang\)/);
    // a live booking: no cancellation block
    const live = await booking(d, "CR-LIVE"), ml = "l".repeat(40);
    await manageLink(d, live, ml);
    assert.equal((await get(loadRoute("app/api/public/manage-booking/route.ts"), `/api/public/manage-booking?token=${ml}&lang=en`)).body.cancellation, null);
  });
});

test("6: the history is kept — nothing deleted; the cancellation recorded with who, when, where and why, and shown in the PMS timeline", async () => {
  await withDb(async (d) => {
    const id = await booking(d, "CR-HIST");
    await d.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,category,description,amount_cents,payer,payment_method,actor_id,created_at) VALUES($1,$2,'payment','other','Stripe',-5000,'guest','stripe','online',1)`, [O, id]);
    await d.query(`INSERT INTO booking_messages(owner_id,booking_id,sender,body,email_notified,created_at) VALUES($1,$2,'guest','Γεια σας',0,1)`, [O, id]);
    await d.query(`INSERT INTO message_deliveries(owner_id,booking_id,event_key,channel,scheduled_at,status,sent_at,created_at,updated_at) VALUES($1,$2,'confirmation','email',1,'sent',1,1,1)`, [O, id]);
    await d.query(`INSERT INTO guest_checkins(owner_id,booking_id,booking_reference,first_name,last_name,email,phone,arrival_time,document_type,document_number,adult_at_submission,preferred_language,status,submitted_at) VALUES($1,$2,'CR-HIST','Maria','P','maria@example.test','+30','15:00','passport','x',1,'el','submitted',1)`, [O, id]);
    const count = async () => Object.fromEntries(await Promise.all(["bookings:id", "folio_entries:booking_id", "booking_messages:booking_id", "message_deliveries:booking_id", "guest_checkins:booking_id"].map(async (k) => {
      const [t, col] = k.split(":");
      return [t, Number((await d.query(`SELECT count(*)::int n FROM ${t} WHERE ${col}=$1`, [id])).rows[0].n)];
    })));
    const before = await count();
    assert.equal((await pmsAction(id, { action: "cancel", reason: "other", note: "Διπλή κράτηση από τηλέφωνο" })).status, 200);
    assert.deepEqual(await count(), before, "the booking, folio, payments, messages and check-in data are all still there");
    const b = (await d.query(`SELECT status,cancelled_at FROM bookings WHERE id=$1`, [id])).rows[0];
    assert.equal(b.status, "cancelled");
    assert.ok(Number(b.cancelled_at) > 0, "when");
    const audit = (await d.query(`SELECT actor_id,action,before_json,after_json,created_at FROM reservation_audit WHERE booking_id=$1`, [id])).rows;
    assert.equal(audit.length, 1);
    assert.equal(audit[0].actor_id, "1", "who (the staff user)");
    assert.equal(audit[0].action, "cancel");
    assert.deepEqual(JSON.parse(String(audit[0].after_json)).cancellation, { source: "reception", reason: "Διπλή κράτηση από τηλέφωνο" }, "where and why");
    assert.equal(cancellationReason(audit[0].after_json), "Διπλή κράτηση από τηλέφωνο");
    const timeline = buildTimeline({ booking: { created_at: 1 }, audit: audit.map((a, i) => ({ ...a, id: i + 1 })) as never, folio: [], logs: [], checkins: [] });
    const ev = timeline.find((e) => e.action === "cancel")!;
    assert.equal(ev.detail, "Διπλή κράτηση από τηλέφωνο", "the PMS history shows the reason on the cancellation line");
    assert.deepEqual(ev.changes.find((c) => c.field === "status"), { field: "status", from: "confirmed", to: "cancelled" });
    // the OTA / cron / guest paths record their source and reason too; none of the cancel paths deletes history
    assert.match(readFileSync("scripts/run-channel-sync.mjs", "utf8"), /action: "ota_cancel"[^\n]*cancellation: \{ source: "ota"/);
    assert.match(readFileSync("scripts/run-balance-collection.mjs", "utf8"), /action: "auto_cancel_unpaid"[^\n]*cancellation: \{ source: "system"/);
    assert.match(readFileSync("lib/guest-self-service.ts", "utf8"), /'guest_cancel'[^\n]*cancellation: \{ source: "guest"/);
    for (const f of ["scripts/run-channel-sync.mjs", "scripts/run-balance-collection.mjs", "lib/guest-self-service.ts", "app/api/pms/reservations/[id]/route.ts", "scripts/booking-change-core.mjs", "scripts/booking-cancellation-core.mjs"]) {
      assert.doesNotMatch(readFileSync(f, "utf8"), /DELETE FROM (bookings|folio_entries|payment_transactions|booking_messages|guest_checkins|reservation_audit|message_deliveries|stripe_refunds)\b/, f);
    }
  });
});
