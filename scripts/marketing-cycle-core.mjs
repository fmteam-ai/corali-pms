// Social Manager S7 — the marketing cron's core (plain .mjs, no TypeScript, testable with a fake fetch).
// The ads cycle (S4: insights sync + guard) and the weekly review (S7) live in the PMS app (TypeScript), so the cron
// does not reimplement them: it asks the PMS to run them, one owner at a time, over a signed request
// (HMAC-SHA256 with PMS_DOCUMENT_KEY over job, owner and a timestamp; valid 5 minutes; same pattern as the v189 alert
// push). The PMS route answers only signed requests and runs only the two read/stop-only jobs:
//   ads    — first the S2 asset-expiry sweep (expired licences → EXPIRED; posts using an unusable asset are blocked),
//            then reads Meta insights and lets the guard PAUSE what breaks a limit (fake client when no ad account is
//            connected or in tests: no network, no spend). It never activates, creates, publishes or raises anything.
//   weekly — the continuous-improvement review: stores the report and writes proposals to the Approval Center.
import { createHmac, timingSafeEqual } from "node:crypto";

export const CYCLE_JOBS = Object.freeze(["ads", "weekly"]);
export const CYCLE_TS_HEADER = "x-corali-ts";
export const CYCLE_SIG_HEADER = "x-corali-sig";
export const CYCLE_MAX_SKEW_MS = 5 * 60_000;
export const CYCLE_PATH = "/api/pms/marketing/cycle";

/** Owners with any marketing state, plus the instance's own owner (the PMS is normally single-owner). */
export const CYCLE_OWNERS_SQL = `SELECT owner_id FROM ads_settings UNION SELECT owner_id FROM ad_campaigns UNION SELECT owner_id FROM marketing_kill_switches UNION SELECT owner_id FROM marketing_analytics_settings UNION SELECT owner_id FROM marketing_assets`;

export function cycleSignature(key, ts, body) {
  if (!key) throw Error("PMS_DOCUMENT_KEY_MISSING");
  return createHmac("sha256", key).update(`corali-marketing-cycle:${ts}:${body}`).digest("hex");
}

/** True only for a fresh timestamp (13 digits, ±5 min) and the exact signature of this body. */
export function validCycleSignature(key, ts, body, sig, now = Date.now()) {
  if (!key || !/^\d{13}$/.test(String(ts ?? "")) || Math.abs(now - Number(ts)) > CYCLE_MAX_SKEW_MS) return false;
  if (!/^[0-9a-f]{64}$/.test(String(sig ?? ""))) return false;
  const want = Buffer.from(cycleSignature(key, ts, body), "hex"), given = Buffer.from(sig, "hex");
  return want.length === given.length && timingSafeEqual(want, given);
}

/** Body of one request; validated again by the route. */
export function parseCycleBody(body) {
  let x;
  try { x = JSON.parse(body); } catch { return null; }
  if (!x || typeof x !== "object" || !CYCLE_JOBS.includes(x.job) || typeof x.owner !== "string" || !/^[A-Za-z0-9._-]{1,80}$/.test(x.owner)) return null;
  return { job: x.job, owner: x.owner };
}

export function cycleOwners(rows, defaultOwner) {
  const set = new Set([defaultOwner, ...rows.map((r) => String(r.owner_id ?? ""))].filter((o) => /^[A-Za-z0-9._-]{1,80}$/.test(o)));
  return [...set].sort();
}

/**
 * Runs `job` for every owner through the PMS route. One owner's failure never stops the others; the result lists each.
 * `fetchImpl` is injected (tests pass a fake; the cron passes the global fetch).
 */
export async function runMarketingCycle({ fetchImpl, origin, key, owners, job, now = () => Date.now(), timeoutMs = 120_000, edgeHeaders = {} }) {
  if (!CYCLE_JOBS.includes(job)) throw Error(`UNKNOWN_JOB ${job}`);
  if (!origin) throw Error("PMS_ORIGIN_NOT_SET");
  const url = `${String(origin).replace(/\/$/, "")}${CYCLE_PATH}`;
  const results = [];
  for (const owner of owners) {
    const body = JSON.stringify({ job, owner }), ts = String(now());
    try {
      const r = await fetchImpl(url, { method: "POST", headers: { "Content-Type": "application/json", ...edgeHeaders, [CYCLE_TS_HEADER]: ts, [CYCLE_SIG_HEADER]: cycleSignature(key, ts, body) }, body, signal: AbortSignal.timeout(timeoutMs) });
      const j = await r.json().catch(() => ({}));
      results.push(r.ok && j.ok ? { owner, ok: true, result: j.result ?? null } : { owner, ok: false, error: `HTTP_${r.status}${j.error ? ` ${j.error}` : ""}` });
    } catch (e) {
      results.push({ owner, ok: false, error: String(e instanceof Error ? e.message : e).slice(0, 200) });
    }
  }
  return { job, results, failed: results.filter((r) => !r.ok).length };
}
