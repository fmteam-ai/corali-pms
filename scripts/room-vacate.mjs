/**
 * A guest leaves a room: at check-out, and (owner 15/12/2026) when a CHECKED-IN guest is moved to another room.
 * The room becomes dirty (unless out of order), the guest's «Do not disturb» is cleared, and a departure clean is
 * opened for the default housekeeper of the room, bound to the booking it follows (v194 turnover evidence). An open
 * task already in the room becomes this departure's clean. Runs inside the caller's transaction.
 */
/**
 * 3rd review 17/12/2026: a guest's «Do not disturb» belongs to the booking that switched it on (tv_screens.dnd_booking_id).
 * When a guest leaves a room, checks in or is moved into it, the room's DND is cleared unless it is ANOTHER guest's who is
 * still in house in that room (checked in; leaving after today, or today before the hotel's check-out time — the
 * same rule as the TV screen, lib/tv-core currentStay) — so a late check-out never leaves its DND to the next guest, a
 * new arrival before check-out time never wipes the departing guest's, and a guest past their check-out (a forgotten
 * check-out) never pins their DND on the next guest. A DND from before the column (no owner) is cleared.
 */
// (6th review NIT 1: one clock reading for the date and the time — never «yesterday» with «00:00»)
const hotelDay = (at) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Athens", year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
const hotelClock = (at) => new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Athens", hour: "2-digit", minute: "2-digit", hour12: false }).format(at);
async function checkOutTime(client, ownerId) {
  const r = await client.query(`SELECT settings_json FROM tv_settings WHERE owner_id=$1`, [ownerId]);
  let t = null;
  try { t = r.rows[0] ? JSON.parse(String(r.rows[0].settings_json))?.checkOutTime : null; } catch { t = null; }
  return typeof t === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(t) ? t : "11:00"; // as normalizeTvSettings
}
export async function releaseRoomDnd(client, ownerId, roomId, bookingId) {
  const at = new Date(), today = hotelDay(at), stillIn = hotelClock(at) < await checkOutTime(client, ownerId);
  await client.query(`UPDATE tv_screens s SET dnd_since=NULL,dnd_booking_id=NULL WHERE s.owner_id=$1 AND s.room_id=$2
     AND NOT (s.dnd_since IS NOT NULL AND s.dnd_booking_id IS NOT NULL AND s.dnd_booking_id<>$3
       AND EXISTS (SELECT 1 FROM bookings o WHERE o.owner_id=$1 AND o.id=s.dnd_booking_id AND o.room_id=$2 AND o.status='checked_in' AND o.check_in<=$4
         AND (o.check_out>$4 OR (o.check_out=$4 AND $5::boolean))))`, [ownerId, roomId, bookingId, today, stillIn]);
}
/**
 * 7th review 17/12/2026 (LOW 3): «in house» is decided again whenever DND is read — a DND whose guest is no longer in
 * house (past their check-out time, not yet checked out) while ANOTHER guest is in house in that room (the guest the TV
 * now shows) is cleared, so the next guest never sees, nor housekeeping skips the room for, a DND they did not switch
 * on. Alone in the room, a departing guest keeps theirs until reception checks them out (they may still be there).
 * All rooms of the hotel, or one room; `at`: the caller's clock reading (one for the date and the time).
 */
export async function settleRoomDnd(client, ownerId, roomId = null, at = new Date()) {
  const today = hotelDay(at), stillIn = hotelClock(at) < await checkOutTime(client, ownerId);
  const inHouse = (b) => `${b}.owner_id=$1 AND ${b}.room_id=s.room_id AND ${b}.status='checked_in' AND ${b}.check_in<=$2
       AND (${b}.check_out>$2 OR (${b}.check_out=$2 AND $3::boolean))`;
  await client.query(`UPDATE tv_screens s SET dnd_since=NULL,dnd_booking_id=NULL WHERE s.owner_id=$1 AND ($4::bigint IS NULL OR s.room_id=$4)
     AND s.dnd_since IS NOT NULL AND s.dnd_booking_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM bookings o WHERE ${inHouse("o")} AND o.id=s.dnd_booking_id)
     AND EXISTS (SELECT 1 FROM bookings g WHERE ${inHouse("g")} AND g.id<>s.dnd_booking_id)`, [ownerId, today, stillIn, roomId]);
}
/**
 * 4th review 17/12/2026 (MEDIUM): a guest moved out of a room another guest is still checked in to takes their own
 * «Do not disturb» with them — only theirs is cleared there; the other guest's stays.
 */
