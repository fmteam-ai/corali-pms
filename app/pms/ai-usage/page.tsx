// Commercial 2027 §7 — Unified AI Gateway & cost control: this month's AI use per feature and the owner's monthly cap.
import { requireUser } from "@/lib/auth";
import { aiSpend, aiUsage } from "@/lib/ai-gateway";
import { getPmsLang } from "@/lib/pms-lang";
import { PRICES_AS_OF } from "../../../scripts/ai-gateway-core.mjs";
import { BudgetForm } from "./budget-form";

const usd = (micros: number) => `$${(micros / 1_000_000).toFixed(2)}`;

export default async function AiUsagePage() {
  const u = await requireUser("reports.financial");
  const el = (await getPmsLang()) !== "en";
  const [spend, rows] = await Promise.all([aiSpend(u.ownerId), aiUsage(u.ownerId)]);
  const stateText: Record<string, [string, string]> = { no_cap: ["Χωρίς όριο", "No cap"], ok: ["Εντός ορίου", "Within cap"], warn: ["Κοντά στο όριο", "Near the cap"], blocked: ["Όριο εξαντλήθηκε — οι κλήσεις AI σταματούν", "Cap reached — AI calls are stopped"] };
  const unpriced = rows.reduce((s, r) => s + r.unpriced, 0);
  return (
    <section className="revenuePage">
      <div className="pageTitle"><div><h1>{el ? "Χρήση και κόστος AI" : "AI usage and cost"}</h1>
        <p>{el ? `Εκτίμηση από τον δημοσιευμένο τιμοκατάλογο της Anthropic (${PRICES_AS_OF}). Το τιμολόγιο της Anthropic είναι η πραγματική χρέωση.` : `Estimate from Anthropic's published list prices (${PRICES_AS_OF}). Anthropic's invoice is the actual charge.`}</p></div></div>
      <p><strong>{usd(spend.spentMicros)}</strong> {el ? "αυτόν τον μήνα" : "this month"}{spend.capCents !== null ? ` / ${usd(spend.capCents * 10_000)}` : ""} — {stateText[spend.state][el ? 0 : 1]}</p>
      {unpriced > 0 && <p className="warning">{el ? `${unpriced} κλήσεις χωρίς γνωστό κόστος (σφάλμα ή streaming) — δεν περιλαμβάνονται στο ποσό.` : `${unpriced} calls without a known cost (error or streaming) — not included in the amount.`}</p>}
      <table className="table"><thead><tr><th>{el ? "Λειτουργία" : "Feature"}</th><th>{el ? "Κλήσεις" : "Calls"}</th><th>{el ? "Μπλοκαρισμένες" : "Blocked"}</th><th>{el ? "Tokens εισόδου" : "Input tokens"}</th><th>{el ? "Tokens εξόδου" : "Output tokens"}</th><th>{el ? "Κόστος (εκτ.)" : "Cost (est.)"}</th></tr></thead>
        <tbody>{rows.length ? rows.map((r) => <tr key={r.feature}><td>{r.feature}</td><td>{r.attempts}</td><td>{r.blocked}</td><td>{r.inputTokens}</td><td>{r.outputTokens}</td><td>{usd(r.costMicros)}</td></tr>)
          : <tr><td colSpan={6}>{el ? "Καμία κλήση AI αυτόν τον μήνα." : "No AI calls this month."}</td></tr>}</tbody></table>
      {u.role === "owner" ? <BudgetForm capCents={spend.capCents} warnPercent={spend.warnPercent} el={el} /> : <p>{el ? "Το όριο το ορίζει μόνο ο ιδιοκτήτης." : "Only the owner sets the cap."}</p>}
    </section>
  );
}
