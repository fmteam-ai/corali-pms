// v207.7: hotel messages scheduled for later (PMS → Μηνύματα προς πελάτες). Every minute the cron checks for one whose
// time has come and, only then, asks the PMS to send them (phones + room TVs live in the PMS), signed with the
// document key like the alert push. The PMS claims each message once, so a retry never sends it twice.
import { createHash } from "node:crypto";

export const DELIVER_PATH = "/api/pms/announcements/deliver";

export function deliverSignature(secret, ts, body) {
  return createHash("sha256").update(`corali-announce-deliver:${secret}:${ts}:${body}`).digest("hex");
}

/**
 * Returns null when nothing is due (no request), else the PMS answer { delivered, skipped, failed }. A short timeout:
 * the PMS claims and sends on its own, so a slow answer never holds up the cron's next steps (alert delivery).
 */
export async function runScheduledAnnouncements({ pool, owner, secret, origin, fetchImpl = fetch, now = Date.now() }) {
  const due = (await pool.query(`SELECT 1 FROM guest_announcements WHERE owner_id=$1 AND deliver_pending=1 AND deleted_at IS NULL AND starts_at<=$2 LIMIT 1`, [owner, now])).rowCount;
  if (!due) return null;
  if (!origin) throw Error("PMS_ORIGIN_NOT_SET");
  if (!secret) throw Error("PMS_DOCUMENT_KEY_NOT_SET");
  const body = "{}", ts = String(Date.now());
  const r = await fetchImpl(`${String(origin).replace(/\/$/, "")}${DELIVER_PATH}`, { method: "POST", headers: { "Content-Type": "application/json", "x-corali-ts": ts, "x-corali-sig": deliverSignature(secret, ts, body) }, body, signal: AbortSignal.timeout(30_000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Error(`DELIVER_HTTP_${r.status}${j.error ? ` ${j.error}` : ""}`);
  return { delivered: Number(j.delivered ?? 0), skipped: Number(j.skipped ?? 0), failed: Number(j.failed ?? 0) };
}
