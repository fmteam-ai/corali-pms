import { cardFeeSql } from "../../../../../scripts/automation-core.mjs";
import { audited } from "@/lib/audit";
import { assertRoomsFree } from "../../../../../scripts/room-hold-core.mjs";
import { reservationSnapshot } from "@/lib/audit-snapshots";
import { forbidden, requireApiUser } from "@/lib/auth";
import { can } from "@/lib/security/permissions";
import { withTransaction } from "@/lib/db";
import { getReservation } from "@/lib/reservations";
import { moveNights, recalcBooking } from "@/lib/folio-db";
import { adjustClimateFeeOnMove } from "@/lib/reception-move-charges";
import { stayClosure, type StayClosure } from "@/lib/closed-periods-db";
import { enqueueAvailability } from "@/lib/channel-sync";
import { ROOM_READY_SQL } from "../../../../../scripts/room-ready-core.mjs";
import { checkinPrivacy, checkinRule } from "../../../../../scripts/tv-privacy-checkin.mjs";
import { validReservationTransition } from "@/lib/reservation-transition";
import { assertTrustedOrigin } from "@/lib/security/origin";
import { cancellationPayload, queueGuestMessage } from "@/lib/guest-messages";
import { afterBookingCancel, afterBookingChange } from "../../../../../scripts/booking-change-core.mjs";
import { revokeStayArtefacts } from "../../../../../scripts/booking-cancellation-core.mjs";
import { otaBooking } from "@/lib/ota-booking";
import { hotelToday } from "@/lib/tape-chart";
import { pmsT } from "@/lib/pms-i18n";
import { syncRoomPower } from "@/lib/tv-power";
import { enqueueMoveOutClearing, expireGuestWelcome, leavesRoom, otherGuestIn, releaseOwnDnd, releaseRoomDnd, requeueEarlierClearing, vacateRoom } from "../../../../../scripts/room-vacate.mjs";
import { closeSetupWindowAtCheckIn } from "@/lib/tv-commands";
import { syncAc } from "@/lib/room-ac";
import { irAutoOnStay } from "@/lib/room-ir";
import { afterGuestMove, alertRoomFree } from "@/lib/room-free";
import { syncBookingDoorCodeSoon } from "@/lib/smart-locks";
import { z } from "zod";

const updateSchema = z.object({
  version: z.number().int().positive(),
  action: z.enum(["move", "check_in", "check_out", "cancel", "confirm", "no_show"]),
  roomId: z.number().int().positive().nullable().optional(),
  checkIn: z.iso.date().optional(),
  checkOut: z.iso.date().optional(),
  // Cancellation: reason shown to the guest (a known code, or the staff's own words) and whether to message them.
  reason: z.enum(["guest_request", "unpaid_balance", "payment_failed", "hotel", "duplicate", "other"]).optional(),
  note: z.string().trim().max(300).optional(),
  notifyGuest: z.boolean().default(true),
  // A move onto nights of a closed period («Κλείσιμο κρατήσεων»): refused unless staff confirm, then recorded.
  overrideClosed: z.boolean().default(false),
});
class HotelClosed extends Error { closed: StayClosure; constructor(closed: StayClosure) { super("HOTEL_CLOSED"); this.closed = closed; } }

export async function GET(_: Request, context: { params: Promise<{ id: string }> }) {
  const user = await requireApiUser("reservations.read"); if (user instanceof Response) return user;
  const id = Number((await context.params).id); if (!Number.isSafeInteger(id) || id < 1) return Response.json({ok:false,error:"INVALID_ID"},{status:400});
  const reservation = await getReservation(user.ownerId,id);
  return reservation ? Response.json({ok:true,...reservation}) : Response.json({ok:false,error:"NOT_FOUND"},{status:404});
}

