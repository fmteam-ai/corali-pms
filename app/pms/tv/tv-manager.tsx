"use client";
import { useEffect, useState } from "react";
import { Fold } from "./fold";
import { TranslateButton } from "../translate-button";
import { pmsLocale, pmsT, type PmsKey, type PmsLang } from "@/lib/pms-i18n";
import type { TvScreenRow } from "@/lib/tv";
import { tvLanguages, type TvLanguage, type TvSettings } from "@/lib/tv-core";
import { defaultInfoSections, MAX_INFO_SECTIONS, type TvInfoSection } from "@/lib/tv-info";
import { defaultTvQuestions, MAX_TV_QUESTIONS, type TvQuestion } from "@/lib/tv-questions";
import { parseCoords } from "@/lib/beach-distance-core";
import { MAX_BEACHES, missingParosBeaches, defaultBeaches, windDirections, windNames, type TvBeach } from "@/lib/tv-beaches";
import { channelSource, MAX_TV_CHANNELS, tvChannelCategories, type TvChannel } from "@/lib/tv-channels-core";
import { MAX_TV_APPS, tvAppCatalog, type TvApp } from "@/lib/tv-apps-core";
import type { PowerSettings, RoomPowerState } from "@/lib/tv-power";
import type { CommandRow } from "@/lib/tv-commands";
import { agentState, AVAILABLE_POWER_METHODS, FINAL_STATUSES, POWER_METHODS, APP_UPDATE_APP, TV_APP_LATEST } from "../../../scripts/tv-command-core.mjs";

const langNames: Record<TvLanguage, string> = { el: "Ελληνικά", en: "English", fr: "Français", de: "Deutsch", it: "Italiano", es: "Español" };
const ONLINE_MS = 10 * 60_000;

