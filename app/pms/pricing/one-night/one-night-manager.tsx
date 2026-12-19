"use client";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { pmsLocale, pmsT, type PmsKey, type PmsLang } from "@/lib/pms-i18n";
import { ONE_NIGHT_DEFAULT_PERCENT, ONE_NIGHT_MAX_PERCENT, ONE_NIGHT_MIN_PERCENT, withSurcharge } from "../../../../scripts/one-night-surcharge-core.mjs";

type Rule = { id: number; percent: number; starts_on: string | null; ends_on: string | null; room_types: string[]; active: number };
type Category = { type: string; label: string; rooms: number; priceCents: number };
type Draft = { id?: number; percent: string; period: boolean; startsOn: string; endsOn: string; all: boolean; roomTypes: string[]; active: boolean };

export function OneNightManager({ lang, types, rules, canCreate, canEdit, canDelete }: { lang: PmsLang; types: Category[]; rules: Rule[]; canCreate: boolean; canEdit: boolean; canDelete: boolean }) {
  const t = pmsT(lang);
  const router = useRouter();
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  const locale = pmsLocale(lang);
  const day = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString(locale, { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
  const euros = (cents: number) => (cents / 100).toLocaleString(locale, { style: "currency", currency: "EUR" });
  const label = (type: string) => types.find((x) => x.type === type)?.label ?? type;
  const error = (status: number, code?: string) => (code && ["INVALID_DATES", "UNKNOWN_TYPE", "INVALID_INPUT"].includes(code) ? t(`on.err.${code}` as PmsKey) : t("on.failed", { code: `${code ?? "ERROR"} · ${status}` }));

  async function send(method: "POST" | "DELETE", body: object) {
    setBusy(true);
    try {
      const r = await fetch("/api/pms/one-night-surcharge", { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) { setMsg(error(r.status, d.error)); return false; }
      setMsg(method === "DELETE" ? t("on.deleted") : t("on.saved"));
      router.refresh();
      return true;
    } catch { setMsg(t("on.failed", { code: "network" })); return false; } finally { setBusy(false); }
  }
  const pct = (d: Draft) => Math.trunc(Number(d.percent));
  const valid = (d: Draft) => pct(d) >= ONE_NIGHT_MIN_PERCENT && pct(d) <= ONE_NIGHT_MAX_PERCENT && (d.all || d.roomTypes.length > 0) && (!d.period || (Boolean(d.startsOn) && Boolean(d.endsOn) && d.endsOn >= d.startsOn));
  async function saveDraft() {
    if (!draft || !valid(draft)) return;
    const ok = await send("POST", { id: draft.id, percent: pct(draft), startsOn: draft.period ? draft.startsOn : null, endsOn: draft.period ? draft.endsOn : null, roomTypes: draft.all ? [] : draft.roomTypes, active: draft.active });
    if (ok) setDraft(null);
  }
  const today = () => new Date().toISOString().slice(0, 10);
  const open = (r?: Rule) => { setMsg(""); setDraft(r ? { id: r.id, percent: String(r.percent), period: Boolean(r.starts_on), startsOn: r.starts_on ?? today(), endsOn: r.ends_on ?? today(), all: r.room_types.length === 0, roomTypes: r.room_types.filter((x) => types.some((c) => c.type === x)), active: Number(r.active) === 1 } : { percent: String(ONE_NIGHT_DEFAULT_PERCENT), period: false, startsOn: today(), endsOn: today(), all: true, roomTypes: [], active: true }); };
  // the example uses the first chosen category (or the first category) and its room price
  const sample = (d: Draft) => types.find((x) => x.type === ((d.all ? undefined : d.roomTypes[0]) ?? types[0]?.type)) ?? null;

  return (
    <>
      <p className="notice" role="status">{msg}</p>
      <article className="card">
        <div className="srHead"><h2>{t("on.rules")}</h2>{canCreate && !draft && <button type="button" className="primaryAction" onClick={() => open()}>+ {t("on.add")}</button>}</div>
        {draft && (
          <div className="srEditor msEditor">
            <div className="srFields">
              <label>{t("on.percent")}<input type="number" min={ONE_NIGHT_MIN_PERCENT} max={ONE_NIGHT_MAX_PERCENT} step={1} value={draft.percent} onChange={(e) => setDraft({ ...draft, percent: e.target.value })} /></label>
              <label>{t("on.period")}<select value={draft.period ? "period" : "year"} onChange={(e) => setDraft({ ...draft, period: e.target.value === "period" })}><option value="year">{t("on.allYear")}</option><option value="period">{t("on.withPeriod")}</option></select></label>
              {draft.period && <label>{t("on.from")}<input type="date" value={draft.startsOn} onChange={(e) => setDraft({ ...draft, startsOn: e.target.value })} /></label>}
              {draft.period && <label>{t("on.to")}<input type="date" value={draft.endsOn} min={draft.startsOn} onChange={(e) => setDraft({ ...draft, endsOn: e.target.value })} /></label>}
            </div>
            <fieldset className="srFields">
              <legend>{t("on.categories")}</legend>
              <label className="inline"><input type="checkbox" checked={draft.all} onChange={(e) => setDraft({ ...draft, all: e.target.checked, roomTypes: e.target.checked ? [] : draft.roomTypes })} /> {t("on.allCategories")}</label>
              {types.map((x) => (
                <label key={x.type} className="inline"><input type="checkbox" checked={!draft.all && draft.roomTypes.includes(x.type)} onChange={(e) => setDraft({ ...draft, all: false, roomTypes: e.target.checked ? [...draft.roomTypes.filter((y) => y !== x.type), x.type] : draft.roomTypes.filter((y) => y !== x.type) })} /> {x.label} <small>({x.type})</small></label>
              ))}
              {!draft.all && draft.roomTypes.length === 0 && <small className="debit">{t("on.pickOne")}</small>}
            </fieldset>
            <label className="inline"><input type="checkbox" checked={draft.active} onChange={(e) => setDraft({ ...draft, active: e.target.checked })} /> {t("on.active")}</label>
            {(() => { const s = sample(draft); return s && s.priceCents > 0 && valid(draft) ? <p><small>{t("on.example", { price: euros(s.priceCents), total: euros(withSurcharge(s.priceCents, pct(draft))) })}</small></p> : null; })()}
            <div className="actions">
              <button type="button" disabled={busy || !valid(draft)} onClick={saveDraft}>{t("on.save")}</button>
              <button type="button" className="secondaryButton" onClick={() => setDraft(null)}>{t("on.cancel")}</button>
            </div>
          </div>
        )}
        {rules.length === 0 ? <p>{t("on.none")}</p> : (
          <div className="tableWrap">
            <table className="srList">
              <thead><tr><th>{t("on.active")}</th><th>{t("on.percent")}</th><th>{t("on.period")}</th><th>{t("on.categories")}</th><th></th></tr></thead>
              <tbody>
                {rules.map((r) => (
                  <tr key={r.id} className={Number(r.active) === 1 ? undefined : "inactive"}>
                    <td><label className="inline"><input type="checkbox" aria-label={t("on.active")} checked={Number(r.active) === 1} disabled={!canEdit || busy || draft !== null} onChange={(e) => void send("POST", { id: r.id, active: e.target.checked })} /> {Number(r.active) === 1 ? t("on.active") : t("on.inactive")}</label></td>
                    <td><b>+{r.percent}%</b></td>
                    <td>{r.starts_on && r.ends_on ? `${day(r.starts_on)} – ${day(r.ends_on)}` : t("on.allYear")}</td>
                    <td>{r.room_types.length ? r.room_types.map(label).join(", ") : t("on.allCategories")}</td>
                    <td className="srActions">
                      {canEdit && <button type="button" className="secondaryButton" disabled={busy} onClick={() => open(r)}>{t("on.edit")}</button>}
                      {canDelete && <button type="button" className="danger" disabled={busy} onClick={() => confirm(t("on.confirmDelete")) && void send("DELETE", { id: r.id })}>{t("on.delete")}</button>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <small>{t("on.help")}</small>
      </article>
    </>
  );
}