export async function releaseOwnDnd(client, ownerId, roomId, bookingId) {
  await client.query(`UPDATE tv_screens SET dnd_since=NULL,dnd_booking_id=NULL WHERE owner_id=$1 AND room_id=$2 AND dnd_booking_id=$3`, [ownerId, roomId, bookingId]);
}

export async function vacateRoom(client, ownerId, roomId, bookingId, now) {
  await client.query(`UPDATE rooms SET operational_status='dirty' WHERE owner_id=$1 AND id=$2 AND operational_status<>'out_of_order'`, [ownerId, roomId]);
  await releaseRoomDnd(client, ownerId, roomId, bookingId);
  // 9th review 15/12/2026 (MED-1): TV messages sent to the room for the guest who is leaving (a welcome with their
  // name, reception notes «until check-out» that run to the BOOKING's check-out) — not yet seen, they are expired now,
  // so the next guest's TV never shows them (after a move the old expiry could be days away).
  // 10th/11th review: only that guest's — not a notice sent to ALL rooms (the hotel's, e.g. «pool closed today», kept
  // for the arriving guest; a note to chosen rooms, e.g. a family's two rooms, IS theirs), sent during their stay in
  // this room (from their arrival here: check-in, the move INTO the room, or — booking still in this room, a check-out —
  // the room assignment), and never while another guest is checked in to the room (a forgotten check-out corrected).
  // 12th–15th review: the journey's welcome carries its booking — this guest's is expired whatever its time (cron host,
  // app server and DB clocks may disagree by seconds) and even with another guest wrongly checked in to the room (it is
  // certainly theirs). Other messages (no booking) keep the stay window and the guards above; the window ends at this
  // move's «now» (one sent after it, e.g. to the next guest, is not theirs), except a welcome written by the worker before
  // booking_id existed (no sender, no booking): bounded by the DB clock (13th review). Messages from before to_all
  // existed (NULL) keep the old rule: to more than one room = the hotel's.
  await client.query(`UPDATE tv_message_rooms t SET expires_at=$3 FROM tv_messages m, bookings b
     WHERE m.id=t.message_id AND t.owner_id=$1 AND t.room_id=$2 AND t.seen_at IS NULL AND t.expires_at>$3
       AND b.owner_id=$1 AND b.id=$4
       AND (m.booking_id=$4 OR (m.booking_id IS NULL
         AND (m.created_at<=$3 OR (m.created_by IS NULL AND m.created_at<=(extract(epoch from clock_timestamp())*1000)::bigint))
         AND m.created_at>=GREATEST(COALESCE(b.checked_in_at,0),COALESCE((SELECT max(a.created_at) FROM reservation_audit a WHERE a.owner_id=$1 AND a.booking_id=$4
             AND a.action='move' AND (CASE WHEN a.after_json LIKE '{%}' THEN a.after_json::jsonb->>'room_id' END)=($2::bigint)::text AND a.created_at<=$3),0),
             CASE WHEN b.room_id=$2 THEN COALESCE(b.room_assigned_at,0) ELSE 0 END)
         AND COALESCE(m.to_all,CASE WHEN (SELECT count(*) FROM tv_message_rooms t2 WHERE t2.message_id=t.message_id)>1 THEN 1 ELSE 0 END)=0
         AND NOT EXISTS (SELECT 1 FROM bookings o WHERE o.owner_id=$1 AND o.room_id=$2 AND o.status='checked_in' AND o.id<>$4)))`, [ownerId, roomId, now, bookingId]);
  await rearmGuestWelcome(client, ownerId, bookingId, now);
  await client.query(`INSERT INTO housekeeping_tasks(owner_id,room_id,task_type,status,assigned_to,due_at,checklist_json,inspection_status,booking_id)
    SELECT $1,$2,'departure_clean','todo',(SELECT staff_user_id::text FROM housekeeping_staff_room_defaults WHERE owner_id=$1 AND room_id=$2 ORDER BY staff_user_id LIMIT 1),$3,'{}','pending',$4
     WHERE NOT EXISTS (SELECT 1 FROM housekeeping_tasks WHERE owner_id=$1 AND room_id=$2 AND status IN ('todo','in_progress','cleaned') AND task_type<>'maintenance')`, [ownerId, roomId, now, bookingId]);
  // (review LOW-3: a maintenance job in the room is neither the departure clean nor bound to the stay)
  await client.query(`UPDATE housekeeping_tasks SET booking_id=$3 WHERE owner_id=$1 AND room_id=$2 AND status IN ('todo','in_progress','cleaned') AND task_type<>'maintenance' AND booking_id IS NULL`, [ownerId, roomId, bookingId]);
}
/**
 * 16th review: the guest's own journey welcome (by booking) in a room they leave, unseen — expired even when the room is
 * not «left» (another guest wrongly checked in there: its tasks, «Do not disturb» and TV stay as they are, but «Welcome,
 * <name>» is certainly this guest's). vacateRoom does the same as part of its expiry.
 */
