"use client";
import { useState, type CSSProperties } from "react";
import type { AssetView } from "@/lib/marketing/assets";
import { pmsLocale, pmsT, type PmsKey, type PmsLang } from "@/lib/pms-i18n";

type State = { assets: AssetView[]; blockedSocialPostIds: number[] };
const statusClass: Record<string, string> = { APPROVED: "confirmed", PENDING_RIGHTS: "checked_in", EXPIRED: "cancelled", WITHDRAWN: "checked_out" };
const filters = ["all", "PENDING_RIGHTS", "APPROVED", "EXPIRED", "WITHDRAWN"] as const;
const grid: CSSProperties = { display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 280px), 1fr))", gap: 12 };
const card: CSSProperties = { display: "flex", flexDirection: "column", gap: 8, minWidth: 0 };
const field: CSSProperties = { display: "flex", flexDirection: "column", gap: 4 };

export function AssetsManager({ lang, initial, canWithdraw }: { lang: PmsLang; initial: State; canWithdraw: boolean }) {
  const t = pmsT(lang);
  const [state, setState] = useState(initial);
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState<(typeof filters)[number]>("all");
  const [open, setOpen] = useState<number | null>(null);
  const date = (ms: number) => new Date(ms).toLocaleDateString(pmsLocale(lang), { day: "numeric", month: "short", year: "numeric", timeZone: "Europe/Athens" });

  async function send(body: object, ok: (d: Record<string, unknown>) => string) {
    setBusy(true); setMsg("");
    try {
      const r = await fetch("/api/pms/marketing/assets", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) {
        const listed: string[] = Array.isArray(d.errors) ? d.errors.filter((c: unknown) => typeof c === "string" && /^[A-Z_]+$/.test(c)) : [];
        const codes = listed.length ? listed : [String(d.error)];
        setMsg(codes.map((c) => { const k = `ma.err.${c}` as PmsKey; return t(k) !== k ? t(k) : t("ma.failed"); }).join(" "));
        return false;
      }
      setState({ assets: d.assets, blockedSocialPostIds: d.blockedSocialPostIds ?? [] });
      setMsg(ok(d));
      return true;
    } finally { setBusy(false); }
  }

  async function upload(form: HTMLFormElement) {
    const f = new FormData(form), file = f.get("file");
    if (!(file instanceof File) || !file.size) { setMsg(t("ma.err.INVALID_FILE")); return; }
    if (file.size > 2_500_000) { setMsg(t("ma.err.FILE_TOO_LARGE")); return; }
    const dataUrl = await new Promise<string>((resolve, reject) => { const r = new FileReader(); r.onload = () => resolve(String(r.result)); r.onerror = reject; r.readAsDataURL(file); });
    if (await send({ action: "register", title: String(f.get("title") ?? ""), dataUrl }, () => t("ma.registered"))) form.reset();
  }

  async function confirm(id: number, form: HTMLFormElement) {
    const f = new FormData(form), expires = String(f.get("expires") ?? "");
    const ok = await send({
      action: "confirm", id,
      creator: String(f.get("creator") ?? ""), source: String(f.get("source") ?? ""), licence: String(f.get("licence") ?? ""),
      licenceExpiresAt: expires ? new Date(`${expires}T23:59:59`).getTime() : null,
      peoplePictured: String(f.get("people") ?? "unknown"), consentRef: String(f.get("consent") ?? ""), attested: f.get("attest") === "on",
    }, () => t("ma.done"));
    if (ok) setOpen(null);
  }

  async function withdraw(id: number) {
    const reason = window.prompt(t("ma.withdrawReason"));
    if (reason === null || !window.confirm(t("ma.withdrawConfirm"))) return;
    await send({ action: "withdraw", id, reason }, () => t("ma.done"));
  }

  const list = state.assets.filter((a) => filter === "all" || a.status === filter);
  const count = (s: string) => state.assets.filter((a) => s === "all" || a.status === s).length;

  return (
    <>
      <p className="notice" role="status" aria-live="polite">{msg}</p>
      <p className="muted">{t("ma.rule")}</p>
      {state.blockedSocialPostIds.length > 0 && <p className="notice" role="alert"><a href="/pms/social">{t("ma.blocked", { n: String(state.blockedSocialPostIds.length) })}</a></p>}

      <div className="detailGrid">
        <article>
          <h2>{t("ma.importRooms")}</h2>
          <p className="muted">{t("ma.importHint")}</p>
          <button type="button" className="secondaryButton" disabled={busy} onClick={() => send({ action: "import_room_photos" }, (d) => t("ma.importDone", { imported: String(d.imported ?? 0), skipped: String(d.skipped ?? 0) }))}>{t("ma.importRooms")}</button>
        </article>
        <article>
          <h2>{t("ma.uploadTitle")}</h2>
          <p className="muted">{t("ma.uploadHint")}</p>
          <form onSubmit={(e) => { e.preventDefault(); void upload(e.currentTarget); }} style={card}>
            <label style={field}>{t("ma.titleField")}<input name="title" maxLength={200} /></label>
            <label style={field}>{t("ma.file")}<input name="file" type="file" accept="image/jpeg,image/png,image/webp" required /></label>
            <button type="submit" className="primaryAction" disabled={busy}>{t("ma.register")}</button>
          </form>
        </article>
      </div>

      <div role="tablist" style={{ display: "flex", flexWrap: "wrap", gap: 6, margin: "16px 0" }}>
        {filters.map((s) => (
          <button key={s} type="button" role="tab" aria-selected={filter === s} className={filter === s ? "primaryAction" : "secondaryButton"} onClick={() => setFilter(s)}>
            {s === "all" ? t("ma.filter.all") : t(`ma.status.${s}` as PmsKey)} ({count(s)})
          </button>
        ))}
      </div>

      {list.length === 0 && <p className="muted">{t("ma.empty")}</p>}
      <div style={grid}>
        {list.map((a) => (
          <article key={a.id} style={card} className="wide">
            {a.previewUrl && (
              // eslint-disable-next-line @next/next/no-img-element -- staff preview of an already-public room photo
              <img src={a.previewUrl} alt={a.title} loading="lazy" style={{ width: "100%", aspectRatio: "4 / 3", objectFit: "cover", borderRadius: 8 }} />
            )}
            <div style={{ display: "flex", justifyContent: "space-between", gap: 8, alignItems: "baseline", flexWrap: "wrap" }}>
              <strong style={{ overflowWrap: "anywhere" }}>{a.title || `#${a.id}`}</strong>
              <span className={`status ${statusClass[a.status] ?? ""}`}>{t(`ma.status.${a.status}` as PmsKey)}</span>
            </div>
            <small className="muted">{t(`ma.origin.${a.origin}` as PmsKey)} · #{a.id}</small>
            <small>{a.usable ? `✓ ${t("ma.usable")}` : `✗ ${t(`ma.reason.${a.unusableReason}` as PmsKey)}`}</small>
            {a.creator && <small>{t("ma.creator")}: {a.creator} · {a.licence}</small>}
            {a.licenceExpiresAt && <small>{t("ma.licenceUntil", { date: date(a.licenceExpiresAt) })}</small>}
            {a.confirmedAt && <small className="muted">{t("ma.confirmedBy", { name: a.confirmedByName ?? `#${a.confirmedBy}`, date: date(a.confirmedAt) })}</small>}
            {a.hasLocation && !a.needsLocationStrip && <small className="muted">{t("ma.locationRemoved")}</small>}
            {a.status === "WITHDRAWN" && a.withdrawnReason && <small className="muted">{t("ma.withdrawReason")}: {a.withdrawnReason}</small>}

            <div className="rowActions" style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
              {(a.status === "PENDING_RIGHTS" || a.status === "EXPIRED") && !a.needsLocationStrip && (
                <button type="button" className="primaryAction" disabled={busy} onClick={() => setOpen(open === a.id ? null : a.id)}>{a.status === "EXPIRED" ? t("ma.reconfirm") : t("ma.confirm")}</button>
              )}
              {canWithdraw && a.status !== "WITHDRAWN" && <button type="button" className="danger" disabled={busy} onClick={() => withdraw(a.id)}>{t("ma.withdraw")}</button>}
            </div>

            {open === a.id && <ConfirmForm asset={a} t={t} busy={busy} onCancel={() => setOpen(null)} onSubmit={(form) => confirm(a.id, form)} />}
          </article>
        ))}
      </div>
    </>
  );
}

