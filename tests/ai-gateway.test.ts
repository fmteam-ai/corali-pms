// Commercial 2027 §7 — Unified AI Gateway & cost control: price math, budget states, the fetch wrapper, the database
// gateway (records every attempt, blocks before sending when the monthly cap is reached) and the wiring (no Claude
// client is created outside the gateway).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { aiSpend, aiUsageByFeature, budgetState, setAiBudget, costMicros, dbGatewayFetch, gatewayFetch, monthStart, tokensOf } from "../scripts/ai-gateway-core.mjs";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const reqInit = (model: string) => ({ method: "POST", body: JSON.stringify({ model, max_tokens: 10, messages: [] }) });

test("cost: published per-MTok prices, cache tokens priced separately, unknown model is null (never 0)", () => {
  const u = { input_tokens: 1_000_000, output_tokens: 1_000_000, cache_creation_input_tokens: 1_000_000, cache_read_input_tokens: 1_000_000 };
  assert.equal(costMicros("claude-opus-5-5", u), (4 + 20 + 5 + 0.2) * 1_000_000);
  assert.equal(costMicros("claude-haiku-5-5", { input_tokens: 1000, output_tokens: 100 }), 150);
  assert.equal(costMicros("claude-unknown", u), null);
  assert.equal(costMicros("__proto__", u), null);
  assert.deepEqual(tokensOf({ input_tokens: -5, output_tokens: "x" as unknown as number }), { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 });
});

test("budget: no cap / ok / warn at the threshold / blocked at the cap; a 0 cap blocks everything", () => {
  assert.equal(budgetState(10, null), "no_cap");
  assert.equal(budgetState(0, 1000), "ok"); // $10 cap
  assert.equal(budgetState(7_999_999, 1000, 80), "ok");
  assert.equal(budgetState(8_000_000, 1000, 80), "warn");
  assert.equal(budgetState(10_000_000, 1000, 80), "blocked");
  assert.equal(budgetState(0, 0), "blocked");
  assert.equal(monthStart(Date.UTC(2026, 11, 6, 15)), Date.UTC(2026, 11, 1));
});

test("fetch wrapper: before runs first and can stop the request; usage read from a clone; errors and streams recorded", async () => {
  const seen: unknown[] = [];
  let sent = 0;
  const ok = gatewayFetch(async () => { sent++; return json({ model: "claude-sonnet-5-5", usage: { input_tokens: 3, output_tokens: 4 }, content: [] }); }, { before: async () => {}, after: async (a: unknown) => { seen.push(a); } });
  const res = await ok("https://api/x", reqInit("claude-sonnet-5-5"));
  assert.equal((await res.json()).model, "claude-sonnet-5-5", "the caller can still read the body");
  assert.deepEqual(seen.pop(), { model: "claude-sonnet-5-5", usage: { input_tokens: 3, output_tokens: 4 }, httpStatus: 200, status: "ok" });

  const blocked = gatewayFetch(async () => { sent++; return json({}); }, { before: async () => { throw new Error("AI_BUDGET_EXCEEDED"); }, after: async () => {} });
  const n = sent;
  await assert.rejects(blocked("https://api/x", reqInit("m")), /AI_BUDGET_EXCEEDED/);
  assert.equal(sent, n, "nothing is sent once the budget is exceeded");

  const err = gatewayFetch(async () => json({ error: {} }, 529), { before: async () => {}, after: async (a: unknown) => { seen.push(a); } });
  await err("https://api/x", reqInit("claude-opus-5-5"));
  assert.deepEqual(seen.pop(), { model: "claude-opus-5-5", usage: null, httpStatus: 529, status: "error" });

  const stream = gatewayFetch(async () => new Response("event: x\n\n", { headers: { "content-type": "text/event-stream" } }), { before: async () => {}, after: async (a: unknown) => { seen.push(a); } });
  await stream("https://api/x", reqInit("claude-opus-5-5"));
  assert.equal((seen.pop() as { status: string }).status, "unmetered");

  const net = gatewayFetch(async () => { throw new Error("ECONNRESET"); }, { before: async () => {}, after: async (a: unknown) => { seen.push(a); } });
  await assert.rejects(net("https://api/x", reqInit("claude-opus-5-5")), /ECONNRESET/);
  assert.equal((seen.pop() as { status: string }).status, "error");

  const failingLog = gatewayFetch(async () => json({ model: "m", usage: {} }), { before: async () => {}, after: async () => { throw new Error("db down"); } });
  assert.equal((await failingLog("https://api/x", reqInit("m"))).status, 200, "a logging failure never breaks the guest's answer");
});

