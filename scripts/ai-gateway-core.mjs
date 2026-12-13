// Commercial 2027 §7 — Unified AI Gateway and cost control (shared core: PMS app + background jobs). One chokepoint
// for every Claude call: a fetch wrapper (given to the Anthropic SDK as `new Anthropic({ fetch })`, or used directly by
// the cron jobs), so each API attempt — retries included — RESERVES its worst-case cost before it is sent and is
// SETTLED with the real usage after.
//
// Directive 2027 §5 (v2):
//  • atomic reservation: per owner, a transaction-scoped advisory lock serialises «check the cap + reserve»; two calls
//    near the cap can never both pass (proved on a real PostgreSQL server, tests/ai-gateway-race.test.ts);
//  • worst case = input bytes ÷ 2 tokens at the cache-write price + max_tokens at the output price (an unknown model
//    is reserved at the most expensive known price);
//  • settle: the reservation is replaced by the measured cost; when the cost is unknown (stream, error body, unknown
//    model) or the worker died before settling, the RESERVED amount keeps counting — never 0;
//  • per-feature monthly caps, checked under the same lock;
//  • alerts at 50 / 80 / 100 % of the monthly cap, once per month each (PMS notification);
//  • the cap is in USD (what Anthropic bills); € is shown with the owner's own rate and date, never fetched;
//  • the owner enters Anthropic's invoice per month and sees estimate vs invoice.
// Cost is an ESTIMATE from Anthropic's published list prices (USD per million tokens, as of PRICES_AS_OF); the invoice
// is the source of truth.

/** USD per 1M tokens = micro-USD per token. Cache writes at 1.25× input (5-minute TTL), reads as published. */
export const PRICES = {
  "claude-opus-5-5": { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01 },
};
export const PRICES_AS_OF = "2026-11-03";
export const ALERT_THRESHOLDS = [50, 80, 100];
/** Reservation used when a request names no max_tokens (the SDK always sends one; this is a fallback). */
export const DEFAULT_MAX_TOKENS = 8192;
/** Web search server tool: $10 per 1,000 searches = 10,000 micro-USD per search; reserved at max_uses (default 10). */
export const WEB_SEARCH_MICROS = 10_000;
export const DEFAULT_WEB_SEARCHES = 10;
const BLOCK_CODES = /^AI_(FEATURE_)?BUDGET_EXCEEDED$/;

const tok = (v) => { const n = Math.trunc(Number(v)); return Number.isSafeInteger(n) && n > 0 ? n : 0; };
const priceOf = (model) => (Object.prototype.hasOwnProperty.call(PRICES, String(model)) ? PRICES[String(model)] : null);
const MAX_PRICE = Object.values(PRICES).reduce((a, p) => ({ input: Math.max(a.input, p.input), output: Math.max(a.output, p.output), cacheWrite: Math.max(a.cacheWrite, p.cacheWrite), cacheRead: Math.max(a.cacheRead, p.cacheRead) }), { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 });

export function tokensOf(u) {
  return { input: tok(u?.input_tokens), output: tok(u?.output_tokens), cacheWrite: tok(u?.cache_creation_input_tokens), cacheRead: tok(u?.cache_read_input_tokens) };
}

/** Estimated cost in micro-USD (integer), or null when the model has no known price. */
export function costMicros(model, u) {
  const p = priceOf(model);
  if (!p) return null;
  const t = tokensOf(u);
  return Math.round(t.input * p.input + t.output * p.output + t.cacheWrite * p.cacheWrite + t.cacheRead * p.cacheRead + tok(u?.server_tool_use?.web_search_requests) * WEB_SEARCH_MICROS);
}

/** What one request reads from its body: model, max_tokens and size (bytes). */
export function requestOf(init) {
  const raw = typeof init?.body === "string" ? init.body : init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : "";
  let body = {};
  try { body = JSON.parse(raw || "{}") ?? {}; } catch { body = {}; }
  const searches = (Array.isArray(body.tools) ? body.tools : []).filter((t) => /^web_search/.test(String(t?.type ?? ""))).reduce((n, t) => n + (tok(t.max_uses) || DEFAULT_WEB_SEARCHES), 0);
  return { model: String(body.model ?? ""), maxTokens: tok(body.max_tokens) || DEFAULT_MAX_TOKENS, bytes: new TextEncoder().encode(raw).length, webSearches: searches };
}

