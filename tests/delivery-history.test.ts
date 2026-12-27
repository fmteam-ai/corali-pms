// Owner 27/12/2026: Αυτόματα μηνύματα → «Ιστορικό αποστολών» — the last 7 days by default, a from–to filter (Athens
// days) and a booking-reference search for older ones, filtered by the server with a row limit; «retry» unchanged.
import { test } from "node:test";
import assert from "node:assert/strict";
import { HISTORY_LIMIT, athensDaysBack, historyFilter, historyPage, historyQuery } from "../lib/delivery-history.ts";
import { freshDb, harness, loadRoute, owner, ORIGIN, OWNER as o } from "./helpers/route-harness.ts";

const DAY = 86_400_000;
const athens = (ms: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Athens", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));

test("historyFilter: nothing → the last 7 Athens days (no upper bound); dates and reference as given; swapped dates fixed", () => {
  const now = Date.parse("2026-12-27T10:00:00Z");
  assert.deepEqual(historyFilter(new URLSearchParams(), now), { from: "2026-12-21", to: "", ref: "", limit: HISTORY_LIMIT });
  // 23:30 UTC on the 27th is already the 28th in Athens
  assert.equal(historyFilter(new URLSearchParams(), Date.parse("2026-12-27T23:30:00Z")).from, "2026-12-22");
  assert.deepEqual(historyFilter(new URLSearchParams({ ref: " CR-12 " }), now), { from: "", to: "", ref: "CR-12", limit: HISTORY_LIMIT }, "a reference alone searches every date");
  assert.deepEqual(historyFilter(new URLSearchParams({ from: "2026-12-10", to: "2026-12-01" }), now), { from: "2026-12-01", to: "2026-12-10", ref: "", limit: HISTORY_LIMIT });
  assert.equal(historyFilter(new URLSearchParams({ from: "2026-13-40" }), now).from, "2026-12-21", "a bad date is ignored");
  assert.equal(historyFilter(new URLSearchParams({ limit: "99999" }), now).limit, 1000);
  assert.equal(athensDaysBack("2026-03-01", 1), "2026-02-28");
  assert.deepEqual(historyPage([1, 2, 3], 2), { history: [1, 2], more: true });
});

test("historyQuery: Athens day bounds (to inclusive), LIKE characters escaped, limit + 1", () => {
  const q = historyQuery(o, { from: "2026-07-01", to: "2026-07-01", ref: "5%_", limit: 10 });
  assert.deepEqual(q.params, [o, Date.parse("2026-06-30T21:00:00Z"), Date.parse("2026-07-01T21:00:00Z"), "%5\\%\\_%", 11]);
  assert.match(q.sql, /d\.scheduled_at>=\$2 AND d\.scheduled_at<\$3 AND b\.reference ILIKE \$4/);
});

test("GET /api/pms/automations: last 7 days by default; from–to and reference reach older rows; limit with «more»", async () => {
  const db = await freshDb();
  const q = db.query;
  harness.db = db; harness.user = owner();
  const now = Date.now();
  const booking = async (ref: string) => Number((await q(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,total_cents,balance_cents,created_at) VALUES($1,$2,'A B','2026-12-01','2026-12-03','confirmed',1,0,1) RETURNING id`, [o, ref])).rows[0].id);
  const a = await booking("CR-OLD1"), b = await booking("CR-NEW2");
  const ins = (bk: number, ev: string, at: number, status = "sent") => q(`INSERT INTO message_deliveries(owner_id,booking_id,event_key,channel,scheduled_at,status,created_at,updated_at) VALUES($1,$2,$3,'email',$4,$5,$4,$4)`, [o, bk, ev, at, status]);
  await ins(a, "confirmation", now - 30 * DAY);
  await ins(a, "checkin", now - 20 * DAY, "failed");
  await ins(b, "confirmation", now - 2 * DAY);
  await ins(b, "pre_arrival", now + 3 * DAY, "pending");
  const route = loadRoute("app/api/pms/automations/route.ts") as { GET: (r?: Request) => Promise<Response> };
  const get = async (qs = "") => (await route.GET(new Request(`${ORIGIN}/api/pms/automations${qs}`))).json();
  const all = await get();
  assert.ok(all.settings, "settings still sent");
  assert.deepEqual(all.history.map((r: { event_key: string }) => r.event_key), ["pre_arrival", "confirmation"], "before: the 100 newest of all time");
  assert.equal(all.more, false);
  const old = await get(`?history=1&from=${athens(now - 21 * DAY)}&to=${athens(now - 19 * DAY)}`);
  assert.equal(old.settings, undefined);
  assert.deepEqual(old.history.map((r: { event_key: string; reference: string }) => `${r.reference}:${r.event_key}`), ["CR-OLD1:checkin"]);
  const byRef = await get("?history=1&ref=old1");
  assert.deepEqual(byRef.history.map((r: { event_key: string }) => r.event_key), ["checkin", "confirmation"], "reference search: every date, case-insensitive");
  const limited = await get(`?history=1&from=${athens(now - 40 * DAY)}&limit=2`);
  assert.equal(limited.history.length, 2);
  assert.equal(limited.more, true);
  // «retry» still works on a row found by the search
  const failed = byRef.history.find((r: { status: string }) => r.status === "failed");
  const patch = await (route as unknown as { PATCH: (r: Request) => Promise<Response> }).PATCH(new Request(`${ORIGIN}/api/pms/automations`, { method: "PATCH", headers: { "Content-Type": "application/json", Origin: ORIGIN, "Sec-Fetch-Site": "same-origin" }, body: JSON.stringify({ id: failed.id }) }));
  assert.equal(patch.status, 200);
});
