// Owner 26/12/2026 — «Ειδοποιήσεις ξενοδοχείου» (scripts/hotel-alert-core.mjs) and the guest's «modification» message
// (scripts/booking-change-core.mjs): settings and their defaults (WhatsApp OFF), one alert per event + booking + change,
// written inside the change's transaction without ever breaking it, delivered once per recipient (e-mail; WhatsApp
// only when switched on, approved by Meta and not to the sender's own number).
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { composeHotelAlert, deliverHotelAlerts, hotelAlertsCover, normalizeNoticeSettings, queueHotelAlert, validateNoticeSettings, bookingSource } from "../scripts/hotel-alert-core.mjs";
import { afterBookingCancel, afterBookingChange, freeCancellationUntil, refundDueAlert } from "../scripts/booking-change-core.mjs";

const O = "h";
type Stay = { check_in: string; check_out: string } & Record<string, unknown>;
async function db() {
  const pg = new PGlite();
  await pg.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const query = async (sql: string, params: unknown[] = []) => { const r = await pg.query<Record<string, unknown>>(sql, params); return { rows: r.rows, rowCount: r.affectedRows || r.rows.length }; };
  await pg.exec(`INSERT INTO room_categories(id,owner_id,name_el,name_en,created_at,updated_at) VALUES (1,'h','Δίκλινο','Double',1,1),(2,'h','Σουίτα','Suite',1,1);
    INSERT INTO rooms(id,owner_id,code,room_type,category_id) VALUES (11,'h','112','Double',1),(12,'h','113','Double',1),(13,'h','201','Suite',2);
    INSERT INTO bookings(id,owner_id,reference,guest_name,guest_email,guest_phone,whatsapp_opt_in,room_id,check_in,check_out,status,channel,total_cents,balance_cents,adults,children,rate_policy,cancellation_days,created_at) VALUES
      (1,'h','CR-1','Anna Smith','anna@example.test','+306900000001',1,11,'2027-06-10','2027-06-14','confirmed','direct',40000,20000,2,0,'flexible',7,1),
      (2,'h','BOO-9','Ota Guest','proxy@guest.booking.test','',0,12,'2027-07-01','2027-07-03','confirmed','booking.com',30000,30000,2,0,'flexible',7,1);`);
  return { pg, query };
}
const settingsRow = (q: (s: string, p?: unknown[]) => Promise<unknown>, x: Record<string, unknown>) =>
  q(`INSERT INTO booking_notice_settings(owner_id,emails_json,whatsapp_json,events_json,email_enabled,whatsapp_enabled,updated_at) VALUES('h',$1,$2,$3,$4,$5,1)
     ON CONFLICT(owner_id) DO UPDATE SET emails_json=$1,whatsapp_json=$2,events_json=$3,email_enabled=$4,whatsapp_enabled=$5`,
    [JSON.stringify(x.emails ?? []), JSON.stringify(x.whatsapp ?? []), JSON.stringify(x.events ?? {}), x.emailEnabled === false ? 0 : 1, x.whatsappEnabled ? 1 : 0]);

test("defaults: e-mail on once an address is set, WhatsApp OFF, every event on, reminder on after 10 minutes", () => {
  const s = normalizeNoticeSettings(null);
  assert.deepEqual({ email: s.emailEnabled, wa: s.whatsappEnabled, ab: s.abandonedEnabled, min: s.abandonedMinutes, emails: s.emails, wa2: s.whatsapp }, { email: true, wa: false, ab: true, min: 10, emails: [], wa2: [] });
  assert.ok(Object.values(s.events).every(Boolean) && Object.keys(s.events).length === 6);
});

