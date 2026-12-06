// Directive 2027 §7 Γ+ (1) — Guest Identity: one guest across bookings, e-mails and OTA relay addresses. Links beyond the
// same real e-mail are only suggestions until staff decide; consent stays per e-mail address (Guests → profile).
import Link from "next/link";
import { requireUser } from "@/lib/auth";
import { can } from "@/lib/security/permissions";
import { db } from "@/lib/db";
import { loadIdentities } from "@/lib/guest-identity-core";
import { getPmsLang } from "@/lib/pms-lang";
import { hotelToday } from "@/lib/tape-chart";
import { DecideIdentity } from "./decide";

const money = (c: number) => new Intl.NumberFormat("el-GR", { style: "currency", currency: "EUR" }).format(c / 100);

export default async function IdentitiesPage() {
  const u = await requireUser("reservations.read");
  const el = (await getPmsLang()) !== "en";
  const r = await loadIdentities((sql, p) => db().query(sql, p) as Promise<{ rows: Record<string, unknown>[] }>, u.ownerId, hotelToday());
  const mayDecide = can(u.role, "reservations.write", u.permissions);
  const returning = r.identities.filter((i) => i.stays >= 2);
  const otaOnly = r.identities.filter((i) => !i.emails.length && i.stays > 0).length;
  const linked = r.identities.filter((i) => i.keys.length > 1).length;
  const label = (k: string) => (k.startsWith("e:") ? k.slice(2) : `${el ? "κράτηση" : "booking"} #${k.slice(2)}`);
  return (
    <section>
      <div className="pageTitle"><div><h1>{el ? "Ταυτότητα επισκεπτών" : "Guest identity"}</h1><p>{el ? "Ένας επισκέπτης σε όλες τις κρατήσεις του. Ίδιο πραγματικό email = ίδιος επισκέπτης. Τα email «ρελέ» των OTA (π.χ. …@guest.booking.com) δεν είναι του επισκέπτη και δεν χρησιμοποιούνται ποτέ για μηνύματα. Ίδιο τηλέφωνο ή ίδιο όνομα = μόνο πρόταση, αποφασίζει το προσωπικό. Η συγκατάθεση για μηνύματα μένει ανά email." : "One guest across all their bookings. Same real e-mail = same guest. OTA relay addresses (e.g. …@guest.booking.com) are not the guest's and are never used for messages. Same phone or name = a suggestion only; staff decide. Marketing consent stays per e-mail address."}</p></div><Link className="secondaryLink" href="/pms/guests">{el ? "Επισκέπτες" : "Guests"}</Link></div>
      <p>{el ? `${r.identities.length} επισκέπτες από ${r.bookings} κρατήσεις · επαναλαμβανόμενοι: ${returning.length} · μόνο μέσω OTA χωρίς email: ${otaOnly} · ενωμένοι από το προσωπικό: ${linked}` : `${r.identities.length} guests from ${r.bookings} bookings · returning: ${returning.length} · OTA-only without e-mail: ${otaOnly} · linked by staff: ${linked}`}</p>
      <h2>{el ? `Προτάσεις προς έλεγχο (${r.suggestions.length})` : `Suggestions to check (${r.suggestions.length})`}</h2>
      <table className="table"><thead><tr><th>{el ? "Επισκέπτης Α" : "Guest A"}</th><th>{el ? "Επισκέπτης Β" : "Guest B"}</th><th>{el ? "Γιατί" : "Why"}</th><th /></tr></thead>
        <tbody>{r.suggestions.slice(0, 100).map((s) => <tr key={`${s.a}|${s.b}`}><td>{s.nameA}<br /><small>{label(s.a)}</small></td><td>{s.nameB}<br /><small>{label(s.b)}</small></td><td>{s.reason === "same_phone" ? (el ? `ίδιο τηλέφωνο (${s.detail})` : `same phone (${s.detail})`) : (el ? `ίδιο όνομα και χώρα (${s.detail})` : `same name and country (${s.detail})`)}</td><td>{mayDecide ? <DecideIdentity a={s.a} b={s.b} el={el} /> : null}</td></tr>)}</tbody></table>
      <h2>{el ? "Επαναλαμβανόμενοι επισκέπτες" : "Returning guests"}</h2>
      <table className="table"><thead><tr><th>{el ? "Όνομα" : "Name"}</th><th>Email</th><th>{el ? "Διαμονές" : "Stays"}</th><th>{el ? "Νύχτες" : "Nights"}</th><th>{el ? "Αξία" : "Value"}</th><th>{el ? "Απευθείας / OTA" : "Direct / OTA"}</th><th>{el ? "Τελευταία" : "Last"}</th><th>{el ? "Επόμενη" : "Next"}</th></tr></thead>
        <tbody>{returning.slice(0, 200).map((i) => <tr key={i.key}><td>{i.emails[0] ? <Link href={`/pms/guests/profile?email=${encodeURIComponent(i.emails[0])}`}>{i.name}</Link> : i.name}</td><td>{i.emails.join(", ") || "—"}</td><td>{i.stays}</td><td>{i.nights}</td><td>{money(i.valueCents)}</td><td>{i.directStays} / {i.otaStays}</td><td>{i.lastStay ?? "—"}</td><td>{i.nextStay ?? "—"}</td></tr>)}</tbody></table>
    </section>
  );
}
