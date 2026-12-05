"use client";
import {useEffect,useState} from "react";
import {bookingLanguage,type BookingLanguage} from "@/lib/booking-i18n";
import {paymentReturnText,type PaymentReturnKey} from "@/lib/payment-return-i18n";

type State=Exclude<PaymentReturnKey,"reference"|"retry">;
const final=new Set<State>(["confirmed","cancelled","expired","failed","needs_attention","unknown"]);

/** Banner shown when Stripe sends the guest back: confirms the booking, or releases the rooms of a cancelled payment. */
export function PaymentReturn(){
 const [view,setView]=useState<{state:State;reference:string|null;lang:BookingLanguage}|null>(null);
 useEffect(()=>{
  const p=new URLSearchParams(location.search),outcome=p.get("payment"),token=p.get("s");
  if(!outcome||!token)return;
  const lang=bookingLanguage(p.get("lang")??navigator.language);
  let stopped=false,tries=0;
  const show=(state:State,reference:string|null=null)=>{if(!stopped)setView({state,reference,lang})};
  async function poll(){
   tries++;
   const r=await fetch(`/api/public/checkout/session?s=${encodeURIComponent(token!)}`).then(x=>x.json()).catch(()=>null);
   const state=(r?.state??"processing") as State;
   show(state,r?.reference??null);
   // The webhook usually confirms within seconds; keep checking for up to ~3 minutes, then keep the "processing" text.
   if(!final.has(state)&&tries<60&&!stopped)setTimeout(poll,3000);
  }
  async function cancel(){
   const r=await fetch("/api/public/checkout/session",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({s:token})}).then(x=>x.json()).catch(()=>null);
   const state=(r?.state??"unknown") as State;
   if(state==="processing"){show("processing");void poll()}else show(state);
  }
  queueMicrotask(()=>{show("processing");if(outcome==="cancelled")void cancel();else void poll()});
  return()=>{stopped=true};
 },[]);
 if(!view)return null;
 const t=paymentReturnText[view.lang],good=view.state==="confirmed",warn=view.state==="needs_attention"||view.state==="unknown";
 return <div role="status" aria-live="polite" style={{margin:"16px auto",maxWidth:920,padding:"14px 18px",borderRadius:12,border:`1px solid ${good?"#2e7d32":warn?"#c62828":"#90a4ae"}`,background:good?"#e8f5e9":warn?"#ffebee":"#f5f7f8",color:"#1b1b1b",fontSize:16,lineHeight:1.45}}>
  <p style={{margin:0}}>{t[view.state]}</p>
  {good&&view.reference?<p style={{margin:"6px 0 0",fontWeight:700}}>{t.reference.replace("{ref}",view.reference)}</p>:null}
  {view.state==="cancelled"||view.state==="expired"||view.state==="failed"?<p style={{margin:"8px 0 0"}}><a href="/book">{t.retry}</a></p>:null}
 </div>;
}
