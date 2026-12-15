// v206: the SQL of the home-page action list, run through a `query(sql, values)` function so it is tested on the real
// schema (tests/action-center.test.ts). Each query is independent: one that fails leaves its area empty and is named in
// `failed`, never hides the others.
import { ROOM_READY_SQL } from "./room-ready-core.mjs";
import { MOVE_OUTS } from "./tv-privacy-checkin.mjs";

const today = `((now() AT TIME ZONE 'Europe/Athens')::date)::text`;
const RECENT_MS = 3 * 24 * 3600_000;
// A clearing still waiting to start after this long has no executor that can run it (e.g. a TV on Corali TV ≤ 1.20).
const NOT_STARTED_MS = 30 * 60_000;

/** @returns {Promise<{input: import("./action-center-core.mjs").ActionInput, failed: string[]}>} */
export async function loadActionRows(query, ownerId, now = Date.now()) {
  const failed = [];
  const q = async (area, sql, values, map) => {
    try { return (await query(sql, values)).rows.map(map); } catch (e) { console.error("action center query failed", area, e?.message ?? e); failed.push(area); return []; }
  };
  const s = (v) => (v === null || v === undefined ? "" : String(v));
  const [arrivalsNotReady, arrivalsNoRoom, overdueDepartures, privacyPending, uncovered, unlocked, clearingOff, identity, tvOffline, defects] = await Promise.all([
    q("arrivals", `SELECT b.id,r.code,b.guest_name FROM bookings b JOIN rooms r ON r.owner_id=b.owner_id AND r.id=b.room_id
        WHERE b.owner_id=$1 AND b.status='confirmed' AND b.check_in=${today} AND NOT ${ROOM_READY_SQL} ORDER BY r.code`, [ownerId],
      (r) => ({ bookingId: Number(r.id), room: s(r.code), guest: s(r.guest_name) || null })),
    q("arrivals", `SELECT id,COALESCE(reference,id::text) AS ref,guest_name FROM bookings WHERE owner_id=$1 AND status='confirmed' AND check_in=${today} AND room_id IS NULL ORDER BY id`, [ownerId],
      (r) => ({ bookingId: Number(r.id), ref: s(r.ref), guest: s(r.guest_name) || null })),
    q("departures", `SELECT b.id,r.code,COALESCE(b.reference,b.id::text) AS ref FROM bookings b LEFT JOIN rooms r ON r.owner_id=b.owner_id AND r.id=b.room_id
        WHERE b.owner_id=$1 AND b.status='checked_in' AND b.check_out<${today} ORDER BY b.check_out,b.id LIMIT 30`, [ownerId],
      (r) => ({ bookingId: Number(r.id), room: r.code === null ? null : s(r.code), ref: s(r.ref) })),
    q("tv_privacy", `SELECT j.id,r.code,COALESCE(b.reference,b.id::text) AS ref,j.status FROM tv_privacy_jobs j JOIN rooms r ON r.owner_id=j.owner_id AND r.id=j.room_id
        LEFT JOIN bookings b ON b.owner_id=j.owner_id AND b.id=j.booking_id
        WHERE j.owner_id=$1 AND (j.status IN ('NEEDS_STAFF','RETRY_PENDING','FAILED','PARTIAL','UNVERIFIED','BLOCKED_SECURITY','BLOCKED_NEW_GUEST')
               OR (j.status IN ('QUEUED','RUNNING') AND j.created_at_ms<$3))
          AND j.staff_checked_at_ms IS NULL AND j.created_at_ms>$2 ORDER BY j.id DESC LIMIT 30`, [ownerId, now - 7 * 24 * 3600_000, now - NOT_STARTED_MS],
      (r) => ({ jobId: Number(r.id), room: s(r.code), ref: s(r.ref), status: s(r.status) })),
    // The last departure of an active TV room, recent, with no clearing record at all (clearing off, or switched on later).
    // (9th review LOW-1: a guest MOVED OUT of the room is a departure too — as in the privacy panel and the check-in rule)
    q("tv_uncovered", `SELECT d.id,r.code,COALESCE(d.reference,d.id::text) AS ref FROM tv_screens s JOIN rooms r ON r.id=s.room_id AND r.owner_id=s.owner_id
        JOIN LATERAL (SELECT x.id,b.reference,x.checked_out_at FROM (
                         SELECT b.id,COALESCE(b.checked_out_at,0) AS checked_out_at FROM bookings b WHERE b.owner_id=s.owner_id AND b.room_id=s.room_id AND b.status='checked_out'
                         UNION ALL ${MOVE_OUTS.replaceAll("$1", "s.owner_id").replaceAll("($2::bigint)", "s.room_id")}
                       ) x(id,checked_out_at) JOIN bookings b ON b.owner_id=s.owner_id AND b.id=x.id
                       ORDER BY x.checked_out_at DESC,x.id DESC LIMIT 1) d ON true
        WHERE s.owner_id=$1 AND s.active=1 AND r.active=1 AND COALESCE(d.checked_out_at,0)>$2
          AND NOT EXISTS (SELECT 1 FROM tv_privacy_jobs j WHERE j.owner_id=s.owner_id AND j.booking_id=d.id AND j.room_id=s.room_id) ORDER BY r.code`, [ownerId, now - RECENT_MS],
      (r) => ({ bookingId: Number(r.id), room: s(r.code), ref: s(r.ref) })),
    q("tv_lock", `SELECT r.code,EXISTS(SELECT 1 FROM bookings b WHERE b.owner_id=s.owner_id AND b.room_id=s.room_id AND b.status='checked_in') occupied,
          (SELECT min(c.not_before) FROM tv_screen_commands c WHERE c.owner_id=s.owner_id AND c.room_id=s.room_id AND c.source='relock' AND c.status='PENDING') relock_at
        FROM tv_screens s JOIN rooms r ON r.id=s.room_id AND r.owner_id=s.owner_id
        WHERE s.owner_id=$1 AND s.active=1 AND r.active=1 AND s.menu_lock_state IN ('UNLOCKED','PARTIAL') ORDER BY r.code`, [ownerId],
      (r) => ({ room: s(r.code), occupied: r.occupied === true, relockAt: r.relock_at === null || r.relock_at === undefined ? null : Number(r.relock_at) })),
    // Rooms whose TV is enrolled (Corali TV ≥ 1.21, verified) but check-out clearing is off or still on the gateway.
    q("tv_clearing", `SELECT r.code FROM tv_screens s JOIN rooms r ON r.id=s.room_id AND r.owner_id=s.owner_id
        WHERE s.owner_id=$1 AND s.active=1 AND r.active=1 AND s.install_id IS NOT NULL AND (COALESCE(s.privacy_clear,0)<>1 OR COALESCE(s.privacy_executor,'gateway')<>'tv_agent') ORDER BY r.code`, [ownerId],
      (r) => ({ room: s(r.code) })),
    q("tv_identity", `SELECT r.code,CASE WHEN s.identity_mismatch_at IS NOT NULL AND s.identity_mismatch_code<>'ENROLLMENT_NEEDS_APPROVAL' THEN 'mismatch'
            WHEN s.identity_mismatch_code='ENROLLMENT_NEEDS_APPROVAL'
              OR EXISTS(SELECT 1 FROM tv_installations i WHERE i.owner_id=s.owner_id AND ((i.tv_screen_id=s.id AND i.status='PENDING') OR (i.requested_screen_id=s.id AND i.status_code='MOVE_REQUESTED'))) THEN 'pending'
            WHEN s.install_id IS NOT NULL AND COALESCE(s.privacy_clear,0)=1 AND (s.privacy_baseline_binding IS NULL OR s.privacy_baseline_binding<>s.binding_version) THEN 'baseline'
            WHEN s.install_id IS NULL AND COALESCE(s.privacy_clear,0)=1 AND COALESCE(s.privacy_executor,'gateway')='tv_agent' THEN 'legacy' END AS kind
        FROM tv_screens s JOIN rooms r ON r.id=s.room_id AND r.owner_id=s.owner_id WHERE s.owner_id=$1 AND s.active=1 AND r.active=1 ORDER BY r.code`, [ownerId],
      (r) => ({ room: s(r.code), kind: s(r.kind) })),
    // Every active TV's last contact (Corali TV heartbeat, or the room page for a browser TV) and whether its last
    // report said the screen was on: the core decides what counts as «disconnected» (a TV in standby is not).
    q("tv_contact", `SELECT r.code,s.app_version,s.power_method,COALESCE(s.screen_seen_at,s.last_seen_at) AS seen_at,s.screen_interactive,s.created_at,
          EXISTS(SELECT 1 FROM bookings b WHERE b.owner_id=s.owner_id AND b.room_id=s.room_id AND b.status='checked_in') AS occupied,
          EXISTS(SELECT 1 FROM room_ir i WHERE i.owner_id=s.owner_id AND i.room_id=s.room_id AND i.hub_id<>'' AND i.tv_remote_id<>'') AS ir
        FROM tv_screens s JOIN rooms r ON r.id=s.room_id AND r.owner_id=s.owner_id WHERE s.owner_id=$1 AND s.active=1 AND r.active=1 ORDER BY r.code`, [ownerId],
      (r) => ({ room: s(r.code), seenAt: r.seen_at === null || r.seen_at === undefined ? null : Number(r.seen_at), screenOn: r.screen_interactive === null || r.screen_interactive === undefined ? null : Number(r.screen_interactive) === 1,
        occupied: r.occupied === true, createdAt: Number(r.created_at ?? 0), app: r.app_version !== null && r.app_version !== undefined, ir: r.ir === true, power: r.power_method === null || r.power_method === undefined ? null : s(r.power_method) })),
    q("defects", `SELECT n.id,r.code,n.severity FROM maintenance_notices n JOIN rooms r ON r.owner_id=n.owner_id AND r.id=n.room_id
        WHERE n.owner_id=$1 AND n.status='open' ORDER BY n.reported_at DESC LIMIT 30`, [ownerId],
      (r) => ({ id: Number(r.id), room: s(r.code), severity: s(r.severity) })),
  ]);
  // Lists read with LIMIT 30: when full, an item may drop out without being resolved — never «resolved» then.
  const capped = [[overdueDepartures, "dep-overdue"], [privacyPending, "tv-privacy"], [defects, "defect"]].filter(([l]) => l.length >= 30).map(([, k]) => k);
  return { capped, input: { arrivalsNotReady, arrivalsNoRoom, overdueDepartures, privacyPending, uncovered, unlocked, clearingOff, identity: identity.filter((i) => i.kind), tvContact: tvOffline, defects }, failed: [...new Set(failed)] };
}
