// Commercial 2027 §7 — Unified Approval Center: every source query runs on the real schema, counts what waits per
// owner, hides sources the user may not act on, and shows a failing source as an error (never as «nothing waits»).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { APPROVAL_SOURCES, STALE_EXECUTING_MS, contentHash, decide, decisionHistory, loadApprovals, loadDecidableItems, releaseStuck, totalWaiting, type Executor } from "../lib/approval-center-core.ts";

test("approval center: real schema, counts per owner, permission filter, error never shown as zero", async () => {
  const d = new PGlite();
  await d.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const q = async (sql: string, p: unknown[]) => ({ rows: (await d.query(sql, p)).rows as Record<string, unknown>[] });
  const all = await loadApprovals(q, "hotel-corali", () => true, "el", 10_000_000);
  assert.equal(all.length, APPROVAL_SOURCES.length);
  assert.ok(all.every((r) => !r.error && r.count === 0), JSON.stringify(all));
  assert.equal(totalWaiting(all), 0);

  const only = await loadApprovals(q, "hotel-corali", (p) => p === "folios.write", "en");
  assert.deepEqual(only.map((r) => r.key), ["guest_orders"], "review 6 Dec: paid late check-outs / upgrades are listed, under folios.write");

  const broken = async (sql: string, p: unknown[]) => { if (sql.includes("campaigns")) throw new Error("x"); return q(sql, p); };
  const rows = await loadApprovals(broken, "hotel-corali", () => true, "en");
  assert.equal(rows[0].key, "campaigns"); assert.equal(rows[0].error, true);
  assert.equal(totalWaiting(rows), null, "review 6 Dec: a source that could not be read makes the total «unknown», never 0");
});

test("approval center: oldest waiting item and its age", async () => {
  const q = async () => ({ rows: [{ n: 2, oldest: 0 }] });
  const fake = async (sql: string) => (sql.includes("booking_sessions") ? { rows: [{ n: 3, oldest: 3_600_000 }] } : q());
  const rows = await loadApprovals(fake, "o", () => true, "el", 3 * 3_600_000);
  assert.equal(rows[0].key, "paid_no_room"); assert.equal(rows[0].ageHours, 2);
  assert.equal(totalWaiting(rows), 3 + 2 * (APPROVAL_SOURCES.length - 1));
});

// ───────────── Directive §4: decisions from the center ─────────────
async function seeded() {
  const d = new PGlite();
  await d.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const q = async (sql: string, p: unknown[]) => ({ rows: (await d.query(sql, p)).rows as Record<string, unknown>[] });
  const o = "hotel-corali", now = Date.UTC(2027, 5, 1, 12);
  await d.query(`INSERT INTO bookings(id,owner_id,reference,guest_name,check_in,check_out,status,total_cents,balance_cents,created_at) VALUES(1,$1,'CR-1','Maria','2027-06-10','2027-06-14','confirmed',40000,40000,$2)`, [o, now]);
  await d.query(`INSERT INTO guest_orders(id,owner_id,booking_id,kind,title_el,title_guest,amount_cents,status,created_at) VALUES(7,$1,1,'late_checkout','Late check-out 14:00','Late check-out',2500,'pending',$2)`, [o, now - 3_600_000]);
  await d.query(`INSERT INTO guest_orders(id,owner_id,booking_id,kind,title_el,title_guest,amount_cents,status,created_at) VALUES(8,$1,1,'extra','Πρωινό','Breakfast',1500,'pending',$2)`, [o, now - 20 * 86_400_000]);
  return { d, q, o, now };
}
const may = () => true;
const key = (n: number) => `test-key-${String(n).padStart(8, "0")}`;

test("decide: exact-content hash, one execution per key and per item, full history", async () => {
  const { d, q, o, now } = await seeded();
  const { items } = await loadDecidableItems(q, o, may, "el", now);
  const it = items.find((i) => i.id === 7)!;
  assert.match(it.title, /Late check-out 14:00 — CR-1 · Maria/);
  assert.equal(it.hash, contentHash(it.content));
  let runs = 0;
  const ex: Record<string, Executor> = { guest_orders: async ({ itemId }) => { runs++; await d.query(`UPDATE guest_orders SET status='confirmed' WHERE id=$1 AND status='pending'`, [itemId]); } };
  const base = { ownerId: o, source: "guest_orders", itemId: 7, approve: true, reason: "", hash: it.hash, viewedAt: now - 60_000, actor: { id: 5, may } };
  assert.deepEqual(await decide(q, { ...base, idempotencyKey: key(1) }, ex, now), { outcome: "approved", code: "", replay: false });
  assert.deepEqual(await decide(q, { ...base, idempotencyKey: key(1) }, ex, now), { outcome: "approved", code: "", replay: true }, "same key: the first result, nothing runs again");
  const second = await decide(q, { ...base, idempotencyKey: key(2) }, ex, now);
  assert.deepEqual([second.outcome, second.code], ["already_decided", "NOT_PENDING"], "another person / tab: already decided");
  assert.equal(runs, 1);
  const h = await decisionHistory(q, o, 10, now);
  assert.deepEqual(h.map((x) => [x.outcome, x.code]), [["already_decided", "NOT_PENDING"], ["approved", ""]]);
});

