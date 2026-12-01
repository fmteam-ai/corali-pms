// v207: shared HTTP rules of the Corali TV 1.22 endpoints (docs/V207-TV-ZERO-TOUCH-DESIGN.md §2.2):
// no-store, no referrer, bounded bodies, per-IP limits, and NOTHING of a request (body, key, signature, nonce, session)
// is ever written to a log — errors log only their name.
import { db, withTransaction } from "@/lib/db";
import { env } from "@/lib/env";
import { allowAttempt, clientIp } from "@/lib/request-limit";
import { MAX_BODY_BYTES } from "../scripts/tv2-core.mjs";

export const TV2_HEADERS = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex", "X-Content-Type-Options": "nosniff" };
export const tv2Owner = () => env().PMS_OWNER_ID;
export const tv2Origin = () => env().BOOKING_ORIGIN;

const STATUS: Record<string, number> = {
  INVALID: 400, INVALID_KEY: 400, INVALID_DEVICE: 400, TOO_LARGE: 413, TOO_MANY: 429, STALE: 401, PROOF_FAILED: 401, NOT_FOUND: 404,
  NO_INSTALL_WINDOW: 403, INSTALL_WINDOW_FULL: 403, TOO_MANY_PENDING: 429, ATTESTATION_INVALID: 403, DEVICE_CLOSED: 403, PENDING: 403,
  EXPIRED: 403, BINDING_CHANGED: 409, NO_IDENTIFY_REQUEST: 409, OLD_IDENTITY_INVALID: 403, DEVICE_EXISTS: 409, UNAVAILABLE: 503,
};
export function tv2Json(body: Record<string, unknown>, extra: Record<string, string> = {}) {
  const status = body.ok ? 200 : STATUS[String(body.error)] ?? 400;
  return Response.json(body, { status, headers: { ...TV2_HEADERS, ...extra } });
}
/** The JSON body, at most MAX_BODY_BYTES, or null. */
export async function tv2Body(request: Request): Promise<Record<string, unknown> | null> {
  const len = Number(request.headers.get("content-length") || 0);
  if (len > MAX_BODY_BYTES) return null;
  // read at most MAX_BODY_BYTES BYTES (not characters), also without / with a false Content-Length
  const reader = request.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) { await reader.cancel().catch(() => {}); return null; }
      chunks.push(value);
    }
  } catch { return null; }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text) return null;
  try { const v = JSON.parse(text); return v && typeof v === "object" && !Array.isArray(v) ? v : null; } catch { return null; }
}
export async function tv2Limited(kind: string, request: Request, max: number, windowMs = 3_600_000): Promise<boolean> {
  return !(await allowAttempt(`tv2-${kind}:${clientIp(request)}`, max, windowMs, windowMs));
}
export const tv2Ip = (request: Request) => clientIp(request);
/**
 * Run a step in one transaction; failures are reported by name only. The hotel's TVs share ONE public address, so a
 * limit never counts normal traffic (waiting for an install window, PENDING polls, sessions, reports): only proofs that
 * fail (`counted` errors) count, per address, and only those requests are refused once the limit is reached.
 * ATTESTATION_INVALID is not counted: a TV whose firmware sends a broken chain retries without one at once.
 */
export async function tv2Run(name: string, fn: (c: import("pg").PoolClient) => Promise<Record<string, unknown>>, limit: { request: Request; max: number; counted?: string[] } | null = null): Promise<Response> {
  let res: Record<string, unknown>;
  try { res = await withTransaction(fn); } catch (e) {
    console.error(`TV2 ${name} failed:`, e instanceof Error ? e.name : "error");
    return tv2Json({ ok: false, error: "UNAVAILABLE" });
  }
  const counted = limit?.counted ?? ["PROOF_FAILED", "STALE", "INVALID", "INVALID_KEY", "INVALID_DEVICE", "NOT_FOUND", "OLD_IDENTITY_INVALID"];
  if (limit && !res.ok && counted.includes(String(res.error)) && (await tv2Limited(`${name}-fail`, limit.request, limit.max))) return tv2Json({ ok: false, error: "TOO_MANY" });
  return tv2Json(res);
}
export { db };
