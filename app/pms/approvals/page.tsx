// Commercial 2027 §7 — Unified Approval Center: one list of everything that waits for a person's approval.
import Link from "next/link";
import { requireUser } from "@/lib/auth";
import { loadApprovals, totalWaiting } from "@/lib/approval-center-core";
import { db } from "@/lib/db";
import { getPmsLang } from "@/lib/pms-lang";
import { can, type Permission } from "@/lib/security/permissions";

export default async function ApprovalsPage() {
  const u = await requireUser("dashboard.read");
  const lang = (await getPmsLang()) === "en" ? "en" : "el";
  const rows = await loadApprovals((sql, p) => db().query(sql, p) as Promise<{ rows: Record<string, unknown>[] }>, u.ownerId, (perm) => can(u.role, perm as Permission, u.permissions), lang);
  const total = totalWaiting(rows);
  const el = lang === "el";
  return (
    <section className="revenuePage">
      <div className="pageTitle"><div><h1>{el ? "Κέντρο εγκρίσεων" : "Approval center"}</h1>
        <p>{el ? "Ό,τι περιμένει έγκριση από άνθρωπο, από όλες τις ενότητες. Η έγκριση γίνεται στη σελίδα κάθε ενότητας — εδώ μόνο εμφανίζεται." : "Everything waiting for a person's approval, from every module. Approval happens on each module's page — this page only shows it."}</p></div></div>
      <p><strong>{total}</strong> {el ? "εκκρεμότητες" : "waiting"}</p>
      <table className="table"><thead><tr><th>{el ? "Τι" : "What"}</th><th>{el ? "Πλήθος" : "Count"}</th><th>{el ? "Παλαιότερο" : "Oldest"}</th><th /></tr></thead>
        <tbody>{rows.map((r) => <tr key={r.key}>
          <td>{r.label}</td>
          <td>{r.error ? <span className="error">{el ? "δεν διαβάστηκε" : "could not be read"}</span> : r.count}</td>
          <td>{r.ageHours === null ? "—" : r.ageHours < 48 ? `${r.ageHours} ${el ? "ώρες" : "h"}` : `${Math.floor(r.ageHours / 24)} ${el ? "ημέρες" : "days"}`}</td>
          <td>{r.count || r.error ? <Link href={r.href}>{el ? "Άνοιγμα" : "Open"} →</Link> : null}</td>
        </tr>)}</tbody></table>
    </section>
  );
}
