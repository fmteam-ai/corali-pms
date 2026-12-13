// Social Manager S7 — Owner commercial dashboard (Greek first, mobile-first: one column on a phone, cards on wider
// screens). Pending approvals, proposed actions, scheduled posts / campaigns, spend vs limits, sales results (ATTRIBUTED
// and INCREMENTAL shown separately, never mixed), net contribution, opportunity alerts and every kill switch.
// Reading this page calls no platform and changes nothing.
import Link from "next/link";
import type { ReactNode } from "react";
import { requireUser } from "@/lib/auth";
import { getPmsLang } from "@/lib/pms-lang";
import { can } from "@/lib/security/permissions";
import { dashboardState } from "@/lib/marketing/analytics-app";
import { MONEY_PERMISSION, moneyFor } from "@/lib/marketing/money-visibility";
import { AnalyticsTools } from "./analytics-tools";

const euro = (c: number | null | undefined) => (c === null || c === undefined ? "ΑΓΝΩΣΤΟ" : new Intl.NumberFormat("el-GR", { style: "currency", currency: "EUR" }).format(c / 100));
const athens = (ms: number) => new Intl.DateTimeFormat("el-GR", { timeZone: "Europe/Athens", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }).format(ms);
const REASON: Record<string, [string, string]> = {
  VAT_NOT_SET: ["δεν έχει οριστεί ΦΠΑ %", "VAT % not set"], AI_EUR_RATE_NOT_SET: ["λείπει η ισοτιμία €/$ του AI", "AI €/$ rate missing"],
  COMMISSION_UNKNOWN: ["άγνωστη προμήθεια καναλιού", "channel commission unknown"], COMMISSION_ASSUMED: ["προμήθεια κατ' εκτίμηση", "commission assumed"], COSTS_NOT_SET: ["μεταβλητό κόστος δεν έχει οριστεί", "variable costs not set"],
};
const INC: Record<string, [string, string]> = {
  not_measurable: ["δεν μετριέται", "not measurable"], insufficient_sample: ["ανεπαρκές δείγμα", "insufficient sample"], inconclusive: ["χωρίς σαφές αποτέλεσμα", "inconclusive"],
  positive: ["θετική", "positive"], negative: ["αρνητική", "negative"],
};

function Card({ title, children, id }: { title: string; children: ReactNode; id?: string }) {
  return <section id={id} style={{ border: "1px solid var(--border, #ddd)", borderRadius: 12, padding: 12, minWidth: 0 }}><h2 style={{ fontSize: 17, margin: "0 0 8px" }}>{title}</h2>{children}</section>;
}
function Stat({ k, v, hint }: { k: string; v: ReactNode; hint?: string }) {
  return <div style={{ padding: 8, border: "1px solid var(--border, #eee)", borderRadius: 10 }}><small>{k}</small><div style={{ fontSize: 18, fontWeight: 700, overflowWrap: "anywhere" }}>{v}</div>{hint && <small style={{ opacity: 0.75 }}>{hint}</small>}</div>;
}
const grid = { display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(140px,1fr))", gap: 8 } as const;
const unavailable = (el: boolean) => <p style={{ opacity: 0.7 }}>{el ? "Μη διαθέσιμο αυτή τη στιγμή." : "Unavailable right now."}</p>;

