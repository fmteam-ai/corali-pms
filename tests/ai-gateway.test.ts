// Commercial 2027 §7 — Unified AI Gateway & cost control: price math, budget states, the fetch wrapper, the database
// gateway (records every attempt, blocks before sending when the monthly cap is reached) and the wiring (no Claude
// client is created outside the gateway).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import Anthropic from "@anthropic-ai/sdk";
import { budgetBlocked, aiReconciliation, aiSpend, aiUsageByFeature, budgetState, setAiBudget, setAiFeatureBudget, setAiInvoice, costMicros, dbGatewayFetch, gatewayFetch, monthStart, reachedThresholds, requestOf, reserveMicros, tokensOf } from "../scripts/ai-gateway-core.mjs";

/** A gateway refusal: answered locally with 400 + x-should-retry: false and the code (never thrown, never sent). */
async function refused(p: Promise<Response>, code: RegExp) {
  const r = await p;
  assert.equal(r.status, 400); assert.equal(r.headers.get("x-should-retry"), "false");
  assert.match(String((await r.json()).error.message), code);
}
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
  await refused(blocked("https://api/x", reqInit("m")), /AI_BUDGET_EXCEEDED/);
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

async function pg() {
  const d = new PGlite();
  await d.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const q = async (sql: string, p: unknown[]) => ({ rows: (await d.query(sql, p)).rows as Record<string, unknown>[] });
  const tx = <T,>(fn: (qq: typeof q) => Promise<T>) => d.transaction((t) => fn(async (sql: string, p: unknown[]) => ({ rows: (await t.query(sql, p)).rows as Record<string, unknown>[] }))) as Promise<T>;
  return { d, q, tx };
}
const reqBody = (model: string, max = 1000, text = "") => ({ method: "POST", body: JSON.stringify({ model, max_tokens: max, messages: [{ role: "user", content: text }] }) });

test("reservation size: worst case = bytes÷2 at the highest input price + max_tokens at the output price; unknown model at the top price", () => {
  const r = requestOf(reqBody("claude-haiku-5-5", 1000));
  assert.equal(r.maxTokens, 1000); assert.equal(r.model, "claude-haiku-5-5");
  assert.equal(reserveMicros({ model: "claude-haiku-5-5", maxTokens: 1000, bytes: 200 }), Math.ceil(100 * 0.125 + 1000 * 0.5));
  assert.equal(reserveMicros({ model: "claude-x", maxTokens: 1000, bytes: 0 }), 20_000, "unknown model: opus output price");
  assert.equal(requestOf({ body: "not json" }).maxTokens, 8192, "no max_tokens: the large default is reserved");
  assert.deepEqual(reachedThresholds(4_999_999, 1000), []);
  assert.deepEqual(reachedThresholds(5_000_000, 1000), [50]);
  assert.deepEqual(reachedThresholds(10_000_000, 1000), [50, 80, 100]);
  assert.deepEqual(reachedThresholds(10, null), []);
});

test("database gateway: reserve → send → settle; cap blocks before sending (worst case counted); the block is recorded", async () => {
  const { d, q, tx } = await pg();
  const o = "hotel-corali";
  let sent = 0;
  const api = async () => { sent++; return json({ model: "claude-opus-5-5", usage: { input_tokens: 1000, output_tokens: 1000 } }); };
  const f = dbGatewayFetch(q, o, "guest_assistant", api, tx);
  await f("https://api/x", reqBody("claude-opus-5-5", 1000));
  const row = (await d.query<{ feature: string; cost_micros: string; status: string; input_tokens: string }>(`SELECT feature,cost_micros,status,input_tokens FROM ai_usage WHERE owner_id=$1`, [o])).rows[0];
  assert.deepEqual([row.feature, Number(row.cost_micros), row.status, Number(row.input_tokens)], ["guest_assistant", 24000, "ok", 1000]);
  const s0 = await aiSpend(q, o);
  assert.deepEqual([s0.state, s0.spentMicros, s0.heldMicros, s0.openReservations], ["no_cap", 24000, 0, 0], "a settled known cost stops holding its reservation");

  await d.query(`INSERT INTO ai_budget(owner_id,monthly_cap_cents,warn_percent,updated_at) VALUES($1,5,50,1)`, [o]); // $0.05 = 50000 micros
  await f("https://api/x", reqBody("claude-opus-5-5", 1000)); // worst case ≈ 20000+ → 24000+20000+ < 50000 → allowed
  assert.equal((await aiSpend(q, o)).spentMicros, 48000);
  const before = sent;
  await refused(f("https://api/x", reqBody("claude-opus-5-5", 1000)), /AI_BUDGET_EXCEEDED/);
  assert.equal(sent, before, "blocked: the request never reaches Anthropic");
  const small = dbGatewayFetch(q, o, "translate", async () => { sent++; return json({ model: "claude-haiku-5-5", usage: { input_tokens: 10, output_tokens: 10 } }); }, tx);
  await small("https://api/x", reqBody("claude-haiku-5-5", 100)); // a cheap call still fits under the cap
  assert.equal(sent, before + 1);
  assert.equal(Number((await d.query<{ n: number }>(`SELECT count(*)::int n FROM ai_usage WHERE status='blocked'`)).rows[0].n), 1);
  assert.equal((await aiSpend(q, "other-owner")).state, "no_cap", "one owner's spend never counts against another");
  await assert.rejects(d.query(`INSERT INTO ai_budget(owner_id,monthly_cap_cents,updated_at) VALUES('x',-1,1)`));
  const usage = await aiUsageByFeature(q, o);
  assert.deepEqual(usage.map((u) => [u.feature, u.attempts, u.blocked, u.costMicros]), [["guest_assistant", 2, 1, 48000], ["translate", 1, 0, 6]]);
  await setAiBudget(q, o, null, 80, 1);
  assert.equal((await aiSpend(q, o)).state, "no_cap", "the owner can remove the cap (upsert, one row per owner)");
  await setAiBudget(q, o, 100000, 90, 1, Date.now(), 0.92);
  const s = await aiSpend(q, o);
  assert.deepEqual([s.state, s.eurPerUsd], ["ok", 0.92]);
  await assert.rejects(setAiBudget(q, o, -5, 80, 1), /INVALID_CAP/);
  await assert.rejects(setAiBudget(q, o, 100, 0, 1), /INVALID_WARN/);
  await assert.rejects(setAiBudget(q, o, 100, 80, 1, Date.now(), 50), /INVALID_RATE/);
});

