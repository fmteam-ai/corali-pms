// Commercial 2027 §7 — Financial Intelligence: Booking Economics + 2025–2026 baseline (read-only).
import Link from "next/link";
import { requireUser } from "@/lib/auth";
import { baseline, groupTotals, loadEconomics, totalsOf, type BookingEconomics, type EconomicsTotals } from "@/lib/booking-economics-core";
import { db } from "@/lib/db";
import { getPmsLang } from "@/lib/pms-lang";
import { hotelToday } from "@/lib/tape-chart";

const dateRe = /^\d{4}-\d{2}-\d{2}$/;
const L = {
  el: { title: "Οικονομικά κρατήσεων", sub: "Τι κερδίζει πραγματικά το ξενοδοχείο ανά κράτηση: έσοδο δωματίου + λοιπά έσοδα + ό,τι κρατήθηκε από ακυρώσεις − προμήθεια καναλιού − χρέωση κάρτας. Μέση τιμή = έσοδο δωματίου ÷ διανυκτερεύσεις· καθαρή μέση τιμή = (έσοδο δωματίου − προμήθεια) ÷ διανυκτερεύσεις. Μόνο ανάγνωση.", from: "Άφιξη από", to: "έως", show: "Εμφάνιση", bookings: "Κρατήσεις", nights: "Διανυκτερεύσεις", room: "Έσοδο δωματίου", other: "Λοιπά έσοδα", commission: "Προμήθεια", fees: "Χρέωση κάρτας", contribution: "Καθαρή συνεισφορά", adr: "Μέση τιμή", netAdr: "Καθαρή μέση τιμή", cost: "Κόστος %", pass: "Φόροι για τρίτους (όχι έσοδο)", cancelled: "Ακυρώσεις (κρατημένα ποσά)", byChannel: "Ανά κανάλι", byMonth: "Ανά μήνα άφιξης", baseline: "Βάση σύγκρισης 2025 – 2026 (ίδιος ορισμός)", month: "Μήνας", channel: "Κανάλι", estimated: "Από αυτά εκτίμηση (μη επιβεβαιωμένη προμήθεια/χρέωση)", unknown: "Κρατήσεις χωρίς γνωστό ποσοστό κόστους", fix: "Καταχωρίστε τα πραγματικά ποσοστά στα Έσοδα → Προμήθειες καναλιών.", flagged: "Κρατήσεις που θέλουν έλεγχο", ref: "Κράτηση", flags: "Σημείωση", range: "Μη έγκυρο διάστημα (έως 2 έτη).", vat: "Ο ΦΠΑ δεν υπολογίζεται εδώ — απόφαση λογιστή.", yoy: "Μεταβολή" },
  en: { title: "Booking economics", sub: "What each booking really earns: room revenue + other revenue + amounts retained from cancellations − channel commission − card fees. ADR = room revenue ÷ room nights; net ADR = (room revenue − commission) ÷ room nights. Read-only.", from: "Arrivals from", to: "to", show: "Show", bookings: "Bookings", nights: "Room nights", room: "Room revenue", other: "Other revenue", commission: "Commission", fees: "Card fees", contribution: "Net contribution", adr: "ADR", netAdr: "Net ADR", cost: "Cost %", pass: "Taxes collected for others (not revenue)", cancelled: "Cancellations (amounts retained)", byChannel: "By channel", byMonth: "By arrival month", baseline: "Baseline 2025 – 2026 (same definition)", month: "Month", channel: "Channel", estimated: "Of which estimated (unconfirmed commission/fee)", unknown: "Bookings with no known cost rate", fix: "Enter the contract rates in Revenue → Channel commissions.", flagged: "Bookings to check", ref: "Booking", flags: "Note", range: "Invalid range (max 2 years).", vat: "VAT is not computed here — an accountant's decision.", yoy: "Change" },
};
const FLAG: Record<string, { el: string; en: string }> = {
  COMMISSION_ASSUMED: { el: "προμήθεια: εκτίμηση", en: "commission: estimate" },
  COMMISSION_UNKNOWN: { el: "άγνωστη προμήθεια", en: "unknown commission" },
  CARD_FEE_ASSUMED: { el: "χρέωση κάρτας: εκτίμηση", en: "card fee: estimate" },
  CARD_FEE_UNKNOWN: { el: "άγνωστη χρέωση κάρτας", en: "unknown card fee" },
  NO_ROOM_REVENUE: { el: "χωρίς έσοδο δωματίου", en: "no room revenue" },
  INVALID_DATES: { el: "λάθος ημερομηνίες", en: "invalid dates" },
  NOT_COUNTED_CANCELLED: { el: "ακυρωμένη", en: "cancelled" },
};
const money = (c: number) => new Intl.NumberFormat("el-GR", { style: "currency", currency: "EUR" }).format(c / 100);

function Row({ label, t }: { label: string; t: EconomicsTotals }) {
  return <tr><td>{label}</td><td>{t.bookings}</td><td>{t.roomNights}</td><td>{money(t.roomRevenueCents)}</td><td>{money(t.otherRevenueCents)}</td><td>{money(t.commissionCents)}</td><td>{money(t.paymentFeeCents)}</td><td><strong>{money(t.contributionCents)}</strong></td><td>{money(t.adrCents)}</td><td>{money(t.netAdrCents)}</td><td>{t.costPercent}%</td></tr>;
}

