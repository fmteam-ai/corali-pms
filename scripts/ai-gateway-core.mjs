// Commercial 2027 §7 — Unified AI Gateway and cost control (shared core: PMS app + background jobs). One chokepoint
// for every Claude call: a fetch wrapper (given to the Anthropic SDK as `new Anthropic({ fetch })`, or used directly by
// the cron jobs), so each API attempt — retries included — is checked against the owner's monthly cap BEFORE it is
// sent and recorded (tokens, estimated cost) AFTER.
// Cost is an ESTIMATE from Anthropic's published list prices (USD per million tokens, as of PRICES_AS_OF); the invoice
// from Anthropic is the source of truth. A model without a price is recorded with cost NULL («unmetered»), never as 0.

/** USD per 1M tokens = micro-USD per token. Cache writes at 1.25× input (5-minute TTL), reads as published. */
export const PRICES = {
  "claude-opus-5-5": { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01 },
};
export const PRICES_AS_OF = "2026-11-03";

const tok = (v) => { const n = Math.trunc(Number(v)); return Number.isSafeInteger(n) && n > 0 ? n : 0; };

export function tokensOf(u) {
  return { input: tok(u?.input_tokens), output: tok(u?.output_tokens), cacheWrite: tok(u?.cache_creation_input_tokens), cacheRead: tok(u?.cache_read_input_tokens) };
}

/** Estimated cost in micro-USD (integer), or null when the model has no known price. */
export function costMicros(model, u) {
  const p = Object.prototype.hasOwnProperty.call(PRICES, String(model)) ? PRICES[String(model)] : null;
  if (!p) return null;
  const t = tokensOf(u);
  return Math.round(t.input * p.input + t.output * p.output + t.cacheWrite * p.cacheWrite + t.cacheRead * p.cacheRead);
}

/** The cap is entered in USD cents (what Anthropic bills); spend is in micro-USD. */
export function budgetState(spentMicros, capCents, warnPercent = 80) {
  if (capCents === null || capCents === undefined || !Number.isFinite(capCents)) return "no_cap";
  const capMicros = capCents * 10_000;
  if (capMicros <= 0 || spentMicros >= capMicros) return "blocked";
  return spentMicros * 100 >= capMicros * warnPercent ? "warn" : "ok";
}

/** First instant (ms, UTC) of the month containing `now`. */
export const monthStart = (now) => { const d = new Date(now); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1); };

/**
 * The fetch wrapper. `before` runs before every attempt and may throw (budget exceeded → the request is never sent).
 * `after` gets the model and usage read from a CLONE of the JSON body (the caller still reads the original).
 * Streaming answers carry usage in events: recorded as «unmetered» (counted, cost unknown) rather than guessed.
 */
export function gatewayFetch(base, hooks) {
  return async (input, init) => {
    await hooks.before();
    const requested = (() => { try { return String(JSON.parse(String(init?.body ?? "{}")).model ?? ""); } catch { return ""; } })();
    let res;
    try { res = await base(input, init); } catch (e) { await hooks.after({ model: requested, usage: null, httpStatus: null, status: "error" }).catch(() => {}); throw e; }
    const type = res.headers.get("content-type") ?? "";
    let attempt = { model: requested, usage: null, httpStatus: res.status, status: res.ok ? "unmetered" : "error" };
    if (res.ok && type.includes("application/json")) {
      try {
        const body = await res.clone().json();
        attempt = { model: String(body?.model || requested), usage: body?.usage ?? null, httpStatus: res.status, status: body?.usage ? "ok" : "unmetered" };
      } catch { /* unreadable body: still counted as unmetered */ }
    }
    await hooks.after(attempt).catch(() => {});
    return res;
  };
}

