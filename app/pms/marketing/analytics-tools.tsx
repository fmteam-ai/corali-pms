"use client";
// Social Manager S7 — dashboard actions (Greek first, one column on the phone): run the weekly review now, the A/B test
// registry (register with a fixed KPI / baseline / sample / dates / audience, start, stop, evaluate, conclude only after
// the end date with the minimum sample) and the owner's measurement settings.
import { useRouter } from "next/navigation";
import { useState } from "react";
import type { AbTest, AnalyticsSettings } from "@/lib/marketing/analytics";

const field: React.CSSProperties = { display: "grid", gap: 4, fontSize: 14 };
const grid: React.CSSProperties = { display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(150px,1fr))", gap: 8, alignItems: "end" };
const box: React.CSSProperties = { border: "1px solid var(--border, #ddd)", borderRadius: 12, padding: 12, marginTop: 12 };
const KPI: Record<string, [string, string]> = {
  bookings: ["Κρατήσεις", "Bookings"], revenue: ["Έσοδα", "Revenue"], booking_rate_per_click: ["Κρατήσεις ανά κλικ", "Bookings per click"], ctr: ["CTR (κλικ/προβολές)", "CTR (clicks/impressions)"], cpa: ["CPA (κόστος ανά κράτηση)", "CPA (cost per booking)"],
};
const STATE: Record<string, [string, string]> = {
  draft: ["Πρόχειρο", "Draft"], running: ["Σε εξέλιξη", "Running"], completed: ["Ολοκληρώθηκε", "Completed"], stopped: ["Σταμάτησε (χωρίς νικητή)", "Stopped (no winner)"],
  not_started: ["Δεν ξεκίνησε", "Not started"], too_early: ["Νωρίς — καμία πρόωρη νικήτρια", "Too early — no early winner"], insufficient_sample: ["Ανεπαρκές δείγμα", "Insufficient sample"],
  no_clear_winner: ["Χωρίς σαφή νικήτρια", "No clear winner"], winner: ["Νικήτρια παραλλαγή", "Winner"],
};

