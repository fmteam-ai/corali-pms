"use client";
import { useState } from "react";

// Route contract audit: every code POST /api/pms/ai-budget can answer has a text.
const ERR: Record<string, [string, string]> = {
  OWNER_ONLY: ["Μόνο ο ιδιοκτήτης αλλάζει τα όρια AI.", "Only the owner changes the AI caps."], FORBIDDEN: ["Δεν έχετε δικαίωμα.", "Not allowed."],
  UNAUTHENTICATED: ["Η σύνδεση έληξε· συνδεθείτε ξανά.", "Your session expired; sign in again."], INVALID_INPUT: ["Ελέγξτε τα πεδία.", "Check the fields."],
  INVALID_CAP: ["Μη έγκυρο όριο.", "Invalid cap."], INVALID_WARN: ["Η προειδοποίηση πρέπει να είναι 1–100 %.", "The warning must be 1–100 %."], INVALID_RATE: ["Μη έγκυρη ισοτιμία (0,1–10).", "Invalid rate (0.1–10)."],
  INVALID_FEATURE: ["Άγνωστη λειτουργία.", "Unknown feature."], INVALID_AMOUNT: ["Μη έγκυρο ποσό.", "Invalid amount."], FUTURE_MONTH: ["Ο μήνας είναι στο μέλλον.", "The month is in the future."],
  UNTRUSTED_ORIGIN: ["Το αίτημα δεν ήρθε από τη σελίδα του PMS — ανανεώστε.", "The request did not come from the PMS page — reload."], FAILED: ["Δεν αποθηκεύτηκε· δοκιμάστε ξανά.", "Not saved; try again."],
};
async function post(body: Record<string, unknown>, el: boolean, setMsg: (s: string) => void) {
  const r = await fetch("/api/pms/ai-budget", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({ ok: false }));
  setMsg(j.ok ? (el ? "Αποθηκεύτηκε" : "Saved") : `${el ? "Σφάλμα" : "Error"}: ${ERR[j.error]?.[el ? 0 : 1] ?? j.error ?? r.status}`);
  if (j.ok) location.reload();
}
const toCents = (v: string) => (v.trim() === "" ? null : Math.round(Number(v.replace(",", ".")) * 100));

export function BudgetForm({ capCents, warnPercent, eurPerUsd, el }: { capCents: number | null; warnPercent: number; eurPerUsd: number | null; el: boolean }) {
  const [cap, setCap] = useState(capCents === null ? "" : (capCents / 100).toFixed(2));
  const [warn, setWarn] = useState(String(warnPercent));
  const [rate, setRate] = useState(eurPerUsd === null ? "" : String(eurPerUsd));
  const [msg, setMsg] = useState("");
  function save() {
    const capValue = toCents(cap);
    if (capValue !== null && !(Number.isFinite(capValue) && capValue >= 0)) { setMsg(el ? "Μη έγκυρο ποσό" : "Invalid amount"); return; }
    const r = rate.trim() === "" ? null : Number(rate.replace(",", "."));
    if (r !== null && !(Number.isFinite(r) && r >= 0.1 && r <= 10)) { setMsg(el ? "Μη έγκυρη ισοτιμία" : "Invalid rate"); return; }
    void post({ action: "budget", capCents: capValue, warnPercent: Number(warn), eurPerUsd: r }, el, setMsg);
  }
  return (
    <div className="card">
      <h3>{el ? "Μηνιαίο όριο" : "Monthly cap"}</h3>
      <label>{el ? "Όριο (USD — νόμισμα χρέωσης της Anthropic· κενό = χωρίς όριο)" : "Cap (USD — Anthropic bills in USD; empty = no cap)"} <input inputMode="decimal" value={cap} onChange={(e) => setCap(e.target.value)} /></label>
      <label>{el ? "Προειδοποίηση στη σελίδα στο (%)" : "Page warning at (%)"} <input type="number" min={1} max={100} value={warn} onChange={(e) => setWarn(e.target.value)} /></label>
      <label>{el ? "€ ανά 1 USD (για ένδειξη μόνο· κενό = μόνο USD)" : "€ per 1 USD (display only; empty = USD only)"} <input inputMode="decimal" value={rate} onChange={(e) => setRate(e.target.value)} /></label>
      <p>{el ? "Ειδοποιήσεις στο PMS στο 50%, 80% και 100% του ορίου, μία φορά τον μήνα η καθεμία. Στο 100% οι κλήσεις AI σταματούν και το PMS συνεχίζει χωρίς AI." : "PMS notifications at 50%, 80% and 100% of the cap, once a month each. At 100% AI calls stop and the PMS keeps working without AI."}</p>
      <button type="button" onClick={save}>{el ? "Αποθήκευση" : "Save"}</button> {msg && <span>{msg}</span>}
    </div>
  );
}

export function FeatureCapForm({ features, el }: { features: string[]; el: boolean }) {
  const [feature, setFeature] = useState(features[0] ?? "");
  const [cap, setCap] = useState("");
  const [msg, setMsg] = useState("");
  return (
    <div className="card">
      <h3>{el ? "Όριο ανά λειτουργία" : "Cap per feature"}</h3>
      <label>{el ? "Λειτουργία" : "Feature"} <select value={feature} onChange={(e) => setFeature(e.target.value)}>{features.map((f) => <option key={f} value={f}>{f}</option>)}</select></label>
      <label>{el ? "Όριο (USD· κενό = αφαίρεση ορίου)" : "Cap (USD; empty = remove)"} <input inputMode="decimal" value={cap} onChange={(e) => setCap(e.target.value)} /></label>
      <button type="button" onClick={() => void post({ action: "feature", feature, capCents: toCents(cap) }, el, setMsg)}>{el ? "Αποθήκευση" : "Save"}</button> {msg && <span>{msg}</span>}
    </div>
  );
}

export function InvoiceForm({ el }: { el: boolean }) {
  const [month, setMonth] = useState(new Date().toISOString().slice(0, 7));
  const [amount, setAmount] = useState("");
  const [msg, setMsg] = useState("");
  return (
    <div className="card">
      <h3>{el ? "Τιμολόγιο Anthropic" : "Anthropic invoice"}</h3>
      <label>{el ? "Μήνας" : "Month"} <input type="month" value={month} onChange={(e) => setMonth(e.target.value)} /></label>
      <label>{el ? "Ποσό τιμολογίου (USD)" : "Invoice amount (USD)"} <input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} /></label>
      <button type="button" onClick={() => { const c = toCents(amount); if (c === null || !(c >= 0)) { setMsg(el ? "Μη έγκυρο ποσό" : "Invalid amount"); return; } void post({ action: "invoice", month, invoicedCents: c }, el, setMsg); }}>{el ? "Καταχώριση" : "Record"}</button> {msg && <span>{msg}</span>}
    </div>
  );
}
