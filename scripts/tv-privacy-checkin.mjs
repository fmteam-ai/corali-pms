// v205 (Phase 0): database side of the TV-privacy rules — the check-in rule (reservations API) and the risk the
// reliability check turns into a high-priority alert. Read-only: nothing here changes a TV, a job or a booking.
import { checkinPrivacyRisk, normalizeCheckinRule, privacyJobVerdict } from "./tv-privacy-verdict-core.mjs";

const job = (r) => (r ? { status: String(r.status), checks: r.checks, readyAt: r.ready_at_ms, staffCheckedAt: r.staff_checked_at_ms, error: r.error_code } : null);

/**
 * The check-in rule for a room: { rule: off|warn|block, risk: null | { code, detail } }.
 * The risk concerns the room's LAST departure only (its privacy job, when that departure created one). A read that
 * fails is never «no risk»: it is reported as risk UNVERIFIABLE (the caller warns or blocks according to the rule).
 */
export async function checkinPrivacy(client, owner, roomId) {
  // (Errors propagate: inside a transaction the caller isolates this read with a SAVEPOINT and treats a failure as
  // risk UNVERIFIABLE — never as «no risk».)
  const r = await client.query(`SELECT tv_privacy_checkin FROM room_readiness_settings WHERE owner_id=$1`, [owner]);
  const rule = normalizeCheckinRule(r.rows[0]?.tv_privacy_checkin ?? "warn");
  if (rule === "off") return { rule, risk: null };
  const tv = await client.query(`SELECT 1 FROM tv_screens WHERE owner_id=$1 AND room_id=$2 AND active=1 LIMIT 1`, [owner, roomId]);
  if (!tv.rowCount) return { rule, risk: null };
  const last = (await client.query(
    `SELECT b.id,j.status,j.checks,j.ready_at_ms,j.staff_checked_at_ms,j.error_code
       FROM bookings b LEFT JOIN tv_privacy_jobs j ON j.owner_id=b.owner_id AND j.booking_id=b.id AND j.room_id=b.room_id
      WHERE b.owner_id=$1 AND b.room_id=$2 AND b.status='checked_out'
      ORDER BY COALESCE(b.checked_out_at,0) DESC, b.id DESC LIMIT 1`,
    [owner, roomId],
  )).rows[0];
  return { rule, risk: last && last.status ? checkinPrivacyRisk({ hasTv: true, lastJob: job(last) }) : null };
}

/**
 * Rooms where a NEW guest is checked in while the previous guest's TV clearing is not proven (and no member of staff
 * has checked that TV): the new guest may be able to see the previous guest's accounts or data. One entry per job;
 * the alert closes when the clearing is proven, staff check it, or the new guest leaves.
 */
export async function privacyRisks(pool, owner, now = Date.now()) {
  const rows = (await pool.query(
    `SELECT j.id,j.room_id,r.code,j.status,j.checks,j.ready_at_ms,j.staff_checked_at_ms,j.error_code,j.checkout_at_ms,
            (SELECT max(n.checked_in_at) FROM bookings n WHERE n.owner_id=j.owner_id AND n.room_id=j.room_id AND n.status='checked_in' AND n.id<>j.booking_id AND COALESCE(n.checked_in_at,0)>j.checkout_at_ms) AS next_in
       FROM tv_privacy_jobs j JOIN rooms r ON r.owner_id=j.owner_id AND r.id=j.room_id
      WHERE j.owner_id=$1 AND j.checkout_at_ms>$2 AND j.staff_checked_at_ms IS NULL
        AND EXISTS (SELECT 1 FROM bookings n WHERE n.owner_id=j.owner_id AND n.room_id=j.room_id AND n.status='checked_in' AND n.id<>j.booking_id AND COALESCE(n.checked_in_at,0)>j.checkout_at_ms)
      ORDER BY j.id DESC LIMIT 50`,
    [owner, now - 30 * 86_400_000],
  )).rows;
  return rows.map((r) => ({ jobId: Number(r.id), roomId: Number(r.room_id), code: String(r.code), nextIn: Number(r.next_in), verdict: privacyJobVerdict(job(r)) }))
    .filter((x) => x.verdict.state !== "done");
}
