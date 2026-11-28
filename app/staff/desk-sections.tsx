"use client";
import { useCallback, useEffect, useState } from "react";
import type { PmsKey, PmsLang, pmsT } from "@/lib/pms-i18n";
import { requestDetailsSummary, tvRequestLabels } from "@/lib/tv-requests-core";
import type { TvRequestRow } from "@/lib/tv-requests";

type T = ReturnType<typeof pmsT>;
type Stay = { id: number; version: number; guest: string; room: string | null; people: number; status: string; prefs?: string[] };
type Order = { id: number; kind: string; title: string; amountCents: number; reference: string; guest: string; room: string | null; date: string | null; time: string | null; note: string };
type Inspect = { id: number; status: string; type: string; room: string; cleanedBy: string; mine: boolean; inspector: string | null; canApprove: boolean };
type Reception = { arrivals: Stay[]; departures: Stay[]; requests: TvRequestRow[]; inspect: Inspect[]; orders: Order[] };
type Notice = { id: number; room_code: string; severity: string; description: string; reporter_name: string | null; reported_at: number; photo_ids: number[]; assignee_name?: string | null };
type Can = { checkInOut: boolean; housekeepingWrite: boolean; resolve: boolean; folioWrite?: boolean };

const time = (ms: number, lang: PmsLang) => new Date(ms).toLocaleTimeString(lang === "el" ? "el-GR" : "en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Athens" });

function usePart<D>(part: string, refreshKey: number) {
  const [data, setData] = useState<D | null>(null);
  const load = useCallback(async () => {
    try {
      const d = await (await fetch(`/api/pms/staff-app?part=${part}`, { cache: "no-store" })).json();
      if (d.ok && d[part]) setData(d[part]);
    } catch { /* keep */ }
  }, [part]);
  useEffect(() => {
    queueMicrotask(() => void load());
    const timer = setInterval(() => void load(), 20_000);
    return () => clearInterval(timer);
  }, [load, refreshKey]);
  return [data, load] as const;
}

async function call(url: string, method: string, body: unknown, t: T, toast: (s: string) => void): Promise<boolean | "warned"> {
  const r = await fetch(url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) { const k = `err.${d.error}` as PmsKey; toast(t(k) !== k ? t(k) : t("desk.actionFailed")); }
  // v205: a check-in that went ahead with a TV-privacy warning — shown instead of the plain success message.
  if (r.ok && (d.warning === "TV_PRIVACY_PENDING" || d.warning === "TV_PRIVACY_NOT_PROTECTED")) { toast(t(`warn.${d.warning}` as PmsKey)); if (d.warning === "TV_PRIVACY_PENDING") window.alert(t("warn.TV_PRIVACY_PENDING")); return "warned"; }
  return r.ok;
}

