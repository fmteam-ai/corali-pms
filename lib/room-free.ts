// A room the guest has left (check-out, or 9th review 15/12/2026: a checked-in guest MOVED out of it): housekeeping
// phones are told it can be cleaned, and its IR A/C is switched off while the guest's new room's is switched on.
// Never awaited into a reservation answer; never throws (errors are logged).
import { db } from "@/lib/db";
import { deferStaffPush } from "@/lib/staff-push";
import { irAutoOnStay } from "@/lib/room-ir";

export async function alertRoomFree(ownerId: string, roomId: number): Promise<void> {
  try {
    const code = String((await db().query(`SELECT code FROM rooms WHERE owner_id=$1 AND id=$2`, [ownerId, roomId])).rows[0]?.code ?? roomId);
    deferStaffPush(ownerId, { module: "housekeeping" }, { kind: "checkout", tag: `checkout-${roomId}`, url: "/staff?tab=housekeeping", title: { el: `🧳 Αναχώρηση · ${code}`, en: `🧳 Checked out · ${code}` }, body: { el: "Ο πελάτης έφυγε, το δωμάτιο μπορεί να καθαριστεί.", en: "The guest has left; the room can be cleaned." } });
  } catch (e) { console.error("housekeeping alert failed", roomId, e); }
}

/** A checked-in guest moved: the room left (when nobody else is in it) is freed, the new room follows the guest. */
export function afterGuestMove(ownerId: string, leftRoom: number, vacated: boolean, newRoom: number): void {
  if (leftRoom > 0 && vacated) {
    void alertRoomFree(ownerId, leftRoom);
    void irAutoOnStay(ownerId, leftRoom, false).catch((e) => console.error("IR A/C failed", e));
  }
  if (newRoom > 0) void irAutoOnStay(ownerId, newRoom, true).catch((e) => console.error("IR A/C failed", e));
}
