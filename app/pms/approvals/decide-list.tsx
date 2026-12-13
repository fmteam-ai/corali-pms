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
  // Route contract audit: every code the approvals route can answer (decide, release, errors) has a text.
  IN_PROGRESS: ["Η απόφαση εκτελείται ήδη — περιμένετε λίγο.", "The decision is already running — wait a moment."],
  INVALID_KEY: ["Μη έγκυρο κλειδί αιτήματος — ανανεώστε τη σελίδα.", "Invalid request key — reload the page."],
  UNKNOWN_SOURCE: ["Άγνωστο είδος έγκρισης.", "Unknown approval kind."],
  NOT_FOUND: ["Δεν βρέθηκε (ίσως αποφασίστηκε ή διαγράφηκε) — ανανεώστε.", "Not found (maybe decided or removed) — reload."],
  ACTION_FAILED: ["Η ενέργεια δεν εκτελέστηκε — ανοίξτε την ενότητά της.", "The action did not run — open its module."],
  FAILED: ["Κάτι πήγε στραβά· δοκιμάστε ξανά.", "Something went wrong; try again."],
  INVALID_INPUT: ["Το αίτημα δεν είναι έγκυρο — ανανεώστε τη σελίδα.", "Invalid request — reload the page."],
  UNAUTHENTICATED: ["Η σύνδεση έληξε· συνδεθείτε ξανά.", "Your session expired; sign in again."],
  UNTRUSTED_ORIGIN: ["Το αίτημα δεν ήρθε από τη σελίδα του PMS — ανανεώστε.", "The request did not come from the PMS page — reload."],
  NOT_STUCK: ["Δεν είναι κολλημένη (ολοκληρώθηκε ή αποδεσμεύτηκε ήδη).", "Not stuck (finished or already released)."],
  TOO_EARLY: ["Πολύ νωρίς για αποδέσμευση — περιμένετε λίγα λεπτά.", "Too early to release — wait a few minutes."],
  // Marketing content (Content Studio) checks done when the approval runs.
  PRICE_CHANGED: ["Η τιμή του συνδέσμου άλλαξε — ελέγξτε ξανά στο Content Studio.", "The link's price changed — re-check in Content Studio."],
  PRICE_CONTENT_TOO_EARLY: ["Ο έλεγχος τιμής λήγει πριν τη δημοσίευση — ελέγξτε ξανά πιο κοντά.", "The price check expires before posting — re-check closer to it."],
  MEDIA_URL_UNAVAILABLE: ["Η φωτογραφία / το βίντεο δεν είναι διαθέσιμο — ελέγξτε τα δικαιώματα στο Υλικό.", "The photo / video is unavailable — check its rights in Assets."],
  CHECKS_FAILED: ["Οι έλεγχοι δεν πέρασαν — ανοίξτε το στην ενότητά του.", "The checks did not pass — open it in its module."],
  KILL_SWITCH: ["Το κανάλι / η καμπάνια είναι σε παύση.", "The channel / campaign is paused."],
};
const codeText = (code: string | undefined, el: boolean) => (code && CODES[code] ? CODES[code][el ? 0 : 1] : null);

/** Release a decision stuck in «executing» (owner/admin; the server checks the module before releasing). */
export function ReleaseButton({ id, el }: { id: number; el: boolean }) {
  const [msg, setMsg] = useState("");
  async function release() {
    const r = await fetch("/api/pms/approvals", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "release", decisionId: id }) });
    const j = await r.json().catch(() => ({}));
    setMsg(j.ok ? (j.code === "RELEASED" ? (el ? "Αποδεσμεύτηκε — μπορεί να αποφασιστεί ξανά" : "Released — can be decided again") : (el ? "Είχε ήδη αποφασιστεί στην ενότητα" : "Already decided in its module")) : `${el ? "Όχι" : "No"}: ${codeText(j.code || j.error, el) ?? (j.code || j.error || r.status)}`);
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
      const done = j.outcome === "approved" ? (el ? "✅ Εγκρίθηκε" : "✅ Approved") : j.outcome === "rejected" ? (el ? "❌ Απορρίφθηκε" : "❌ Rejected") : codeText(j.code || j.error, el) ?? `${el ? "Σφάλμα" : "Error"}: ${j.code || j.error || r.status}`;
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
