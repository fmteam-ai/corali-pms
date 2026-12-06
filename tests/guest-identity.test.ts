// Directive 2027 §7 Γ+ (1) — Guest Identity v1: same real e-mail links automatically; OTA relay addresses never link or
// count as e-mail; phone / name matches are suggestions only; «different» always wins; consent is not spread.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { bookingKey, decideIdentity, isRelayEmail, loadIdentities, normalizePhone, resolveIdentities, type IdentityBooking } from "../lib/guest-identity-core.ts";

let n = 0;
const b = (x: Partial<IdentityBooking>): IdentityBooking => ({ id: ++n, reference: `R${n}`, guestName: "Maria Papadopoulou", email: "", phone: "", country: "GR", channel: "direct", status: "checked_out", checkIn: "2026-07-01", checkOut: "2026-07-04", totalCents: 30000, createdAt: n, ...x });

test("normalisation: phones in international form; OTA relay addresses recognised", () => {
  assert.equal(normalizePhone("+30 694 123 4567"), "306941234567");
  assert.equal(normalizePhone("6941234567"), "306941234567");
  assert.equal(normalizePhone("0049 151 2345678"), "491512345678");
  assert.equal(normalizePhone("12345"), null);
  assert.equal(isRelayEmail("abc123.456@guest.booking.com"), true);
  assert.equal(isRelayEmail("x@m.expediapartnercentral.com"), true);
  assert.equal(isRelayEmail("maria@example.gr"), false);
  assert.equal(bookingKey(b({ id: 900, email: "abc@guest.booking.com" })), "b:900", "a relay address is never an identity key");
  assert.equal(bookingKey(b({ email: " Maria@Example.GR " })), "e:maria@example.gr");
});

test("identities: same real e-mail = one guest; relay / no e-mail = own identity; stats per guest", () => {
  const list = [
    b({ email: "maria@example.gr", channel: "booking.com", checkIn: "2025-07-01", checkOut: "2025-07-05" }),
    b({ email: "MARIA@example.gr", channel: "direct", checkIn: "2026-08-01", checkOut: "2026-08-03" }),
    b({ email: "maria@example.gr", status: "cancelled" }),
    b({ email: "1234@guest.booking.com", channel: "booking.com" }),
    b({ email: "" }),
  ];
  const { identities } = resolveIdentities(list, [], "2026-12-06");
  assert.equal(identities.length, 3);
  const m = identities.find((i) => i.key === "e:maria@example.gr")!;
  assert.deepEqual([m.stays, m.nights, m.directStays, m.otaStays, m.bookings.length], [2, 6, 1, 1, 3], "cancelled stays are listed but not counted");
  assert.deepEqual([m.firstStay, m.lastStay, m.nextStay], ["2025-07-01", "2026-08-01", null]);
  const relay = identities.find((i) => i.relayEmails.length)!;
  assert.deepEqual(relay.emails, [], "a relay address is not the guest's e-mail (never for marketing)");
});

test("suggestions only: same phone under two e-mails, or name + country for an OTA guest; never merged without staff", () => {
  const list = [
    b({ id: 1, email: "maria@example.gr", phone: "+30 6941234567" }),
    b({ id: 2, email: "maria.p@work.gr", phone: "6941234567" }),
    b({ id: 3, email: "77@guest.booking.com", guestName: "Maria  Papadopoulou" }),
    b({ id: 4, email: "other@example.gr", guestName: "Maria Papadopoulou" }),
  ];
  const r = resolveIdentities(list, [], "2026-12-06");
  assert.equal(r.identities.length, 4, "nothing merged automatically");
  assert.deepEqual(r.suggestions.map((s) => [s.a, s.b, s.reason]).sort(), [
    ["b:3", "e:maria.p@work.gr", "same_name_country"], ["b:3", "e:maria@example.gr", "same_name_country"], ["b:3", "e:other@example.gr", "same_name_country"],
    ["e:maria.p@work.gr", "e:maria@example.gr", "same_phone"],
  ].sort(), "two real e-mails with only the same name are never suggested");
  assert.doesNotMatch(JSON.stringify(r.suggestions), /6941234567/, "the phone is shown only by its last 4 digits");
});