test("unknown cost keeps counting: stream / error / unknown model / interrupted worker hold the reserved amount, never 0", async () => {
  const { q, tx } = await pg();
  const o = "h";
  const stream = dbGatewayFetch(q, o, "pms_assistant", async () => new Response("event: x\n\n", { headers: { "content-type": "text/event-stream" } }), tx);
  await stream("https://api/x", reqBody("claude-sonnet-5-5", 1000));
  const s1 = await aiSpend(q, o);
  assert.equal(s1.measuredMicros, 0);
  assert.equal(s1.heldMicros, reserveMicros(requestOf(reqBody("claude-sonnet-5-5", 1000))), "stream: reserved amount counts");
  const err = dbGatewayFetch(q, o, "pms_assistant", async () => { throw new Error("ECONNRESET"); }, tx);
  await assert.rejects(err("https://api/x", reqBody("claude-sonnet-5-5", 1000)), /ECONNRESET/);
  assert.equal((await aiSpend(q, o)).heldMicros, 2 * s1.heldMicros, "network error after sending: may have been billed → counts");
  // A worker that dies between reserve and settle: the reservation stays open and counts.
  const died = dbGatewayFetch(q, o, "pricing_ai", () => new Promise<Response>(() => {}), tx);
  void died("https://api/x", reqBody("claude-opus-5-5", 2000));
  await new Promise((r) => setTimeout(r, 50));
  const s3 = await aiSpend(q, o);
  assert.equal(s3.openReservations, 1);
  assert.ok(s3.heldMicros >= 2 * s1.heldMicros + 40_000);
});

test("per-feature cap blocks only that feature; 50/80/100 alerts once per month as PMS notifications", async () => {
  const { d, q, tx } = await pg();
  const o = "h";
  const api = async () => json({ model: "claude-haiku-5-5", usage: { input_tokens: 100_000, output_tokens: 100_000 } }); // 60000 micros
  await setAiFeatureBudget(q, o, "social_writer", 5, 1); // $0.05
  const social = dbGatewayFetch(q, o, "social_writer", api, tx);
  await social("https://api/x", reqBody("claude-haiku-5-5", 1000));
  await refused(social("https://api/x", reqBody("claude-haiku-5-5", 1000)), /AI_FEATURE_BUDGET_EXCEEDED/);
  await dbGatewayFetch(q, o, "guest_assistant", api, tx)("https://api/x", reqBody("claude-haiku-5-5", 1000));
  await assert.rejects(setAiFeatureBudget(q, o, "Bad Name!", 5, 1), /INVALID_FEATURE/);
  const fu = (await aiUsageByFeature(q, o)).find((x) => x.feature === "social_writer");
  assert.deepEqual([fu?.capCents, fu?.blocked], [5, 1]);

  await setAiBudget(q, o, 20, 80, 1); // $0.20 = 200000 micros; spent 120000 = 60 %
  await dbGatewayFetch(q, o, "translate", api, tx)("https://api/x", reqBody("claude-haiku-5-5", 10));
  const alerts = async () => (await d.query<{ threshold: number }>(`SELECT threshold FROM ai_budget_alerts WHERE owner_id=$1 ORDER BY threshold`, [o])).rows.map((r) => r.threshold);
  assert.deepEqual(await alerts(), [50, 80], "180000 / 200000 = 90 %");
  await dbGatewayFetch(q, o, "translate", api, tx)("https://api/x", reqBody("claude-haiku-5-5", 10));
  assert.deepEqual(await alerts(), [50, 80, 100]);
  const notes = (await d.query<{ title_el: string }>(`SELECT title_el FROM pms_notifications WHERE owner_id=$1 ORDER BY id`, [o])).rows.map((r) => r.title_el);
  assert.equal(notes.length, 4, "the feature stop once + each threshold once");
  assert.match(notes[0], /Όριο AI για «social_writer»/);
  assert.match(notes[3], /εξαντλήθηκε.*χωρίς AI/);
  await refused(dbGatewayFetch(q, o, "translate", api, tx)("https://api/x", reqBody("claude-haiku-5-5", 10)), /AI_BUDGET_EXCEEDED/);
  assert.equal((await d.query(`SELECT 1 FROM pms_notifications WHERE owner_id=$1`, [o])).rows.length, 4, "no repeat notification");
});