export default async function MarketingDashboardPage() {
  const u = await requireUser("marketing.analytics");
  const el = (await getPmsLang()) !== "en";
  // Review fix K1: amounts (revenue, ROAS, spend, budgets) only with reports.financial; otherwise shown as «ΑΓΝΩΣΤΟ».
  const s = moneyFor(can(u.role, MONEY_PERMISSION, u.permissions), await dashboardState(u, el ? "el" : "en"));
  const may = (p: Parameters<typeof can>[1]) => can(u.role, p, u.permissions);
  const t = (x: [string, string] | undefined, fallback: string) => (x ? (el ? x[0] : x[1]) : fallback);
  const m7 = s.last7, m30 = s.last30, k = s.kill;
  const pendingProposals = (s.proposals ?? []).filter((p) => p.status === "pending");
  return (
    <section style={{ maxWidth: 1100 }}>
      <div className="pageTitle"><div>
        <h1>{el ? "Marketing — πίνακας ιδιοκτήτη" : "Marketing — owner dashboard"}</h1>
        <p>{el ? "Αποτελέσματα, δαπάνες και ό,τι περιμένει απόφασή σας. Τα αποδιδόμενα αποτελέσματα και η πρόσθετη ζήτηση εμφανίζονται χωριστά. Η εφαρμογή μόνο προτείνει: δεν αυξάνει budget και δεν ενεργεί μόνη της." : "Results, spend and what waits for your decision. Attributed results and incremental demand are shown separately. The app only proposes: it never raises a budget or acts on its own."}</p>
      </div></div>

      {k && (k.all || k.ads.stopped || k.inbox.autoSendStoppedAll || Object.values(k.publisher).some(Boolean)) && (
        <p role="alert" style={{ background: "#fdecea", border: "1px solid #c0392b", borderRadius: 10, padding: 10, fontWeight: 600 }}>
          {k.all ? (el ? "ΟΛΑ τα αυτόματα marketing είναι σταματημένα (kill switch «όλα»)." : "ALL marketing automation is stopped (kill switch «all»).") : (el ? "Ορισμένα κανάλια είναι σταματημένα — δείτε «Kill switches»." : "Some channels are stopped — see «Kill switches».")}
        </p>
      )}

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(min(100%,320px),1fr))", gap: 12 }}>
        <Card title={el ? "Περιμένουν έγκριση" : "Pending approvals"}>
          {s.approvals === null ? unavailable(el) : s.approvals.length === 0 ? <p>{el ? "Τίποτα δεν περιμένει." : "Nothing is waiting."}</p> : (
            <ul style={{ paddingLeft: 18, margin: 0 }}>{s.approvals.map((a) => <li key={a.key}><Link href={a.href}>{a.label}</Link>: <b>{a.error ? "?" : a.count}</b>{a.ageHours !== null ? <small> · {el ? `παλαιότερο ${a.ageHours} ώρες` : `oldest ${a.ageHours} h`}</small> : null}</li>)}</ul>
          )}
          <p style={{ marginBottom: 0 }}><Link href="/pms/approvals">{el ? "Άνοιγμα Approval Center →" : "Open the Approval Center →"}</Link></p>
        </Card>

        <Card title={el ? "Προτεινόμενες ενέργειες (εβδομαδιαία αξιολόγηση)" : "Proposed actions (weekly review)"}>
          {s.proposals === null ? unavailable(el) : pendingProposals.length === 0 ? <p>{el ? "Καμία εκκρεμής πρόταση." : "No pending proposal."}</p> : (
            <ul style={{ paddingLeft: 18, margin: 0 }}>{pendingProposals.slice(0, 6).map((p) => <li key={p.id}><b>[{p.kind}]</b> {el ? p.titleEl : p.titleEn}<details><summary>{el ? "Σκεπτικό & αβεβαιότητα" : "Reasoning & uncertainty"}</summary><p>{p.reasoningEl}</p><p><i>{p.uncertaintyEl}</i></p></details></li>)}</ul>
          )}
          <p style={{ marginBottom: 0 }}><small>{el ? "Η έγκριση στο Approval Center καταγράφει μόνο την απόφασή σας· την ενέργεια την κάνετε εσείς στο αντίστοιχο εργαλείο." : "Approving in the Approval Center only records your decision; you take the action in the relevant tool."}</small></p>
        </Card>

        <Card title={el ? "Δαπάνη έναντι ορίων" : "Spend vs limits"}>
          {s.spend === null ? unavailable(el) : (
            <div style={grid}>
              <Stat k={el ? "Σήμερα" : "Today"} v={euro(s.spend.spend.todayCents)} hint={s.spend.limits.dailyCents ? `${el ? "όριο" : "limit"} ${euro(s.spend.limits.dailyCents)} (${s.spend.todayPercent ?? 0}%)` : (el ? "χωρίς ημερήσιο όριο" : "no daily limit")} />
              <Stat k={el ? "Μήνας" : "Month"} v={euro(s.spend.spend.monthCents)} hint={s.spend.limitSet ? `${el ? "όριο" : "limit"} ${euro(s.spend.limits.monthlyCents)} (${s.spend.monthPercent ?? 0}%)` : (el ? "όριο 0 = καμία διαφήμιση" : "limit 0 = no ads")} />
              <Stat k={el ? "AI κόστος (μήνας)" : "AI cost (month)"} v={s.ai && s.ai.spentMicros !== null ? `$${(s.ai.spentMicros / 1_000_000).toFixed(2)}` : "—"} hint={s.ai?.capCents ? `${el ? "όριο" : "cap"} ${euro(s.ai.capCents)}` : undefined} />
            </div>
          )}
          <p style={{ marginBottom: 0 }}><Link href="/pms/marketing/ads">{el ? "Διαφημίσεις Meta →" : "Meta ads →"}</Link></p>
        </Card>

        <Card title={el ? "Kill switches (όλες οι πηγές)" : "Kill switches (every source)"} id="kill">
          {k === null ? unavailable(el) : (
            <>
              <ul style={{ paddingLeft: 18, margin: 0 }}>
                <li>{el ? "Όλα" : "All"}: <b>{k.all ? (el ? "ΣΤΑΜΑΤΗΜΕΝΑ" : "STOPPED") : (el ? "σε λειτουργία" : "running")}</b></li>
                <li>{el ? "Διαφημίσεις Meta" : "Meta ads"}: <b>{k.ads.stopped ? (el ? "ΣΤΑΜΑΤΗΜΕΝΕΣ" : "STOPPED") : (el ? "σε λειτουργία" : "running")}</b>{k.ads.by.length ? <small> ({k.ads.by.map((b) => `${b.source}:${b.key}`).join(", ")})</small> : null}</li>
                <li>{el ? "Αυτόματες απαντήσεις inbox" : "Inbox auto-replies"}: <b>{k.inbox.autoSendStoppedAll || k.all ? (el ? "ΣΤΑΜΑΤΗΜΕΝΕΣ" : "STOPPED") : k.inbox.activationStep === 1 ? (el ? "μόνο προτάσεις (βήμα 1)" : "suggestions only (step 1)") : `${el ? "βήμα" : "step"} ${k.inbox.activationStep}`}</b>
                  {" "}<small>{Object.entries(k.inbox.byPlatform).map(([p, v]) => `${p} ${v ? "■" : "□"}`).join(" · ")}</small></li>
                <li>{el ? "Δημοσιεύσεις" : "Publishing"}: <small>{Object.entries(k.publisher).map(([p, v]) => `${p} ${v ? (el ? "σταματ." : "stopped") : "ok"}`).join(" · ")}</small></li>
                {k.campaigns.length > 0 && <li>{el ? "Καμπάνιες" : "Campaigns"}: {k.campaigns.map((c) => c.key).join(", ")}</li>}
              </ul>
              <p style={{ marginBottom: 0 }}><small>{el ? "Μία πηγή αλήθειας: οι διακόπτες του Ημερολογίου (marketing_kill_switches). Το «όλα» σταματά δημοσιεύσεις, διαφημίσεις και αυτόματες απαντήσεις· ο διακόπτης των διαφημίσεων είναι καθρέφτης του «ads»." : "One source of truth: the Calendar switches (marketing_kill_switches). «All» stops publishing, ads and auto-replies; the ads switch mirrors «ads»."}</small> <Link href="/pms/marketing/calendar">{el ? "Διακόπτες →" : "Switches →"}</Link></p>
            </>
          )}
        </Card>

        <Card title={el ? "Προγραμματισμένα" : "Scheduled"}>
          {s.scheduled === null ? unavailable(el) : (
            <>
              <b>{el ? "Αναρτήσεις" : "Posts"} ({s.scheduled.posts.length})</b>
              <ul style={{ paddingLeft: 18 }}>{s.scheduled.posts.slice(0, 6).map((p) => <li key={p.id}>{p.scheduledAt ? athens(p.scheduledAt) : "—"} · {p.format} · {p.status} — {p.caption}</li>)}</ul>
              <b>{el ? "Καμπάνιες διαφήμισης" : "Ad campaigns"} ({s.scheduled.campaigns.length})</b>
              <ul style={{ paddingLeft: 18, marginBottom: 0 }}>{s.scheduled.campaigns.slice(0, 6).map((c) => <li key={c.id}>{c.name} · {c.status} · {c.runFrom}–{c.runUntil}</li>)}</ul>
            </>
          )}
        </Card>

        <Card title={el ? "Ευκαιρίες" : "Opportunity alerts"}>
          {s.alerts === null ? unavailable(el) : s.alerts.length === 0 ? <p>{el ? "Καμία ειδοποίηση." : "No alerts."}</p> : (
            <ul style={{ paddingLeft: 18, margin: 0 }}>{s.alerts.map((a) => <li key={a.id}><Link href={a.href}>{a.title}</Link><br /><small>{a.body}</small></li>)}</ul>
          )}
        </Card>
      </div>

      <h2 style={{ marginTop: 20 }}>{el ? "Αποτελέσματα πωλήσεων — ΑΠΟΔΙΔΟΜΕΝΑ" : "Sales results — ATTRIBUTED"}</h2>
      <p><small>{s.rule}</small></p>
      {[[el ? "Τελευταίες 7 ημέρες" : "Last 7 days", m7], [el ? "Τελευταίες 30 ημέρες" : "Last 30 days", m30]].map(([label, m]) => {
        const x = m as typeof m7;
        return (
          <Card key={String(label)} title={String(label)}>
            {x === null ? unavailable(el) : (
              <>
                <div style={grid}>
                  <Stat k={el ? "Leads / ερωτήματα" : "Leads / inquiries"} v={x.funnel.leads} hint={`${el ? "με κράτηση" : "booked"} ${x.funnel.leadsBooked}`} />
                  <Stat k={el ? "Επισκέψεις μηχανής κρατήσεων" : "Booking-engine visits"} v="ΑΓΝΩΣΤΟ" hint={el ? "δεν καταγράφονται" : "not tracked"} />
                  <Stat k={el ? "Checkout (με καμπάνια)" : "Checkouts (with campaign)"} v={`${x.funnel.checkoutSessions} (${x.funnel.checkoutSessionsAttributed})`} />
                  <Stat k={el ? "Μετατροπή checkout→κράτηση" : "Checkout→booking"} v={x.funnel.checkoutSessionsAttributed ? `${Math.round((x.totals.confirmed / x.funnel.checkoutSessionsAttributed) * 1000) / 10}%` : "—"} />
                  <Stat k={el ? "Επιβεβαιωμένες / ακυρωμένες" : "Confirmed / cancelled"} v={`${x.totals.confirmed} / ${x.totals.cancelled}`} hint={`${el ? "ακυρώσεις παλαιότερων" : "earlier cancelled"}: ${x.totals.reconciledCancellations}`} />
                  <Stat k={el ? "Έσοδα (χωρίς ΦΠΑ)" : "Revenue (ex VAT)"} v={euro(x.totals.revenueCents)} hint={x.totals.revenueExVatCents === null ? (el ? "χωρίς ΦΠΑ: ΑΓΝΩΣΤΟ" : "ex VAT: UNKNOWN") : `${el ? "χωρίς ΦΠΑ" : "ex VAT"} ${euro(x.totals.revenueExVatCents)}`} />
                  <Stat k={el ? "Δαπάνη / CPA" : "Spend / CPA"} v={euro(x.totals.spendCents)} hint={`CPA ${x.totals.cpaCents === null ? "—" : euro(x.totals.cpaCents)}`} />
                  <Stat k="ROAS" v={x.totals.roas ?? "—"} />
                  <Stat k={el ? "Καθαρή συνεισφορά" : "Net contribution"} v={x.net.known ? euro(x.net.cents) : "ΑΓΝΩΣΤΗ"} hint={x.net.known ? x.net.warnings.map((w) => t(REASON[w], w)).join(", ") : x.net.reasons.map((r) => t(REASON[r], r)).join(", ")} />
                  <Stat k={el ? "Εξοικονόμηση προμήθειας OTA" : "OTA commission saved"} v={euro(x.saved.cents)} hint={`${x.saved.bookings} ${el ? "απευθείας" : "direct"} · ${x.saved.referenceOta}${x.saved.percent !== null ? ` ${x.saved.percent}%` : ""} · ${x.saved.basis}`} />
                </div>
                {x.campaigns.length > 0 && (
                  <div style={{ overflowX: "auto", marginTop: 8 }}>
                    <table style={{ width: "100%", fontSize: 14 }}>
                      <thead><tr><th align="left">{el ? "Καμπάνια (cid)" : "Campaign (cid)"}</th><th>{el ? "Επιβ." : "Conf."}</th><th>{el ? "Ακυρ." : "Canc."}</th><th>{el ? "Έσοδα" : "Revenue"}</th><th>{el ? "Δαπάνη" : "Spend"}</th><th>CPA</th><th>ROAS</th></tr></thead>
                      <tbody>{x.campaigns.map((c) => <tr key={c.campaign}><td>{c.name}{c.flags.length ? <small> [{c.flags.map((f) => t(REASON[f], f)).join(", ")}]</small> : null}</td><td align="center">{c.confirmed}</td><td align="center">{c.cancelled}</td><td align="right">{euro(c.revenueCents)}</td><td align="right">{euro(c.spendCents)}</td><td align="right">{c.cpaCents === null ? "—" : euro(c.cpaCents)}</td><td align="right">{c.roas ?? "—"}</td></tr>)}</tbody>
                    </table>
                  </div>
                )}
              </>
            )}
          </Card>
        );
      })}

      <h2 style={{ marginTop: 20 }}>{el ? "Πρόσθετη ζήτηση (INCREMENTAL) — χωριστά" : "Incremental demand — separately"}</h2>
      <p><small>{el ? "Μόνο έναντι baseline (ίδια περίοδος πέρσι, ρυθμός πριν την καμπάνια) ή ομάδας ελέγχου, πάντα με διάστημα 95% και μέγεθος δείγματος. Κάτω από το ελάχιστο δείγμα δεν δίνεται αριθμός." : "Only against a baseline (same period last year, pre-campaign pace) or a holdout, always with a 95% interval and the sample size. Under the minimum sample no number is given."}</small></p>
      <Card title={el ? "Καμπάνιες τελευταίων 30 ημερών" : "Campaigns of the last 30 days"}>
        {s.incremental === null ? unavailable(el) : s.incremental.length === 0 ? <p>{el ? "Καμία καμπάνια διαφήμισης — δεν μετριέται." : "No ad campaign — not measured."}</p> : (
          <ul style={{ paddingLeft: 18, margin: 0 }}>{s.incremental.map((r) => <li key={r.campaign}><b>{r.name}</b>{[[el ? "πέρσι" : "STLY", r.stly], [el ? "πριν" : "pre", r.pre]].map(([l, i]) => {
            const v = i as typeof r.stly;
            return <div key={String(l)}><small>{String(l)}: {t(INC[v.status], v.status)}{v.lift !== null && v.ci95 ? ` · ${v.lift} (95%: ${v.ci95[0]} … ${v.ci95[1]})` : ""} · {el ? "δείγμα" : "sample"} {v.sample}/{v.minSample}</small></div>;
          })}</li>)}</ul>
        )}
      </Card>

      <h2 style={{ marginTop: 20 }}>{el ? "Εβδομαδιαία αναφορά, A/B tests & ρυθμίσεις μέτρησης" : "Weekly report, A/B tests & measurement settings"}</h2>
      <p>{s.report ? <Link href={`/pms/marketing/report?week=${s.report.weekStart}`}>{el ? `Αναφορά εβδομάδας ${s.report.weekStart} – ${s.report.weekEnd} →` : `Report for ${s.report.weekStart} – ${s.report.weekEnd} →`}</Link> : (el ? "Δεν υπάρχει ακόμη αναφορά." : "No report yet.")}</p>
      <AnalyticsTools el={el} settings={s.settings} tests={s.tests ?? []} mayDraft={may("marketing.draft")} mayApprove={may("marketing.approve")} today={s.today} />
    </section>
  );
}
