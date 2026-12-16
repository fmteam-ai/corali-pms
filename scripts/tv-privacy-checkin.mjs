// v205 (Phase 0): database side of the TV-privacy rules — the check-in rule (reservations API) and the risks the
// reliability check turns into alerts. Read-only: nothing here changes a TV, a job or a booking.
import { checkinPrivacyRisk, normalizeCheckinRule } from "./tv-privacy-verdict-core.mjs";

const job = (r) => (r && r.status ? { status: String(r.status), checks: r.checks, readyAt: r.ready_at_ms, staffCheckedAt: r.staff_checked_at_ms, error: r.error_code } : null);

// The room's LAST check-out (the guest whose data may still be on the TV) with its privacy job, if any. One TV per
// room (tv_screens UNIQUE(owner_id, room_id)). A guest moved INTO the room is covered too: the last departure of the
// room is what matters, whenever the current guest arrived.
// Review 15/12/2026 (HIGH-2): a checked-in guest MOVED OUT of the room (reservation_audit «move», before: this room and
// checked in; after: another room) is a departure of the room too, with the clearing of this room for that booking.
// Full review 16/12/2026 (LOW-2): an unreadable «after» (not a JSON object) counts as leaving the room — on purpose,
// the safe side (a clearing to settle / the room shown occupied); stillRegistered never clears while the guest is in it.
export const MOVE_OUTS = `
  SELECT a.booking_id,a.created_at AS out_at FROM reservation_audit a
   WHERE a.owner_id=$1 AND a.action='move' AND (CASE WHEN a.before_json LIKE '{%}' THEN a.before_json::jsonb->>'status' END)='checked_in'
     AND (CASE WHEN a.before_json LIKE '{%}' THEN a.before_json::jsonb->>'room_id' END)=($2::bigint)::text AND ((CASE WHEN a.after_json LIKE '{%}' THEN a.after_json::jsonb->>'room_id' END)) IS DISTINCT FROM ($2::bigint)::text`;
const LAST_DEPARTURE = `
  SELECT d.booking_id,d.out_at,j.id AS job_id,j.status,j.checks,j.ready_at_ms,j.staff_checked_at_ms,j.error_code
    FROM (SELECT b.id AS booking_id,COALESCE(b.checked_out_at,0) AS out_at FROM bookings b
           WHERE b.owner_id=$1 AND b.room_id=$2 AND b.status='checked_out'
          UNION ALL ${MOVE_OUTS}) d
    LEFT JOIN tv_privacy_jobs j ON j.owner_id=$1 AND j.booking_id=d.booking_id AND j.room_id=$2
   WHERE ($3::bigint IS NULL OR d.booking_id<>$3::bigint)
   ORDER BY d.out_at DESC, d.booking_id DESC LIMIT 1`;

/** The stored check-in rule (off | warn | block); «warn» when none is stored. Errors propagate. */
export async function checkinRule(client, owner) {
  const r = await client.query(`SELECT tv_privacy_checkin FROM room_readiness_settings WHERE owner_id=$1`, [owner]);
  return normalizeCheckinRule(r.rows[0]?.tv_privacy_checkin ?? "warn");
}

/**
 * The check-in rule for a room: { rule, risk } with risk null | { kind: unproven | not_protected, code, detail }.
 * `guestBookingId`: the booking arriving (its own earlier departures from the room are not «a previous guest»).
 * (Errors propagate: inside a transaction the caller isolates this read with a SAVEPOINT; a failure is never «no
 * risk» — the caller applies the stored rule to an UNVERIFIABLE risk.)
 */
export async function checkinPrivacy(client, owner, roomId, guestBookingId = null) {
  const rule = await checkinRule(client, owner);
  if (rule === "off") return { rule, risk: null };
  const tv = (await client.query(`SELECT privacy_clear FROM tv_screens WHERE owner_id=$1 AND room_id=$2 AND active=1`, [owner, roomId])).rows[0];
  if (!tv) return { rule, risk: null };
  // (6th review 15/12/2026, MED-1: the arriving guest's own earlier stay in this room is theirs — the departure
  //  before it is judged; a guest moved back into a room they just left is not warned about their own data)
  const last = (await client.query(LAST_DEPARTURE, [owner, roomId, guestBookingId == null ? null : Number(guestBookingId)])).rows[0];
  return { rule, risk: checkinPrivacyRisk({ hasTv: true, protectedRoom: Number(tv.privacy_clear) === 1, lastDeparture: Boolean(last), lastJob: job(last) }) };
}

/**
 * Rooms with a guest checked in now whose TV may still hold the PREVIOUS guest's data — judged on the room's last
 * departure only (an older failed clearing that a later one superseded is not a risk). kind «unproven»: a clearing
 * that failed / is unproven / never started (one high-priority alert per job, keyed by the job, or by the departure
 * when no job exists); kind «not_protected»: the TV has no check-out clearing at all (one grouped warning). Staff
 * settle a finished failure by checking the TV by hand («Ελέγχθηκε»).
 */
export async function privacyRisks(pool, owner) {
  const rooms = (await pool.query(
    `SELECT DISTINCT n.room_id,r.code,s.privacy_clear,max(n.checked_in_at) OVER (PARTITION BY n.room_id) AS next_in,
            CASE WHEN count(*) OVER (PARTITION BY n.room_id)=1 THEN max(n.id) OVER (PARTITION BY n.room_id) END AS guest_id
       FROM bookings n JOIN rooms r ON r.owner_id=n.owner_id AND r.id=n.room_id
       JOIN tv_screens s ON s.owner_id=n.owner_id AND s.room_id=n.room_id AND s.active=1
      WHERE n.owner_id=$1 AND n.status='checked_in' AND n.room_id IS NOT NULL
      ORDER BY n.room_id`,
    [owner],
  )).rows;
  const out = [];
  for (const r of rooms) {
    // (6th review: the guest in the room now — back after a move — is not alerted about their own earlier stay)
    const last = (await pool.query(LAST_DEPARTURE, [owner, r.room_id, r.guest_id == null ? null : Number(r.guest_id)])).rows[0];
    const risk = checkinPrivacyRisk({ hasTv: true, protectedRoom: Number(r.privacy_clear) === 1, lastDeparture: Boolean(last), lastJob: job(last) });
    if (risk) out.push({ roomId: Number(r.room_id), roomCode: String(r.code), nextIn: r.next_in == null ? null : Number(r.next_in), jobId: last?.job_id == null ? null : Number(last.job_id), bookingId: Number(last.booking_id), ...risk });
  }
  return out;
}
