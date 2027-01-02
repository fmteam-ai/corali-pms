"use client";
import Image from "next/image";
import {CarRental} from "@/app/manage-booking/car-rental";
import {bookingLocale,type BookingLanguage} from "@/lib/booking-i18n";
import {paymentReturnText} from "@/lib/payment-return-i18n";
import {paymentResultText} from "@/lib/payment-result-i18n";
import {returnWaitText} from "@/lib/payment-wait-i18n";
import {usePaymentReturn,type ReturnView} from "../payment-return";
import {BREAKDOWN_TEXT,breakdownRows,nightsLabel} from "../../../scripts/booking-breakdown-core.mjs";

const WEBSITE="https://www.hotelcorali.gr";
const DATE=/^\d{4}-\d{2}-\d{2}$/;

const money=(cents:number|undefined,lang:BookingLanguage)=>typeof cents==="number"&&Number.isFinite(cents)?new Intl.NumberFormat(bookingLocale[lang],{style:"currency",currency:"EUR"}).format(cents/100):"";
const day=(iso:string|undefined,lang:BookingLanguage)=>iso&&DATE.test(iso)?new Intl.DateTimeFormat(bookingLocale[lang],{weekday:"short",day:"numeric",month:"long",year:"numeric",timeZone:"UTC"}).format(new Date(`${iso}T12:00:00Z`)):"";
const nightsOf=(a?:string,b?:string)=>a&&b&&DATE.test(a)&&DATE.test(b)?Math.round((Date.parse(b)-Date.parse(a))/864e5):0;

/** The same search again (dates, guests, rooms), so a failed payment is one click from a new try. */
function retryHref(v:ReturnView){
 const s=v.stay,q=new URLSearchParams({lang:v.lang});
 if(s.checkIn&&s.checkOut&&DATE.test(s.checkIn)&&DATE.test(s.checkOut)){q.set("checkIn",s.checkIn);q.set("checkOut",s.checkOut)}
 if(Number.isInteger(s.adults))q.set("adults",String(s.adults));
 if(Number.isInteger(s.children))q.set("children",String(s.children));
 if(Number.isInteger(s.rooms))q.set("rooms",String(s.rooms));
 return `/book?${q}`;
}

function Icon({kind}:{kind:"ok"|"wait"|"info"|"alert"}){
 if(kind==="wait")return <span className="brIcon brWait" aria-hidden="true"><span className="brSpinner"/></span>;
 const path=kind==="ok"?"M7 13.5l3.5 3.5L18 9":kind==="info"?"M12 7.5v.01M12 11v6":"M12 7v6.5M12 17v.01";
 return <span className={`brIcon br-${kind}`} aria-hidden="true"><svg viewBox="0 0 24 24" width="40" height="40" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><path d={path}/></svg></span>;
}

