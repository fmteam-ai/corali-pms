"use client";
// Owner 13/12/2026: «Έλεγχος τηλεόρασης» — the guided check of what a PERSON must look at (screen off / on). Ένα βήμα
// ανά οθόνη: one verification at the start (all trials of this TV, server action start_trials), the result of each
// command is detected by itself (polling), a yes / no only where someone must look at the TV, every step skippable,
// and one confirmation at the end (confirm_tests: the server still demands the TV's own measured proof for each one).
// Volume, language and the lock are checked automatically by the server — not here.
import { useCallback, useEffect, useRef, useState } from "react";
import { actionError, feedback, LABEL, SCREEN_METHOD_REASON, type SCommand } from "./room-status";

type Step = { cap: string; cmd: "SCREEN_ON" | "SCREEN_OFF"; press: string; look: string };
type Phase = "intro" | "press" | "wait" | "look" | "failed" | "finish" | "done";
const STEP: Record<string, Step> = {
  standby: { cap: "standby", cmd: "SCREEN_OFF", press: "Πατήστε «Σβήσιμο» εδώ — η τηλεόραση πρέπει να είναι αναμμένη.", look: "Κοιτάξτε την τηλεόραση: έσβησε η οθόνη;" },
  wake: { cap: "wake", cmd: "SCREEN_ON", press: "Πατήστε «Άναμμα» εδώ — η τηλεόραση πρέπει να είναι σβηστή.", look: "Κοιτάξτε την τηλεόραση: άναψε η οθόνη;" },
};
const BTN: Record<string, string> = { SCREEN_OFF: "🌙 Σβήσιμο", SCREEN_ON: "🔆 Άναμμα" };

function StepUp({ busy, label, onGo, onCancel }: { busy: boolean; label: string; onGo: (s: { password: string; code: string }) => void; onCancel?: () => void }) {
  const [pw, setPw] = useState(""), [code, setCode] = useState("");
  return (
    <div className="tvsStepUp">
      <input type="password" autoComplete="current-password" placeholder="Κωδικός σύνδεσης" value={pw} onChange={(e) => setPw(e.target.value)} />
      <input inputMode="numeric" autoComplete="one-time-code" placeholder="Κωδικός 2FA" value={code} onChange={(e) => setCode(e.target.value)} />
      <div className="tvsRow">
        <button type="button" className="tvsBtn primary" disabled={busy || !pw} onClick={() => { const s = { password: pw, code }; setPw(""); setCode(""); onGo(s); }}>{label}</button>
        {onCancel && <button type="button" className="tvsBtn" disabled={busy} onClick={onCancel}>Άκυρο</button>}
      </div>
    </div>
  );
}
export { StepUp };

