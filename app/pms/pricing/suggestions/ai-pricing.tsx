"use client";
import { useState } from "react";
import type { PricingRecommendation } from "@/lib/pricing-ai-core";
import type { WebAnswer } from "@/lib/web-research";
import { AiText } from "../../ai-text";

type Line = PricingRecommendation & { key: string; on: boolean; rate: number };
const confidence = { low: "χαμηλή", medium: "μέτρια", high: "υψηλή" } as const;
const errors: Record<string, string> = {
  AI_NOT_CONFIGURED: "Δεν έχει οριστεί κλειδί Anthropic (Claude). Προσθέστε το στο ⚙️ Γενικά → Συνδέσεις.",
  TOO_MANY_REQUESTS: "Πολλές αναλύσεις σε λίγο χρόνο· δοκιμάστε ξανά αργότερα.",
  AI_UNAVAILABLE: "Ο AI δεν είναι διαθέσιμος αυτή τη στιγμή. Δοκιμάστε ξανά σε λίγο.",
  OUT_OF_RANGE: "Η τιμή είναι εκτός ορίου ±35% από την τρέχουσα. Δεν εφαρμόστηκε τίποτα. Για μεγαλύτερη αλλαγή χρησιμοποιήστε τις Τιμές σεζόν.",
  UNKNOWN_CATEGORY: "Δεν βρέθηκε τρέχουσα τιμή για αυτή την κατηγορία και τις ημερομηνίες. Δεν εφαρμόστηκε τίποτα.",
  INVALID_DATES: "Μη έγκυρες ημερομηνίες (έως 13 εβδομάδες). Δεν εφαρμόστηκε τίποτα.",
};

