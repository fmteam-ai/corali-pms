import Stripe from "stripe";
import {statementSuffix,submitMessage} from "@/lib/payment-wait-i18n";
import {z} from "zod";
import {env} from "@/lib/env";
import {db,withTransaction} from "@/lib/db";
import {publicAvailability} from "@/lib/public-rate";
import {getPaymentPolicy} from "@/lib/payment-policy-db";
import {balanceChargeDays,calculatePayment,planPaymentTerms} from "@/lib/payment-policy";
import {bookingText} from "@/lib/booking-i18n";
import {stripeCredentials} from "@/lib/provider-connections";
import {bookingCheckoutParams,cardFeeCents} from "@/lib/stripe-options";
import {allowAttempt,clientIp} from "@/lib/request-limit";
import {checkoutLimits} from "@/lib/booking-session-lifecycle";
import {assertRoomsFreeForHold} from "../../../../scripts/room-hold-core.mjs";
import {assertTypeOnlineLimit,emptyTypeInventory,loadTypeInventory} from "../../../../scripts/room-type-inventory-core.mjs";
import {gateForStay,loadBookingGate} from "@/lib/booking-gate-core";
import {hotelToday} from "@/lib/tape-chart";
import {sanitizeAttribution} from "@/lib/marketing/booking-links-core";
import {ROOMS_EXCEED_ADULTS,roomsExceedAdults} from "@/lib/booking-party-core";
import {bookingAccessRequired} from "@/lib/booking-access-db";

const schema=z.object({checkIn:z.iso.date(),checkOut:z.iso.date(),adults:z.number().int().min(1).max(20),children:z.number().int().min(0).max(20),rooms:z.number().int().min(1).max(10),roomType:z.string().min(1).max(120),roomIds:z.array(z.number().int().positive()).min(1).max(10),ratePlanKey:z.string().min(1).max(50),selectedExtraIds:z.array(z.number().int().positive()).max(30).default([]),language:z.enum(["el","en","fr","de","it","es"]),guestFirstName:z.string().trim().min(1).max(80),guestLastName:z.string().trim().min(1).max(80),guestEmail:z.string().email(),guestPhone:z.string().trim().min(5).max(40),country:z.string().trim().min(2).max(80),specialRequests:z.string().trim().max(500).default(""),accessAcknowledged:z.boolean().optional(),policyAccepted:z.literal(true),whatsappOptIn:z.boolean().default(false),emailMarketingOptIn:z.boolean().default(false),couponCode:z.string().trim().max(40).optional(),attribution:z.unknown().optional(),expectedTotalCents:z.number().int().min(0).max(100_000_000).optional()}).refine(x=>x.roomIds.length===x.rooms&&new Set(x.roomIds).size===x.rooms);

