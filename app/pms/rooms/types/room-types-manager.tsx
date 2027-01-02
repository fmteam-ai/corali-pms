"use client";
// Owner 02/01/2027 «θελω να εχω το τυπο του δωματιου και να οριζω ποσα ειναι διαθεσιμα απο καθε τυπο»: one card per room
// type — the name guests see, its rooms (read-only), «Τιμή ανά νύχτα», «Διαθέσιμα online» and periods with another number.
import { useRouter } from "next/navigation";
import { useState } from "react";
import { pmsLocale, pmsT, type PmsKey, type PmsLang } from "@/lib/pms-i18n";
import type { RoomTypeRow } from "@/lib/room-type-settings-db";

type Period = { startsOn: string; endsOn: string; onlineLimit: string };
type Draft = { price: string; limit: string; periods: Period[] };

const draftOf = (r: RoomTypeRow): Draft => ({
  price: r.baseRateCents ? String(r.baseRateCents / 100) : "",
  limit: r.onlineLimit === null ? "" : String(r.onlineLimit),
  periods: r.periods.map((p) => ({ startsOn: p.startsOn, endsOn: p.endsOn, onlineLimit: String(p.onlineLimit) })),
});

export function RoomTypesManager({ lang, types, canEdit }: { lang: PmsLang; types: RoomTypeRow[]; canEdit: boolean }) {
  const t = pmsT(lang);
  const router = useRouter();
  const [drafts, setDrafts] = useState<Record<string, Draft>>(() => Object.fromEntries(types.map((r) => [r.roomType, draftOf(r)])));
  const [msg, setMsg] = useState<Record<string, { ok: boolean; text: string }>>({});
  const [busy, setBusy] = useState("");
  const euro = (c: number) => new Intl.NumberFormat(pmsLocale(lang), { style: "currency", currency: "EUR", maximumFractionDigits: c % 100 ? 2 : 0 }).format(c / 100);
  const set = (type: string, patch: Partial<Draft>) => setDrafts((d) => ({ ...d, [type]: { ...d[type], ...patch } }));
  const setPeriod = (type: string, i: number, patch: Partial<Period>) => set(type, { periods: drafts[type].periods.map((p, j) => (j === i ? { ...p, ...patch } : p)) });

  async function save(r: RoomTypeRow) {
    const d = drafts[r.roomType];
    const price = d.price.trim() === "" ? null : Math.round(Number(d.price.replace(",", ".")) * 100);
    const limit = d.limit.trim() === "" ? null : Number(d.limit);
    setBusy(r.roomType);
    setMsg((m) => ({ ...m, [r.roomType]: { ok: true, text: "" } }));
    try {
      const res = await fetch("/api/pms/room-types", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ roomType: r.roomType, baseRateCents: price !== null && Number.isFinite(price) ? price : -1, onlineLimit: limit !== null && Number.isFinite(limit) ? limit : -1, periods: d.periods.map((p) => ({ startsOn: p.startsOn, endsOn: p.endsOn, onlineLimit: p.onlineLimit.trim() === "" ? null : Number(p.onlineLimit) })) }) });
      const j = await res.json().catch(() => ({})) as { ok?: boolean; error?: string; errors?: string[] };
      if (res.ok && j.ok) { setMsg((m) => ({ ...m, [r.roomType]: { ok: true, text: t("rt.saved") } })); router.refresh(); }
      else if (res.status === 403) setMsg((m) => ({ ...m, [r.roomType]: { ok: false, text: t("rt.err.FORBIDDEN") } }));
      else setMsg((m) => ({ ...m, [r.roomType]: { ok: false, text: (j.errors?.length ? j.errors : [j.error ?? "SAVE_FAILED"]).map((e) => (["PRICE", "LIMIT", "PERIOD_DATES", "PERIOD_LIMIT", "PERIODS"].includes(e) ? t(`rt.err.${e}` as PmsKey, { n: r.roomCount }) : t("rt.err.FAILED", { code: e }))).join(" ") } }));
    } finally { setBusy(""); }
  }

  if (!types.length) return <p className="muted">{t("rt.none")}</p>;
  return (
    <div className="roomTypeCards">
      {types.map((r) => {
        const d = drafts[r.roomType] ?? draftOf(r);
        const m = msg[r.roomType];
        return (
          <article key={r.roomType} className="card roomTypeCard">
            <header>
              <h2>{r.guestName || r.roomType}</h2>
              {r.guestName && r.guestName !== r.roomType && <small>{t("rt.pmsType")}: {r.roomType}</small>}
              <p>{t("rt.rooms", { n: r.roomCount })}: <b>{r.rooms.map((x) => x.code).join(", ")}</b></p>
            </header>
            <div className="roomTypeFields">
              <label>{t("rt.price")}
                <span className="inputSuffix"><input type="number" inputMode="decimal" min={0} step="0.01" value={d.price} placeholder={t("rt.pricePlaceholder")} disabled={!canEdit} onChange={(e) => set(r.roomType, { price: e.target.value })} /> €</span>
                <small>{t("rt.priceHelp")}</small>
              </label>
              <label>{t("rt.online")}
                <select value={d.limit} disabled={!canEdit} onChange={(e) => set(r.roomType, { limit: e.target.value })}>
                  <option value="">{t("rt.all", { n: r.roomCount })}</option>
                  {Array.from({ length: r.roomCount }, (_, i) => r.roomCount - 1 - i).map((n) => <option key={n} value={String(n)}>{n}</option>)}
                </select>
                <small>{t("rt.onlineHelp")}</small>
              </label>
            </div>
            {r.roomPriceSpread && <p className="roomTypeWarn" role="note">⚠ {t("rt.spread", { lo: euro(r.roomPriceSpread[0]), hi: euro(r.roomPriceSpread[1]) })} {t("rt.spreadHint")}</p>}
            <div className="roomTypePeriods">
              <h3>{t("rt.periods")}</h3>
              <small>{t("rt.periodsHelp")}</small>
              {d.periods.map((p, i) => (
                <div className="roomTypePeriod" key={i}>
                  <label>{t("rt.from")}<input type="date" value={p.startsOn} disabled={!canEdit} onChange={(e) => setPeriod(r.roomType, i, { startsOn: e.target.value })} /></label>
                  <label>{t("rt.to")}<input type="date" value={p.endsOn} disabled={!canEdit} onChange={(e) => setPeriod(r.roomType, i, { endsOn: e.target.value })} /></label>
                  <label>{t("rt.online")}
                    <select value={p.onlineLimit} disabled={!canEdit} onChange={(e) => setPeriod(r.roomType, i, { onlineLimit: e.target.value })}>
                      {Array.from({ length: r.roomCount + 1 }, (_, n) => r.roomCount - n).map((n) => <option key={n} value={String(n)}>{n}</option>)}
                    </select>
                  </label>
                  {canEdit && <button type="button" className="secondary" onClick={() => set(r.roomType, { periods: d.periods.filter((_, j) => j !== i) })}>{t("rt.removePeriod")}</button>}
                </div>
              ))}
              {canEdit && d.periods.length < 20 && <button type="button" className="secondary" onClick={() => set(r.roomType, { periods: [...d.periods, { startsOn: "", endsOn: "", onlineLimit: String(r.roomCount) }] })}>{t("rt.addPeriod")}</button>}
            </div>
            {canEdit && <footer><button type="button" className="primary" disabled={busy === r.roomType} onClick={() => save(r)}>{t("rt.save")}</button>{m?.text && <span className={m.ok ? "ok" : "error"} role="status">{m.text}</span>}</footer>}
          </article>
        );
      })}
    </div>
  );
}
