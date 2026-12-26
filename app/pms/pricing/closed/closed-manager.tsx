"use client";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { pmsLocale, pmsT, type PmsLang } from "@/lib/pms-i18n";
import { CLOSED_MESSAGE_MAX, addDays } from "../../../../scripts/closed-periods-core.mjs";
import { hotelToday } from "@/lib/tape-chart";

type Period = { id: number; startsOn: string; endsOn: string; active: boolean; message: string };
type Draft = { id?: number; startsOn: string; endsOn: string; active: boolean; message: string };

/** List of closed periods with an on / off switch each, and a small editor (from, to, message). */
export function ClosedPeriodsManager({ lang, periods, canCreate, canEdit, canDelete }: { lang: PmsLang; periods: Period[]; canCreate: boolean; canEdit: boolean; canDelete: boolean }) {
  const t = pmsT(lang);
  const router = useRouter();
  const [msg, setMsg] = useState(""), [busy, setBusy] = useState(false), [draft, setDraft] = useState<Draft | null>(null);
  const day = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString(pmsLocale(lang), { weekday: "short", day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  async function send(method: "POST" | "DELETE", body: object) {
    setBusy(true);
    try {
      const r = await fetch("/api/pms/closed-periods", { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) { setMsg(d.error === "INVALID_DATES" ? t("cpd.invalidDates") : t("cpd.failed", { error: `${d.error ?? "ERROR"} · ${r.status}` })); return false; }
      setMsg(t("cpd.saved"));
      router.refresh();
      return true;
    } catch { setMsg(t("cpd.failed", { error: "network" })); return false; } finally { setBusy(false); }
  }
  const valid = (d: Draft) => Boolean(d.startsOn && d.endsOn && d.endsOn >= d.startsOn);
  const today = () => hotelToday(); // the hotel's date (Europe/Athens), not UTC: after midnight in Greece it is already tomorrow
  return (
    <>
      <p className="notice" role="status">{msg}</p>
      <article className="card">
        <div className="srHead"><h2>{t("cpd.title")}</h2>{canCreate && !draft && <button type="button" className="primaryAction" onClick={() => { setMsg(""); setDraft({ startsOn: today(), endsOn: today(), active: true, message: "" }); }}>{t("cpd.add")}</button>}</div>
        {draft && (
          <div className="srEditor">
            <div className="two">
              <label>{t("cpd.from")}<input type="date" value={draft.startsOn} onChange={(e) => setDraft({ ...draft, startsOn: e.target.value })} /></label>
              <label>{t("cpd.to")}<input type="date" value={draft.endsOn} min={draft.startsOn} onChange={(e) => setDraft({ ...draft, endsOn: e.target.value })} /></label>
            </div>
            {valid(draft) ? <p className="muted">{day(draft.startsOn)} → {day(draft.endsOn)} · {t("cpd.reopens", { date: day(addDays(draft.endsOn, 1)) })}</p> : <p className="error">{t("cpd.invalidDates")}</p>}
            <label>{t("cpd.message")}<textarea maxLength={CLOSED_MESSAGE_MAX} rows={2} placeholder={t("cpd.messagePlaceholder")} value={draft.message} onChange={(e) => setDraft({ ...draft, message: e.target.value })} /></label>
            <label className="check"><input type="checkbox" checked={draft.active} onChange={(e) => setDraft({ ...draft, active: e.target.checked })} /> {t("cpd.active")}</label>
            <div className="actions"><button type="button" className="primaryAction" disabled={busy || !valid(draft)} onClick={async () => { if (await send("POST", draft)) setDraft(null); }}>{t("cpd.save")}</button><button type="button" className="secondaryButton" onClick={() => setDraft(null)}>×</button></div>
          </div>
        )}
        {periods.length === 0 ? <p className="muted">{t("cpd.none")}</p> : (
          <ul className="srList">
            {periods.map((p) => (
              <li key={p.id} className={p.active ? undefined : "muted"}>
                <label className="check"><input type="checkbox" checked={p.active} disabled={busy || !canEdit} aria-label={t("cpd.active")} onChange={(e) => void send("POST", { id: p.id, active: e.target.checked })} /> <b>{day(p.startsOn)} → {day(p.endsOn)}</b></label>
                <small> · {t("cpd.reopens", { date: day(addDays(p.endsOn, 1)) })}</small>
                {p.message && <p className="muted">{p.message}</p>}
                <span className="actions">
                  {canEdit && <button type="button" className="linkButton" onClick={() => { setMsg(""); setDraft({ id: p.id, startsOn: p.startsOn, endsOn: p.endsOn, active: p.active, message: p.message }); }}>✎</button>}
                  {canDelete && <button type="button" className="linkButton" disabled={busy} onClick={() => { if (confirm(t("cpd.confirmDelete"))) void send("DELETE", { id: p.id }); }}>{t("cpd.delete")}</button>}
                </span>
              </li>
            ))}
          </ul>
        )}
      </article>
    </>
  );
}