export async function expireGuestWelcome(client, ownerId, roomId, bookingId, now) {
  await client.query(`UPDATE tv_message_rooms t SET expires_at=$3 FROM tv_messages m
     WHERE m.id=t.message_id AND m.owner_id=$1 AND m.booking_id=$4 AND t.owner_id=$1 AND t.room_id=$2 AND t.seen_at IS NULL AND t.expires_at>$3`, [ownerId, roomId, now, bookingId]);
  await rearmGuestWelcome(client, ownerId, bookingId, now);
}
/**
 * 23rd review: the move itself — in its own transaction, no clocks compared — tells the journey to send the welcome
 * again (to the room the guest is in now) when it was not seen yet: its message is forgotten and the alert re-armed.
 * A copy that expired by itself (36 h, the TV never turned on) or by «Επανάληψη» is therefore never taken for a move.
 */
export async function rearmGuestWelcome(client, ownerId, bookingId, now = Date.now()) {
  await client.query(
    // 24th review: CASE guards the jsonb cast (SQL does not promise AND short-circuits); next_check_at=0 so the next
    // run sends it to the new room at once instead of waiting for the old schedule (up to an hour)
    // (at check-out too: harmless — a checked-out stay is no longer run — the journey page then shows no message id)
    // (27th review: updated_at moves on — the row's version — so a run that read it before the move saves nothing over
    // it; a welcome staff confirmed by hand stays confirmed)
    `UPDATE journey_actions a SET result_json=((a.result_json::jsonb - 'messageId' - 'sentAt' - 'wokeAt')::text),alerted_at=NULL,next_check_at=0,updated_at=GREATEST(a.updated_at+1,$3)
      WHERE a.owner_id=$1 AND a.booking_id=$2 AND a.step='tv_welcome' AND a.status<>'succeeded'
        AND (CASE WHEN a.result_json LIKE '{%}' THEN (a.result_json::jsonb ? 'messageId') ELSE false END)
        AND NOT EXISTS (SELECT 1 FROM tv_message_rooms t WHERE t.owner_id=$1 AND t.seen_at IS NOT NULL
                         AND t.message_id::text=(CASE WHEN a.result_json LIKE '{%}' THEN a.result_json::jsonb->>'messageId' END))`,
    [ownerId, bookingId, now],
  );
  // 26th review LOW-2: a welcome not sent yet (the old room had no TV: «skipped» for an hour) is checked at once too
  await client.query(`UPDATE journey_actions SET next_check_at=0,updated_at=GREATEST(updated_at+1,$3) WHERE owner_id=$1 AND booking_id=$2 AND step='tv_welcome' AND status<>'succeeded'`, [ownerId, bookingId, now]); // (28th review LOW-1: every move moves the version on)
}
/** True when this change takes a checked-in guest out of a room (the old room must then be cleaned). */
export const leavesRoom = (action, beforeStatus, beforeRoomId, afterRoomId) =>
  // (2nd review M3: a move to «no room» leaves the old room too)
  action === "move" && beforeStatus === "checked_in" && Number(beforeRoomId) > 0 && Number(afterRoomId || 0) !== Number(beforeRoomId);
