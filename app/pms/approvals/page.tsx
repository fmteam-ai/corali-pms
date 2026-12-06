// Commercial 2027 §7 — Unified Approval Center: one list of everything that waits for a person's approval.
import Link from "next/link";
import { requireUser } from "@/lib/auth";
import { APPROVAL_SOURCES, DECIDABLE, loadApprovals, totalWaiting } from "@/lib/approval-center-core";
import { history, pendingDecisions } from "@/lib/approval-center";
import { DecideList, ReleaseButton } from "./decide-list";
import { db } from "@/lib/db";
import { getPmsLang } from "@/lib/pms-lang";
import { can, type Permission } from "@/lib/security/permissions";

export default async function ApprovalsPage() {
  const u = await requireUser("dashboard.read");
  const lang = (await getPmsLang()) === "en" ? "en" : "el";
  const rows = await loadApprovals((sql, p) => db().query(sql, p) as Promise<{ rows: Record<string, unknown>[] }>, u.ownerId, (perm) => can(u.role, perm as Permission, u.permissions), lang);
  const total = totalWaiting(rows);
  const el = lang === "el";
  const [decidable, past] = await Promise.all([pendingDecisions(u, lang), u.role === "owner" || u.role === "admin" ? history(u.ownerId) : Promise.resolve([])]);
  const hrefOf = (source: string) => APPROVAL_SOURCES.find((s) => s.key === source)?.href ?? "/pms";
  return (
    <section className="revenuePage">
      <div className="pageTitle"><div><h1>{el ? "Κέντρο εγκρίσεων" : "Approval center"}</h1>
        <p>{el ? "Ό,τι περιμένει έγκριση από άνθρωπο, από όλες τις ενότητες. Αιτήματα επισκεπτών, ενέργειες βοηθού και αλλαγές συνεργατών εγκρίνονται και από εδώ (και από το κινητό)· τα υπόλοιπα στη σελίδα της ενότητάς τους." : "Everything waiting for a person's approval, from every module. Guest requests, assistant actions and partner changes can be approved here too (also from the phone); the rest on their module's page."}</p></div></div>
      <p><strong>{total === null ? (el ? "άγνωστο" : "unknown") : total}</strong> {el ? "εκκρεμότητες" : "waiting"}{total === null ? (el ? " — μία πηγή δεν διαβάστηκε" : " — a source could not be read") : ""}</p>
      <table className="table"><thead><tr><th>{el ? "Τι" : "What"}</th><th>{el ? "Πλήθος" : "Count"}</th><th>{el ? "Παλαιότερο" : "Oldest"}</th><th /></tr></thead>
        <tbody>{rows.map((r) => <tr key={r.key}>
          <td>{r.label}</td>
          <td>{r.error ? <span className="error">{el ? "δεν διαβάστηκε" : "could not be read"}</span> : r.count}</td>
          <td>{r.ageHours === null ? "—" : r.ageHours < 48 ? `${r.ageHours} ${el ? "ώρες" : "h"}` : `${Math.floor(r.ageHours / 24)} ${el ? "ημέρες" : "days"}`}</td>
          <td>{r.count || r.error ? <Link href={r.href}>{el ? "Άνοιγμα" : "Open"} →</Link> : null}</td>
        </tr>)}</tbody></table>
      <h2>{el ? "Έγκριση από εδώ" : "Approve here"}</h2>
      {decidable.errors.length > 0 && <p className="error">{el ? "Δεν διαβάστηκαν: " : "Could not be read: "}{decidable.errors.join(", ")}</p>}
      <DecideList el={el} viewedAt={decidable.viewedAt} items={decidable.items.map((i) => ({ ...i, href: hrefOf(i.source), reasonRequired: DECIDABLE[i.source]?.reasonRequired ?? false }))} />
      {past.length > 0 && <>
        <h2>{el ? "Ιστορικό αποφάσεων" : "Decision history"}</h2>
        <table className="table"><thead><tr><th>{el ? "Πότε" : "When"}</th><th>{el ? "Ποιος" : "Who"}</th><th>{el ? "Τι" : "What"}</th><th>{el ? "Απόφαση" : "Decision"}</th><th>{el ? "Αποτέλεσμα" : "Result"}</th></tr></thead>
          <tbody>{past.map((h) => <tr key={h.id}><td>{new Date(h.at).toISOString().slice(0, 16).replace("T", " ")}</td><td>{h.actor}</td><td>{h.source} #{h.itemId}</td><td>{h.decision}{h.reason ? ` — ${h.reason}` : ""}</td><td>{h.stuck ? <>{el ? "⚠️ διακόπηκε " : "⚠️ interrupted "}<ReleaseButton id={h.id} el={el} /></> : `${h.outcome}${h.code ? ` (${h.code})` : ""}`}</td></tr>)}</tbody></table>
      </>}
    </section>
  );
}
