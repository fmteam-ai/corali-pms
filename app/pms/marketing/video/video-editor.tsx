"use client";
// Video & Reels — the editor (Greek first, phone friendly). Everything here is a DRAFT action (marketing.draft): the
// recipe is saved and hashed on the server, renders run in the server's queue (preview first, final on «Υποβολή»),
// and the owner approves the exact rendered file in the Approval Center.
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import type { videoState, Recipe, Segment } from "@/lib/marketing/video";
import { JOB_STATUS_TEXT, videoErrorText } from "@/lib/marketing/video-labels";
import type { PmsLang } from "@/lib/pms-i18n";

type State = Awaited<ReturnType<typeof videoState>>;
type Overlay = Recipe["overlays"][number];
type AssetPick = State["videos"][number];

const card: CSSProperties = { display: "flex", flexDirection: "column", gap: 8, minWidth: 0 };
const field: CSSProperties = { display: "flex", flexDirection: "column", gap: 4, minWidth: 0 };
const row: CSSProperties = { display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" };
const grid: CSSProperties = { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 320px), 1fr))", gap: 12 };
const r1 = (n: number) => Math.round(n * 10) / 10;
const sec = (n: number) => `${r1(n).toString().replace(".", ",")} s`;

function blank(state: State, platform: Recipe["platform"] = "instagram_reel"): Recipe {
  const v = state.videos[0];
  const dur = v?.media?.durationSec ?? 10;
  return {
    version: 1, platform, clips: v ? [{ assetId: v.id, in: 0, out: r1(Math.min(dur, 15)) }] : [], aspect: state.presets[platform].aspects[0], fit: "crop", focal: { x: 0.5, y: 0.5 },
    speed: 1, originalAudio: "keep", originalVolume: 1, music: null, loudnorm: true, overlays: [],
    subtitles: { mode: "off", style: "boxed", language: "auto", segments: [] },
    logo: state.brand.logoAssetId && state.logos.some((l) => l.id === state.brand.logoAssetId) ? { assetId: state.brand.logoAssetId, position: "top-right", scale: 0.16 } : null,
    cover: { time: 0 }, endCard: state.brand.facts.website ? { text: `Κρατήσεις: ${state.brand.facts.website.replace(/^https?:\/\//, "")}`, seconds: 2.5 } : null,
  };
}