test("invoice check: estimate vs Anthropic's invoice per month; no future months", async () => {
  const { q, tx } = await pg();
  const o = "h";
  const now = Date.now();
  await dbGatewayFetch(q, o, "translate", async () => json({ model: "claude-opus-5-5", usage: { input_tokens: 1000, output_tokens: 1000 } }), tx)("https://api/x", reqBody("claude-opus-5-5", 10));
  await setAiInvoice(q, o, now, 2, 1); // $0.02 invoiced vs 24000 micros estimated
  const [m] = await aiReconciliation(q, o, 2, now);
  assert.deepEqual([m.monthStart, m.estimateMicros, m.invoiceMicros, m.differencePercent], [monthStart(now), 24000, 20000, 20]);
  await assert.rejects(setAiInvoice(q, o, now + 40 * 86_400_000, 1, 1), /FUTURE_MONTH/);
  await assert.rejects(setAiInvoice(q, o, now, -1, 1), /INVALID_AMOUNT/);
});

test("SDK: a refused call is not retried, callers get a 400 whose message names the cap; web search is priced and reserved", async () => {
  const { d, q, tx } = await pg();
  const o = "h";
  await setAiBudget(q, o, 0, 80, 1);
  let sent = 0;
  const client = new Anthropic({ apiKey: "x", maxRetries: 2, fetch: dbGatewayFetch(q, o, "pms_assistant", async () => { sent++; return json({}); }, tx) });
  const e = await client.messages.create({ model: "claude-haiku-5-5", max_tokens: 10, messages: [{ role: "user", content: "hi" }] }).then(() => null, (x: unknown) => x);
  assert.ok(e instanceof Anthropic.BadRequestError, "a clear 400, not «Connection error»");
  assert.equal(budgetBlocked(e), true);
  assert.equal(sent, 0);
  assert.equal(Number((await d.query<{ n: number }>(`SELECT count(*)::int n FROM ai_usage WHERE status='blocked'`)).rows[0].n), 1, "one refusal, no retries");
  assert.equal(costMicros("claude-haiku-5-5", { input_tokens: 0, output_tokens: 0, server_tool_use: { web_search_requests: 3 } }), 30_000);
  const withSearch = requestOf({ body: JSON.stringify({ model: "claude-haiku-5-5", max_tokens: 0, tools: [{ type: "web_search_20260318", name: "web_search", max_uses: 4 }] }) });
  assert.equal(withSearch.webSearches, 4);
  assert.ok(reserveMicros(withSearch) >= 40_000);
  assert.equal(requestOf({ body: JSON.stringify({ model: "m", tools: [{ type: "web_search_20250305", name: "web_search" }] }) }).webSearches, 10, "no max_uses: 10 searches reserved");
});

