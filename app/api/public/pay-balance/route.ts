import Stripe from "stripe";
import {z} from "zod";
import {db,withTransaction} from "@/lib/db";
import {env} from "@/lib/env";
import {stripeCredentials} from "@/lib/provider-connections";
import {startBalanceCheckout} from "@/lib/balance-payment";
import {hashToken} from "@/lib/security/tokens";
import {unknownCardCharges} from "../../../../scripts/payment-progress-core.mjs";
const input=z.object({token:z.string().min(32).max(200)});
async function find(token:string){return db().query(`SELECT l.id,l.booking_id,l.status,l.expires_at,l.checkout_expires_at,l.checkout_url,b.reference,b.balance_cents,b.guest_email,b.guest_name,b.guest_language,b.status AS booking_status FROM balance_payment_links l JOIN bookings b ON b.id=l.booking_id AND b.owner_id=l.owner_id WHERE l.owner_id=$1 AND l.token_hash=$2 LIMIT 1`,[env().PMS_OWNER_ID,hashToken(token)])}
export async function GET(request:Request){const token=new URL(request.url).searchParams.get("token")??"";if(token.length<32)return Response.json({ok:false,error:"INVALID_LINK"},{status:404});const result=await find(token),row=result.rows[0];if(!row||row.expires_at<Date.now()||!["active","checkout_pending"].includes(row.status)||["cancelled","no_show"].includes(row.booking_status))return Response.json({ok:false,error:"INVALID_LINK"},{status:404});// a card charge with an unknown result: no «Pay» button, a neutral «being checked by reception» message instead
const underReview=(await unknownCardCharges(db(),env().PMS_OWNER_ID,Number(row.booking_id))).length>0;return Response.json({ok:true,reference:row.reference,balanceCents:Number(row.balance_cents),guestName:row.guest_name,underReview},{headers:{"Cache-Control":"no-store"}})}
export async function POST(request:Request){try{const {token}=input.parse(await request.json()),settings=env(),credentials=await stripeCredentials(settings.PMS_OWNER_ID);if(!credentials?.secretKey)return Response.json({ok:false,error:"PAYMENT_NOT_CONFIGURED"},{status:503});const stripe=new Stripe(credentials.secretKey);const url=await startBalanceCheckout(withTransaction,stripe.checkout.sessions,{ownerId:settings.PMS_OWNER_ID,origin:settings.BOOKING_ORIGIN,token,tokenHash:hashToken(token),cardOnly:!credentials.options.automaticMethods});return Response.json({ok:true,url})}catch(e){const error=e instanceof Error?e.message:"CHECKOUT_FAILED";return Response.json({ok:false,error},{status:["INVALID_LINK","NOTHING_DUE"].includes(error)?404:error==="PAYMENT_IN_PROGRESS"||error==="PAYMENT_UNDER_REVIEW"?409:500})}}
