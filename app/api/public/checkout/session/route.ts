import Stripe from "stripe";
import {z} from "zod";
import {env} from "@/lib/env";
import {bookingLanguage} from "@/lib/booking-i18n";
import {db,withTransaction} from "@/lib/db";
import {stripeCredentials} from "@/lib/provider-connections";
import {allowAttempt,clientIp} from "@/lib/request-limit";
import {cancelCheckout,checkoutStatusForGuest,type ProviderCheckoutReader,type ProviderExpireResult} from "@/lib/booking-session-lifecycle";

// Return page of the booking engine: the guest's own checkout, found by the unguessable token in the return URL.
const token=z.string().uuid();

export async function GET(request:Request){
  if(!(await allowAttempt(`checkout-status:${clientIp(request)}`,120,15*60_000,15*60_000)))return Response.json({ok:false,error:"TOO_MANY"},{status:429});
  const parsed=token.safeParse(new URL(request.url).searchParams.get("s"));
  if(!parsed.success)return Response.json({ok:false,error:"INVALID_INPUT"},{status:400});
  // a hold whose time is up is asked at Stripe before the guest is told «not completed» (a paid page whose webhook is late
  // shows «processing»; Stripe not answering: «checking», never «try again»)
  const c=env();
  const readCheckout:ProviderCheckoutReader=async(id)=>{
    const credentials=await stripeCredentials(c.PMS_OWNER_ID);
    if(!credentials?.secretKey)return null;
    const s=await new Stripe(credentials.secretKey).checkout.sessions.retrieve(id).catch(()=>null);
    return s?{status:s.status,payment_status:s.payment_status}:null;
  };
  const lang=bookingLanguage(new URL(request.url).searchParams.get("lang")??"en");
  return Response.json({ok:true,...(await checkoutStatusForGuest(db(),c.PMS_OWNER_ID,parsed.data,Date.now(),readCheckout,lang))});
}

/** Cancel = the guest left the payment page: close the Stripe Checkout, then release the rooms. */
export async function POST(request:Request){
  if(!(await allowAttempt(`checkout-cancel:${clientIp(request)}`,20,15*60_000,15*60_000)))return Response.json({ok:false,error:"TOO_MANY"},{status:429});
  const parsed=z.object({s:token}).safeParse(await request.json().catch(()=>null));
  if(!parsed.success)return Response.json({ok:false,error:"INVALID_INPUT"},{status:400});
  const c=env(),credentials=await stripeCredentials(c.PMS_OWNER_ID);
  const expire=async(id:string):Promise<ProviderExpireResult>=>{
    if(!credentials?.secretKey)return "unknown";
    const stripe=new Stripe(credentials.secretKey);
    try{const s=await stripe.checkout.sessions.expire(id);return s.status==="expired"?"expired":"unknown"}
    catch{
      // Already closed at Stripe: read its real state instead of guessing.
      const s=await stripe.checkout.sessions.retrieve(id).catch(()=>null);
      return s?.status==="expired"?"expired":s?.status==="complete"?"complete":"unknown";
    }
  };
  const state=await withTransaction(client=>cancelCheckout(client,c.PMS_OWNER_ID,parsed.data.s,expire));
  return Response.json({ok:true,state});
}