/**
 * Worst-case cost of one attempt (micro-USD): every input byte could be a token billed at the cache-write price
 * (the highest input price), plus max_tokens of output. ÷2 bytes per token covers Greek (2-byte letters).
 */
export function reserveMicros(req) {
  const p = priceOf(req.model) ?? MAX_PRICE;
  return Math.ceil(Math.ceil(req.bytes / 2) * Math.max(p.input, p.cacheWrite) + req.maxTokens * p.output + (req.webSearches ?? 0) * WEB_SEARCH_MICROS);
}

/** The cap is entered in USD cents (what Anthropic bills); spend is in micro-USD. */
export function budgetState(spentMicros, capCents, warnPercent = 80) {
  if (capCents === null || capCents === undefined || !Number.isFinite(capCents)) return "no_cap";
  const capMicros = capCents * 10_000;
  if (capMicros <= 0 || spentMicros >= capMicros) return "blocked";
  return spentMicros * 100 >= capMicros * warnPercent ? "warn" : "ok";
}

/** Thresholds (of 50/80/100) reached by `spentMicros` against a cap in cents. */
export const reachedThresholds = (spentMicros, capCents) =>
  capCents === null || capCents === undefined || !(capCents > 0) ? [] : ALERT_THRESHOLDS.filter((t) => spentMicros * 100 >= capCents * 10_000 * t);

/** First instant (ms, UTC) of the month containing `now`. */
export const monthStart = (now) => { const d = new Date(now); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1); };
const nextMonth = (ms) => { const d = new Date(ms); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1); };

/**
 * A refused attempt is answered locally with HTTP 400 and «x-should-retry: false», never sent: the SDK does not retry
 * it (a thrown fetch error would be retried and reported as «Connection error») and callers see the code in the
 * error message (`budgetBlocked(e)`).
 */
export function blockedResponse(code) {
  return new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: code } }), { status: 400, headers: { "content-type": "application/json", "x-should-retry": "false", "x-corali-ai-gateway": "blocked" } });
}
/** Is this error (SDK APIError, plain Error or message) an AI budget refusal by the gateway? */
export const budgetBlocked = (e) => /AI_(FEATURE_)?BUDGET_EXCEEDED/.test(String(e?.message ?? e ?? ""));

/**
 * The fetch wrapper. `before(req)` runs before every attempt; a budget refusal (AI_BUDGET_EXCEEDED /
 * AI_FEATURE_BUDGET_EXCEEDED) is answered by blockedResponse and nothing is sent; what it returns is handed to `after`. `after` gets the model and usage read from a CLONE of the JSON body
 * (the caller still reads the original). Streaming answers carry usage in events: settled as «unmetered».
 */
export function gatewayFetch(base, hooks) {
  return async (input, init) => {
    const req = requestOf(init);
    let token;
    try { token = await hooks.before(req); } catch (e) { if (BLOCK_CODES.test(String(e?.message))) return blockedResponse(e.message); throw e; }
    let res;
    try { res = await base(input, init); } catch (e) { await Promise.resolve().then(() => hooks.after({ model: req.model, usage: null, httpStatus: null, status: "error" }, token)).catch(() => {}); throw e; }
    const type = res.headers.get("content-type") ?? "";
    let attempt = { model: req.model, usage: null, httpStatus: res.status, status: res.ok ? "unmetered" : "error" };
    if (res.ok && type.includes("application/json")) {
      try {
        const body = await res.clone().json();
        attempt = { model: String(body?.model || req.model), usage: body?.usage ?? null, httpStatus: res.status, status: body?.usage ? "ok" : "unmetered" };
      } catch { /* unreadable body: still counted as unmetered */ }
    }
    await Promise.resolve().then(() => hooks.after(attempt, token)).catch(() => {});
    return res;
  };
}