test("decide: content changed, expired, stale page, missing reason, no permission, bad key — refused and recorded, nothing runs", async () => {
  const { d, q, o, now } = await seeded();
  let runs = 0;
  const ex: Record<string, Executor> = { guest_orders: async () => { runs++; }, partner_offers: async () => { runs++; } };
  const it = (await loadDecidableItems(q, o, may, "el", now)).items.find((i) => i.id === 7)!;
  const base = { ownerId: o, source: "guest_orders", itemId: 7, approve: true, reason: "", hash: it.hash, viewedAt: now - 60_000, actor: { id: 5, may } };
  await d.query(`UPDATE guest_orders SET amount_cents=9900 WHERE id=7`);
  assert.equal((await decide(q, { ...base, idempotencyKey: key(10) }, ex, now)).code, "CONTENT_CHANGED", "the price changed after the person looked");
  const old = (await loadDecidableItems(q, o, may, "el", now)).items.find((i) => i.id === 8)!;
  assert.equal(old.expired, true);
  assert.equal((await decide(q, { ...base, itemId: 8, hash: old.hash, idempotencyKey: key(11) }, ex, now)).code, "EXPIRED");
  assert.equal((await decide(q, { ...base, viewedAt: now - 31 * 60_000, idempotencyKey: key(12) }, ex, now)).code, "STALE_VIEW");
  assert.equal((await decide(q, { ...base, actor: { id: 6, may: (p: string) => p !== "folios.write" }, idempotencyKey: key(13) }, ex, now)).code, "FORBIDDEN");
  assert.equal((await decide(q, { ...base, source: "partner_offers", approve: false, idempotencyKey: key(14) }, ex, now)).code, "REASON_REQUIRED");
  assert.equal((await decide(q, { ...base, source: "campaigns", idempotencyKey: key(15) }, ex, now)).code, "UNKNOWN_SOURCE", "campaigns are approved only in their own page (owner + schedule)");
  assert.equal((await decide(q, { ...base, idempotencyKey: "short" }, ex, now)).code, "INVALID_KEY");
  assert.equal(runs, 0);
  assert.equal(Number((await d.query<{ n: number }>(`SELECT count(*)::int n FROM approval_decisions WHERE outcome='refused'`)).rows[0].n), 6);
});

test("decide: concurrent claims on one item — only one runs; a failure frees the item for a new attempt", async () => {
  const { q, o, now } = await seeded();
  const it = (await loadDecidableItems(q, o, may, "el", now)).items.find((i) => i.id === 7)!;
  const base = { ownerId: o, source: "guest_orders", itemId: 7, approve: true, reason: "", hash: it.hash, viewedAt: now - 60_000, actor: { id: 5, may } };
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let runs = 0;
  const slow: Record<string, Executor> = { guest_orders: async () => { runs++; await gate; } };
  const first = decide(q, { ...base, idempotencyKey: key(20) }, slow, now);
  await new Promise((r) => setTimeout(r, 30));
  const other = await decide(q, { ...base, idempotencyKey: key(21) }, slow, now);
  assert.deepEqual([other.outcome, other.code], ["already_decided", "IN_PROGRESS_OR_DECIDED"]);
  release(); await first;
  assert.equal(runs, 1);

  const { q: q2, o: o2, now: n2 } = await seeded();
  const it2 = (await loadDecidableItems(q2, o2, may, "el", n2)).items.find((i) => i.id === 7)!;
  const b2 = { ...base, hash: it2.hash };
  const failing: Record<string, Executor> = { guest_orders: async () => { throw new Error("NO_ROOM"); } };
  assert.deepEqual(await decide(q2, { ...b2, idempotencyKey: key(30) }, failing, n2), { outcome: "failed", code: "NO_ROOM", replay: false });
  const ok: Record<string, Executor> = { guest_orders: async () => {} };
  assert.equal((await decide(q2, { ...b2, idempotencyKey: key(31) }, ok, n2)).outcome, "approved", "a failed attempt does not block the item");
  const internal: Record<string, Executor> = { guest_orders: async () => { throw new Error("connection to db lost: secret detail"); } };
  const { q: q3, o: o3, now: n3 } = await seeded();
  const it3 = (await loadDecidableItems(q3, o3, may, "el", n3)).items.find((i) => i.id === 7)!;
  assert.equal((await decide(q3, { ...b2, hash: it3.hash, idempotencyKey: key(40) }, internal, n3)).code, "FAILED", "internal error text is not passed on");
});

