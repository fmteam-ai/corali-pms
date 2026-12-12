// Commercial 2027 §7 / Directive §5 — Unified AI Gateway & cost control: this month's AI use per feature, the owner's
// monthly and per-feature caps, € equivalent (owner's own rate), and estimate vs Anthropic's invoice per month.
import { requireUser } from "@/lib/auth";
import { aiRecon, aiSpend, aiUsage } from "@/lib/ai-gateway";
import { getPmsLang } from "@/lib/pms-lang";
import { PRICES_AS_OF } from "../../../scripts/ai-gateway-core.mjs";
import { BudgetForm, FeatureCapForm, InvoiceForm } from "./budget-form";

/** Every feature name passed to aiClient / dbGatewayFetch (tests/ai-gateway.test.ts keeps the list honest). */
const FEATURES = ["guest_assistant", "pms_assistant", "tv_assistant", "pricing_ai", "translate", "staff_voice", "guest_message_draft", "sales_advisor", "marketing_inbox", "marketing_content"];

const usd = (micros: number) => `$${(micros / 1_000_000).toFixed(2)}`;

export default async function AiUsagePage() {
  const u = await requireUser("reports.financial");
  const el = (await getPmsLang()) !== "en";
  const [spend, rows, recon] = await Promise.all([aiSpend(u.ownerId), aiUsage(u.ownerId), aiRecon(u.ownerId, 6)]);
  const eur = (micros: number) => (spend.eurPerUsd ? ` ≈ €${((micros / 1_000_000) * spend.eurPerUsd).toFixed(2)}` : "");
  const stateText: Record<string, [string, string]> = { no_cap: ["Χωρίς όριο", "No cap"], ok: ["Εντός ορίου", "Within cap"], warn: ["Κοντά στο όριο", "Near the cap"], blocked: ["Όριο εξαντλήθηκε — οι κλήσεις AI σταματούν, το PMS λειτουργεί χωρίς AI", "Cap reached — AI calls are stopped, the PMS works without AI"] };
  const unpriced = rows.reduce((s, r) => s + r.unpriced, 0);
  const month = (ms: number) => new Date(ms).toISOString().slice(0, 7);
  return (
    <section className="revenuePage">
      <div className="pageTitle"><div><h1>{el ? "Χρήση και κόστος AI" : "AI usage and cost"}</h1>
        <p>{el ? `Εκτίμηση από τον δημοσιευμένο τιμοκατάλογο της Anthropic (${PRICES_AS_OF}). Το τιμολόγιο της Anthropic είναι η πραγματική χρέωση.` : `Estimate from Anthropic's published list prices (${PRICES_AS_OF}). Anthropic's invoice is the actual charge.`}</p></div></div>
      <p><strong>{usd(spend.spentMicros)}{eur(spend.spentMicros)}</strong> {el ? "αυτόν τον μήνα" : "this month"}{spend.capCents !== null ? ` / ${usd(spend.capCents * 10_000)}${eur(spend.capCents * 10_000)}` : ""} — {stateText[spend.state][el ? 0 : 1]}</p>
      {spend.eurPerUsd && spend.eurRateSetAt && <p>{el ? `€: ένδειξη με την ισοτιμία ${spend.eurPerUsd} που ορίσατε στις ${new Date(spend.eurRateSetAt).toISOString().slice(0, 10)}· το όριο και η χρέωση είναι σε USD.` : `€: shown at the rate ${spend.eurPerUsd} you set on ${new Date(spend.eurRateSetAt).toISOString().slice(0, 10)}; the cap and the bill are in USD.`}</p>}
      {spend.heldMicros > 0 && <p className="warning">{el ? `${usd(spend.heldMicros)} μετρούν με τη μέγιστη εκτίμηση: κλήσεις χωρίς γνωστό κόστος (σφάλμα, streaming) ή σε εξέλιξη/διακομμένες (${spend.openReservations}).` : `${usd(spend.heldMicros)} counted at the worst-case estimate: calls with unknown cost (error, streaming) or in progress/interrupted (${spend.openReservations}).`}</p>}
      {unpriced > 0 && <p>{el ? `${unpriced} κλήσεις χωρίς μετρημένο κόστος.` : `${unpriced} calls without a measured cost.`}</p>}
      <table className="table"><thead><tr><th>{el ? "Λειτουργία" : "Feature"}</th><th>{el ? "Κλήσεις" : "Calls"}</th><th>{el ? "Μπλοκαρισμένες" : "Blocked"}</th><th>{el ? "Tokens εισόδου" : "Input tokens"}</th><th>{el ? "Tokens εξόδου" : "Output tokens"}</th><th>{el ? "Κόστος (εκτ.)" : "Cost (est.)"}</th><th>{el ? "Όριο λειτουργίας" : "Feature cap"}</th></tr></thead>
        <tbody>{rows.length ? rows.map((r) => <tr key={r.feature}><td>{r.feature}</td><td>{r.attempts}</td><td>{r.blocked}</td><td>{r.inputTokens}</td><td>{r.outputTokens}</td><td>{usd(r.costMicros + r.heldMicros)}</td><td>{r.capCents === null ? "—" : usd(r.capCents * 10_000)}</td></tr>)
          : <tr><td colSpan={7}>{el ? "Καμία κλήση AI αυτόν τον μήνα." : "No AI calls this month."}</td></tr>}</tbody></table>
      <h2>{el ? "Εκτίμηση έναντι τιμολογίου" : "Estimate vs invoice"}</h2>
      <table className="table"><thead><tr><th>{el ? "Μήνας" : "Month"}</th><th>{el ? "Εκτίμηση" : "Estimate"}</th><th>{el ? "Τιμολόγιο" : "Invoice"}</th><th>{el ? "Διαφορά" : "Difference"}</th></tr></thead>
        <tbody>{recon.map((m) => <tr key={m.monthStart}><td>{month(m.monthStart)}</td><td>{usd(m.estimateMicros)}</td><td>{m.invoiceMicros === null ? (el ? "δεν καταχωρίστηκε" : "not entered") : usd(m.invoiceMicros)}</td><td>{m.differencePercent === null ? "—" : `${m.differencePercent > 0 ? "+" : ""}${m.differencePercent}%`}</td></tr>)}</tbody></table>
      {u.role === "owner" ? <>
        <BudgetForm capCents={spend.capCents} warnPercent={spend.warnPercent} eurPerUsd={spend.eurPerUsd} el={el} />
        <FeatureCapForm features={FEATURES} el={el} />
        <InvoiceForm el={el} />
      </> : <p>{el ? "Τα όρια τα ορίζει μόνο ο ιδιοκτήτης." : "Only the owner sets the caps."}</p>}
    </section>
  );
}
