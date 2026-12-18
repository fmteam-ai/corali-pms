"use client";
// Owner 13/12/2026 («πολύ μπερδεμένα, φτιάξ' τα πολύ πιο απλά»): the TOP of PMS → Corali TV for every employee — one
// card per room with ONE plain status sentence and at most one recommended action, the everyday controls (each one says
// in plain words why it cannot be used), plain feedback after every press, the check-out cleaning in one line, the
// guided «Έλεγχος τηλεόρασης» (screen off / on) and, for the owner only, the emergency unlock. Everything technical is
// in the collapsed technician section below. Same server routes and gates as before — nothing is decided here.
// Owner 13/12/2026 («δεν βλέπω ρύθμιση για ελάχιστη και μέγιστη ένταση»): an «Ένταση» button per room (sound-policy
// permission) with three plain settings — start volume at arrival, minimum, maximum — and «Εφαρμογή σε όλα τα δωμάτια».
// Owner 13/12/2026 («αν προστεθούν 20 δωμάτια πώς θα είναι;»): a compact list for 20–60 rooms — a summary line, the
// filter «Όλα» / «Χρειάζονται προσοχή», a room search, one short row per room (two quick buttons) that opens the full
// controls below it (one at a time), and the bulk actions for all rooms (each with a confirm, the same server gates).
import { useCallback, useEffect, useState } from "react";
import { privacyJobVerdict } from "../../../scripts/tv-privacy-verdict-core.mjs";
import { cleanupGuide, type CleanupGuide, type GuideDevice, actionError, bulkResult, controlReason, languageButtons, tvLanguageNow, defaultFilter, feedback, filterRows, needsCheck, isOnline, orderVolumes, plainError, quickLockDone, privacyLine, roomRow, roomStatus, SCREEN_CAPS, SCREEN_METHOD_REASON, screenByApp, sortRows, summaryLine, volumeAsk, volumeDraft, volumeLine, type ControlKey, type RowFilter, type SCommand, type SDevice, type SJob, type SScreen, type VolumeHint, type VolumeSettings } from "./room-status";
import { CheckWizard, StepUp } from "./tv-check-wizard";

const RERUN_OK = "Ο αυτόματος έλεγχος ξεκίνησε. Στο τέλος η τηλεόραση κλειδώνει πάντα.";
type Pending = { cmds: string[]; after: number; error?: string };
type PrivacyRoom = { room_id: number; enabled: boolean; executor?: string; accounts?: { tag: string; cls: string }[] };
type Profile = { label: string; limits?: { volume?: VolumeHint } };
type PanelKind = "wizard" | "confirm" | "emergency" | "rerun" | "volume" | null;

