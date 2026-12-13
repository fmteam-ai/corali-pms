// Social Manager S7 — the weekly marketing report (Greek, with the data, the reasoning and the uncertainty), as stored by
// the weekly review. Read-only; a person runs the review from the dashboard or the cron runs it on Monday.
import Link from "next/link";
import { requireUser } from "@/lib/auth";
import { latestReport, reportWeeks } from "@/lib/marketing/analytics";
import { analyticsQ } from "@/lib/marketing/analytics-app";
import { MONEY_PERMISSION, REPORT_WITHHELD_EL } from "@/lib/marketing/money-visibility";
import { can } from "@/lib/security/permissions";

export default async function MarketingReportPage({ searchParams }: { searchParams: Promise<{ week?: string }> }) {
  const u = await requireUser("marketing.analytics");
  const sp = await searchParams;
  const week = sp.week && /^\d{4}-\d{2}-\d{2}$/.test(sp.week) ? sp.week : undefined;
  const [report, weeks] = await Promise.all([latestReport(analyticsQ, u.ownerId, week), reportWeeks(analyticsQ, u.ownerId, 12)]);
  // Review fix K1: the report quotes revenue / spend / ROAS — only for users who may see financial reports.
  const mayMoney = can(u.role, MONEY_PERMISSION, u.permissions);
  return (
    <section style={{ maxWidth: 820 }}>
      <p><Link href="/pms/marketing">← Πίνακας marketing</Link></p>
      {weeks.length > 1 && (
        <nav aria-label="Εβδομάδες" style={{ display: "flex", flexWrap: "wrap", gap: 8, marginBottom: 12 }}>
          {weeks.map((w) => <Link key={w.weekStart} href={`/pms/marketing/report?week=${w.weekStart}`} aria-current={report?.weekStart === w.weekStart ? "page" : undefined}>{w.weekStart}</Link>)}
        </nav>
      )}
      {report ? (
        <article lang="el">
          <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", fontFamily: "inherit", fontSize: 15, lineHeight: 1.5 }}>{mayMoney ? report.text : REPORT_WITHHELD_EL}</pre>
          <p><small>Δημιουργήθηκε {new Intl.DateTimeFormat("el-GR", { timeZone: "Europe/Athens", dateStyle: "short", timeStyle: "short" }).format(report.createdAt)}</small></p>
        </article>
      ) : <p>Δεν υπάρχει αναφορά{week ? ` για την εβδομάδα ${week}` : ""}. Εκτελέστε την εβδομαδιαία αξιολόγηση από τον πίνακα marketing.</p>}
    </section>
  );
}