export function AiPricing({ aiConfigured, canApply }: { aiConfigured: boolean; canApply: boolean }) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const [summary, setSummary] = useState("");
  const [lines, setLines] = useState<Line[] | null>(null);
  const [compNights, setCompNights] = useState(0);
  const [startsOn, setStartsOn] = useState("");
  const [weeks, setWeeks] = useState(9);
  const [webSearch, setWebSearch] = useState(true);
  const [web, setWeb] = useState<WebAnswer | null>(null);
  const [period, setPeriod] = useState("");

  async function analyze() {
    setBusy(true); setMsg(webSearch ? "Ο AI ψάχνει τιμές ανταγωνισμού στο διαδίκτυο και αναλύει περίοδο και διαθεσιμότητα… (έως 3–4 λεπτά)" : "Ο AI αναλύει περίοδο, διαθεσιμότητα και ανταγωνισμό… (έως 1–2 λεπτά)");
    try {
      const r = await fetch("/api/pms/pricing-ai", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "analyze", weeks, webSearch, ...(startsOn ? { startsOn } : {}) }) });
      const d = await r.json().catch(() => ({}));
      if (!d.ok) { setMsg(`${errors[d.error] ?? errors.AI_UNAVAILABLE}${d.detail ? ` Μήνυμα Anthropic: ${d.detail}` : ""}`); return; }
      setSummary(d.summary); setCompNights(Number(d.competitorNights) || 0); setWeb(d.web ?? null); setPeriod(`${d.startsOn} → ${d.endsOn}`);
      setLines((d.recommendations as PricingRecommendation[]).map((x, i) => ({ ...x, key: `${i}`, on: x.change_percent !== 0, rate: x.recommended_rate_eur })));
      setMsg(d.recommendations.length ? "" : "Ο AI δεν προτείνει αλλαγές: οι τρέχουσες τιμές φαίνονται σωστές.");
    } catch { setMsg(errors.AI_UNAVAILABLE); } finally { setBusy(false); }
  }
  async function apply() {
    const chosen = (lines ?? []).filter((l) => l.on && l.rate > 0);
    if (!chosen.length || !confirm(`Δημιουργία ${chosen.length} τιμών περιόδου από τις προτάσεις του AI;`)) return;
    setBusy(true);
    try {
      const items = chosen.map((l) => ({ roomType: l.room_type, startsOn: l.starts_on, endsOn: l.ends_on, priceCents: Math.round(l.rate * 100), note: l.reasoning.slice(0, 300) }));
      const r = await fetch("/api/pms/pricing-ai", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "apply", items }) });
      const d = await r.json().catch(() => ({}));
      if (d.ok) { setLines((v) => (v ?? []).filter((l) => !(l.on && l.rate > 0))); setMsg(`Εφαρμόστηκαν ${d.applied} τιμές. Θα τις βρείτε στο Τιμολόγηση → Τιμές περιόδου (με όνομα «AI · …»), όπου μπορείτε να τις αλλάξετε ή να τις διαγράψετε.`); }
      else setMsg(d.error === "INVALID_INPUT" ? "Ελέγξτε τις τιμές (από €10 έως €5.000)." : errors[d.error] ? `${errors[d.error]}${d.item ? ` (${d.item.roomType} · ${d.item.startsOn} → ${d.item.endsOn})` : ""}` : "Η εφαρμογή απέτυχε.");
    } finally { setBusy(false); }
  }
  const set = (key: string, patch: Partial<Line>) => setLines((v) => (v ?? []).map((l) => (l.key === key ? { ...l, ...patch } : l)));

  return (
    <div className="aiPricing">
      <div className="aiPricingHead">
        <div>
          <h2>✨ Πρόταση τιμών με AI</h2>
          <p>Ο Claude εξετάζει για την περίοδο που διαλέγετε, ανά κατηγορία δωματίου: την εποχή στην Πάρο, την πληρότητα και τον ρυθμό κρατήσεων, την πληρότητα της ίδιας περιόδου πέρσι και τις τιμές παρόμοιων καταλυμάτων της περιοχής (από τον Rate shopper και, αν το επιλέξετε, από αναζήτηση στο διαδίκτυο). Καμία τιμή δεν αλλάζει χωρίς την έγκρισή σας και καμία πρόταση δεν απέχει πάνω από ±35% από την τρέχουσα τιμή.</p>
        </div>
        <div className="aiPricingForm">
          <label>Από<input type="date" value={startsOn} onChange={(e) => setStartsOn(e.target.value)} /></label>
          <label>Εβδομάδες<select value={weeks} onChange={(e) => setWeeks(Number(e.target.value))}>{Array.from({ length: 13 }, (_, i) => i + 1).map((n) => <option key={n} value={n}>{n}</option>)}</select></label>
          <label className="inline"><input type="checkbox" checked={webSearch} onChange={(e) => setWebSearch(e.target.checked)} /> Τιμές ανταγωνισμού από το διαδίκτυο</label>
          <button type="button" disabled={busy || !aiConfigured} onClick={analyze}>{busy ? "Ανάλυση…" : lines ? "Νέα ανάλυση" : "Ανάλυση τιμών"}</button>
        </div>
      </div>
      <small>Κενό «Από» = από σήμερα. Μπορείτε να διαλέξετε περίοδο έως ~18 μήνες μπροστά (π.χ. Μάιος 2027).</small>
      {!aiConfigured && <p className="notice">{errors.AI_NOT_CONFIGURED}</p>}
      {summary && <p className="aiSummary">{period && <b>{period}<br /></b>}<AiText text={summary} /></p>}
      {web?.error && <p className="notice">ℹ️ Η αναζήτηση στο διαδίκτυο δεν έγινε (η ανάλυση έγινε χωρίς αυτήν). Μήνυμα Anthropic: {web.error}</p>}
      {web && web.text && (
        <details className="aiResearch">
          <summary>🌐 Τιμές ανταγωνισμού από το διαδίκτυο ({web.sources.length} πηγές)</summary>
          <p><AiText text={web.text} /></p>
          {web.sources.length > 0 && <ul>{web.sources.map((x) => <li key={x.url}><a href={x.url} target="_blank" rel="noopener noreferrer">{x.title || x.url}</a></li>)}</ul>}
          <small>Ενδεικτικές τιμές όπως εμφανίζονται δημόσια· αλλάζουν συχνά.</small>
        </details>
      )}
      {lines && (
        <p><small>{compNights ? `Rate shopper: ${compNights} τιμές-νύχτες ανταγωνισμού.` : web?.text ? "Rate shopper: χωρίς τιμές για αυτές τις ημερομηνίες· χρησιμοποιήθηκε η αναζήτηση στο διαδίκτυο." : "Δεν βρέθηκαν τιμές ανταγωνισμού· ο AI βασίστηκε σε εποχή και διαθεσιμότητα. Ενεργοποιήστε την αναζήτηση στο διαδίκτυο ή προσθέστε τιμές στο Revenue analytics → Rate shopper."}</small></p>
      )}
      {lines && lines.length > 0 && (
        <>
          <div className="tableWrap"><table><thead><tr><th /><th>Τύπος</th><th>Περίοδος</th><th>Τρέχουσα</th><th>Πρόταση €/νύχτα</th><th>Αιτιολόγηση</th></tr></thead>
            <tbody>{lines.map((l) => {
              const diff = Math.round(((l.rate - l.current_rate_eur) / l.current_rate_eur) * 100);
              return (
                <tr key={l.key}>
                  <td><input type="checkbox" aria-label="Επιλογή" checked={l.on} disabled={!canApply} onChange={(e) => set(l.key, { on: e.target.checked })} /></td>
                  <td>{l.room_type}</td>
                  <td>{l.starts_on} → {l.ends_on}</td>
                  <td>€{l.current_rate_eur}</td>
                  <td><input type="number" min={10} max={5000} step={1} value={l.rate} disabled={!canApply} onChange={(e) => set(l.key, { rate: Math.round(Number(e.target.value)) })} style={{ width: "6em" }} /> <b className={diff > 0 ? "credit" : diff < 0 ? "debit" : ""}>{diff > 0 ? "+" : ""}{diff}%</b></td>
                  <td>{l.reasoning}<small>Βεβαιότητα: {confidence[l.confidence]}</small></td>
                </tr>
              );
            })}</tbody></table></div>
          {canApply && <button type="button" disabled={busy || !lines.some((l) => l.on)} onClick={apply}>Εφαρμογή επιλεγμένων</button>}
        </>
      )}
      <p className="notice" role="status">{msg}</p>
    </div>
  );
}