export function SimpleRoomCards({ canSound, canScreen, canLock, canAdmin, canReview, isOwner, canPolicy = false }: { canSound: boolean; canScreen: boolean; canLock: boolean; canAdmin: boolean; canReview: boolean; isOwner: boolean; canPolicy?: boolean }) {
  const [screens, setScreens] = useState<SScreen[]>([]);
  const [history, setHistory] = useState<Record<number, SCommand[]>>({});
  const [relocks, setRelocks] = useState<Record<number, number>>({});
  const [devices, setDevices] = useState<SDevice[]>([]);
  const [jobs, setJobs] = useState<SJob[]>([]);
  const [privacyRooms, setPrivacyRooms] = useState<PrivacyRoom[] | null>(null);
  const [pending, setPending] = useState<Record<number, Pending>>({});
  const [busy, setBusy] = useState<number | null>(null);
  const [note, setNote] = useState<Record<number, { tone: string; text: string }>>({});
  const [panel, setPanel] = useState<Record<number, PanelKind>>({});
  const [policies, setPolicies] = useState<Record<number, VolumeSettings>>({});
  const [preset, setPreset] = useState<Partial<VolumeSettings> | null>(null);
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [expanded, setExpanded] = useState<number | null>(null);
  const [filter, setFilter] = useState<RowFilter | null>(null);   // null: «Χρειάζονται προσοχή» if any, else «Όλα»
  const [query, setQuery] = useState("");
  const [bulkVol, setBulkVol] = useState(15);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkNote, setBulkNote] = useState<{ tone: string; text: string } | null>(null);
  const [now, setNow] = useState(0);
  const [loaded, setLoaded] = useState(false);

  const load = useCallback(async () => {
    try {
      const [s, d, p] = await Promise.all([
        fetch("/api/pms/tv/sound", { cache: "no-store" }).then((r) => r.json()),
        fetch("/api/pms/tv-devices", { cache: "no-store" }).then((r) => r.json()).catch(() => ({})),
        fetch("/api/pms/tv-privacy", { cache: "no-store" }).then((r) => r.json()).catch(() => ({})),
      ]);
      if (s.ok) { setScreens(s.screens ?? []); setHistory(s.history ?? {}); setRelocks(s.relocks ?? {}); setPolicies(s.policies ?? {}); setPreset(s.preset ?? null); }
      if (d.ok) { setDevices((d.devices ?? []).filter((x: SDevice & { status: string }) => x.status === "ACTIVE")); setProfiles(d.profiles ?? []); }
      if (p.ok) { setJobs(p.jobs ?? []); setPrivacyRooms(p.rooms ?? []); }
      setLoaded(true);
    } catch { /* next tick */ }
  }, []);
  useEffect(() => { queueMicrotask(() => void load()); const id = window.setInterval(() => void load(), 5000); return () => window.clearInterval(id); }, [load]);
  // the clock for «σε συνδεση» and the re-lock countdown
  useEffect(() => { queueMicrotask(() => setNow(Date.now())); const id = window.setInterval(() => setNow(Date.now()), 1000); return () => window.clearInterval(id); }, []);

  const post = async (url: string, body: unknown) => {
    try { return await (await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json().catch(() => ({})); } catch { return { ok: false, error: "NETWORK" }; }
  };
  /** A main control: send it, then follow THAT command's own result in the room's history (no clock comparison). */
  async function command(roomId: number, cmds: string[], url: string, body: unknown) {
    setBusy(roomId); setNote((n) => ({ ...n, [roomId]: { tone: "", text: "" } }));
    const after = Math.max(0, ...(history[roomId] ?? []).map((h) => h.id ?? 0));
    const r = await post(url, body);
    const err = r.ok === false ? String(r.error ?? "") : r.results?.[roomId]?.error ? String(r.results[roomId].error) : "";
    setPending((p) => ({ ...p, [roomId]: { cmds, after, error: err || undefined } }));
    setBusy(null);
    void load();
    return err;
  }
  async function unlock(s: SScreen) {
    const err = await command(s.room_id, ["MENU_UNLOCK"], "/api/pms/tv/sound", { action: "menu_lock", roomIds: [s.room_id], lock: false, confirm: true });
    if (err !== "ROOM_OCCUPIED") return;
    const reason = window.prompt(`Υπάρχει επισκέπτης στο ${s.room_code}. Ξεκλείδωμα για συντήρηση (καταγράφεται, κλειδώνει ξανά μόνο του) — γράψτε την αιτία:`);
    if (reason && reason.trim()) await command(s.room_id, ["MENU_UNLOCK"], "/api/pms/tv/sound", { action: "menu_lock", roomIds: [s.room_id], lock: false, confirm: true, maintenance: true, reason: reason.trim() });
  }
  /** an action of the status line / a panel (not a TV command): plain result under the card */
  async function act(roomId: number, url: string, body: unknown, okText: string) {
    setBusy(roomId);
    const r = await post(url, body);
    setBusy(null);
    setNote((n) => ({ ...n, [roomId]: r.ok ? { tone: "ok", text: okText } : { tone: "bad", text: `✗ ${actionError(String(r.error ?? ""))}` } }));
    void load();
    return r;
  }

  const visible = screens.filter((s) => s.active === 1 && (s.app_version !== null || devices.some((d) => d.room === s.room_code)));
  const allRooms = screens.filter((s) => s.active === 1).map((s) => s.room_id);
  const info = new Map(visible.map((s) => {
    const d = devices.find((x) => x.room === s.room_code) ?? null;
    const online = isOnline(s, now);
    const st = roomStatus({ s, d, now, isOwner, canAdmin, canLock, canPolicy, relockAt: relocks[s.room_id] ?? null });
    return [s.room_id, { s, d, online, st, row: roomRow(s, st, online) }];
  }));
  const rows = sortRows([...info.values()].map((x) => x.row));
  const shownFilter = filter ?? defaultFilter(rows);
  const shown = filterRows(rows, shownFilter, query, expanded);
  const codeOf = (id: number) => screens.find((x) => x.room_id === id)?.room_code ?? String(id);
  /** «Για όλα τα δωμάτια»: one confirm, the existing multi-room routes and their gates; a plain line with the result. */
  // screen off: only the rooms run by the app (the server refuses the others: NOT_ANDROID_AGENT)
  const offRooms = visible.filter(screenByApp).map((x) => x.room_id);
  async function bulk(kind: "lock" | "volume" | "off") {
    const ids = kind === "off" ? offRooms : visible.map((x) => x.room_id);
    const ask = kind === "lock" ? `Κλείδωμα ρυθμίσεων σε όλες τις τηλεοράσεις (${ids.length});`
      : kind === "volume" ? volumeAsk(bulkVol, ids, policies)
      : `Σβήσιμο οθόνης σε όλα τα άδεια δωμάτια;\n\nΤα δωμάτια με επισκέπτη δεν αλλάζουν.${offRooms.length < visible.length ? `\n${visible.length - offRooms.length} δωμάτια δεν αλλάζουν: ${SCREEN_METHOD_REASON}.` : ""}`;
    if (!ids.length || !window.confirm(ask)) return;
    setBulkBusy(true); setBulkNote(null);
    const r = kind === "lock" ? await post("/api/pms/tv/sound", { action: "menu_lock", roomIds: ids, lock: true, confirm: true })
      : kind === "volume" ? await post("/api/pms/tv/sound", { action: "command", roomIds: ids, command: "SET_VOLUME", value: bulkVol, emptyOnly: true })
      : await post("/api/pms/tv", { action: "screenOffEmpty", roomIds: ids, confirm: true });
    setBulkBusy(false);
    setBulkNote(r.ok ? bulkResult(r.results, codeOf, kind === "volume" ? bulkVol : null) : { tone: "bad", text: `✗ ${actionError(String(r.error ?? ""))}` });
    void load();
  }
  if (!loaded) return <p className="muted">Φόρτωση…</p>;
  return (
    <section className="tvsRooms" aria-label="Τηλεοράσεις δωματίων">
      {visible.length === 0 && <p className="muted">Δεν υπάρχει ακόμη τηλεόραση με την εφαρμογή Corali TV. Η εγκατάσταση γίνεται από τον τεχνικό (κάτω, «Για τεχνικό»).</p>}
      {visible.length > 0 && (
        <div className="tvsTop">
          <p className="tvsSummary" role="status">{summaryLine(rows)}</p>
          <div className="tvsTopTools">
            <div className="tvsFilter" role="group" aria-label="Ποια δωμάτια">
              <button type="button" className={`tvsBtn small${shownFilter === "all" ? " primary" : ""}`} aria-pressed={shownFilter === "all"} onClick={() => setFilter("all")}>Όλα</button>
              <button type="button" className={`tvsBtn small${shownFilter === "attention" ? " primary" : ""}`} aria-pressed={shownFilter === "attention"} onClick={() => setFilter("attention")}>Χρειάζονται προσοχή</button>
            </div>
            <input type="search" className="tvsSearch" inputMode="search" placeholder="Αναζήτηση δωματίου" aria-label="Αναζήτηση δωματίου" value={query} onChange={(e) => setQuery(e.target.value)} />
          </div>
          {visible.length > 1 && (canLock || canSound || canScreen) && (
            <div className="tvsBulk" role="group" aria-label="Για όλα τα δωμάτια">
              <span className="tvsLabel">Για όλα τα δωμάτια</span>
              {canLock && <button type="button" className="tvsBtn small" disabled={bulkBusy} onClick={() => void bulk("lock")}>🔒 Κλείδωμα όλων</button>}
              {canSound && (
                <span className="tvsBulkVol">
                  <button type="button" className="tvsBtn small" disabled={bulkBusy} onClick={() => void bulk("volume")}>🔊 Ένταση όλων σε {bulkVol}% (άδεια δωμάτια)</button>
                  <input type="number" min={0} max={100} step={1} aria-label="Ένταση για όλα σε %" value={bulkVol} disabled={bulkBusy} onChange={(e) => setBulkVol(Math.min(100, Math.max(0, Math.round(Number(e.target.value) || 0))))} />
                </span>
              )}
              {canScreen && <button type="button" className="tvsBtn small" disabled={bulkBusy || offRooms.length === 0} title={offRooms.length === 0 ? `Καμία τηλεόραση: ${SCREEN_METHOD_REASON}` : undefined} onClick={() => void bulk("off")}>🌙 Σβήσιμο οθόνης όλων τα άδεια δωμάτια</button>}
            </div>
          )}
          {bulkNote && <p className={`tvsFeedback ${bulkNote.tone}`} role="status">{bulkNote.text}</p>}
        </div>
      )}
      <div className="tvsList">
      {visible.length > 0 && shown.length === 0 && <p className="tvsMuted">{query.trim() ? "Δεν βρέθηκε δωμάτιο με αυτόν τον αριθμό." : "Κανένα δωμάτιο δεν χρειάζεται προσοχή. ✓"}</p>}
      {shown.map((row) => {
        const { s, d, online, st } = info.get(row.room_id)!;
        const isOpen = expanded === s.room_id;
        const isBusy = busy === s.room_id;
        const p = pending[s.room_id];
        const mine = p ? (history[s.room_id] ?? []).find((h) => (h.id ?? 0) > p.after && p.cmds.includes(h.command)) : null;
        const fb = p?.error ? { tone: "bad", text: `✗ Δεν έγινε: ${plainError(p.error)}` } : p ? feedback(mine) ?? { tone: "wait", text: "⏳ Περιμένει την τηλεόραση…" } : null;
        const n = note[s.room_id];
        const open = panel[s.room_id] ?? null;
        const setOpen = (v: PanelKind) => setPanel((x) => ({ ...x, [s.room_id]: v }));
        const ctl = (key: ControlKey, label: string, permitted: boolean, onClick: () => void, kind = "") => {
          const why = controlReason({ key, s, d, now, permitted, canRerun: canLock, canPolicy });
          return (
            <div className="tvsCtl" key={key}>
              <button type="button" className={`tvsBtn ${kind}`} disabled={isBusy || why !== null} onClick={onClick}>{label}</button>
              {why && <small className="tvsWhy">{why}</small>}
            </div>
          );
        };
        const privacyRoom = privacyRooms?.find((r) => r.room_id === s.room_id);
        const lastJob = jobs.find((j) => j.room_id === s.room_id);
        const verdict = lastJob ? privacyJobVerdict({ status: lastJob.status, checks: lastJob.checks, readyAt: lastJob.ready_at_ms, staffCheckedAt: lastJob.staff_checked_at_ms }) : null;
        const pl = privacyRooms ? privacyLine({ d, enabled: Boolean(privacyRoom?.enabled), verdict, canReview }) : null;
        const guide = cleanupGuide({ d: d as GuideDevice | null, room: privacyRoom ?? null, job: lastJob ?? null, now, isOwner });
        const screenCaps = SCREEN_CAPS.filter((c) => needsCheck(d, c));
        const doAction = () => {
          if (!st.action) return;
          switch (st.action.kind) {
            case "refresh": void load(); break;
            case "lock": void command(s.room_id, ["MENU_LOCK"], "/api/pms/tv/sound", { action: "menu_lock", roomIds: [s.room_id], lock: true, confirm: true }); break;
            case "lock_now": void command(s.room_id, ["MENU_LOCK"], "/api/pms/tv/sound", { action: "emergency_lock", roomId: s.room_id }); break;
            case "wizard": setOpen("wizard"); break;
            case "confirm_selfcheck": setOpen("confirm"); break;
            // a run that unlocks the TV asks for password + 2FA (the server says so: STEP_UP_REQUIRED)
            case "selfcheck": if (d) void act(s.room_id, "/api/pms/tv-devices", { action: "selfcheck_rerun", deviceId: d.deviceId }, RERUN_OK).then((r) => { if (r.error === "STEP_UP_REQUIRED") { setNote((x) => ({ ...x, [s.room_id]: { tone: "", text: "" } })); setOpen("rerun"); } }); break;
            case "ack_firmware": if (d) void act(s.room_id, "/api/pms/tv-devices", { action: "ack_firmware", deviceId: d.deviceId }, "✓ Καταγράφηκε."); break;
          }
        };
        const langNow = tvLanguageNow(s, history[s.room_id], now);
        const quick = (key: ControlKey, icon: string, label: string, permitted: boolean, onClick: () => void, off = false) => {
          const why = off ? "ήδη κλειδωμένη" : controlReason({ key, s, d, now, permitted, canRerun: canLock, canPolicy });
          return <button type="button" className="tvsBtn tvsIcon" aria-label={label} title={why ? `${label}: ${why}` : label} disabled={isBusy || why !== null} onClick={onClick}>{icon}</button>;
        };
        return (
          <div key={s.room_id} className={`tvsItem ${row.tone}${isOpen ? " open" : ""}`}>
            <div className="tvsRowLine">
              <button type="button" className="tvsRowMain" aria-expanded={isOpen} onClick={() => setExpanded(isOpen ? null : s.room_id)}>
                <span className={`tvsDot ${row.tone}`} aria-hidden="true" />
                <span className="tvsRowRoom">{s.room_code}</span>
                <span className={`tvsRowStatus ${row.tone}`}>{row.short}</span>
                {online && <span className="tvsRowFacts">{s.screen_interactive === 1 ? "αναμμένη" : "σβηστή"}{s.volume_percent !== null ? ` · ${s.volume_muted ? "σίγαση" : `${s.volume_percent}%`}` : ""}{s.menu_lock_state === "LOCKED" ? " · 🔒" : s.menu_lock_state === "UNLOCKED" ? " · 🔓" : ""}</span>}
                {langNow && <span className={`tvsRowLang ${langNow.source}`} title="Η γλώσσα της τηλεόρασης">🌐 {langNow.text}</span>}
              </button>
              <div className="tvsQuick">
                {s.screen_interactive === 1
                  ? quick("off", "🌙", "Σβήσιμο οθόνης", canScreen, () => void command(s.room_id, ["SCREEN_OFF"], "/api/pms/tv", { action: "screenCommand", roomId: s.room_id, command: "SCREEN_OFF" }))
                  : quick("on", "🔆", "Άναμμα οθόνης", canScreen, () => void command(s.room_id, ["SCREEN_ON"], "/api/pms/tv", { action: "screenCommand", roomId: s.room_id, command: "SCREEN_ON" }))}
                {quick("lock", "🔒", "Κλείδωμα ρυθμίσεων", canLock, () => void command(s.room_id, ["MENU_LOCK"], "/api/pms/tv/sound", { action: "menu_lock", roomIds: [s.room_id], lock: true, confirm: true }), quickLockDone(s, st))}
              </div>
            </div>
            {guide && <GuidePanel key={`${guide.step}:${"tag" in guide ? guide.tag : ""}`} guide={guide} roomId={s.room_id} roomCode={s.room_code} busy={isBusy} act={act} />}
            {fb && <p className={`tvsFeedback ${fb.tone}`} role="status">{fb.text}</p>}
            {n?.text && <p className={`tvsFeedback ${n.tone}`} role="status">{n.text}</p>}
            {isOpen && (
          <article className={`tvsCard ${st.tone}`}>
            <header className="tvsHead">
              <span className="tvsRoom">{s.room_code}</span>
              <span className={`tvsStatus ${st.tone}`}>{st.text}</span>
            </header>
            {st.hint && <p className="tvsHint">{st.hint}</p>}
            {st.action && <button type="button" className="tvsBtn primary tvsMain" disabled={isBusy} onClick={doAction}>{st.action.label}</button>}
            {d?.firmwareChange && st.action?.kind !== "ack_firmware" && (
              <p className="tvsNotice">Η τηλεόραση έκανε μόνη της ενημέρωση. Μέχρι να ελεγχθεί, κάποια κουμπιά είναι κλειστά.
                {canAdmin && <> <button type="button" className="tvsBtn small" disabled={isBusy} onClick={() => void act(s.room_id, "/api/pms/tv-devices", { action: "ack_firmware", deviceId: d.deviceId }, "✓ Καταγράφηκε. Μετά πατήστε «Έλεγχος τηλεόρασης» αν ζητείται.")}>Ελέγχθηκε</button></>}</p>
            )}
            {open === "wizard" && d && <CheckWizard roomId={s.room_id} roomCode={s.room_code} deviceId={d.deviceId} caps={screenCaps.length ? screenCaps : SCREEN_CAPS} screenOn={s.screen_interactive === 1} screenByApp={screenByApp(s)} onClose={() => { setOpen(null); void load(); }} />}
            {open === "confirm" && d && (
              <div className="tvsPanel">
                <p>Ο αυτόματος έλεγχος πέτυχε για: {(d.selfCheck?.passed ?? []).map((c) => ({ volume_control: "ένταση", language: "γλώσσα", settings_lock: "κλείδωμα ρυθμίσεων" } as Record<string, string>)[c] ?? c).join(", ")}. Επιβεβαιώστε με τον κωδικό σας για να ανοίξουν τα κουμπιά.</p>
                <StepUp busy={isBusy} label="Επιβεβαίωση" onCancel={() => setOpen(null)} onGo={async (stepUp) => {
                  const r = await act(s.room_id, "/api/pms/tv-profiles", { action: "confirm_selfcheck", deviceId: d.deviceId, stepUp }, "");
                  if (r.ok) {
                    // re-review 13/12/2026: a partly refused confirmation names what was refused and why (warning tone)
                    const res = (r.results ?? []) as { capability: string; ok: boolean; error?: string }[];
                    const bad = res.filter((x) => !x.ok);
                    const okN = res.length - bad.length;
                    const names: Record<string, string> = { volume_control: "ένταση", language: "γλώσσα", settings_lock: "κλείδωμα ρυθμίσεων" };
                    const text = bad.length
                      ? `⚠ Επιβεβαιώθηκαν ${okN} από τις ${res.length} λειτουργίες. Δεν επιβεβαιώθηκε: ${bad.map((x) => `${names[x.capability] ?? x.capability} (${actionError(String(x.error ?? ""))})`).join(", ")}.`
                      : `✓ Επιβεβαιώθηκε: ${okN} από ${res.length} λειτουργίες εντάξει.`;
                    setNote((x) => ({ ...x, [s.room_id]: { tone: bad.length ? "bad" : "ok", text } })); setOpen(null); }
                }} />
              </div>
            )}

            {open === "rerun" && d && (
              <div className="tvsPanel">
                <p>Ο έλεγχος θα ξεκλειδώσει για λίγο τις ρυθμίσεις της τηλεόρασης και θα τις κλειδώσει ξανά. Επιβεβαιώστε με τον κωδικό σας.</p>
                <StepUp busy={isBusy} label="Ξανά έλεγχος" onCancel={() => setOpen(null)} onGo={async (stepUp) => {
                  const r = await act(s.room_id, "/api/pms/tv-devices", { action: "selfcheck_rerun", deviceId: d.deviceId, stepUp }, RERUN_OK);
                  if (r.ok) setOpen(null);
                }} />
              </div>
            )}

            <div className="tvsControls">
              <div className="tvsGroup"><span className="tvsLabel">Οθόνη {online ? (s.screen_interactive === 1 ? "· αναμμένη" : "· σβηστή") : ""}</span>
                {ctl("on", "🔆 Άναμμα", canScreen, () => void command(s.room_id, ["SCREEN_ON"], "/api/pms/tv", { action: "screenCommand", roomId: s.room_id, command: "SCREEN_ON" }), "primary")}
                {ctl("off", "🌙 Σβήσιμο", canScreen, () => void command(s.room_id, ["SCREEN_OFF"], "/api/pms/tv", { action: "screenCommand", roomId: s.room_id, command: "SCREEN_OFF" }))}
              </div>
              <div className="tvsGroup"><span className="tvsLabel">Ένταση {s.volume_percent === null ? "" : `· ${s.volume_percent}%${s.volume_muted ? " (σίγαση)" : ""}`}</span>
                {/* near a limit the server sends «ένταση = ελάχιστη / μέγιστη» (SET_VOLUME) instead of a step past it */}
                {ctl("volDown", "− Ένταση", canSound, () => void command(s.room_id, ["VOLUME_DOWN", "SET_VOLUME"], "/api/pms/tv/sound", { action: "command", roomIds: [s.room_id], command: "VOLUME_DOWN" }))}
                {ctl("volUp", "+ Ένταση", canSound, () => void command(s.room_id, ["VOLUME_UP", "SET_VOLUME"], "/api/pms/tv/sound", { action: "command", roomIds: [s.room_id], command: "VOLUME_UP" }))}
                {ctl("mute", s.volume_muted ? "🔊 Ήχος" : "🔇 Σίγαση", canSound, () => void command(s.room_id, [s.volume_muted ? "UNMUTE" : "MUTE"], "/api/pms/tv/sound", { action: "command", roomIds: [s.room_id], command: s.volume_muted ? "UNMUTE" : "MUTE" }))}
                {canPolicy && <div className="tvsCtl"><button type="button" className="tvsBtn" disabled={isBusy} aria-expanded={open === "volume"} onClick={() => setOpen(open === "volume" ? null : "volume")}>⚙ Ένταση</button></div>}
                <small className="tvsVolLine">{volumeLine(policies[s.room_id])}</small>
              </div>
              {open === "volume" && canPolicy && (
                <VolumePanel roomCode={s.room_code} busy={isBusy} roomCount={allRooms.length}
                  hint={profiles.find((x) => x.label === d?.profile)?.limits?.volume ?? null}
                  start={volumeDraft(policies[s.room_id], preset, profiles.find((x) => x.label === d?.profile)?.limits?.volume ?? null)}
                  onCancel={() => setOpen(null)}
                  onSave={async (v, all) => {
                    const r = await act(s.room_id, "/api/pms/tv/sound", { action: "policy", roomIds: all ? allRooms : [s.room_id], policy: v },
                      all ? "✓ Αποθηκεύτηκε για όλα τα δωμάτια. Οι τηλεοράσεις το παίρνουν σε λίγα δευτερόλεπτα." : "✓ Αποθηκεύτηκε. Η τηλεόραση το παίρνει σε λίγα δευτερόλεπτα.");
                    if (r.ok) { setOpen(null); if (r.policies) setPolicies(r.policies); }
                  }} />
              )}
              <div className="tvsGroup"><span className="tvsLabel">Ρυθμίσεις {s.menu_lock_state === "LOCKED" ? "· κλειδωμένες" : s.menu_lock_state === "UNLOCKED" ? "· ξεκλείδωτες" : ""}</span>
                {ctl("lock", "🔒 Κλείδωμα", canLock, () => void command(s.room_id, ["MENU_LOCK"], "/api/pms/tv/sound", { action: "menu_lock", roomIds: [s.room_id], lock: true, confirm: true }), "primary")}
                {ctl("unlock", "🔓 Ξεκλείδωμα", canLock, () => void unlock(s))}
              </div>
              {d && d.caps.some((c) => c.name === "language") && <div className="tvsGroup"><span className="tvsLabel">Γλώσσα</span>
                {/* owner 15/12/2026: the six PMS languages on Corali TV ≥ 1.31 (Ελληνικά / English before) */}
                {languageButtons(s.app_version).map((b) => ctl(b.lang, b.label, canSound, () => void command(s.room_id, ["SET_LANGUAGE"], "/api/pms/tv/sound", { action: "language", roomId: s.room_id, lang: b.lang })))}
              </div>}
            </div>
            {/* review: with the guide shown, its sentence replaces the line — the manual «Ελέγχθηκε» always stays */}
            {pl && guide && pl.review && lastJob && <div className="tvsPrivacy muted"><span>Ελέγξατε την τηλεόραση με το χέρι (μόνο ο λογαριασμός του ξενοδοχείου, χωρίς λογαριασμούς σε YouTube / Netflix);</span>
              <button type="button" className="tvsBtn small" disabled={isBusy} onClick={() => void act(s.room_id, "/api/pms/tv-privacy", { action: "review", jobId: lastJob.id }, "✓ Καταγράφηκε ο έλεγχος.")}>Ελέγχθηκε</button></div>}
            {pl && !guide && <div className={`tvsPrivacy ${pl.tone}`}><span>{pl.text}</span>
              {pl.review && lastJob && <button type="button" className="tvsBtn small" disabled={isBusy} onClick={() => void act(s.room_id, "/api/pms/tv-privacy", { action: "review", jobId: lastJob.id }, "✓ Καταγράφηκε ο έλεγχος.")}>Ελέγχθηκε</button>}</div>}

            {/* owner 13/12/2026: the emergency unlock — owner only, a small link, never a main button */}
            {isOwner && d && (open === "emergency"
              ? <EmergencyPanel roomCode={s.room_code} busy={isBusy} onCancel={() => setOpen(null)} onGo={async (body) => {
                  setBusy(s.room_id);
                  const r = await post("/api/pms/tv/sound", { action: "emergency_unlock", roomId: s.room_id, ...body });
                  setBusy(null);
                  if (r.ok) { setOpen(null); setNote((x) => ({ ...x, [s.room_id]: { tone: "ok", text: "🔓 Στάλθηκε το ξεκλείδωμα. Κλειδώνει αυτόματα σε 15 λεπτά." } })); void load(); return null; }
                  return String(r.error ?? "");
                }} />
              : <button type="button" className="tvsLink tvsEmergencyLink" onClick={() => setOpen("emergency")}>Έκτακτη ανάγκη</button>)}
          </article>
            )}
          </div>
        );
      })}
      </div>
    </section>
  );
}