test("database gateway: every attempt recorded with its cost; the cap blocks before sending and the block is recorded", async () => {
  const d = new PGlite();
  await d.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const q = async (sql: string, p: unknown[]) => ({ rows: (await d.query(sql, p)).rows as Record<string, unknown>[] });
  const o = "hotel-corali";
  let sent = 0;
  const api = async () => { sent++; return json({ model: "claude-opus-5-5", usage: { input_tokens: 1000, output_tokens: 1000 } }); };
  const f = dbGatewayFetch(q, o, "guest_assistant", api);
  await f("https://api/x", reqInit("claude-opus-5-5"));
  const row = (await d.query<{ feature: string; cost_micros: string; status: string; input_tokens: string }>(`SELECT feature,cost_micros,status,input_tokens FROM ai_usage WHERE owner_id=$1`, [o])).rows[0];
  assert.deepEqual([row.feature, Number(row.cost_micros), row.status, Number(row.input_tokens)], ["guest_assistant", 24000, "ok", 1000]);
  assert.equal((await aiSpend(q, o)).state, "no_cap");

  await d.query(`INSERT INTO ai_budget(owner_id,monthly_cap_cents,warn_percent,updated_at) VALUES($1,3,50,1)`, [o]); // $0.03 = 30000 micros
  assert.equal((await aiSpend(q, o)).state, "warn");
  await f("https://api/x", reqInit("claude-opus-5-5"));
  assert.equal((await aiSpend(q, o)).state, "blocked");
  const before = sent;
  await assert.rejects(f("https://api/x", reqInit("claude-opus-5-5")), /AI_BUDGET_EXCEEDED/);
  assert.equal(sent, before, "blocked: the request never reaches Anthropic");
  assert.equal(Number((await d.query<{ n: number }>(`SELECT count(*)::int n FROM ai_usage WHERE status='blocked'`)).rows[0].n), 1);
  assert.equal((await aiSpend(q, "other-owner")).state, "no_cap", "one owner's spend never counts against another");
  await assert.rejects(d.query(`INSERT INTO ai_budget(owner_id,monthly_cap_cents,updated_at) VALUES('x',-1,1)`));
  const usage = await aiUsageByFeature(q, o);
  assert.deepEqual(usage.map((u) => [u.feature, u.attempts, u.blocked, u.costMicros]), [["guest_assistant", 3, 1, 48000]]);
  await setAiBudget(q, o, null, 80, 1);
  assert.equal((await aiSpend(q, o)).state, "no_cap", "the owner can remove the cap (upsert, one row per owner)");
  await setAiBudget(q, o, 100000, 90, 1);
  assert.equal((await aiSpend(q, o)).state, "ok");
  await assert.rejects(setAiBudget(q, o, -5, 80, 1), /INVALID_CAP/);
  await assert.rejects(setAiBudget(q, o, 100, 0, 1), /INVALID_WARN/);
});

test("wiring: no Claude client is created outside the gateway; every call site names its feature", () => {
  const r = spawnSync("grep", ["-rn", "new Anthropic(", "app", "lib", "scripts"], { encoding: "utf8" });
  const code = r.stdout.trim().split("\n").filter(Boolean).filter((l) => !/^[^:]+:\d+:\s*\/\//.test(l)).map((l) => l.split(":")[0]);
  assert.deepEqual(code, ["lib/ai-gateway.ts"]);
  for (const [file, feature] of [["lib/guest-assistant.ts", "guest_assistant"], ["lib/pms-assistant.ts", "pms_assistant"], ["lib/pricing-ai.ts", "pricing_ai"], ["lib/translate.ts", "translate"]]) {
    assert.match(readFileSync(file, "utf8"), new RegExp(`aiClient\\([^)]*"${feature}"`), file);
  }
  assert.match(readFileSync("scripts/run-message-automations.mjs", "utf8"), /fetchImpl:dbGatewayFetch\(.*"sales_advisor"\)/);
});
