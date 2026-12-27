"use client";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { pmsT, type PmsKey, type PmsLang } from "@/lib/pms-i18n";

const KNOWN = ["NOTE_REQUIRED", "FORBIDDEN", "NOT_FOUND", "UNBOOKED_CLOSED", "UNBOOKED_NOT_REFUNDABLE", "UNBOOKED_REFUND_PENDING", "PI_NOT_FOUND", "REFUND_NOT_SUCCEEDED", "REFUND_DISPUTED", "REFUND_ALREADY_REFUNDED", "REFUND_REFUSED", "STRIPE_UNREACHABLE", "PAYMENT_NOT_CONFIGURED"];

// T6 «Πληρωμή χωρίς κράτηση»: «Επιστροφή όλου του ποσού» / «Επιλύθηκε εκτός PMS» on one item (app/api/pms/payments/unbooked).
// The refund's idempotency key is made on the server from the hold: pressing twice (or again after «Stripe did not
// answer») sends the same refund.
export function UnbookedActions({ lang, sessionId, amount, guest, canRefund }: { lang: PmsLang; sessionId: number; amount: string; guest: string; canRefund: boolean }) {
  const t = pmsT(lang);
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  async function send(body: Record<string, unknown>) {
    setBusy(true);
    setMsg(null);
    try {
      const r = await fetch("/api/pms/payments/unbooked", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sessionId, ...body }) });
      const d = await r.json().catch(() => ({ ok: false, error: String(r.status) }));
      if (d.ok) setMsg({ ok: true, text: t(`pay.ub.done.${d.action}` as PmsKey) });
      else {
        const [code, detail] = String(d.error ?? "").split(":");
        setMsg({ ok: false, text: KNOWN.includes(code) ? t(`pay.ub.err.${code}` as PmsKey, { code: detail ?? "" }) : t("pay.ub.err.other", { code: d.error ?? r.status }) });
      }
      router.refresh();
    } catch {
      setMsg({ ok: false, text: t("pay.ub.err.STRIPE_UNREACHABLE") });
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="actions">
      {canRefund && <button type="button" disabled={busy} onClick={() => { if (confirm(t("pay.ub.refundConfirm", { amount, guest }))) void send({ action: "refund" }); }}>{t("pay.ub.refund")}</button>}
      <button type="button" className="secondary" disabled={busy} onClick={() => { const note = prompt(t("pay.ub.notePrompt")); if (note !== null) void send({ action: "resolve", note }); }}>{t("pay.ub.resolve")}</button>
      {msg && <small className={msg.ok ? "pos" : "neg"} role="status">{msg.text}</small>}
    </div>
  );
}