export function CheckWizard({ roomId, roomCode, deviceId, caps, screenOn, screenByApp = true, onClose }: { roomId: number; roomCode: string; deviceId: string; caps: string[]; screenOn: boolean; screenByApp?: boolean; onClose: () => void }) {
  // the order follows the screen: on now → first «Σβήσιμο», then «Άναμμα»
  const order = (screenOn ? ["standby", "wake"] : ["wake", "standby"]).filter((c) => caps.includes(c));
  const [steps, setSteps] = useState<string[]>(order);
  const [i, setI] = useState(0);
  const [phase, setPhase] = useState<Phase>("intro");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const [passed, setPassed] = useState<string[]>([]);
  const [outcome, setOutcome] = useState<Record<string, string>>({});
  const [result, setResult] = useState<{ ok: number; total: number; lines: string[] } | null>(null);
  const after = useRef(0);
  const cur = STEP[steps[i]];

  const post = async (url: string, body: unknown) => {
    try { return await (await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json().catch(() => ({})); } catch { return { ok: false, error: "NETWORK" }; }
  };
  const history = useCallback(async (): Promise<SCommand[]> => {
    try { const d = await (await fetch("/api/pms/tv/sound", { cache: "no-store" })).json(); return (d.history?.[roomId] ?? []) as SCommand[]; } catch { return []; }
  }, [roomId]);
  const next = (o: Record<string, string>) => { setOutcome(o); setMsg(""); if (i + 1 < steps.length) { setI(i + 1); setPhase("press"); } else setPhase("finish"); };

  // waiting for the TV: the command's own result, every 2 seconds (no human «it worked» for what the TV measures)
  useEffect(() => {
    if (phase !== "wait" || !cur) return;
    const id = window.setInterval(async () => {
      const mine = (await history()).find((h) => (h.id ?? 0) > after.current && h.command === cur.cmd);
      const f = feedback(mine);
      if (!f || f.tone === "wait") return;
      if (f.tone === "ok") setPhase("look"); else { setMsg(f.text); setPhase("failed"); }
    }, 2000);
    return () => window.clearInterval(id);
  }, [phase, cur, history]);

  async function start(stepUp: { password: string; code: string }) {
    setBusy(true); setMsg("");
    const r = await post("/api/pms/tv-profiles", { action: "start_trials", deviceId, capabilities: order, stepUp });
    setBusy(false);
    const started = ((r.results ?? []) as { capability: string; ok: boolean; error?: string }[]);
    const ok = started.filter((x) => x.ok).map((x) => x.capability);
    if (!r.ok || !ok.length) { setMsg(`✗ ${actionError(String(r.error ?? started[0]?.error ?? ""))}`); return; }
    const skipped: Record<string, string> = {};
    for (const x of started) if (!x.ok) skipped[x.capability] = `παραλείφθηκε: ${actionError(String(x.error))}`;
    setOutcome(skipped);
    setSteps(order.filter((c) => ok.includes(c))); setI(0); setPhase("press");
  }
  async function press() {
    if (!cur) return;
    setBusy(true); setMsg("");
    after.current = Math.max(0, ...(await history()).map((h) => h.id ?? 0));
    const r = await post("/api/pms/tv", { action: "screenCommand", roomId, command: cur.cmd });
    setBusy(false);
    if (r.ok === false) { setMsg(`✗ Δεν έγινε: ${actionError(String(r.error ?? ""))}`); setPhase("failed"); return; }
    setPhase("wait");
  }
  async function finish(stepUp: { password: string; code: string }) {
    setBusy(true); setMsg("");
    const r = await post("/api/pms/tv-profiles", { action: "confirm_tests", deviceId, capabilities: passed, note: "Έλεγχος τηλεόρασης", stepUp });
    setBusy(false);
    const res = ((r.results ?? []) as { capability: string; ok: boolean; error?: string }[]);
    if (!res.length && !r.ok) { setMsg(`✗ ${actionError(String(r.error ?? ""))}`); return; }
    const okCaps = res.filter((x) => x.ok).map((x) => x.capability);
    const lines = order.map((c) => `${okCaps.includes(c) ? "✓" : "✗"} ${LABEL[c]}${okCaps.includes(c) ? "" : ` — ${res.find((x) => x.capability === c)?.error ? actionError(String(res.find((x) => x.capability === c)!.error)) : outcome[c] ?? "δεν έγινε"}`}`);
    setResult({ ok: okCaps.length, total: order.length, lines }); setPhase("done");
  }

  return (
    <div className="tvsWizard" role="dialog" aria-label={`Έλεγχος τηλεόρασης ${roomCode}`}>
      <div className="tvsWizardHead"><b>Έλεγχος τηλεόρασης · {roomCode}</b><button type="button" className="tvsLink" onClick={onClose}>Κλείσιμο</button></div>
      {phase === "intro" && !screenByApp && <>
        <p className="tvsBig">Αυτή η τηλεόραση {SCREEN_METHOD_REASON}, οπότε το σβήσιμο / άναμμα δεν ελέγχεται εδώ.</p>
        <p className="tvsMuted">Ο τεχνικός μπορεί να αλλάξει τη μέθοδο σε «Εφαρμογή Corali TV» (κάτω, «Για τεχνικό»).</p>
        <button type="button" className="tvsBtn" onClick={onClose}>Κλείσιμο</button>
      </>}
      {phase === "intro" && screenByApp && <>
        <p>Θα ελέγξουμε μαζί: {order.map((c) => LABEL[c]).join(" και ")}. Χρειάζεστε 2 λεπτά, το δωμάτιο άδειο και να βλέπετε την τηλεόραση.</p>
        <p className="tvsMuted">Ο κωδικός σας ζητείται μία φορά τώρα και μία στο τέλος.</p>
        <StepUp busy={busy} label="Ξεκινάμε" onGo={(s) => void start(s)} onCancel={onClose} />
      </>}
      {cur && ["press", "wait", "look", "failed"].includes(phase) && <p className="tvsMuted">Βήμα {i + 1} από {steps.length} · {LABEL[cur.cap]}</p>}
      {phase === "press" && cur && <>
        <p className="tvsBig">{cur.press}</p>
        <div className="tvsRow"><button type="button" className="tvsBtn primary" disabled={busy} onClick={() => void press()}>{BTN[cur.cmd]}</button>
          <button type="button" className="tvsBtn" disabled={busy} onClick={() => next({ ...outcome, [cur.cap]: "παραλείφθηκε" })}>Παράλειψη</button></div>
      </>}
      {phase === "wait" && cur && <p className="tvsBig">⏳ Περιμένει την τηλεόραση…</p>}
      {phase === "look" && cur && <>
        <p className="tvsBig">✓ Η τηλεόραση απάντησε. {cur.look}</p>
        <div className="tvsRow">
          <button type="button" className="tvsBtn primary" onClick={() => { setPassed((p) => [...p, cur.cap]); next(outcome); }}>Ναι</button>
          <button type="button" className="tvsBtn" onClick={() => next({ ...outcome, [cur.cap]: "δεν φάνηκε αλλαγή στην οθόνη" })}>Όχι</button>
        </div>
      </>}
      {phase === "failed" && cur && <>
        <p className="tvsBig tvsBad">{msg || "✗ Δεν έγινε"}</p>
        <div className="tvsRow"><button type="button" className="tvsBtn primary" disabled={busy} onClick={() => { setMsg(""); setPhase("press"); }}>Ξανά</button>
          <button type="button" className="tvsBtn" onClick={() => next({ ...outcome, [cur.cap]: msg.replace(/^✗ /, "") || "δεν έγινε" })}>Παράλειψη</button></div>
      </>}
      {phase === "finish" && (passed.length
        ? <><p className="tvsBig">Σχεδόν τελειώσαμε: {passed.map((c) => LABEL[c]).join(", ")} δούλεψε. Γράψτε ξανά τον κωδικό για να καταχωριστεί.</p>
            <StepUp busy={busy} label="Καταχώριση" onGo={(s) => void finish(s)} /></>
        : <><p className="tvsBig">Τελείωσε: 0 από {order.length} λειτουργίες εντάξει.</p>
            <ul className="tvsList">{order.map((c) => <li key={c}>✗ {LABEL[c]} — {outcome[c] ?? "δεν έγινε"}</li>)}</ul>
            <button type="button" className="tvsBtn" onClick={onClose}>Κλείσιμο</button></>)}
      {phase === "done" && result && <>
        <p className={`tvsBig ${result.ok === result.total ? "tvsOk" : ""}`}>Τελείωσε: {result.ok} από {result.total} λειτουργίες εντάξει.</p>
        <ul className="tvsList">{result.lines.map((l) => <li key={l}>{l}</li>)}</ul>
        <button type="button" className="tvsBtn primary" onClick={onClose}>Κλείσιμο</button>
      </>}
      {msg && phase !== "failed" && <p className="tvsBad" role="status">{msg}</p>}
    </div>
  );
}