/** Another booking than `bookingId` checked in to this room now (then the room is not «left»: nothing there is touched). */
export async function otherGuestIn(client, ownerId, roomId, bookingId) {
  const r = await client.query(`SELECT 1 FROM bookings WHERE owner_id=$1 AND room_id=$2 AND status='checked_in' AND id<>$3 LIMIT 1`, [ownerId, roomId, bookingId]);
  return r.rows.length > 0;
}

/**
 * 30th review MED-2: a checked-in guest given another room by an OTA modification or by their own change of stay leaves
 * the old room exactly as a move by staff does (reservations route): cleaned, «Do not disturb» cleared, their TV data
 * cleared and their welcome sent again to the new room — or, another guest checked in there, only their own welcome
 * there expired. Inside the caller's transaction (booking row locked). True when the room was left.
 * 31st review NIT-A: a safeguard — today neither path can change the room of a checked-in guest (the OTA sync keeps
 * their room; guest self-service allows changes only before arrival). Opening either to checked-in guests also needs
 * what the staff route does: the left room's advisory lock (ascending ids with the new room), a «move» audit row
 * before this call (vacateRoom's stay window reads it), the TV-privacy check-in rule and power sync for both rooms.
 */
export async function leaveRoomByMove(client, ownerId, bookingId, beforeStatus, beforeRoomId, afterRoomId, now) {
  if (!leavesRoom("move", beforeStatus, beforeRoomId, afterRoomId)) return false;
  // 3rd review 17/12/2026: the guest arrives in the new room without a previous guest's «Do not disturb»
  if (Number(afterRoomId) > 0) await releaseRoomDnd(client, ownerId, Number(afterRoomId), bookingId);
  const roomId = Number(beforeRoomId);
  if (await otherGuestIn(client, ownerId, roomId, bookingId)) { await releaseOwnDnd(client, ownerId, roomId, bookingId); await expireGuestWelcome(client, ownerId, roomId, bookingId, now); return false; }
  await vacateRoom(client, ownerId, roomId, bookingId, now);
  await enqueueMoveOutClearing(client, ownerId, bookingId, roomId, now);
  return true;
}

// Fields of a clearing job that describe one run — reset when the same (booking, room) clearing is queued again.
const FRESH_JOB = `status='QUEUED',attempt_count=0,claim_hash=NULL,lease_until_ms=NULL,package_results='[]'::jsonb,error_code='',
  started_at_ms=NULL,finished_at_ms=NULL,staff_checked_at_ms=NULL,staff_checked_by=NULL,added_packages='[]'::jsonb,checks='{}'::jsonb,
  next_retry_ms=NULL,ready_at_ms=NULL,install_id=NULL,binding_version=NULL,authorized_at_ms=NULL`;

/**
 * Review 15/12/2026 (HIGH-2): a checked-in guest moved out of a room leaves their data on that room's TV, as a check-out
 * does — the same clearing job the check-out trigger creates (protected TV only), for the room LEFT. A guest who had
 * left this room before (moved back and out again) gets that clearing queued afresh — a run in progress included
 * (2nd review L1: its lease is dropped, so its report of the older state is refused and the TV clears again).
 */
export async function enqueueMoveOutClearing(client, ownerId, bookingId, roomId, now) {
  const r = await client.query(
    `INSERT INTO tv_privacy_jobs(owner_id,booking_id,room_id,tv_screen_id,checkout_at_ms,created_at_ms,executor)
     SELECT $1,$2,$3,s.id,$4,$4,COALESCE(s.privacy_executor,'gateway') FROM tv_screens s
      WHERE s.owner_id=$1 AND s.room_id=$3 AND s.active=1 AND s.privacy_clear=1
     ON CONFLICT (owner_id,booking_id,room_id) DO UPDATE SET ${FRESH_JOB},checkout_at_ms=EXCLUDED.checkout_at_ms,
        created_at_ms=EXCLUDED.created_at_ms,tv_screen_id=EXCLUDED.tv_screen_id,executor=EXCLUDED.executor
     RETURNING id`,
    [ownerId, bookingId, roomId, now],
  );
  await dropRuns(client, ownerId, r.rows);
  if (!r.rows.length) await dropStale(client, ownerId, bookingId, roomId, now + 1);
}