async function post(body: unknown) {
  const r = await fetch("/api/pms/marketing/analytics", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return (await r.json().catch(() => ({ ok: false, error: "FAILED" }))) as { ok: boolean; error?: string; problems?: string[]; [k: string]: unknown };
}

export function AnalyticsTools({ el, settings, tests, mayDraft, mayApprove, today }: { el: boolean; settings: AnalyticsSettings; tests: AbTest[]; mayDraft: boolean; mayApprove: boolean; today: string }) {
  const router = useRouter();
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const run = async (body: Record<string, unknown>, ok: string) => {
    setBusy(true); setMsg("");
    try {
      const j = await post(body);
      setMsg(j.ok ? ok : `${el ? "Δεν έγινε" : "Not done"}: ${j.error ?? ""}${j.problems?.length ? ` — ${j.problems.join(", ")}` : ""}`);
      if (j.ok) router.refresh();
      return j;
    } finally { setBusy(false); }
  };
  const t = (m: Record<string, [string, string]>, k: string) => m[k]?.[el ? 0 : 1] ?? k;

  // A/B form state
  const [ab, setAb] = useState({ name: "", hypothesis: "", kpi: "bookings", baselineValue: "0", minSamplePerArm: "10", startDate: today, endDate: "", audience: "", armA: "", armB: "" });
  const set = (k: keyof typeof ab) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => setAb({ ...ab, [k]: e.target.value });
  const [st, setSt] = useState({ attributionWindowDays: String(settings.attributionWindowDays), vatPercent: settings.vatPercent === null ? "" : String(settings.vatPercent), referenceOta: settings.referenceOta, minSampleBookings: String(settings.minSampleBookings) });

  return (
    <div>
      {msg && <p role="status" style={{ fontWeight: 600 }}>{msg}</p>}
      {mayDraft && (
        <button type="button" disabled={busy} onClick={() => run({ action: "weekly_review" }, el ? "Η αξιολόγηση έτρεξε: η αναφορά αποθηκεύτηκε και οι προτάσεις είναι στο Approval Center." : "Review done: report stored, proposals are in the Approval Center.")}>
          {el ? "Εκτέλεση εβδομαδιαίας αξιολόγησης τώρα" : "Run the weekly review now"}
        </button>
      )}

      <section style={box}>
        <h3 style={{ marginTop: 0 }}>{el ? "A/B tests" : "A/B tests"}</h3>
        <p><small>{el ? "Κάθε test ορίζεται πριν ξεκινήσει: KPI, baseline, διάρκεια (7–90 ημέρες), κοινό και ελάχιστο δείγμα ανά παραλλαγή. Νικήτρια δεν ανακοινώνεται πριν τη λήξη ούτε κάτω από το ελάχιστο δείγμα· την επιλέγει ο κανόνας (p < 0,05), όχι άνθρωπος." : "Each test is defined before it starts: KPI, baseline, duration (7–90 days), audience and the minimum sample per arm. No winner before the end date or under the minimum sample; the rule (p < 0.05) picks it, not a person."}</small></p>
        {tests.length === 0 ? <p>{el ? "Κανένα test." : "No tests."}</p> : (
          <ul style={{ paddingLeft: 18 }}>
            {tests.map((x) => (
              <li key={x.id} style={{ marginBottom: 6 }}>
                <b>{x.name}</b> · {t(KPI, x.kpi)} · {x.startDate}–{x.endDate} · {t(STATE, x.status)}{x.winner ? ` · ${el ? "νικήτρια" : "winner"} ${x.winner}` : ""}
                <br /><small>{el ? "Κοινό" : "Audience"}: {x.audience} · {el ? "baseline" : "baseline"} {x.baselineValue} · {el ? "ελάχιστο δείγμα" : "min sample"} {x.minSamplePerArm} · {x.arms.map((a) => `${a.key}=${a.cid}`).join(", ")}</small>
                {x.result && <><br /><small>{t(STATE, x.result.state)}{x.result.pValue !== null ? ` (p = ${x.result.pValue})` : ""}</small></>}
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 4 }}>
                  {mayDraft && x.status === "draft" && <button type="button" disabled={busy} onClick={() => run({ action: "ab_start", id: x.id }, el ? "Το test ξεκίνησε." : "Test started.")}>{el ? "Έναρξη" : "Start"}</button>}
                  {mayDraft && (x.status === "draft" || x.status === "running") && <button type="button" disabled={busy} onClick={() => run({ action: "ab_stop", id: x.id }, el ? "Το test σταμάτησε (χωρίς νικητή)." : "Test stopped (no winner).")}>{el ? "Διακοπή" : "Stop"}</button>}
                  {x.status === "running" && <button type="button" disabled={busy} onClick={async () => { const j = await run({ action: "ab_evaluate", id: x.id }, ""); const ev = j.evaluation as { state?: string; reasons?: string[] } | undefined; if (j.ok && ev) setMsg(`${t(STATE, String(ev.state))}${ev.reasons?.length ? ` — ${ev.reasons.join(", ")}` : ""}`); }}>{el ? "Αξιολόγηση" : "Evaluate"}</button>}
                  {mayApprove && x.status === "running" && <button type="button" disabled={busy} onClick={() => run({ action: "ab_conclude", id: x.id }, el ? "Το test ολοκληρώθηκε με τον κανόνα." : "Test concluded by the rule.")}>{el ? "Ολοκλήρωση" : "Conclude"}</button>}
                </div>
              </li>
            ))}
          </ul>
        )}
        {mayDraft && (
          <details>
            <summary>{el ? "Νέο test" : "New test"}</summary>
            <div style={grid}>
              <label style={field}>{el ? "Όνομα" : "Name"}<input value={ab.name} onChange={set("name")} maxLength={120} /></label>
              <label style={field}>KPI<select value={ab.kpi} onChange={set("kpi")}>{Object.keys(KPI).map((k) => <option key={k} value={k}>{t(KPI, k)}</option>)}</select></label>
              <label style={field}>{el ? "Baseline (τρέχουσα τιμή KPI)" : "Baseline (current KPI value)"}<input inputMode="decimal" value={ab.baselineValue} onChange={set("baselineValue")} /></label>
              <label style={field}>{el ? "Ελάχιστο δείγμα ανά παραλλαγή" : "Minimum sample per arm"}<input inputMode="numeric" value={ab.minSamplePerArm} onChange={set("minSamplePerArm")} /></label>
              <label style={field}>{el ? "Έναρξη" : "Start"}<input type="date" value={ab.startDate} onChange={set("startDate")} /></label>
              <label style={field}>{el ? "Λήξη" : "End"}<input type="date" value={ab.endDate} onChange={set("endDate")} /></label>
              <label style={field}>{el ? "Κοινό" : "Audience"}<input value={ab.audience} onChange={set("audience")} maxLength={300} /></label>
              <label style={field}>{el ? "cid παραλλαγής A" : "Arm A cid"}<input value={ab.armA} onChange={set("armA")} maxLength={80} /></label>
              <label style={field}>{el ? "cid παραλλαγής B" : "Arm B cid"}<input value={ab.armB} onChange={set("armB")} maxLength={80} /></label>
            </div>
            <label style={field}>{el ? "Υπόθεση" : "Hypothesis"}<textarea value={ab.hypothesis} onChange={set("hypothesis")} maxLength={500} rows={2} /></label>
            <button type="button" disabled={busy} style={{ marginTop: 8 }} onClick={() => run({
              action: "ab_create", name: ab.name, hypothesis: ab.hypothesis, kpi: ab.kpi, baselineValue: Number(ab.baselineValue), minSamplePerArm: Number(ab.minSamplePerArm),
              startDate: ab.startDate, endDate: ab.endDate, audience: ab.audience, arms: [{ key: "A", cid: ab.armA, label: "A" }, { key: "B", cid: ab.armB, label: "B" }],
            }, el ? "Το test καταχωρίστηκε (πρόχειρο)." : "Test registered (draft).")}>{el ? "Καταχώριση" : "Register"}</button>
          </details>
        )}
      </section>

      <section style={box}>
        <h3 style={{ marginTop: 0 }}>{el ? "Ρυθμίσεις μέτρησης" : "Measurement settings"}</h3>
        <p><small>{el ? "Ο ΦΠΑ % χρειάζεται για έσοδα χωρίς ΦΠΑ, ROAS και καθαρή συνεισφορά — χωρίς αυτόν εμφανίζονται ως ΑΓΝΩΣΤΑ (το ορίζει ο λογιστής σας)." : "VAT % is needed for revenue ex VAT, ROAS and net contribution — without it they show as UNKNOWN (your accountant decides it)."}</small></p>
        <div style={grid}>
          <label style={field}>{el ? "Παράθυρο απόδοσης (ημέρες)" : "Attribution window (days)"}<input inputMode="numeric" disabled={!mayApprove} value={st.attributionWindowDays} onChange={(e) => setSt({ ...st, attributionWindowDays: e.target.value })} /></label>
          <label style={field}>{el ? "ΦΠΑ διαμονής %" : "Accommodation VAT %"}<input inputMode="decimal" disabled={!mayApprove} value={st.vatPercent} placeholder={el ? "δεν έχει οριστεί" : "not set"} onChange={(e) => setSt({ ...st, vatPercent: e.target.value })} /></label>
          <label style={field}>{el ? "OTA αναφοράς" : "Reference OTA"}<input disabled={!mayApprove} value={st.referenceOta} onChange={(e) => setSt({ ...st, referenceOta: e.target.value })} /></label>
          <label style={field}>{el ? "Ελάχιστο δείγμα κρατήσεων" : "Minimum booking sample"}<input inputMode="numeric" disabled={!mayApprove} value={st.minSampleBookings} onChange={(e) => setSt({ ...st, minSampleBookings: e.target.value })} /></label>
        </div>
        {mayApprove && <button type="button" disabled={busy} style={{ marginTop: 8 }} onClick={() => run({
          action: "settings", attributionWindowDays: Number(st.attributionWindowDays), vatPercent: st.vatPercent.trim() === "" ? null : Number(st.vatPercent.replace(",", ".")), referenceOta: st.referenceOta.trim().toLowerCase(), minSampleBookings: Number(st.minSampleBookings),
        }, el ? "Οι ρυθμίσεις αποθηκεύτηκαν." : "Settings saved.")}>{el ? "Αποθήκευση" : "Save"}</button>}
      </section>
    </div>
  );
}