export function TvManager({ lang, initialSettings, initialScreens, initialPower, places, canEdit, pilot = null, room }: { room?: number; places: { google: boolean; today: number; month: number }; lang: PmsLang; initialSettings: TvSettings; initialScreens: TvScreenRow[]; initialPower: { settings: PowerSettings; hasKey: boolean }; canEdit: boolean; pilot?: { name: string; fromVersion: number } | null }) {
  const t = pmsT(lang);
  const [settings, setSettings] = useState(initialSettings);
  const [screens, setScreens] = useState(initialScreens);
  const [textLang, setTextLang] = useState<TvLanguage>("el");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const [checkedAt] = useState(() => Date.now());
  // The settings as last saved: the save bar appears as soon as anything differs, so a change is never left unsaved.
  const [savedJson, setSavedJson] = useState(() => JSON.stringify(settings));
  const dirty = JSON.stringify(settings) !== savedJson;
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  const [power, setPower] = useState(initialPower.settings);
  const [hasKey, setHasKey] = useState(initialPower.hasKey);
  const [authKey, setAuthKey] = useState("");
  const [plugStates, setPlugStates] = useState<Record<number, RoomPowerState>>({});
  // Screen commands (v158): the newest per room, refreshed while the page is open (every 5 s while one is waiting).
  const [commands, setCommands] = useState<Record<number, CommandRow>>({});
  const [now, setNow] = useState(() => Date.now());
  const waiting = Object.values(commands).some((c) => !FINAL_STATUSES.includes(c.status as never));
  const agentRooms = screens.some((x) => x.power_method === "android_agent");
  useEffect(() => {
    if (!agentRooms) return;
    let stop = false;
    const tick = async () => {
      try {
        const r = await fetch("/api/pms/tv", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "screenStatus" }) });
        const d = await r.json();
        if (!stop && d.ok) {
          setCommands(d.commands);
          // Only the app's reported fields: edits being typed in other columns are kept.
          const fresh = new Map((d.screens as TvScreenRow[]).map((x) => [x.room_id, x]));
          setScreens((prev) => prev.map((x) => { const n = fresh.get(x.room_id); return n ? { ...x, screen_seen_at: n.screen_seen_at, screen_interactive: n.screen_interactive, app_version: n.app_version, app_admin: n.app_admin } : x; }));
          setNow(Date.now());
        }
      } catch { /* next tick */ }
    };
    void tick();
    const id = window.setInterval(() => void tick(), waiting ? 5_000 : 30_000);
    return () => { stop = true; window.clearInterval(id); };
  }, [agentRooms, waiting]);
  const powerReady = power.enabled && Boolean(power.server) && hasKey;
  const [appCode, setAppCode] = useState<{ roomId: number; room: string; code: string; expiresAt: number } | null>(null);
  const set = (patch: Partial<TvSettings>) => setSettings((s) => ({ ...s, ...patch }));
  const setInfo = (info: TvInfoSection[]) => set({ info });
  const editQuestion = (i: number, value: string) => set({ assistantQuestions: settings.assistantQuestions.map((q, j): TvQuestion => (j === i ? { ...q, [textLang]: value } : q)) });
  const moveQuestion = (i: number, d: number) => { const qs = [...settings.assistantQuestions]; [qs[i], qs[i + d]] = [qs[i + d], qs[i]]; set({ assistantQuestions: qs }); };
  const editBeach = (i: number, patch: Partial<TvBeach>) => set({ beaches: settings.beaches.map((x, j) => (j === i ? { ...x, ...patch } : x)) });
  const editInfo = (i: number, patch: Partial<TvInfoSection>) => setInfo(settings.info.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  const setChannels = (channels: TvChannel[]) => set({ channels });
  const editChannel = (i: number, patch: Partial<TvChannel>) => setChannels(settings.channels.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  const moveChannel = (i: number, d: -1 | 1) => { const next = [...settings.channels]; const [x] = next.splice(i, 1); next.splice(i + d, 0, x); setChannels(next); };
  const setApps = (apps: TvApp[]) => set({ apps });
  const hasApp = (key: string) => settings.apps.some((a) => a.key === key);
  const toggleApp = (app: TvApp, on: boolean) => setApps(on ? [...settings.apps, { ...app }] : settings.apps.filter((a) => a.key !== app.key));
  const customApps = settings.apps.map((a, i) => ({ a, i })).filter(({ a }) => !tvAppCatalog.some((c) => c.key === a.key));
  const editApp = (i: number, patch: Partial<TvApp>) => setApps(settings.apps.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  const moveInfo = (i: number, d: -1 | 1) => { const next = [...settings.info]; const [x] = next.splice(i, 1); next.splice(i + d, 0, x); setInfo(next); };

  async function post(body: Record<string, unknown>, done: string) {
    setBusy(true); setMsg("");
    try {
      const r = await fetch("/api/pms/tv", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const d = await r.json().catch(() => ({}));
      if (!d.ok) { setMsg(t("tv.failed")); return; }
      if (d.settings) { setSettings(d.settings); if (body.action === "settings") setSavedJson(JSON.stringify(d.settings)); }
      if (d.screens) setScreens(d.screens);
      setMsg(done);
    } finally { setBusy(false); }
  }
  async function call(body: Record<string, unknown>) {
    setBusy(true); setMsg("");
    try {
      const r = await fetch("/api/pms/tv", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const d = await r.json().catch(() => ({}));
      if (d.screens) setScreens(d.screens);
      return d;
    } finally { setBusy(false); }
  }
  const googleError = (e: string) => t(({ NO_GOOGLE_KEY: "tv.gNoKey", DAILY_LIMIT: "tv.gLimit", NOT_FOUND: "tv.gNotFound", GOOGLE_DENIED: "tv.gDenied", ROUTES_DENIED: "tv.gRoutesDenied", NO_HOTEL: "tv.gNoHotel" } as Record<string, PmsKey>)[e] ?? "tv.failed");
  const [hotelQuery, setHotelQuery] = useState("Hotel Corali, Πίσω Λιβάδι, Πάρος");
  async function locateHotel() {
    const d = await call({ action: "locateHotel", query: hotelQuery });
    if (!d.ok) { setMsg(googleError(d.error)); return; }
    await post({ action: "settings", settings: { ...settings, hotelLat: d.hotel.lat, hotelLon: d.hotel.lon, hotelFound: d.hotel.label } }, t("tv.gHotelFound"));
  }
  async function beachDistances() {
    const d = await call({ action: "beachDistances", beaches: settings.beaches, hotelLat: settings.hotelLat, hotelLon: settings.hotelLon });
    if (!d.ok) { setMsg(googleError(d.error)); return; }
    await post({ action: "settings", settings: { ...settings, beaches: d.beaches } }, `${t("tv.gDistancesDone")}${d.notFound.length ? ` ${t("tv.gSomeNotFound")} ${d.notFound.join(", ")}` : ""}`);
  }
  const [near, setNear] = useState<{ source: string; note: string; fetchedAt: number; places: { name: string; kind: string; meters: number; walkMin: number; routed?: boolean; rating?: number }[]; usage: { today: number; month: number } } | null>(null);
  async function nearbyPreview(refresh: boolean) {
    const d = await call({ action: "nearbyPreview", refresh });
    if (!d.ok) { setMsg(t("tv.failed")); return; }
    setNear(d);
  }
  const noteText = (n: string) => (n === "ROUTES_HTTP_403" ? t("tv.gRoutesDenied") : n.startsWith("ROUTES_HTTP") || n === "ROUTES_NETWORK" ? `${t("tv.nearRoutesFailed")} (${n})` : n === "ROUTES_DAILY_LIMIT" ? t("tv.gLimit") : n === "GOOGLE_FAILED_OR_LIMIT" ? t("tv.nearGoogleFailed") : n);
  async function savePower() {
    const d = await call({ action: "powerSettings", settings: power, authKey });
    if (!d.ok) { setMsg(t("tv.failed")); return; }
    setPower(d.power.settings); setHasKey(d.power.hasKey); setAuthKey(""); setMsg(t("tv.saved"));
  }
  // The Shelly plug of a room: Device ID, save, live state (with the power draw) and manual on / off.
  const plugCell = (s: TvScreenRow) => <>
                <input placeholder={t("tv.plugId")} value={s.power_device_id} maxLength={64} disabled={!canEdit} onChange={(e) => editRow(s.room_id, { power_device_id: e.target.value.trim() })} />
                {canEdit && <button type="button" className="linkButton" disabled={busy} onClick={() => void call({ action: "powerDevice", roomId: s.room_id, deviceId: s.power_device_id, channel: s.power_channel }).then((d) => setMsg(d.ok ? t("tv.plugSaved").replace("{room}", s.room_code) : t("tv.plugInvalid")))}>{t("tv.plugSave")}</button>}
                {s.power_device_id && (
                  <span className="tvPlugState">
                    {plugStates[s.room_id] ? (plugStates[s.room_id].online ? (plugStates[s.room_id].on ? <b className="credit">● {t("tv.plugOn")}</b> : <b>○ {t("tv.plugOff")}</b>) : <b className="debit">{t("tv.plugOffline")}</b>) : s.power_state !== null && <small>{s.power_state ? t("tv.plugOn") : t("tv.plugOff")}{s.power_changed_at ? ` · ${new Date(s.power_changed_at).toLocaleString(pmsLocale(lang), { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "Europe/Athens" })}` : ""}</small>}
                    {s.power_error && <small className="debit">{t("tv.powerFailed")}: {s.power_error}</small>}
                    {canEdit && powerReady && <span><button type="button" className="secondaryButton" disabled={busy} onClick={() => void switchPower(s, true)}>{t("tv.powerOn")}</button><button type="button" className="secondaryButton" disabled={busy} onClick={() => void switchPower(s, false)}>{t("tv.powerOff")}</button></span>}
                  </span>
                )}
  </>;
  async function switchPower(s: TvScreenRow, on: boolean) {
    const d = await call({ action: "power", roomId: s.room_id, on });
    setMsg(d.ok ? t(on ? "tv.powerOnDone" : "tv.powerOffDone").replace("{room}", s.room_code) : `${t("tv.powerFailed")} (${d.error ?? "?"})`);
  }
  async function sendScreen(s: TvScreenRow, command: "SCREEN_ON" | "SCREEN_OFF" | "SHOW_WELCOME") {
    const d = await call({ action: "screenCommand", roomId: s.room_id, command });
    if (d.ok && d.command) { setCommands((c) => ({ ...c, [s.room_id]: d.command })); setMsg(t("tv.cmdQueued").replace("{room}", s.room_code)); }
    else setMsg(t("tv.failed"));
  }
  async function appUpdate(s: TvScreenRow) {
    if (!window.confirm(t("tv.appUpdateConfirm").replace("{room}", s.room_code).replace("{v}", TV_APP_LATEST.name))) return;
    const d = await call({ action: "appUpdate", roomId: s.room_id });
    if (d.ok && d.command) { setCommands((c) => ({ ...c, [s.room_id]: d.command })); setMsg(t("tv.cmdQueued").replace("{room}", s.room_code)); }
    else setMsg(`${t("tv.failed")}${d.error ? ` (${d.error})` : ""}`);
  }
  // v207 PILOT (test environment only): 1.21 → 1.23 (pilot) for this ONE room
  async function appUpdatePilot(s: TvScreenRow) {
    if (!pilot || !window.confirm(`ΠΙΛΟΤΙΚΗ ενημέρωση μόνο της TV του ${s.room_code} σε Corali TV ${pilot.name} (περιβάλλον δοκιμών). Η εφαρμογή κλείνει για ~20″ και ξανανοίγει μόνη της· κρατά το δωμάτιό της χωρίς κωδικό. Καμία άλλη TV δεν επηρεάζεται. Συνέχεια;`)) return;
    const d = await call({ action: "appUpdatePilot", roomId: s.room_id });
    if (d.ok && d.command) { setCommands((c) => ({ ...c, [s.room_id]: d.command })); setMsg(t("tv.cmdQueued").replace("{room}", s.room_code)); }
    else setMsg(`${t("tv.failed")}${d.error ? ` (${d.error})` : ""}`);
  }
  async function setMethod(s: TvScreenRow, method: string) {
    const d = await call({ action: "powerMethod", roomId: s.room_id, method });
    if (d.ok && d.screens) { setScreens(d.screens); setMsg(t("tv.saved")); } else setMsg(t("tv.failed"));
  }
  async function checkPlugs() {
    const d = await call({ action: "powerStatus" });
    if (!d.ok) { setMsg(t("tv.failed")); return; }
    setPlugStates(Object.fromEntries((d.states as RoomPowerState[]).map((x) => [x.roomId, x])));
  }
  async function makeAppCode(s: TvScreenRow) {
    setBusy(true); setMsg(""); setAppCode(null);
    try {
      const r = await fetch("/api/pms/tv", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "setupCode", roomId: s.room_id }) });
      const d = await r.json().catch(() => ({}));
      if (d.ok) setAppCode({ roomId: s.room_id, room: s.room_code, code: d.code, expiresAt: d.expiresAt }); else setMsg(t("tv.failed"));
    } finally { setBusy(false); }
  }
  const saveScreen = (s: TvScreenRow, patch: Partial<TvScreenRow>) => { const n = { ...s, ...patch }; return post({ action: "screen", roomId: s.room_id, wifiSsid: n.wifi_ssid, wifiPassword: n.wifi_password, active: n.active === 1 }, t("tv.saved")); };
  const editRow = (roomId: number, patch: Partial<TvScreenRow>) => setScreens((v) => v.map((x) => (x.room_id === roomId ? { ...x, ...patch } : x)));

  const screensTable = (
      <div className="tableWrap"><table><thead><tr><th>{t("tv.room")}</th><th>{t("tv.link")}</th><th>{t("tv.status")}</th><th>{t("tv.roomWifi")}</th><th>{t("tv.powerColumn")}</th><th>{t("tv.active")}</th><th /></tr></thead>
        <tbody>{(room ? screens.filter((x) => x.room_id === room) : screens).map((s) => {
          const online = s.last_seen_at !== null && checkedAt - s.last_seen_at < ONLINE_MS;
          return (
            <tr key={s.room_id}>
              <td><b>{s.room_code}</b><small>{s.room_type}</small></td>
              <td className="tvLinkCell"><a href={s.url} target="_blank" rel="noopener noreferrer">{t("tv.open")}</a> · <button type="button" className="linkButton" onClick={() => { void navigator.clipboard?.writeText(s.url); setMsg(t("tv.copied")); }}>{t("tv.copy")}</button></td>
              <td>{online ? <span className="credit">● {t("tv.online")}</span> : s.last_seen_at ? <small>{t("tv.lastSeen")} {new Date(s.last_seen_at).toLocaleString(pmsLocale(lang), { timeZone: "Europe/Athens" })}</small> : <small>{t("tv.never")}</small>}</td>
              <td className="tvRoomWifi"><input placeholder={t("tv.useGeneral")} value={s.wifi_ssid} maxLength={64} disabled={!canEdit} onChange={(e) => editRow(s.room_id, { wifi_ssid: e.target.value })} /><input placeholder={t("tv.wifiPassword")} value={s.wifi_password} maxLength={64} disabled={!canEdit || !s.wifi_ssid} onChange={(e) => editRow(s.room_id, { wifi_password: e.target.value })} /></td>
              <td><div className="tvPlug">
                <label className="inline"><span className="muted">{t("tv.method")}</span> <select value={s.power_method} disabled={!canEdit || busy} onChange={(e) => void setMethod(s, e.target.value)}>
                  {POWER_METHODS.map((m) => <option key={m} value={m} disabled={!AVAILABLE_POWER_METHODS.includes(m)}>{t(`tv.method_${m}` as Parameters<typeof t>[0])}{AVAILABLE_POWER_METHODS.includes(m) ? "" : ` (${t("tv.methodSoon")})`}</option>)}
                </select></label>
                {s.power_method === "shelly" && power.plugUse !== "fridge" && plugCell(s)}
                {s.power_method !== "shelly" && power.plugUse !== "fridge" && s.power_device_id && <small className="muted">{t("tv.plugIdle")}</small>}
                {/* The room's Shelly plug powers the fridge: shown in the room's own row too (not only in the fridge list). */}
                {power.plugUse === "fridge" && <div className="tvPlug"><b>🧊 {t("tv.fridgePlug")}</b>{plugCell(s)}
                  {plugStates[s.room_id]?.power != null && <small className="muted">{Math.round(plugStates[s.room_id].power!)} W</small>}
                  {s.fridge_alert_at != null && <small className="debit">⚠️ {t("tv.fridgeFault")}</small>}</div>}
                {s.power_method !== "android_agent" && <small className="muted">{t("tv.agentHint")}</small>}
                {s.power_method === "android_agent" && (() => {
                  const st = agentState(s.screen_seen_at, s.screen_interactive, now);
                  const c = commands[s.room_id];
                  const at = (ms: number | null) => (ms ? new Date(ms).toLocaleTimeString(pmsLocale(lang), { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23", timeZone: "Europe/Athens" }) : "");
                  return (
                    <span className="tvPlugState">
                      <small className={st === "screen_on" || st === "online" ? "credit" : st === "screen_off" ? "" : "debit"}>📺 {t((st === "offline" && s.screen_interactive === 0 ? "tv.agent_offline_off" : `tv.agent_${st}`) as Parameters<typeof t>[0])}{s.screen_seen_at ? ` · ${t("tv.lastCheck")} ${at(s.screen_seen_at)}` : ""}</small>
                      {s.app_version !== null && <small className="muted">Corali TV {s.app_version >= 11 ? `1.${s.app_version - 1}` : s.app_version >= 9 ? "1.8+" : `v${s.app_version}`} · {s.app_admin === 1 ? t("tv.adminYes") : t("tv.adminNo")}</small>}
                      {(s.app_version === null || s.app_version < 9) && s.screen_seen_at && <small className="debit">{t("tv.agentOld")}</small>}
                      {s.app_version !== null && s.app_version < TV_APP_LATEST.versionCode && (s.app_version >= APP_UPDATE_APP
                        ? canEdit && <span><button type="button" className="secondaryButton" disabled={busy} onClick={() => void appUpdate(s)}>{t("tv.appUpdate").replace("{v}", TV_APP_LATEST.name)}</button></span>
                        : <small className="muted">{t("tv.appUpdateManual").replace("{v}", TV_APP_LATEST.name)}</small>)}
                      {pilot && canEdit && s.app_version === pilot.fromVersion && <span><button type="button" className="secondaryButton" disabled={busy} onClick={() => void appUpdatePilot(s)}>Πιλοτική ενημέρωση → {pilot.name} (μόνο test)</button></span>}
                      {canEdit && !room && <span><button type="button" className="secondaryButton" disabled={busy} onClick={() => void sendScreen(s, "SCREEN_ON")}>{t("tv.screenOn")}</button><button type="button" className="secondaryButton" disabled={busy} onClick={() => void sendScreen(s, "SCREEN_OFF")}>{t("tv.screenOff")}</button><button type="button" className="secondaryButton" disabled={busy} onClick={() => void sendScreen(s, "SHOW_WELCOME")}>{t("tv.showWelcome")}</button></span>}
                      {c && <small className={c.status === "EXECUTED" ? "credit" : ["FAILED", "TIMEOUT", "UNVERIFIED"].includes(c.status) ? "debit" : ""}>{t("tv.lastCmd")}: {t(`tv.cmd_${c.command}` as Parameters<typeof t>[0])} ({t(c.source === "auto" ? "tv.cmdAuto" : "tv.cmdManual")}, {at(c.created_at)}) → <b>{t(`tv.cmdStatus_${c.status}` as Parameters<typeof t>[0])}</b>{c.finished_at ? ` ${at(c.finished_at)}` : ""}{c.error ? ` · ${c.error === "TURNED_ON_BY_REMOTE" ? t("tv.err_TURNED_ON_BY_REMOTE") : c.error === "CAPABILITY_NOT_VERIFIED" ? t("tv.err_CAPABILITY_NOT_VERIFIED") : c.error}` : ""}</small>}
                    </span>
                  );
                })()}
              </div></td>
              <td><input type="checkbox" aria-label={t("tv.active")} checked={s.active === 1} disabled={!canEdit} onChange={(e) => void saveScreen(s, { active: e.target.checked ? 1 : 0 })} /></td>
              <td className="rowActions">{canEdit && <><button type="button" disabled={busy} onClick={() => saveScreen(s, {})}>{t("tv.save")}</button><button type="button" className="secondaryButton" disabled={busy} onClick={() => confirm(t("tv.regenerateConfirm")) && post({ action: "regenerate", roomId: s.room_id }, t("tv.regenerated"))}>{t("tv.regenerate")}</button><button type="button" className="secondaryButton" disabled={busy || s.active !== 1} onClick={() => void makeAppCode(s)}>{t("tv.appCode")}</button></>}
                {appCode?.roomId === s.room_id && (
                  <div className="tvAppCode" role="status">
                    <span>{t("tv.appCodeFor").replace("{room}", appCode.room)}</span>
                    <b>{appCode.code.slice(0, 3)} {appCode.code.slice(3)}</b>
                    <small>{t("tv.appCodeValid").replace("{time}", new Date(appCode.expiresAt).toLocaleTimeString(pmsLocale(lang), { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "Europe/Athens" }))}</small>
                  </div>
                )}</td>
            </tr>
          );
        })}</tbody></table></div>
  );
  // owner 2/12/2026: inside a room's own TV screen — only this room's row (link, Wi-Fi, power method, app, code)
  if (room) return <div className="tvAdmin">{screensTable}{msg && <p className="notice" role="status">{msg}</p>}</div>;

  return (
    <div className="tvAdmin">
      <Fold card title={t("tv.general")}>
        <div className="tvAdminGrid">
          <label>{t("tv.wifiSsid")}<input value={settings.wifiSsid} maxLength={64} disabled={!canEdit} onChange={(e) => set({ wifiSsid: e.target.value })} /></label>
          <label>{t("tv.wifiPassword")}<input value={settings.wifiPassword} maxLength={64} disabled={!canEdit} onChange={(e) => set({ wifiPassword: e.target.value })} /></label>
          <label>{t("tv.checkIn")}<input type="time" value={settings.checkInTime} disabled={!canEdit} onChange={(e) => set({ checkInTime: e.target.value })} /></label>
          <label>{t("tv.checkOut")}<input type="time" value={settings.checkOutTime} disabled={!canEdit} onChange={(e) => set({ checkOutTime: e.target.value })} /></label>
          <label>{t("tv.phone")}<input type="tel" inputMode="tel" value={settings.receptionPhone} maxLength={40} disabled={!canEdit} onChange={(e) => set({ receptionPhone: e.target.value })} /></label>
          <label>{t("tv.whatsapp")}<input type="tel" value={settings.whatsappNumber} maxLength={20} inputMode="tel" placeholder="+30 69…" disabled={!canEdit} onChange={(e) => set({ whatsappNumber: e.target.value })} /></label>
          <label className="tvWide">{t("tv.guideUrl")}<input type="url" value={settings.travelGuideUrl} maxLength={500} placeholder="https://…" disabled={!canEdit} onChange={(e) => set({ travelGuideUrl: e.target.value })} /></label>
        </div>
        <small>{t("tv.qrHelp")}</small>
        <div className="tvAdminChecks">
          <label className="inline"><input type="checkbox" checked={settings.showWeather} disabled={!canEdit} onChange={(e) => set({ showWeather: e.target.checked })} /> {t("tv.showWeather")}</label>
          <label className="inline"><input type="checkbox" checked={settings.showExtras} disabled={!canEdit} onChange={(e) => set({ showExtras: e.target.checked })} /> {t("tv.showExtras")}</label>
        </div>
        <div className="tvAdminChecks tvAssistantSet">
          <label className="inline"><input type="checkbox" checked={settings.assistant} disabled={!canEdit} onChange={(e) => set({ assistant: e.target.checked })} /> <b>{t("tv.assistant")}</b></label>
          <label className="inline">{t("tv.assistantLimit")} <input type="number" min={5} max={200} value={settings.assistantDailyLimit} disabled={!canEdit} onChange={(e) => set({ assistantDailyLimit: Number(e.target.value) || 40 })} style={{ width: 80 }} /></label>
          <label className="inline">{t("tv.assistantDetail")} <select value={settings.assistantDetail} disabled={!canEdit} onChange={(e) => set({ assistantDetail: e.target.value === "short" ? "short" : "detailed" })}><option value="detailed">{t("tv.assistantDetailed")}</option><option value="short">{t("tv.assistantShort")}</option></select></label>
          <label className="inline">{t("tv.nearbyRadius")} <input type="number" min={0.3} max={5} step={0.1} value={settings.nearbyRadiusKm} disabled={!canEdit} onChange={(e) => set({ nearbyRadiusKm: Number(e.target.value) || 2 })} style={{ width: 70 }} /> km</label>
          <label className="inline tvNearbyHide">{t("tv.nearbyHide")} <input value={settings.nearbyHide} maxLength={1000} disabled={!canEdit} placeholder={t("tv.nearbyHidePh")} onChange={(e) => set({ nearbyHide: e.target.value })} /></label>
          <small className="muted">{places.google ? t("tv.nearbyGoogle").replace("{today}", String(places.today)).replace("{month}", String(places.month)) : t("tv.nearbyOsm")}</small>
          <div className="tvNearCheck">
            <button type="button" className="secondaryButton" disabled={busy} onClick={() => void nearbyPreview(false)}>🔎 {t("tv.nearCheck")}</button>
            {canEdit && <button type="button" className="secondaryButton" disabled={busy} onClick={() => void nearbyPreview(true)}>🔄 {t("tv.nearRefresh")}</button>}
            {near && (
              <div className="tvNearList">
                <small>{near.source === "google" ? "Google Maps" : "OpenStreetMap"} · {near.fetchedAt ? new Date(near.fetchedAt).toLocaleString(lang === "el" ? "el-GR" : "en-GB") : "—"} · {t("tv.nearCalls").replace("{today}", String(near.usage.today))}</small>
                {near.note && <p className="notice">{noteText(near.note)}</p>}
                <table className="apTable"><tbody>{near.places.slice(0, 40).map((p) => <tr key={`${p.kind}${p.name}`}><td>{p.name}</td><td>{p.meters} m</td><td>{p.walkMin}′</td><td>{p.routed ? <span className="tvOk">✓ {t("tv.nearRouted")}</span> : <span className="tvWarn">{t("tv.nearStraight")}</span>}</td></tr>)}</tbody></table>
              </div>
            )}
          </div>
        </div>
        <small>{t("tv.assistantHelp")}</small>
        <Fold title={t("tv.welcomeTitle")}>
        <div className="tvLangTabs" role="tablist">{tvLanguages.map((l) => <button type="button" role="tab" aria-selected={textLang === l} className={textLang === l ? "active" : ""} key={l} onClick={() => setTextLang(l)}>{langNames[l]}</button>)}</div>
        <label>{t("tv.welcome")}<textarea rows={3} maxLength={600} value={settings.welcome[textLang] ?? ""} disabled={!canEdit} onChange={(e) => set({ welcome: { ...settings.welcome, [textLang]: e.target.value } })} /></label>
        <label>{t("tv.wifiNote")}<input value={settings.wifiNote[textLang] ?? ""} maxLength={200} disabled={!canEdit} onChange={(e) => set({ wifiNote: { ...settings.wifiNote, [textLang]: e.target.value } })} /></label>
        <label>{t("tv.tips")}<textarea rows={5} maxLength={1500} value={settings.tips[textLang] ?? ""} disabled={!canEdit} onChange={(e) => set({ tips: { ...settings.tips, [textLang]: e.target.value } })} /><small>{t("tv.tipsHelp")}</small></label>
        {canEdit && <TranslateButton from={textLang} uiLang={lang === "el" ? "el" : "en"} texts={{ welcome: settings.welcome, wifiNote: settings.wifiNote, tips: settings.tips }} onFill={(x) => set({ welcome: x.welcome as TvSettings["welcome"], wifiNote: x.wifiNote as TvSettings["wifiNote"], tips: x.tips as TvSettings["tips"] })} />}
        </Fold>
        <Fold title={t("tv.infoTitle")} count={settings.info.length}>
        <small>{t("tv.infoHelp")}</small>
        <div className="tvLangTabs" role="tablist">{tvLanguages.map((l) => <button type="button" role="tab" aria-selected={textLang === l} className={textLang === l ? "active" : ""} key={l} onClick={() => setTextLang(l)}>{langNames[l]}</button>)}</div>
        {settings.info.map((x, i) => (
          <div className="tvInfoEdit" key={x.key}>
            <div className="tvInfoEditHead">
              <input className="tvIcon" aria-label="Icon" value={x.icon} maxLength={8} disabled={!canEdit} onChange={(e) => editInfo(i, { icon: e.target.value })} />
              <input aria-label={t("tv.infoName")} placeholder={`${t("tv.infoName")} (${langNames[textLang]})`} value={x.title[textLang] ?? ""} maxLength={60} disabled={!canEdit} onChange={(e) => editInfo(i, { title: { ...x.title, [textLang]: e.target.value } })} />
              {canEdit && <span className="tvInfoActions"><button type="button" className="secondaryButton" disabled={i === 0} onClick={() => moveInfo(i, -1)}>↑</button><button type="button" className="secondaryButton" disabled={i === settings.info.length - 1} onClick={() => moveInfo(i, 1)}>↓</button><button type="button" className="secondaryButton" onClick={() => confirm(t("tv.infoRemoveConfirm")) && setInfo(settings.info.filter((_, j) => j !== i))}>✕</button></span>}
            </div>
            <textarea rows={6} maxLength={2500} placeholder={x.body.en ?? ""} value={x.body[textLang] ?? ""} disabled={!canEdit} onChange={(e) => editInfo(i, { body: { ...x.body, [textLang]: e.target.value } })} />
            {canEdit && <TranslateButton from={textLang} uiLang={lang === "el" ? "el" : "en"} texts={{ title: x.title, body: x.body }} onFill={(f) => editInfo(i, { title: f.title as TvInfoSection["title"], body: f.body as TvInfoSection["body"] })} />}
          </div>
        ))}
        {canEdit && (
          <div className="tvInfoAdd">
            <button type="button" className="secondaryButton" disabled={settings.info.length >= MAX_INFO_SECTIONS} onClick={() => setInfo([...settings.info, { key: `s${Date.now().toString(36)}`, icon: "ℹ️", title: {}, body: {} }])}>+ {t("tv.infoAdd")}</button>
            <button type="button" className="secondaryButton" onClick={() => confirm(t("tv.infoResetConfirm")) && setInfo(defaultInfoSections.map((x) => ({ ...x, title: { ...x.title }, body: { ...x.body } })))}>{t("tv.infoReset")}</button>
          </div>
        )}
        </Fold>
        <Fold title={t("tv.questionsTitle")} count={settings.assistantQuestions.length}>
        <small>{t("tv.questionsHelp")}</small>
        <div className="tvLangTabs" role="tablist">{tvLanguages.map((l) => <button type="button" role="tab" aria-selected={textLang === l} className={textLang === l ? "active" : ""} key={l} onClick={() => setTextLang(l)}>{langNames[l]}</button>)}</div>
        <div className="tvQuestions">
          {settings.assistantQuestions.map((q, i) => (
            <div className="tvQuestion" key={i}>
              <span className="tvQuestionNo">{i + 1}</span>
              <input aria-label={`${t("tv.question")} ${i + 1}`} placeholder={q.en || q.el || t("tv.question")} value={q[textLang] ?? ""} maxLength={80} disabled={!canEdit} onChange={(e) => editQuestion(i, e.target.value)} />
              {canEdit && <span className="tvInfoActions"><button type="button" className="secondaryButton" aria-label="↑" disabled={i === 0} onClick={() => moveQuestion(i, -1)}>↑</button><button type="button" className="secondaryButton" aria-label="↓" disabled={i === settings.assistantQuestions.length - 1} onClick={() => moveQuestion(i, 1)}>↓</button><button type="button" className="secondaryButton danger" aria-label="✕" onClick={() => confirm(t("tv.infoRemoveConfirm")) && set({ assistantQuestions: settings.assistantQuestions.filter((_, j) => j !== i) })}>✕</button></span>}
            </div>
          ))}
        </div>
        {canEdit && (
          <div className="tvInfoAdd">
            <TranslateButton from={textLang} uiLang={lang === "el" ? "el" : "en"} texts={Object.fromEntries(settings.assistantQuestions.map((q, i) => [`q${i}`, q]))} onFill={(f) => set({ assistantQuestions: settings.assistantQuestions.map((q, i) => (f[`q${i}`] ?? q) as TvQuestion) })} />
            <button type="button" className="secondaryButton" disabled={settings.assistantQuestions.length >= MAX_TV_QUESTIONS} onClick={() => set({ assistantQuestions: [...settings.assistantQuestions, {}] })}>+ {t("tv.questionAdd")}</button>
            <button type="button" className="secondaryButton" onClick={() => confirm(t("tv.infoResetConfirm")) && set({ assistantQuestions: defaultTvQuestions.map((q) => ({ ...q })) })}>{t("tv.questionsReset")}</button>
          </div>
        )}
        </Fold>
        <Fold title={t("tv.beachesTitle")} count={settings.beaches.length}>
        <small>{t("tv.beachesHelp")}</small>
        <p className={`notice tvBeachStatus${settings.beaches.every((b) => b.lat !== undefined) ? " ok" : ""}`}>{t("tv.beachStatus").replace("{n}", String(settings.beaches.filter((b) => b.lat !== undefined).length)).replace("{total}", String(settings.beaches.length))}</p>
        <div className="tvGoogleDist">
          <label className="inline">{t("tv.gHotel")} <input value={hotelQuery} maxLength={150} disabled={!canEdit} onChange={(e) => setHotelQuery(e.target.value)} /></label>
          {canEdit && <button type="button" className="secondaryButton" disabled={busy} onClick={() => void locateHotel()}>📍 {t("tv.gLocate")}</button>}
          <small className="muted">{settings.hotelFound ? `✓ ${settings.hotelFound}` : t("tv.gHotelDefault")} · <a href={`https://www.google.com/maps?q=${settings.hotelLat},${settings.hotelLon}`} target="_blank" rel="noreferrer">{t("tv.gCheckMap")} ↗</a></small>
          <label className="inline">{t("tv.gCoords")} <input key={`${settings.hotelLat},${settings.hotelLon}`} defaultValue={`${settings.hotelLat}, ${settings.hotelLon}`} disabled={!canEdit} placeholder="37.04021, 25.25612" onBlur={(e) => { const c = parseCoords(e.target.value); if (c) { if (c.lat !== settings.hotelLat || c.lon !== settings.hotelLon) set({ hotelLat: c.lat, hotelLon: c.lon, hotelFound: t("tv.gCoordsManual") }); } else { setMsg(t("tv.gCoordsBad")); e.target.value = `${settings.hotelLat}, ${settings.hotelLon}`; } }} /></label>
          <small className="muted">{t("tv.gCoordsHelp")}</small>
          {canEdit && <button type="button" className="primaryAction" disabled={busy || !settings.beaches.length} onClick={() => void beachDistances()}>🗺️ {t("tv.gDistances")}</button>}
          <small className="muted">{t("tv.gDistancesHelp")}</small>
        </div>
        <label className="inline tvBeachMode">{t("tv.beachMode")} <select value={settings.beachMode} disabled={!canEdit} onChange={(e) => set({ beachMode: e.target.value === "near" ? "near" : "all" })}><option value="all">{t("tv.beachModeAll")}</option><option value="near">{t("tv.beachModeNear")}</option></select></label>
        <div className="tvBeaches">
          {settings.beaches.map((b, i) => (
            <div className="tvBeach" key={i}>
              <input aria-label={t("tv.beachName")} placeholder={t("tv.beachName")} value={b.name} maxLength={60} disabled={!canEdit} onChange={(e) => editBeach(i, { name: e.target.value, lat: undefined, lon: undefined, found: undefined })} />
              {b.found ? <small className="tvBeachFound" title={b.found}>📍 {b.found}</small> : null}
              <label className="inline">{t("tv.beachKm")} <input type="number" min={0} max={100} step={0.1} value={b.km} disabled={!canEdit} onChange={(e) => editBeach(i, { km: Number(e.target.value) || 0 })} /></label>
              <label className="inline">{t("tv.beachMinutes")} <input type="number" min={0} max={180} value={b.minutes} disabled={!canEdit} onChange={(e) => editBeach(i, { minutes: Number(e.target.value) || 0 })} /></label>
              <label className="inline">{t("tv.beachWalk")} <input type="number" min={0} max={240} value={b.walkMin ?? ""} placeholder="—" disabled={!canEdit} onChange={(e) => editBeach(i, { walkMin: Number(e.target.value) || undefined })} /></label>
              <div className="tvWinds" role="group" aria-label={t("tv.beachSheltered")}>
                <span>{t("tv.beachSheltered")}:</span>
                {windDirections.map((d) => <button type="button" key={d} title={windNames[d].el} aria-pressed={b.sheltered.includes(d)} className={b.sheltered.includes(d) ? "on" : ""} disabled={!canEdit} onClick={() => editBeach(i, { sheltered: b.sheltered.includes(d) ? b.sheltered.filter((x) => x !== d) : windDirections.filter((x) => x === d || b.sheltered.includes(x)) })}>{windNames[d].el}</button>)}
              </div>
              <input aria-label={t("tv.beachNote")} placeholder={t("tv.beachNote")} value={b.note} maxLength={200} disabled={!canEdit} onChange={(e) => editBeach(i, { note: e.target.value })} />
              {canEdit && <button type="button" className="secondaryButton" onClick={() => confirm(t("tv.infoRemoveConfirm")) && set({ beaches: settings.beaches.filter((_, j) => j !== i) })}>✕</button>}
            </div>
          ))}
        </div>
        {canEdit && (
          <div className="tvInfoAdd">
            <button type="button" className="secondaryButton" disabled={settings.beaches.length >= MAX_BEACHES} onClick={() => set({ beaches: [...settings.beaches, { name: "", minutes: 10, km: 5, sheltered: [], note: "" }] })}>+ {t("tv.beachAdd")}</button>
            <button type="button" className="secondaryButton" disabled={!missingParosBeaches(settings.beaches).length} onClick={() => set({ beaches: [...settings.beaches, ...missingParosBeaches(settings.beaches)].slice(0, MAX_BEACHES) })}>🏝️ {t("tv.beachAddParos")} ({missingParosBeaches(settings.beaches).length})</button>
            <button type="button" className="secondaryButton" onClick={() => confirm(t("tv.infoResetConfirm")) && set({ beaches: defaultBeaches.map((b) => ({ ...b, sheltered: [...b.sheltered] })) })}>{t("tv.infoReset")}</button>
          </div>
        )}
        </Fold>
        <Fold title={t("tv.appsTitle")} count={settings.apps.length}>
        <small>{t("tv.appsHelp")}</small>
        <div className="tvAppsEdit">
          {tvAppCatalog.map((app) => <label key={app.key} className="inline tvAppCheck"><input type="checkbox" checked={hasApp(app.key)} disabled={!canEdit || (!hasApp(app.key) && settings.apps.length >= MAX_TV_APPS)} onChange={(e) => toggleApp(app, e.target.checked)} /><span className="tvAppDot" style={{ background: app.color }} />{app.name}</label>)}
        </div>
        {customApps.map(({ a, i }) => (
          <div className="tvChannelRow tvAppRow" key={i}>
            <input aria-label={t("tv.appName")} placeholder={t("tv.appName")} value={a.name} maxLength={40} disabled={!canEdit} onChange={(e) => editApp(i, { name: e.target.value })} />
            <input aria-label={t("tv.appPackage")} placeholder={t("tv.appPackage")} value={a.packages.join(", ")} maxLength={300} disabled={!canEdit} onChange={(e) => editApp(i, { packages: e.target.value.split(/[\s,]+/).filter(Boolean), key: `custom:${e.target.value.split(/[\s,]+/)[0] ?? ""}` })} />
            <input aria-label="Color" type="color" value={a.color} disabled={!canEdit} onChange={(e) => editApp(i, { color: e.target.value })} />
            {canEdit && <span className="tvInfoActions"><button type="button" className="secondaryButton" onClick={() => setApps(settings.apps.filter((_, j) => j !== i))}>✕</button></span>}
          </div>
        ))}
        {canEdit && <button type="button" className="secondaryButton" disabled={settings.apps.length >= MAX_TV_APPS} onClick={() => setApps([...settings.apps, { key: `custom:new${Date.now()}`, name: "", packages: [], color: "#173e47" }])}>+ {t("tv.appAdd")} ({t("tv.appCustom")})</button>}
        </Fold>
        <Fold title={t("tv.channelsTitle")} count={settings.channels.length}>
        <small>{t("tv.channelsHelp")}</small>
        <div className="tvChannelEdit">
          {settings.channels.map((c, i) => (
            <div className="tvChannelRow" key={i}>
              <input aria-label={t("tv.channelName")} placeholder={t("tv.channelName")} value={c.name} maxLength={60} disabled={!canEdit} onChange={(e) => editChannel(i, { name: e.target.value })} />
              <input aria-label={t("tv.channelUrl")} placeholder={t("tv.channelUrl")} type="url" value={c.url} maxLength={600} disabled={!canEdit} onChange={(e) => editChannel(i, { url: e.target.value })} />
              <input aria-label={t("tv.channelLogo")} placeholder={t("tv.channelLogo")} type="url" value={c.logo} maxLength={500} disabled={!canEdit} onChange={(e) => editChannel(i, { logo: e.target.value })} />
              <select aria-label={t("tv.channelCategory")} value={c.category} disabled={!canEdit} onChange={(e) => editChannel(i, { category: e.target.value as TvChannel["category"] })}>{tvChannelCategories.map((k) => <option key={k} value={k}>{t(`tv.cat.${k}` as PmsKey)}</option>)}</select>
              {canEdit && <span className="tvInfoActions"><button type="button" className="secondaryButton" disabled={i === 0} onClick={() => moveChannel(i, -1)}>↑</button><button type="button" className="secondaryButton" disabled={i === settings.channels.length - 1} onClick={() => moveChannel(i, 1)}>↓</button><button type="button" className="secondaryButton" onClick={() => setChannels(settings.channels.filter((_, j) => j !== i))}>✕</button></span>}
              {c.url && !channelSource(c.url) && <small className="error">{t("tv.channelInvalid")}</small>}
              {c.url && channelSource(c.url) && <small className="muted">{channelSource(c.url)!.kind === "youtube" ? "YouTube" : channelSource(c.url)!.kind === "hls" ? "HLS (.m3u8)" : "Video"}</small>}
            </div>
          ))}
          {canEdit && <button type="button" className="secondaryButton" disabled={settings.channels.length >= MAX_TV_CHANNELS} onClick={() => setChannels([...settings.channels, { name: "", url: "", logo: "", category: "news" }])}>+ {t("tv.channelAdd")}</button>}
        </div>
        </Fold>
        {canEdit && <button type="button" disabled={busy} onClick={() => post({ action: "settings", settings }, t("tv.saved"))}>{t("tv.save")}</button>}
      </Fold>

      <Fold title={t("tv.screens")} count={screens.length} big anchor="tv-screens">
      <p className="muted">{t("tv.screensHelp")}</p>
      {screensTable}
      </Fold>
      {msg && <p className="notice" role="status">{msg}</p>}
      {canEdit && (dirty || msg === t("tv.saved")) && (
        <div className={`tvSaveBar${dirty ? "" : " done"}`} role="region" aria-label={t("tv.save")}>
          <span>{dirty ? t("tv.unsaved") : `✓ ${t("tv.saved")}`}</span>
          {dirty && <button type="button" disabled={busy} onClick={() => post({ action: "settings", settings }, t("tv.saved"))}>{t("tv.save")}</button>}
        </div>
      )}

      <Fold card title={t(power.plugUse === "fridge" ? "tv.fridgeTitle" : "tv.powerTitle")}>
        <small>{t(power.plugUse === "fridge" ? "tv.fridgeHelp" : "tv.powerHelp")}</small>
        <div className="tvAdminChecks"><label className="inline">{t("tv.plugUse")} <select value={power.plugUse} disabled={!canEdit} onChange={(e) => setPower({ ...power, plugUse: e.target.value === "fridge" ? "fridge" : "tv" })}>
          <option value="tv">{t("tv.plugUse_tv")}</option><option value="fridge">{t("tv.plugUse_fridge")}</option></select></label></div>
        {/* v178: the fridges have their own list (not the TV screens table). */}
        {power.plugUse === "fridge" && <div className="tableWrap"><table className="tvFridges">
          <thead><tr><th>{t("tv.room")}</th><th>🧊 {t("tv.fridgePlug")}</th></tr></thead>
          <tbody>{screens.map((s) => <tr key={s.room_id}><td><b>{s.room_code}</b><small>{s.room_type}</small></td><td><div className="tvPlug">{plugCell(s)}
            {plugStates[s.room_id]?.power != null && <small className="muted">{Math.round(plugStates[s.room_id].power!)} W</small>}
            {s.fridge_alert_at != null && <small className="debit">⚠️ {t("tv.fridgeFault")}</small>}</div></td></tr>)}</tbody>
        </table></div>}
        <div className="tvAdminChecks"><label className="inline"><input type="checkbox" checked={power.enabled} disabled={!canEdit} onChange={(e) => setPower({ ...power, enabled: e.target.checked })} /> <b>{t("tv.powerEnabled")}</b></label></div>
        <div className="tvAdminGrid">
          <label>{t("tv.shellyServer")}<input value={power.server.replace(/^https:\/\//, "")} placeholder="shelly-123-eu.shelly.cloud" maxLength={120} disabled={!canEdit} onChange={(e) => setPower({ ...power, server: e.target.value })} /></label>
          <label>{t("tv.shellyKey")}<input type="password" autoComplete="off" value={authKey} placeholder={hasKey ? t("tv.shellyKeySaved") : ""} maxLength={400} disabled={!canEdit} onChange={(e) => setAuthKey(e.target.value)} /></label>
          <label>{t("tv.powerOnTime")}<input type="time" value={power.onTime} disabled={!canEdit} onChange={(e) => setPower({ ...power, onTime: e.target.value })} /></label>
        </div>
        <div className="tvAdminChecks">
          <label className="inline"><input type="checkbox" checked={power.autoOn} disabled={!canEdit} onChange={(e) => setPower({ ...power, autoOn: e.target.checked })} /> {t("tv.powerAutoOn")}</label>
          <label className="inline"><input type="checkbox" checked={power.autoOff} disabled={!canEdit} onChange={(e) => setPower({ ...power, autoOff: e.target.checked })} /> {t("tv.powerAutoOff")}</label>
        </div>
        {power.plugUse !== "fridge" && <div className="tvAdminChecks"><label className="inline"><input type="checkbox" checked={power.allowCycle} disabled={!canEdit} onChange={(e) => setPower({ ...power, allowCycle: e.target.checked })} /> {t("tv.allowCycle")}</label></div>}
        <small>{t("tv.shellyWhere")}</small>
        <div className="tvInfoAdd">
          {canEdit && <button type="button" disabled={busy} onClick={() => void savePower()}>{t("tv.save")}</button>}
          <button type="button" className="secondaryButton" disabled={busy || !powerReady} onClick={() => void checkPlugs()}>{t("tv.plugCheck")}</button>
        </div>
      </Fold>

      <Fold card title={t("tv.appTitle")}>
        <ol>{["tv.app1", "tv.app2", "tv.app3", "tv.app4", "tv.app5", "tv.app6"].map((k) => <li key={k}>{t(k as Parameters<typeof t>[0])}</li>)}</ol>
      </Fold>

      <Fold card title={t("tv.setupTitle")}>
        <ol>{["tv.setup1", "tv.setup2", "tv.setup3", "tv.setup4", "tv.setup5", "tv.setup6"].map((k) => <li key={k}>{t(k as Parameters<typeof t>[0])}</li>)}</ol>
      </Fold>
    </div>
  );
}

