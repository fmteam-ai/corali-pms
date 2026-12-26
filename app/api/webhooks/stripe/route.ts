import Stripe from "stripe";import {applyBookingCheckoutEvent} from "@/lib/stripe-booking-webhook";import {env} from "@/lib/env";import {withTransaction} from "@/lib/db";import {holdBalanceCheckout,recordBalanceCheckout,releaseBalanceCheckout} from "@/lib/balance-webhook";import {stripeCredentials} from "@/lib/provider-connections";import {checkoutSecured} from "@/lib/stripe-options";import {intentMoneyProblem,withDisputeStatus} from "../../../../scripts/payment-progress-core.mjs";import {disputeLister} from "@/lib/stripe-dispute";import {clientIp} from "@/lib/request-limit";import {recordSecurityEvent} from "@/lib/security-center";import {applyStripeRefundEvent,REFUND_EVENTS,type StripeRefund} from "@/lib/stripe-refunds";
// A PaymentIntent the webhook must read before recording (latest charge expanded, its dispute status attached):
// `{intent}`; `{retry:true}` when Stripe is unreachable / failing / rate limiting (non-2xx: Stripe sends the event again);
// `{intent:{id,unverified:true}}` when Stripe refuses for good (missing, no permission, bad key) or a succeeded one comes
// without its charge — never recorded as paid: a money hold under the PaymentIntent id, staff told (intentMoneyProblem
// `unverified`).
type Read={intent:Record<string,unknown>&{id:string}}|{retry:true};
const permanentStripeError=(e:unknown)=>{const x=e as {type?:string;statusCode?:number;code?:string};return [400,401,403,404].includes(Number(x?.statusCode))&&x?.type!=="StripeRateLimitError"};
async function readIntent(stripe:Stripe,id:string):Promise<Read>{
 let intent:Stripe.PaymentIntent;
 try{intent=await stripe.paymentIntents.retrieve(id,{expand:["latest_charge"]})}catch(e){return permanentStripeError(e)?{intent:{id,unverified:true}}:{retry:true}}
 if(!intent||typeof intent!=="object")return {retry:true};
 if(intent.status==="succeeded"&&!(intent.latest_charge&&typeof intent.latest_charge==="object"))return {intent:{...intent,id,unverified:true}};
 return {intent:await withDisputeStatus(intent,disputeLister(stripe)) as unknown as Record<string,unknown>&{id:string}};
}
export async function POST(request:Request){const c=env(),credentials=await stripeCredentials(c.PMS_OWNER_ID);if(!credentials?.secretKey||!credentials.webhookSecret)return Response.json({ok:false,error:"NOT_CONFIGURED"},{status:503});const signature=request.headers.get("stripe-signature");if(!signature)return Response.json({ok:false,error:"MISSING_SIGNATURE"},{status:400});const stripe=new Stripe(credentials.secretKey);let event:Stripe.Event;try{event=stripe.webhooks.constructEvent(await request.text(),signature,credentials.webhookSecret)}catch{void recordSecurityEvent("bad_webhook",clientIp(request),"stripe");return Response.json({ok:false,error:"INVALID_SIGNATURE"},{status:400})}const releasing=event.type==="checkout.session.expired"||event.type==="checkout.session.async_payment_failed";
 // Π2: a refund (Stripe Dashboard or the PMS button) → an «Επιστροφή» line on the folio of the payment's reservation, once
 // per Stripe refund id (lib/stripe-refunds); an unknown payment is ignored (200), Stripe unreadable → 503 (sent again)
 if(REFUND_EVENTS.includes(event.type)){try{const r=await applyStripeRefundEvent(withTransaction,{listRefunds:async pi=>(await stripe.refunds.list({payment_intent:pi,limit:100})).data as unknown as StripeRefund[]},c.PMS_OWNER_ID,event as unknown as {type:string;data:{object:Record<string,unknown>}});return Response.json(r.body,{status:r.status})}catch(e){console.error("stripe refund booking failed",e);return Response.json({ok:false,error:"REFUND_BOOKING_FAILED"},{status:409})}}
 if(event.type!=="checkout.session.completed"&&event.type!=="checkout.session.async_payment_succeeded"&&!releasing)return Response.json({ok:true,ignored:true});const session=event.data.object as Stripe.Checkout.Session;// only checkout.session.* events reach this point
 // Balance links: an expired or failed page frees the link for a new page; a paid one is always recorded (lib/balance-webhook).
 if(session.metadata?.kind==="balance"){
  if(releasing){try{return Response.json(await withTransaction(client=>releaseBalanceCheckout(client,c.PMS_OWNER_ID,session)))}catch(e){console.error("balance release failed",e);return Response.json({ok:false,error:"BALANCE_RELEASE_FAILED"},{status:409})}}
  // Not paid yet (bank debit on its way): the link stays «payment in progress» until Stripe's final event. A paid page in
  // another currency is not ours to record: recordBalanceCheckout refuses it and alerts reception.
  // R22A: its PaymentIntent read first, as for a booking page (Stripe failing → 503 before any write, Stripe retries):
  // requires_payment_method / canceled (the bank debit failed, no money comes) → the link is released, the guest may pay
  // again; succeeded → Stripe's paid event records it; anything else (or unreadable for good) → kept in progress.
  if(session.payment_status!=="paid"){
   if(event.type!=="checkout.session.completed")return Response.json({ok:true,pending:true});
   const pendingRead=typeof session.payment_intent==="string"&&session.payment_intent?await readIntent(stripe,session.payment_intent):null;
   if(pendingRead&&"retry" in pendingRead)return Response.json({ok:false,error:"STRIPE_UNREACHABLE"},{status:503});
   const pendingStatus=pendingRead&&!pendingRead.intent.unverified?pendingRead.intent.status:null;
   if(pendingStatus==="requires_payment_method"||pendingStatus==="canceled"){try{return Response.json(await withTransaction(client=>releaseBalanceCheckout(client,c.PMS_OWNER_ID,session)))}catch(e){console.error("balance release failed",e);return Response.json({ok:false,error:"BALANCE_RELEASE_FAILED"},{status:409})}}
   if(pendingStatus!=="succeeded")await withTransaction(client=>holdBalanceCheckout(client,c.PMS_OWNER_ID,session)).catch(e=>console.error("balance hold failed",e));
   return Response.json({ok:true,pending:true});
  }
  let r;
  // the PaymentIntent with its charge (outside the transaction): one refunded / disputed by now is a money hold, not
  // recorded; never recorded unchecked — when Stripe cannot be asked, a non-2xx answer makes Stripe send the event again
  // (nothing was written: the payment row is written only below, idempotent on the PaymentIntent)
  const balanceRead=typeof session.payment_intent==="string"&&session.payment_intent?await readIntent(stripe,String(session.payment_intent)):null
  if(balanceRead&&"retry" in balanceRead)return Response.json({ok:false,error:"STRIPE_UNREACHABLE"},{status:503});
  const balanceIntent=balanceRead?balanceRead.intent:null;
  try{r=await withTransaction(client=>recordBalanceCheckout(client,c.PMS_OWNER_ID,session,balanceIntent))}catch(e){console.error("balance fulfillment failed",e);return Response.json({ok:false,error:"BALANCE_FULFILLMENT_FAILED"},{status:409})}
  // after commit, best effort: other open pages of the same booking can no longer be paid
  for(const id of r.expire)await stripe.checkout.sessions.expire(id).catch(()=>undefined);
  return Response.json(r.body,{status:r.status});
 }
 // An expired or failed booking checkout releases its hold at once (the rooms become sellable again).
 if(releasing){if(session.metadata?.owner_id!==c.PMS_OWNER_ID)return Response.json({ok:true,ignored:true});const id=Number(session.metadata?.booking_session_id);if(!Number.isSafeInteger(id))return Response.json({ok:true,ignored:true});const r=await applyBookingCheckoutEvent(withTransaction,c.PMS_OWNER_ID,{kind:event.type==="checkout.session.expired"?"expired":"failed",sessionId:id});return Response.json(r.body,{status:r.status})}
const sessionId=Number(session.metadata?.booking_session_id);if(!Number.isSafeInteger(sessionId))return Response.json({ok:false,error:"MISSING_METADATA"},{status:400});// Paid, held (manual capture) or card saved (setup mode): each secures the booking; anything else waits for a later event.
 // the PaymentIntent with its charge: a paid deposit refunded / disputed by now confirms the booking but is a money hold
 // (lib/stripe-booking-webhook), never recorded as paid; Stripe not answering → non-2xx, Stripe sends the event again
 // (a PaymentIntent Stripe refuses for good, or a paid one without its charge: a money hold, never «paid» unchecked)
 // the SetupIntent of a setup-mode page (card saved): Stripe failing → 503 (Stripe retries); refusing for good (missing,
 // no permission, bad key) → not confirmed, staff told once, 200 (as a PaymentIntent Stripe refuses: «unverified»)
 const read=session.payment_intent?await readIntent(stripe,String(session.payment_intent)):null;
 let setup:Stripe.SetupIntent|null=null,setupUnverified=false;
 if(session.setup_intent){try{setup=await stripe.setupIntents.retrieve(String(session.setup_intent))}catch(e){if(permanentStripeError(e))setupUnverified=true;else return Response.json({ok:false,error:"STRIPE_UNREACHABLE"},{status:503})}}
 if((read&&"retry" in read)||(session.setup_intent&&!setup&&!setupUnverified))return Response.json({ok:false,error:"STRIPE_UNREACHABLE"},{status:503});
 const intent=read&&"intent" in read?read.intent as unknown as Stripe.PaymentIntent&{unverified?:boolean}:null;
 const secured=checkoutSecured(session,intent?.unverified?null:intent?.status??null,setup?.status??null);
 const unverifiedRef=!secured?(intent?.unverified?intent.id:setupUnverified?String(session.setup_intent):null):null;
 if(unverifiedRef){
  // Stripe refuses the PaymentIntent / SetupIntent of a page that is not secured (e.g. a held payment, a saved card):
  // staff check it in Stripe — told once per page (Stripe sends the event again)
  const link=`/pms/reservations#unverified-${session.id}`.slice(0,300);
  await withTransaction(async client=>{if((await client.query(`SELECT 1 FROM pms_notifications WHERE owner_id=$1 AND link=$2 LIMIT 1`,[c.PMS_OWNER_ID,link])).rowCount)return;await client.query(`INSERT INTO pms_notifications(owner_id,kind,title_el,title_en,link,created_at) VALUES($1,'payment',$2,$3,$4,$5)`,[c.PMS_OWNER_ID,`ΕΛΕΓΞΤΕ στο Stripe: η πληρωμή ${unverifiedRef} της σελίδας ${session.id} δεν μπόρεσε να διαβαστεί — η κράτηση δεν επιβεβαιώθηκε αυτόματα`.slice(0,300),`CHECK in Stripe: payment ${unverifiedRef} of page ${session.id} could not be read — the booking was not confirmed automatically`.slice(0,300),link,Date.now()])}).catch(e=>console.error("stripe notice failed",e));
  return Response.json({ok:true,unverified:true});
 }
 if(!secured){
  if(session.mode==="payment"&&session.status==="complete"&&session.payment_status==="unpaid"){
   // its PaymentIntent canceled (a card hold canceled before capture) or back to requires_payment_method (the bank debit
   // failed): no money, the rooms are released as for a failed page (payment-progress-core asyncPageIntent `failed`)
   if(intent?.status==="canceled"||intent?.status==="requires_payment_method"){const r=await applyBookingCheckoutEvent(withTransaction,c.PMS_OWNER_ID,{kind:"failed",sessionId});return Response.json(r.body,{status:r.status})}
   // Completed Checkout not paid yet (asynchronous methods: processing; voucher / bank transfer: requires_action; or any
   // other open status, requires_confirmation included): keep the rooms held while it settles — only a failed one releases. `succeeded` with an unpaid page
   // waits for Stripe's paid event (the normal paid flow below).
   if(intent&&intent.status!=="succeeded"){const r=await applyBookingCheckoutEvent(withTransaction,c.PMS_OWNER_ID,{kind:"processing",sessionId});return Response.json(r.body,{status:r.status})}
  }
  return Response.json({ok:true,pending:true});
 }
 const customerRef=typeof session.customer==="string"?session.customer:intent&&typeof intent.customer==="string"?intent.customer:setup&&typeof setup.customer==="string"?setup.customer:null;
 const paymentMethodRef=setup&&typeof setup.payment_method==="string"?setup.payment_method:intent&&typeof intent.payment_method==="string"&&intent.setup_future_usage==="off_session"?intent.payment_method:null;
 const r=await applyBookingCheckoutEvent(withTransaction,c.PMS_OWNER_ID,{kind:"secured",sessionId,session,secured,
  payment:{provider:"stripe",reference:secured==="card_saved"?String(setup!.id):session.payment_intent?String(session.payment_intent):session.id,amountCents:secured==="paid"?Number(session.amount_total):0,status:secured==="paid"?"succeeded":secured,authorizedCents:secured==="authorized"?Number(intent!.amount_capturable):0,customerRef,paymentMethodRef},
  authorization:secured==="authorized"?{ref:String(intent!.id),cents:Number(intent!.amount_capturable)}:null,moneyProblem:secured==="paid"?intentMoneyProblem(intent):null,intent:secured==="paid"?intent:null});
 return Response.json(r.body,{status:r.status});
}