/**
 * «⚙ Ένταση»: three plain settings (0–100 %) + «Να ισχύουν τα όρια» (ONE switch for the minimum and the maximum, as
 * the server applies them); the three always stay in order. Without limits the minimum / maximum are not edited.
 */
function VolumePanel({ roomCode, busy, start, hint, roomCount, onSave, onCancel }: { roomCode: string; busy: boolean; start: VolumeSettings & { defaultVolume: number; minVolume: number; maxVolume: number }; hint: VolumeHint | null; roomCount: number; onCancel: () => void; onSave: (v: VolumeSettings, all: boolean) => Promise<void> }) {
  const [v, setV] = useState(start);
  const set = (k: "defaultVolume" | "minVolume" | "maxVolume", n: number) => setV((x) => ({ ...x, ...orderVolumes({ ...x, [k]: n }, k) }));
  const row = (k: "defaultVolume" | "minVolume" | "maxVolume", label: string, help: string) => {
    const off = busy || (k !== "defaultVolume" && !v.enforceMax);
    return (
      <div className="tvsVolRow">
        <label htmlFor={`vol-${roomCode}-${k}`}><b>{label}</b> <small className="tvsMuted">{k !== "defaultVolume" && !v.enforceMax ? "χωρίς όρια" : help}</small></label>
        <div className="tvsVolCtl">
          <button type="button" className="tvsBtn small" aria-label={`${label} −`} disabled={off || v[k] <= 0} onClick={() => set(k, v[k] - 1)}>−</button>
          <input id={`vol-${roomCode}-${k}`} type="range" min={0} max={100} step={1} value={v[k]} disabled={off} onChange={(e) => set(k, Number(e.target.value))} />
          <button type="button" className="tvsBtn small" aria-label={`${label} +`} disabled={off || v[k] >= 100} onClick={() => set(k, v[k] + 1)}>+</button>
          <output className="tvsVolValue" htmlFor={`vol-${roomCode}-${k}`}>{k !== "defaultVolume" && !v.enforceMax ? "—" : `${v[k]}%`}</output>
        </div>
      </div>
    );
  };
  const out: VolumeSettings = { defaultVolume: v.defaultVolume, minVolume: v.minVolume, maxVolume: v.maxVolume, enforceMax: v.enforceMax };
  return (
    <div className="tvsPanel tvsVolPanel">
      <p><b>Ένταση · {roomCode}</b></p>
      {row("defaultVolume", "Αρχική ένταση", "όταν μπαίνει ο επισκέπτης")}
      {row("minVolume", "Ελάχιστη", "πιο χαμηλά δεν πηγαίνει")}
      {row("maxVolume", "Μέγιστη", "πιο δυνατά δεν πηγαίνει")}
      <label className="tvsVolCheck"><input type="checkbox" checked={v.enforceMax} disabled={busy} onChange={(e) => setV((x) => ({ ...x, enforceMax: e.target.checked }))} /> Να ισχύουν τα όρια (ελάχιστη / μέγιστη)</label>
      {hint && (hint.min !== undefined || hint.max !== undefined) && <small className="tvsMuted">Για αυτή την τηλεόραση προτείνεται: {hint.min ?? 0}–{hint.max ?? 100}%{hint.defaultOn !== undefined ? `, αρχική ${hint.defaultOn}%` : ""}.</small>}
      <small className="tvsMuted">{v.enforceMax ? "Με τα όρια: η μέγιστη ισχύει και στο τηλεχειριστήριο. Η ελάχιστη ισχύει για τα κουμπιά του PMS· στο τηλεχειριστήριο θα ισχύει με την επόμενη ενημέρωση της εφαρμογής της τηλεόρασης." : "Χωρίς όρια: η ένταση αλλάζει ελεύθερα· ισχύει μόνο η αρχική ένταση στην άφιξη."}</small>
      <div className="tvsRow">
        <button type="button" className="tvsBtn primary" disabled={busy} onClick={() => void onSave(out, false)}>Αποθήκευση</button>
        {roomCount > 1 && <button type="button" className="tvsBtn" disabled={busy} onClick={() => { if (window.confirm(`Να μπουν αυτές οι ρυθμίσεις έντασης σε όλα τα δωμάτια (${roomCount});\n\nΑρχική ${out.defaultVolume}% · ${out.enforceMax ? `Ελάχιστη ${out.minVolume}% · Μέγιστη ${out.maxVolume}%` : "χωρίς όρια"}`)) void onSave(out, true); }}>Εφαρμογή σε όλα τα δωμάτια</button>}
        <button type="button" className="tvsBtn" disabled={busy} onClick={onCancel}>Άκυρο</button>
      </div>
    </div>
  );
}

