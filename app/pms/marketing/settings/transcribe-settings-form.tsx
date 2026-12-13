"use client";
// «Αυτόματοι υπότιτλοι» settings form (owner). The key field is write-only: it starts empty, a stored key shows as
// «ορίστηκε ✓», empty on save keeps it. Nothing here ever receives the key back from the server.
import { useRouter } from "next/navigation";
import { useState } from "react";

type Settings = { enabled: boolean; provider: "fake" | "openai"; model: string; endpointHost: string; keyConfigured: boolean; priceMicrosPerMin: number; capCents: number };
const field: React.CSSProperties = { display: "grid", gap: 4, fontSize: 14 };
const grid: React.CSSProperties = { display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(min(100%,200px),1fr))", gap: 10, alignItems: "end" };
const ERR: Record<string, [string, string]> = {
  KEY_REQUIRED: ["Για ενεργοποίηση χρειάζεται κλειδί API.", "An API key is needed to switch it on."],
  CAP_REQUIRED: ["Για ενεργοποίηση ορίστε μηνιαίο όριο μεγαλύτερο από 0.", "Set a monthly cap above 0 to switch it on."],
  INVALID_HOST: ["Μη έγκυρη διεύθυνση υπηρεσίας (μόνο όνομα, π.χ. api.openai.com).", "Invalid service host (name only, e.g. api.openai.com)."],
  KEY_REENTRY_REQUIRED: ["Για άλλη διεύθυνση υπηρεσίας πληκτρολογήστε ξανά το κλειδί API (το αποθηκευμένο δεν στέλνεται αλλού).", "For another service host type the API key again (the stored key is never sent elsewhere)."],
  INVALID_KEY: ["Μη έγκυρο κλειδί.", "Invalid key."],
  INVALID_MODEL: ["Μη υποστηριζόμενο μοντέλο.", "Unsupported model."],
  INVALID_PRICE: ["Μη έγκυρη τιμή ανά λεπτό.", "Invalid price per minute."],
  NO_ENCRYPTION_KEY: ["Ο server δεν έχει κλειδί κρυπτογράφησης (PMS_DOCUMENT_KEY): το κλειδί δεν αποθηκεύτηκε.", "The server has no encryption key (PMS_DOCUMENT_KEY): the key was not stored."],
  FORBIDDEN: ["Μόνο ο ιδιοκτήτης αλλάζει αυτή τη ρύθμιση.", "Only the owner changes this setting."],
  // Route contract audit: the remaining codes of PUT /api/pms/marketing/transcribe/settings.
  INVALID_CAP: ["Μη έγκυρο μηνιαίο όριο.", "Invalid monthly cap."],
  INVALID_INPUT: ["Ελέγξτε τα πεδία.", "Check the fields."],
  UNAUTHENTICATED: ["Η σύνδεση έληξε· συνδεθείτε ξανά.", "Your session expired; sign in again."],
  UNTRUSTED_ORIGIN: ["Το αίτημα δεν ήρθε από τη σελίδα του PMS — ανανεώστε.", "The request did not come from the PMS page — reload."],
  FAILED: ["Δεν αποθηκεύτηκε· δοκιμάστε ξανά.", "Not saved; try again."],
};