test("the form: addresses, numbers with country code, never the WhatsApp Business sender's own number", () => {
  const ok = validateNoticeSettings({ emails: ["Desk@Hotel.test", "desk@hotel.test"], whatsapp: ["+30 690 000 0002"], whatsappEnabled: true, abandonedMinutes: 15 }, { senderNumber: "306900000009" });
  assert.ok(ok.ok);
  if (ok.ok) assert.deepEqual({ e: ok.value.emails, w: ok.value.whatsapp, m: ok.value.abandonedMinutes }, { e: ["desk@hotel.test"], w: ["306900000002"], m: 15 });
  assert.deepEqual(validateNoticeSettings({ whatsapp: ["+30 690 000 0009"] }, { senderNumber: "+30 690 000 0009" }), { ok: false, error: "WHATSAPP_SAME_AS_SENDER", field: "306900000009" });
  assert.equal((validateNoticeSettings({ whatsapp: ["6900000002"] }) as { error: string }).error, "INVALID_WHATSAPP_NUMBER", "no country code");
  assert.equal((validateNoticeSettings({ emails: ["nope"] }) as { error: string }).error, "INVALID_EMAIL");
  assert.equal((validateNoticeSettings({ whatsappEnabled: true }) as { error: string }).error, "WHATSAPP_NUMBER_REQUIRED");
  assert.equal((validateNoticeSettings({ abandonedMinutes: 2 }) as { error: string }).error, "INVALID_MINUTES");
  assert.equal(bookingSource("booking.com"), "ota");
  assert.equal(bookingSource("direct"), "reception");
});

test("one alert per event + booking + change, none when nobody receives it; inside a transaction a failure never aborts the change", async () => {
  const { pg, query } = await db();
  const q = { query };
  assert.equal(await queueHotelAlert(q, O, { event: "new_booking", bookingId: 1, source: "online" }, { inTransaction: false }), 0, "no recipient: nothing written");
  await settingsRow(query, { emails: ["desk@hotel.test"] });
  assert.equal(await hotelAlertsCover(q, O, "booking_cancelled"), true);
  const id = await queueHotelAlert(q, O, { event: "new_booking", bookingId: 1, source: "online", actorLabel: "Anna" }, { inTransaction: false });
  assert.ok(Number(id) > 0);
  assert.equal(await queueHotelAlert(q, O, { event: "new_booking", bookingId: 1, source: "online" }, { inTransaction: false }), 0, "the same event again: one alert");
  // a different change of the same booking is a new alert; the same change is not
  assert.ok(Number(await queueHotelAlert(q, O, { event: "booking_modified", bookingId: 1, changeKey: "a>b" }, { inTransaction: false })) > 0);
  assert.equal(await queueHotelAlert(q, O, { event: "booking_modified", bookingId: 1, changeKey: "a>b" }, { inTransaction: false }), 0);
  assert.ok(Number(await queueHotelAlert(q, O, { event: "booking_modified", bookingId: 1, changeKey: "b>c" }, { inTransaction: false })) > 0);
  // switched-off event: nothing
  await settingsRow(query, { emails: ["desk@hotel.test"], events: { booking_cancelled: false } });
  assert.equal(await queueHotelAlert(q, O, { event: "booking_cancelled", bookingId: 1 }, { inTransaction: false }), 0);
  // inside a transaction: the alert table broken → null, logged, and the transaction goes on and commits the change
  await pg.exec("BEGIN");
  await query(`UPDATE bookings SET guest_name='Changed' WHERE id=1`);
  await query(`ALTER TABLE hotel_alerts RENAME TO hotel_alerts_x`);
  const errors: unknown[] = [];
  assert.equal(await queueHotelAlert(q, O, { event: "refund_due", bookingId: 1, changeKey: "x" }, { log: { error: (...a: unknown[]) => errors.push(a) } }), null);
  assert.equal(errors.length, 1);
  await query(`ALTER TABLE hotel_alerts_x RENAME TO hotel_alerts`);
  await pg.exec("COMMIT");
  assert.equal((await query(`SELECT guest_name FROM bookings WHERE id=1`)).rows[0].guest_name, "Changed");
  await pg.close();
});

