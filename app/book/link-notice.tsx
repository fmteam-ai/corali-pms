"use client";
// Social Manager S3 — a marketing booking link (cid / UTM / room type / offer) opened by a guest:
//  • the campaign attribution is kept for this browser tab (sessionStorage) and sent with the checkout, where the
//    server sanitises it again — it never affects prices;
//  • the link is checked live (availability, price, offer); when it no longer holds, a clear message and the available
//    alternatives are shown above the normal booking form, which still works as always.
import {useEffect,useState} from "react";
import {attributionFromSearch,hasAttribution,type Attribution} from "@/lib/marketing/booking-links-core";

const KEY="corali.attribution";
type Alt={kind:"other_room"|"other_dates";checkIn:string;checkOut:string;roomType:string;name:string;priceFromCents:number};

/** Attribution kept for this tab (the first campaign link that brought the guest), or null. */
export function storedAttribution():Attribution|null{try{const v=sessionStorage.getItem(KEY);return v?JSON.parse(v) as Attribution:null}catch{return null}}

export function BookingLinkNotice(){
 const [notice,setNotice]=useState<{message:string;alternatives:Alt[];lang:string}|null>(null);
 useEffect(()=>{queueMicrotask(()=>{
  const p=new URLSearchParams(location.search);
  const a=attributionFromSearch(p);
  try{if(hasAttribution(a)&&!sessionStorage.getItem(KEY))sessionStorage.setItem(KEY,JSON.stringify(a))}catch{/* private mode: attribution is optional */}
  if(!(p.get("cid")||p.get("roomType")||p.get("coupon"))||!p.get("checkIn"))return;
  fetch(`/api/public/booking-link?${p.toString()}`).then(r=>r.ok?r.json():null).then(j=>{if(j?.ok&&!j.usable&&j.message)setNotice({message:String(j.message),alternatives:Array.isArray(j.alternatives)?j.alternatives as Alt[]:[],lang:p.get("lang")??"en"})}).catch(()=>{});
 })},[]);
 if(!notice)return null;
 const euro=(c:number)=>new Intl.NumberFormat(notice.lang==="el"?"el-GR":"en-GB",{style:"currency",currency:"EUR"}).format(c/100);
 const hrefFor=(x:Alt)=>{const q=new URLSearchParams(location.search);q.set("checkIn",x.checkIn);q.set("checkOut",x.checkOut);q.set("roomType",x.roomType);q.delete("coupon");return `/book?${q.toString()}`};
 return <section className="linkNotice" role="status" style={{margin:"12px auto",maxWidth:960,padding:"12px 16px",borderRadius:12,border:"1px solid #e0b252",background:"#fff8e6",color:"#3a2a00"}}>
  <p style={{margin:0,fontWeight:600}}>{notice.message}</p>
  {notice.alternatives.length>0&&<ul style={{margin:"8px 0 0",paddingLeft:18}}>{notice.alternatives.map(x=><li key={`${x.kind}-${x.checkIn}-${x.roomType}`}><a href={hrefFor(x)}>{x.name} · {x.checkIn} → {x.checkOut} · {notice.lang==="el"?"από":"from"} {euro(x.priceFromCents)}</a></li>)}</ul>}
 </section>;
}
