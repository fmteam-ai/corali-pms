import Link from "next/link";
import { requireUser } from "@/lib/auth";
import {can} from "@/lib/security/permissions";
import { listReservations } from "@/lib/reservations";
import { getPmsT } from "@/lib/pms-lang";
import { pmsLocale, pmsStatus } from "@/lib/pms-i18n";
import { athensDateTime, bookingSource } from "@/lib/booking-history-core";
import { sourceBy, sourceText } from "@/lib/booking-history-labels";

export default async function ReservationsPage({ searchParams }: { searchParams: Promise<{ q?: string; sort?: string }> }) {
  const user = await requireUser("reservations.read"); const sp=await searchParams; const q=sp.q??""; const sort=sp.sort==="created"?"created":"stay"; const rows=await listReservations(user.ownerId,q,sort);
  const {lang,t}=await getPmsT();
  const locale=pmsLocale(lang);
  const money=(cents:number)=>new Intl.NumberFormat(locale,{style:"currency",currency:"EUR"}).format(Number(cents)/100);
  const financial=can(user.role,"folios.read",user.permissions);
  // «Κράτηση έγινε» (owner 26/12/2026): click to sort by it (newest first), click again for the usual arrival order
  const sortHref=(s:string)=>{const p=new URLSearchParams();if(q)p.set("q",q);if(s==="created")p.set("sort","created");const x=p.toString();return `/pms/reservations${x?`?${x}`:""}`;};
  return <section><div className="pageTitle"><div><h1>{t("list.title")}</h1><p>{t("list.subtitle")}</p></div><div className="titleActions"><strong>{t("list.count",{n:rows.length})}</strong>{can(user.role,"reservations.create",user.permissions)&&<Link className="secondaryLink" href="/pms/reservations/new">{t("app.newReservation")}</Link>}</div></div>
    <form className="search"><input name="q" defaultValue={q} placeholder={t("list.search")} aria-label={t("list.search")}/>{sort==="created"&&<input type="hidden" name="sort" value="created"/>}<button>{t("list.searchButton")}</button></form>
    <div className="tableWrap"><table><thead><tr><th>{t("list.guest")}</th><th><Link href={sortHref(sort==="created"?"stay":"created")} title={sort==="created"?t("list.sortStay"):t("list.sortCreated")}>{t("list.stay")}{sort==="stay"?" ↓":""}</Link></th><th>{t("list.room")}</th><th>{t("list.channel")}</th><th className="createdCol"><Link href={sortHref(sort==="created"?"stay":"created")} title={sort==="created"?t("list.sortStay"):t("list.sortCreated")}>{t("list.created")}{sort==="created"?" ↓":""}</Link></th><th>{t("list.status")}</th>{financial&&<th>{t("list.value")}</th>}</tr></thead><tbody>{rows.map((row)=>{const src=bookingSource(row,{actor_id:row.created_actor_id,actor_name:row.created_actor_name});const by=sourceBy(t,src);return <tr key={row.id}><td><Link href={`/pms/reservations/${row.id}`}><strong>{row.guest_name}</strong><small>{row.reference}</small></Link></td><td>{row.check_in} → {row.check_out}</td><td>{row.room_code??"—"} · {row.room_type??t("new.unassigned")}</td><td>{row.channel}</td><td className="createdCol"><span>{athensDateTime(row.created_at,locale)}</span><small>{sourceText(t,src)}{by?` · ${by}`:""}</small></td><td><span className={`status ${row.status}`}>{pmsStatus(lang,row.status)}</span></td>{financial&&<td>{money(row.total_cents)}</td>}</tr>;})}</tbody></table></div></section>;
}