/** «🔓 Έκτακτο ξεκλείδωμα»: reason + password + 2FA; a guest in the room is a warning to confirm, not a block. */
function EmergencyPanel({ roomCode, busy, onGo, onCancel }: { roomCode: string; busy: boolean; onCancel: () => void; onGo: (b: { reason: string; confirmOccupied: boolean; stepUp: { password: string; code: string } }) => Promise<string | null> }) {
  const [reason, setReason] = useState("");
  const [occupied, setOccupied] = useState(false);
  const [err, setErr] = useState("");
  /** 3rd independent review (finding 7): a declined «guest in the room» confirmation — nothing was sent. */
  const CANCELLED_NO_CHANGE = "Ακυρώθηκε — η TV δεν άλλαξε.";
  return (
    <div className="tvsPanel tvsEmergency">
      <p><b>🔓 Έκτακτο ξεκλείδωμα · {roomCode}</b><br />Μόνο σε ανάγκη. Η τηλεόραση ξεκλειδώνει και κλειδώνει ξανά μόνη της σε 15 λεπτά. Καταγράφεται και ειδοποιείται ο ιδιοκτήτης.</p>
      <textarea rows={2} maxLength={300} placeholder="Αιτία (υποχρεωτική)" value={reason} onChange={(e) => setReason(e.target.value)} />
      {occupied && <p className="tvsBad">⚠ Υπάρχει επισκέπτης στο δωμάτιο. Αν συνεχίσετε, η τηλεόραση του επισκέπτη θα ξεκλειδωθεί για 15 λεπτά. Γράψτε ξανά τους κωδικούς για να επιβεβαιώσετε (ο ίδιος κωδικός 2FA ισχύει: δεν έχει χρησιμοποιηθεί ακόμα).</p>}
      {/* 3rd independent review (finding 7): declining the «guest in the room» question says that nothing changed and
          keeps the panel and the reason (the 2FA code was not used) — never a silent close */}
      <StepUp busy={busy || reason.trim().length < 5} label={occupied ? "Ναι, ξεκλείδωμα με επισκέπτη" : "🔓 Έκτακτο ξεκλείδωμα"} onCancel={occupied ? () => { setOccupied(false); setErr(CANCELLED_NO_CHANGE); } : onCancel} onGo={async (stepUp) => {
        setErr("");
        const e = await onGo({ reason: reason.trim(), confirmOccupied: occupied, stepUp });
        if (e === "ROOM_OCCUPIED_CONFIRM") { setOccupied(true); return; }
        if (e) setErr(`✗ ${actionError(e)}`);
      }} />
      {reason.trim().length > 0 && reason.trim().length < 5 && <small className="tvsWhy">γράψτε την αιτία (τουλάχιστον 5 γράμματα)</small>}
      {err && <p className={err === CANCELLED_NO_CHANGE ? "tvsWhy" : "tvsBad"} role="status">{err}</p>}
    </div>
  );
}

