"use client";
import { useCallback, useEffect, useState } from "react";
import { pmsT, type PmsKey, type PmsLang } from "@/lib/pms-i18n";

type Settings = { emails: string[]; whatsapp: string[]; events: Record<string, boolean>; emailEnabled: boolean; whatsappEnabled: boolean; abandonedEnabled: boolean; abandonedMinutes: number };
type Recent = { event: string; status: string; last_error: string | null; created_at: number | string };
const ERRORS = new Set(["INVALID_EMAIL", "INVALID_WHATSAPP_NUMBER", "WHATSAPP_SAME_AS_SENDER", "WHATSAPP_NUMBER_REQUIRED", "TOO_MANY_RECIPIENTS", "INVALID_MINUTES"]);
const EVENTS = ["new_booking", "booking_modified", "booking_cancelled", "payment_failed", "refund_due", "abandoned_booking"] as const;

/** Owner 26/12/2026 — «Ειδοποιήσεις ξενοδοχείου» and the unpaid-booking reminder (PMS → Αυτόματα μηνύματα). */
export function HotelAlertsSettings({ lang, editable }: { lang: PmsLang; editable: boolean }) {
  const t = pmsT(lang);
  const [s, setS] = useState<Settings | null>(null);
  const [emails, setEmails] = useState("");
  const [numbers, setNumbers] = useState("");
  const [recent, setRecent] = useState<Recent[]>([]);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    const d = await fetch("/api/pms/hotel-alerts", { cache: "no-store" }).then((r) => r.json()).catch(() => null);
    if (d?.ok) { setS(d.settings); setEmails(d.settings.emails.join("\n")); setNumbers(d.settings.whatsapp.map((n: string) => `+${n}`).join("\n")); setRecent(d.recent ?? []); }
  }, []);
  useEffect(() => { queueMicrotask(() => void load()); }, [load]);
  if (!s) return null;
  const lines = (v: string) => v.split(/[\n,;]+/).map((x) => x.trim()).filter(Boolean);
  async function save() {
    if (!s) return;
    setBusy(true); setMsg(null);
    try {
      const r = await fetch("/api/pms/hotel-alerts", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...s, emails: lines(emails), whatsapp: lines(numbers) }) });
      const d = await r.json().catch(() => null);
      if (d?.ok) { setMsg({ ok: true, text: t("ha.saved") }); await load(); }
      else setMsg({ ok: false, text: t((ERRORS.has(d?.error) ? `ha.err.${d.error}` : "ha.err.SAVE_FAILED") as PmsKey, { field: d?.field ?? "" }) });
    } finally { setBusy(false); }
  }
  const nobody = !(s.emailEnabled && lines(emails).length) && !(s.whatsappEnabled && lines(numbers).length);
  return (
    <section className="card" id="hotel-alerts">
      <h2>{t("ha.title")}</h2>
      <p className="muted">{t("ha.subtitle")}</p>
      <label><input type="checkbox" checked={s.emailEnabled} disabled={!editable} onChange={(e) => setS({ ...s, emailEnabled: e.target.checked })} /> {t("ha.emailOn")}</label>
      <label>{t("ha.emails")}<textarea rows={2} value={emails} disabled={!editable} onChange={(e) => setEmails(e.target.value)} autoComplete="off" /></label>
      <label><input type="checkbox" checked={s.whatsappEnabled} disabled={!editable} onChange={(e) => setS({ ...s, whatsappEnabled: e.target.checked })} /> {t("ha.whatsappOn")}</label>
      <small className="muted">{t("ha.whatsappNote")}</small>
      <label>{t("ha.whatsapp")}<textarea rows={2} value={numbers} disabled={!editable} onChange={(e) => setNumbers(e.target.value)} autoComplete="off" inputMode="tel" /></label>
      <fieldset><legend>{t("ha.events")}</legend>
        {EVENTS.map((ev) => <label key={ev}><input type="checkbox" checked={s.events[ev] !== false} disabled={!editable} onChange={(e) => setS({ ...s, events: { ...s.events, [ev]: e.target.checked } })} /> {t(`ha.ev.${ev}` as PmsKey)}</label>)}
      </fieldset>
      {nobody && <p className="muted">{t("ha.noRecipients")}</p>}
      <h3>{t("ha.abandonedTitle")}</h3>
      <label><input type="checkbox" checked={s.abandonedEnabled} disabled={!editable} onChange={(e) => setS({ ...s, abandonedEnabled: e.target.checked })} /> {t("ha.abandonedOn")}</label>
      <label>{t("ha.abandonedMinutes")} <input type="number" min={5} max={120} value={s.abandonedMinutes} disabled={!editable} onChange={(e) => setS({ ...s, abandonedMinutes: Math.round(Number(e.target.value) || 0) })} style={{ width: 90 }} /></label>
      <small className="muted">{t("ha.abandonedNote")}</small>
      {editable && <div><button type="button" disabled={busy} onClick={() => void save()}>{t("ha.save")}</button></div>}
      {msg && <p role={msg.ok ? "status" : "alert"} className={msg.ok ? "muted" : "formError"}>{msg.text}</p>}
      <details><summary>{t("ha.recent")}</summary>
        {recent.length ? <ul>{recent.map((r, i) => <li key={i}>{new Date(Number(r.created_at)).toLocaleString(lang === "en" ? "en-GB" : "el-GR", { timeZone: "Europe/Athens" })} · {t(`ha.ev.${r.event}` as PmsKey)} · {r.status}{r.last_error ? ` · ${r.last_error}` : ""}</li>)}</ul> : <p className="muted">{t("ha.none")}</p>}
      </details>
    </section>
  );
}
