"use client";
import { useEffect, useState, type CSSProperties } from "react";
import type { InboxState } from "@/lib/marketing/inbox-service";

type Detail = {
  lead: { id: number; status: string; platform: string };
  messages: { id: number; direction: string; kind: string; body: string; at: number }[];
  history: { kind: string; actorKind: string; actor: string | null; at: number }[];
  suggestions: { id: number; intents: string[]; confidence: number; classifier: string; decision: string; reasons: string[]; draft: string | null; status: string }[];
};
const card: CSSProperties = { border: "1px solid var(--border, #ddd)", borderRadius: 10, padding: 12, minWidth: 0 };
const PRI_COLOR: Record<string, string> = { urgent: "#c0392b", high: "#e67e22", normal: "#2980b9", low: "#7f8c8d" };
const SLA_EL: Record<string, [string, string]> = { breached: ["Εκπρόθεσμο", "Overdue"], due_soon: ["Λήγει σύντομα", "Due soon"], ok: ["Εντός χρόνου", "On time"], met: ["Απαντήθηκε εγκαίρως", "Answered in time"], late_reply: ["Απαντήθηκε με καθυστέρηση", "Answered late"] };
const REASON: Record<string, [string, string]> = {
  HUMAN_INTENT: ["Θέμα για άνθρωπο (προσφορά, πληρωμή, ακύρωση, επιστροφή, παράπονο, αλλαγή)", "Topic for a person (offer, payment, cancellation, refund, complaint, change)"],
  MIXED_INTENT: ["Μικτό αίτημα", "Mixed request"], LOW_CONFIDENCE: ["Χαμηλή βεβαιότητα", "Low confidence"], UNSUPPORTED_LANGUAGE: ["Μη υποστηριζόμενη γλώσσα", "Unsupported language"],
  PROMPT_INJECTION: ["Ύποπτο κείμενο (απόπειρα χειραγώγησης)", "Suspicious text (manipulation attempt)"], FACT_UNKNOWN: ["Δεν υπάρχει καταγεγραμμένη πληροφορία", "No recorded fact"],
  NO_LIVE_AVAILABILITY: ["Χωρίς ζωντανή διαθεσιμότητα", "No live availability"], PRE_SEND_CHECK_FAILED: ["Απέτυχε ο έλεγχος πριν την αποστολή", "Pre-send check failed"],
  SUGGESTIONS_ONLY: ["Βήμα 1: μόνο προτάσεις", "Step 1: suggestions only"], STEP2_TEST_ONLY: ["Βήμα 2: μόνο στο pms-test", "Step 2: pms-test only"], OWNER_FLAG_MISSING: ["Λείπει η έγκριση ιδιοκτήτη", "Owner approval missing"],
};
const STATUS: Record<string, [string, string]> = { new: ["Νέο", "New"], assigned: ["Ανατέθηκε", "Assigned"], waiting_guest: ["Αναμονή πελάτη", "Waiting for guest"], won: ["Κράτηση", "Booked"], lost: ["Χάθηκε", "Lost"], closed: ["Κλειστό", "Closed"] };
const ERR: Record<string, [string, string]> = {
  SUGGESTION_STALE: ["Η διαθεσιμότητα ή η τιμή άλλαξε· ζητήστε νέα πρόταση ή γράψτε την απάντηση.", "Availability or price changed; write the reply yourself."],
  REPLY_WINDOW_CLOSED: ["Πέρασαν 24 ώρες από το τελευταίο μήνυμα του πελάτη· η πλατφόρμα δεν επιτρέπει ελεύθερο μήνυμα.", "More than 24 h since the guest's last message; the platform does not allow a free-text reply."],
  MANUAL_PLATFORM: ["Σε αυτή την πλατφόρμα η απάντηση στέλνεται από την εφαρμογή της.", "On this platform reply from its own app."],
  SEND_UNCERTAIN: ["Αβέβαιη αποστολή — ελέγξτε στην πλατφόρμα πριν ξαναστείλετε.", "Delivery uncertain — check on the platform before sending again."],
  OWNER_ONLY: ["Μόνο ο ιδιοκτήτης.", "Owner only."], STEP_UP_REQUIRED: ["Χρειάζεται επιβεβαίωση κωδικού (και 2FA).", "Password (and 2FA) verification needed."],
  STEP_UP_FAILED: ["Λάθος κωδικός ή κωδικός 2FA.", "Wrong password or 2FA code."], SECOND_FACTOR_REQUIRED: ["Χρειάζεται και ο κωδικός 2FA.", "The 2FA code is needed too."],
  TOTP_REPLAYED: ["Ο κωδικός 2FA χρησιμοποιήθηκε ήδη — περιμένετε τον επόμενο κωδικό (έως 30 δευτερόλεπτα).", "That 2FA code was already used — wait for the next one (up to 30 seconds)."],
  STEP_UP_LOCKED: ["Πολλές λάθος προσπάθειες — δοκιμάστε ξανά σε 15 λεπτά.", "Too many failed attempts — try again in 15 minutes."], SECOND_FACTOR_NOT_ENABLED: ["Ενεργοποιήστε πρώτα το 2FA στον λογαριασμό σας.", "Turn on 2FA for your account first."],
  CONFIRMATION_TEXT_REQUIRED: ["Γράψτε ακριβώς τη φράση έγκρισης.", "Type the approval sentence exactly."], STEP2_TEST_ONLY: ["Το βήμα 2 ενεργοποιείται μόνο στο pms-test.", "Step 2 can only be enabled in pms-test."],
  PII_IN_DRAFT: ["Η απάντηση περιέχει προσωπικά στοιχεία.", "The reply contains personal data."], EVIDENCE_REQUIRED: ["Γράψτε πού/πότε δόθηκε η άδεια.", "Write where/when permission was given."],
  // Route contract audit: every code the inbox route can answer has a text.
  SEND_FAILED: ["Η πλατφόρμα δεν δέχτηκε το μήνυμα — δοκιμάστε ξανά ή απαντήστε από την εφαρμογή της.", "The platform did not accept the message — try again or reply from its app."],
  KILL_SWITCH_ALL: ["Όλες οι αποστολές είναι σε παύση (kill switch «όλα»).", "All sending is paused (kill switch «all»)."],
  KILL_SWITCH: ["Οι αυτόματες απαντήσεις είναι σε παύση.", "Automatic replies are paused."],
  NOT_FOUND: ["Δεν βρέθηκε — ανανεώστε τη σελίδα.", "Not found — reload the page."],
  INVALID_TRANSITION: ["Δεν επιτρέπεται σε αυτή την κατάσταση.", "Not allowed in this state."], ALREADY_DECIDED: ["Έχει ήδη αποφασιστεί.", "Already decided."],
  ANOTHER_OPEN_LEAD: ["Υπάρχει ήδη ανοιχτή συζήτηση με αυτόν τον πελάτη.", "There is already an open conversation with this guest."],
  INVALID_TEXT: ["Το κείμενο είναι κενό ή πάνω από 1000 χαρακτήρες.", "The text is empty or over 1000 characters."],
  NO_INBOUND_MESSAGE: ["Δεν υπάρχει μήνυμα του πελάτη για απάντηση.", "There is no guest message to reply to."],
  LEAD_CLOSED: ["Η συζήτηση έχει κλείσει.", "The conversation is closed."], LEAD_RACE: ["Άλλαξε στο μεταξύ — ανανεώστε και ξαναδοκιμάστε.", "Changed meanwhile — reload and try again."],
  UNKNOWN_USER: ["Άγνωστος χρήστης.", "Unknown user."], ACTOR_NOT_PERSON: ["Μόνο άνθρωπος μπορεί να το κάνει.", "Only a person can do this."],
  NOT_ALLOWED: ["Δεν έχετε δικαίωμα γι' αυτή την αλλαγή βήματος.", "You may not make this step change."], INVALID_STEP: ["Μη έγκυρο βήμα.", "Invalid step."],
  ENVIRONMENT_UNKNOWN: ["Δεν είναι γνωστό αν αυτό είναι pms-test ή παραγωγή — το βήμα 2 δεν ενεργοποιείται.", "Unknown whether this is pms-test or production — step 2 cannot be enabled."],
  INVALID_INPUT: ["Ελέγξτε τα πεδία.", "Check the fields."], FORBIDDEN: ["Δεν έχετε δικαίωμα για αυτή την ενέργεια.", "You do not have permission for this action."],
  UNAUTHENTICATED: ["Η σύνδεση έληξε· συνδεθείτε ξανά.", "Your session expired; sign in again."], SAVE_FAILED: ["Κάτι πήγε στραβά· δοκιμάστε ξανά.", "Something went wrong; try again."],
  INVALID_FILE: ["Μη αποδεκτό αρχείο (μόνο JPEG / PNG / WebP).", "File not accepted (JPEG / PNG / WebP only)."], FILE_TOO_LARGE: ["Το αρχείο είναι πολύ μεγάλο.", "The file is too large."],
  ALREADY_REGISTERED: ["Η ίδια φωτογραφία υπάρχει ήδη στο Υλικό.", "The same photo is already in Assets."],
};
const APPROVAL = "ΕΓΚΡΙΝΩ ΑΥΤΟΜΑΤΕΣ ΑΠΑΝΤΗΣΕΙΣ ΣΤΗΝ ΠΑΡΑΓΩΓΗ";

