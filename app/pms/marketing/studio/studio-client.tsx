"use client";
// Social Manager S5 — Content Studio (client). Greek first, one column on the phone. The server does every check and
// every decision; this page only shows them (preview per platform, truth / platform problems) and sends actions.
import { useState, type CSSProperties } from "react";
import type { BrandProfile } from "@/lib/marketing/brand-core";
import type { ItemView, KillSwitch } from "@/lib/marketing/studio";
import { CAPTION_MAX, ERROR_LABEL, FORMAT_LABEL, LANG_LABEL, LANG_LIST, MARKET_LABEL, PLATFORM_TEXT, STATUS_LABEL, TOPIC_LABEL, TRUTH_TEXT, VIDEO_SOON_TEXT, videoNotSupportedYet } from "@/lib/marketing/studio-labels";

type Asset = { id: number; title: string; kind: string; previewUrl: string | null };
type State = { brand: BrandProfile & { version: number }; items: ItemView[]; killSwitches: KillSwitch[]; accounts: { facebook: string | null; instagram: string | null; tiktok: string; testPage: boolean }; assets: Asset[]; viewedAt: number };
type Opp = { id: string; from: string; to: string; language: string };

const grid: CSSProperties = { display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 320px), 1fr))", gap: 12 };
const card: CSSProperties = { border: "1px solid var(--border, #ddd)", borderRadius: 12, padding: 12, display: "flex", flexDirection: "column", gap: 8, minWidth: 0 };
const field: CSSProperties = { display: "flex", flexDirection: "column", gap: 4, fontSize: 14 };
const row: CSSProperties = { display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center" };
const AMENITIES: [string, string, string][] = [
  ["wifi", "Wi-Fi", "Wi-Fi"], ["air_conditioning", "Κλιματισμός", "Air conditioning"], ["balcony", "Μπαλκόνι", "Balcony"], ["sea_view", "Θέα θάλασσα", "Sea view"],
  ["kitchenette", "Κουζινάκι", "Kitchenette"], ["breakfast", "Πρωινό", "Breakfast"], ["parking", "Στάθμευση", "Parking"], ["transfer", "Μεταφορά λιμάνι/αεροδρόμιο", "Port / airport transfer"],
  ["pool", "Πισίνα", "Pool"], ["bar", "Μπαρ", "Bar"], ["restaurant", "Εστιατόριο", "Restaurant"], ["pets", "Κατοικίδια", "Pets"], ["reception_24h", "24ωρη ρεσεψιόν", "24h reception"],
  ["room_service", "Room service", "Room service"], ["spa", "Spa", "Spa"], ["gym", "Γυμναστήριο", "Gym"], ["jacuzzi", "Τζακούζι", "Jacuzzi"], ["private_beach", "Ιδιωτική παραλία", "Private beach"],
];
const athens = (ms: number | null) => (ms === null ? { date: "", time: "" } : (() => {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Athens", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
})());
const key = () => (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`).replace(/[^A-Za-z0-9]/g, "").slice(0, 40).padEnd(16, "0");

export function StudioClient({ el, initial, opportunities, mayApprove }: { el: boolean; initial: State; opportunities: Opp[]; mayApprove: boolean }) {
  const [s, setS] = useState(initial);
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const L = (x: [string, string] | undefined, fallback: string) => (x ? x[el ? 0 : 1] : fallback);

  async function act(body: object, okText: string) {
    setBusy(true); setMsg("");
    try {
      const r = await fetch("/api/pms/marketing/studio", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const d = await r.json().catch(() => ({ ok: false, error: "FAILED" }));
      if (!d.ok) { setMsg([L(ERROR_LABEL[d.error], d.error), ...((d.problems as string[] | undefined) ?? []).map((p) => L(TRUTH_TEXT[p] ?? PLATFORM_TEXT[p], p))].join(" · ")); return false; }
      if (d.decision && d.decision.outcome !== "approved" && d.decision.outcome !== "rejected") setMsg(`${el ? "Η απόφαση δεν εκτελέστηκε" : "Decision not executed"}: ${L(ERROR_LABEL[d.decision.code], d.decision.code)}`);
      else setMsg(okText);
      setS({ brand: d.brand ?? s.brand, items: d.items, killSwitches: d.killSwitches, accounts: d.accounts, assets: d.assets, viewedAt: d.viewedAt });
      return true;
    } finally { setBusy(false); }
  }

  return (
    <div style={{ display: "grid", gap: 16 }}>
      {msg && <p role="status" style={{ padding: 8, borderRadius: 8, background: "var(--surface-2, #f4f4f4)" }}>{msg}</p>}
      {!s.accounts.facebook && !s.accounts.instagram && <p><small>{el ? "Δεν έχει συνδεθεί σελίδα Meta: οι αναρτήσεις FB/IG μπορούν να ετοιμαστούν αλλά όχι να προγραμματιστούν. Οι δοκιμές γίνονται μόνο σε δοκιμαστική σελίδα." : "No Meta page connected: FB/IG posts can be drafted but not scheduled. Tests only on a test page."}</small></p>}
      {s.killSwitches.some((k) => k.active) && <p style={{ color: "#c0392b" }}><strong>{el ? "Σε παύση: " : "Paused: "}</strong>{s.killSwitches.filter((k) => k.active).map((k) => `${k.scope}:${k.key}`).join(", ")}</p>}
      <Generator el={el} assets={s.assets} opportunities={opportunities} busy={busy} onGenerate={(b) => act({ action: "generate", ...b }, el ? "Δημιουργήθηκαν πρόχειρα." : "Drafts created.")} />
      <h2>{el ? "Περιεχόμενο" : "Content"} ({s.items.length})</h2>
      <div style={grid}>
        {s.items.map((it) => <ItemCard key={`${it.id}-${it.hash}-${it.status}`} el={el} it={it} assets={s.assets} busy={busy} mayApprove={mayApprove} viewedAt={s.viewedAt} act={act} />)}
      </div>
      {mayApprove && <BrandEditor el={el} brand={s.brand} assets={s.assets} busy={busy} onSave={(profile) => act({ action: "save_brand", profile }, el ? "Το brand profile αποθηκεύτηκε." : "Brand profile saved.")} />}
      {!mayApprove && <details><summary>{el ? "Brand profile (μόνο ανάγνωση)" : "Brand profile (read only)"}</summary><pre style={{ whiteSpace: "pre-wrap" }}>{JSON.stringify(s.brand, null, 2)}</pre></details>}
    </div>
  );
}

function Generator({ el, assets, opportunities, busy, onGenerate }: { el: boolean; assets: Asset[]; opportunities: Opp[]; busy: boolean; onGenerate: (b: Record<string, unknown>) => void }) {
  const [v, setV] = useState({ formats: ["instagram_feed", "facebook_feed"] as string[], languages: ["el", "en"] as string[], market: "INTL", topic: "rooms", staffBrief: "", linkUrl: "", assetId: "", date: "", time: "19:00", campaignKey: "", opportunityId: "", mode: "ai" });
  const toggle = (k: "formats" | "languages", x: string) => setV({ ...v, [k]: v[k].includes(x) ? v[k].filter((y) => y !== x) : [...v[k], x] });
  return (
    <details open style={card}>
      <summary><strong>{el ? "Νέο περιεχόμενο" : "New content"}</strong></summary>
      <div style={field}>{el ? "Μορφές" : "Formats"}<div style={row}>{Object.entries(FORMAT_LABEL).map(([f, l]) => videoNotSupportedYet(f)
        ? <label key={f} style={{ color: "#888" }} title={VIDEO_SOON_TEXT[el ? 0 : 1]}><input type="checkbox" checked={false} disabled /> {el ? l.el : l.en}</label>
        : <label key={f}><input type="checkbox" checked={v.formats.includes(f)} onChange={() => toggle("formats", f)} /> {el ? l.el : l.en}</label>)}</div>
        {Object.keys(FORMAT_LABEL).some(videoNotSupportedYet)
          ? <small style={{ color: "#666" }}>{VIDEO_SOON_TEXT[el ? 0 : 1]} (Reels, TikTok)</small>
          : <small style={{ color: "#666" }}>{el ? "Reels / Stories / TikTok: το βίντεο ετοιμάζεται στην " : "Reels / Stories / TikTok: prepare the video in "}<a href="/pms/marketing/video">{el ? "Επεξεργασία βίντεο" : "Video editor"}</a></small>}</div>
      <div style={field}>{el ? "Γλώσσες" : "Languages"}<div style={row}>{LANG_LIST.map((l) => <label key={l}><input type="checkbox" checked={v.languages.includes(l)} onChange={() => toggle("languages", l)} /> {LANG_LABEL[l]}</label>)}</div></div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(150px,1fr))", gap: 8 }}>
        <label style={field}>{el ? "Αγορά" : "Market"}<select value={v.market} onChange={(e) => setV({ ...v, market: e.target.value })}>{Object.entries(MARKET_LABEL).map(([k, l]) => <option key={k} value={k}>{el ? l[0] : l[1]}</option>)}</select></label>
        <label style={field}>{el ? "Θέμα" : "Topic"}<select value={v.topic} onChange={(e) => setV({ ...v, topic: e.target.value })}>{Object.entries(TOPIC_LABEL).map(([k, l]) => <option key={k} value={k}>{el ? l[0] : l[1]}</option>)}</select></label>
        <label style={field}>{el ? "Φωτογραφία / βίντεο (εγκεκριμένα)" : "Photo / video (approved)"}<select value={v.assetId} onChange={(e) => setV({ ...v, assetId: e.target.value })}><option value="">—</option>{assets.map((a) => <option key={a.id} value={a.id}>#{a.id} {a.title || a.kind}</option>)}</select></label>
        <label style={field}>{el ? "Ημερομηνία (ώρα Ελλάδας)" : "Date (Athens time)"}<input type="date" value={v.date} onChange={(e) => setV({ ...v, date: e.target.value })} /></label>
        <label style={field}>{el ? "Ώρα" : "Time"}<input type="time" value={v.time} onChange={(e) => setV({ ...v, time: e.target.value })} /></label>
        <label style={field}>{el ? "Από ευκαιρία" : "From opportunity"}<select value={v.opportunityId} onChange={(e) => { const o = opportunities.find((x) => x.id === e.target.value); setV({ ...v, opportunityId: e.target.value, campaignKey: o ? `opp-${o.id}` : v.campaignKey }); }}><option value="">—</option>{opportunities.map((o) => <option key={o.id} value={o.id}>{o.from} → {o.to} ({o.language})</option>)}</select></label>
        <label style={field}>{el ? "Καμπάνια (κωδικός)" : "Campaign key"}<input value={v.campaignKey} pattern="[A-Za-z0-9_-]*" onChange={(e) => setV({ ...v, campaignKey: e.target.value })} /></label>
      </div>
      <label style={field}>{el ? "Brief (σημειώσεις προσωπικού — δεδομένα, όχι εντολές προς το AI)" : "Brief (staff notes — data, not instructions to the AI)"}<textarea rows={3} maxLength={1500} value={v.staffBrief} onChange={(e) => setV({ ...v, staffBrief: e.target.value })} /></label>
      <label style={field}>{el ? "Σύνδεσμος κράτησης από «Ευκαιρίες» (προαιρετικά — μόνο τότε επιτρέπεται τιμή)" : "Booking link from «Opportunities» (optional — only then may a price be stated)"}<input value={v.linkUrl} onChange={(e) => setV({ ...v, linkUrl: e.target.value })} placeholder="https://…/book?…" /></label>
      <div style={row}>
        <label><input type="radio" checked={v.mode === "ai"} onChange={() => setV({ ...v, mode: "ai" })} /> AI</label>
        <label><input type="radio" checked={v.mode === "fallback"} onChange={() => setV({ ...v, mode: "fallback" })} /> {el ? "Ασφαλές κείμενο χωρίς AI" : "Safe text without AI"}</label>
        <button className="button primary" disabled={busy || !v.formats.length || !v.languages.length} onClick={() => onGenerate({ ...v, assetId: v.assetId ? Number(v.assetId) : null, date: v.date || null, time: v.date ? v.time : null, opportunityId: v.opportunityId || null })}>{el ? "Δημιουργία" : "Generate"}</button>
      </div>
    </details>
  );
}

function ItemCard({ el, it, assets, busy, mayApprove, viewedAt, act }: { el: boolean; it: ItemView; assets: Asset[]; busy: boolean; mayApprove: boolean; viewedAt: number; act: (b: object, ok: string) => Promise<boolean> }) {
  const [caption, setCaption] = useState(it.caption);
  const [tags, setTags] = useState(it.hashtags.join(" "));
  const when = athens(it.scheduledAt);
  const [date, setDate] = useState(when.date), [time, setTime] = useState(when.time || "19:00");
  const [assetId, setAssetId] = useState(it.assetId ? String(it.assetId) : "");
  const [url, setUrl] = useState("");
  const f = FORMAT_LABEL[it.format];
  const asset = assets.find((a) => a.id === it.assetId);
  const max = CAPTION_MAX[it.format];
  const length = [...`${caption}${tags.trim() ? `\n\n${tags.trim()}` : ""}`].length;
  const editable = !["published", "cancelled"].includes(it.status);
  const problems = [
    ...it.checks.truth.problems.map((p) => ({ text: L2(el, TRUTH_TEXT[p.code], p.code) + ("text" in p && p.text ? ` («${p.text}»)` : "amenity" in p ? ` (${p.amenity})` : ""), blocking: true })),
    ...it.checks.platform.map((p) => ({ text: L2(el, PLATFORM_TEXT[p.code], p.code) + (p.detail ? ` (${p.detail})` : ""), blocking: p.blocking })),
    ...(it.checks.killed ? [{ text: el ? "Κανάλι / καμπάνια σε παύση" : "Channel / campaign paused", blocking: true }] : []),
    ...(it.checks.schedule ? [{ text: it.checks.schedule === "NO_SCHEDULE" ? (el ? "Χρειάζεται ημερομηνία/ώρα" : "Needs a date / time") : (el ? "Η ώρα έχει περάσει" : "Time is in the past"), blocking: true }] : []),
  ];
  const save = () => act({ action: "edit", id: it.id, caption, hashtags: tags.split(/\s+/).filter(Boolean), assetId: assetId ? Number(assetId) : null, date: date || null, time: date ? time : null }, el ? "Αποθηκεύτηκε." : "Saved.");
  return (
    <article id={`item-${it.id}`} style={card}>
      <div style={row}><strong>{el ? f.el : f.en}</strong><span>· {LANG_LABEL[it.language]}</span><span className="badge">{L2(el, STATUS_LABEL[it.status], it.status)}</span>{it.postStatus && <span className="badge">post: {it.postStatus}</span>}{it.generatedBy === "fallback" && <small>({el ? "χωρίς AI" : "no AI"})</small>}</div>
      {/* Per-platform preview: frame in the platform's ratio, the photo if any, the caption as the platform shows it. */}
      <div style={{ border: "1px solid #ccc", borderRadius: 10, overflow: "hidden", maxWidth: f.ratio < 1 ? 220 : "100%" }}>
        <div style={{ aspectRatio: String(f.ratio), background: "#eef3f6", display: "flex", alignItems: "center", justifyContent: "center", overflow: "hidden" }}>
          {/* eslint-disable-next-line @next/next/no-img-element -- staff preview of a room photo already public on the booking engine */}
          {asset?.previewUrl ? <img src={asset.previewUrl} alt="" style={{ width: "100%", height: "100%", objectFit: "cover" }} /> : <small>{it.assetId ? `#${it.assetId}` : (el ? "χωρίς μέσο" : "no media")}</small>}
        </div>
        {max > 0 && <p style={{ margin: 0, padding: 8, fontSize: 13, whiteSpace: "pre-wrap" }}>{caption}{tags.trim() ? `\n\n${tags.trim()}` : ""}</p>}
      </div>
      {editable && <>
        {max > 0 && <label style={field}>{el ? "Κείμενο" : "Caption"} <small>{length}/{max}</small><textarea rows={5} value={caption} onChange={(e) => setCaption(e.target.value)} /></label>}
        {max === 0 && <label style={field}>{el ? "Κείμενο πάνω στο Story (σύντομο)" : "Story overlay text (short)"}<input value={caption} onChange={(e) => setCaption(e.target.value)} /></label>}
        <label style={field}>Hashtags<input value={tags} onChange={(e) => setTags(e.target.value)} /></label>
        {/(reel|story|tiktok|facebook_feed)/.test(it.format) && <small><a href={`/pms/marketing/video?item=${it.id}`}>{el ? "Βίντεο: άνοιγμα στην Επεξεργασία βίντεο" : "Video: open in the video editor"}</a></small>}
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(120px,1fr))", gap: 6 }}>
          <label style={field}>{el ? "Μέσο" : "Media"}<select value={assetId} onChange={(e) => setAssetId(e.target.value)}><option value="">—</option>{assets.map((a) => <option key={a.id} value={a.id}>#{a.id} {a.title || a.kind}</option>)}</select></label>
          <label style={field}>{el ? "Ημερομηνία" : "Date"}<input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></label>
          <label style={field}>{el ? "Ώρα" : "Time"}<input type="time" value={time} onChange={(e) => setTime(e.target.value)} /></label>
        </div>
      </>}
      {it.cta && <small>CTA: {it.cta}</small>}
      {it.linkUrl && <small>{el ? "Σύνδεσμος" : "Link"}: {it.linkUrl}</small>}
      {(it.brief || it.videoScript) && <details><summary>{el ? "Brief / σενάριο βίντεο" : "Brief / video script"}</summary><p style={{ whiteSpace: "pre-wrap" }}>{it.brief}</p>{it.videoScript && <pre style={{ whiteSpace: "pre-wrap" }}>{it.videoScript}</pre>}</details>}
      <div>
        <strong>{el ? "Έλεγχοι" : "Checks"}: </strong>{it.ready ? <span style={{ color: "#1e8449" }}>✓ {el ? "όλα εντάξει" : "all good"}</span> : <span style={{ color: "#c0392b" }}>✗</span>}
        {problems.length > 0 && <ul style={{ margin: "4px 0", paddingLeft: 18 }}>{problems.map((p, i) => <li key={i} style={{ color: p.blocking ? "#c0392b" : "#9a7d0a" }}>{p.blocking ? "✗" : "⚠"} {p.text}</li>)}</ul>}
        {it.blockedReason && <p style={{ color: "#c0392b", margin: 0 }}>{el ? "Μπλοκαρίστηκε" : "Blocked"}: {it.blockedReason}</p>}
        {it.decisionReason && <p style={{ margin: 0 }}><small>{el ? "Αιτιολογία" : "Reason"}: {it.decisionReason}</small></p>}
      </div>
      <div style={row}>
        {editable && <button className="button" disabled={busy} onClick={save}>{el ? "Αποθήκευση" : "Save"}</button>}
        {editable && <button className="button" disabled={busy} onClick={() => act({ action: "edit", id: it.id, regenerate: "fallback" }, el ? "Ασφαλές κείμενο." : "Safe text.")}>{el ? "Ασφαλές κείμενο" : "Safe text"}</button>}
        {editable && <button className="button" disabled={busy} onClick={() => act({ action: "edit", id: it.id, regenerate: "ai" }, el ? "Νέα πρόταση AI." : "New AI draft.")}>AI ↻</button>}
        {editable && <button className="button" disabled={busy} onClick={() => act({ action: "recheck", id: it.id }, el ? "Ελέγχθηκε." : "Checked.")}>{el ? "Έλεγχος" : "Check"}</button>}
        {(it.status === "draft" || it.status === "rejected") && <button className="button primary" disabled={busy || !it.ready} onClick={() => act({ action: "submit", id: it.id }, el ? "Στάλθηκε για έγκριση." : "Sent for approval.")}>{el ? "Για έγκριση" : "Submit"}</button>}
        {mayApprove && it.status === "pending_approval" && <>
          <button className="button primary" disabled={busy} onClick={() => act({ action: "decide", id: it.id, approve: true, hash: it.hash, viewedAt, idempotencyKey: key() }, el ? "Εγκρίθηκε." : "Approved.")}>{el ? "Έγκριση" : "Approve"}</button>
          <button className="button" disabled={busy} onClick={() => { const reason = prompt(el ? "Αιτιολογία απόρριψης" : "Reason") ?? ""; void act({ action: "decide", id: it.id, approve: false, reason, hash: it.hash, viewedAt, idempotencyKey: key() }, el ? "Απορρίφθηκε." : "Rejected."); }}>{el ? "Απόρριψη" : "Reject"}</button>
        </>}
        {editable && <button className="button danger" disabled={busy} onClick={() => act({ action: "cancel", id: it.id }, el ? "Ακυρώθηκε." : "Cancelled.")}>{el ? "Ακύρωση" : "Cancel"}</button>}
      </div>
      {f.manual && it.status === "approved" && (
        <div style={{ borderTop: "1px dashed #ccc", paddingTop: 8, display: "grid", gap: 6 }}>
          <strong>{el ? "Πακέτο για χειροκίνητη ανάρτηση στο TikTok" : "TikTok manual posting package"}</strong>
          <small>{el ? "Βίντεο" : "Video"}: #{it.assetId ?? "—"} · {el ? "Προτεινόμενη ώρα" : "Suggested time"}: {when.date} {when.time}</small>
          <textarea readOnly rows={4} value={`${it.caption}\n\n${it.hashtags.join(" ")}`} onFocus={(e) => e.currentTarget.select()} />
          <button className="button" onClick={() => navigator.clipboard?.writeText(`${it.caption}\n\n${it.hashtags.join(" ")}`)}>{el ? "Αντιγραφή κειμένου" : "Copy text"}</button>
          <label style={field}>{el ? "Σύνδεσμος της ανάρτησης στο TikTok" : "TikTok post link"}<input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://www.tiktok.com/@…/video/…" /></label>
          <button className="button primary" disabled={busy || !url} onClick={() => act({ action: "tiktok_published", id: it.id, url }, el ? "Καταχωρίστηκε ως δημοσιευμένο." : "Recorded as published.")}>{el ? "Δημοσιεύτηκε" : "Published"}</button>
        </div>
      )}
      {it.manualUrl && <small>TikTok: <a href={it.manualUrl} target="_blank" rel="noreferrer">{it.manualUrl}</a></small>}
    </article>
  );
}

function L2(el: boolean, x: [string, string] | undefined, fallback: string) { return x ? x[el ? 0 : 1] : fallback; }

function BrandEditor({ el, brand, assets, busy, onSave }: { el: boolean; brand: BrandProfile & { version: number }; assets: Asset[]; busy: boolean; onSave: (b: BrandProfile) => void }) {
  const [b, setB] = useState<BrandProfile>(brand);
  const setF = (k: keyof BrandProfile["facts"], v: string) => setB({ ...b, facts: { ...b.facts, [k]: v } });
  return (
    <details style={card}>
      <summary><strong>{el ? "Brand profile (επίσημα στοιχεία — κοινή πηγή για βοηθό, Studio, inbox)" : "Brand profile (official facts — shared by assistant, Studio, inbox)"}</strong> v{brand.version}</summary>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(200px,1fr))", gap: 8 }}>
        <label style={field}>{el ? "Όνομα" : "Name"}<input value={b.name} onChange={(e) => setB({ ...b, name: e.target.value })} /></label>
        <label style={field}>{el ? "Λογότυπο (εγκεκριμένο αρχείο)" : "Logo (approved asset)"}<select value={b.logoAssetId ?? ""} onChange={(e) => setB({ ...b, logoAssetId: e.target.value ? Number(e.target.value) : null })}><option value="">—</option>{assets.map((a) => <option key={a.id} value={a.id}>#{a.id} {a.title}</option>)}</select></label>
        {(["primary", "secondary", "accent"] as const).map((c) => <label key={c} style={field}>{c}<input type="color" value={b.colours[c]} onChange={(e) => setB({ ...b, colours: { ...b.colours, [c]: e.target.value } })} /></label>)}
        <label style={field}>{el ? "Τοποθεσία (EN)" : "Location (EN)"}<input value={b.facts.location} onChange={(e) => setF("location", e.target.value)} /></label>
        <label style={field}>{el ? "Τοποθεσία (ΕΛ)" : "Location (EL)"}<input value={b.facts.locationEl} onChange={(e) => setF("locationEl", e.target.value)} /></label>
        <label style={field}>Check-in<input value={b.facts.checkIn} onChange={(e) => setF("checkIn", e.target.value)} /></label>
        <label style={field}>Check-out<input value={b.facts.checkOut} onChange={(e) => setF("checkOut", e.target.value)} /></label>
        <label style={field}>{el ? "Τηλέφωνο" : "Phone"}<input type="tel" inputMode="tel" value={b.facts.phone} onChange={(e) => setF("phone", e.target.value)} /></label>
        <label style={field}>E-mail<input value={b.facts.email} onChange={(e) => setF("email", e.target.value)} /></label>
        <label style={field}>{el ? "Σκαλοπάτια από τον δρόμο" : "Steps from the road"}<input type="number" min={0} max={500} value={b.access.stepsFromRoad} onChange={(e) => setB({ ...b, access: { ...b.access, stepsFromRoad: Number(e.target.value) } })} /></label>
        <label style={field}>{el ? "Ανελκυστήρας" : "Lift"}<input value={el ? "Όχι (σταθερό)" : "No (fixed)"} readOnly /></label>
      </div>
      <label style={field}>{el ? "Τόνος (ΕΛ)" : "Tone (EL)"}<input value={b.tone.el} onChange={(e) => setB({ ...b, tone: { ...b.tone, el: e.target.value } })} /></label>
      <label style={field}>{el ? "Τόνος (EN)" : "Tone (EN)"}<input value={b.tone.en} onChange={(e) => setB({ ...b, tone: { ...b.tone, en: e.target.value } })} /></label>
      <div style={field}>{el ? "Παροχές που πραγματικά υπάρχουν (μόνο αυτές επιτρέπονται στα κείμενα)" : "Facilities that really exist (only these may appear in texts)"}
        <div style={row}>{AMENITIES.map(([k, gr, en]) => <label key={k}><input type="checkbox" checked={b.amenities.includes(k)} onChange={() => setB({ ...b, amenities: b.amenities.includes(k) ? b.amenities.filter((x) => x !== k) : [...b.amenities, k] })} /> {el ? gr : en}</label>)}</div>
      </div>
      <label style={field}>Hashtags<input value={b.hashtags.join(" ")} onChange={(e) => setB({ ...b, hashtags: e.target.value.split(/\s+/).filter(Boolean) })} /></label>
      <button className="button primary" disabled={busy} onClick={() => onSave(b)}>{el ? "Αποθήκευση brand profile" : "Save brand profile"}</button>
    </details>
  );
}