/** A transaction runner over a node-postgres Pool: tx(fn) runs fn(q) between BEGIN and COMMIT on one connection. */
export const poolTx = (pool) => async (fn) => {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const r = await fn((sql, p) => c.query(sql, p));
    await c.query("COMMIT");
    return r;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally { c.release(); }
};

// Spend of a month = measured cost of settled attempts + every reservation still counting (open, or settled without
// a known cost). One SQL for the owner total and, with $4, for one feature.
const SPEND_SQL = `SELECT
   COALESCE((SELECT sum(cost_micros) FROM ai_usage WHERE owner_id=$1 AND created_at>=$2 AND created_at<$3 AND ($4::text IS NULL OR feature=$4)),0)::bigint AS measured,
   COALESCE((SELECT sum(COALESCE(counted_micros,reserved_micros)) FROM ai_reservations WHERE owner_id=$1 AND created_at>=$2 AND created_at<$3 AND ($4::text IS NULL OR feature=$4)),0)::bigint AS held,
   (SELECT count(*) FROM ai_reservations WHERE owner_id=$1 AND created_at>=$2 AND created_at<$3 AND settled_at IS NULL AND ($4::text IS NULL OR feature=$4))::int AS open_n`;

async function spendOf(q, ownerId, now, feature = null) {
  const r = (await q(SPEND_SQL, [ownerId, monthStart(now), nextMonth(monthStart(now)), feature])).rows[0] ?? {};
  return { measuredMicros: Number(r.measured ?? 0), heldMicros: Number(r.held ?? 0), openReservations: Number(r.open_n ?? 0) };
}

const refusedSince = (r, capSetAt) => {
  const b = r?.blocked_at === null || r?.blocked_at === undefined ? null : Number(r.blocked_at);
  if (b === null) return false;
  const sent = r?.sent_at === null || r?.sent_at === undefined ? -1 : Number(r.sent_at);
  return b > sent && b >= Number(capSetAt ?? 0);
};
export async function aiSpend(q, ownerId, now = Date.now()) {
  const [s, cap, lastBlock] = await Promise.all([
    spendOf(q, ownerId, now),
    q(`SELECT monthly_cap_cents,warn_percent,eur_per_usd,eur_rate_set_at,updated_at FROM ai_budget WHERE owner_id=$1`, [ownerId]),
    // The latest refusal by the MONTHLY cap (http_status 402) and the latest attempt that went through, this month.
    q(`SELECT max(created_at) FILTER (WHERE status='blocked' AND http_status=402) AS blocked_at, max(created_at) FILTER (WHERE status<>'blocked') AS sent_at
       FROM ai_usage WHERE owner_id=$1 AND created_at>=$2 AND created_at<$3`, [ownerId, monthStart(now), nextMonth(monthStart(now))]),
  ]);
  const row = cap.rows[0] ?? {};
  const capCents = row.monthly_cap_cents === null || row.monthly_cap_cents === undefined ? null : Number(row.monthly_cap_cents);
  const warnPercent = Number(row.warn_percent ?? 80);
  const spentMicros = s.measuredMicros + s.heldMicros;
  const eurPerUsd = row.eur_per_usd === null || row.eur_per_usd === undefined ? null : Number(row.eur_per_usd);
  return {
    spentMicros, measuredMicros: s.measuredMicros, heldMicros: s.heldMicros, openReservations: s.openReservations,
    capCents, warnPercent,
    // Review §5-1: a call refused because its worst case would pass the cap means AI is stopped even while the measured
    // spend is still under it — «blocked» until the cap is changed or a later attempt goes through.
    state: refusedSince(lastBlock.rows[0], row.updated_at) ? "blocked" : budgetState(spentMicros, capCents, warnPercent),
    eurPerUsd, eurRateSetAt: row.eur_rate_set_at === null || row.eur_rate_set_at === undefined ? null : Number(row.eur_rate_set_at),
  };
}

