"use client";
// Owner request 26/12/2026: PMS → Έξυπνες κλειδαριές (Tuya). Codes are never listed here; a test code is shown once.
import { useCallback, useEffect, useState } from "react";
import { pmsLocale, pmsT, type PmsKey, type PmsLang } from "@/lib/pms-i18n";
import { eventText, type LockEventView } from "@/lib/smart-locks-core";
import type { LockView, StaleCodeRow } from "@/lib/smart-locks";
import type { LockSettings } from "../../../scripts/tuya-lock-core.mjs";

type Identity = { deviceId: string; unlockFamily: string; unlockId: string; label: string; staffUserId: number | null };
type TestRow = { id: number; deviceId: string; mode: string; status: string; kind: string; from: number | null; to: number | null; error: string; note: string; createdAt: number };
type View = { settings: LockSettings; times: { inTime: string; outTime: string }; tuya: boolean; rooms: Array<{ id: number; code: string }>; locks: LockView[]; events: LockEventView[]; identities: Identity[]; staff: Array<{ id: number; name: string }>; tests: TestRow[]; activeCodes: number; stale: StaleCodeRow[] };
type Test = { code: string; mode: string; from: number; to: number; note: string; kind: "now" | "future" };
const FAMILIES = ["fingerprint", "card", "code", "face", "app", "key", "other"] as const;

