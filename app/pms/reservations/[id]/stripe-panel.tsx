"use client";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { pmsLocale, pmsT, type PmsKey, type PmsLang } from "@/lib/pms-i18n";

/** «€150,00» in Greek, «€150.00» otherwise: the amount to type again, in the same form as the input field. */
function pendingAmount(cents: number, lang: PmsLang) {
  const n = (cents / 100).toFixed(2);
  return `€${lang === "el" ? n.replace(".", ",") : n}`;
}

type Unknown = { id: number; amountCents: number; createdAt: number; automatic: boolean; paymentIntent?: string | null };
type State = { configured: boolean; authorization: { cents: number; at: number; capturing?: boolean } | null; savedCard: boolean; balanceCents: number; heldDays?: number; deadline: number | null; unknown?: Unknown[]; dispute?: { id: number; amountCents: number; createdAt: number; kind?: string } | null; staleLink?: { id: number; session: string | null; amountCents: number } | null; refundable?: { paymentIntent: string; paidCents: number; refundedCents: number; refundableCents: number; at: number }[]; unbooked?: { refundId: string; paymentIntent: string; cents: number; status: string }[]; refundHold?: boolean };
/** «Δεν έγινε χρέωση» needs a typed confirmation: the prompt says why (unknown-card-charge confirmUnknownNotCharged). */
const TYPE_CONFIRM: Record<string, PmsKey> = { no_customer: "stp.unknown.typeConfirmNoCustomer", too_many: "stp.unknown.typeConfirmTooMany", missing: "stp.unknown.typeConfirmMissing", currency: "stp.unknown.typeConfirmCurrency", disputed: "stp.unknown.typeConfirmDisputed" };
const UNKNOWN_ERRORS = ["CLOSE_CHECK_MONEY", "INVALID_PAYMENT_ID", "NOT_UNKNOWN", "PI_NOT_FOUND", "PI_NOT_SUCCEEDED", "PI_CUSTOMER_MISMATCH", "PI_AMOUNT_MISMATCH", "PI_OTHER_OPERATION", "PI_ALREADY_RECORDED", "PI_REFUNDED", "PI_DISPUTED", "PI_CURRENCY_MISMATCH", "PI_TOO_OLD", "STRIPE_UNREACHABLE", "CONFIRM_NO_CHARGE", "UNKNOWN_CHARGE_FOUND"];

