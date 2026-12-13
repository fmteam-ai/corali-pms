// Social Manager S4 — Meta Ads (Greek first, phone-friendly). Proposals with every required field, the owner's approval
// in the Approval Center, creation on Meta always PAUSED, activation only by the owner, automatic pause, spend limits,
// insights and the Ads kill switch. Reading this page never calls Meta.
import Link from "next/link";
import { requireUser } from "@/lib/auth";
import { getPmsLang } from "@/lib/pms-lang";
import { can } from "@/lib/security/permissions";
import { adsState } from "@/lib/marketing/ads";
import { MONEY_PERMISSION, moneyFor } from "@/lib/marketing/money-visibility";
import { ADS_LEGAL_GATES, SUGGESTED_MONTHLY_LIMIT_CENTS } from "@/lib/marketing/ads-core";
import { listAssets } from "@/lib/marketing/assets";
import { getPmsSnapshot, marketingQuery } from "@/lib/marketing/pms-adapter";
import { AdsActions, AdsSettingsForm, KillSwitch, ProposalForm } from "./ads-tools";

const euro = (c: number | null) => (c === null || c === undefined ? "—" : new Intl.NumberFormat("el-GR", { style: "currency", currency: "EUR" }).format(c / 100));
const STATUS: Record<string, [string, string]> = {
  draft: ["Πρόχειρο", "Draft"], pending_approval: ["Αναμένει έγκριση", "Awaiting approval"], approved: ["Εγκρίθηκε", "Approved"], rejected: ["Απορρίφθηκε", "Rejected"],
  creating: ["Δημιουργείται στη Meta", "Creating on Meta"], uncertain: ["Αβέβαιο — έλεγχος", "Uncertain — checking"], created: ["Στη Meta σε παύση", "On Meta, paused"],
  active: ["Ενεργή", "Active"], paused: ["Σε παύση", "Paused"], ended: ["Ολοκληρώθηκε", "Ended"],
};
const MODE: Record<string, [string, string, string]> = {
  fake: ["Δοκιμαστική λειτουργία — καμία σύνδεση με τη Meta, καμία δαπάνη", "Test mode — no Meta connection, no spend", "#2e7d32"],
  sandbox: ["Sandbox λογαριασμός Meta — χωρίς πραγματική δαπάνη", "Meta sandbox account — no real spend", "#1565c0"],
  live: ["ΠΡΑΓΜΑΤΙΚΟΣ λογαριασμός διαφημίσεων — πραγματική δαπάνη", "REAL ad account — real spend", "#c0392b"],
};