export function TranscribeSettingsForm({ el, settings, eurPerUsd, priceAsOf }: { el: boolean; settings: Settings; eurPerUsd: number | null; priceAsOf: string }) {
  const router = useRouter();
  const [v, setV] = useState({ enabled: settings.enabled, provider: settings.provider, host: settings.endpointHost, key: "", capUsd: settings.capCents / 100, priceUsd: settings.priceMicrosPerMin / 1_000_000 });
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const perMinEur = eurPerUsd ? (v.priceUsd * eurPerUsd).toFixed(4) : null;
  async function save(extra: Record<string, unknown> = {}) {
    setBusy(true); setMsg("");
    try {
      const body = { enabled: v.enabled, provider: v.provider, endpointHost: v.host.trim(), capCents: Math.round(v.capUsd * 100), priceMicrosPerMin: Math.round(v.priceUsd * 1_000_000), ...(v.key.trim() ? { apiKey: v.key.trim() } : {}), ...extra };
      const r = await fetch("/api/pms/marketing/transcribe/settings", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const j = (await r.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      setV((x) => ({ ...x, key: "" }));
      if (!j.ok) { setMsg(ERR[j.error ?? ""]?.[el ? 0 : 1] ?? j.error ?? "?"); return; }
      setMsg(el ? "Αποθηκεύτηκε." : "Saved.");
      router.refresh();
    } finally { setBusy(false); }
  }
  return (
    <div style={{ display: "grid", gap: 10 }}>
      <p role="status" style={{ margin: 0, fontWeight: 600, color: settings.enabled ? "#2e7d32" : "#555" }}>
        {settings.enabled ? (el ? "Κατάσταση: ΕΝΕΡΓΟ" : "Status: ON") : (el ? "Κατάσταση: ΑΝΕΝΕΡΓΟ (καμία χρέωση)" : "Status: OFF (no charges)")}
      </p>
      <div style={grid}>
        <label style={field}>{el ? "Υπηρεσία" : "Service"}
          <select value={v.provider} onChange={(e) => setV({ ...v, provider: e.target.value as Settings["provider"], priceUsd: e.target.value === "openai" && v.priceUsd === 0 ? 0.006 : v.priceUsd })}>
            <option value="openai">OpenAI Whisper (whisper-1)</option>
            <option value="fake">{el ? "Δοκιμαστική (ψεύτικο κείμενο, χωρίς χρέωση)" : "Test (fake text, no charge)"}</option>
          </select>
        </label>
        <label style={field}>{el ? "Κλειδί API" : "API key"} {settings.keyConfigured ? (el ? "— ορίστηκε ✓" : "— set ✓") : (el ? "— δεν έχει οριστεί" : "— not set")}
          <input type="password" autoComplete="new-password" spellCheck={false} value={v.key} placeholder={settings.keyConfigured ? (el ? "κενό = διατήρηση" : "empty keeps it") : "sk-…"} onChange={(e) => setV({ ...v, key: e.target.value })} />
        </label>
        <label style={field}>{el ? "Μηνιαίο όριο ($, 0 = κλειστό)" : "Monthly cap ($, 0 = off)"}
          <input type="number" min={0} step={0.5} value={v.capUsd} onChange={(e) => setV({ ...v, capUsd: Math.max(0, Number(e.target.value) || 0) })} />
        </label>
        <label style={field}>{el ? `Τιμή ανά λεπτό ($, τιμοκατάλογος ${priceAsOf})` : `Price per minute ($, list ${priceAsOf})`}
          <input type="number" min={0} step={0.001} value={v.priceUsd} onChange={(e) => setV({ ...v, priceUsd: Math.max(0, Number(e.target.value) || 0) })} />
          {perMinEur && <small>≈ {perMinEur} € / {el ? "λεπτό" : "min"}</small>}
        </label>
        <label style={field}>{el ? "Διεύθυνση υπηρεσίας" : "Service host"}
          <input value={v.host} maxLength={253} onChange={(e) => setV({ ...v, host: e.target.value })} />
        </label>
        <label style={{ ...field, gridAutoFlow: "column", justifyContent: "start", alignItems: "center" }}>
          <input type="checkbox" checked={v.enabled} onChange={(e) => setV({ ...v, enabled: e.target.checked })} /> {el ? "Ενεργοποίηση" : "Switch on"}
        </label>
      </div>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <button type="button" disabled={busy} onClick={() => void save()}>{el ? "Αποθήκευση" : "Save"}</button>
        {settings.keyConfigured && <button type="button" disabled={busy} onClick={() => { if (confirm(el ? "Διαγραφή του κλειδιού; Οι υπότιτλοι θα σταματήσουν." : "Remove the key? Subtitles will stop.")) void save({ clearKey: true, enabled: false }); }}>{el ? "Διαγραφή κλειδιού" : "Remove key"}</button>}
      </div>
      {msg && <p role="alert" style={{ margin: 0 }}>{msg}</p>}
      <p style={{ margin: 0 }}><small>{el ? "Το κλειδί αποθηκεύεται κρυπτογραφημένο και δεν εμφανίζεται ποτέ ξανά. Μην το στέλνετε σε μηνύματα ή e-mail." : "The key is stored encrypted and never shown again. Do not send it in messages or e-mail."}</small></p>
    </div>
  );
}
