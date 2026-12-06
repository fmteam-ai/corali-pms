"use client";
// Directive 2027 §4 — approve / reject from the Approval Center (PMS and phone). Each click sends the hash of exactly
// what is shown, when the page was loaded, and a one-time key (a double tap or a retry never runs twice).
import { useState } from "react";

export type Item = { source: string; id: number; title: string; hash: string; createdAt: number; expired: boolean; content: string; href: string; reasonRequired: boolean };

const CODES: Record<string, [string, string]> = {
  CONTENT_CHANGED: ["Το περιεχόμενο άλλαξε από τότε που ανοίξατε τη σελίδα — ανανεώστε και ελέγξτε ξανά.", "The content changed since you opened the page — reload and check again."],
  EXPIRED: ["Παλιό αίτημα: ανοίξτε το στην ενότητά του για έλεγχο.", "Old request: open it in its module to review."],
  STALE_VIEW: ["Η σελίδα είναι παλιά (πάνω από 30′) — ανανεώστε.", "The page is old (over 30′) — reload."],
  NOT_PENDING: ["Έχει ήδη αποφασιστεί.", "Already decided."],
  ALREADY_HANDLED: ["Έχει ήδη αποφασιστεί.", "Already decided."],
  IN_PROGRESS_OR_DECIDED: ["Κάποιος άλλος το αποφασίζει ή το αποφάσισε ήδη.", "Someone else is deciding or has decided it."],
  FORBIDDEN: ["Δεν έχετε δικαίωμα γι' αυτή την έγκριση.", "You may not approve this."],
  REASON_REQUIRED: ["Γράψτε λόγο απόρριψης.", "Write a reason for rejecting."],
};

/** Release a decision stuck in «executing» (owner/admin; the server checks the module before releasing). */
export function ReleaseButton({ id, el }: { id: number; el: boolean }) {
  const [msg, setMsg] = useState("");
  async function release() {
    const r = await fetch("/api/pms/approvals", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "release", decisionId: id }) });
    const j = await r.json().catch(() => ({}));
    setMsg(j.ok ? (j.code === "RELEASED" ? (el ? "Αποδεσμεύτηκε — μπορεί να αποφασιστεί ξανά" : "Released — can be decided again") : (el ? "Είχε ήδη αποφασιστεί στην ενότητα" : "Already decided in its module")) : `${el ? "Όχι" : "No"}: ${j.code || j.error || r.status}`);
  }
  return msg ? <span>{msg}</span> : <button type="button" onClick={release}>{el ? "Αποδέσμευση" : "Release"}</button>;
}

const newKey = () => (crypto.randomUUID?.() ?? `${Date.now()}-${Math.random()}`).replace(/[^A-Za-z0-9_-]/g, "").padEnd(16, "0");

export function DecideList({ items, viewedAt, el }: { items: Item[]; viewedAt: number; el: boolean }) {
  const [state, setState] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [keys] = useState<Record<string, string>>({});
  async function act(it: Item, approve: boolean) {
    const id = `${it.source}:${it.id}:${approve ? "a" : "r"}`;
    const reason = approve ? "" : (window.prompt(el ? "Λόγος απόρριψης" : "Reason for rejecting", "") ?? null);
    if (reason === null) return;
    keys[id] ??= newKey();
    setBusy(id);
    try {
      const r = await fetch("/api/pms/approvals", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ source: it.source, itemId: it.id, approve, reason, hash: it.hash, viewedAt, idempotencyKey: keys[id] }) });
      const j = await r.json().catch(() => ({}));
      const done = j.outcome === "approved" ? (el ? "✅ Εγκρίθηκε" : "✅ Approved") : j.outcome === "rejected" ? (el ? "❌ Απορρίφθηκε" : "❌ Rejected") : CODES[j.code]?.[el ? 0 : 1] ?? `${el ? "Σφάλμα" : "Error"}: ${j.code || j.error || r.status}`;
      setState((s) => ({ ...s, [`${it.source}:${it.id}`]: done }));
    } finally { setBusy(null); }
  }
  if (!items.length) return <p>{el ? "Τίποτα για έγκριση από εδώ." : "Nothing to approve here."}</p>;
  return (
    <ul className="approvalList">{items.map((it) => {
      const k = `${it.source}:${it.id}`;
      return (
        <li key={k} className="card">
          <strong>{it.title}</strong>
          <details><summary>{el ? "Τι ακριβώς εγκρίνετε" : "Exactly what you approve"}</summary><pre style={{ whiteSpace: "pre-wrap", wordBreak: "break-word" }}>{it.content}</pre></details>
          {state[k] ? <p>{state[k]}</p> : it.expired
            ? <p>{CODES.EXPIRED[el ? 0 : 1]} <a href={it.href}>{el ? "Άνοιγμα" : "Open"} →</a></p>
            : <p>
                <button type="button" disabled={busy !== null} onClick={() => void act(it, true)}>{el ? "Έγκριση" : "Approve"}</button>{" "}
                <button type="button" disabled={busy !== null} onClick={() => void act(it, false)}>{el ? "Απόρριψη" : "Reject"}</button>
              </p>}
        </li>
      );
    })}</ul>
  );
}