export default async function MarketingAdsPage() {
  const u = await requireUser("marketing.analytics");
  const el = (await getPmsLang()) !== "en";
  const [rawState, assets, snapshot] = await Promise.all([adsState(u.ownerId), listAssets(marketingQuery, u.ownerId), getPmsSnapshot(u.ownerId, { horizonDays: 120 })]);
  // Review fix K1: spend / budgets / limits only with reports.financial (the read-only role sees «—»).
  const state = moneyFor(can(u.role, MONEY_PERMISSION, u.permissions), rawState);
  const may = (p: Parameters<typeof can>[1]) => can(u.role, p, u.permissions);
  const mayDraft = may("marketing.draft"), maySpend = may("marketing.spend"), mayStop = may("marketing.killswitch") || maySpend;
  const usable = assets.filter((a) => a.usable).map((a) => ({ id: a.id, title: a.title || `#${a.id}` }));
  const roomTypes = Object.keys(snapshot.capacity.byType).sort();
  const m = MODE[state.mode] ?? MODE.fake;
  const L = state.limits;
  return (
    <section className="revenuePage" style={{ maxWidth: 1000 }}>
      <div className="pageTitle"><div><h1>{el ? "Διαφημίσεις Meta" : "Meta ads"}</h1>
        <p>{el ? "Κάθε διαφήμιση εγκρίνεται από τον ιδιοκτήτη, δημιουργείται στη Meta σε παύση και ενεργοποιείται μόνο από τον ιδιοκτήτη. Το σύστημα μόνο σταματά διαφημίσεις — ποτέ δεν αυξάνει budget." : "Every ad is approved by the owner, created on Meta paused and activated only by the owner. The system only stops ads — it never raises a budget."}</p></div></div>

      <p role="status" style={{ border: `2px solid ${m[2]}`, borderRadius: 10, padding: 10, fontWeight: 600 }}>{el ? m[0] : m[1]}</p>
      {state.ads.killSwitch && <p role="alert" style={{ background: "#fdecea", border: "1px solid #c0392b", borderRadius: 10, padding: 10 }}>{el ? "Οι διαφημίσεις είναι σταματημένες (kill switch)." : "Ads are stopped (kill switch)."} {state.ads.killSwitchReason}</p>}

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(150px,1fr))", gap: 8, margin: "12px 0" }}>
        {[
          [el ? "Μηνιαίο όριο εφαρμογής" : "App monthly limit", L.monthlyCents ? euro(L.monthlyCents) : (el ? "Δεν έχει οριστεί (καμία διαφήμιση)" : "Not set (no ads)")],
          [el ? "Ημερήσιο όριο εφαρμογής" : "App daily limit", L.dailyCents ? euro(L.dailyCents) : "—"],
          [el ? "Δαπάνη μήνα" : "Spend this month", euro(state.spend.monthCents)],
          [el ? "Δαπάνη σήμερα" : "Spend today", euro(state.spend.todayCents)],
          [el ? "Αυτόματη παύση στο" : "Auto-pause at", `${L.nearPercent}%`],
        ].map(([k, v]) => <div key={k} style={{ padding: 10, border: "1px solid var(--border, #ddd)", borderRadius: 10 }}><small>{k}</small><div style={{ fontSize: 18, fontWeight: 700 }}>{v}</div></div>)}
      </div>
      <details><summary>{el ? "Τα τρία επίπεδα ορίων δαπάνης" : "The three spend-limit levels"}</summary>
        <ol>
          <li>{el ? `Όριο εφαρμογής: μηνιαίο (ρυθμίζεται στις «Ευκαιρίες εσόδων» από τον ιδιοκτήτη· πρόταση δοκιμής ${euro(SUGGESTED_MONTHLY_LIMIT_CENTS)}, προεπιλογή 0 = καμία διαφήμιση) και ημερήσιο (παρακάτω).` : `App limit: monthly (set by the owner under «Revenue opportunities»; trial suggestion ${euro(SUGGESTED_MONTHLY_LIMIT_CENTS)}, default 0 = no ads) and daily (below).`}</li>
          <li>{el ? "Ανά καμπάνια στη Meta: ημερήσιο budget στο ad set και spend_cap της καμπάνιας ίσο με το συνολικό εγκεκριμένο budget." : "Per campaign on Meta: daily budget on the ad set and the campaign spend_cap equal to the approved lifetime budget."}</li>
          <li>{el ? "Όριο του λογαριασμού διαφημίσεων (Account spending limit): το ορίζετε εσείς στο Meta Ads Manager → Billing → Payment settings. Προτείνεται ίσο με το μηνιαίο όριο. Η εφαρμογή δεν το αλλάζει." : "Ad account spending limit: you set it in Meta Ads Manager → Billing → Payment settings. Recommended: equal to the monthly limit. The app never changes it."}</li>
        </ol>
        <p><small>{el ? "Κλειστά μέχρι νομική έγκριση: " : "Closed until legal approval: "}{Object.entries(ADS_LEGAL_GATES).map(([k, v]) => `${k} ${v ? "✓" : "✗"}`).join(" · ")}. {el ? "Μέτρηση: κλικ στον σύνδεσμο κράτησης με cid και κρατήσεις στο PMS με το ίδιο cid." : "Measurement: clicks on the booking link with cid and PMS bookings with the same cid."}</small></p>
      </details>

      {mayStop && <KillSwitch el={el} on={state.ads.killSwitch} mayTurnOff={maySpend} />}

      <h2>{el ? "Καμπάνιες" : "Campaigns"} ({state.campaigns.length})</h2>
      {state.campaigns.length === 0 && <p>{el ? "Καμία καμπάνια ακόμη." : "No campaigns yet."}</p>}
      <div style={{ display: "grid", gap: 10 }}>
        {state.campaigns.map((c) => (
          <article key={c.id} style={{ border: "1px solid var(--border, #ddd)", borderLeft: `6px solid ${c.status === "active" ? "#c0392b" : c.status === "uncertain" ? "#e0a100" : "#7f8c8d"}`, borderRadius: 10, padding: 12 }}>
            <h3 style={{ margin: "0 0 4px" }}>{c.name} · <small>{STATUS[c.status]?.[el ? 0 : 1] ?? c.status}</small></h3>
            <ul style={{ margin: "0 0 6px", paddingLeft: 18 }}>
              <li>{el ? "Διαμονή" : "Stay"}: {c.proposal.stayFrom} → {c.proposal.stayTo} · {el ? "Προβολή" : "Running"}: {c.proposal.runFrom} → {c.proposal.runUntil}</li>
              <li>{el ? "Κοινό" : "Audience"}: {c.proposal.audience.countries.join(", ")} · {c.proposal.audience.ageMin}–{c.proposal.audience.ageMax} · {el ? "Δωμάτια" : "Rooms"}: {c.proposal.roomTypes.join(", ")}</li>
              <li>{el ? "Budget" : "Budget"}: {euro(c.proposal.dailyBudgetCents)}/{el ? "ημέρα" : "day"} · {el ? "σύνολο" : "lifetime"} {euro(c.proposal.lifetimeBudgetCents)} · {el ? "αναμενόμενο κόστος έως" : "expected cost up to"} {euro(c.proposal.expectedCostCents)}</li>
              <li>{el ? "Δαπάνη" : "Spend"}: {euro(c.spendCents)} · {el ? "εμφανίσεις" : "impressions"} {c.impressions} · clicks {c.clicks}{c.lastSyncAt ? ` · ${el ? "ενημέρωση" : "synced"} ${new Date(c.lastSyncAt).toLocaleString("el-GR")}` : ""}{c.reconcileDiffCents ? ` · ⚠ ${el ? "διαφορά" : "difference"} ${euro(c.reconcileDiffCents)}` : ""}</li>
              <li>cid: <code>{c.cid}</code> · <a href={c.proposal.landingUrl} target="_blank" rel="noreferrer">{el ? "σελίδα κράτησης" : "booking page"}</a></li>
              {c.pausedReason && <li>{el ? "Λόγος παύσης" : "Pause reason"}: {c.pausedReason}{c.pausedBy === null && c.pausedAt ? (el ? " (αυτόματα)" : " (automatic)") : ""}</li>}
              {c.lastError && <li style={{ color: "#c0392b" }}>{el ? "Τελευταίο σφάλμα" : "Last error"}: {c.lastError}</li>}
              {c.pauseRequestedAt && <li style={{ color: "#c0392b" }}>{el ? "Η παύση δεν επιβεβαιώθηκε από τη Meta — ελέγξτε το Ads Manager." : "Pause not confirmed by Meta — check Ads Manager."}</li>}
            </ul>
            {c.status === "pending_approval" && <p><small>{el ? "Εγκρίνεται από τον ιδιοκτήτη στο " : "Approved by the owner in the "}<Link href="/pms/approvals">{el ? "Κέντρο εγκρίσεων" : "Approval center"}</Link>.</small></p>}
            <AdsActions el={el} id={c.id} status={c.status} mayDraft={mayDraft} maySpend={maySpend} mayStop={mayStop} />
          </article>
        ))}
      </div>

      {mayDraft && <>
        <h2>{el ? "Νέα πρόταση καμπάνιας" : "New campaign proposal"}</h2>
        <ProposalForm el={el} assets={usable} roomTypes={roomTypes} limits={L} />
      </>}

      {maySpend && <>
        <h2>{el ? "Λογαριασμός διαφημίσεων & όρια (ιδιοκτήτης)" : "Ad account & limits (owner)"}</h2>
        <AdsSettingsForm el={el} settings={{ adAccountId: state.ads.adAccountId, pageId: state.ads.pageId, sandbox: state.ads.sandbox, tokenConfigured: state.ads.tokenConfigured, dailyLimitCents: state.ads.dailyLimitCents, nearLimitPercent: state.ads.nearLimitPercent }} />
      </>}
    </section>
  );
}