test("wiring: no Claude client is created outside the gateway; every call site names its feature", () => {
  const r = spawnSync("grep", ["-rn", "new Anthropic(", "app", "lib", "scripts"], { encoding: "utf8" });
  const code = r.stdout.trim().split("\n").filter(Boolean).filter((l) => !/^[^:]+:\d+:\s*\/\//.test(l)).map((l) => l.split(":")[0]);
  assert.deepEqual(code, ["lib/ai-gateway.ts"]);
  // Review 6 Dec: raw HTTP to Anthropic exists only in the sales advisor, which refuses to run without the gateway.
  const raw = spawnSync("grep", ["-rl", "api.anthropic.com", "app", "lib", "scripts"], { encoding: "utf8" }).stdout.trim().split("\n").filter(Boolean).sort();
  assert.deepEqual(raw, ["scripts/sales-advisor-worker.mjs"]);
  assert.match(readFileSync("scripts/sales-advisor-worker.mjs", "utf8"), /export async function askClaude\(apiKey, stats, fetchImpl\) \{[\s\S]{0,200}AI_GATEWAY_REQUIRED/);
  assert.match(readFileSync("lib/department-sales.ts", "utf8"), /fetchImpl: dbGatewayFetch\([\s\S]*"sales_advisor", undefined, poolTx\(pool\)\)/, "the «run now» button goes through the gateway too");
  for (const [file, feature] of [["lib/guest-assistant.ts", "guest_assistant"], ["lib/pms-assistant.ts", "pms_assistant"], ["lib/pricing-ai.ts", "pricing_ai"], ["lib/translate.ts", "translate"]]) {
    assert.match(readFileSync(file, "utf8"), new RegExp(`aiClient\\([^)]*"${feature}"`), file);
  }
  assert.match(readFileSync("scripts/run-message-automations.mjs", "utf8"), /fetchImpl:dbGatewayFetch\(.*"sales_advisor",undefined,poolTx\(pool\)\)/, "the cron reserves inside a transaction too");
  assert.match(readFileSync("lib/ai-gateway.ts", "utf8"), /dbGatewayFetch\(q, ownerId, feature, undefined, poolTx\(db\(\)\)\)/);
  // The owner can set a cap for every feature that exists: the page's list = the names used at the call sites.
  const used = spawnSync("grep", ["-rhoE", "(aiClient\\([^,]+, |dbGatewayFetch\\(.*,owner,)\"[a-z_]+\"", "lib", "scripts", "app"], { encoding: "utf8" }).stdout.match(/"[a-z_]+"/g)!.map((x) => x.slice(1, -1));
  const listed = /const FEATURES = \[([^\]]+)\]/.exec(readFileSync("app/pms/ai-usage/page.tsx", "utf8"))![1].match(/"[a-z_]+"/g)!.map((x) => x.slice(1, -1));
  assert.deepEqual([...new Set(used)].sort(), [...listed].sort());
});

test("review §5-1: a refusal under the cap still sends the 100 % alert and the page shows «blocked» until the cap changes", async () => {
  const { d, q, tx } = await pg();
  const o = "h";
  const api = async () => json({ model: "claude-haiku-5-5", usage: { input_tokens: 0, output_tokens: 1_800_000 } }); // 900000 micros
  await setAiBudget(q, o, 100, 80, 1); // $1.00
  await dbGatewayFetch(q, o, "x", api, tx)("https://api/x", reqBody("claude-haiku-5-5", 1_900_000));
  assert.equal((await aiSpend(q, o)).state, "warn", "$0.90 of $1.00");
  await refused(dbGatewayFetch(q, o, "x", api, tx)("https://api/x", reqBody("claude-opus-5-5", 8000)), /AI_BUDGET_EXCEEDED/);
  const al = (await d.query<{ threshold: number }>(`SELECT threshold FROM ai_budget_alerts WHERE owner_id=$1 ORDER BY threshold`, [o])).rows.map((r) => r.threshold);
  assert.deepEqual(al, [50, 80, 100], "AI stopped → the owner is told");
  const notes = (await d.query<{ title_el: string }>(`SELECT title_el FROM pms_notifications WHERE owner_id=$1 ORDER BY id`, [o])).rows.map((r) => r.title_el);
  assert.match(notes.at(-1) ?? "", /σταμάτησαν/);
  assert.equal((await aiSpend(q, o)).state, "blocked");
  await new Promise((r) => setTimeout(r, 5));
  await setAiBudget(q, o, 500, 80, 1); // the owner raises the cap
  assert.equal((await aiSpend(q, o)).state, "ok", "a new cap clears the stop");
});

test("review §5-2: an error answer (429/5xx) stops counting; only an unknown outcome keeps the reserved worst case", async () => {
  const { q, tx } = await pg();
  const o = "h";
  await setAiBudget(q, o, 100, 80, 1);
  const overloaded = async () => json({ type: "error", error: { type: "overloaded_error", message: "x" } }, 529);
  await dbGatewayFetch(q, o, "x", overloaded, tx)("https://api/x", reqBody("claude-opus-5-5", 8000));
  assert.equal((await aiSpend(q, o)).spentMicros, 0, "Anthropic does not bill a rejected request");
  const down = async () => { throw new Error("ECONNRESET"); };
  await assert.rejects(dbGatewayFetch(q, o, "x", down, tx)("https://api/x", reqBody("claude-haiku-5-5", 1000)));
  assert.ok((await aiSpend(q, o)).spentMicros > 0, "no answer: the worst case keeps counting");
});