/**
 * A guest who left a room by a move and came back: at the real check-out the trigger finds the earlier (move-out)
 * clearing of this (booking, room) and adds nothing — queue it again for this check-out, on the room's protected TV
 * now and its executor (2nd review M1: a staff-settled or replaced-TV job is never left QUEUED with nobody to run it).
 * `since` = the start of the check-out transaction: a job the trigger created just now is newer and untouched.
 */
export async function requeueEarlierClearing(client, ownerId, bookingId, roomId, now, since) {
  const r = await client.query(
    `UPDATE tv_privacy_jobs j SET ${FRESH_JOB},checkout_at_ms=$4,created_at_ms=$4,tv_screen_id=s.id,executor=COALESCE(s.privacy_executor,'gateway')
       FROM tv_screens s
      WHERE j.owner_id=$1 AND j.booking_id=$2 AND j.room_id=$3 AND j.created_at_ms<$5
        AND s.owner_id=$1 AND s.room_id=$3 AND s.active=1 AND s.privacy_clear=1
     RETURNING j.id`,
    [ownerId, bookingId, roomId, now, since],
  );
  await dropRuns(client, ownerId, r.rows);
  const tv = await client.query(`SELECT 1 FROM tv_screens WHERE owner_id=$1 AND room_id=$2 AND active=1 AND privacy_clear=1 LIMIT 1`, [ownerId, roomId]);
  if (!tv.rows.length) await dropStale(client, ownerId, bookingId, roomId, since);
}

/**
 * 3rd review LOW-3: the room's TV is not protected (clearing off / no TV) — an earlier result of this (booking, room)
 * would hide this later departure (shown as cleared / checked); it goes, so the departure is listed for staff again.
 */
async function dropStale(client, ownerId, bookingId, roomId, before) {
  const r = await client.query(`DELETE FROM tv_privacy_jobs WHERE owner_id=$1 AND booking_id=$2 AND room_id=$3 AND created_at_ms<$4 AND status<>'RUNNING' RETURNING id`, [ownerId, bookingId, roomId, before]);
  await dropRuns(client, ownerId, r.rows);
}

/** The account-removal runs and approved app removals of a job queued afresh go (the next claim starts from none). */
async function dropRuns(client, ownerId, rows) {
  const ids = rows.map((x) => Number(x.id)).filter((x) => x > 0);
  if (!ids.length) return;
  await client.query(`DELETE FROM tv_privacy_account_runs WHERE owner_id=$1 AND job_id = ANY($2::bigint[])`, [ownerId, ids]);
  // (5th review NIT-1: app removals approved for the earlier run are that run's — never re-run for a later departure;
  //  who approved them stays in the audit log of the approval, 6th review L3)
  await client.query(`DELETE FROM tv_privacy_uninstalls WHERE owner_id=$1 AND job_id = ANY($2::bigint[])`, [ownerId, ids]);
}

/**
 * 2nd review M2: a room whose TV still has a guest's data to clear (a clearing queued, running or waiting to retry,
 * or back to staff with an automatic retry, created in the last 24 hours) keeps its TV plug on — the automatic «off after check-out / move-out» waits for it.
 */
export async function clearingPending(client, ownerId, roomId, now = Date.now()) {
  const r = await client.query(
    // (3rd review LOW-4: a job back to staff that the TV retries by itself counts too)
    // (4th review L2: never a job staff settled or ran by hand — nothing will run on the TV for it)
    `SELECT 1 FROM tv_privacy_jobs WHERE owner_id=$1 AND room_id=$2 AND created_at_ms>$3 AND staff_checked_at_ms IS NULL AND executor<>'staff'
        AND (status IN ('QUEUED','RUNNING','RETRY_PENDING') OR (status='NEEDS_STAFF' AND executor='tv_agent' AND next_retry_ms IS NOT NULL)) LIMIT 1`,
    [ownerId, roomId, now - 24 * 3600_000],
  );
  return r.rows.length > 0;
}
