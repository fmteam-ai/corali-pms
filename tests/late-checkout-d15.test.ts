// D-15 / T24 (commercial 2027, Κύμα 0): confirming a late check-out re-checks the room for an arrival that day.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { assertLateCheckoutFree } from "../lib/guest-orders-core.ts";

const o = "hotel-corali";

test("T24: late check-out is refused at confirmation when someone now arrives in the room on the departure day", async () => {
  const d = new PGlite();
  await d.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const c = { query: async (sql: string, params: unknown[] = []) => { const r = await d.query(sql, params); return { rows: r.rows, rowCount: r.affectedRows || r.rows.length }; } };
  const add = async (room: number | null, checkIn: string, checkOut: string, status = "confirmed") => (await d.query(`INSERT INTO bookings(owner_id,reference,guest_name,room_id,check_in,check_out,channel,status,total_cents,balance_cents,adults,children,created_at) VALUES($1,$2,'G',$3,$4,$5,'direct',$6,10000,0,2,0,1) RETURNING *`, [o, `R${Math.random()}`, room, checkIn, checkOut, status])).rows[0] as Record<string, unknown>;
  const stay = await add(7, "2027-06-10", "2027-06-13", "checked_in");
  await d.exec("BEGIN");
  await assertLateCheckoutFree(c, o, stay); // nobody arrives: allowed
  await d.exec("COMMIT");
  await add(8, "2027-06-13", "2027-06-15");             // another room: irrelevant
  await add(7, "2027-06-13", "2027-06-15", "cancelled"); // cancelled: irrelevant
  await d.exec("BEGIN");
  await assertLateCheckoutFree(c, o, stay);
  await d.exec("COMMIT");
  await add(7, "2027-06-13", "2027-06-14");             // arrival added after the request
  await d.exec("BEGIN");
  await assert.rejects(assertLateCheckoutFree(c, o, stay), /NEXT_ARRIVAL/);
  await d.exec("ROLLBACK");
  await assert.rejects(assertLateCheckoutFree(c, o, { ...stay, room_id: null }), /NO_ROOM/);
});

test("T24: reception's confirm runs the check for late check-out orders, and the error is explained", () => {
  const src = readFileSync("lib/guest-orders.ts", "utf8");
  const confirm = src.slice(src.indexOf("export async function confirmOrder"), src.indexOf("export async function declineOrder"));
  assert.match(confirm, /if \(o\.kind === "late_checkout"\) await assertLateCheckoutFree\(c, ownerId, b\)/);
  assert.ok(confirm.indexOf("assertLateCheckoutFree") < confirm.indexOf("INSERT INTO folio_entries"), "checked before anything is charged");
  assert.match(readFileSync("app/api/pms/guest-orders/route.ts", "utf8"), /NEXT_ARRIVAL: 409/);
  assert.match(readFileSync("lib/pms-i18n.ts", "utf8"), /"go\.err\.NEXT_ARRIVAL"/);
});
