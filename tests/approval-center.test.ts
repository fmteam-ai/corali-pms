// Commercial 2027 §7 — Unified Approval Center: every source query runs on the real schema, counts what waits per
// owner, hides sources the user may not act on, and shows a failing source as an error (never as «nothing waits»).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { APPROVAL_SOURCES, loadApprovals, totalWaiting } from "../lib/approval-center-core.ts";

test("approval center: real schema, counts per owner, permission filter, error never shown as zero", async () => {
  const d = new PGlite();
  await d.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const q = async (sql: string, p: unknown[]) => ({ rows: (await d.query(sql, p)).rows as Record<string, unknown>[] });
  const all = await loadApprovals(q, "hotel-corali", () => true, "el", 10_000_000);
  assert.equal(all.length, APPROVAL_SOURCES.length);
  assert.ok(all.every((r) => !r.error && r.count === 0), JSON.stringify(all));
  assert.equal(totalWaiting(all), 0);

  const only = await loadApprovals(q, "hotel-corali", (p) => p === "dashboard.read", "en");
  assert.deepEqual(only.map((r) => r.key), ["assistant_actions"]);

  const broken = async (sql: string, p: unknown[]) => { if (sql.includes("campaigns")) throw new Error("x"); return q(sql, p); };
  const rows = await loadApprovals(broken, "hotel-corali", () => true, "en");
  assert.equal(rows[0].key, "campaigns"); assert.equal(rows[0].error, true);
});

test("approval center: oldest waiting item and its age", async () => {
  const q = async () => ({ rows: [{ n: 2, oldest: 0 }] });
  const fake = async (sql: string) => (sql.includes("booking_sessions") ? { rows: [{ n: 3, oldest: 3_600_000 }] } : q());
  const rows = await loadApprovals(fake, "o", () => true, "el", 3 * 3_600_000);
  assert.equal(rows[0].key, "paid_no_room"); assert.equal(rows[0].ageHours, 2);
  assert.equal(totalWaiting(rows), 3 + 2 * (APPROVAL_SOURCES.length - 1));
});