/**
 * Owner 18/12/2026: the check-out cleaning as a guide — ONE sentence, ONE button (or two answers), the code only when
 * the owner presses it. Each press is the same owner action as before (server-checked, password + 2FA, recorded).
 */
function GuidePanel({ guide, roomId, roomCode, busy, act }: { guide: CleanupGuide; roomId: number; roomCode: string; busy: boolean; act: (roomId: number, url: string, body: unknown, okText: string) => Promise<{ ok?: boolean; error?: string }> }) {
  const [ask, setAsk] = useState<"" | "guest" | "hotel" | "start" | "approve">("");
  const [no, setNo] = useState(false);
  const needOwner = "owner" in guide && !guide.owner;
  const go = async (stepUp: { password: string; code: string }) => {
    if ((ask === "guest" || ask === "hotel") && guide.step === "classify") {
      const okText = ask === "hotel" ? "✓ Δηλώθηκε του ξενοδοχείου: δεν θα σβηστεί ποτέ."
        : guide.byHand ? "✓ Δηλώθηκε του επισκέπτη. Ελέγξτε την τηλεόραση με το χέρι και πατήστε «Ελέγχθηκε» — ή καλέστε τον τεχνικό."
        : "✓ Δηλώθηκε του επισκέπτη. Η τηλεόραση θα τον σβήσει στον καθαρισμό αυτού του check-out.";
      const r = await act(roomId, "/api/pms/tv-privacy", { action: "classifyAccount", roomId, tag: guide.tag, cls: ask === "guest" ? "GUEST" : "HOTEL", stepUp }, okText);
      if (!r.ok) return;
      setAsk("");
      // review: the check-out's clearing reads the classes only when it runs — queue it again (the same «Επανάληψη»;
      // a TV not certified yet comes back to «Καθαρισμός τώρα»; a new guest in the room blocks it on the server).
      // Only where «Επανάληψη» applies, and its refusal never replaces the saved answer's note.
      if (guide.rerun && !guide.byHand) await fetch("/api/pms/tv-privacy", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "retry", jobId: guide.jobId }) }).catch(() => undefined);
      return;
    }
    const r = ask === "start"
        ? await act(roomId, "/api/pms/tv-profiles", { action: "start_cleanup_trial", roomId, stepUp }, "✓ Ξεκίνησε. Η τηλεόραση ανάβει και καθαρίζει μόνη της σε λίγα λεπτά.")
        : await act(roomId, "/api/pms/tv-profiles", { action: "confirm_cleanup_trial", roomId, stepUp }, "✓ Τέλος. Από τώρα η τηλεόραση καθαρίζει μόνη της σε κάθε check-out.");
    if (r.ok) setAsk("");
    // (NO_JOB: someone settled it / started it meanwhile — the next refresh redraws the guide)
    else if (ask === "start" && ["FAILED_ON_FIRMWARE", "COMPONENT_NOT_REPORTED", "NO_PROFILE"].includes(String(r.error))) { setAsk(""); setNo(true); }
    else if (ask === "start" && r.error === "NO_JOB") setAsk("");
  };
  return (
    <div className={`tvsGuide ${guide.tone}`} role="group" aria-label={`Οδηγός καθαρισμού ${roomCode}`}>
      <p className="tvsGuideTitle">🧭 Οδηγός καθαρισμού · {roomCode}</p>
      <p>{guide.text}</p>
      {needOwner && <p className="tvsWhy">Αυτό το βήμα το κάνει ο ιδιοκτήτης (κωδικός + 2FA).</p>}
      {!needOwner && !ask && guide.step === "classify" && (
        <div className="tvsRow">
          <button type="button" className="tvsBtn primary" disabled={busy} onClick={() => { if (window.confirm("Ο λογαριασμός θα ΣΒΗΣΤΕΙ από την τηλεόραση μετά το check-out. Είναι σίγουρα του επισκέπτη (όχι του ξενοδοχείου);")) setAsk("guest"); }}>Του επισκέπτη</button>
          <button type="button" className="tvsBtn" disabled={busy} onClick={() => setAsk("hotel")}>Του ξενοδοχείου</button>
        </div>
      )}
      {!needOwner && !ask && !no && guide.step === "start" && <button type="button" className="tvsBtn primary tvsMain" disabled={busy} onClick={() => setAsk("start")}>🧹 Καθαρισμός τώρα</button>}
      {!needOwner && !ask && guide.step === "approve" && !no && (
        <div className="tvsRow">
          <button type="button" className="tvsBtn primary" disabled={busy} onClick={() => setAsk("approve")}>✓ Ναι, όλα σωστά</button>
          <button type="button" className="tvsBtn" disabled={busy} onClick={() => setNo(true)}>✗ Όχι</button>
        </div>
      )}
      {no && <p className="tvsBad">Μην πατήσετε τίποτα άλλο σε αυτή την τηλεόραση. Στείλτε μια φωτογραφία της στον τεχνικό. Αν την ελέγξετε με το χέρι, πατήστε «Ελέγχθηκε» πιο κάτω.</p>}
      {ask && <><p className="tvsWhy">Γράψτε τον κωδικό σας και τον κωδικό 2FA.</p><StepUp busy={busy} label={ask === "guest" ? "Του επισκέπτη" : ask === "hotel" ? "Του ξενοδοχείου" : ask === "start" ? "🧹 Καθαρισμός τώρα" : "✓ Έγκριση"} onCancel={() => setAsk("")} onGo={(x) => void go(x)} /></>}
    </div>
  );
}