export function PaymentResult(){
 const view=usePaymentReturn();
 const lang:BookingLanguage=view&&view!=="none"?view.lang:"en";
 const t=paymentResultText[lang],m=paymentReturnText[lang];
 let body:React.ReactNode;
 // «processing» and «checking» (Stripe could not be asked yet): the guest may have paid — never «try again»
 if(view===null||(view!=="none"&&(view.state==="processing"||view.state==="checking")))body=<>
  <Icon kind="wait"/><h1>{t.waitTitle}</h1>
  {/* owner 26/12/2026: Stripe took the payment, the booking is being completed — a clear «do not close» with progress */}
  {view!==null&&view.state==="processing"?<div className="brWaitBanner" role="status" aria-live="polite" data-payment-wait>
   <strong>{returnWaitText[lang].title}</strong><span>{returnWaitText[lang].body}</span>
   <span className="brProgress" aria-hidden="true"><span/></span>
  </div>:null}
  <p className="brLead">{m[view===null?"processing":view.state]}</p>
 </>;
 else if(view==="none")body=<>
  <Icon kind="info"/><h1>Hotel Corali</h1>
  <div className="brActions"><a className="brBtn brPrimary" href="/book">{t.newSearch}</a><a className="brBtn brGhost" href={WEBSITE}>{t.website}</a></div>
 </>;
 else if(view.state==="confirmed"){
  const s=view.stay,n=nightsOf(s.checkIn,s.checkOut),name=(s.firstName??"").trim();
  const guests=[s.adults?`${s.adults} ${t.adults}`:"",s.children?`${s.children} ${t.children}`:""].filter(Boolean).join(" · ");
  body=<>
   <Icon kind="ok"/>
   <h1>{name?t.thanksName.replace("{name}",name):t.thanksTitle}</h1>
   <p className="brLead">{t.thanksBody}</p>
   {view.reference?<div className="brTicket"><span>{t.bookingNo}</span><strong>{view.reference}</strong></div>:null}
   <dl className="brDetails">
    {s.checkIn&&s.checkOut?<div className="brWide"><dt>{t.stay}</dt><dd>{day(s.checkIn,lang)} → {day(s.checkOut,lang)}{n>0?<small> · {nightsLabel(n,lang)}</small>:null}</dd></div>:null}
    {guests?<div><dt>{t.guests}</dt><dd>{guests}</dd></div>:null}
    {s.rooms?<div><dt>{t.rooms}</dt><dd>{s.rooms}</dd></div>:null}
    {/* what fulfilment recorded: paid, held on the card (charged only when captured), a card guarantee, or being checked */}
    {s.paymentMode==="authorized"?<div><dt>{t.heldOnCard}</dt><dd>{money(s.heldCents,lang)}<small> · {t.heldNote}</small></dd></div>
     :s.paymentMode==="card_saved"?<div><dt>{t.cardGuarantee}</dt><dd>{t.nothingCharged}</dd></div>
     :s.paymentMode==="checking"?<div><dt>{t.paid}</dt><dd>{t.paymentChecking}</dd></div>
     :s.breakdown?null:typeof s.paidCents==="number"?<div><dt>{t.paid}</dt><dd className="brPaid">{money(s.paidCents,lang)}</dd></div>:null}
    {s.breakdown?null:s.balanceCents?<div><dt>{t.balance}</dt><dd>{money(s.balanceCents,lang)}</dd></div>:typeof s.totalCents==="number"?<div><dt>{t.total}</dt><dd>{money(s.totalCents,lang)}</dd></div>:null}
   </dl>
   {/* owner 26/12/2026: the full price breakdown — accommodation, each extra, fees, card fee, total, paid, balance with
       the right words (automatic card charge on DD/MM / at the hotel); a hold / guarantee / check shows no «paid» or balance */}
   {s.breakdown?<section className="brBreakdown" aria-label={BREAKDOWN_TEXT[lang].title}><h2>{BREAKDOWN_TEXT[lang].title}</h2><table><tbody>
    {breakdownRows(s.breakdown,lang,{paidLabel:!s.paymentMode||s.paymentMode==="paid"}).filter(r=>!s.paymentMode||s.paymentMode==="paid"||r.key!=="balance").map((r,i)=><tr key={i} className={[r.strong?"brStrong":"",r.key==="total"?"brTotal":""].join(" ").trim()||undefined}><th scope="row">{r.label}{r.small?<small> · {r.small}</small>:null}</th><td className={r.green?"brPaid":undefined}>{r.value}</td></tr>)}
   </tbody></table></section>:null}
   <p className="brNote">{t.emailNote}</p>
   <CarRental lang={lang}/>
   <div className="brActions">
    <a className="brBtn brPrimary" href={`/manage-booking?lang=${lang}${view.reference?`&ref=${encodeURIComponent(view.reference)}`:""}`}>{t.manage}</a>
    <a className="brBtn brGhost" href={WEBSITE}>{t.website}</a>
   </div>
   <p className="brSeeYou">☀️ {t.seeYou}</p>
  </>;
 }else if(view.state==="needs_attention")body=<>
  <Icon kind="alert"/><h1>{t.attentionTitle}</h1><p className="brLead">{m.needs_attention}</p>
  <div className="brActions"><a className="brBtn brGhost" href={WEBSITE}>{t.website}</a></div>
 </>;
 else body=<>
  <Icon kind="info"/>
  <h1>{view.state==="unknown"?"Hotel Corali":t.notDoneTitle}</h1>
  <p className="brLead">{m[view.state]}</p>
  <div className="brActions">
   {view.state!=="unknown"?<a className="brBtn brPrimary" href={retryHref(view)}>{t.tryAgain}</a>:null}
   <a className={`brBtn ${view.state==="unknown"?"brPrimary":"brGhost"}`} href={`/book?lang=${lang}`}>{t.newSearch}</a>
  </div>
 </>;
 return <main className="brPage" lang={lang}>
  <section className="brHero">
   <a className="brLogo" href={WEBSITE}><Image src="/hotel-corali-logo.png" alt="Hotel Corali · Piso Livadi, Paros" width={602} height={151} priority/></a>
   <svg className="brWave" viewBox="0 0 1440 90" preserveAspectRatio="none" aria-hidden="true"><path d="M0 50c180 35 360 40 540 18S900 5 1080 22s270 45 360 40v28H0z"/></svg>
  </section>
  <article className="brCard" role="status" aria-live="polite">{body}</article>
  <footer className="brFoot">Hotel Corali · Piso Livadi · Paros · Greece</footer>
 </main>;
}