export default async function EconomicsPage({ searchParams }: { searchParams: Promise<{ from?: string; to?: string }> }) {
  const u = await requireUser("reports.financial");
  const lang = (await getPmsLang()) === "en" ? "en" : "el";
  const s = L[lang];
  const p = await searchParams;
  const today = hotelToday();
  const from = p.from && dateRe.test(p.from) ? p.from : `${Number(today.slice(0, 4)) - 1}-01-01`;
  const to = p.to && dateRe.test(p.to) ? p.to : `${Number(today.slice(0, 4)) + 1}-01-01`;
  const span = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000;
  const bad = !(span > 0 && span <= 732);
  const q = (sql: string, params: unknown[]) => db().query(sql, params) as Promise<{ rows: Record<string, unknown>[] }>;
  const [rows, base] = bad ? [[], []] as BookingEconomics[][] : await Promise.all([loadEconomics(q, u.ownerId, from, to), loadEconomics(q, u.ownerId, "2025-01-01", "2027-01-01")]);
  const total = totalsOf(rows);
  const head = <tr><th /><th>{s.bookings}</th><th>{s.nights}</th><th>{s.room}</th><th>{s.other}</th><th>{s.commission}</th><th>{s.fees}</th><th>{s.contribution}</th><th>{s.adr}</th><th>{s.netAdr}</th><th>{s.cost}</th></tr>;
  const flagged = rows.filter((r) => r.flags.some((f) => f !== "NOT_COUNTED_CANCELLED" && f !== "CARD_FEE_ASSUMED")).slice(0, 50);
  const b = baseline(base, ["2025", "2026"]);
  return (
    <section className="revenuePage">
      <div className="pageTitle"><div><h1>{s.title}</h1><p>{s.sub} {s.vat}</p></div><span><Link className="secondaryLink" href="/pms/reports/financial">{lang === "el" ? "Οικονομική εικόνα (7 μεγέθη)" : "Financial intelligence (7 measures)"}</Link> <Link className="secondaryLink" href="/pms/reports">{lang === "el" ? "Αναφορές" : "Reports"}</Link></span></div>
      <form className="inline">
        <label>{s.from} <input type="date" name="from" defaultValue={from} /></label> <label>{s.to} <input type="date" name="to" defaultValue={to} /></label> <button type="submit">{s.show}</button>
      </form>
      {bad ? <p className="error">{s.range}</p> : <>
        <table className="table"><thead>{head}</thead><tbody><Row label={lang === "el" ? "Σύνολο" : "Total"} t={total} /></tbody></table>
        <p>{s.pass}: {money(total.passThroughCents)} · {s.cancelled}: {total.cancelled} / {money(total.retainedFromCancellationsCents)}</p>
        <p>{s.estimated}: <strong>{money(total.estimatedCostCents)}</strong> · {s.unknown}: <strong>{total.unknownCostBookings}</strong>{total.estimatedCostCents || total.unknownCostBookings ? <> — {s.fix}</> : null}</p>
        <h2>{s.byChannel}</h2>
        <table className="table"><thead>{head}</thead><tbody>{groupTotals(rows, (r) => r.channel).map((g) => <Row key={g.key} label={g.key} t={g.totals} />)}</tbody></table>
        <h2>{s.byMonth}</h2>
        <table className="table"><thead>{head}</thead><tbody>{groupTotals(rows, (r) => r.checkIn.slice(0, 7)).sort((x, y) => x.key.localeCompare(y.key)).map((g) => <Row key={g.key} label={g.key} t={g.totals} />)}</tbody></table>
        <h2>{s.baseline}</h2>
        <table className="table"><thead><tr><th>{s.month}</th><th>2025 {s.bookings}</th><th>2025 {s.contribution}</th><th>2026 {s.bookings}</th><th>2026 {s.contribution}</th><th>{s.yoy}</th></tr></thead>
          <tbody>{b.map((m) => <tr key={m.month}><td>{m.month}</td><td>{m.a?.bookings ?? "—"}</td><td>{m.a ? money(m.a.contributionCents) : "—"}</td><td>{m.b?.bookings ?? "—"}</td><td>{m.b ? money(m.b.contributionCents) : "—"}</td><td>{m.contributionYoy === null ? "—" : `${m.contributionYoy > 0 ? "+" : ""}${m.contributionYoy}%`}</td></tr>)}</tbody></table>
        {flagged.length ? <>
          <h2>{s.flagged}</h2>
          <table className="table"><thead><tr><th>{s.ref}</th><th>{s.channel}</th><th>{s.contribution}</th><th>{s.flags}</th></tr></thead>
            <tbody>{flagged.map((r) => <tr key={r.id}><td><Link href={`/pms/reservations/${r.id}`}>{r.reference}</Link></td><td>{r.channel}</td><td>{money(r.contributionCents)}</td><td>{r.flags.map((f) => FLAG[f]?.[lang] ?? f).join(" · ")}</td></tr>)}</tbody></table>
        </> : null}
      </>}
    </section>
  );
}