async function handlePATCH(request: Request, context: { params: Promise<{ id: string }> }) {
  const user = await requireApiUser("reservations.edit"); if (user instanceof Response) return user;
  try {
    assertTrustedOrigin(request);
    const id = Number((await context.params).id); const input = updateSchema.parse(await request.json()); const now=Date.now();
    if ((input.action==="cancel"||input.action==="no_show") && !can(user.role,"reservations.delete",user.permissions)) return forbidden(user,"reservations.delete");
    let tvWarning: { kind: string; code: string; detail: string } | null = null;
    // 5th independent review (LOW 1): the transaction also returns the room the booking was in before the change
    let vacatedOld = false; // (9th review LOW-3: the room left by a move was freed — nobody else in it)
    const { saved: updated, prevRoomId } = await withTransaction(async (client) => {
      const locked=await client.query("SELECT * FROM bookings WHERE owner_id=$1 AND id=$2 FOR UPDATE",[user.ownerId,id]); const before=locked.rows[0];
      // owner decision «Α» 27/12/2026: the card processing fee charged on the booking (not refunded on a cancellation)
      const feeOf=async()=>({...before,card_fee_cents:Number((await client.query(`SELECT ${cardFeeSql("$1","$2")} AS fee`,[user.ownerId,id])).rows[0]?.fee??0)});
      if(!before) throw new Error("NOT_FOUND"); if(Number(before.version)!==input.version) throw new Error("VERSION_CONFLICT");
      if (!validReservationTransition(String(before.status), input.action)) throw new Error("INVALID_TRANSITION");
      const next={roomId:input.roomId===undefined?before.room_id:input.roomId,checkIn:input.checkIn??before.check_in,checkOut:input.checkOut??before.check_out,status:before.status,checkedInAt:before.checked_in_at,checkedOutAt:before.checked_out_at};
      if(next.checkOut<=next.checkIn) throw new Error("INVALID_DATES");
      // Review 26/12/2026: new nights of a move that fall in a closed period (nights the booking already held are not new)
      const closure=input.action==="move"?await stayClosure(client,user.ownerId,String(next.checkIn),String(next.checkOut),{checkIn:String(before.check_in),checkOut:String(before.check_out)}):null;
      if(closure&&!input.overrideClosed) throw new HotelClosed(closure);
      // review 15/12/2026 (MED-3): a checked-in guest moved out also changes the room LEFT — both rooms locked, lower id
      // first (3rd review LOW-2: also on a move to «no room», where only the room left is locked)
      const lockRooms=[...new Set([Number(next.roomId||0),...(leavesRoom(input.action,before.status,before.room_id,next.roomId)?[Number(before.room_id)]:[])])].filter((r)=>r>0).sort((a,b)=>a-b);
      for(const r of lockRooms) await client.query("SELECT pg_advisory_xact_lock($1)", [r]);
      if (next.roomId) {
        const room = await client.query("SELECT operational_status FROM rooms WHERE owner_id=$1 AND id=$2 AND active=1", [user.ownerId,next.roomId]);
        if (!room.rowCount) throw new Error("INVALID_ROOM");
        if (input.action==="move" && Number(next.roomId)!==Number(before.room_id) && room.rows[0].operational_status==="out_of_order") throw new Error("ROOM_OUT_OF_ORDER");
        // v186: nobody is checked into a room that housekeeping has not approved (unless switched off in Housekeeping → Αναθέσεις).
        if (input.action==="check_in") {
          const ready=(await client.query(`SELECT ${ROOM_READY_SQL} AS ready,COALESCE((SELECT block_checkin FROM room_readiness_settings WHERE owner_id=r.owner_id),1) AS rule FROM rooms r WHERE r.owner_id=$1 AND r.id=$2`,[user.ownerId,next.roomId])).rows[0];
          if (ready && Number(ready.rule)===1 && !ready.ready) throw new Error("ROOM_NOT_READY");
        }
        // 5th review 15/12/2026 (LOW-3): a CHECKED-IN guest moved into a room uses its TV from now on, as at a check-in —
        // the same TV-privacy rule applies (warn, or refuse with «block»)
        if (input.action==="check_in" || (input.action==="move" && before.status==="checked_in" && Number(next.roomId)!==Number(before.room_id))) {
          // v205: the room TV may still hold the previous guest's data. «unproven» (a clearing that failed / is not
          // proven): warned by default, refused with «block». «not_protected» (no check-out clearing on that TV): a
          // notice only. A read failure is never «no risk»: the STORED rule is applied to it (isolated in savepoints so
          // the check-in transaction itself is unaffected).
          await client.query("SAVEPOINT tv_privacy");
          let tvp: Awaited<ReturnType<typeof checkinPrivacy>>;
          try { tvp = await checkinPrivacy(client,user.ownerId,Number(next.roomId),id); await client.query("RELEASE SAVEPOINT tv_privacy"); }
          catch (e) {
            await client.query("ROLLBACK TO SAVEPOINT tv_privacy");
            console.error("TV privacy check-in read failed", e instanceof Error ? e.message : e);
            // Review round 2: a room proven to have NO TV has no risk; otherwise the stored rule applies («warn» only
            // when the rule itself cannot be read). Each read in its own savepoint.
            let hasTv = true;
            try { hasTv = Boolean((await client.query(`SELECT 1 FROM tv_screens WHERE owner_id=$1 AND room_id=$2 AND active=1`,[user.ownerId,Number(next.roomId)])).rowCount); await client.query("RELEASE SAVEPOINT tv_privacy"); } catch { await client.query("ROLLBACK TO SAVEPOINT tv_privacy"); }
            let rule: "off" | "warn" | "block" = "warn";
            if (hasTv) { await client.query("SAVEPOINT tv_privacy"); try { rule = await checkinRule(client,user.ownerId); await client.query("RELEASE SAVEPOINT tv_privacy"); } catch { await client.query("ROLLBACK TO SAVEPOINT tv_privacy"); } }
            tvp = { rule, risk: !hasTv || rule === "off" ? null : { kind: "unproven", code: "UNVERIFIABLE", detail: "η κατάσταση εκκαθάρισης της TV δεν μπόρεσε να διαβαστεί" } };
          }
          if (tvp.risk?.kind==="unproven" && tvp.rule==="block") throw new Error("TV_PRIVACY_PENDING");
          if (tvp.risk && tvp.rule!=="off") tvWarning = tvp.risk;
        }
      }
      if(input.action==="check_in"){next.status="checked_in";next.checkedInAt=now;} if(input.action==="check_out"){next.status="checked_out";next.checkedOutAt=now;} if(input.action==="cancel")next.status="cancelled"; if(input.action==="no_show")next.status="no_show"; if(input.action==="confirm")next.status="confirmed";
      if(next.roomId && !["cancelled","checked_out","no_show"].includes(next.status)){
        // Directive §3: the shared definition (incl. confirmed late check-outs); the room lock is already held.
        await assertRoomsFree(client,user.ownerId,[Number(next.roomId)],String(next.checkIn),String(next.checkOut),{now,exceptBookingId:id});
      }
      const result=await client.query(`UPDATE bookings SET room_assigned_at=CASE WHEN room_id IS DISTINCT FROM $1 THEN $10 ELSE room_assigned_at END,room_id=$1,check_in=$2,check_out=$3,status=$4,cancelled_at=CASE WHEN $4 IN ('cancelled','no_show') AND status NOT IN ('cancelled','no_show') THEN $10 ELSE cancelled_at END,checked_in_at=$5,checked_out_at=$6,version=version+1 WHERE owner_id=$7 AND id=$8 AND version=$9 RETURNING *`,[next.roomId,next.checkIn,next.checkOut,next.status,next.checkedInAt,next.checkedOutAt,user.ownerId,id,input.version, now]);
      if(!result.rowCount) throw new Error("VERSION_CONFLICT");
      let saved=result.rows[0];
      if(input.action==="move"&&(next.checkIn!==before.check_in||next.checkOut!==before.check_out)&&await moveNights(client,user.ownerId,id,next.checkIn,next.checkOut,String(user.id))){await adjustClimateFeeOnMove(client,user.ownerId,{id,adults:Number(before.adults??1),children:Number(before.children??0)},next.checkIn,next.checkOut,String(user.id));await recalcBooking(client,user.ownerId,id);saved=(await client.query("SELECT * FROM bookings WHERE owner_id=$1 AND id=$2",[user.ownerId,id])).rows[0];}
      if(['move','cancel','no_show','confirm'].includes(input.action)){await enqueueAvailability(client,user.ownerId,String(before.check_in),String(before.check_out),input.action);if(input.action==='move')await enqueueAvailability(client,user.ownerId,next.checkIn,next.checkOut,'move');}
      if(input.action==="cancel"&&input.notifyGuest)await queueGuestMessage(client,user.ownerId,before,"cancellation",cancellationPayload(await feeOf(),input.reason&&input.reason!=="other"?input.reason:"hotel",input.reason==="other"?input.note??null:null,hotelToday()));
      // owner 26/12/2026: a change of dates / room — the guest's «modification» message (new dates or room type; when
      // «notify guest» is on) and the hotel's notification; a cancellation — the hotel's notification and «refund due»
      // under the policy. Written with the change (SAVEPOINT inside), sent by the cron after commit.
      if(input.action==="move")await afterBookingChange(client,user.ownerId,id,before,{source:otaBooking(before)?"ota":"reception",actorLabel:user.displayName||user.username,guestMessage:input.notifyGuest?"auto":false});
      if(input.action==="cancel"){const pay=cancellationPayload(await feeOf(),input.reason&&input.reason!=="other"?input.reason:"hotel",input.reason==="other"?input.note??null:null,hotelToday());// review 26/12/2026: an OTA booking's money is refunded by the channel — no «refund due» (as run-channel-sync.mjs);
        // the reason in the hotel's Greek words (the PMS's own cancellation-reason labels), not its code
        const ota=otaBooking(before);// review 27/12/2026: the same channel rule as the refund list (lib/ota-booking.ts)
        await afterBookingCancel(client,user.ownerId,id,{source:otaBooking(before)?"ota":"reception",actorLabel:user.displayName||user.username,reason:input.reason==="other"?input.note??"":input.reason?pmsT("el")(`res.reason.${input.reason}`):"",refundCents:ota?0:pay.refundCents})}
      // owner 02/01/2027: a no-show is a stay that will not happen either — its check-in links, waiting messages, pending
      // requests, digital keys and queued Wi-Fi are switched off as on a cancellation (nothing deleted)
      if(input.action==="no_show")await revokeStayArtefacts(client,user.ownerId,id);
      // the history row says who / where / why (the reason in the hotel's words); never deleted
      const cancellation=input.action==="cancel"||input.action==="no_show"?{cancellation:{source:input.action==="no_show"?"no_show":otaBooking(before)?"ota":"reception",reason:input.action==="cancel"?(input.reason==="other"?input.note??"":input.reason?pmsT("el")(`res.reason.${input.reason}`):""):""}}:{};
      await client.query(`INSERT INTO reservation_audit(owner_id,booking_id,actor_id,action,before_json,after_json,created_at) VALUES($1,$2,$3,$4,$5,$6,$7)`,[user.ownerId,id,String(user.id),input.action,JSON.stringify(before),JSON.stringify({...saved,...cancellation}),now]);
      if(closure) await client.query(`INSERT INTO reservation_audit(owner_id,booking_id,actor_id,action,before_json,after_json,created_at) VALUES($1,$2,$3,'closed_period_override','{}',$4,$5)`,[user.ownerId,id,String(user.id),JSON.stringify({from:closure.from,to:closure.to,dates:closure.dates,by:user.username??String(user.id)}),now]);
      // 3rd review 17/12/2026: a guest arriving in a room (check-in, or a checked-in guest moved into it) starts without a
      // previous guest's «Do not disturb» — unless it is that of a guest still checked in there (scripts/room-vacate.mjs)
      if(next.roomId && (input.action==="check_in" || (input.action==="move" && before.status==="checked_in" && Number(before.room_id)!==Number(next.roomId)))) await releaseRoomDnd(client,user.ownerId,Number(next.roomId),id);
      if(input.action==="check_out" && next.roomId){
        // Departure: the room becomes dirty, «Do not disturb» is cleared and a departure clean is opened (scripts/room-vacate.mjs).
        await vacateRoom(client,user.ownerId,next.roomId,id,now);
        // review 15/12/2026: a guest who left this room by a move earlier and came back — that clearing is queued again
        await requeueEarlierClearing(client,user.ownerId,id,Number(next.roomId),now,now);
        // v186: the room is no longer ready — tonight's OTA availability is sent again (it returns once approved).
        const today=hotelToday(); await enqueueAvailability(client,user.ownerId,today,today,"room_ready");
      }
      // owner 15/12/2026: a checked-in guest moved to another room — the room left behind needs cleaning, as at check-out
      // review 15/12/2026: … its TV is cleared like at a check-out (HIGH-2) — unless another guest is checked in there
      // (a forgotten check-out being corrected): that room, the other guest's «Do not disturb», its tasks and its TV stay as
      // they are (MED-3)
      if(leavesRoom(input.action,before.status,before.room_id,next.roomId)){
        if(!(await otherGuestIn(client,user.ownerId,Number(before.room_id),id))){
          await vacateRoom(client,user.ownerId,Number(before.room_id),id,now);
          await enqueueMoveOutClearing(client,user.ownerId,id,Number(before.room_id),now);
          vacatedOld = true;
          const today=hotelToday(); await enqueueAvailability(client,user.ownerId,today,today,"room_ready");
        } else { // 16th review: «Welcome, <name>» is theirs; 4th review 17/12/2026: so is their own «Do not disturb»
          await releaseOwnDnd(client,user.ownerId,Number(before.room_id),id);
          await expireGuestWelcome(client,user.ownerId,Number(before.room_id),id,now);
        }
      }
      return { saved, prevRoomId: before.room_id as number | null };
    });
    // Corali TV power (Shelly plug): on at check-in, off at check-out. Never delays or fails the reservation change.
    if((input.action==="check_in"||input.action==="check_out")&&updated?.room_id)void syncRoomPower(user.ownerId,Number(updated.room_id)).catch((e)=>console.error("TV power sync failed",e));
    // owner 15/12/2026: the room a checked-in guest was moved out of is empty now — its TV and A/C power follow that,
    // and the new room's follow the guest (both functions read the room's current stay; never delay the move).
    // review 15/12/2026 (HIGH-2): the old room's TV is NOT switched off while it must stay on to clear the guest's data
    if(input.action==="move"&&updated?.status==="checked_in"&&Number(prevRoomId)>0&&Number(updated.room_id||0)!==Number(prevRoomId)){
      // (2nd review M2/M3: both rooms follow the automatic rule — the old TV's plug stays on while it has a guest's data
      //  to clear (lib/tv-power.ts clearingPending); a move to «no room» syncs the old room only)
      for(const r of [Number(prevRoomId),Number(updated.room_id||0)].filter((x)=>x>0)){
        void syncRoomPower(user.ownerId,r).catch((e)=>console.error("TV power sync failed",e));
        void syncAc(user.ownerId,[r]).catch((e)=>console.error("A/C power sync failed",e));
      }
      // 9th review (LOW-3): the IR A/C and the housekeeping phones follow a move as at check-out / check-in
      afterGuestMove(user.ownerId,Number(prevRoomId),vacatedOld,Number(updated.room_id||0));
    }
    // Room A/C (Shelly relay): power only while the guest is checked in.
    if((input.action==="check_in"||input.action==="check_out")&&updated?.room_id)void syncAc(user.ownerId,[Number(updated.room_id)]).catch((e)=>console.error("A/C power sync failed",e));
    // Corali TV 1.30 (3rd independent review, finding 1b): a guest checks in — a set-up window opened for the room in the
    // last 20′ is closed on the TV (SETUP_WINDOW 0). Never delays or fails the check-in (the function catches + logs).
    // 4th independent review (LOW 2): the same when a CHECKED-IN guest is moved to another room (its window closes).
    // 5th independent review (LOW 1): only when the room really changed — a date-only change keeps a window opened for
    // maintenance in the guest's own room.
    if((input.action==="check_in"||(input.action==="move"&&updated?.status==="checked_in"&&Number(updated.room_id)!==Number(prevRoomId)))&&updated?.room_id)void closeSetupWindowAtCheckIn(user.ownerId,Number(updated.room_id)).catch((e)=>console.error("TV set-up window close failed",e));
    if((input.action==="check_in"||input.action==="check_out")&&updated?.room_id)void irAutoOnStay(user.ownerId,Number(updated.room_id),input.action==="check_in").catch((e)=>console.error("IR A/C failed",e));
    // Housekeeping phones: the room is free to clean.
    if(input.action==="check_out"&&updated?.room_id)void alertRoomFree(user.ownerId,Number(updated.room_id));
    // Review 26/12/2026: the smart-lock door code follows a move / room or date change / cancellation / check-out at once
    // (after the commit, best effort, never delays the change; the cron does it within 5 minutes otherwise).
    if(["move","cancel","no_show","check_out"].includes(input.action))syncBookingDoorCodeSoon(user.ownerId,id);
    const tvw = tvWarning as { kind: string; code: string; detail: string } | null; // (assigned inside the transaction callback)
    return Response.json(tvw ? {ok:true,booking:updated,warning:tvw.kind==="not_protected"?"TV_PRIVACY_NOT_PROTECTED":"TV_PRIVACY_PENDING",warningDetail:tvw.detail} : {ok:true,booking:updated});
  } catch(error){
    if(error instanceof z.ZodError || (error instanceof Error && error.message==="INVALID_DATES")) return Response.json({ok:false,error:"INVALID_INPUT"},{status:400});
    if(error instanceof HotelClosed) return Response.json({ok:false,error:"HOTEL_CLOSED",closed:error.closed},{status:409});
    if(error instanceof Error && error.message==="NOT_FOUND") return Response.json({ok:false,error:"NOT_FOUND"},{status:404});
    if(error instanceof Error && error.message==="INVALID_ROOM") return Response.json({ok:false,error:"INVALID_ROOM"},{status:400});
    if(error instanceof Error && ["VERSION_CONFLICT","ROOM_UNAVAILABLE","ROOM_OUT_OF_ORDER","ROOM_NOT_READY","TV_PRIVACY_PENDING","INVALID_TRANSITION"].includes(error.message)) return Response.json({ok:false,error:error.message},{status:409});
    return Response.json({ok:false,error:"UPDATE_FAILED"},{status:500});
  }
}

export const PATCH = audited("reservation", handlePATCH, { snapshot: reservationSnapshot });

