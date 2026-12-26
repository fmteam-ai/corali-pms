"use client";
import { useState } from "react";
import { pmsT, type PmsKey, type PmsLang } from "@/lib/pms-i18n";

/** «Αποστολή συνδέσμου πληρωμής υπολοίπου»: queues the guest's «balance» message (email / WhatsApp) with the payment link. */
export function BalanceLinkButton({ lang, bookingId, amount }: { lang: PmsLang; bookingId: number; amount: string }) {
  const t = pmsT(lang);
  const [busy, setBusy] = useState(false), [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  async function send() {
    if (busy || !confirm(t("res.sendBalanceLinkConfirm", { amount }))) return;
    setBusy(true);
    setMsg(null);
    try {
      const r = await fetch(`/api/pms/reservations/${bookingId}/balance-link`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      const d = await r.json().catch(() => ({}));
      if (d.ok) setMsg({ ok: true, text: t("res.balanceLinkQueued", { channels: (d.channels as string[]).map((c) => (c === "email" ? "Email" : "WhatsApp")).join(" + ") }) });
      else setMsg({ ok: false, text: typeof d.error === "string" && /^[A-Z_]+$/.test(d.error) && t(`res.balanceLink.${d.error}` as PmsKey) !== `res.balanceLink.${d.error}` ? t(`res.balanceLink.${d.error}` as PmsKey) : t("res.balanceLink.failed") });
    } catch {
      setMsg({ ok: false, text: t("res.balanceLink.failed") });
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="balanceLink">
      <button type="button" className="secondaryButton" disabled={busy} onClick={send}>{t("res.sendBalanceLink")}</button>
      {msg && <p className={`testResult ${msg.ok ? "ok" : "fail"}`} role="status">{msg.text}</p>}
    </div>
  );
}
