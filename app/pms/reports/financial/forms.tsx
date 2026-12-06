"use client";
import { useState } from "react";

const ERR: Record<string, [string, string]> = {
  PERIOD_LOCKED: ["Ο μήνας έχει κλειδωθεί — η νέα τιμή μπορεί να ισχύσει μόνο από μεταγενέστερη ημερομηνία.", "That month is locked — the new value can only start later."],
  REASON_REQUIRED: ["Για ημερομηνία στο παρελθόν γράψτε αιτιολογία (π.χ. «συμβόλαιο 2025»).", "A past start date needs a reason (e.g. “2025 contract”)."],
  VERSION_EXISTS: ["Υπάρχει ήδη τιμή που ξεκινά την ίδια ημέρα.", "A value starting that day already exists."],
  MONTH_NOT_ENDED: ["Ο μήνας δεν έχει τελειώσει.", "The month has not ended."],
  FUTURE_MONTH: ["Μελλοντικός μήνας.", "Future month."],
  INVALID_CHANNEL: ["Μη έγκυρο κανάλι.", "Invalid channel."],
};
async function post(body: Record<string, unknown>, el: boolean, setMsg: (s: string) => void) {
  const r = await fetch("/api/pms/economics", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({ ok: false }));
  const e = ERR[String(j.error)];
  setMsg(j.ok ? (el ? "Αποθηκεύτηκε" : "Saved") : e ? e[el ? 0 : 1] : `${el ? "Σφάλμα" : "Error"}: ${j.error ?? r.status}`);
  if (j.ok) location.reload();
}
const cents = (v: string) => Math.round(Number(v.replace(",", ".")) * 100);
const today = () => new Date().toISOString().slice(0, 10);

export function CommissionForm({ el }: { el: boolean }) {
  const [channel, setChannel] = useState("booking.com"), [c, setC] = useState(""), [f, setF] = useState("0"), [from, setFrom] = useState(today()), [reason, setReason] = useState(""), [msg, setMsg] = useState("");
  return (
    <div className="card">
      <h3>{el ? "Νέα προμήθεια καναλιού (από ημερομηνία)" : "New channel commission (from a date)"}</h3>
      <label>{el ? "Κανάλι" : "Channel"} <input value={channel} onChange={(e) => setChannel(e.target.value)} /></label>
      <label>{el ? "Προμήθεια %" : "Commission %"} <input inputMode="decimal" value={c} onChange={(e) => setC(e.target.value)} /></label>
      <label>{el ? "Χρέωση κάρτας %" : "Card fee %"} <input inputMode="decimal" value={f} onChange={(e) => setF(e.target.value)} /></label>
      <label>{el ? "Ισχύει από (άφιξη)" : "Valid from (arrival)"} <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></label>
      <label>{el ? "Αιτιολογία (υποχρεωτική για παρελθόν)" : "Reason (required for a past date)"} <input value={reason} onChange={(e) => setReason(e.target.value)} /></label>
      <p>{el ? "Οι παλιές τιμές δεν αλλάζουν: κάθε κράτηση κρατά την τιμή που ίσχυε στην άφιξή της. Μήνες που έχουν κλειδωθεί δεν επηρεάζονται ποτέ." : "Old values never change: each booking keeps the value valid on its arrival. Locked months are never affected."}</p>
      <button type="button" onClick={() => void post({ action: "commission", channel, commissionPercent: Number(c.replace(",", ".")), paymentFeePercent: Number(f.replace(",", ".")), validFrom: from, reason }, el, setMsg)}>{el ? "Αποθήκευση" : "Save"}</button> {msg && <span>{msg}</span>}
    </div>
  );
}

export function CostForm({ el }: { el: boolean }) {
  const [kind, setKind] = useState("per_stay"), [amount, setAmount] = useState(""), [from, setFrom] = useState(today()), [reason, setReason] = useState(""), [msg, setMsg] = useState("");
  return (
    <div className="card">
      <h3>{el ? "Άμεσο κόστος διαμονής (από ημερομηνία)" : "Direct stay cost (from a date)"}</h3>
      <label>{el ? "Είδος" : "Kind"} <select value={kind} onChange={(e) => setKind(e.target.value)}><option value="per_stay">{el ? "ανά διαμονή (π.χ. καθαριότητα αναχώρησης)" : "per stay (e.g. departure cleaning)"}</option><option value="per_night">{el ? "ανά νύχτα (π.χ. παροχές, ρεύμα)" : "per night (e.g. amenities, energy)"}</option></select></label>
      <label>{el ? "Ποσό (€)" : "Amount (€)"} <input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} /></label>
      <label>{el ? "Ισχύει από (αναχώρηση)" : "Valid from (departure)"} <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></label>
      <label>{el ? "Αιτιολογία (υποχρεωτική για παρελθόν)" : "Reason (required for a past date)"} <input value={reason} onChange={(e) => setReason(e.target.value)} /></label>
      <button type="button" onClick={() => void post({ action: "cost", kind, amountCents: cents(amount), validFrom: from, reason }, el, setMsg)}>{el ? "Αποθήκευση" : "Save"}</button> {msg && <span>{msg}</span>}
    </div>
  );
}

export function OtaInvoiceForm({ el, month }: { el: boolean; month: string }) {
  const [channel, setChannel] = useState("booking.com"), [m, setM] = useState(month), [amount, setAmount] = useState(""), [ref, setRef] = useState(""), [msg, setMsg] = useState("");
  return (
    <div className="card">
      <h3>{el ? "Τιμολόγιο προμήθειας OTA" : "OTA commission invoice"}</h3>
      <label>{el ? "Κανάλι" : "Channel"} <input value={channel} onChange={(e) => setChannel(e.target.value)} /></label>
      <label>{el ? "Μήνας (αναχωρήσεων)" : "Month (departures)"} <input type="month" value={m} onChange={(e) => setM(e.target.value)} /></label>
      <label>{el ? "Ποσό τιμολογίου (€)" : "Invoice amount (€)"} <input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} /></label>
      <label>{el ? "Αριθμός τιμολογίου" : "Invoice number"} <input value={ref} onChange={(e) => setRef(e.target.value)} /></label>
      <button type="button" onClick={() => void post({ action: "ota_invoice", channel, month: m, invoicedCents: cents(amount), reference: ref }, el, setMsg)}>{el ? "Καταχώριση" : "Record"}</button> {msg && <span>{msg}</span>}
    </div>
  );
}

export function LockButton({ el, month }: { el: boolean; month: string }) {
  const [msg, setMsg] = useState("");
  return <span><button type="button" onClick={() => { if (window.confirm(el ? `Κλείδωμα αποτελεσμάτων ${month}; Το στιγμιότυπο δεν αλλάζει ποτέ.` : `Lock ${month}? The snapshot never changes.`)) void post({ action: "lock", month }, el, setMsg); }}>{el ? "Κλείδωμα μήνα" : "Lock month"}</button> {msg && <span>{msg}</span>}</span>;
}
