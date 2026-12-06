// Directive 2027 §5 — AI Gateway: concurrent calls near the monthly cap on a REAL PostgreSQL server (PGlite has one
// connection and cannot race). 40 calls start at once against a cap that fits exactly 5 worst cases: exactly 5 are
// sent, 35 are refused before sending, and the month's spend never passes the cap. A private throw-away cluster is
// started for the test (unix socket only, trust auth) and removed afterwards. Skipped (visible) without server binaries.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import pg from "pg";
import { aiSpend, dbGatewayFetch, poolTx, requestOf, reserveMicros } from "../scripts/ai-gateway-core.mjs";

const binDir = (() => {
  const base = "/usr/lib/postgresql";
  if (!existsSync(base)) return null;
  for (const v of readdirSync(base).sort().reverse()) if (existsSync(join(base, v, "bin", "initdb"))) return join(base, v, "bin");
  return null;
})();
const asRoot = process.getuid?.() === 0;
const pgUser = asRoot && spawnSync("id", ["postgres"]).status === 0;
const skip = !binDir ? "no PostgreSQL server binaries" : asRoot && !pgUser ? "running as root without a postgres user" : false;

async function withCluster(fn: (pool: pg.Pool) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "corali-ai-race-"));
  chmodSync(dir, 0o777);
  const run = (cmd: string, args: string[]) => execFileSync(asRoot ? "runuser" : cmd, asRoot ? ["-u", "postgres", "--", cmd, ...args] : args, { stdio: "pipe" });
  const port = String(20000 + Math.floor(Math.random() * 20000));
  run(join(binDir!, "initdb"), ["-D", join(dir, "data"), "-A", "trust", "-U", "postgres", "--no-sync"]);
  run(join(binDir!, "pg_ctl"), ["-D", join(dir, "data"), "-o", `-k ${dir} -c listen_addresses='' -p ${port} -c fsync=off`, "-w", "-l", join(dir, "log"), "start"]);
  const pool = new pg.Pool({ host: dir, port: Number(port), user: "postgres", database: "postgres", max: 45 });
  try {
    await pool.query(readFileSync("server/postgres-schema.sql", "utf8"));
    await fn(pool);
  } finally {
    await pool.end();
    try { run(join(binDir!, "pg_ctl"), ["-D", join(dir, "data"), "-m", "immediate", "-w", "stop"]); } catch { /* already stopped */ }
    rmSync(dir, { recursive: true, force: true });
  }
}

test("40 concurrent calls near the cap: exactly the ones that fit are sent, the spend never passes the cap", { skip }, async () => {
  await withCluster(async (pool) => {
    const o = "hotel-corali";
    const q = (sql: string, p: unknown[]) => pool.query(sql, p) as unknown as Promise<{ rows: Record<string, unknown>[] }>;
    const init = { method: "POST", body: JSON.stringify({ model: "claude-opus-5-5", max_tokens: 1000, messages: [{ role: "user", content: "x" }] }) };
    const worst = reserveMicros(requestOf(init));
    const capCents = Math.ceil((worst * 5) / 10_000); // fits 5 worst cases (and less than 6)
    assert.ok(capCents * 10_000 < worst * 6);
    await pool.query(`INSERT INTO ai_budget(owner_id,monthly_cap_cents,warn_percent,updated_at) VALUES($1,$2,80,1)`, [o, capCents]);
    let sent = 0;
    // The API answers slowly and bills the worst case: settlement happens while others are still reserving.
    const api = async () => { sent++; await new Promise((r) => setTimeout(r, 30)); return new Response(JSON.stringify({ model: "claude-opus-5-5", usage: { input_tokens: 1, output_tokens: 1000 } }), { headers: { "content-type": "application/json" } }); };
    const f = dbGatewayFetch(q, o, "guest_assistant", api, poolTx(pool));
    const results = await Promise.allSettled(Array.from({ length: 40 }, () => f("https://api/x", init)));
    const answered = results.map((r) => (r.status === "fulfilled" ? r.value.status : 0));
    const ok = answered.filter((x) => x === 200).length;
    const refused = answered.filter((x) => x === 400).length; // refused locally (blockedResponse), never sent
    assert.equal(ok, 5, "exactly the calls whose worst case fits");
    assert.equal(refused, 35);
    assert.equal(sent, 5, "refused calls never reach Anthropic");
    const s = await aiSpend(q, o);
    assert.ok(s.spentMicros <= capCents * 10_000, `spend ${s.spentMicros} ≤ cap ${capCents * 10_000}`);
    assert.equal(s.openReservations, 0, "every sent call was settled");
    const blocked = (await pool.query(`SELECT count(*)::int n FROM ai_usage WHERE owner_id=$1 AND status='blocked'`, [o])).rows[0].n;
    assert.equal(blocked, 35, "every refusal is recorded");
  });
});