/**
 * Check + reserve, atomically (inside `tx`, serialised per owner). Throws AI_BUDGET_EXCEEDED or AI_FEATURE_BUDGET_EXCEEDED
 * (and records the block) when this attempt's worst case would pass the monthly or the feature cap.
 */
export async function reserve(tx, ownerId, feature, req, now = Date.now()) {
  // A non-Claude paid service (e.g. speech-to-text billed per minute) passes its own worst case in `amountMicros`.
  const fixed = Math.trunc(Number(req?.amountMicros));
  const amount = req?.amountMicros !== undefined && Number.isSafeInteger(fixed) && fixed >= 0 ? fixed : reserveMicros(req);
  return tx(async (q) => {
    await q(`SELECT pg_advisory_xact_lock(hashtext('corali_ai_budget:' || $1))`, [ownerId]);
    const [s, cap, fcap] = await Promise.all([
      spendOf(q, ownerId, now),
      q(`SELECT monthly_cap_cents FROM ai_budget WHERE owner_id=$1`, [ownerId]),
      q(`SELECT monthly_cap_cents FROM ai_feature_budget WHERE owner_id=$1 AND feature=$2`, [ownerId, feature]),
    ]);
    const capRaw = cap.rows[0]?.monthly_cap_cents, fRaw = fcap.rows[0]?.monthly_cap_cents;
    // A refusal is recorded with http_status 402 (monthly cap) or 403 (feature cap) — answered locally, nothing sent.
    // Review §5-1: the owner is told the first time AI stops in a month, even when the measured spend is under the cap
    // (the refused call's worst case would have passed it): the 100 % alert for the monthly cap, one notice per feature.
    const block = async (code) => {
      const monthly = code === "AI_BUDGET_EXCEEDED";
      const first = monthly ? null : await q(`SELECT 1 FROM ai_usage WHERE owner_id=$1 AND feature=$2 AND status='blocked' AND http_status=403 AND created_at>=$3 AND created_at<$4 LIMIT 1`, [ownerId, feature, monthStart(now), nextMonth(monthStart(now))]);
      await q(`INSERT INTO ai_usage(owner_id,feature,model,cost_micros,status,http_status,created_at) VALUES($1,$2,$3,NULL,'blocked',$4,$5)`, [ownerId, feature, req.model.slice(0, 80), monthly ? 402 : 403, now]);
      const spent = s.measuredMicros + s.heldMicros;
      if (monthly) {
        const a = await q(`INSERT INTO ai_budget_alerts(owner_id,month_start,threshold,spent_micros,created_at) VALUES($1,$2,100,$3,$4) ON CONFLICT DO NOTHING RETURNING threshold`, [ownerId, monthStart(now), spent, now]);
        if (a.rows.length) {
          const usd = `$${(spent / 1_000_000).toFixed(2)} / $${(Number(capRaw) / 100).toFixed(2)}`;
          await q(`INSERT INTO pms_notifications(owner_id,kind,title_el,title_en,link,created_at) VALUES($1,'system',$2,$3,'/pms/ai-usage',$4)`, [ownerId,
            `⛔ Όριο AI: οι κλήσεις AI σταμάτησαν (${usd}) — η επόμενη κλήση θα ξεπερνούσε το μηνιαίο όριο. Το PMS λειτουργεί χωρίς AI`,
            `⛔ AI cap: AI calls stopped (${usd}) — the next call would pass the monthly cap. The PMS keeps working without AI`, now]);
        }
      } else if (!first?.rows.length) {
        await q(`INSERT INTO pms_notifications(owner_id,kind,title_el,title_en,link,created_at) VALUES($1,'system',$2,$3,'/pms/ai-usage',$4)`, [ownerId,
          `⛔ Όριο AI για «${feature}»: οι κλήσεις αυτής της λειτουργίας σταμάτησαν για τον μήνα`, `⛔ AI cap for «${feature}»: calls of this feature stopped for the month`, now]);
      }
      return { blocked: code };
    };
    if (capRaw !== null && capRaw !== undefined && s.measuredMicros + s.heldMicros + amount > Number(capRaw) * 10_000) return block("AI_BUDGET_EXCEEDED");
    if (fRaw !== null && fRaw !== undefined) {
      const f = await spendOf(q, ownerId, now, feature);
      if (f.measuredMicros + f.heldMicros + amount > Number(fRaw) * 10_000) return block("AI_FEATURE_BUDGET_EXCEEDED");
    }
    const r = await q(`INSERT INTO ai_reservations(owner_id,feature,model,reserved_micros,created_at) VALUES($1,$2,$3,$4,$5) RETURNING id`, [ownerId, feature, req.model.slice(0, 80), amount, now]);
    return { id: Number(r.rows[0].id), amount };
  }).then(async (r) => {
    if (r.blocked) { await alertThresholds(q0(tx), ownerId, now).catch(() => {}); throw new Error(r.blocked); }
    return r;
  });
}
// A plain query function over the transaction runner (one statement per transaction).
const q0 = (tx) => (sql, p) => tx((q) => q(sql, p));