test("decisions: «same» links, «different» wins over a later «same» chain and removes the suggestion", () => {
  const list = [b({ id: 1, email: "a@x.gr", phone: "6941234567" }), b({ id: 2, email: "b@x.gr", phone: "6941234567" }), b({ id: 3, email: "c@x.gr" })];
  let r = resolveIdentities(list, [{ a: "e:a@x.gr", b: "e:b@x.gr", same: true }], "2026-12-06");
  assert.equal(r.identities.length, 2); assert.equal(r.suggestions.length, 0);
  assert.deepEqual(r.identities.find((i) => i.keys.length === 2)!.emails.sort(), ["a@x.gr", "b@x.gr"]);
  r = resolveIdentities(list, [{ a: "e:a@x.gr", b: "e:c@x.gr", same: false }, { a: "e:a@x.gr", b: "e:b@x.gr", same: true }, { a: "e:b@x.gr", b: "e:c@x.gr", same: true }], "2026-12-06");
  assert.equal(r.identities.find((i) => i.keys.includes("e:c@x.gr"))!.keys.length, 1, "c stays apart: staff said a ≠ c");
  r = resolveIdentities(list, [{ a: "e:a@x.gr", b: "e:b@x.gr", same: false }], "2026-12-06");
  assert.equal(r.identities.length, 3); assert.equal(r.suggestions.length, 0, "a decided pair is not suggested again");
});

test("database: decisions owner-scoped and validated; bookings untouched; consent not spread", async () => {
  const d = new PGlite();
  await d.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const q = async (sql: string, p: unknown[]) => ({ rows: (await d.query(sql, p)).rows as Record<string, unknown>[] });
  const o = "hotel-corali";
  for (const [ref, email, phone] of [["A", "a@x.gr", "6941234567"], ["B", "b@x.gr", "+306941234567"], ["C", "9@guest.booking.com", ""]]) {
    await d.query(`INSERT INTO bookings(owner_id,reference,guest_name,guest_email,guest_phone,check_in,check_out,status,total_cents,created_at) VALUES($1,$2,'Maria P','${email}','${phone}','2026-07-01','2026-07-03','checked_out',100,1)`, [o, ref]);
  }
  await d.query(`INSERT INTO bookings(owner_id,reference,guest_name,guest_email,check_in,check_out,created_at) VALUES('other','Z','Z','z@x.gr','2026-07-01','2026-07-03',1)`);
  const before = (await d.query(`SELECT md5(string_agg(t::text,'' ORDER BY t::text)) h FROM bookings t`)).rows;
  let r = await loadIdentities(q, o, "2026-12-06");
  assert.equal(r.identities.length, 3); assert.equal(r.suggestions.filter((s) => s.reason === "same_phone").length, 1);
  await decideIdentity(q, o, "e:b@x.gr", "e:a@x.gr", true, 7, 5);
  r = await loadIdentities(q, o, "2026-12-06");
  assert.equal(r.identities.length, 2);
  await decideIdentity(q, o, "e:a@x.gr", "e:b@x.gr", false, 7, 6);
  assert.equal((await loadIdentities(q, o, "2026-12-06")).identities.length, 3, "re-deciding replaces the earlier decision");
  await assert.rejects(decideIdentity(q, o, "e:a@x.gr", "e:z@x.gr", true, 7), /NOT_FOUND/, "another owner's guest");
  await assert.rejects(decideIdentity(q, o, "e:a@x.gr", "e:a@x.gr", true, 7), /INVALID_KEY/);
  await assert.rejects(decideIdentity(q, o, "x:1", "e:a@x.gr", true, 7), /INVALID_KEY/);
  assert.deepEqual((await d.query(`SELECT md5(string_agg(t::text,'' ORDER BY t::text)) h FROM bookings t`)).rows, before);
  const src = readFileSync("lib/guest-identity-core.ts", "utf8");
  assert.doesNotMatch(src, /consent/i.test(src) ? /UPDATE\s+guest_checkins|marketing_consent\s*=/ : /$^/, "identity linking never writes consent");
});
