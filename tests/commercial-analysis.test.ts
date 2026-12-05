// C0.7 (commercial 2027): the 2025–2026 analysis is read-only and holds aggregates only (no personal data).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { MIN_CELL, runCommercialAnalysis } from "../scripts/commercial-analysis-core.mjs";

const o = "hotel-corali";

async function setup() {
  const d = new PGlite();
  await d.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const statements: string[] = [];
  const connect = async () => ({ query: async (sql: string, params: unknown[] = []) => { statements.push(sql); return { rows: (await d.query(sql, params)).rows as Record<string, unknown>[] }; }, release: () => undefined });
  return { d, connect, statements };
}

test("aggregates only: no names, e-mails or references; small cells suppressed; room revenue separate from folio total", async () => {
  const t = await setup();
  let id = 0;
  const booking = async (month: string, channel: string, email: string, total: number, status = "checked_out") => {
    id++;
    await t.d.query(`INSERT INTO bookings(id,owner_id,reference,guest_name,guest_email,guest_language,check_in,check_out,status,total_cents,balance_cents,adults,children,created_at,channel) VALUES($1,$2,$3,'Maria Secret',$4,'el',$5,$6,$7,$8,0,2,0,$9,$10)`, [id, o, `CR-SECRET-${id}`, email, `${month}-10`, `${month}-12`, status, total, Date.parse(`${month}-01`), channel]);
    return id;
  };
  for (let i = 0; i < 3; i++) await booking("2025-07", "direct", `guest${i}@example.com`, 30000);
  const b = await booking("2025-07", "direct", "guest0@example.com", 30000);
  await t.d.query(`INSERT INTO booking_nightly_rates(owner_id,booking_id,stay_date,amount_cents,original_cents,updated_at) VALUES($1,$2,'2025-07-10',10000,10000,1),($1,$2,'2025-07-11',10000,10000,1)`, [o, b]);
  await booking("2025-08", "Booking.com", "lonely@example.com", 50000);
  const out = await runCommercialAnalysis({ connect: t.connect, owner: o });
  const text = JSON.stringify(out);
  for (const secret of ["Maria", "Secret", "@example.com", "CR-SECRET"]) assert.ok(!text.includes(secret), secret);
  const monthly = out.results.monthly as Record<string, unknown>[];
  const july = monthly.find((r) => r.month === "2025-07")!;
  assert.equal(july.bookings, 4);
  assert.equal(july.roomRevenueCents, 3 * 30000 + 20000, "nightly rates replace the folio total where they exist");
  assert.equal(july.folioTotalCents, 4 * 30000);
  assert.deepEqual(monthly.find((r) => r.month === "2025-08"), { month: "2025-08", channel: "booking.com", suppressed: `<${MIN_CELL}` });
  assert.deepEqual(out.results.repeat, { guestsWithEmail: 4, repeatGuests: 1 });
  assert.equal((out.results.settings as Record<string, unknown>).aiAutoReply, "not_configured");
  assert.deepEqual(out.unknown, {});
});

test("every query runs in a READ ONLY transaction that is rolled back; a write is impossible", async () => {
  const t = await setup();
  await runCommercialAnalysis({ connect: t.connect, owner: o });
  const begins = t.statements.filter((s) => s === "BEGIN READ ONLY").length;
  assert.ok(begins >= 8);
  assert.equal(t.statements.filter((s) => s === "ROLLBACK").length, begins);
  assert.ok(!t.statements.some((s) => /^\s*(INSERT|UPDATE|DELETE|ALTER|DROP|CREATE)\b/i.test(s)));
  await t.d.query("BEGIN READ ONLY");
  await assert.rejects(t.d.query(`UPDATE bookings SET total_cents=0`), /read-only/);
  await t.d.query("ROLLBACK");
  const runner = readFileSync("scripts/run-commercial-analysis.mjs", "utf8");
  assert.match(runner, /ANALYSIS_DATABASE_URL/);
  assert.doesNotMatch(runner, /process\.env\.DATABASE_URL/);
  assert.match(runner, /default_transaction_read_only=on/);
});

test("a failing section is reported as UNKNOWN, not guessed", async () => {
  const t = await setup();
  await t.d.query(`DROP TABLE competitor_rates`);
  const out = await runCommercialAnalysis({ connect: t.connect, owner: o });
  assert.match(out.unknown.competitors, /^UNKNOWN/);
  assert.ok(out.results.monthly);
});