/** Front desk on the phone: arrivals and departures, TV requests, rooms waiting for inspection. */
export function ReceptionSection({ lang, t, can, refreshKey, toast }: { lang: PmsLang; t: T; can: Can; refreshKey: number; toast: (s: string) => void }) {
  const [data, load] = usePart<Reception>("reception", refreshKey);
  const [busy, setBusy] = useState(false);
  const act = async (url: string, method: string, body: unknown, ok: string) => {
    setBusy(true);
    try { const res = await call(url, method, body, t, toast); if (res === "warned") await load(); else if (res) { toast(ok); await load(); } } finally { setBusy(false); }
  };
  if (!data) return <p className="hkEmpty">…</p>;
  const stay = (s: Stay, action: "check_in" | "check_out") => (
    <li key={s.id} className="stRow">
      <span className="hkCode sm">{s.room ?? "—"}</span>
      <span className="stMain"><b>{s.guest}</b><small>{t("stf.people", { n: s.people })} · {t(`stf.status.${s.status}` as PmsKey)}</small>{s.prefs && s.prefs.length > 0 && <span className="stPrefs">{s.prefs.map((p) => <i key={p}>{p}</i>)}</span>}</span>
      {can.checkInOut && ((action === "check_in" && s.status === "confirmed") || (action === "check_out" && s.status === "checked_in")) && (
        <button type="button" className="stBtn" disabled={busy} onClick={() => void act(`/api/pms/reservations/${s.id}`, "PATCH", { action, version: s.version }, t(action === "check_in" ? "stf.checkedIn" : "stf.checkedOut"))}>{action === "check_in" ? "Check-in" : "Check-out"}</button>
      )}
    </li>
  );
  return (
    <div className="stSections">
      <section className="stCard"><h2>🧳 {t("stf.arrivals")} <em>{data.arrivals.length}</em></h2>{data.arrivals.length ? <ul>{data.arrivals.map((s) => stay(s, "check_in"))}</ul> : <p className="hkEmpty sm">{t("stf.none")}</p>}</section>
      <section className="stCard"><h2>👋 {t("stf.departures")} <em>{data.departures.length}</em></h2>{data.departures.length ? <ul>{data.departures.map((s) => stay(s, "check_out"))}</ul> : <p className="hkEmpty sm">{t("stf.none")}</p>}</section>
      {data.orders.length > 0 && (
        <section className="stCard">
          <h2>🛎️ {t("go.title")} <em>{data.orders.length}</em></h2>
          <ul>{data.orders.map((o) => (
            <li key={o.id} className="stRow">
              <span className="hkCode sm">{o.room ?? "—"}</span>
              <span className="stMain"><b>{o.title}</b><small>{o.guest} · {(o.amountCents / 100).toLocaleString(lang === "el" ? "el-GR" : "en-GB", { style: "currency", currency: "EUR" })}{o.date ? ` · ${o.date.split("-").reverse().join("/")}` : ""}{o.time ? ` ${o.time}` : ""}{o.note ? ` · ${o.note}` : ""}</small></span>
              {can.folioWrite && <>
                <button type="button" className="stBtn" disabled={busy} onClick={() => void act("/api/pms/guest-orders", "POST", { action: "confirm", id: o.id }, t("go.done"))}>✓</button>
                <button type="button" className="stBtn ghost" disabled={busy} onClick={() => { const reason = prompt(t("go.reason")); if (reason !== null) void act("/api/pms/guest-orders", "POST", { action: "decline", id: o.id, reason }, t("go.done")); }}>✕</button>
              </>}
            </li>
          ))}</ul>
        </section>
      )}
      <section className="stCard">
        <h2>📺 {t("stf.tvRequests")} <em>{data.requests.length}</em></h2>
        {data.requests.length ? <ul>{data.requests.map((q) => { const l = tvRequestLabels[q.kind]; const more = requestDetailsSummary(q.details, lang); return (
          <li key={q.id} className="stRow">
            <span className="hkCode sm">{q.roomCode}</span>
            <span className="stMain"><b>{l.icon} {l[lang]}</b><small>{more ? `${more} · ` : ""}{time(q.createdAt, lang)}</small></span>
            {can.housekeepingWrite && <button type="button" className="stBtn" disabled={busy} onClick={() => void act("/api/pms/tv-requests", "POST", { action: "done", id: q.id }, t("stf.done"))}>✓</button>}
          </li>
        ); })}</ul> : <p className="hkEmpty sm">{t("stf.none")}</p>}
      </section>
      <section className="stCard">
        <h2>🔍 {t("stf.inspect")} <em>{data.inspect.length}</em></h2>
        {data.inspect.length ? <ul>{data.inspect.map((x) => (
          <li key={x.id} className="stRow">
            <span className="hkCode sm">{x.room}</span>
            <span className="stMain"><b>{t(`hkb.st.${x.status}` as PmsKey)}</b><small>{x.cleanedBy} · {x.inspector ? t("hkb.approvedBy", { name: x.inspector }) : t("hkb.approvedByAdmin")}</small></span>
            {x.canApprove && <>
              <button type="button" className="stBtn" disabled={busy} onClick={() => void act(`/api/pms/housekeeping/${x.id}`, "PATCH", { action: "approve" }, t("hkb.updated"))}>✓ {t("stf.approve")}</button>
              <button type="button" className="stBtn ghost" disabled={busy} onClick={() => { const notes = prompt(t("hkb.inspectionNotes")); if (notes?.trim()) void act(`/api/pms/housekeeping/${x.id}`, "PATCH", { action: "reject", notes: notes.trim() }, t("hkb.updated")); }}>↩</button>
            </>}
          </li>
        ))}</ul> : <p className="hkEmpty sm">{t("stf.none")}</p>}
      </section>
    </div>
  );
}