export function InboxClient({ el, initial, meId, openLead, mayApprove, mayStop, mayDraft }: { el: boolean; initial: InboxState; meId: number; openLead: number | null; mayApprove: boolean; mayStop: boolean; mayDraft: boolean }) {
  const L = (p: [string, string] | undefined, fallback = "") => (p ? (el ? p[0] : p[1]) : fallback);
  const [state, setState] = useState(initial);
  const [tab, setTab] = useState<"leads" | "reviews" | "ugc" | "settings">("leads");
  const [open, setOpen] = useState<number | null>(openLead);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [text, setText] = useState("");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const time = (ms: number) => new Date(ms).toLocaleString(el ? "el-GR" : "en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Europe/Athens" });

  // Lead detail + the pending suggestion prefilled in the reply box (state set in the fetch callback only).
  const load = (id: number, alive: () => boolean = () => true) => fetch(`/api/pms/marketing/inbox?lead=${id}`).then((r) => r.json()).catch(() => ({})).then((d) => {
    if (!alive() || !d.ok) return;
    setDetail(d.detail);
    const s = [...d.detail.suggestions].reverse().find((x: Detail["suggestions"][number]) => x.status === "suggested" || x.status === "blocked");
    setText(s?.draft ?? "");
  });
  useEffect(() => {
    if (!open) return;
    let alive = true;
    void load(open, () => alive);
    return () => { alive = false; };
  }, [open]);

  async function post(body: object, ok = el ? "Έγινε." : "Done.") {
    setBusy(true); setMsg("");
    try {
      const r = await fetch("/api/pms/marketing/inbox", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.ok) { setMsg(L(ERR[String(d.error)], el ? `Δεν έγινε (${d.error ?? r.status}).` : `Failed (${d.error ?? r.status}).`)); return null; }
      const { ok: _ok, ...rest } = d; void _ok;
      setState((s) => ({ ...s, ...(rest.leads ? rest : {}) }));
      setMsg(ok);
      if (open) void load(open);
      return d as Record<string, unknown>;
    } finally { setBusy(false); }
  }

  const pending = detail?.suggestions.slice().reverse().find((s) => s.status === "suggested" || s.status === "blocked") ?? null;
  const tabs: [typeof tab, string][] = [["leads", el ? `Συζητήσεις (${state.leads.filter((l) => ["new", "assigned"].includes(l.status)).length})` : `Conversations`], ["reviews", el ? "Κριτικές" : "Reviews"], ["ugc", "UGC"], ["settings", el ? "Αυτόματες απαντήσεις" : "Automatic replies"]];
  return (
    <div style={{ display: "grid", gap: 12 }}>
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>{tabs.map(([k, label]) => <button key={k} className={tab === k ? "primary" : ""} onClick={() => setTab(k)}>{label}</button>)}</div>
      {msg && <p role="status">{msg}</p>}

      {tab === "leads" && (
        <div style={{ display: "grid", gap: 8 }}>
          <small>{el ? "Βήμα ενεργοποίησης" : "Activation step"}: <b>{state.activation.step}</b> · {L(REASON[state.activation.gate.reason], state.activation.gate.reason)} · {el ? "Προτάσεις που στάλθηκαν χωρίς αλλαγή (30 ημ.)" : "Suggestions sent unchanged (30 d)"}: <b>{state.stats.unchangedPercent ?? "—"}{state.stats.unchangedPercent !== null ? "%" : ""}</b> ({state.stats.sample})</small>
          {state.leads.length === 0 && <p>{el ? "Δεν υπάρχουν συζητήσεις." : "No conversations."}</p>}
          {state.leads.map((l) => (
            <article key={l.id} style={{ ...card, borderLeft: `6px solid ${PRI_COLOR[l.priority] ?? "#999"}` }}>
              <button style={{ all: "unset", cursor: "pointer", display: "block", width: "100%" }} onClick={() => setOpen(open === l.id ? null : l.id)}>
                <strong>{l.ref} · {l.platform}{l.sourceKind === "comment" ? (el ? " (σχόλιο)" : " (comment)") : ""} · {l.senderName || "—"}</strong>
                <div><small>{L(STATUS[l.status], l.status)} · {L(SLA_EL[l.sla], l.sla)} ({time(l.slaDueAt)}) · {l.assignedRole === "owner" ? (el ? "Ιδιοκτήτης" : "Owner") : (el ? "Ρεσεψιόν" : "Reception")}{l.bookingId ? ` · ${el ? "κράτηση" : "booking"} #${l.bookingId}` : ""}</small></div>
                <div style={{ overflowWrap: "anywhere" }}>{l.lastMessage}</div>
                {l.needsHuman && l.humanReasons.length > 0 && <small style={{ color: "#c0392b" }}>{l.humanReasons.map((r) => L(REASON[r], r)).join(" · ")}</small>}
              </button>
              {open === l.id && detail && detail.lead.id === l.id && (
                <div style={{ display: "grid", gap: 8, marginTop: 10 }}>
                  <div style={{ display: "grid", gap: 4, maxHeight: 320, overflowY: "auto" }}>
                    {detail.messages.map((m) => <div key={m.id} style={{ justifySelf: m.direction === "in" ? "start" : "end", background: m.direction === "in" ? "var(--surface-2, #f3f3f3)" : "var(--accent-soft, #e3f1ff)", borderRadius: 8, padding: "6px 8px", maxWidth: "90%", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}><small>{time(m.at)}</small><br />{m.body}</div>)}
                  </div>
                  {pending && <small>{el ? "Πρόθεση" : "Intent"}: {pending.intents.join(", ")} · {Math.round(pending.confidence * 100)}% · {pending.classifier === "ai" ? "AI" : (el ? "κανόνες" : "rules")} · {pending.decision === "auto_allowed" ? (el ? "επιτρέπεται αυτόματα" : "auto-allowed") : (el ? "απαντά άνθρωπος" : "a person answers")}</small>}
                  <textarea rows={6} value={text} onChange={(e) => setText(e.target.value)} placeholder={el ? "Γράψτε την απάντηση…" : "Write the reply…"} style={{ width: "100%" }} />
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    <button className="primary" disabled={busy || !text.trim()} onClick={() => { if (window.confirm(el ? "Αποστολή της απάντησης στον πελάτη;" : "Send this reply to the guest?")) void post({ action: "send", leadId: l.id, suggestionId: pending?.id ?? null, text }, el ? "Στάλθηκε." : "Sent."); }}>{el ? "Αποστολή" : "Send"}</button>
                    {pending && <button disabled={busy} onClick={() => void post({ action: "discard", suggestionId: pending.id })}>{el ? "Απόρριψη πρότασης" : "Discard suggestion"}</button>}
                    <button disabled={busy} onClick={() => void post({ action: "assign", leadId: l.id, role: "reception", userId: meId })}>{el ? "Σε εμένα" : "Assign to me"}</button>
                    <button disabled={busy} onClick={() => void post({ action: "assign", leadId: l.id, role: "owner", userId: null })}>{el ? "Στον ιδιοκτήτη" : "To owner"}</button>
                    {["new", "assigned", "waiting_guest"].includes(l.status)
                      ? <><button disabled={busy} onClick={() => void post({ action: "status", leadId: l.id, to: "lost" })}>{el ? "Χάθηκε" : "Lost"}</button><button disabled={busy} onClick={() => void post({ action: "status", leadId: l.id, to: "close" })}>{el ? "Κλείσιμο" : "Close"}</button></>
                      : <button disabled={busy} onClick={() => void post({ action: "status", leadId: l.id, to: "reopen" })}>{el ? "Άνοιγμα ξανά" : "Reopen"}</button>}
                  </div>
                  <details><summary>{el ? "Ιστορικό" : "History"}</summary><ul>{detail.history.map((h, i) => <li key={i}><small>{time(h.at)} · {h.kind} · {h.actor ?? h.actorKind}</small></li>)}</ul></details>
                </div>
              )}
            </article>
          ))}
        </div>
      )}

      {tab === "reviews" && (
        <div style={{ display: "grid", gap: 8 }}>
          <button disabled={busy} onClick={() => void post({ action: "review_import" })}>{el ? "Πρόχειρα για τα σχόλια της φόρμας κριτικής" : "Drafts for review-form comments"}</button>
          <form style={{ ...card, display: "grid", gap: 6 }} onSubmit={(e) => { e.preventDefault(); const f = new FormData(e.currentTarget); const rating = Number(f.get("rating")); void post({ action: "review_analyze", ref: String(f.get("ref")), rating: rating >= 1 ? rating : null, text: String(f.get("text")), lang: String(f.get("lang")) }); }}>
            <strong>{el ? "Κριτική από άλλη πλατφόρμα (επικόλληση)" : "Review from another platform (paste)"}</strong>
            <input name="ref" required maxLength={120} placeholder={el ? "Αναγνωριστικό (π.χ. Google 12/12)" : "Reference (e.g. Google 12/12)"} />
            <select name="rating" defaultValue=""><option value="">{el ? "Βαθμολογία —" : "Rating —"}</option>{[1, 2, 3, 4, 5].map((n) => <option key={n} value={n}>{n}★</option>)}</select>
            <select name="lang" defaultValue="el"><option value="el">Ελληνικά</option><option value="en">English</option></select>
            <textarea name="text" required rows={4} maxLength={5000} />
            <button className="primary" disabled={busy}>{el ? "Ανάλυση & πρόχειρη απάντηση" : "Analyse & draft"}</button>
          </form>
          {state.reviews.map((r) => (
            <article key={r.id} style={{ ...card, borderLeft: r.critical ? "6px solid #c0392b" : undefined }}>
              <strong>{r.rating ?? "—"}★ · {r.source} {r.sourceRef}{r.critical ? (el ? " · ΚΡΙΣΙΜΗ (ρεσεψιόν & ιδιοκτήτης)" : " · CRITICAL") : ""}</strong>
              <div><small>{r.topics.map((t) => `${t.topic} (${t.sentiment})`).join(" · ") || "—"}</small></div>
              <p style={{ whiteSpace: "pre-wrap" }}>{r.draft}</p>
              {r.status === "draft" ? <div style={{ display: "flex", gap: 6 }}><button disabled={busy} onClick={() => void post({ action: "review_decide", id: r.id, approve: true })}>{el ? "Έγκριση (αντιγραφή στην πλατφόρμα)" : "Approve (copy to the platform)"}</button><button disabled={busy} onClick={() => void post({ action: "review_decide", id: r.id, approve: false })}>{el ? "Απόρριψη" : "Discard"}</button></div> : <small>{r.status}</small>}
            </article>
          ))}
        </div>
      )}

      {tab === "ugc" && (
        <div style={{ display: "grid", gap: 8 }}>
          {state.ugc.length === 0 && <p>{el ? "Καμία αναφορά ή tag ακόμη." : "No mentions or tags yet."}</p>}
          {state.ugc.map((g) => (
            <article key={g.id} style={card}>
              <strong>{g.platform} · {g.kind} · {g.authorHandle || "—"}</strong>
              <div><small>{g.mediaRef ?? ""} · {el ? "άδεια" : "permission"}: {g.permissionStatus}{g.assetId ? ` · asset #${g.assetId}` : ""}</small></div>
              {g.caption && <p>{g.caption}</p>}
              {(g.permissionStatus === "none" || g.permissionStatus === "declined") && <button disabled={busy} onClick={async () => { const d = await post({ action: "ugc_request", id: g.id, lang: el ? "el" : "en" }); if (d?.text) { setMsg(String(d.text)); void navigator.clipboard?.writeText(String(d.text)).catch(() => undefined); } }}>{el ? "Αίτημα άδειας (κείμενο για αποστολή)" : "Request permission (text to send)"}</button>}
              {g.permissionStatus === "requested" && (
                <form style={{ display: "grid", gap: 6 }} onSubmit={async (e) => {
                  e.preventDefault();
                  const f = new FormData(e.currentTarget), file = f.get("file");
                  const dataUrl = mayDraft && file instanceof File && file.size ? await new Promise<string>((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result)); r.onerror = rej; r.readAsDataURL(file); }) : null;
                  void post({ action: "ugc_answer", id: g.id, granted: f.get("granted") === "yes", evidence: String(f.get("evidence") ?? ""), dataUrl });
                }}>
                  <select name="granted" defaultValue="yes"><option value="yes">{el ? "Έδωσε άδεια" : "Granted"}</option><option value="no">{el ? "Αρνήθηκε" : "Declined"}</option></select>
                  <input name="evidence" maxLength={500} placeholder={el ? "Πού/πότε (π.χ. «ΝΑΙ» σε DM 12/12)" : "Where/when (e.g. YES in DM 12/12)"} />
                  {mayDraft && <input name="file" type="file" accept="image/jpeg,image/png,image/webp" />}
                  <button className="primary" disabled={busy}>{el ? "Καταχώριση" : "Record"}</button>
                </form>
              )}
            </article>
          ))}
        </div>
      )}

      {tab === "settings" && (
        <div style={{ ...card, display: "grid", gap: 8 }}>
          <p>{el ? "Βήμα 1: μόνο προτάσεις — ο άνθρωπος στέλνει (προεπιλογή). Βήμα 2: αυτόματη αποστολή μόνο στο pms-test. Βήμα 3: παραγωγή — μόνο ο ιδιοκτήτης, με επιβεβαίωση κωδικού και τη φράση έγκρισης. Ισχύει και για την αυτόματη απάντηση στα μηνύματα κρατήσεων." : "Step 1: suggestions only — a person sends (default). Step 2: automatic send in pms-test only. Step 3: production — owner only, with password verification and the approval sentence. Also applies to the booking-message auto reply."}</p>
          <p><b>{el ? "Τρέχον βήμα" : "Current step"}: {state.activation.step}</b> · {L(REASON[state.activation.gate.reason], state.activation.gate.reason)} · {state.activation.testEnvironment === true ? "pms-test" : state.activation.testEnvironment === false ? (el ? "παραγωγή" : "production") : "?"}</p>
          {(mayApprove || mayStop) && state.activation.step > 1 && <button disabled={busy} onClick={() => void post({ action: "activation", step: 1 })}>{el ? "Επιστροφή σε βήμα 1 (μόνο προτάσεις)" : "Back to step 1 (suggestions only)"}</button>}
          {mayApprove && state.activation.step < 2 && state.activation.testEnvironment === true && <button disabled={busy} onClick={() => void post({ action: "activation", step: 2 })}>{el ? "Βήμα 2: αυτόματη αποστολή στο pms-test" : "Step 2: auto-send in pms-test"}</button>}
          {mayApprove && state.activation.step < 3 && (
            <form style={{ display: "grid", gap: 6 }} onSubmit={(e) => { e.preventDefault(); const f = new FormData(e.currentTarget); void post({ action: "activation", step: 3, confirmationText: String(f.get("sentence") ?? ""), stepUp: { password: String(f.get("password") ?? ""), code: String(f.get("code") ?? "") || undefined } }); }}>
              <strong>{el ? "Βήμα 3: παραγωγή (ρητή έγκριση ιδιοκτήτη)" : "Step 3: production (explicit owner approval)"}</strong>
              <small>{el ? "Γράψτε ακριβώς" : "Type exactly"}: «{APPROVAL}»</small>
              <input name="sentence" autoComplete="off" />
              <input name="password" type="password" autoComplete="current-password" placeholder={el ? "Κωδικός" : "Password"} />
              <input name="code" inputMode="numeric" autoComplete="one-time-code" placeholder="2FA" />
              <button className="primary" disabled={busy}>{el ? "Ενεργοποίηση βήματος 3" : "Enable step 3"}</button>
            </form>
          )}
        </div>
      )}
    </div>
  );
}
