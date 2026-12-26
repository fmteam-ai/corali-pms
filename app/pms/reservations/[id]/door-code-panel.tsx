"use client";
// Owner request 26/12/2026: the reservation's door code (Tuya smart lock). Values only on «Εμφάνιση» (reservations.edit).
import { useCallback, useEffect, useState } from "react";
import { pmsLocale, pmsT, type PmsKey, type PmsLang } from "@/lib/pms-i18n";
import { eventText, type LockEventView } from "@/lib/smart-locks-core";
import type { DoorCodeRow, StaleCodeRow } from "@/lib/smart-locks";

type View = { lock: { enabled: boolean; online: boolean; normallyOpen: boolean } | null; codes: DoorCodeRow[]; staleOnRoom: StaleCodeRow[]; events: LockEventView[] };

export function DoorCodePanel({ lang, bookingId, canEdit, roomCode }: { lang: PmsLang; bookingId: number; canEdit: boolean; roomCode: string }) {
  const t = pmsT(lang);
  const [v, setV] = useState<View | null>(null);
  const [shown, setShown] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const when = (ms: number) => new Date(ms).toLocaleString(pmsLocale(lang), { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "Europe/Athens" });
  const load = useCallback(async () => { const d = await fetch(`/api/pms/reservations/${bookingId}/door-code`, { cache: "no-store" }).then((r) => r.json()).catch(() => null); if (d?.ok) setV(d); }, [bookingId]);
  useEffect(() => { queueMicrotask(() => void load()); }, [load]);
  async function post(body: Record<string, unknown>) {
    setBusy(true); setMsg("");
    try {
      const r = await fetch(`/api/pms/reservations/${bookingId}/door-code`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const d = await r.json().catch(() => ({}));
      if (d.codes) setV(d);
      return { ok: r.ok && d.ok, d };
    } finally { setBusy(false); }
  }
  if (!v || (!v.lock?.enabled && v.codes.length === 0 && !v.staleOnRoom?.length)) return null;
  const active = v.codes.find((c) => c.status === "active" || c.status === "failed");
  // an old code that still opens a door is never hidden in the collapsed history
  const opens = v.codes.filter((c) => c !== active && c.stillOpens);
  const others = v.codes.filter((c) => c !== active && !c.stillOpens);
  const reveal = async (c: { id: number }, clear: boolean) => {
    const { ok, d } = await post({ action: "reveal", id: c.id, clear });
    if (ok) setShown((s) => ({ ...s, [`${c.id}:${clear}`]: String(d.code) })); else setMsg(`${t("sl.failed")} (${d.error ?? ""})`);
  };
  const cleared = async (id: number) => { const { ok, d } = await post({ action: "cleared", id }); setMsg(ok ? t("sl.saved") : `${t("sl.failed")} (${d.error ?? ""})`); };
  // review 26/12/2026: the clear code is typed on the lock of the room the OLD code was made for (c.roomCode), not the booking's current room
  const clearBlock = (c: { id: number; roomCode: string; hasClearCode: boolean }) => (
    <>
      {c.hasClearCode && <><br />{shown[`${c.id}:true`] ? <><code>{shown[`${c.id}:true`]}</code> <small>{t("dc.clearHelp", { room: c.roomCode || roomCode })}</small></> : <button type="button" className="linkButton" disabled={busy} onClick={() => void reveal(c, true)}>{t("dc.showClear")}</button>}</>}
      {" "}<button type="button" className="linkButton" disabled={busy} onClick={() => void cleared(c.id)}>{t("dc.cleared")}</button>
    </>
  );
  const resendText = (c: DoorCodeRow) => (c.resendState === "sent" ? t("dc.resent") : c.resendState === "pending" || c.resendState === "sending" ? t("dc.resendPending") : c.resendState === "no_email" ? t("dc.resendNoEmail") : c.resendState === "failed" ? t("dc.resendFailed") : "");
  const send = async (channel: "email" | "whatsapp") => {
    const { ok, d } = await post({ action: "send", channel });
    if (ok && d.whatsappUrl) window.open(String(d.whatsappUrl), "_blank", "noopener");
    setMsg(ok ? t("dc.sent") : `${t("sl.failed")} (${d.error ?? ""})`);
    if (ok) void load();
  };
  const row = (c: DoorCodeRow) => (
    <li key={c.id}>
      <b>{t(`dc.st.${c.status}` as PmsKey)}</b>{c.roomCode && <> · {t("dc.room", { room: c.roomCode })}</>} · {t(`dc.mode.${c.mode === "online" ? "online" : "offline"}`)}{c.manual && <> · {t("dc.manual")}</>}
      {c.validFrom && c.validTo ? <> · {t("dc.validity", { from: when(c.validFrom), to: when(c.validTo) })}</> : null}
      {c.sentAt ? <> · {t("dc.lastSent", { when: when(c.sentAt) })}</> : null}
      {resendText(c) && <><br /><small><b>{resendText(c)}</b></small></>}
      {c.note.includes("times_changed") && c.status === "active" && <><br /><small className="error">{t("dc.timesChanged")}</small></>}
      {c.error && <><br /><small className="error">{c.error}</small></>}
      {c.clearedAt && <><br /><small>{t("dc.clearedBy", { when: when(c.clearedAt), who: c.clearedBy || "—" })}</small></>}
      {c.stillOpens && c.validTo && <><br /><b className="error">{t(c.status === "withdrawing" ? "dc.stillOpensOnline" : "dc.stillOpens", { to: when(c.validTo), room: c.roomCode || roomCode })}</b></>}
      {canEdit && c.status === "active" && <> {shown[`${c.id}:false`] ? <code style={{ fontSize: "1.3em", letterSpacing: "0.1em" }}>{shown[`${c.id}:false`]}</code> : <button type="button" className="linkButton" disabled={busy} onClick={() => void reveal(c, false)}>{t("dc.show")}</button>}</>}
      {canEdit && c.stillOpens && clearBlock(c)}
    </li>
  );
  return (
    <article>
      <h2>🔐 {t("dc.title")}</h2>
      {v.lock?.normallyOpen && <p className="error"><b>{t("sl.normallyOpen")}</b></p>}
      {(v.staleOnRoom ?? []).map((c) => (
        <p key={`stale-${c.id}`} className="error">
          <b>{t("dc.staleRoom", { to: when(c.validTo) })}</b>{c.reference && <> ({c.bookingId ? <a href={`/pms/reservations/${c.bookingId}`}>{c.reference}</a> : c.reference})</>}
          <br /><small>{t(c.hasClearCode ? "dc.staleHint" : "dc.staleHintNoClear")}</small>
          {canEdit && clearBlock(c)}
        </p>
      ))}
      {!v.lock?.enabled && <p className="muted">{t("dc.noLock")}</p>}
      {active ? <ul>{row(active)}</ul> : <p className="muted">{t("dc.none")}</p>}
      {canEdit && v.lock?.enabled && (
        <p>
          {active?.status === "active" && <><button type="button" className="secondaryButton" disabled={busy} onClick={() => void send("email")}>{t("dc.sendEmail")}</button>{" "}
            <button type="button" className="secondaryButton" disabled={busy} onClick={() => void send("whatsapp")}>{t("dc.sendWhatsapp")}</button>{" "}</>}
          <button type="button" className="linkButton" disabled={busy} onClick={() => void post({ action: "regenerate" }).then(({ ok, d }) => setMsg(ok ? t("sl.saved") : `${t("sl.failed")} (${d.error ?? ""})`))}>{t("dc.regenerate")}</button>
        </p>
      )}
      {msg && <p role="status"><small>{msg}</small></p>}
      {opens.length > 0 && <ul>{opens.map(row)}</ul>}
      {others.length > 0 && <details><summary><small>{others.length}×</small></summary><ul>{others.map(row)}</ul></details>}
      {v.events.length > 0 && <><h3>{t("dc.entries")}</h3><ul>{v.events.slice(0, 30).map((e) => <li key={e.id}><small>{eventText(t, e, when)}</small></li>)}</ul><small className="muted">{t("sl.entriesHelp")}</small></>}
    </article>
  );
}