export async function POST(request:Request){
  let bookingSessionId:number|undefined;
  try{
    const c=env(),credentials=await stripeCredentials(c.PMS_OWNER_ID);if(!credentials?.secretKey)return Response.json({ok:false,error:"PAYMENT_NOT_CONFIGURED"},{status:503});
    const i=schema.parse(await request.json());
    // Owner 30/12/2026: the «Important access information» box is managed in the PMS (lib/booking-access-db.ts). The
    // acknowledgement is required only while the box is shown with «Υποχρεωτική επιβεβαίωση» — decided here, never by the
    // form; read outside the transaction below (a missing table = today's box, required).
    if(await bookingAccessRequired(db(),c.PMS_OWNER_ID)&&i.accessAcknowledged!==true)return Response.json({ok:false,error:"INVALID_INPUT",issues:[{code:"invalid_value",path:["accessAcknowledged"],message:"ACCESS_ACKNOWLEDGEMENT_REQUIRED"}]},{status:400});
    // Every room becomes its own reservation and needs an adult (same rule as the quote and the search form).
    if(roomsExceedAdults(i.adults,i.rooms))return Response.json({ok:false,error:ROOMS_EXCEED_ADULTS},{status:400});
    // D-21: no PMS bookings while Reseliva also sells, unless shared availability is proven for this stay (red team H1/M2).
    const gate=gateForStay(await loadBookingGate((sql,params)=>db().query(sql,params),c.PMS_OWNER_ID,c.PUBLIC_BOOKING_MODE),i.checkOut,hotelToday());if(!gate.open)return Response.json({ok:false,error:"BOOKING_CLOSED",reason:gate.reason},{status:423});
    // Each checkout holds rooms for 31 minutes: limit per IP and per guest email so holds cannot be used to block sales.
    const ip=clientIp(request);
    if(!(await allowAttempt(`checkout:ip:${ip}`,checkoutLimits.perIp,checkoutLimits.windowMs,checkoutLimits.blockMs))||!(await allowAttempt(`checkout:email:${i.guestEmail.toLowerCase()}`,checkoutLimits.perEmail,checkoutLimits.windowMs,checkoutLimits.blockMs)))return Response.json({ok:false,error:"TOO_MANY"},{status:429});
    const availability=await publicAvailability({ownerId:c.PMS_OWNER_ID,checkIn:i.checkIn,checkOut:i.checkOut,adults:i.adults,children:i.children,rooms:i.rooms,lang:i.language,couponCode:i.couponCode||null,guestEmail:i.guestEmail});
    // Owner 26/12/2026: no booking or payment for a night in a closed period («Κλείσιμο κρατήσεων»), whatever the form sent.
    if(availability.closed)return Response.json({ok:false,error:"HOTEL_CLOSED",closed:availability.closed},{status:409});
    if(availability.coupon?.problem)return Response.json({ok:false,error:"COUPON_INVALID",reason:availability.coupon.problem},{status:409});
    const room=availability.rooms.find(r=>r.roomType===i.roomType&&i.roomIds.every(id=>r.roomIds.includes(id))),plan=room?.plans.find(p=>p.key===i.ratePlanKey);
    if(!room||!plan)return Response.json({ok:false,error:"ROOM_UNAVAILABLE"},{status:409});
    const selected=availability.extras.filter(x=>i.selectedExtraIds.includes(x.id));
    // Each selected extra with its quantity and amount: one folio line per extra (with its name) and a «prepare» order.
    const extraItems=selected.map(x=>{const quantity=x.pricing_mode==="per_night"?availability.nights:x.pricing_mode==="per_person"?i.adults+i.children:x.pricing_mode==="per_room"?i.rooms:1;return {id:x.id,name:String(x.name??""),nameEl:String(x.name_el||x.name||""),nameEn:String(x.name_en||x.name||""),pricingMode:String(x.pricing_mode??""),quantity,unitCents:x.price_cents,totalCents:x.price_cents*quantity}});
    const extrasCents=extraItems.reduce((s,x)=>s+x.totalCents,0),baseCharges=availability.charges.reduce((s,x)=>s+x.total_cents,0),feeCents=cardFeeCents(plan.totalCents+extrasCents+baseCharges,credentials.options.fee),chargesCents=baseCharges+Math.max(0,feeCents),total=plan.totalCents+extrasCents+baseCharges+feeCents,policy=await getPaymentPolicy(c.PMS_OWNER_ID),terms=planPaymentTerms(policy,plan.payment,plan.cancellationDays),payment=calculatePayment(total,i.checkIn,terms.policy),token=crypto.randomUUID(),now=Date.now();
    // Owner 26/12/2026 (€0,07 finding): the guest is charged exactly what the form showed. Any difference (rate, card fee,
    // tax, promo code, the rooms offered) → PRICE_CHANGED with the new total and breakdown, and no Stripe session; the form
    // asks the guest to confirm the new price and sends it again.
    if(i.expectedTotalCents!==undefined&&i.expectedTotalCents!==total)return Response.json({ok:false,error:"PRICE_CHANGED",expectedTotalCents:i.expectedTotalCents,totalCents:total,payNowCents:credentials.options.paymentType==="capture"?payment.payableNowCents:0,breakdown:{roomCents:plan.totalCents,extras:extraItems.map(x=>({id:x.id,name:x.name,quantity:x.quantity,totalCents:x.totalCents})),charges:availability.charges.map(x=>({id:x.id,name:x.name,totalCents:x.total_cents})),cardFeeCents:feeCents,totalCents:total}},{status:409});
    // S3 attribution: campaign / UTM data only, sanitised and length-limited; never used for prices or amounts.
    const a=sanitizeAttribution(i.attribution,now);
    // What each room costs on its own (in the order of room_allocations): the folio and a later date change of one room use it.
    const roomPrices=i.roomIds.map(id=>({roomId:id,cents:plan.roomPrices.find(r=>r.roomId===id)?.cents??0}));
    // The booking number is chosen now (it is the first room's reference after the payment, lib/booking-fulfillment),
    // so the Stripe page, the card statement and the Stripe Dashboard show the same CR-… the guest's confirmation shows.
    const reference=`CR-${new Date(now).getUTCFullYear()}-${crypto.randomUUID().slice(0,8).toUpperCase()}`;
    // Owner 02/01/2027: the room type's online limit («Διαθέσιμα online»), read before the transaction (a database
    // without the table = no limit) and re-checked inside it under the type's lock, so two guests paying at the same
    // moment for the last allowed room of a type (different physical rooms) cannot both get it.
    const typeInv=await loadTypeInventory((sql,params)=>db().query(sql,params),c.PMS_OWNER_ID,i.checkIn,i.checkOut).catch(()=>emptyTypeInventory());
    bookingSessionId=await withTransaction(async client=>{
      await assertTypeOnlineLimit(client,c.PMS_OWNER_ID,typeInv,i.roomType,i.checkIn,i.checkOut,i.roomIds.length,{now});
      // Concurrent bookings (W0): same per-room lock and conditions as the OTA import (scripts/room-hold-core.mjs).
      await assertRoomsFreeForHold(client,c.PMS_OWNER_ID,i.roomIds,i.checkIn,i.checkOut,now);
      const inserted=await client.query(`INSERT INTO booking_sessions(owner_id,token,guest_first_name,guest_last_name,guest_email,guest_phone,country,check_in,check_out,guests,children,rooms_count,room_allocations,room_key,rate_policy,payment_gateway,special_requests,access_acknowledged,policy_accepted_at,selected_extra_ids,room_subtotal_cents,extras_cents,charges_cents,charge_breakdown,total_cents,status,recovery_due_at,created_at,updated_at,language,payable_cents,whatsapp_opt_in,email_marketing_opt_in,coupon_code,balance_charge_days,cancellation_days,refund_percent,utm_source,utm_medium,utm_campaign,utm_content,utm_term,cid,lead_id,landing_at,room_prices_json,extras_breakdown) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,'stripe',$16,$43,$17,$18,$19,$20,$21,$22,$23,'payment_pending',$24,$17,$17,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36,$37,$38,$39,$40,$41,$42) RETURNING id`,[c.PMS_OWNER_ID,token,i.guestFirstName,i.guestLastName,i.guestEmail,i.guestPhone,i.country,i.checkIn,i.checkOut,i.adults,i.children,i.rooms,JSON.stringify(i.roomIds),i.roomType,i.ratePlanKey,i.specialRequests,now,JSON.stringify(i.selectedExtraIds),plan.totalCents,extrasCents,chargesCents,JSON.stringify(feeCents>0?[...availability.charges,{name:"Χρέωση επεξεργασίας κάρτας / Card processing fee",category:"card_fee",total_cents:feeCents}]:availability.charges),total,now+31*60_000,i.language,payment.payableNowCents,i.whatsappOptIn?1:0,i.emailMarketingOptIn?1:0,availability.coupon?.applied?availability.coupon.code:null,balanceChargeDays(terms),plan.cancellationDays,plan.refundPercent,a.utm_source,a.utm_medium,a.utm_campaign,a.utm_content,a.utm_term,a.cid,a.lead_id,a.landing_at,JSON.stringify(roomPrices),JSON.stringify(extraItems),i.accessAcknowledged===true?1:0]);
      await client.query("UPDATE booking_sessions SET booking_reference=$1 WHERE id=$2 AND owner_id=$3",[reference,inserted.rows[0].id,c.PMS_OWNER_ID]);
      return Number(inserted.rows[0].id);
    });
    // Deposit bookings keep the card (with the guest informed) so the balance can be collected before arrival.
    const saveCard=payment.balanceCents>0&&terms.autoChargeDays!==null;
    const stripe=new Stripe(credentials.secretKey);
    const o=credentials.options,meta={...o.metadata,booking_session_id:String(bookingSessionId),owner_id:c.PMS_OWNER_ID,token,booking_reference:reference};
    const product={name:`${reference} · ${o.companyName} · ${room.name} · ${i.checkIn}–${i.checkOut}`,...(o.imageUrl?{images:[o.imageUrl]}:{})};
    const common={expires_at:Math.floor((now+31*60_000)/1000),success_url:`${c.BOOKING_ORIGIN}/book/result?payment=success&s=${token}&lang=${i.language}`,cancel_url:`${c.BOOKING_ORIGIN}/book/result?payment=cancelled&s=${token}&lang=${i.language}`,metadata:meta};
    let session:Stripe.Checkout.Session;
    if(o.paymentType==="off_session"){
      // Card guarantee only: no charge now, the card is saved for charges from the PMS (and automatic balance collection).
      const customer=await stripe.customers.create({email:i.guestEmail,name:`${i.guestFirstName} ${i.guestLastName}`,metadata:{owner_id:c.PMS_OWNER_ID}});
      session=await stripe.checkout.sessions.create({...common,mode:"setup",currency:"eur",customer:customer.id,...(o.automaticMethods?{}:{payment_method_types:["card"]}),setup_intent_data:{description:product.name,metadata:{...o.metadata,booking_session_id:String(bookingSessionId),owner_id:c.PMS_OWNER_ID,booking_reference:reference}},custom_text:{submit:{message:submitMessage(i.language,"booking",bookingText[i.language].cardGuarantee.replaceAll("{gateway}","Stripe"))}}});
    }else{
      const params=bookingCheckoutParams(o,saveCard),suffix=statementSuffix(reference);
      const message=o.paymentType==="authorization"?bookingText[i.language].cardHold:saveCard?bookingText[i.language].balanceAutoCharge.replace("{days}",String(terms.autoChargeDays)):null;
      session=await stripe.checkout.sessions.create({...common,...params,mode:"payment",customer_email:i.guestEmail,line_items:[{quantity:1,price_data:{currency:"eur",unit_amount:payment.payableNowCents,product_data:product}}],payment_intent_data:{...params.payment_intent_data,description:product.name,...(suffix?{statement_descriptor_suffix:suffix}:{}),metadata:{...o.metadata,booking_session_id:String(bookingSessionId),owner_id:c.PMS_OWNER_ID,booking_reference:reference}},custom_text:{submit:{message:submitMessage(i.language,"booking",message)}}});
    }
    // Kept so a cancelled payment can be expired at Stripe before its rooms are released.
    await db().query("UPDATE booking_sessions SET provider_session_id=$1,updated_at=$2 WHERE id=$3 AND owner_id=$4",[session.id,Date.now(),bookingSessionId,c.PMS_OWNER_ID]);
    return Response.json({ok:true,url:session.url,payNowCents:credentials.options.paymentType==="capture"?payment.payableNowCents:0,totalCents:total});
  }catch(e){
    if(bookingSessionId)await db().query("UPDATE booking_sessions SET status='payment_creation_failed',updated_at=$1 WHERE id=$2",[Date.now(),bookingSessionId]).catch(()=>undefined);
    if(e instanceof z.ZodError)return Response.json({ok:false,error:"INVALID_INPUT",issues:e.issues},{status:400});
    if(e instanceof Error&&e.message==="ROOM_UNAVAILABLE")return Response.json({ok:false,error:"ROOM_UNAVAILABLE"},{status:409});
    console.error("checkout creation failed",e);return Response.json({ok:false,error:"CHECKOUT_FAILED"},{status:500});
  }
}
