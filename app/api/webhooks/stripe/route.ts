import Stripe from "stripe";import {applyBookingCheckoutEvent} from "@/lib/stripe-booking-webhook";import {env} from "@/lib/env";import {withTransaction} from "@/lib/db";import {holdBalanceCheckout,recordBalanceCheckout,releaseBalanceCheckout} from "@/lib/balance-webhook";import {stripeCredentials} from "@/lib/provider-connections";import {checkoutSecured} from "@/lib/stripe-options";import {intentMoneyProblem} from "../../../../scripts/payment-progress-core.mjs";import {clientIp} from "@/lib/request-limit";import {recordSecurityEvent} from "@/lib/security-center";
export async function POST(request:Request){const c=env(),credentials=await stripeCredentials(c.PMS_OWNER_ID);if(!credentials?.secretKey||!credentials.webhookSecret)return Response.json({ok:false,error:"NOT_CONFIGURED"},{status:503});const signature=request.headers.get("stripe-signature");if(!signature)return Response.json({ok:false,error:"MISSING_SIGNATURE"},{status:400});const stripe=new Stripe(credentials.secretKey);let event:Stripe.Event;try{event=stripe.webhooks.constructEvent(await request.text(),signature,credentials.webhookSecret)}catch{void recordSecurityEvent("bad_webhook",clientIp(request),"stripe");return Response.json({ok:false,error:"INVALID_SIGNATURE"},{status:400})}const releasing=event.type==="checkout.session.expired"||event.type==="checkout.session.async_payment_failed";
 if(event.type!=="checkout.session.completed"&&event.type!=="checkout.session.async_payment_succeeded"&&!releasing)return Response.json({ok:true,ignored:true});const session=event.data.object as Stripe.Checkout.Session;// only checkout.session.* events reach this point
 // Balance links: an expired or failed page frees the link for a new page; a paid one is always recorded (lib/balance-webhook).
 if(session.metadata?.kind==="balance"){
  if(releasing){try{return Response.json(await withTransaction(client=>releaseBalanceCheckout(client,c.PMS_OWNER_ID,session)))}catch(e){console.error("balance release failed",e);return Response.json({ok:false,error:"BALANCE_RELEASE_FAILED"},{status:409})}}
  // Not paid yet (bank debit on its way): the link stays «payment in progress» until Stripe's final event. A paid page in
  // another currency is not ours to record: recordBalanceCheckout refuses it and alerts reception.
  if(session.payment_status!=="paid"){if(event.type==="checkout.session.completed")await withTransaction(client=>holdBalanceCheckout(client,c.PMS_OWNER_ID,session)).catch(e=>console.error("balance hold failed",e));return Response.json({ok:true,pending:true})}
  let r;
  // the PaymentIntent with its charge (outside the transaction): one refunded / disputed by now is a money hold, not
  // recorded; never recorded unchecked — when Stripe cannot be asked, a non-2xx answer makes Stripe send the event again
  // (nothing was written: the payment row is written only below, idempotent on the PaymentIntent)
  const balanceIntent=typeof session.payment_intent==="string"&&session.payment_intent?await stripe.paymentIntents.retrieve(String(session.payment_intent),{expand:["latest_charge"]}).catch(()=>null):null
  if(typeof session.payment_intent==="string"&&session.payment_intent&&!balanceIntent)return Response.json({ok:false,error:"STRIPE_UNREACHABLE"},{status:503});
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
 const intent=session.payment_intent?await stripe.paymentIntents.retrieve(String(session.payment_intent),{expand:["latest_charge"]}).catch(()=>null):null,setup=session.setup_intent?await stripe.setupIntents.retrieve(String(session.setup_intent)).catch(()=>null):null;
 if((session.payment_intent&&!intent)||(session.setup_intent&&!setup))return Response.json({ok:false,error:"STRIPE_UNREACHABLE"},{status:503});
 const secured=checkoutSecured(session,intent?.status??null,setup?.status??null);
 if(!secured){
  // Completed Checkout whose payment is still processing (asynchronous methods): keep the rooms held while it settles.
  if(session.mode==="payment"&&session.status==="complete"&&session.payment_status==="unpaid"){const r=await applyBookingCheckoutEvent(withTransaction,c.PMS_OWNER_ID,{kind:"processing",sessionId});return Response.json(r.body,{status:r.status})}
  return Response.json({ok:true,pending:true});
 }
 const customerRef=typeof session.customer==="string"?session.customer:intent&&typeof intent.customer==="string"?intent.customer:setup&&typeof setup.customer==="string"?setup.customer:null;
 const paymentMethodRef=setup&&typeof setup.payment_method==="string"?setup.payment_method:intent&&typeof intent.payment_method==="string"&&intent.setup_future_usage==="off_session"?intent.payment_method:null;
 const r=await applyBookingCheckoutEvent(withTransaction,c.PMS_OWNER_ID,{kind:"secured",sessionId,session,secured,
  payment:{provider:"stripe",reference:secured==="card_saved"?String(setup!.id):session.payment_intent?String(session.payment_intent):session.id,amountCents:secured==="paid"?Number(session.amount_total):0,status:secured==="paid"?"succeeded":secured,authorizedCents:secured==="authorized"?Number(intent!.amount_capturable):0,customerRef,paymentMethodRef},
  authorization:secured==="authorized"?{ref:String(intent!.id),cents:Number(intent!.amount_capturable)}:null,moneyProblem:secured==="paid"?intentMoneyProblem(intent):null,intent:secured==="paid"?intent:null});
 return Response.json(r.body,{status:r.status});
}