test("delivery: e-mail to every address once; WhatsApp only switched on + approved, never to the sender; retries resend nothing already delivered", async () => {
  const { pg, query } = await db();
  const pool = { query };
  await settingsRow(query, { emails: ["desk@hotel.test", "boss@hotel.test"], whatsapp: ["306900000002", "306900000009"], whatsappEnabled: false });
  await queueHotelAlert(pool, O, { event: "new_booking", bookingId: 1, source: "reception", actorLabel: "Maria" }, { inTransaction: false });
  const mails: string[] = [], was: string[][] = [];
  let failBoss = true;
  const send = { email: async (to: string, subject: string, text: string) => { if (to === "boss@hotel.test" && failBoss) throw Error("SMTP_DOWN"); mails.push(`${to}|${subject}|${text}`); }, whatsapp: async (to: string, params: string[]) => { was.push([to, ...params]); } };
  let r = await deliverHotelAlerts({ pool, owner: O, send, whatsappReady: async () => true, pmsOrigin: "https://pms.example" });
  assert.deepEqual(r, { sent: 0, retry: 1, failed: 0, expired: 0 });
  assert.equal(mails.length, 1);
  assert.equal(was.length, 0, "WhatsApp is off by default");
  failBoss = false;
  r = await deliverHotelAlerts({ pool, owner: O, send, whatsappReady: async () => true });
  assert.equal(r.sent, 1);
  assert.deepEqual(mails.map((m) => m.split("|")[0]), ["desk@hotel.test", "boss@hotel.test"], "the retry did not repeat desk@");
  const [, subject, text] = mails[0].split("|");
  assert.match(subject, /^\[Corali PMS\] Νέα κράτηση · CR-1 · Anna Smith$/);
  for (const s of ["Κράτηση: CR-1", "Επισκέπτης: Anna Smith", "10/06/2027 → 14/06/2027", "112 · Δίκλινο", "Σύνολο 400,00", "πληρωμένο 200,00", "υπόλοιπο 200,00", "Ρεσεψιόν · Maria", "https://pms.example/pms/reservations/1"]) assert.ok(text.includes(s), s);
  // WhatsApp on: only once Meta approved the template, and not to the WhatsApp Business sender's own number
  await settingsRow(query, { emails: [], whatsapp: ["306900000002", "306900000009"], whatsappEnabled: true });
  await queueHotelAlert(pool, O, { event: "booking_cancelled", bookingId: 1, source: "guest" }, { inTransaction: false });
  r = await deliverHotelAlerts({ pool, owner: O, send, whatsappReady: async () => false });
  assert.equal(r.sent, 1);
  assert.equal(was.length, 0, "template not approved: no WhatsApp");
  assert.match(String((await query(`SELECT last_error FROM hotel_alerts WHERE event='booking_cancelled'`)).rows[0].last_error), /NOT_APPROVED/);
  await queueHotelAlert(pool, O, { event: "refund_due", bookingId: 1, changeKey: "x", details: { refundCents: 20000 } }, { inTransaction: false });
  await deliverHotelAlerts({ pool, owner: O, send, whatsappReady: async () => ({ ready: true, sender: "+30 690 000 0009" }) });
  assert.deepEqual(was.map((w) => w[0]), ["306900000002"]);
  assert.equal(was[0].length, 8, "7 template parameters");
  assert.ok(was[0].every((p) => p && !/[\n\t]/.test(p)), "WhatsApp parameters: no empty, no new lines");
  assert.equal(was[0][1], "Οφειλόμενη επιστροφή χρημάτων");
  // nothing left: a second run at the same moment sends nothing
  assert.deepEqual(await deliverHotelAlerts({ pool, owner: O, send, whatsappReady: async () => true }), { sent: 0, retry: 0, failed: 0, expired: 0 });
  await pg.close();
});

test("compose: an unfinished online booking and a change show what happened", () => {
  const ab = composeHotelAlert({ event: "abandoned_booking", session_id: 5, booking_id: null, source: "online", actor_label: "Anna", details_json: JSON.stringify({ snapshot: { reference: "#5", guest: "Anna Smith", email: "anna@example.test", checkIn: "2027-06-10", checkOut: "2027-06-14", room: "Double", totalCents: 40000, payableCents: 12000 } }) });
  assert.ok(ab.text.includes("Μη ολοκληρωμένη online κράτηση") && ab.text.includes("προς πληρωμή 120,00") && ab.text.includes("anna@example.test"));
  const mod = composeHotelAlert({ event: "booking_modified", booking_id: 1, source: "guest", actor_label: "", details_json: JSON.stringify({ old: { checkIn: "2027-06-01", checkOut: "2027-06-03", totalCents: 20000 }, snapshot: { reference: "CR-1", guest: "A", checkIn: "2027-06-10", checkOut: "2027-06-14", totalCents: 40000, balanceCents: 0 } }) });
  assert.ok(mod.text.includes("Πριν την αλλαγή: 01/06/2027 → 03/06/2027") && mod.text.includes("Ο επισκέπτης (Η κράτησή μου)"));
});

