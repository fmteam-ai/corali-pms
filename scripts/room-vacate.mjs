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
     WHERE NOT EXISTS (SELECT 1 FROM housekeeping_tasks WHERE owner_id=$1 AND room_id=$2 AND status IN ('todo','in_progress','cleaned'))`, [ownerId, roomId, now, bookingId]);
  await client.query(`UPDATE housekeeping_tasks SET booking_id=$3 WHERE owner_id=$1 AND room_id=$2 AND status IN ('todo','in_progress','cleaned') AND booking_id IS NULL`, [ownerId, roomId, bookingId]);
}
/** True when this change takes a checked-in guest out of a room (the old room must then be cleaned). */
export const leavesRoom = (action, beforeStatus, beforeRoomId, afterRoomId) =>
  action === "move" && beforeStatus === "checked_in" && beforeRoomId != null && Number(afterRoomId) !== Number(beforeRoomId);