// Stripe virtual terminal: capture / release a held amount, or charge the card saved at booking.
export function StripePanel({ lang, bookingId, canWrite }: { lang: PmsLang; bookingId: number; canWrite: boolean }) {
  const t = pmsT(lang);
  const router = useRouter();
  const [state, setState] = useState<State | null>(null);
  const [capture, setCapture] = useState("");
  const [charge, setCharge] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  // «Επιστροφή μέσω Stripe»: one request id per payment and amount, made when the confirmation first opens and kept until
  // the server gives a definite answer — a retry after a timeout sends the same id, so Stripe never refunds twice
  const refundRequests = useRef(new Map<string, string>());
  // consecutive «no definite answer» replies per request id (see act)
  const refundUnsure = useRef(new Map<string, number>());
  const euro = (c: number) => new Intl.NumberFormat(pmsLocale(lang), { style: "currency", currency: "EUR" }).format(c / 100);
  async function load() {
    const r = await fetch(`/api/pms/reservations/${bookingId}/stripe`, { cache: "no-store" }).catch(() => null);
    const d = r && r.ok ? await r.json() : null;
    if (!d) return;
    setState({ ...d, heldDays: d.authorization ? Math.floor((Date.now() - d.authorization.at) / 86_400_000) : 0 });
    setCapture(d.authorization ? String(d.authorization.cents / 100) : "");
    setCharge(d.balanceCents > 0 ? String(d.balanceCents / 100) : "");
  }
  useEffect(() => { queueMicrotask(() => void load()); }, [bookingId]); // eslint-disable-line react-hooks/exhaustive-deps
  async function act(body: object, confirmText: string | null) {
    if (confirmText !== null && !confirm(confirmText)) return;
    setBusy(true); setMsg(null);
    try {
      const r = await fetch(`/api/pms/reservations/${bookingId}/stripe`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const d = await r.json().catch(() => ({ ok: false, error: `HTTP_${r.status}` }));
      const [code, detail] = String(d.error ?? "").split(":");
      // a definite answer to a refund (done, or refused before Stripe): the next refund gets a new request id; Stripe
      // unreachable / a server error: kept (the refund may have gone through — a retry must be the same request)
      const requestId = (body as { action?: string; requestId?: string }).action === "refund" ? (body as { requestId?: string }).requestId : undefined;
      if (requestId && r.status < 500 && code !== "STRIPE_UNREACHABLE") { refundUnsure.current.delete(requestId); for (const [k, v] of refundRequests.current) if (v === requestId) refundRequests.current.delete(k); }
      else if (requestId) {
        // 2nd review: Stripe stores the FIRST reply to an idempotency key (24 h), a 500 included — after a second
        // consecutive unreachable / server error for the same id it is dropped, so a later retry can get through.
        // Trade-off: if the first try did reach Stripe and refund, a retry with a new id could refund again; the
        // server's checks (what this payment still has refundable on the folio, what Stripe still holds — read from
        // Stripe before each refund) and the webhook booking the first refund make that unlikely.
        const n = (refundUnsure.current.get(requestId) ?? 0) + 1;
        if (n >= 2) { refundUnsure.current.delete(requestId); for (const [k, v] of refundRequests.current) if (v === requestId) refundRequests.current.delete(k); }
        else refundUnsure.current.set(requestId, n);
      }
      // PAYMENT_PENDING:<cents>: the unfinished charge can only be repeated with its own amount
      const pendingCents = code === "PAYMENT_PENDING" && /^\d+$/.test(detail ?? "") ? Number(detail) : null;
      // CONFIRM_PAYMENT_IN_PROGRESS:<cents>: the guest's balance page is open or awaiting the bank; staff may charge anyway
      // (a capture asks the same three questions: the texts name the capture)
      const capturing = (body as { action?: string }).action === "capture";
      if (code === "CONFIRM_PAYMENT_IN_PROGRESS" && !("confirmInProgress" in body)) {
        if (confirm(t(capturing ? "stp.confirmCaptureInProgress" : "stp.confirmInProgress", { amount: euro(Number(detail) || 0) }))) { setBusy(false); return act({ ...body, confirmInProgress: true }, null); }
        return;
      }
      // CONFIRM_UNKNOWN_CHARGE:<cents,…>: a card charge has an unknown result (the card may already have been charged);
      // staff may charge anyway (the panel normally asks first, this covers a charge that became unknown meanwhile)
      if (code === "CONFIRM_UNKNOWN_CHARGE" && !("confirmUnknown" in body)) {
        if (confirm(t(capturing ? "stp.confirmCaptureUnknown" : "stp.confirmChargeUnknown", { amount: euro(Number((body as { amountCents?: number }).amountCents) || 0), unknown: String(detail ?? "").split(",").map((c) => euro(Number(c) || 0)).join(", ") }))) { setBusy(false); return act({ ...body, confirmUnknown: true }, null); }
        return;
      }
      // CONFIRM_DISPUTE_HOLD:<cents>[:close]: a disputed payment of the stay is with the guest's bank (dispute hold), or
      // (`:close`) collection is paused after a closed check of a capture Stripe no longer finds (close hold); staff may
      // charge anyway after confirming (the panel asks first, this covers a hold that appeared meanwhile)
      if (code === "CONFIRM_DISPUTE_HOLD" && !("confirmDisputeHold" in body)) {
        const promptKey = String(d.error).split(":")[2] === "close" ? (capturing ? "stp.confirmCaptureCloseHold" : "stp.confirmChargeCloseHold") : capturing ? "stp.confirmCaptureDispute" : "stp.confirmChargeDispute";
        if (confirm(t(promptKey, { amount: euro(Number((body as { amountCents?: number }).amountCents) || 0), disputed: euro(Number(detail) || 0) }))) { setBusy(false); return act({ ...body, confirmDisputeHold: true }, null); }
        return;
      }
      // CONFIRM_AUTHORIZATION_OPEN:<cents>: a hold on the card of the stay is still open (capturing it later would charge
      // the guest again); staff may charge anyway after confirming — capturing or releasing the hold first is the normal way
      if (code === "CONFIRM_AUTHORIZATION_OPEN" && !("confirmAuthorizationOpen" in body)) {
        if (confirm(t("stp.confirmChargeAuthorization", { amount: euro(Number((body as { amountCents?: number }).amountCents) || 0), held: euro(Number(detail) || 0) }))) { setBusy(false); return act({ ...body, confirmAuthorizationOpen: true }, null); }
        return;
      }
      // CONFIRM_CAPTURE_EXCEEDS_BALANCE:<cents owed>: the capture is more than the stay still owes (an overpayment)
      if (code === "CONFIRM_CAPTURE_EXCEEDS_BALANCE" && !("confirmExceedsBalance" in body)) {
        if (confirm(t("stp.confirmCaptureExceeds", { amount: euro(Number((body as { amountCents?: number }).amountCents) || 0), owed: euro(Number(detail) || 0) }))) { setBusy(false); return act({ ...body, confirmExceedsBalance: true }, null); }
        return;
      }
      // CONFIRM_PARTIAL_REFUND:<kept>,<refunded>: «Η χρέωση έγινε» on a partly refunded payment records the amount kept;
      // the figures confirmed are sent back (the server asks again with new ones if more was refunded meanwhile)
      if (code === "CONFIRM_PARTIAL_REFUND" && (body as { confirmPartial?: string }).confirmPartial !== detail) {
        const [kept, refunded] = String(detail ?? "").split(",").map((c) => Number(c) || 0);
        if (confirm(t("stp.unknown.confirmPartial", { kept: euro(kept), refunded: euro(refunded) }))) { setBusy(false); return act({ ...body, confirmPartial: detail }, null); }
        return;
      }
      // CONFIRM_CLOSE_CAPTURE: «Κλείσιμο ελέγχου» of a capture Stripe no longer finds — it may have gone through under a
      // previous Stripe account; a second acknowledgement (the stay's automatic collection then pauses until «Άρση»)
      if (code === "CONFIRM_CLOSE_CAPTURE" && !("confirmCapture" in body)) {
        if (confirm(t("stp.closeCheck.confirmCapture"))) { setBusy(false); return act({ ...body, confirmCapture: true }, null); }
        return;
      }
      // «Δεν έγινε χρέωση» while Stripe cannot tell (not answering / no Stripe customer / too many payments / the payment
      // not found with the current key) or shows only a disputed or other-currency charge: staff type the confirmation
      if (code === "CONFIRM_NO_CHARGE" && !("confirmText" in body)) {
        const typed = prompt(t(TYPE_CONFIRM[detail ?? ""] ?? "stp.unknown.typeConfirm"));
        if (typed) { setBusy(false); return act({ ...body, confirmText: typed }, null); }
        return;
      }
      // CONFIRM_RELEASE_LINK:<reason>: Stripe cannot confirm the guest's page expired — staff type ΑΠΟΔΕΣΜΕΥΣΗ / RELEASE
      // (`forbidden`: the Stripe key may not read payments — the prompt says so); a wrong word answers it again: shown below
      if (code === "CONFIRM_RELEASE_LINK" && !("confirmText" in body)) {
        const typed = prompt(t(detail === "forbidden" ? "stp.releaseLink.typeConfirm.forbidden" : "stp.releaseLink.typeConfirm"));
        if (typed) { setBusy(false); return act({ ...body, confirmText: typed }, null); }
        return;
      }
      // Π2 refund answers: amounts named in the code (REFUND_EXCEEDS_*:<cents>) or the Stripe code (REFUND_REFUSED:<code>)
      if (!d.ok && (code.startsWith("REFUND_") || code === "CONFIRM_REFUND")) {
        setMsg({ ok: false, text: t(`stp.err.${code}` as PmsKey, { amount: euro(Number(detail) || 0), code: detail ?? "" }) });
        if (code === "REFUND_EXCEEDS_STRIPE" || code === "REFUND_ALREADY_REFUNDED") { await load(); router.refresh(); }
        return;
      }
      if (pendingCents !== null) setCharge(String(pendingCents / 100));
      setMsg(d.ok ? { ok: true, text: t(`stp.done.${d.action}` as PmsKey) } : { ok: false, text: ["NO_AUTHORIZATION", "NO_SAVED_CARD", "AMOUNT_EXCEEDS_AUTHORIZATION", "AMOUNT_EXCEEDS_BALANCE", "AUTHENTICATION_REQUIRED", "CARD_DECLINED", "AUTHORIZATION_NOT_CAPTURABLE", "NO_DISPUTE_HOLD", "PAYMENT_NOT_CONFIGURED", "STRIPE_PAYMENT_IN_PROGRESS", "PAYMENT_PROCESSING", "PAYMENT_PENDING", "PAYMENT_UNKNOWN", "PREVIOUS_PAYMENT_SETTLED", "CAPTURE_PENDING", "CAPTURE_NOT_DONE", "CAPTURE_FAILED", "AUTHORIZATION_MISSING", "CONFIRM_CLOSE_CHECK", "CLOSE_CHECK_OPEN", "CLOSE_CHECK_NOT_DEFINITIVE", "USE_CLOSE_CHECK", "NO_STALE_LINK", "BALANCE_PAGE_PAID", "BALANCE_PAGE_PROCESSING", "CONFIRM_RELEASE_LINK", "LINK_CHANGED", "STRIPE_PERMISSION"].includes(code) ? t(`stp.err.${code}` as PmsKey, { amount: pendingCents === null ? "" : pendingAmount(pendingCents, lang) }).trim().replace(/:$/, ".") : UNKNOWN_ERRORS.includes(code) ? t(`stp.err.${code}` as PmsKey, { code: detail ?? "" }) : t("stp.err.other", { code: d.error ?? r.status }) });
      if (d.ok || ["BALANCE_PAGE_PAID", "NO_STALE_LINK", "LINK_CHANGED", "PREVIOUS_PAYMENT_SETTLED", "PAYMENT_UNKNOWN", "CAPTURE_PENDING", "CAPTURE_NOT_DONE", "AUTHORIZATION_NOT_CAPTURABLE", "AUTHORIZATION_MISSING"].includes(code)) { await load(); router.refresh(); }
    } finally { setBusy(false); }
  }
  /**
   * «Η χρέωση έγινε»: a row that is itself a Stripe payment (capture, balance link, deposit, held charge) is checked and
   * recorded by the server with that payment — nothing to type; otherwise the payment id, suggested from a fresh lookup.
   */
  async function recordUnknown(op: Unknown) {
    if (op.paymentIntent) return void act({ action: "unknown_charged", opId: op.id }, t("stp.unknown.confirmChargedPi", { amount: euro(op.amountCents), pi: op.paymentIntent }));
    setBusy(true);
    let suggested = "";
    try {
      const r = await fetch(`/api/pms/reservations/${bookingId}/stripe`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "unknown_lookup", opId: op.id }) }).catch(() => null);
      const d = r && r.ok ? await r.json().catch(() => null) : null;
      // only a match whose money the hotel holds is suggested (a partly refunded one records the amount kept, after
      // CONFIRM_PARTIAL_REFUND); a disputed / fully refunded / other-currency match is refused
      suggested = (d?.candidates as { id: string; live?: boolean }[] | undefined)?.find((c) => c.live)?.id ?? "";
    } finally { setBusy(false); }
    const pi = prompt(t("stp.unknown.askPi", { amount: euro(op.amountCents) }), suggested)?.trim();
    if (pi) await act({ action: "unknown_charged", opId: op.id, paymentIntentId: pi }, null);
  }
  /**
   * «Κλείσιμο ελέγχου» (a money hold: `opId`; the card hold: none): staff type ΚΛΕΙΣΙΜΟ / CLOSE; the server reads Stripe
   * first and closes it only when the payment is not there or is over without money (lib/unknown-card-charge closeCheck).
   */
  function closeCheck(opId: number | null, amountCents: number) {
    const typed = prompt(t("stp.closeCheck.typeConfirm", { amount: euro(amountCents) }));
    if (typed) void act(opId ? { action: "check_close", opId, confirmText: typed } : { action: "check_close", confirmText: typed }, null);
  }
  /** «Επιστροφή μέσω Stripe»: a confirm with the amount, then the amount typed again (checked by the server too). */
  function refund(pi: string, amountCents: number) {
    const key = `${pi}:${amountCents}`;
    if (!refundRequests.current.has(key)) refundRequests.current.set(key, crypto.randomUUID());
    const requestId = refundRequests.current.get(key)!;
    if (!confirm(t("stp.refund.confirm", { amount: euro(amountCents) }))) return;
    const typed = prompt(t("stp.refund.typeAmount", { amount: euro(amountCents) }));
    if (typed === null) return;
    void act({ action: "refund", paymentIntentId: pi, amountCents, confirmAmountCents: Math.round(Number(typed.replace(/[€\s]/g, "").replace(",", ".")) * 100), requestId }, null);
  }
  const unknown = state?.unknown ?? [];
  const refundable = state?.configured ? state.refundable ?? [] : [];
  const unbooked = state?.unbooked ?? [];
  if (!state || (!state.deadline && !unknown.length && !state.dispute && !state.staleLink && !refundable.length && !unbooked.length && !state.refundHold && (!state.configured || (!state.authorization && !state.savedCard)))) return null;
  const cents = (v: string) => Math.round(Number(v.replace(",", ".")) * 100);
  return (
    <article className="card stripePanel">
      <h2>💳 {t("stp.title")}</h2>
      {state.refundHold && <p className="deadlineWarn" data-refund-hold role="note"><b>⚠️ {t("stp.refundHold")}</b></p>}
      {unknown.map((op) => (
        <section key={op.id} className="deadlineWarn" data-unknown-charge={op.id}>
          <p><b>⚠️ {t("stp.unknown.title", { amount: euro(op.amountCents), when: new Date(op.createdAt).toLocaleString(pmsLocale(lang), { timeZone: "Europe/Athens", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) })}</b><small>{t("stp.unknown.help")}</small></p>
          {canWrite && <div className="stripeRow">
            {/* «Η χρέωση έγινε» is verified at Stripe: only with Stripe connected; without it «Δεν έγινε» is the typed path */}
            {state.configured && <button type="button" disabled={busy} onClick={() => void recordUnknown(op)}>{t("stp.unknown.charged")}</button>}
            <button type="button" className="secondaryButton" disabled={busy} onClick={() => {
              if (state.configured) return void act({ action: "unknown_not_charged", opId: op.id }, t("stp.unknown.confirmNot", { amount: euro(op.amountCents) }));
              const typed = prompt(t("stp.unknown.typeConfirmNoStripe", { amount: euro(op.amountCents) }));
              if (typed) void act({ action: "unknown_not_charged", opId: op.id, confirmText: typed }, null);
            }}>{t("stp.unknown.notCharged")}</button>
            {state.configured && <button type="button" className="secondaryButton" disabled={busy} onClick={() => closeCheck(op.id, op.amountCents)}>{t("stp.closeCheck")}</button>}
          </div>}
        </section>
      ))}
      {state.dispute && (
        <section className="deadlineWarn" data-dispute-hold={state.dispute.id}>
          {/* a dispute hold, or a close hold (a capture Stripe no longer finds was closed): the same «Άρση» lifts either */}
          <p><b>⚠️ {t(state.dispute.kind === "close_hold" ? "stp.closeHold.title" : "stp.dispute.title")}</b><small>{t(state.dispute.kind === "close_hold" ? "stp.closeHold.help" : "stp.dispute.help")}</small></p>
          {canWrite && <div className="stripeRow"><button type="button" className="secondaryButton" disabled={busy} onClick={() => act({ action: "dispute_release" }, t(state.dispute?.kind === "close_hold" ? "stp.closeHold.confirmRelease" : "stp.dispute.confirmRelease"))}>{t("stp.dispute.release")}</button></div>}
        </section>
      )}
      {state.staleLink && (
        <section className="deadlineWarn" data-stale-link={state.staleLink.id}>
          {/* a guest's balance page past its expiry that Stripe has not released: no automatic charge or cancellation */}
          <p><b>⚠️ {t("stp.releaseLink.title", { amount: euro(state.staleLink.amountCents) })}</b><small>{t("stp.releaseLink.help")}</small></p>
          {canWrite && <div className="stripeRow"><button type="button" className="secondaryButton" disabled={busy} onClick={() => act({ action: "release_link" }, t("stp.releaseLink.confirm"))}>{t("stp.releaseLink")}</button></div>}
        </section>
      )}
      {state.deadline && (
        <section className="deadlineWarn">
          <p><b>⚠️ {t("stp.deadline", { when: new Date(state.deadline).toLocaleString(pmsLocale(lang), { timeZone: "Europe/Athens", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) })}</b><small>{t("stp.deadlineHelp")}</small></p>
          {canWrite && <div className="stripeRow"><button type="button" className="secondaryButton" disabled={busy} onClick={() => act({ action: "clear_deadline" }, t("stp.confirmKeep"))}>{t("stp.keep")}</button></div>}
        </section>
      )}
      {state.authorization && (
        <section>
          <p><b>{t("stp.held", { amount: euro(state.authorization.cents) })}</b><small>{t("stp.heldAgo", { days: state.heldDays ?? 0 })}</small>{state.authorization.capturing && <small role="status">{t("stp.capturePending")}</small>}</p>
          {canWrite && <div className="stripeRow">
            <label>{t("stp.amount")}<input type="number" min="0.01" step="0.01" max={state.authorization.cents / 100} value={capture} onChange={(e) => setCapture(e.target.value)} /></label>
            <button type="button" disabled={busy || !(cents(capture) > 0) || cents(capture) > state.authorization.cents} onClick={() => act({ action: "capture", amountCents: cents(capture) }, t("stp.confirmCapture", { amount: euro(cents(capture)) }))}>{t("stp.capture")}</button>
            <button type="button" className="danger" disabled={busy} onClick={() => act({ action: "release" }, t("stp.confirmRelease"))}>{t("stp.release")}</button>
            {state.configured && <button type="button" className="secondaryButton" disabled={busy} onClick={() => closeCheck(null, state.authorization?.cents ?? 0)}>{t("stp.closeCheck")}</button>}
          </div>}
        </section>
      )}
      {state.savedCard && (
        <section>
          <p><b>{t("stp.savedCard")}</b><small>{t("stp.balance", { amount: euro(state.balanceCents) })}</small></p>
          {canWrite && state.balanceCents > 0 && <div className="stripeRow">
            <label>{t("stp.amount")}<input type="number" min="0.01" step="0.01" max={state.balanceCents / 100} value={charge} onChange={(e) => setCharge(e.target.value)} /></label>
            <button type="button" disabled={busy || !(cents(charge) > 0) || cents(charge) > state.balanceCents} onClick={() => act(unknown.length ? { action: "charge", amountCents: cents(charge), confirmUnknown: true } : state.dispute ? { action: "charge", amountCents: cents(charge), confirmDisputeHold: true } : { action: "charge", amountCents: cents(charge) }, unknown.length ? t("stp.confirmChargeUnknown", { amount: euro(cents(charge)), unknown: unknown.map((op) => euro(op.amountCents)).join(", ") }) : state.dispute ? t(state.dispute.kind === "close_hold" ? "stp.confirmChargeCloseHold" : "stp.confirmChargeDispute", { amount: euro(cents(charge)), disputed: euro(state.dispute.amountCents) }) : t("stp.confirmCharge", { amount: euro(cents(charge)) }))}>{t("stp.charge")}</button>
          </div>}
        </section>
      )}
      {refundable.length > 0 && (
        <section id="stripe-refund" data-stripe-refund>
          <p><b>{t("stp.refund.title")}</b></p>
          {refundable.map((p) => <RefundRow key={p.paymentIntent} payment={p} euro={euro} label={t("stp.refund.payment", { pi: p.paymentIntent, paid: euro(p.paidCents) }) + (p.refundedCents > 0 ? t("stp.refund.refunded", { amount: euro(p.refundedCents) }) : "")} amountLabel={t("stp.amount")} button={t("stp.refund.button")} disabled={busy || !canWrite} onRefund={(cents) => refund(p.paymentIntent, cents)} />)}
        </section>
      )}
      {unbooked.length > 0 && (
        <section data-stripe-unbooked>
          <p><b>{t("stp.unbooked.title")}</b></p>
          {unbooked.map((u) => <p key={`${u.refundId}:${u.status}`}><small>{t(u.status === "predates" ? "stp.unbooked.predates" : "stp.unbooked.before_live", { amount: euro(u.cents), id: u.refundId })}</small></p>)}
        </section>
      )}
      {msg && <p className={`testResult ${msg.ok ? "ok" : "fail"}`} role="status">{msg.ok ? "✅ " : "❌ "}{msg.text}</p>}
    </article>
  );
}

/** One refundable Stripe payment: the amount (all that is left by default, never more) and the refund button. */
function RefundRow({ payment, euro, label, amountLabel, button, disabled, onRefund }: { payment: { paymentIntent: string; refundableCents: number }; euro: (c: number) => string; label: string; amountLabel: string; button: string; disabled: boolean; onRefund: (cents: number) => void }) {
  const [value, setValue] = useState(String(payment.refundableCents / 100));
  const cents = Math.round(Number(value.replace(",", ".")) * 100);
  return (
    <div className="stripeRow">
      <small>{label}</small>
      <label>{amountLabel}<input type="number" min="0.01" step="0.01" max={payment.refundableCents / 100} value={value} onChange={(e) => setValue(e.target.value)} /></label>
      <button type="button" className="secondaryButton" disabled={disabled || !(cents > 0) || cents > payment.refundableCents} onClick={() => onRefund(cents)} title={euro(payment.refundableCents)}>{button}</button>
    </div>
  );
}