export function SmartLocks({ lang, canSetup }: { lang: PmsLang; canSetup: boolean }) {
  const t = pmsT(lang);
  const [v, setV] = useState<View | null>(null);
  const [settings, setSettings] = useState<LockSettings | null>(null);
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const [addId, setAddId] = useState("");
  const [test, setTest] = useState<Test | null>(null);
  const [ident, setIdent] = useState<Identity>({ deviceId: "", unlockFamily: "fingerprint", unlockId: "", label: "", staffUserId: null });
  const when = (ms: number) => new Date(ms).toLocaleString(pmsLocale(lang), { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "Europe/Athens" });
  const apply = (d: View) => { setV(d); setSettings(d.settings); };
  const load = useCallback(async () => { const d = await fetch("/api/pms/smart-locks", { cache: "no-store" }).then((r) => r.json()).catch(() => null); if (d?.ok) apply(d); }, []);
  useEffect(() => { queueMicrotask(() => void load()); }, [load]);
  async function post(body: object) {
    setBusy(true); setMsg("");
    try {
      const r = await fetch("/api/pms/smart-locks", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const d = await r.json().catch(() => ({}));
      if (d.locks) apply(d);
      if (d.test) { setTest(d.test); void load(); }
      setMsg(r.ok ? (d.test ? "" : t("sl.saved")) : `${t("sl.failed")}${d.error ? ` (${d.error})` : ""}`);
    } finally { setBusy(false); }
  }
  if (!v || !settings) return null;
  const room = (id: number | null) => v.rooms.find((r) => r.id === id)?.code ?? "—";
  const lockName = (id: string) => v.locks.find((l) => l.deviceId === id)?.name || id;
  const stateText = (l: LockView) => {
    const s = l.state;
    if (!s || (!s.reports?.lock && !s.reports?.door)) return t("sl.noLockState");
    return [s.locked === null ? t("sl.noLockState") : s.locked ? t("sl.locked") : t("sl.unlocked"), s.doorClosed === null ? "" : s.doorClosed ? t("sl.doorClosed") : t("sl.doorOpen")].filter(Boolean).join(" · ");
  };
  const set = <K extends keyof LockSettings>(k: K, val: LockSettings[K]) => setSettings({ ...settings, [k]: val });
  return (
    <>
      {!v.tuya && <p className="notice">{t("sl.noTuya")} <a href="/pms/integrations">→</a></p>}
      {msg && <p className="notice" role="status">{msg}</p>}

      <section className="card">
        <h3>{t("sl.settings")}</h3>
        <label className="apSwitch"><input type="checkbox" disabled={!canSetup || busy} checked={settings.enabled} onChange={(e) => set("enabled", e.target.checked)} /> <b>{t("sl.enabled")}</b></label>
        <div className="acSettings">
          <label className="inline">{t("sl.leadDays")} <input type="number" min={0} max={60} disabled={!canSetup} value={settings.leadDays} onChange={(e) => set("leadDays", Number(e.target.value))} /></label>
          <label className="inline" style={{ marginLeft: 16 }}>{t("sl.digits")} <input type="number" min={6} max={10} disabled={!canSetup} value={settings.onlineDigits} onChange={(e) => set("onlineDigits", Number(e.target.value))} /></label>
        </div>
        <small className="muted">{t("sl.leadHelp")}</small>
        {!settings.enabled && v.activeCodes > 0 && <p className="notice"><small>{t("sl.offKeeps", { n: v.activeCodes })}</small></p>}
        <br /><small className="muted">{t("sl.timesHelp")}</small>
        <div className="acSettings">
          <label className="inline">{t("sl.times", { in: v.times.inTime, out: v.times.outTime })} <input type="time" disabled={!canSetup} value={settings.checkInTime} onChange={(e) => set("checkInTime", e.target.value)} /> <input type="time" disabled={!canSetup} value={settings.checkOutTime} onChange={(e) => set("checkOutTime", e.target.value)} /></label>
        </div>
        <label className="apSwitch"><input type="checkbox" disabled={!canSetup} checked={settings.includeInEmail} onChange={(e) => set("includeInEmail", e.target.checked)} /> {t("sl.includeInEmail")}</label><br />
        <label className="apSwitch"><input type="checkbox" disabled={!canSetup} checked={settings.showInPortal} onChange={(e) => set("showInPortal", e.target.checked)} /> {t("sl.showInPortal")}</label><br />
        <label className="apSwitch"><input type="checkbox" disabled={!canSetup} checked={settings.logs} onChange={(e) => set("logs", e.target.checked)} /> {t("sl.logs")}</label>
        {canSetup && <p><button type="button" className="secondaryButton" disabled={busy} onClick={() => void post({ action: "settings", settings })}>{t("sl.save")}</button></p>}
      </section>

      {v.stale.length > 0 && (
        <section className="card">
          <h3>⚠️ {t("dc.staleTitle")}</h3>
          <ul>{v.stale.map((c) => (
            <li key={c.id}><b>{c.roomCode}</b> · {t("dc.staleRoom", { to: when(c.validTo) })}{c.reference && <> · {c.bookingId ? <a href={`/pms/reservations/${c.bookingId}`}>{c.reference}</a> : c.reference}</>}
              <br /><small className="muted">{t(c.hasClearCode ? "dc.staleHint" : "dc.staleHintNoClear")}</small>
              {canSetup && <> <button type="button" className="linkButton" disabled={busy} onClick={() => void post({ action: "cleared", id: c.id })}>{t("dc.cleared")}</button></>}
            </li>
          ))}</ul>
        </section>
      )}

      <section className="card">
        <h3>{t("sl.locks")}</h3>
        {canSetup && (
          <div className="acSettings">
            <button type="button" className="secondaryButton" disabled={busy || !v.tuya} onClick={() => void post({ action: "refresh" })}>{t("sl.refresh")}</button>
            <input style={{ marginLeft: 16 }} placeholder="Device ID" value={addId} onChange={(e) => setAddId(e.target.value.trim())} />
            <button type="button" className="secondaryButton" disabled={busy || !v.tuya || !/^[A-Za-z0-9_-]{6,64}$/.test(addId)} onClick={() => void post({ action: "add", deviceId: addId })}>{t("sl.addId")}</button>
          </div>
        )}
        <small className="muted">{t("sl.testHelp")}</small>
        {v.locks.length === 0 ? <p>{t("sl.none")}</p> : (
          <table className="table">
            <thead><tr><th>{t("sl.locks")}</th><th>{t("sl.room")}</th><th>{t("sl.on")}</th><th>{t("sl.mode")}</th><th>{t("sl.battery")}</th><th>{t("sl.state")}</th><th /></tr></thead>
            <tbody>
              {v.locks.map((l) => (
                <tr key={l.deviceId}>
                  <td><b>{l.name || l.deviceId}</b><br /><small className="muted">{l.deviceId} · {l.category}{l.syncedAt ? ` · ${t("sl.synced", { when: when(l.syncedAt) })}` : ""}</small>{l.error && <><br /><small className="error">{l.error}</small></>}
                    <details><summary><small>{t("sl.diag")}</small></summary><small>{l.dpCodes.length ? l.dpCodes.join(", ") : t("sl.diagNone")}</small></details></td>
                  <td><select disabled={!canSetup || busy} value={l.roomId ?? ""} onChange={(e) => void post({ action: "lock", deviceId: l.deviceId, roomId: e.target.value ? Number(e.target.value) : null, enabled: l.enabled })}>
                    <option value="">{t("sl.noRoom")}</option>{v.rooms.map((r) => <option key={r.id} value={r.id}>{r.code}</option>)}</select></td>
                  <td><input type="checkbox" disabled={!canSetup || busy || l.roomId === null} checked={l.enabled} onChange={(e) => void post({ action: "lock", deviceId: l.deviceId, roomId: l.roomId, enabled: e.target.checked })} /></td>
                  <td><small>{l.online ? t("sl.online") : t("sl.offline")}</small></td>
                  <td>{l.battery !== null ? `${l.battery}%` : l.batteryState ?? "—"}</td>
                  <td><small>{stateText(l)}</small>{l.state?.normallyOpen && <><br /><b className="error">{t("sl.normallyOpen")}</b></>}</td>
                  <td>{canSetup && <>
                    <button type="button" className="secondaryButton" disabled={busy || !v.tuya} onClick={() => void post({ action: "test", deviceId: l.deviceId, kind: "now" })}>{t("sl.test")}</button>{" "}
                    <button type="button" className="secondaryButton" disabled={busy || !v.tuya} onClick={() => void post({ action: "test", deviceId: l.deviceId, kind: "future" })}>{t("sl.testFuture")}</button></>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {test && (
          <div className="notice" role="status">
            <p style={{ fontSize: "2em", letterSpacing: "0.15em", margin: 0 }}><b>{test.code}</b></p>
            <p>{t(test.kind === "now" ? "sl.testNow" : "sl.testLater", { from: when(test.from), to: when(test.to), mode: test.mode })}{test.note ? ` · ${test.note}` : ""}</p>
            <small>{t("sl.testOnce")}</small> <button type="button" className="secondaryButton" onClick={() => setTest(null)}>✕</button>
          </div>
        )}
        {v.tests.length > 0 && (
          <details><summary>{t("sl.recentTests")}</summary><ul>{v.tests.map((x) => <li key={x.id}><small>{when(x.createdAt)} · {lockName(x.deviceId)} · {x.kind === "future" ? t("sl.testFuture") : t("sl.test")} · {x.mode} · {x.status}{x.from && x.to ? ` · ${when(x.from)} – ${when(x.to)}` : ""}{x.error ? ` · ${x.error}` : ""}</small></li>)}</ul></details>
        )}
      </section>

      <section className="card">
        <h3>{t("sl.entries")}</h3>
        <small className="muted">{t("sl.entriesHelp")}</small>
        {v.events.length === 0 ? <p>{t("sl.noEntries")}</p> : (
          <ul>{v.events.map((e) => {
            const dev = v.locks.find((l) => l.roomId === e.roomId)?.deviceId ?? "";
            return <li key={e.id}><b>{t("sl.room")} {room(e.roomId)}</b> · {eventText(t, e, when)}
              {canSetup && e.kind === "entry" && !e.bookingId && dev && <> <button type="button" className="linkButton" onClick={() => setIdent({ deviceId: dev, unlockFamily: e.method === "temp_code" || e.method === "offline_code" ? "code" : e.method || "other", unlockId: "", label: "", staffUserId: null })}>{t("sl.name")}</button></>}</li>;
          })}</ul>
        )}
      </section>

      <section className="card">
        <h3>{t("sl.identities")}</h3>
        <small className="muted">{t("sl.identitiesHelp")}</small>
        {v.identities.length > 0 && <ul>{v.identities.map((i) => <li key={`${i.deviceId}:${i.unlockFamily}:${i.unlockId}`}>{lockName(i.deviceId)} · {t(`sl.m.${i.unlockFamily}` as PmsKey)} #{i.unlockId} → <b>{i.label}</b>
          {canSetup && <> <button type="button" className="linkButton" disabled={busy} onClick={() => void post({ action: "identity", ...i, label: "", staffUserId: null })}>{t("sl.remove")}</button></>}</li>)}</ul>}
        {canSetup && v.locks.length > 0 && (
          <div className="acSettings">
            <select value={ident.deviceId} onChange={(e) => setIdent({ ...ident, deviceId: e.target.value })}><option value="">{t("sl.locks")}</option>{v.locks.map((l) => <option key={l.deviceId} value={l.deviceId}>{l.name || l.deviceId}{l.roomId ? ` (${room(l.roomId)})` : ""}</option>)}</select>{" "}
            <select value={ident.unlockFamily} onChange={(e) => setIdent({ ...ident, unlockFamily: e.target.value })}>{FAMILIES.map((f) => <option key={f} value={f}>{t(`sl.m.${f}` as PmsKey)}</option>)}</select>{" "}
            <input placeholder={t("sl.unlockId")} value={ident.unlockId} onChange={(e) => setIdent({ ...ident, unlockId: e.target.value })} style={{ width: 90 }} />{" "}
            <input placeholder={t("sl.label")} value={ident.label} onChange={(e) => setIdent({ ...ident, label: e.target.value })} />{" "}
            <select value={ident.staffUserId ?? ""} onChange={(e) => setIdent({ ...ident, staffUserId: e.target.value ? Number(e.target.value) : null })}><option value="">{t("sl.staff")}</option>{v.staff.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select>{" "}
            <button type="button" className="secondaryButton" disabled={busy || !ident.deviceId || !ident.unlockId || (!ident.label && !ident.staffUserId)} onClick={() => void post({ action: "identity", ...ident })}>{t("sl.save")}</button>
          </div>
        )}
      </section>
    </>
  );
}