/**
 * Settle one reservation: record the attempt in ai_usage; the reservation stops counting when the real cost is known,
 * and keeps counting its reserved amount when it is not. Idempotent (a settled reservation is not settled twice).
 */
export async function settle(tx, ownerId, feature, reservation, attempt, now = Date.now()) {
  const t = tokensOf(attempt.usage);
  // A non-Claude paid service reports its measured cost directly (`costMicros`, integer micro-USD).
  const given = Math.trunc(Number(attempt.costMicros));
  const cost = attempt.status !== "ok" ? null : attempt.costMicros !== undefined && Number.isSafeInteger(given) && given >= 0 ? given : costMicros(attempt.model, attempt.usage);
  // Review §5-2: an error ANSWER (4xx/5xx/529 came back) is not billed by Anthropic — it stops counting. Only an attempt
  // whose outcome is unknown (no response: network error, timeout; or a 2xx with no usage, e.g. a stream) keeps its
  // reserved worst case.
  const answeredError = cost === null && attempt.status === "error" && Number.isInteger(attempt.httpStatus) && attempt.httpStatus >= 400;
  const counted = cost !== null || answeredError ? 0 : reservation.amount;
  await tx(async (q) => {
    const open = await q(`UPDATE ai_reservations SET settled_at=$3,counted_micros=$4 WHERE owner_id=$1 AND id=$2 AND settled_at IS NULL RETURNING id`, [ownerId, reservation.id, now, counted]);
    if (!open.rows.length) return;
    await q(`INSERT INTO ai_usage(owner_id,feature,model,input_tokens,output_tokens,cache_write_tokens,cache_read_tokens,cost_micros,status,http_status,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [ownerId, feature, String(attempt.model).slice(0, 80), t.input, t.output, t.cacheWrite, t.cacheRead, cost, cost === null && attempt.status === "ok" ? "unmetered" : attempt.status, attempt.httpStatus, now]);
  });
  await alertThresholds(q0(tx), ownerId, now).catch(() => {});
}

/** 50 / 80 / 100 % alerts: each threshold once per month (unique row), as a PMS notification. Returns the new ones. */
export async function alertThresholds(q, ownerId, now = Date.now()) {
  const s = await aiSpend(q, ownerId, now);
  const fresh = [];
  for (const t of reachedThresholds(s.spentMicros, s.capCents)) {
    const r = await q(`INSERT INTO ai_budget_alerts(owner_id,month_start,threshold,spent_micros,created_at) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING threshold`, [ownerId, monthStart(now), t, s.spentMicros, now]);
    if (!r.rows.length) continue;
    fresh.push(t);
    const usd = `$${(s.spentMicros / 1_000_000).toFixed(2)} / $${((s.capCents ?? 0) / 100).toFixed(2)}`;
    await q(`INSERT INTO pms_notifications(owner_id,kind,title_el,title_en,link,created_at) VALUES($1,'system',$2,$3,'/pms/ai-usage',$4)`, [ownerId,
      t >= 100 ? `⛔ Όριο AI εξαντλήθηκε (${usd}) — οι κλήσεις AI σταματούν, το PMS λειτουργεί χωρίς AI` : `⚠️ Κόστος AI στο ${t}% του μηνιαίου ορίου (${usd})`,
      t >= 100 ? `⛔ AI cap reached (${usd}) — AI calls stop, the PMS keeps working without AI` : `⚠️ AI cost at ${t}% of the monthly cap (${usd})`, now]);
  }
  return fresh;
}

/** The gateway on a database: reserve before, settle after, per attempt. `q(sql, params)`, `tx(fn)` a transaction runner. */
export function dbGatewayFetch(q, ownerId, feature, base = (i, o) => fetch(i, o), tx = null) {
  const run = tx ?? ((fn) => fn(q)); // without a transaction runner (tests with one connection) the lock is a no-op
  const f = String(feature).slice(0, 60);
  return gatewayFetch(base, {
    before: (req) => reserve(run, ownerId, f, req),
    after: (a, reservation) => settle(run, ownerId, f, reservation, a),
  });
}

/** This month's use per feature (attempts, blocked, unpriced, tokens, estimated cost, feature cap). Read-only. */
export async function aiUsageByFeature(q, ownerId, now = Date.now()) {
  const from = monthStart(now), to = nextMonth(from);
  const [r, held, caps] = await Promise.all([
    q(`SELECT feature,count(*) FILTER (WHERE status<>'blocked')::int AS attempts,count(*) FILTER (WHERE status='blocked')::int AS blocked,count(*) FILTER (WHERE status IN ('unmetered','error'))::int AS unpriced,
      COALESCE(sum(input_tokens+cache_write_tokens+cache_read_tokens),0)::bigint AS input_tokens,COALESCE(sum(output_tokens),0)::bigint AS output_tokens,COALESCE(sum(cost_micros),0)::bigint AS cost_micros
    FROM ai_usage WHERE owner_id=$1 AND created_at>=$2 AND created_at<$3 GROUP BY feature`, [ownerId, from, to]),
    q(`SELECT feature,COALESCE(sum(COALESCE(counted_micros,reserved_micros)),0)::bigint AS held,count(*) FILTER (WHERE settled_at IS NULL)::int AS open_n FROM ai_reservations WHERE owner_id=$1 AND created_at>=$2 AND created_at<$3 GROUP BY feature`, [ownerId, from, to]),
    q(`SELECT feature,monthly_cap_cents FROM ai_feature_budget WHERE owner_id=$1`, [ownerId]),
  ]);
  const by = new Map();
  const row = (f) => by.get(f) ?? by.set(f, { feature: f, attempts: 0, blocked: 0, unpriced: 0, inputTokens: 0, outputTokens: 0, costMicros: 0, heldMicros: 0, openReservations: 0, capCents: null }).get(f);
  for (const x of r.rows) Object.assign(row(String(x.feature)), { attempts: Number(x.attempts), blocked: Number(x.blocked), unpriced: Number(x.unpriced), inputTokens: Number(x.input_tokens), outputTokens: Number(x.output_tokens), costMicros: Number(x.cost_micros) });
  for (const x of held.rows) Object.assign(row(String(x.feature)), { heldMicros: Number(x.held), openReservations: Number(x.open_n) });
  for (const x of caps.rows) row(String(x.feature)).capCents = Number(x.monthly_cap_cents);
  return [...by.values()].sort((a, b) => b.costMicros + b.heldMicros - (a.costMicros + a.heldMicros) || a.feature.localeCompare(b.feature));
}

/** Owner sets (or clears with null) the monthly cap in USD cents, and optionally the € rate shown next to USD. */
export async function setAiBudget(q, ownerId, capCents, warnPercent, actorId, now = Date.now(), eurPerUsd = undefined) {
  if (capCents !== null && !(Number.isSafeInteger(capCents) && capCents >= 0 && capCents <= 10_000_000)) throw new Error("INVALID_CAP");
  if (!(Number.isSafeInteger(warnPercent) && warnPercent >= 1 && warnPercent <= 100)) throw new Error("INVALID_WARN");
  if (eurPerUsd !== undefined && eurPerUsd !== null && !(Number.isFinite(eurPerUsd) && eurPerUsd >= 0.1 && eurPerUsd <= 10)) throw new Error("INVALID_RATE");
  await q(`INSERT INTO ai_budget(owner_id,monthly_cap_cents,warn_percent,updated_by,updated_at) VALUES($1,$2,$3,$4,$5)
    ON CONFLICT(owner_id) DO UPDATE SET monthly_cap_cents=EXCLUDED.monthly_cap_cents,warn_percent=EXCLUDED.warn_percent,updated_by=EXCLUDED.updated_by,updated_at=EXCLUDED.updated_at`, [ownerId, capCents, warnPercent, actorId, now]);
  if (eurPerUsd !== undefined) await q(`UPDATE ai_budget SET eur_per_usd=$2,eur_rate_set_at=$3 WHERE owner_id=$1`, [ownerId, eurPerUsd === null ? null : Math.round(eurPerUsd * 10_000) / 10_000, eurPerUsd === null ? null : now]);
}

/** Owner sets (or removes with null) one feature's monthly cap (USD cents). */
export async function setAiFeatureBudget(q, ownerId, feature, capCents, actorId, now = Date.now()) {
  const f = String(feature ?? "").trim();
  if (!/^[a-z][a-z0-9_]{1,59}$/.test(f)) throw new Error("INVALID_FEATURE");
  if (capCents === null) { await q(`DELETE FROM ai_feature_budget WHERE owner_id=$1 AND feature=$2`, [ownerId, f]); return; }
  if (!(Number.isSafeInteger(capCents) && capCents >= 0 && capCents <= 10_000_000)) throw new Error("INVALID_CAP");
  await q(`INSERT INTO ai_feature_budget(owner_id,feature,monthly_cap_cents,updated_by,updated_at) VALUES($1,$2,$3,$4,$5)
    ON CONFLICT(owner_id,feature) DO UPDATE SET monthly_cap_cents=EXCLUDED.monthly_cap_cents,updated_by=EXCLUDED.updated_by,updated_at=EXCLUDED.updated_at`, [ownerId, f, capCents, actorId, now]);
}

/** Owner records Anthropic's invoice for one month (USD cents); the month is the UTC month of `monthMs`. */
export async function setAiInvoice(q, ownerId, monthMs, invoicedCents, actorId, now = Date.now()) {
  if (!(Number.isSafeInteger(invoicedCents) && invoicedCents >= 0 && invoicedCents <= 100_000_000)) throw new Error("INVALID_AMOUNT");
  const m = monthStart(monthMs);
  if (m > monthStart(now)) throw new Error("FUTURE_MONTH");
  await q(`INSERT INTO ai_invoices(owner_id,month_start,invoiced_cents,entered_by,entered_at) VALUES($1,$2,$3,$4,$5)
    ON CONFLICT(owner_id,month_start) DO UPDATE SET invoiced_cents=EXCLUDED.invoiced_cents,entered_by=EXCLUDED.entered_by,entered_at=EXCLUDED.entered_at`, [ownerId, m, invoicedCents, actorId, now]);
}

/** Estimate vs invoice for the last `months` months (newest first). differencePercent = (estimate − invoice) / invoice. */
export async function aiReconciliation(q, ownerId, months = 6, now = Date.now()) {
  const out = [];
  let m = monthStart(now);
  for (let i = 0; i < months; i++) {
    const s = await aiSpend(q, ownerId, m);
    const inv = (await q(`SELECT invoiced_cents FROM ai_invoices WHERE owner_id=$1 AND month_start=$2`, [ownerId, m])).rows[0];
    const invoiceMicros = inv ? Number(inv.invoiced_cents) * 10_000 : null;
    out.push({ monthStart: m, estimateMicros: s.spentMicros, measuredMicros: s.measuredMicros, heldMicros: s.heldMicros, invoiceMicros,
      differencePercent: invoiceMicros ? Math.round(((s.spentMicros - invoiceMicros) / invoiceMicros) * 1000) / 10 : null });
    const d = new Date(m); m = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1);
  }
  return out;
}