test("a change: one guest message per change (same change twice = one), the hotel told; OTA guests are not messaged; a same-type room swap from reception tells only the hotel", async () => {
  const { pg, query } = await db();
  const q = { query };
  await settingsRow(query, { emails: ["desk@hotel.test"] });
  const before = (await query(`SELECT * FROM bookings WHERE id=1`)).rows[0] as Stay;
  await query(`UPDATE bookings SET check_in='2027-06-12',check_out='2027-06-16' WHERE id=1`);
  assert.deepEqual(await afterBookingChange(q, O, 1, before, { source: "guest" }), { guest: 2, alert: (await query(`SELECT max(id) AS m FROM hotel_alerts`)).rows[0].m });
  const rows = (await query(`SELECT channel,status,payload_json FROM message_deliveries WHERE booking_id=1 AND event_key='modification' ORDER BY channel`)).rows;
  assert.deepEqual(rows.map((r) => r.channel), ["email", "whatsapp"]);
  const payload = JSON.parse(String(rows[0].payload_json));
  assert.deepEqual({ old: payload.oldCheckIn, free: payload.freeUntil, total: payload.totalCents }, { old: "2027-06-10", free: "2027-06-05", total: 40000 });
  // the cron sent it; the same change reported again (a retry of the request) does not queue it again
  await query(`UPDATE message_deliveries SET status='sent' WHERE booking_id=1`);
  assert.deepEqual(await afterBookingChange(q, O, 1, before, { source: "guest" }), { guest: 0, alert: 0 });
  assert.equal((await query(`SELECT count(*)::int AS n FROM message_deliveries WHERE booking_id=1 AND status='pending'`)).rows[0].n, 0);
  // a later, different change: queued again
  const second = (await query(`SELECT * FROM bookings WHERE id=1`)).rows[0] as Stay;
  await query(`UPDATE bookings SET check_out='2027-06-17' WHERE id=1`);
  assert.equal((await afterBookingChange(q, O, 1, second, { source: "reception" })).guest, 2);
  // reception moves the guest to another room of the same type: the hotel is told, the guest is not
  const third = (await query(`SELECT * FROM bookings WHERE id=1`)).rows[0] as Stay;
  await query(`UPDATE message_deliveries SET status='sent' WHERE booking_id=1`);
  await query(`UPDATE bookings SET room_id=12 WHERE id=1`);
  const swap = await afterBookingChange(q, O, 1, third, { source: "reception", guestMessage: "auto" });
  assert.equal(swap.guest, 0);
  assert.ok(swap.alert > 0);
  // …to a suite (another type): the guest hears of it
  const fourth = (await query(`SELECT * FROM bookings WHERE id=1`)).rows[0] as Stay;
  await query(`UPDATE bookings SET room_id=13 WHERE id=1`);
  assert.equal((await afterBookingChange(q, O, 1, fourth, { source: "reception", guestMessage: "auto" })).guest, 2);
  // OTA: the channel informs its guests; the hotel is still told
  const ota = (await query(`SELECT * FROM bookings WHERE id=2`)).rows[0] as Stay;
  await query(`UPDATE bookings SET check_out='2027-07-04' WHERE id=2`);
  const o = await afterBookingChange(q, O, 2, ota, { source: "ota", changeKey: "rev:abc" });
  assert.equal(o.guest, 0);
  assert.ok(o.alert > 0);
  assert.equal((await query(`SELECT source FROM hotel_alerts WHERE booking_id=2`)).rows[0].source, "ota");
  // nothing changed: nothing at all
  const same = (await query(`SELECT * FROM bookings WHERE id=2`)).rows[0] as Stay;
  assert.deepEqual(await afterBookingChange(q, O, 2, same, { source: "ota" }), { guest: 0, alert: 0 });
  // cancellation with money to give back: «cancelled» + «refund due»; a cheaper change: «refund due» once per change
  const c = await afterBookingCancel(q, O, 1, { source: "guest", refundCents: 20000 });
  assert.ok(c.cancelled > 0 && c.refund > 0);
  assert.ok(await refundDueAlert(q, O, 2, { refundCents: 500, changeKey: "x" }) > 0);
  assert.equal(await refundDueAlert(q, O, 2, { refundCents: 500, changeKey: "x" }), 0);
  assert.equal(await refundDueAlert(q, O, 2, { refundCents: 0 }), 0);
  assert.equal(freeCancellationUntil({ rate_policy: "non_refundable", check_in: "2027-06-10" }), null);
  await pg.close();
});
