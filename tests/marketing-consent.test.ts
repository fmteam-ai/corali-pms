// C0.2 (commercial 2027): every commercial automation respects the guest's latest choice and unsubscribes (D-13).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { birthdayRecipientsQuery, birthdayUnsubscribeId, birthdayUnsubscribeLine } from "../scripts/birthday-core.mjs";
import { audienceQuery, unsubscribeToken, validUnsubscribeToken } from "../scripts/campaign-core.mjs";

const o = "hotel-corali";
async function db() {
  const d = new PGlite();
  await d.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  return d;
}
let seq = 0;
async function checkin(d: PGlite, x: { email: string; phone?: string; email_c: number; wa_c?: number; at: number; month?: number; day?: number; booking?: number; adult?: number }) {
  seq++;
  await d.query(
    `INSERT INTO guest_checkins(owner_id,booking_id,first_name,last_name,email,phone,arrival_time,document_number,submitted_at,birth_month,birth_day,adult_at_submission,email_marketing_consent,whatsapp_marketing_consent,status,preferred_language)
     VALUES($1,$2,'Maria','P',$3,$4,'15:00','X',$5,$6,$7,$8,$9,$10,'submitted','el')`,
    [o, x.booking ?? null, x.email, x.phone ?? "+30 694 000 0000", x.at, x.month ?? 3, x.day ?? 14, x.adult ?? 1, x.email_c, x.wa_c ?? 0],
  );
}
const recipients = async (d: PGlite) => { const q = birthdayRecipientsQuery(o, 3, 14); return (await d.query(q.sql, q.params)).rows as Record<string, unknown>[]; };

test("birthday: a later 'no' withdraws an earlier 'yes' (consent decided on the latest check-in, not before DISTINCT)", async () => {
  const d = await db();
  await checkin(d, { email: "Maria@Example.com", email_c: 1, at: 1000 });
  await checkin(d, { email: "maria@example.com ", email_c: 0, at: 2000 });
  assert.equal((await recipients(d)).length, 0);
  await checkin(d, { email: "maria@example.com", email_c: 1, at: 3000 });
  const r = await recipients(d);
  assert.equal(r.length, 1);
  assert.equal(r[0].email, "maria@example.com");
});

test("birthday: unsubscribes stop each channel separately; OTA relay addresses and minors never receive marketing", async () => {
  const d = await db();
  await checkin(d, { email: "anna@example.com", phone: "+30 694 111 2222", email_c: 1, wa_c: 1, at: 1000 });
  let [r] = await recipients(d);
  assert.equal(r.email_ok, 1);
  assert.equal(r.whatsapp_ok, 1);
  await d.query(`INSERT INTO marketing_unsubscribes(owner_id,channel,address,created_at) VALUES($1,'email','anna@example.com',1)`, [o]);
  [r] = await recipients(d);
  assert.equal(r.email_ok, 0);
  assert.equal(r.whatsapp_ok, 1);
  await d.query(`INSERT INTO marketing_unsubscribes(owner_id,channel,address,created_at) VALUES($1,'whatsapp','306941112222',1)`, [o]);
  assert.equal((await recipients(d)).length, 0);
  await checkin(d, { email: "x123@guest.booking.com", email_c: 1, at: 1000 });
  await checkin(d, { email: "kid@example.com", email_c: 1, at: 1000, adult: 0 });
  assert.equal((await recipients(d)).length, 0);
});

test("birthday: signed unsubscribe link in its own namespace, in every language", () => {
  const id = birthdayUnsubscribeId(42), t = unsubscribeToken("secret", id);
  assert.equal(id, "b42");
  assert.equal(validUnsubscribeToken("secret", "b42", t), true);
  assert.equal(validUnsubscribeToken("secret", 42, t), false, "a birthday token cannot unsubscribe campaign recipient 42");
  for (const lang of ["el", "en", "fr", "de", "it", "es"]) assert.match(birthdayUnsubscribeLine(lang, "https://x/u"), /https:\/\/x\/u$/);
  const worker = readFileSync("scripts/run-birthday-automation.mjs", "utf8");
  assert.match(worker, /birthdayRecipientsQuery/);
  assert.match(worker, /Number\(g\.email_ok\)/);
  assert.match(worker, /Number\(g\.whatsapp_ok\)/);
  assert.doesNotMatch(worker, /email_marketing_consent=1 OR/);
  assert.match(readFileSync("app/api/public/unsubscribe/route.ts", "utf8"), /unsubscribeBirthday/);
});

test("campaigns: the latest recorded consent counts; a stay without a check-in form does not erase it", async () => {
  const d = await db();
  const booking = async (id: number, out: string) => d.query(`INSERT INTO bookings(id,owner_id,reference,guest_name,guest_language,check_in,check_out,status,total_cents,balance_cents,adults,children,created_at) VALUES($1,$2,$3,'Maria P','el',$4,$5,'checked_out',10000,0,2,0,1)`, [id, o, `CR-${id}`, out, out]);
  await booking(1, "2025-06-10"); await booking(2, "2025-09-10"); await booking(3, "2026-06-10");
  await checkin(d, { email: "maria@example.com", email_c: 1, at: 1, booking: 1 });
  await checkin(d, { email: "maria@example.com", email_c: 0, at: 2, booking: 2 });
  const audience = async () => { const q = audienceQuery(o, {}, "email", "2026-12-01"); return (await d.query(q.sql, q.params)).rows; };
  assert.equal((await audience()).length, 0, "withdrawn in the later stay");
  await d.query(`UPDATE guest_checkins SET email_marketing_consent=1 WHERE booking_id=2`);
  assert.equal((await audience()).length, 1, "booking 3 has no form: the latest recorded answer (yes) stands");
  await d.query(`INSERT INTO marketing_unsubscribes(owner_id,channel,address,created_at) VALUES($1,'email','maria@example.com',1)`, [o]);
  assert.equal((await audience()).length, 0);
});

test("review requests (marketing consent) also respect the unsubscribe list", () => {
  const worker = readFileSync("scripts/run-message-automations.mjs", "utf8");
  assert.match(worker, /event==="review"&&\(await pool\.query\(`SELECT 1 FROM marketing_unsubscribes/);
});