export async function aiSpend(q, ownerId, now = Date.now()) {
  const [spent, cap] = await Promise.all([
    q(`SELECT COALESCE(sum(cost_micros),0)::bigint AS m FROM ai_usage WHERE owner_id=$1 AND created_at>=$2`, [ownerId, monthStart(now)]),
    q(`SELECT monthly_cap_cents,warn_percent FROM ai_budget WHERE owner_id=$1`, [ownerId]),
  ]);
  const raw = cap.rows[0]?.monthly_cap_cents;
  const capCents = raw === null || raw === undefined ? null : Number(raw);
  const warnPercent = Number(cap.rows[0]?.warn_percent ?? 80);
  const spentMicros = Number(spent.rows[0]?.m ?? 0);
  return { spentMicros, capCents, warnPercent, state: budgetState(spentMicros, capCents, warnPercent) };
}

/** The gateway on a database: budget check before, one ai_usage row after, per attempt. `q(sql, params)`. */
export function dbGatewayFetch(q, ownerId, feature, base = (i, o) => fetch(i, o)) {
  const record = (status, model, usage, httpStatus, cost) => {
    const t = tokensOf(usage);
    return q(`INSERT INTO ai_usage(owner_id,feature,model,input_tokens,output_tokens,cache_write_tokens,cache_read_tokens,cost_micros,status,http_status,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [ownerId, String(feature).slice(0, 60), String(model).slice(0, 80), t.input, t.output, t.cacheWrite, t.cacheRead, cost, status, httpStatus, Date.now()]).then(() => undefined);
  };
  return gatewayFetch(base, {
    before: async () => {
      const s = await aiSpend(q, ownerId);
      if (s.state === "blocked") { await record("blocked", "", null, null, null).catch(() => {}); throw new Error("AI_BUDGET_EXCEEDED"); }
    },
    after: (a) => record(a.status, a.model, a.usage, a.httpStatus, a.status === "ok" ? costMicros(a.model, a.usage) : null),
  });
}

/** This month's use per feature (attempts, blocked, unmetered, tokens, estimated cost). Read-only. */
export async function aiUsageByFeature(q, ownerId, now = Date.now()) {
  const r = await q(`SELECT feature,count(*)::int AS attempts,count(*) FILTER (WHERE status='blocked')::int AS blocked,count(*) FILTER (WHERE status IN ('unmetered','error'))::int AS unpriced,
      COALESCE(sum(input_tokens+cache_write_tokens+cache_read_tokens),0)::bigint AS input_tokens,COALESCE(sum(output_tokens),0)::bigint AS output_tokens,COALESCE(sum(cost_micros),0)::bigint AS cost_micros
    FROM ai_usage WHERE owner_id=$1 AND created_at>=$2 GROUP BY feature ORDER BY cost_micros DESC,feature`, [ownerId, monthStart(now)]);
  return r.rows.map((x) => ({ feature: String(x.feature), attempts: Number(x.attempts), blocked: Number(x.blocked), unpriced: Number(x.unpriced), inputTokens: Number(x.input_tokens), outputTokens: Number(x.output_tokens), costMicros: Number(x.cost_micros) }));
}

/** Owner sets (or clears with null) the monthly cap in USD cents. */
export async function setAiBudget(q, ownerId, capCents, warnPercent, actorId, now = Date.now()) {
  if (capCents !== null && !(Number.isSafeInteger(capCents) && capCents >= 0 && capCents <= 10_000_000)) throw new Error("INVALID_CAP");
  if (!(Number.isSafeInteger(warnPercent) && warnPercent >= 1 && warnPercent <= 100)) throw new Error("INVALID_WARN");
  await q(`INSERT INTO ai_budget(owner_id,monthly_cap_cents,warn_percent,updated_by,updated_at) VALUES($1,$2,$3,$4,$5)
    ON CONFLICT(owner_id) DO UPDATE SET monthly_cap_cents=EXCLUDED.monthly_cap_cents,warn_percent=EXCLUDED.warn_percent,updated_by=EXCLUDED.updated_by,updated_at=EXCLUDED.updated_at`, [ownerId, capCents, warnPercent, actorId, now]);
}
