"use client";
// Social Manager S5 — Content calendar (client): grid of days (Athens dates), suggestions, batch approval, kill switches.
import { useRouter } from "next/navigation";
import { useState, type CSSProperties } from "react";
import type { ItemView, KillSwitch } from "@/lib/marketing/studio";
import type { Suggestion } from "@/lib/marketing/calendar-core";
import { ERROR_LABEL, FORMAT_LABEL, LANG_LABEL, STATUS_LABEL } from "@/lib/marketing/studio-labels";

type Data = { view: string; start: string; end: string; items: ItemView[]; killSwitches: KillSwitch[]; suggestions: Suggestion[]; viewedAt: number };
const CHANNELS: [string, string, string][] = [["all", "Όλα τα κανάλια", "All channels"], ["facebook", "Facebook", "Facebook"], ["instagram", "Instagram", "Instagram"], ["tiktok", "TikTok", "TikTok"], ["email", "E-mail", "E-mail"], ["whatsapp", "WhatsApp", "WhatsApp"], ["ads", "Διαφημίσεις", "Ads"], ["inbox", "Αυτόματες απαντήσεις inbox", "Inbox auto-replies"]];
const dayCell: CSSProperties = { border: "1px solid var(--border, #ddd)", borderRadius: 8, padding: 6, minHeight: 80, minWidth: 0, display: "flex", flexDirection: "column", gap: 4 };
const STATUS_COLOR: Record<string, string> = { draft: "#7f8c8d", pending_approval: "#e0a100", approved: "#2874a6", scheduled: "#1e8449", published: "#145a32", rejected: "#c0392b", cancelled: "#aaa" };

