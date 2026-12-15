/**
 * A guest leaves a room: at check-out, and (owner 15/12/2026) when a CHECKED-IN guest is moved to another room.
 * The room becomes dirty (unless out of order), the guest's «Do not disturb» is cleared, and a departure clean is
 * opened for the default housekeeper of the room, bound to the booking it follows (v194 turnover evidence). An open
 * task already in the room becomes this departure's clean. Runs inside the caller's transaction.
 */
export async function vacateRoom(client, ownerId, roomId, bookingId, now) {
  await client.query(`UPDATE rooms SET operational_status='dirty' WHERE owner_id=$1 AND id=$2 AND operational_status<>'out_of_order'`, [ownerId, roomId]);
  await client.query(`UPDATE tv_screens SET dnd_since=NULL WHERE owner_id=$1 AND room_id=$2`, [ownerId, roomId]);
  await client.query(`INSERT INTO housekeeping_tasks(owner_id,room_id,task_type,status,assigned_to,due_at,checklist_json,inspection_status,booking_id)
    SELECT $1,$2,'departure_clean','todo',(SELECT staff_user_id::text FROM housekeeping_staff_room_defaults WHERE owner_id=$1 AND room_id=$2 ORDER BY staff_user_id LIMIT 1),$3,'{}','pending',$4
     WHERE NOT EXISTS (SELECT 1 FROM housekeeping_tasks WHERE owner_id=$1 AND room_id=$2 AND status IN ('todo','in_progress','cleaned') AND task_type<>'maintenance')`, [ownerId, roomId, now, bookingId]);
  // (review LOW-3: a maintenance job in the room is neither the departure clean nor bound to the stay)
  await client.query(`UPDATE housekeeping_tasks SET booking_id=$3 WHERE owner_id=$1 AND room_id=$2 AND status IN ('todo','in_progress','cleaned') AND task_type<>'maintenance' AND booking_id IS NULL`, [ownerId, roomId, bookingId]);
}
/** True when this change takes a checked-in guest out of a room (the old room must then be cleaned). */
export const leavesRoom = (action, beforeStatus, beforeRoomId, afterRoomId) =>
  action === "move" && beforeStatus === "checked_in" && Number(beforeRoomId) > 0 && Number(afterRoomId) > 0 && Number(afterRoomId) !== Number(beforeRoomId);
/** Another booking than `bookingId` checked in to this room now (then the room is not «left»: nothing there is touched). */
export async function otherGuestIn(client, ownerId, roomId, bookingId) {
  const r = await client.query(`SELECT 1 FROM bookings WHERE owner_id=$1 AND room_id=$2 AND status='checked_in' AND id<>$3 LIMIT 1`, [ownerId, roomId, bookingId]);
  return Boolean(r.rowCount);
}

// Fields of a clearing job that describe one run — reset when the same (booking, room) clearing is queued again.
const FRESH_JOB = `status='QUEUED',attempt_count=0,claim_hash=NULL,lease_until_ms=NULL,package_results='[]'::jsonb,error_code='',
  started_at_ms=NULL,finished_at_ms=NULL,staff_checked_at_ms=NULL,staff_checked_by=NULL,added_packages='[]'::jsonb,checks='{}'::jsonb,
  next_retry_ms=NULL,ready_at_ms=NULL,install_id=NULL,binding_version=NULL,authorized_at_ms=NULL`;

/**
 * Review 15/12/2026 (HIGH-2): a checked-in guest moved out of a room leaves their data on that room's TV, as a check-out
 * does — the same clearing job the check-out trigger creates (protected TV only), for the room LEFT. A guest who had
 * left this room before (moved back and out again) gets that clearing queued afresh. A job running right now is left alone.
 */
export async function enqueueMoveOutClearing(client, ownerId, bookingId, roomId, now) {
  await client.query(
    `INSERT INTO tv_privacy_jobs(owner_id,booking_id,room_id,tv_screen_id,checkout_at_ms,created_at_ms,executor)
     SELECT $1,$2,$3,s.id,$4,$4,COALESCE(s.privacy_executor,'gateway') FROM tv_screens s
      WHERE s.owner_id=$1 AND s.room_id=$3 AND s.active=1 AND s.privacy_clear=1
     ON CONFLICT (owner_id,booking_id,room_id) DO UPDATE SET ${FRESH_JOB},checkout_at_ms=EXCLUDED.checkout_at_ms,
        created_at_ms=EXCLUDED.created_at_ms,tv_screen_id=EXCLUDED.tv_screen_id,executor=EXCLUDED.executor
      WHERE tv_privacy_jobs.status<>'RUNNING'`,
    [ownerId, bookingId, roomId, now],
  );
}

/**
 * A guest who left a room by a move and came back: at the real check-out the trigger finds the earlier (move-out)
 * clearing of this (booking, room) and adds nothing — queue it again for this check-out. `since` = the start of the
 * check-out transaction: a job the trigger created just now is newer and untouched.
 */
export async function requeueEarlierClearing(client, ownerId, bookingId, roomId, now, since) {
  await client.query(
    `UPDATE tv_privacy_jobs SET ${FRESH_JOB},checkout_at_ms=$4,created_at_ms=$4
      WHERE owner_id=$1 AND booking_id=$2 AND room_id=$3 AND created_at_ms<$5 AND status<>'RUNNING'`,
    [ownerId, bookingId, roomId, now, since],
  );
}