/** Maintenance on the phone: open defects with photos, and "Repaired". */
export function MaintenanceSection({ lang, t, can, refreshKey, toast }: { lang: PmsLang; t: T; can: Can; refreshKey: number; toast: (s: string) => void }) {
  const [data, load] = usePart<{ notices: Notice[] }>("maintenance", refreshKey);
  const [fix, setFix] = useState<Notice | null>(null);
  const [notes, setNotes] = useState("");
  const [state, setState] = useState<"clean" | "dirty">("dirty");
  const [busy, setBusy] = useState(false);
  if (!data) return <p className="hkEmpty">…</p>;
  async function resolve() {
    if (!fix) return;
    setBusy(true);
    try {
      if (await call(`/api/pms/maintenance/${fix.id}`, "PATCH", { resolutionNotes: notes.trim(), postRepairState: state }, t, toast)) { toast(t("stf.repaired")); setFix(null); setNotes(""); await load(); }
    } finally { setBusy(false); }
  }
  return (
    <>
      {data.notices.length === 0 ? <p className="hkEmpty">{t("stf.noDefects")}</p> : (
        <ul className="hkList">
          {data.notices.map((n) => (
            <li key={n.id} className={`hkRoom sev-${n.severity}`}>
              <div className="hkRoomHead static">
                <span className="hkCode">{n.room_code}</span>
                <span className="hkWhat"><b>{t(`mnt.sev.${n.severity}` as PmsKey)}</b><small>{n.reporter_name ?? ""} · {new Date(Number(n.reported_at)).toLocaleString(lang === "el" ? "el-GR" : "en-GB", { weekday: "short", hour: "2-digit", minute: "2-digit", timeZone: "Europe/Athens" })}</small></span>
              </div>
              <div className="hkRoomBody">
                <p className="hkNote">{n.description}</p>
                {n.assignee_name && <p className="hkEmpty sm">👷 {t("vc.assigned", { name: n.assignee_name })}</p>}
                {/* eslint-disable-next-line @next/next/no-img-element */}
                {n.photo_ids.length > 0 && <div className="stPhotos">{n.photo_ids.map((p) => <a key={p} href={`/api/pms/maintenance/photos/${p}`} target="_blank" rel="noreferrer"><img src={`/api/pms/maintenance/photos/${p}`} alt="" loading="lazy" /></a>)}</div>}
                {can.resolve && <button type="button" className="hkBig" onClick={() => { setFix(n); setNotes(""); }}>🔧 {t("stf.markRepaired")}</button>}
              </div>
            </li>
          ))}
        </ul>
      )}
      {fix && (
        <div className="hkSheet" role="dialog" aria-modal="true">
          <div className="hkSheetCard">
            <h2>🔧 {t("stf.markRepaired")} · {fix.room_code}</h2>
            <textarea value={notes} maxLength={4000} autoFocus placeholder={t("stf.whatWasDone")} onChange={(e) => setNotes(e.target.value)} />
            <div className="hkLinen">
              {(["dirty", "clean"] as const).map((s) => <button type="button" key={s} className={state === s ? "done" : ""} onClick={() => setState(s)}>{t(s === "dirty" ? "stf.needsCleaning" : "stf.readyClean")}</button>)}
            </div>
            <div className="hkActions">
              <button type="button" onClick={() => setFix(null)}>{t("hkb.cancel")}</button>
              <button type="button" className="primary" disabled={busy || notes.trim().length < 5} onClick={() => void resolve()}>{t("hkb.submit")}</button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

type Forward = import("@/lib/department-forward").ForwardView;
/** v184: guest requests forwarded to my department(s): «Το είδα» (the guest of a message is told), «Ολοκληρώθηκε». */
export function DepartmentSection({ lang, refreshKey, toast }: { lang: PmsLang; refreshKey: number; toast: (s: string) => void }) {
  const [data, load] = usePart<{ forwards: Forward[] }>("department", refreshKey);
  const [busy, setBusy] = useState(0);
  const el = lang === "el";
  if (!data) return <p className="hkEmpty">…</p>;
  async function mark(id: number, status: "seen" | "done") {
    setBusy(id);
    try {
      const r = await fetch("/api/pms/department-forwards", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id, status }) });
      if (!r.ok) toast(el ? "Δεν έγινε. Δοκιμάστε ξανά." : "Not done. Please try again.");
      await load();
    } finally { setBusy(0); }
  }
  const time = (ms: number) => new Date(ms).toLocaleString(el ? "el-GR" : "en-GB", { weekday: "short", hour: "2-digit", minute: "2-digit", timeZone: "Europe/Athens" });
  if (!data.forwards.length) return <p className="hkEmpty">{el ? "Κανένα αίτημα για το τμήμα σας." : "No requests for your department."}</p>;
  return (
    <ul className="hkList">
      {data.forwards.map((f) => (
        <li key={f.id} className={`hkRoom fwd-${f.status}`}>
          <div className="hkRoomHead static">
            <span className="hkCode">📨</span>
            <span className="hkWhat"><b>{f.department}</b><small>{time(f.createdAt)}{f.by ? ` · ${f.by}` : f.automatic ? (el ? " · από την εφαρμογή" : " · from the app") : ""}</small></span>
          </div>
          <div className="hkRoomBody">
            <p className="hkNote">{f.summary}</p>
            {f.note && <p className="hkEmpty sm">💬 {f.note}</p>}
            {f.status === "done" ? <p className="hkEmpty sm">✓ {el ? "Ολοκληρώθηκε" : "Done"}{f.doneBy ? ` · ${f.doneBy}` : ""}</p> : (
              <div className="stActions">
                {f.status === "sent" && <button type="button" className="hkBig" disabled={busy === f.id} onClick={() => void mark(f.id, "seen")}>👀 {el ? "Το είδα" : "Seen"}</button>}
                <button type="button" className="hkBig" disabled={busy === f.id} onClick={() => void mark(f.id, "done")}>✓ {el ? "Ολοκληρώθηκε" : "Done"}</button>
              </div>
            )}
          </div>
        </li>
      ))}
    </ul>
  );
}