function ConfirmForm({ asset, t, busy, onCancel, onSubmit }: { asset: AssetView; t: ReturnType<typeof pmsT>; busy: boolean; onCancel: () => void; onSubmit: (form: HTMLFormElement) => void }) {
  const s = asset.suggestions;
  const [creator, setCreator] = useState(asset.creator);
  const [people, setPeople] = useState(asset.peoplePictured === "unknown" ? "" : asset.peoplePictured);
  const hints = s ? [s.creator && t("ma.metaCreator", { value: s.creator }), s.copyright && t("ma.metaCopyright", { value: s.copyright }), s.takenAt && t("ma.metaTaken", { value: s.takenAt }), s.device && t("ma.metaDevice", { value: s.device })].filter(Boolean) : [];
  return (
    <form onSubmit={(e) => { e.preventDefault(); onSubmit(e.currentTarget); }} style={card} aria-label={t("ma.confirm")}>
      {hints.length > 0 && (
        <fieldset>
          <legend className="muted">{t("ma.metaHint")}</legend>
          {hints.map((h) => <div key={String(h)}><small>{h}</small></div>)}
          {s?.creator && !creator && <button type="button" className="secondaryButton" onClick={() => setCreator(s.creator ?? "")}>{t("ma.useSuggestion")}</button>}
        </fieldset>
      )}
      <label style={field}>{t("ma.creator")} *<input name="creator" required maxLength={200} value={creator} onChange={(e) => setCreator(e.target.value)} /></label>
      <label style={field}>{t("ma.source")} *<input name="source" required maxLength={300} defaultValue={asset.source} /></label>
      <label style={field}>{t("ma.licence")} *<input name="licence" required maxLength={300} defaultValue={asset.licence} /></label>
      <label style={field}>{t("ma.expires")} <small className="muted">{t("ma.noExpiry")}</small><input name="expires" type="date" /></label>
      <fieldset>
        <legend>{t("ma.people")} *</legend>
        {(["yes", "no"] as const).map((v) => (
          <label key={v} style={{ marginRight: 12 }}><input type="radio" name="people" value={v} required checked={people === v} onChange={() => setPeople(v)} /> {t(`ma.people.${v}`)}</label>
        ))}
      </fieldset>
      <label style={field}>{t("ma.consent")}{people === "yes" ? " *" : ""}<input name="consent" maxLength={300} required={people === "yes"} defaultValue={asset.consentRef} /><small className="muted">{t("ma.consentHint")}</small></label>
      <label><input type="checkbox" name="attest" required /> {t("ma.attest")}</label>
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
        <button type="submit" className="primaryAction" disabled={busy}>{t("ma.save")}</button>
        <button type="button" className="secondaryButton" onClick={onCancel}>{t("ma.cancel")}</button>
      </div>
    </form>
  );
}
