"use client";
import {useEffect,useState} from "react";
import {bookingLanguage,type BookingLanguage} from "@/lib/booking-i18n";
import {paymentReturnText,type PaymentReturnKey} from "@/lib/payment-return-i18n";
import type {BookingBreakdown} from "../../scripts/booking-breakdown-core.mjs";

export type ReturnState=Exclude<PaymentReturnKey,"reference"|"retry">;
export type ReturnStay={breakdown?:BookingBreakdown;checkIn?:string;checkOut?:string;adults?:number;children?:number;rooms?:number;firstName?:string;totalCents?:number;paidCents?:number;balanceCents?:number;paymentMode?:"paid"|"authorized"|"card_saved"|"checking";heldCents?:number};
export type ReturnView={state:ReturnState;reference:string|null;lang:BookingLanguage;stay:ReturnStay};
const final=new Set<ReturnState>(["confirmed","cancelled","expired","failed","needs_attention","unknown"]);

/**
 * Stripe sends the guest back with ?payment=success|cancelled&s=<token>&lang=…: a success is polled until the webhook
 * has confirmed the booking; a cancel first closes the Stripe Checkout and releases the rooms. `null` = no return link.
 */
export function usePaymentReturn():ReturnView|null|"none"{
 const [view,setView]=useState<ReturnView|null|"none">(null);
 useEffect(()=>{
  const p=new URLSearchParams(location.search),outcome=p.get("payment"),token=p.get("s");
  if(!outcome||!token){queueMicrotask(()=>setView("none"));return}
  const lang=bookingLanguage(p.get("lang")??navigator.language);
  let stopped=false,tries=0;
  const show=(state:ReturnState,r:Record<string,unknown>|null=null)=>{if(!stopped)setView({state,reference:typeof r?.reference==="string"?r.reference:null,lang,stay:(r??{}) as ReturnStay})};
  async function poll(){
   tries++;
   const r=await fetch(`/api/public/checkout/session?s=${encodeURIComponent(token!)}&lang=${lang}`).then(x=>x.json()).catch(()=>null);
   show((r?.state??"processing") as ReturnState,r);
   // The webhook usually confirms within seconds; keep checking for up to ~3 minutes, then keep the "processing" text.
   if(!final.has((r?.state??"processing") as ReturnState)&&tries<60&&!stopped)setTimeout(poll,3000);
  }
  async function cancel(){
   const r=await fetch("/api/public/checkout/session",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({s:token})}).then(x=>x.json()).catch(()=>null);
   const state=(r?.state??"unknown") as ReturnState;
   if(state==="processing"){show("processing");void poll()}else{
    // Read the stay back (dates for «try again»); the state stays the one the cancel returned.
    const s=await fetch(`/api/public/checkout/session?s=${encodeURIComponent(token!)}`).then(x=>x.json()).catch(()=>null);
    show(state,s?{...s,reference:null}:null);
   }
  }
  queueMicrotask(()=>{show("processing");if(outcome==="cancelled")void cancel();else void poll()});
  return()=>{stopped=true};
 },[]);
 return view;
}

/** Banner on /book for return links made before the result page existed (new payments return to /book/result). */
export function PaymentReturn(){
 const view=usePaymentReturn();
 if(!view||view==="none")return null;
 const t=paymentReturnText[view.lang],good=view.state==="confirmed",warn=view.state==="needs_attention"||view.state==="unknown";
 return <div role="status" aria-live="polite" style={{margin:"16px auto",maxWidth:920,padding:"14px 18px",borderRadius:12,border:`1px solid ${good?"#2e7d32":warn?"#c62828":"#90a4ae"}`,background:good?"#e8f5e9":warn?"#ffebee":"#f5f7f8",color:"#1b1b1b",fontSize:16,lineHeight:1.45}}>
  <p style={{margin:0}}>{t[view.state]}</p>
  {good&&view.reference?<p style={{margin:"6px 0 0",fontWeight:700}}>{t.reference.replace("{ref}",view.reference)}</p>:null}
  {view.state==="cancelled"||view.state==="expired"||view.state==="failed"?<p style={{margin:"8px 0 0"}}><a href="/book">{t.retry}</a></p>:null}
 </div>;
}