test("wiring: the API route and the page use the one decision procedure; executors are the modules' own", () => {
  const route = readFileSync("app/api/pms/approvals/route.ts", "utf8");
  assert.match(route, /assertTrustedOrigin\(request\)/); assert.match(route, /export const POST = audited\("approval_center"/); assert.match(route, /decideFromCenter\(u, x\)/);
  const lib = readFileSync("lib/approval-center.ts", "utf8");
  for (const f of ["decideAction(u, itemId, approve)", "confirmOrder(ownerId, itemId, actorId)", "declineOrder(ownerId, itemId, actorId, reason)", "decideItemChange(ownerId, itemId, approve, reason, actorId)", "decideOffer(ownerId, itemId, approve, reason, actorId, true)"]) assert.ok(lib.includes(f), f);
});

test("review §8-6: a claim stuck in «executing» is released by the module's truth; review §8-3: offers decided only while pending", async () => {
  const { d, q, o, now } = await seeded();
  const it = (await loadDecidableItems(q, o, may, "el", now)).items.find((i) => i.id === 7)!;
  // A worker died after the claim: the row stays «executing» and the item cannot be decided from the center.
  await d.query(`INSERT INTO approval_decisions(owner_id,source,item_id,decision,content_hash,actor_id,idempotency_key,outcome,code,reason,created_at) VALUES($1,'guest_orders',7,'approve',$2,5,'stuck-key-00000001','executing','','',$3)`, [o, it.hash, now]);
  const id = Number((await d.query<{ id: number }>(`SELECT id FROM approval_decisions WHERE idempotency_key='stuck-key-00000001'`)).rows[0].id);
  const base = { ownerId: o, source: "guest_orders", itemId: 7, approve: true, reason: "", hash: it.hash, viewedAt: now - 60_000, actor: { id: 5, may } };
  const ok: Record<string, Executor> = { guest_orders: async ({ itemId }) => { await d.query(`UPDATE guest_orders SET status='confirmed' WHERE id=$1`, [itemId]); } };
  assert.equal((await decide(q, { ...base, idempotencyKey: key(50) }, ok, now)).code, "IN_PROGRESS_OR_DECIDED");
  assert.equal((await releaseStuck(q, o, id, { id: 1, may }, now + 60_000)).code, "TOO_EARLY");
  assert.equal((await releaseStuck(q, o, id, { id: 1, may: () => false }, now + STALE_EXECUTING_MS + 1)).code, "FORBIDDEN");
  assert.deepEqual(await releaseStuck(q, o, id, { id: 1, may }, now + STALE_EXECUTING_MS + 1), { ok: true, code: "RELEASED" }, "still pending in the module: the action never ran");
  assert.equal((await decide(q, { ...base, idempotencyKey: key(51) }, ok, now + STALE_EXECUTING_MS + 2)).outcome, "approved", "decidable again");
  // Stuck again, but the module decided meanwhile: recorded as decided in the module, never re-run.
  await d.query(`UPDATE approval_decisions SET outcome='failed' WHERE owner_id=$1 AND outcome='approved'`, [o]);
  await d.query(`INSERT INTO approval_decisions(owner_id,source,item_id,decision,content_hash,actor_id,idempotency_key,outcome,code,reason,created_at) VALUES($1,'guest_orders',7,'approve',$2,5,'stuck-key-00000002','executing','','',$3)`, [o, it.hash, now]);
  const id2 = Number((await d.query<{ id: number }>(`SELECT id FROM approval_decisions WHERE idempotency_key='stuck-key-00000002'`)).rows[0].id);
  assert.deepEqual(await releaseStuck(q, o, id2, { id: 1, may }, now + STALE_EXECUTING_MS + 1), { ok: true, code: "RELEASED_DECIDED_IN_MODULE" });
  assert.equal((await releaseStuck(q, o, id2, { id: 1, may }, now + STALE_EXECUTING_MS + 1)).code, "NOT_STUCK");
  const route = readFileSync("app/api/pms/approvals/route.ts", "utf8");
  assert.match(route, /u\.role !== "owner" && u\.role !== "admin"/);
  assert.match(readFileSync("lib/partners.ts", "utf8"), /status IN \('pending',\$7\)[\s\S]*onlyPending \? "pending" : "approved"/);
});
