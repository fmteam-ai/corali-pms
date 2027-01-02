import { audited } from "@/lib/audit";
import {requireApiUser} from "@/lib/auth";
import {db} from "@/lib/db";
import {assertTrustedOrigin} from "@/lib/security/origin";
import {hashToken,newOpaqueToken} from "@/lib/security/tokens";
import {bookingActive} from "../../../../../../scripts/booking-cancellation-core.mjs";
async function handlePOST(request:Request,context:{params:Promise<{id:string}>}){const user=await requireApiUser("reservations.write");if(user instanceof Response)return user;try{assertTrustedOrigin(request);const id=Number((await context.params).id);if(!Number.isSafeInteger(id))return Response.json({ok:false,error:"INVALID_ID"},{status:400});const exists=await db().query(`SELECT status FROM bookings WHERE owner_id=$1 AND id=$2`,[user.ownerId,id]);if(!exists.rowCount)return Response.json({ok:false,error:"NOT_FOUND"},{status:404});// owner 02/01/2027: no online check-in for a cancelled / no-show booking
if(!bookingActive(exists.rows[0].status))return Response.json({ok:false,error:"NOT_ACTIVE"},{status:409});const token=newOpaqueToken(),now=Date.now();await db().query(`UPDATE checkin_access_tokens SET status='revoked' WHERE owner_id=$1 AND booking_id=$2 AND status='active'`,[user.ownerId,id]);await db().query(`INSERT INTO checkin_access_tokens(owner_id,booking_id,token_hash,status,expires_at,created_by,created_at) VALUES($1,$2,$3,'active',$4,$5,$6)`,[user.ownerId,id,hashToken(token),now+7*86400000,String(user.id),now]);return Response.json({ok:true,url:`${process.env.BOOKING_ORIGIN}/check-in?token=${token}`,expiresAt:now+7*86400000})}catch{return Response.json({ok:false,error:"TOKEN_CREATION_FAILED"},{status:500})}}

export const POST = audited("checkin_link", handlePOST);