const athensDay = (ms: number | null) => (ms === null ? "" : new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Athens", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms)));
const athensTime = (ms: number | null) => (ms === null ? "" : new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Athens", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(ms)));
const newKey = () => (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}${Math.random()}`).replace(/[^A-Za-z0-9]/g, "").slice(0, 40).padEnd(16, "0");

export function CalendarClient({ el, view, date, days, month, data, mayDraft, mayApprove, mayKill }: { el: boolean; view: string; date: string; days: string[]; month: string; data: Data; mayDraft: boolean; mayApprove: boolean; mayKill: boolean }) {
  const router = useRouter();
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const [chosen, setChosen] = useState<string[]>(data.suggestions.map((s) => s.key));
  const [killKey, setKillKey] = useState("facebook"), [killScope, setKillScope] = useState<"channel" | "campaign">("channel"), [reason, setReason] = useState("");
  const byDay: Record<string, ItemView[]> = {};
  for (const it of data.items) (byDay[athensDay(it.scheduledAt)] ??= []).push(it);
  const pending = data.items.filter((i) => i.status === "pending_approval");
  const err = (c: string) => (ERROR_LABEL[c] ? ERROR_LABEL[c][el ? 0 : 1] : c);
  // «all» / «ads» / a campaign also pause the Meta ads: say how many, or that the guard will do it (route contract audit).
  const adsText = (a: unknown) => {
    const x = a as { paused?: { ok: boolean }[]; error?: string } | undefined;
    if (!x) return "";
    if (x.error) return ` — ${err(x.error)}`;
    const n = (x.paused ?? []).filter((p) => p.ok).length;
    return n ? (el ? `, ${n} διαφημίσεις σε παύση` : `, ${n} ads paused`) : "";
  };

  async function post(body: object, ok: (d: Record<string, unknown>) => string) {
    setBusy(true); setMsg("");
    try {
      const r = await fetch("/api/pms/marketing/calendar", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const d = await r.json().catch(() => ({ ok: false, error: "FAILED" }));
      setMsg(d.ok ? ok(d) : err(String(d.error)));
      if (d.ok) router.refresh();
    } finally { setBusy(false); }
  }

  return (
    <div style={{ display: "grid", gap: 16 }}>
      {msg && <p role="status" style={{ padding: 8, borderRadius: 8, background: "var(--surface-2, #f4f4f4)" }}>{msg}</p>}
      <h2>{data.start} → {data.end}</h2>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 140px), 1fr))", gap: 6 }}>
        {days.map((d) => (
          <div key={d} style={{ ...dayCell, opacity: view === "month" && d.slice(0, 7) !== month ? 0.45 : 1, outline: d === date ? "2px solid #0b6e8a" : undefined }}>
            <small><strong>{new Date(`${d}T12:00:00Z`).toLocaleDateString(el ? "el-GR" : "en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" })}</strong></small>
            {(byDay[d] ?? []).map((it) => (
              <a key={it.id} href={`/pms/marketing/studio#item-${it.id}`} style={{ fontSize: 12, borderLeft: `4px solid ${STATUS_COLOR[it.status] ?? "#999"}`, paddingLeft: 4, textDecoration: "none" }}>
                {athensTime(it.scheduledAt)} {FORMAT_LABEL[it.format]?.[el ? "el" : "en"]} · {it.language.toUpperCase()}<br /><span style={{ color: "#666" }}>{STATUS_LABEL[it.status]?.[el ? 0 : 1]}{it.postStatus ? ` · ${it.postStatus}` : ""}{it.ready ? "" : " ✗"}</span>
              </a>
            ))}
            {(data.suggestions.filter((s) => s.date === d)).map((s) => <small key={s.key} style={{ color: "#2874a6" }}>+ {FORMAT_LABEL[s.format]?.[el ? "el" : "en"]} · {LANG_LABEL[s.language]}</small>)}
          </div>
        ))}
      </div>

      {mayApprove && (
        <div style={{ border: "1px solid var(--border, #ddd)", borderRadius: 12, padding: 12 }}>
          <h3 style={{ marginTop: 0 }}>{view === "week" ? (el ? "Έγκριση εβδομάδας" : "Approve the week") : (el ? "Έγκριση μήνα" : "Approve the month")} ({pending.length})</h3>
          <p><small>{el ? "Εγκρίνεται το περιεχόμενο που βλέπετε, στοιχείο προς στοιχείο (hash). Αν κάποιο άλλαξε στο μεταξύ, μόνο αυτό δεν εγκρίνεται." : "What you see is approved item by item (hash). If one changed meanwhile, only that one is not approved."}</small></p>
          <ul>{pending.map((i) => <li key={i.id}>{athensDay(i.scheduledAt)} {athensTime(i.scheduledAt)} · {FORMAT_LABEL[i.format]?.[el ? "el" : "en"]} · {i.language} — {i.caption.slice(0, 90)}</li>)}</ul>
          <button className="button primary" disabled={busy || !pending.length} onClick={() => post({ action: "approve_batch", items: pending.map((i) => ({ id: i.id, hash: i.hash })), viewedAt: data.viewedAt, batchKey: newKey() }, (d) => {
            const res = (d.results as { id: number; outcome: string; code: string }[]) ?? [];
            const ok = res.filter((r) => r.outcome === "approved").length;
            const bad = res.filter((r) => r.outcome !== "approved").map((r) => `#${r.id}: ${r.code ? err(r.code) : r.outcome}`);
            return `${el ? "Εγκρίθηκαν" : "Approved"} ${ok}/${res.length}${bad.length ? ` — ${bad.join(", ")}` : ""}`;
          })}>{el ? "Έγκριση όλων" : "Approve all"}</button>
        </div>
      )}

      {mayDraft && (
        <div style={{ border: "1px solid var(--border, #ddd)", borderRadius: 12, padding: 12 }}>
          <h3 style={{ marginTop: 0 }}>{el ? "Προτάσεις από ευκαιρίες εσόδων" : "Suggestions from revenue opportunities"} ({data.suggestions.length})</h3>
          {data.suggestions.length === 0 && <p>{el ? "Καμία πρόταση για αυτή την περίοδο." : "No suggestion for this period."}</p>}
          {data.suggestions.map((s) => (
            <label key={s.key} style={{ display: "block", marginBottom: 4 }}>
              <input type="checkbox" checked={chosen.includes(s.key)} onChange={() => setChosen(chosen.includes(s.key) ? chosen.filter((k) => k !== s.key) : [...chosen, s.key])} />{" "}
              {s.date} {s.time} · {FORMAT_LABEL[s.format]?.[el ? "el" : "en"]} · {LANG_LABEL[s.language]} — <small>{el ? s.why.el : s.why.en}</small>
            </label>
          ))}
          {data.suggestions.length > 0 && <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button className="button" disabled={busy || !chosen.length} onClick={() => post({ action: "seed", view, date, keys: chosen, mode: "fallback" }, (d) => `${el ? "Δημιουργήθηκαν" : "Created"} ${(d.ids as number[]).length} ${el ? "πρόχειρα (ασφαλές κείμενο)" : "drafts (safe text)"}`)}>{el ? "Πρόχειρα (χωρίς AI)" : "Drafts (no AI)"}</button>
            <button className="button primary" disabled={busy || !chosen.length} onClick={() => post({ action: "seed", view, date, keys: chosen, mode: "ai" }, (d) => `${el ? "Δημιουργήθηκαν" : "Created"} ${(d.ids as number[]).length} ${el ? "πρόχειρα" : "drafts"}`)}>{el ? "Πρόχειρα με AI" : "Drafts with AI"}</button>
          </div>}
        </div>
      )}

      <div style={{ border: "1px solid #c0392b", borderRadius: 12, padding: 12 }}>
        <h3 style={{ marginTop: 0 }}>{el ? "Διακόπτης παύσης (kill switch)" : "Kill switch"}</h3>
        <p><small>{el ? "Η παύση ακυρώνει ό,τι περιμένει σε αυτό το κανάλι / καμπάνια. Την επανενεργοποίηση την κάνει μόνο ο ιδιοκτήτης· τα ακυρωμένα θέλουν νέα έγκριση." : "Pausing cancels what waits on that channel / campaign. Only the owner releases it; cancelled items need a new approval."}</small></p>
        <ul>{data.killSwitches.map((k) => (
          <li key={`${k.scope}:${k.key}`}>{k.scope}:{k.key} — {k.active ? <strong style={{ color: "#c0392b" }}>{el ? "ΣΕ ΠΑΥΣΗ" : "PAUSED"}</strong> : (el ? "ενεργό" : "running")} {k.reason && `(${k.reason})`}
            {k.active && mayApprove && <button className="button" style={{ marginLeft: 8 }} disabled={busy} onClick={() => post({ action: "release", scope: k.scope, key: k.key }, () => (el ? "Επανενεργοποιήθηκε." : "Released."))}>{el ? "Επανενεργοποίηση" : "Release"}</button>}
          </li>
        ))}</ul>
        {mayKill && <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "end" }}>
          <select value={killScope} onChange={(e) => { setKillScope(e.target.value as "channel" | "campaign"); setKillKey(e.target.value === "channel" ? "facebook" : ""); }}><option value="channel">{el ? "Κανάλι" : "Channel"}</option><option value="campaign">{el ? "Καμπάνια" : "Campaign"}</option></select>
          {killScope === "channel" ? <select value={killKey} onChange={(e) => setKillKey(e.target.value)}>{CHANNELS.map(([k, g, e]) => <option key={k} value={k}>{el ? g : e}</option>)}</select>
            : <input value={killKey} placeholder="opp-…" onChange={(e) => setKillKey(e.target.value)} />}
          <input value={reason} placeholder={el ? "Αιτία" : "Reason"} onChange={(e) => setReason(e.target.value)} />
          <button className="button danger" disabled={busy || !killKey} onClick={() => { if (confirm(el ? "Παύση και ακύρωση ό,τι περιμένει;" : "Pause and cancel what waits?")) void post({ action: "kill", scope: killScope, key: killKey, reason }, (d) => `${el ? "Σε παύση. Ακυρώθηκαν" : "Paused. Cancelled"} ${(d.cancelledPosts as number[]).length} posts, ${(d.cancelledItems as number[]).length} items${adsText(d.ads)}`); }}>{el ? "Παύση" : "Pause"}</button>
        </div>}
      </div>
    </div>
  );
}
