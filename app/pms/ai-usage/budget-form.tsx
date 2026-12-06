"use client";
import { useState } from "react";

export function BudgetForm({ capCents, warnPercent, el }: { capCents: number | null; warnPercent: number; el: boolean }) {
  const [cap, setCap] = useState(capCents === null ? "" : (capCents / 100).toFixed(2));
  const [warn, setWarn] = useState(String(warnPercent));
  const [msg, setMsg] = useState("");
  async function save() {
    const capValue = cap.trim() === "" ? null : Math.round(Number(cap.replace(",", ".")) * 100);
    if (capValue !== null && !(Number.isFinite(capValue) && capValue >= 0)) { setMsg(el ? "Μη έγκυρο ποσό" : "Invalid amount"); return; }
    const r = await fetch("/api/pms/ai-budget", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ capCents: capValue, warnPercent: Number(warn) }) });
    const j = await r.json().catch(() => ({ ok: false }));
    setMsg(j.ok ? (el ? "Αποθηκεύτηκε" : "Saved") : `${el ? "Σφάλμα" : "Error"}: ${j.error ?? r.status}`);
    if (j.ok) location.reload();
  }
  return (
    <div className="card">
      <label>{el ? "Μηνιαίο όριο (USD, κενό = χωρίς όριο)" : "Monthly cap (USD, empty = no cap)"} <input inputMode="decimal" value={cap} onChange={(e) => setCap(e.target.value)} /></label>
      <label>{el ? "Προειδοποίηση στο (%)" : "Warn at (%)"} <input type="number" min={1} max={100} value={warn} onChange={(e) => setWarn(e.target.value)} /></label>
      <button type="button" onClick={save}>{el ? "Αποθήκευση" : "Save"}</button> {msg && <span>{msg}</span>}
    </div>
  );
}