export function VideoEditor({ lang, initial, linkItemId }: { lang: PmsLang; initial: State; linkItemId: number | null }) {
  const el = lang === "el", L = el ? "el" : "en";
  const [state, setState] = useState(initial);
  const [recipeId, setRecipeId] = useState<number | null>(null);
  const [title, setTitle] = useState("");
  const [itemId, setItemId] = useState<number | null>(linkItemId);
  const [r, setR] = useState<Recipe>(() => blank(initial));
  const [dirty, setDirty] = useState(true);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string[]>([]);
  const [description, setDescription] = useState("");
  const [subStatus, setSubStatus] = useState("");
  const [suggested, setSuggested] = useState<(Overlay & { truthOk: boolean; problems: string[] })[]>([]);

  const preset = state.presets[r.platform];
  const set = (patch: Partial<Recipe>) => { setR((x) => ({ ...x, ...patch })); setDirty(true); };
  const asset = useCallback((id: number) => [...state.videos, ...state.music, ...state.logos].find((a) => a.id === id) ?? null, [state]);
  const mainDur = r.clips.reduce((s, c) => s + Math.max(0, c.out - c.in), 0) / r.speed;
  const total = mainDur + (r.endCard ? r.endCard.seconds : 0);
  const jobs = state.jobs.filter((j) => j.recipeId === recipeId);
  const current = state.recipes.find((x) => x.id === recipeId) ?? null;
  const lastPreview = jobs.find((j) => j.kind === "preview" && j.status === "done" && j.recipeHash === current?.hash) ?? null;
  const finalJob = jobs.find((j) => j.kind === "final" && j.recipeHash === current?.hash) ?? null;
  const active = jobs.some((j) => j.status === "queued" || j.status === "running");

  // Client-side platform checks (the server re-checks the recipe and the rendered file).
  const checks = useMemo(() => {
    const out: { ok: boolean; text: string }[] = [];
    out.push({ ok: preset.aspects.includes(r.aspect), text: el ? `Κάδρο ${r.aspect} για ${preset.el}` : `Aspect ${r.aspect} for ${preset.el}` });
    out.push({ ok: total >= preset.duration[0] && total <= preset.duration[1], text: el ? `Διάρκεια ${sec(total)} (επιτρέπεται ${preset.duration[0]}–${preset.duration[1]} s)` : `Duration ${sec(total)} (allowed ${preset.duration[0]}–${preset.duration[1]} s)` });
    for (const c of r.clips) { const a = asset(c.assetId); out.push({ ok: Boolean(a?.usable), text: `${el ? "Βίντεο" : "Video"} #${c.assetId}: ${a?.usable ? (el ? "δικαιώματα ΟΚ" : "rights OK") : (el ? "χωρίς επιβεβαιωμένα δικαιώματα" : "rights not confirmed")}` }); }
    if (r.music) { const a = asset(r.music.assetId); out.push({ ok: Boolean(a?.usable), text: `${el ? "Μουσική" : "Music"} #${r.music.assetId}: ${a?.usable ? (el ? "άδεια ΟΚ" : "licence OK") : (el ? "χωρίς επιβεβαιωμένη άδεια" : "licence not confirmed")}` }); }
    if (r.logo) { const a = asset(r.logo.assetId); out.push({ ok: Boolean(a?.usable), text: `${el ? "Λογότυπο" : "Logo"} #${r.logo.assetId}` }); }
    out.push({ ok: true, text: el ? `Έξοδος H.264 / AAC, 30 fps, ${state.aspects[r.aspect].w}×${state.aspects[r.aspect].h}, ένταση −14 LUFS` : `Output H.264 / AAC, 30 fps, ${state.aspects[r.aspect].w}×${state.aspects[r.aspect].h}, loudness −14 LUFS` });
    return out;
  }, [r, preset, total, asset, el, state.aspects]);

  // Poll while a render is queued / running.
  useEffect(() => {
    if (!active) return;
    const t = setInterval(async () => {
      const res = await fetch("/api/pms/marketing/video", { cache: "no-store" });
      const d = await res.json().catch(() => null);
      if (res.ok && d?.ok) setState(d);
    }, 4000);
    return () => clearInterval(t);
  }, [active]);

  function load(id: number | null) {
    const x = state.recipes.find((y) => y.id === id);
    setRecipeId(x?.id ?? null); setTitle(x?.title ?? ""); setItemId(x?.contentItemId ?? linkItemId); setR(x ? x.recipe : blank(state)); setDirty(!x); setMsg([]); setSuggested([]); setSubStatus("");
  }

  async function post(body: Record<string, unknown>): Promise<Record<string, unknown> | null> {
    setBusy(true); setMsg([]);
    try {
      const res = await fetch("/api/pms/marketing/video", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const d = await res.json().catch(() => ({}));
      if (!res.ok || !d.ok) {
        const problems: string[] = Array.isArray(d.problems) ? d.problems.map(String) : [];
        setMsg([videoErrorText(String(d.error ?? "FAILED"), L), ...(d.error === "INVALID_RECIPE" || d.error === "SOURCE_NOT_USABLE" || d.error === "INVALID_SOURCE" ? problems.map((p) => (/^\d+$/.test(p) ? `#${p}` : p)) : [])]);
        return null;
      }
      setState(d);
      return d;
    } catch { setMsg([videoErrorText("NETWORK", L)]); return null; } finally { setBusy(false); }
  }

  async function save(): Promise<number | null> {
    const d = await post({ action: "save_recipe", id: recipeId, title, contentItemId: itemId, recipe: r });
    if (!d) return null;
    const saved = d.recipe as State["recipes"][number];
    setRecipeId(saved.id); setR(saved.recipe); setDirty(false);
    setMsg([el ? `Αποθηκεύτηκε (έκδοση ${saved.version}).` : `Saved (version ${saved.version}).`]);
    return saved.id;
  }
  const ensureSaved = async () => (dirty || !recipeId ? save() : recipeId);

  async function preview() { const id = await ensureSaved(); if (id && await post({ action: "preview", id })) setMsg([el ? "Η προεπισκόπηση μπήκε στην ουρά (χαμηλή ανάλυση, γρήγορη)." : "Preview queued (low resolution, fast)."]); }
  async function submit() {
    const id = await ensureSaved(); if (!id) return;
    const d = await post({ action: "submit", id });
    if (d) setMsg([d.status === "submitted" ? (el ? "Υποβλήθηκε για έγκριση στο Κέντρο εγκρίσεων." : "Submitted to the Approval Center.") : (el ? "Η τελική επεξεργασία μπήκε στην ουρά· πατήστε ξανά «Υποβολή» όταν είναι έτοιμη." : "Final render queued; press «Submit» again when it is done.")]);
  }
  async function captions() {
    const id = await ensureSaved(); if (!id) return;
    const d = await post({ action: "ai_captions", id, description, languages: ["el", "en"] });
    if (d) { const ids = (d.ids as number[]) ?? []; if (!itemId && ids[0]) setItemId(ids[0]); setMsg([el ? `Δημιουργήθηκαν ${ids.length} λεζάντες (el / en) στο Content Studio — ελέγξτε τες εκεί.` : `${ids.length} captions created (el / en) in Content Studio — review them there.`]); }
  }
  async function overlaysAi() {
    const id = await ensureSaved(); if (!id) return;
    const d = await post({ action: "ai_overlays", id, description });
    if (d) { const o = (d.overlays as typeof suggested) ?? []; setSuggested(o); if (!o.length) setMsg([el ? "Καμία πρόταση (το AI είναι ανενεργό ή δεν απάντησε)." : "No suggestions (AI off or no answer)."]); }
  }
  async function transcribe() {
    const id = await ensureSaved(); if (!id) return;
    const d = await post({ action: "transcribe", id, language: r.subtitles.language });
    if (!d) return;
    const s = d.subtitles as { status: string; segments?: Segment[]; reason?: string };
    if (s.status === "ok" && s.segments) { set({ subtitles: { ...r.subtitles, segments: s.segments, mode: r.subtitles.mode === "off" ? "burn" : r.subtitles.mode } }); setSubStatus(el ? `${s.segments.length} υπότιτλοι — ελέγξτε και διορθώστε πριν την επεξεργασία.` : `${s.segments.length} subtitles — check and correct them before rendering.`); }
    else setSubStatus(s.status === "disabled" ? (el ? `Αυτόματοι υπότιτλοι: απενεργοποιημένο (${s.reason ?? ""})` : `Automatic subtitles: disabled (${s.reason ?? ""})`) : (el ? `Η μεταγραφή απέτυχε: ${s.reason ?? ""}` : `Transcription failed: ${s.reason ?? ""}`));
  }
  async function srt() {
    const id = await ensureSaved(); if (!id) return;
    const d = await post({ action: "srt", id });
    if (!d) return;
    const url = URL.createObjectURL(new Blob([String(d.srt ?? "")], { type: "application/x-subrip" }));
    const a = document.createElement("a"); a.href = url; a.download = `video-${id}.srt`; a.click(); URL.revokeObjectURL(url);
  }

  const items = state.items.filter((i) => i.format === preset.format);
  const setClip = (i: number, patch: Partial<Recipe["clips"][number]>) => set({ clips: r.clips.map((c, k) => (k === i ? { ...c, ...patch } : c)) });
  const setOverlay = (i: number, patch: Partial<Overlay>) => set({ overlays: r.overlays.map((o, k) => (k === i ? { ...o, ...patch } : o)) });
  const setSeg = (i: number, patch: Partial<Segment>) => set({ subtitles: { ...r.subtitles, segments: r.subtitles.segments.map((g, k) => (k === i ? { ...g, ...patch } : g)) } });
  const finalRender = state.renders.find((a) => a.id === finalJob?.outputAssetId) ?? null;

  return (
    <>
      <div style={{ ...row, marginBottom: 12 }}>
        <label style={field}>{el ? "Επεξεργασία" : "Edit"}
          <select value={recipeId ?? ""} onChange={(e) => load(e.target.value ? Number(e.target.value) : null)}>
            <option value="">{el ? "— Νέα —" : "— New —"}</option>
            {state.recipes.map((x) => <option key={x.id} value={x.id}>#{x.id} {x.title || state.presets[x.recipe.platform]?.el}</option>)}
          </select>
        </label>
        <label style={field}>{el ? "Τίτλος" : "Title"}<input value={title} maxLength={200} onChange={(e) => { setTitle(e.target.value); setDirty(true); }} /></label>
        <label style={field}>{el ? "Πλατφόρμα" : "Platform"}
          <select value={r.platform} onChange={(e) => { const p = e.target.value as Recipe["platform"]; set({ platform: p, aspect: state.presets[p].aspects.includes(r.aspect) ? r.aspect : state.presets[p].aspects[0] }); setItemId(null); }}>
            {Object.entries(state.presets).map(([k, p]) => <option key={k} value={k}>{p.el}</option>)}
          </select>
        </label>
        <label style={field}>{el ? "Περιεχόμενο (Content Studio)" : "Content item (Content Studio)"}
          <select value={itemId ?? ""} onChange={(e) => { setItemId(e.target.value ? Number(e.target.value) : null); setDirty(true); }}>
            <option value="">{el ? "— κανένα (δημιουργήστε λεζάντα με AI) —" : "— none (create a caption with AI) —"}</option>
            {items.map((i) => <option key={i.id} value={i.id}>#{i.id} {i.language} · {i.caption}</option>)}
          </select>
        </label>
      </div>
      {state.videos.length === 0 && <p className="notice">{el ? "Ανεβάστε πρώτα ένα βίντεο στο " : "Upload a video first in "}<a href="/pms/marketing/assets">{el ? "Υλικό" : "Assets"}</a>.</p>}
      {msg.length > 0 && <div className="notice" role="status" aria-live="polite">{msg.map((m, i) => <div key={i}>{m}</div>)}</div>}

      <div style={grid}>
        <article style={card}>
          <h2>{el ? "Κομμάτια (κοπή)" : "Clips (trim)"}</h2>
          {r.clips.map((c, i) => <ClipEditor key={i} el={el} clip={c} source={asset(c.assetId)} onChange={(p) => setClip(i, p)}
            onRemove={() => set({ clips: r.clips.filter((_, k) => k !== i) })} onUp={i > 0 ? () => { const x = [...r.clips]; [x[i - 1], x[i]] = [x[i], x[i - 1]]; set({ clips: x }); } : null} />)}
          {state.videos.length > 0 && r.clips.length < 10 && (
            <label style={field}>{el ? "Προσθήκη κομματιού" : "Add clip"}
              <select value="" onChange={(e) => { const v = state.videos.find((x) => x.id === Number(e.target.value)); if (v) set({ clips: [...r.clips, { assetId: v.id, in: 0, out: r1(Math.min(v.media?.durationSec ?? 5, 10)) }] }); }}>
                <option value="">—</option>
                {state.videos.map((v) => <option key={v.id} value={v.id}>#{v.id} {v.title} {v.usable ? "" : el ? "(χωρίς δικαιώματα)" : "(no rights)"}</option>)}
              </select>
            </label>
          )}
          <div style={row}>
            <label style={field}>{el ? "Ταχύτητα" : "Speed"}<select value={r.speed} onChange={(e) => set({ speed: Number(e.target.value) })}>{[0.5, 0.75, 1, 1.25, 1.5, 2].map((s) => <option key={s} value={s}>{s}×</option>)}</select></label>
            <label style={field}>{el ? "Αρχικός ήχος" : "Original audio"}<select value={r.originalAudio} onChange={(e) => set({ originalAudio: e.target.value as Recipe["originalAudio"] })}><option value="keep">{el ? "Διατήρηση" : "Keep"}</option><option value="mute">{el ? "Σίγαση" : "Mute"}</option></select></label>
            {r.originalAudio === "keep" && <label style={field}>{el ? "Ένταση" : "Volume"} {Math.round(r.originalVolume * 100)}%<input type="range" min={0} max={2} step={0.05} value={r.originalVolume} onChange={(e) => set({ originalVolume: Number(e.target.value) })} /></label>}
          </div>
          <small className="muted">{el ? `Συνολική διάρκεια: ${sec(total)}` : `Total duration: ${sec(total)}`}</small>
        </article>

        <article style={card}>
          <h2>{el ? "Κάδρο" : "Framing"}</h2>
          <div style={row}>{(Object.keys(state.aspects) as Recipe["aspect"][]).map((a) => (
            <button key={a} type="button" className={r.aspect === a ? "primaryAction" : "secondaryButton"} disabled={!preset.aspects.includes(a)} onClick={() => set({ aspect: a })} title={preset.aspects.includes(a) ? "" : el ? "Δεν επιτρέπεται σε αυτή την πλατφόρμα" : "Not allowed on this platform"}>{a}</button>
          ))}</div>
          <div style={row}>
            <label><input type="radio" checked={r.fit === "crop"} onChange={() => set({ fit: "crop" })} /> {el ? "Περικοπή (γεμίζει)" : "Crop (fill)"}</label>
            <label><input type="radio" checked={r.fit === "pad"} onChange={() => set({ fit: "pad" })} /> {el ? "Πλαίσιο (ολόκληρο)" : "Pad (whole picture)"}</label>
          </div>
          {r.fit === "crop" && <>
            <label style={field}>{el ? "Σημείο εστίασης ←→" : "Focal point ←→"}<input type="range" min={0} max={1} step={0.05} value={r.focal.x} onChange={(e) => set({ focal: { ...r.focal, x: Number(e.target.value) } })} /></label>
            <label style={field}>{el ? "Σημείο εστίασης ↑↓" : "Focal point ↑↓"}<input type="range" min={0} max={1} step={0.05} value={r.focal.y} onChange={(e) => set({ focal: { ...r.focal, y: Number(e.target.value) } })} /></label>
          </>}
          <h3>{el ? "Λογότυπο" : "Logo"}</h3>
          <div style={row}>
            <select value={r.logo?.assetId ?? ""} onChange={(e) => set({ logo: e.target.value ? { assetId: Number(e.target.value), position: r.logo?.position ?? "top-right", scale: r.logo?.scale ?? 0.16 } : null })}>
              <option value="">{el ? "Χωρίς" : "None"}</option>
              {state.logos.map((l) => <option key={l.id} value={l.id}>#{l.id} {l.title}</option>)}
            </select>
            {r.logo && <select value={r.logo.position} onChange={(e) => set({ logo: { ...r.logo!, position: e.target.value as NonNullable<Recipe["logo"]>["position"] } })}>
              {(["top-left", "top-right", "bottom-left", "bottom-right"] as const).map((p) => <option key={p} value={p}>{{ "top-left": el ? "Πάνω αριστερά" : "Top left", "top-right": el ? "Πάνω δεξιά" : "Top right", "bottom-left": el ? "Κάτω αριστερά" : "Bottom left", "bottom-right": el ? "Κάτω δεξιά" : "Bottom right" }[p]}</option>)}
            </select>}
          </div>
          <label style={field}>{el ? "Εξώφυλλο στο δευτερόλεπτο" : "Cover frame at second"}<input type="number" min={0} max={r1(mainDur)} step={0.1} value={r.cover.time} onChange={(e) => set({ cover: { time: Number(e.target.value) } })} /></label>
          <label><input type="checkbox" checked={Boolean(r.endCard)} onChange={(e) => set({ endCard: e.target.checked ? { text: state.brand.facts.website ? `Κρατήσεις: ${state.brand.facts.website.replace(/^https?:\/\//, "")}` : state.brand.name, seconds: 2.5 } : null })} /> {el ? "Τελική κάρτα με σύνδεσμο κρατήσεων" : "End card with booking link"}</label>
          {r.endCard && <div style={row}>
            <input aria-label={el ? "Κείμενο τελικής κάρτας" : "End card text"} value={r.endCard.text} maxLength={80} onChange={(e) => set({ endCard: { ...r.endCard!, text: e.target.value } })} />
            <select value={r.endCard.seconds} onChange={(e) => set({ endCard: { ...r.endCard!, seconds: Number(e.target.value) } })}>{[1.5, 2.5, 3.5, 5].map((s) => <option key={s} value={s}>{sec(s)}</option>)}</select>
          </div>}
        </article>

        <article style={card}>
          <h2>{el ? "Μουσική (με άδεια)" : "Music (licensed)"}</h2>
          <select value={r.music?.assetId ?? ""} onChange={(e) => set({ music: e.target.value ? { assetId: Number(e.target.value), volume: r.music?.volume ?? 0.6, startOffset: 0, fadeIn: 0.5, fadeOut: 1.5, duck: true } : null })}>
            <option value="">{el ? "Χωρίς μουσική" : "No music"}</option>
            {state.music.map((m) => <option key={m.id} value={m.id} disabled={!m.usable}>#{m.id} {m.title} · {m.source || "?"} {m.usable ? "" : el ? "(χωρίς επιβεβαιωμένη άδεια)" : "(licence not confirmed)"}</option>)}
          </select>
          {state.music.length === 0 && <small className="muted">{el ? "Ανεβάστε μουσική χωρίς πνευματικά δικαιώματα (π.χ. Pixabay Music) στο Υλικό, με τον σύνδεσμο της άδειας." : "Upload royalty-free music (e.g. Pixabay Music) in Assets, with the licence link."}</small>}
          {r.music && (() => { const m = asset(r.music.assetId); const mu = r.music; return <>
            {m?.media && <audio controls preload="none" src={m.media.fileUrl} style={{ width: "100%" }} />}
            {m?.media?.attributionRequired && <small>{el ? "Η άδεια απαιτεί αναφορά — μπαίνει αυτόματα στον έλεγχο της λεζάντας:" : "The licence requires attribution — checked in the caption:"} «{m.media.attributionText}»</small>}
            <label style={field}>{el ? "Ένταση" : "Volume"} {Math.round(mu.volume * 100)}%<input type="range" min={0} max={2} step={0.05} value={mu.volume} onChange={(e) => set({ music: { ...mu, volume: Number(e.target.value) } })} /></label>
            <div style={row}>
              <label style={field}>{el ? "Έναρξη από (s)" : "Start at (s)"}<input type="number" min={0} step={0.5} value={mu.startOffset} onChange={(e) => set({ music: { ...mu, startOffset: Number(e.target.value) } })} /></label>
              <label style={field}>{el ? "Fade in (s)" : "Fade in (s)"}<input type="number" min={0} max={10} step={0.5} value={mu.fadeIn} onChange={(e) => set({ music: { ...mu, fadeIn: Number(e.target.value) } })} /></label>
              <label style={field}>{el ? "Fade out (s)" : "Fade out (s)"}<input type="number" min={0} max={10} step={0.5} value={mu.fadeOut} onChange={(e) => set({ music: { ...mu, fadeOut: Number(e.target.value) } })} /></label>
            </div>
            <label><input type="checkbox" checked={mu.duck} onChange={(e) => set({ music: { ...mu, duck: e.target.checked } })} /> {el ? "Χαμήλωμα μουσικής όταν μιλά κάποιος" : "Lower the music under speech"}</label>
          </>; })()}
          <label><input type="checkbox" checked={r.loudnorm} onChange={(e) => set({ loudnorm: e.target.checked })} /> {el ? "Κανονικοποίηση έντασης (−14 LUFS)" : "Loudness normalisation (−14 LUFS)"}</label>
        </article>

        <article style={card}>
          <h2>{el ? "Κείμενα στην οθόνη" : "On-screen text"}</h2>
          {r.overlays.map((o, i) => (
            <fieldset key={i} style={card}>
              <input aria-label={el ? "Κείμενο" : "Text"} value={o.text} maxLength={120} onChange={(e) => setOverlay(i, { text: e.target.value })} />
              <div style={row}>
                <label style={field}>{el ? "Από" : "From"}<input type="number" min={0} step={0.1} value={o.start} onChange={(e) => setOverlay(i, { start: Number(e.target.value) })} style={{ width: 80 }} /></label>
                <label style={field}>{el ? "Έως" : "To"}<input type="number" min={0} step={0.1} value={o.end} onChange={(e) => setOverlay(i, { end: Number(e.target.value) })} style={{ width: 80 }} /></label>
                <select aria-label={el ? "Θέση" : "Position"} value={o.position} onChange={(e) => setOverlay(i, { position: e.target.value as Overlay["position"] })}><option value="top">{el ? "Πάνω" : "Top"}</option><option value="center">{el ? "Κέντρο" : "Center"}</option><option value="bottom">{el ? "Κάτω" : "Bottom"}</option></select>
                <select aria-label={el ? "Στυλ" : "Style"} value={o.style} onChange={(e) => setOverlay(i, { style: e.target.value as Overlay["style"] })}><option value="title">{el ? "Τίτλος" : "Title"}</option><option value="caption">{el ? "Λεζάντα" : "Caption"}</option><option value="label">{el ? "Ετικέτα" : "Label"}</option></select>
                <button type="button" className="secondaryButton" onClick={() => set({ overlays: r.overlays.filter((_, k) => k !== i) })}>✕</button>
              </div>
            </fieldset>
          ))}
          <div style={row}>
            {r.overlays.length < 8 && <button type="button" className="secondaryButton" onClick={() => set({ overlays: [...r.overlays, { text: "", start: 0, end: r1(Math.min(mainDur, 3)), position: "bottom", style: "caption" }] })}>{el ? "+ Κείμενο" : "+ Text"}</button>}
            <button type="button" className="secondaryButton" disabled={busy || !r.clips.length} onClick={() => void overlaysAi()}>{el ? "Προτάσεις κειμένων με AI" : "AI text suggestions"}</button>
          </div>
          {suggested.map((o, i) => (
            <div key={i} style={row}>
              <small>{o.truthOk ? "✓" : "⚠"} «{o.text}» ({sec(o.start)}–{sec(o.end)})</small>
              {o.truthOk
                ? <button type="button" className="secondaryButton" onClick={() => { set({ overlays: [...r.overlays, { text: o.text, start: o.start, end: o.end, position: o.position, style: o.style }] }); setSuggested(suggested.filter((_, k) => k !== i)); }}>{el ? "Προσθήκη" : "Add"}</button>
                : <small className="muted">{el ? "Δεν περνά τον έλεγχο αλήθειας" : "Fails the truth check"}: {o.problems.join(", ")}</small>}
            </div>
          ))}
        </article>

        <article style={card}>
          <h2>{el ? "Υπότιτλοι" : "Subtitles"}</h2>
          <div style={row}>
            <select aria-label={el ? "Τρόπος" : "Mode"} value={r.subtitles.mode} onChange={(e) => set({ subtitles: { ...r.subtitles, mode: e.target.value as Recipe["subtitles"]["mode"] } })}>
              <option value="off">{el ? "Χωρίς" : "Off"}</option><option value="burn">{el ? "Πάνω στην εικόνα" : "Burned in"}</option><option value="srt">{el ? "Αρχείο SRT" : "SRT file"}</option><option value="both">{el ? "Και τα δύο" : "Both"}</option>
            </select>
            <select aria-label={el ? "Στυλ" : "Style"} value={r.subtitles.style} onChange={(e) => set({ subtitles: { ...r.subtitles, style: e.target.value as Recipe["subtitles"]["style"] } })}>
              <option value="boxed">{el ? "Με φόντο" : "Boxed"}</option><option value="classic">{el ? "Κλασικό" : "Classic"}</option><option value="bold">{el ? "Έντονο" : "Bold"}</option>
            </select>
            <select aria-label={el ? "Γλώσσα" : "Language"} value={r.subtitles.language} onChange={(e) => set({ subtitles: { ...r.subtitles, language: e.target.value as Recipe["subtitles"]["language"] } })}>
              <option value="auto">{el ? "Αυτόματη" : "Auto"}</option><option value="el">Ελληνικά</option><option value="en">English</option>
            </select>
          </div>
          <div style={row}>
            <button type="button" className="secondaryButton" disabled={busy || !r.clips.length} onClick={() => void transcribe()}>{el ? "Αυτόματοι υπότιτλοι" : "Automatic subtitles"}</button>
            <button type="button" className="secondaryButton" onClick={() => set({ subtitles: { ...r.subtitles, segments: [...r.subtitles.segments, { start: r.subtitles.segments.at(-1)?.end ?? 0, end: r1(Math.min(mainDur, (r.subtitles.segments.at(-1)?.end ?? 0) + 2)), text: "" }] } })}>{el ? "+ Γραμμή" : "+ Line"}</button>
            {r.subtitles.segments.length > 0 && <button type="button" className="secondaryButton" disabled={busy} onClick={() => void srt()}>{el ? "Λήψη SRT" : "Download SRT"}</button>}
          </div>
          {subStatus && <small role="status">{subStatus}</small>}
          {r.subtitles.segments.length > 0 && (
            <div style={{ overflowX: "auto" }}>
              <table style={{ width: "100%" }}>
                <thead><tr><th>{el ? "Από" : "From"}</th><th>{el ? "Έως" : "To"}</th><th>{el ? "Κείμενο" : "Text"}</th><th /></tr></thead>
                <tbody>{r.subtitles.segments.map((g, i) => (
                  <tr key={i}>
                    <td><input type="number" min={0} step={0.1} value={g.start} onChange={(e) => setSeg(i, { start: Number(e.target.value) })} style={{ width: 70 }} aria-label={el ? "Από" : "From"} /></td>
                    <td><input type="number" min={0} step={0.1} value={g.end} onChange={(e) => setSeg(i, { end: Number(e.target.value) })} style={{ width: 70 }} aria-label={el ? "Έως" : "To"} /></td>
                    <td><input value={g.text} maxLength={200} onChange={(e) => setSeg(i, { text: e.target.value })} style={{ width: "100%", minWidth: 140 }} aria-label={el ? "Κείμενο" : "Text"} /></td>
                    <td><button type="button" className="secondaryButton" onClick={() => set({ subtitles: { ...r.subtitles, segments: r.subtitles.segments.filter((_, k) => k !== i) } })}>✕</button></td>
                  </tr>
                ))}</tbody>
              </table>
            </div>
          )}
        </article>

        <article style={card}>
          <h2>{el ? "Έλεγχοι πλατφόρμας" : "Platform checks"} · {preset.el}</h2>
          <ul style={{ margin: 0, paddingLeft: 18 }}>{checks.map((c, i) => <li key={i} style={{ color: c.ok ? undefined : "#b00020" }}>{c.ok ? "✓" : "✗"} {c.text}</li>)}</ul>
          {r.platform === "tiktok_video" && <small className="muted">{el ? "TikTok: δεν δημοσιεύεται αυτόματα — μετά την έγκριση κατεβάστε το βίντεο και ανεβάστε το από την εφαρμογή TikTok." : "TikTok: not published automatically — after approval download the video and upload it in the TikTok app."}</small>}
          <h3>{el ? "Προεπισκόπηση" : "Preview"}</h3>
          {lastPreview?.previewUrl
            ? <video key={lastPreview.id} controls playsInline src={lastPreview.previewUrl} style={{ width: "100%", maxHeight: 480, background: "#000", borderRadius: 8 }} />
            : <small className="muted">{el ? "Δεν υπάρχει ακόμη προεπισκόπηση της τρέχουσας έκδοσης." : "No preview of the current version yet."}</small>}
          {jobs.slice(0, 4).map((j) => (
            <div key={j.id} style={row}>
              <small>{j.kind === "preview" ? (el ? "Προεπισκόπηση" : "Preview") : (el ? "Τελική" : "Final")} #{j.id}: {JOB_STATUS_TEXT[j.status]?.[el ? 0 : 1] ?? j.status}{j.status === "running" ? ` ${j.progress}%` : ""}{j.recipeHash !== current?.hash ? (el ? " (παλαιότερη έκδοση)" : " (older version)") : ""}</small>
              {j.status === "running" && <progress max={100} value={j.progress} style={{ flex: 1, minWidth: 80 }} />}
              {j.error && <small style={{ color: "#b00020" }}>{j.error}</small>}
            </div>
          ))}
          {finalRender && <small>{el ? "Τελικό αρχείο" : "Final file"} #{finalRender.id} · <a href={`/api/pms/marketing/video-file/${finalRender.id}?download=1`}>{el ? "Λήψη (πακέτο TikTok / χειροκίνητα)" : "Download (TikTok / manual package)"}</a></small>}
        </article>

        <article style={card}>
          <h2>{el ? "Λεζάντα & έγκριση" : "Caption & approval"}</h2>
          <label style={field}>{el ? "Περιγραφή του βίντεο (για το AI)" : "Video description (for the AI)"}<textarea rows={3} maxLength={1500} value={description} onChange={(e) => setDescription(e.target.value)} placeholder={el ? "π.χ. Ηλιοβασίλεμα από τη βεράντα του δωματίου θέα θάλασσα" : "e.g. Sunset from the sea-view room terrace"} /></label>
          <div style={row}>
            <button type="button" className="secondaryButton" disabled={busy} onClick={() => void save()}>{el ? "Αποθήκευση" : "Save"}</button>
            <button type="button" className="secondaryButton" disabled={busy || !r.clips.length} onClick={() => void preview()}>{el ? "Προεπισκόπηση" : "Preview"}</button>
            <button type="button" className="secondaryButton" disabled={busy || !r.clips.length} onClick={() => void captions()}>{el ? "Δημιουργία λεζάντας με AI" : "Create caption with AI"}</button>
            <button type="button" className="primaryAction" disabled={busy || !r.clips.length} onClick={() => void submit()}>{el ? "Υποβολή για έγκριση" : "Submit for approval"}</button>
          </div>
          <small className="muted">{el
            ? "Η λεζάντα ελέγχεται με τα στοιχεία του ξενοδοχείου. Η «Υποβολή» φτιάχνει το τελικό βίντεο και το στέλνει στον ιδιοκτήτη για έγκριση· αλλαγή μετά την έγκριση χρειάζεται νέα έγκριση."
            : "The caption is checked against the hotel's facts. «Submit» renders the final video and sends it to the owner for approval; any change after approval needs a new approval."}</small>
          {itemId && <small><a href="/pms/marketing/studio">{el ? `Περιεχόμενο #${itemId} στο Content Studio` : `Content item #${itemId} in Content Studio`}</a></small>}
        </article>
      </div>
    </>
  );
}

/** One clip: the source player and the trim handles (in / out sliders, «set from the player»). */
function ClipEditor({ el, clip, source, onChange, onRemove, onUp }: { el: boolean; clip: Recipe["clips"][number]; source: AssetPick | null; onChange: (p: Partial<Recipe["clips"][number]>) => void; onRemove: () => void; onUp: (() => void) | null }) {
  const ref = useRef<HTMLVideoElement>(null);
  const dur = source?.media?.durationSec ?? Math.max(clip.out, 1);
  const left = (clip.in / dur) * 100, width = ((clip.out - clip.in) / dur) * 100;
  const now = () => r1(ref.current?.currentTime ?? 0);
  return (
    <fieldset style={card}>
      <legend>#{clip.assetId} {source?.title ?? ""} {source && !source.usable ? (el ? "· χωρίς επιβεβαιωμένα δικαιώματα" : "· rights not confirmed") : ""}</legend>
      {source?.media && <video ref={ref} controls playsInline preload="metadata" poster={source.media.posterUrl ?? undefined} src={source.media.fileUrl} style={{ width: "100%", maxHeight: 260, background: "#000", borderRadius: 8 }} />}
      <div aria-hidden style={{ position: "relative", height: 10, background: "#ddd", borderRadius: 5 }}>
        <div style={{ position: "absolute", left: `${left}%`, width: `${width}%`, top: 0, bottom: 0, background: "#1a73e8", borderRadius: 5 }} />
      </div>
      <label style={field}>{el ? "Αρχή" : "In"} {sec(clip.in)}<input type="range" min={0} max={dur} step={0.1} value={clip.in} onChange={(e) => onChange({ in: Math.min(Number(e.target.value), clip.out - 0.5) })} /></label>
      <label style={field}>{el ? "Τέλος" : "Out"} {sec(clip.out)}<input type="range" min={0} max={dur} step={0.1} value={clip.out} onChange={(e) => onChange({ out: Math.max(Number(e.target.value), clip.in + 0.5) })} /></label>
      <div style={row}>
        <button type="button" className="secondaryButton" onClick={() => onChange({ in: Math.min(now(), clip.out - 0.5) })}>{el ? "Αρχή εδώ" : "In here"}</button>
        <button type="button" className="secondaryButton" onClick={() => onChange({ out: Math.max(now(), clip.in + 0.5) })}>{el ? "Τέλος εδώ" : "Out here"}</button>
        {onUp && <button type="button" className="secondaryButton" onClick={onUp}>↑</button>}
        <button type="button" className="secondaryButton" onClick={onRemove}>{el ? "Αφαίρεση" : "Remove"}</button>
      </div>
    </fieldset>
  );
}
