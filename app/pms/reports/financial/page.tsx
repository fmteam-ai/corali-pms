// Directive 2027 §3 — Financial Intelligence Dashboard: the seven measures of Master Plan §13.2 for one month, by
// channel, the monthly reconciliation (differences shown, never corrected), locked snapshots with a reproduction check,
// and the dated parameter versions. Read-only towards bookings, folios, payments and fiscal documents.
import Link from "next/link";
import { requireUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { listSnapshots, listVersions, loadReconciliation, monthEconomics, reproduceSnapshot } from "@/lib/economics-ledger-core";
import { getPmsLang } from "@/lib/pms-lang";
import { hotelToday } from "@/lib/tape-chart";
import { CommissionForm, CostForm, LockButton, OtaInvoiceForm } from "./forms";

const money = (c: number | null) => (c === null ? "—" : new Intl.NumberFormat("el-GR", { style: "currency", currency: "EUR" }).format(c / 100));
const monthRe = /^\d{4}-(0[1-9]|1[0-2])$/;
const prevMonth = (m: string) => { const [y, n] = m.split("-").map(Number); return n === 1 ? `${y - 1}-12` : `${y}-${String(n - 1).padStart(2, "0")}`; };

export default async function FinancialPage({ searchParams }: { searchParams: Promise<{ month?: string; reproduce?: string }> }) {
  const u = await requireUser("reports.financial");
  const el = (await getPmsLang()) !== "en";
  const p = await searchParams;
  const month = p.month && monthRe.test(p.month) ? p.month : prevMonth(hotelToday().slice(0, 7));
  const q = (sql: string, params: unknown[]) => db().query(sql, params) as Promise<{ rows: Record<string, unknown>[] }>;
  const x = await monthEconomics(q, u.ownerId, month);
  const [rec, snaps, versions] = await Promise.all([loadReconciliation(q, u.ownerId, month, x.ledger, x.params), listSnapshots(q, u.ownerId), listVersions(q, u.ownerId)]);
  const repId = Number(p.reproduce);
  const rep = Number.isSafeInteger(repId) && repId > 0 && snaps.some((s) => s.id === repId) ? await reproduceSnapshot(q, u.ownerId, repId) : null;
  const m = x.metrics;
  const canEdit = u.role === "owner" || u.role === "admin";
  const measures: [string, string, string, string][] = [
    ["Gross Booking Value (GBV)", money(m.gbvCents), el ? "κρατήσεις που έγιναν τον μήνα (πριν από προμήθειες)" : "bookings made this month (before commission)", el ? `ακυρωμένες: ${money(m.gbvCancelledCents)}` : `cancelled: ${money(m.gbvCancelledCents)}`],
    ["Room Revenue", money(m.roomRevenueCents), el ? "νύχτες του μήνα, μετά από εκπτώσεις, χωρίς φόρους/extras" : "nights in the month, after discounts, no taxes/extras", el ? `${m.roomNights} διανυκτερεύσεις` : `${m.roomNights} room nights`],
    ["Net Channel Revenue", money(m.netChannelRevenueCents), el ? "Room Revenue − προμήθεια − χρέωση κάρτας" : "Room Revenue − commission − card fee", `${money(m.commissionCents)} + ${money(m.feeCents)}`],
    ["Contribution Margin", money(m.contributionCents), el ? "ανά διαμονή που αναχώρησε τον μήνα: Net + extras − άμεσα κόστη" : "stays that left this month: Net + extras − direct costs", el ? `${m.contributionStays} διαμονές · κόστη ${money(m.variableCostCents)}` : `${m.contributionStays} stays · costs ${money(m.variableCostCents)}`],
    ["Collected", money(m.collectedCents), el ? "πληρωμές − επιστροφές με ημερομηνία πληρωμής τον μήνα" : "payments − refunds dated this month", el ? `επιστροφές ${money(m.refundsCents)}` : `refunds ${money(m.refundsCents)}`],
    ["Outstanding", money(m.outstandingCents), el ? "υπόλοιπο folio στο τέλος του μήνα" : "folio balance at month end", el ? `${m.outstandingBookings} κρατήσεις · πιστωτικά ${money(m.creditCents)}` : `${m.outstandingBookings} bookings · credits ${money(m.creditCents)}`],
    ["Incremental Revenue", el ? "μη μετρήσιμο" : "not measurable", el ? "μόνο με ομάδα ελέγχου (holdout) — δεν υπολογίζεται με εκτίμηση" : "only with a control group (holdout) — never estimated", ""],
  ];
  const byChannel = new Map<string, { room: number; comm: number; fee: number; net: number; gbv: number }>();
  for (const r of x.rows) { const g = byChannel.get(r.channel) ?? { room: 0, comm: 0, fee: 0, net: 0, gbv: 0 }; g.room += r.roomCents; g.comm += r.commissionCents; g.fee += r.feeCents; g.net += r.netChannelCents; g.gbv += r.gbvCents; byChannel.set(r.channel, g); }
  const diffs = rec.roomVsFolio.length + rec.collectedVsStripe.onlyFolio.length + rec.collectedVsStripe.onlyStripe.length + rec.collectedVsStripe.amountDiffers.length + rec.fiscalVsFolio.length + rec.otaVsInvoice.filter((o) => o.differenceCents !== 0).length;
  return (
    <section className="revenuePage">
      <div className="pageTitle"><div><h1>{el ? "Οικονομική εικόνα" : "Financial intelligence"}</h1><p>{el ? "Επτά ξεχωριστά μεγέθη (δεν αθροίζονται μεταξύ τους). Μόνο ανάγνωση: κρατήσεις, folio, πληρωμές και παραστατικά δεν αλλάζουν. Ο ΦΠΑ δεν υπολογίζεται εδώ." : "Seven separate measures (never added together). Read-only: bookings, folios, payments and documents are not changed. VAT is not computed here."}</p></div><Link className="secondaryLink" href="/pms/reports/economics">{el ? "Ανά κράτηση" : "Per booking"}</Link></div>
      <form className="inline"><label>{el ? "Μήνας" : "Month"} <input type="month" name="month" defaultValue={month} /></label> <button type="submit">{el ? "Εμφάνιση" : "Show"}</button> {canEdit ? <LockButton el={el} month={month} /> : null}</form>
      <table className="table"><thead><tr><th>{el ? "Μέγεθος" : "Measure"}</th><th>{month}</th><th>{el ? "Τι μετράει" : "What it counts"}</th><th /></tr></thead>
        <tbody>{measures.map(([k, v, what, more]) => <tr key={k}><td><strong>{k}</strong></td><td>{v}</td><td>{what}</td><td>{more}</td></tr>)}</tbody></table>
      {m.estimatedCommissionCents || m.unknownCommissionBookings ? <p className="muted">{el ? `Εκτίμηση (όχι επιβεβαιωμένη) προμήθεια: ${money(m.estimatedCommissionCents)} · κρατήσεις χωρίς γνωστή προμήθεια: ${m.unknownCommissionBookings}. Καταχωρίστε τις πραγματικές τιμές παρακάτω.` : `Estimated (unconfirmed) commission: ${money(m.estimatedCommissionCents)} · bookings with no known commission: ${m.unknownCommissionBookings}. Enter the real rates below.`}</p> : null}

      <h2>{el ? "Ανά κανάλι" : "By channel"}</h2>
      <table className="table"><thead><tr><th>{el ? "Κανάλι" : "Channel"}</th><th>GBV</th><th>Room Revenue</th><th>{el ? "Προμήθεια" : "Commission"}</th><th>{el ? "Κάρτα" : "Card"}</th><th>Net Channel</th></tr></thead>
        <tbody>{[...byChannel].sort((a, b) => b[1].net - a[1].net).map(([c, g]) => <tr key={c}><td>{c}</td><td>{money(g.gbv)}</td><td>{money(g.room)}</td><td>{money(g.comm)}</td><td>{money(g.fee)}</td><td><strong>{money(g.net)}</strong></td></tr>)}</tbody></table>

      <h2>{el ? `Συμφωνία λογαριασμών ${month}` : `Reconciliation ${month}`} — {diffs ? (el ? `${diffs} διαφορές` : `${diffs} differences`) : (el ? "καμία διαφορά" : "no differences")}</h2>
      <p className="muted">{el ? "Κάθε διαφορά εμφανίζεται· τίποτα δεν «διορθώνεται» αυτόματα. Το myDATA δεν καλείται." : "Every difference is shown; nothing is corrected automatically. myDATA is not called."}</p>
      <table className="table"><tbody>
        <tr><td>{el ? "Folio ↔ τιμή κράτησης" : "Folio ↔ booking price"}</td><td>{rec.roomVsFolio.length ? rec.roomVsFolio.map((r) => <div key={r.id}><Link href={`/pms/reservations/${r.id}`}>{r.reference}</Link>: {money(r.bookingCents)} ↔ {money(r.folioCents)}</div>) : "✓"}</td></tr>
        <tr><td>{el ? "Εισπράξεις folio ↔ Stripe" : "Folio collections ↔ Stripe"}</td><td>{money(rec.collectedVsStripe.folioCents)} ↔ {money(rec.collectedVsStripe.stripeCents)}
          {rec.collectedVsStripe.onlyFolio.map((r) => <div key={`f${r.reference}`}>{el ? "μόνο στο folio" : "folio only"}: {r.reference || "—"} {money(r.cents)}</div>)}
          {rec.collectedVsStripe.onlyStripe.map((r) => <div key={`s${r.reference}`}>{el ? "μόνο στο Stripe" : "Stripe only"}: {r.reference} {money(r.cents)}</div>)}
          {rec.collectedVsStripe.amountDiffers.map((r) => <div key={`d${r.reference}`}>{r.reference}: {money(r.folioCents)} ↔ {money(r.stripeCents)}</div>)}</td></tr>
        <tr><td>{el ? "Παραστατικά ↔ folio (αναχωρήσεις)" : "Fiscal documents ↔ folio (departures)"}</td><td>{rec.fiscalVsFolio.length ? rec.fiscalVsFolio.map((r) => <div key={r.id}><Link href={`/pms/reservations/${r.id}`}>{r.reference}</Link>: {r.issue === "NO_DOCUMENT" ? (el ? "χωρίς παραστατικό" : "no document") : r.issue === "PENDING" ? (el ? "σε αναμονή αποστολής" : "waiting to be sent") : `${money(r.documentsCents)} ↔ ${money(r.folioCents)}`}</div>) : "✓"}</td></tr>
        <tr><td>{el ? "Προμήθεια ↔ τιμολόγιο OTA" : "Commission ↔ OTA invoice"}</td><td>{rec.otaVsInvoice.length ? rec.otaVsInvoice.map((r) => <div key={r.channel}>{r.channel}: {money(r.computedCents)} ↔ {r.invoicedCents === null ? (el ? "δεν καταχωρίστηκε τιμολόγιο" : "no invoice entered") : `${money(r.invoicedCents)} (${r.differenceCents! > 0 ? "+" : ""}${money(r.differenceCents)}) ${r.reference ?? ""}`}</div>) : "—"}</td></tr>
      </tbody></table>

      <h2>{el ? "Κλειδωμένα στιγμιότυπα" : "Locked snapshots"}</h2>
      <p className="muted">{el ? "Κάθε κλείδωμα αποθηκεύει τα αποτελέσματα του μήνα και τις παραμέτρους με hash· δεν αλλάζει ποτέ. Ο «Έλεγχος» τα ξαναϋπολογίζει: ίδιο hash = ίδιο αποτέλεσμα." : "Each lock stores the month's results and parameters with a hash; it never changes. “Check” recomputes them: same hash = same result."}</p>
      {rep ? <div className="card"><strong>{el ? `Έλεγχος #${rep.id} (${rep.period})` : `Check #${rep.id} (${rep.period})`}: </strong>
        {!rep.integrity ? (el ? "ΤΟ ΣΤΙΓΜΙΟΤΥΠΟ ΕΧΕΙ ΑΛΛΟΙΩΘΕΙ (hash)" : "SNAPSHOT TAMPERED (hash)") : rep.reproduced ? (el ? "αναπαράγεται ακριβώς ✓" : "reproduced exactly ✓") : (el ? "διαφέρει — άλλαξαν δεδομένα μετά το κλείδωμα:" : "differs — data changed after the lock:")}
        {rep.dataChanges.slice(0, 30).map((c, i) => <div key={i}>{c.reference} · {c.field}: {money(c.locked)} → {money(c.now)}</div>)}
        {rep.parametersRetroactive ? <div className="error">{el ? "Οι σημερινές παράμετροι αλλάζουν το αποτέλεσμα (δεν θα έπρεπε)." : "Today's parameters change the result (they should not)."}</div> : <div>{el ? "Οι νέες παράμετροι δεν επηρεάζουν τον μήνα ✓" : "New parameters do not affect the month ✓"}</div>}
      </div> : null}
      <table className="table"><thead><tr><th>#</th><th>{el ? "Μήνας" : "Month"}</th><th>Room Revenue</th><th>Net Channel</th><th>Contribution</th><th>hash</th><th>{el ? "Κλειδώθηκε" : "Locked"}</th><th /></tr></thead>
        <tbody>{snaps.map((s) => <tr key={s.id}><td>{s.id}</td><td>{s.period}</td><td>{money(s.totals.roomRevenueCents)}</td><td>{money(s.totals.netChannelRevenueCents)}</td><td>{money(s.totals.contributionCents)}</td><td><code>{s.rowsHash.slice(0, 12)}</code></td><td>{new Date(s.createdAt).toISOString().slice(0, 16).replace("T", " ")}</td><td><Link href={`/pms/reports/financial?month=${month}&reproduce=${s.id}`}>{el ? "Έλεγχος" : "Check"}</Link></td></tr>)}</tbody></table>

      <h2>{el ? "Παράμετροι (με ημερομηνία έναρξης)" : "Parameters (with start date)"}</h2>
      <table className="table"><thead><tr><th>{el ? "Κανάλι" : "Channel"}</th><th>{el ? "Προμήθεια" : "Commission"}</th><th>{el ? "Κάρτα" : "Card"}</th><th>{el ? "Από" : "From"}</th><th>{el ? "Αιτιολογία" : "Reason"}</th></tr></thead>
        <tbody>{versions.commissions.map((v, i) => <tr key={i}><td>{String(v.channel)}</td><td>{Number(v.commission_percent)}%</td><td>{Number(v.payment_fee_percent)}%</td><td>{String(v.valid_from) === "1900-01-01" ? (el ? "πριν από τις εκδόσεις" : "before versions") : String(v.valid_from)}</td><td>{String(v.reason ?? "")}</td></tr>)}</tbody></table>
      <table className="table"><thead><tr><th>{el ? "Κόστος" : "Cost"}</th><th>€</th><th>{el ? "Από" : "From"}</th><th>{el ? "Αιτιολογία" : "Reason"}</th></tr></thead>
        <tbody>{versions.costs.map((v, i) => <tr key={i}><td>{String(v.kind) === "per_stay" ? (el ? "ανά διαμονή" : "per stay") : (el ? "ανά νύχτα" : "per night")}</td><td>{money(Number(v.amount_cents))}</td><td>{String(v.valid_from)}</td><td>{String(v.reason ?? "")}</td></tr>)}</tbody></table>
      {canEdit ? <div className="grid2"><CommissionForm el={el} /><CostForm el={el} /><OtaInvoiceForm el={el} month={month} /></div> : null}
    </section>
  );
}
