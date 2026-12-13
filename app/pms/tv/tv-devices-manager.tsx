"use client";
// v207: PMS → Corali TV → «Τηλεοράσεις (Corali TV 1.22)» — install window, TVs waiting (identify → fingerprint on the
// TV and here → «Ταιριάζει» → room → «Καταχώριση»), installed TVs (move / replace / disconnect), model profiles and
// their per-firmware capability evidence (a PASS counts only after a second admin approves it). Nothing here changes a TV.
import { useCallback, useEffect, useState } from "react";
import { Fold } from "./fold";

type Cap = { name: string; critical: boolean; state: string; mechanism: string | null; reason: string };
type Fp = { shape: string; colour: string; hex: string; el: string };
type Device = {
  deviceId: string; status: string; room: string | null; screenId: number | null; model: string; firmware: string; android: string; app: number | null;
  attestation: string; keySecurity: string; ip: string; createdAt: number; lastSeenAt: number; profile: string | null; caps: Cap[]; fingerprint: Fp[] | null;
  identifyRequestedAt: number | null; identifyAckAt: number | null; correlation: string | null; correlatedAt: number | null; maybeReinstallOf: string[];
  events: { kind: string; at: number; who: string | null; detail: string }[];
  firmwareChange: { from: string; to: string; at: number } | null;
  trials?: Record<string, number>; trialCaps?: string[];
};
type Evidence = { id: number; capability: string; mechanism: string; firmware: string; result: string; method: string; at: number; by: string; byId: string; approvedAt: number | null; approvedBy: string | null; approvalMode?: string; proof?: string; review?: string };
type Profile = { id: number; label: string; match: string; evidence: Evidence[] };
type Data = { window: { expiresAt: number; maxDevices: number; registered: number } | null; screens: { screenId: number; room: string; hasTv: boolean; tvKind: string | null }[]; devices: Device[]; profiles: Profile[]; capabilities: { name: string; mechanisms: string[] }[] };

const T = {
  title: "Συσκευές τηλεόρασης — εγκατάσταση, μοντέλα, αποδεικτικά",
  help: "Η TV κατεβάζει την εφαρμογή από τον κοινό σύνδεσμο του ξενοδοχείου και δηλώνεται μόνη της — μόνο όσο είναι ανοιχτό ένα παράθυρο εγκατάστασης. Καμία πληκτρολόγηση στην TV, κανένας κωδικός στην οθόνη του πελάτη. Η καταχώριση σε δωμάτιο γίνεται μόνο εδώ, αφού επιβεβαιώσετε μπροστά στην ίδια την TV ότι τα σύμβολα ταιριάζουν.",
  window: "Παράθυρο εγκατάστασης", windowOpen: "Ανοιχτό έως {t} · {n}/{m} TV", windowClosed: "Κλειστό — καμία νέα TV δεν μπορεί να δηλωθεί", open: "Νέα εγκατάσταση TV", close: "Κλείσιμο", minutes: "λεπτά", devices: "TV",
  pending: "Νέες TV σε αναμονή", none: "Καμία", identify: "Αναγνώριση", identifyHelp: "Πατήστε «Αναγνώριση»: η TV δείχνει για 60″ τα σύμβολα. Αν είναι ίδια με αυτά εδώ, πατήστε «Ταιριάζει».",
  waitingAck: "περιμένει την TV…", match: "Ταιριάζει", matched: "✓ επιβεβαιώθηκε μπροστά στην TV", room: "Δωμάτιο", register: "Καταχώριση", reject: "Απόρριψη",
  replaceQ: "Το δωμάτιο {r} έχει ήδη TV. Να αντικατασταθεί; Η παλιά δεν θα έχει πλέον πρόσβαση.", reinstall: "πιθανή επανεγκατάσταση της TV του δωματίου",
  fwChanged: "⚠ Η TV άλλαξε firmware στις {t} (πιθανότατα αυτόματη ενημέρωση): {a} → {b}. Όλες οι επαληθευμένες δυνατότητες απενεργοποιήθηκαν μέχρι νέο έλεγχο/απόδειξη για το νέο firmware.", fwAck: "Ελέγχθηκε",
  installed: "Εγκατεστημένες TV", move: "Αλλαγή δωματίου", replace: "Αντικατάσταση", disconnect: "Αποσύνδεση", disconnectQ: "Η TV {d} αποσυνδέεται οριστικά: χάνει αμέσως κάθε πρόσβαση στο δωμάτιο {r}. Συνέχεια;",
  seen: "τελευταία επαφή", attestation: "Πιστοποίηση υλικού", caps: "Δυνατότητες", history: "Ιστορικό", profiles: "Προφίλ μοντέλων (αποδεικτικά ανά firmware)",
  record: "Καταγραφή αποτελέσματος δοκιμής", approve: "Έγκριση (δεύτερος admin ή κεντρικός διαχειριστής με επαλήθευση)",
  stepUp: "Επαλήθευση κεντρικού διαχειριστή (ζητείται σε κάθε ενέργεια εδώ και καταγράφεται)", stepPw: "Κωδικός σύνδεσης", stepCode: "Κωδικός 2FA (αν έχετε)",
  ownerVerified: "κεντρικός διαχειριστής με επαλήθευση",
  testedBtn: "✓ Δοκιμάστηκε σε αυτή την TV και δούλεψε", testedHelp: "Επιβεβαίωση με τον κωδικό σας (καταγράφεται):", testedOk: "Επιβεβαίωση", cancel: "Άκυρο",
  trialBtn: "▶ Δοκιμή σε αυτή την TV (15′)", trialHelp: "Έναρξη δοκιμής 15 λεπτών μόνο για αυτή την TV — επαλήθευση με τον κωδικό σας (καταγράφεται):", trialStart: "Έναρξη",
  trialOn: "Δοκιμή ενεργή έως {t}. Στον πίνακα των δωματίων: {what}. Μετά πατήστε:", trialWhat_settings_lock: "πατήστε «Ξεκλείδωμα», περιμένετε «✓ εκτελέστηκε», μετά «Κλείδωμα» και ξανά «✓ εκτελέστηκε»", trialWhat_volume_control: "αλλάξτε την ένταση δύο φορές σε διαφορετική τιμή και περιμένετε «✓ εκτελέστηκε»", trialWhat_standby: "με την οθόνη ΑΝΑΜΜΕΝΗ πατήστε «Σβήσιμο» και περιμένετε «✓ εκτελέστηκε» (χρειάζεται μετρημένη αλλαγή αναμμένη → σβηστή)", trialWhat_factory_menu: "με την TV αναμμένη πατήστε «Factory Menu» στην οθόνη του δωματίου και περιμένετε «✓ εκτελέστηκε» (το μενού ήρθε μπροστά) — μην αλλάξετε τίποτα μέσα· Πίσω για έξοδο", trialWhat_wake: "με την οθόνη ΣΒΗΣΤΗ (από το PMS) πατήστε «Άναμμα» και περιμένετε «✓ εκτελέστηκε» (χρειάζεται μετρημένη αλλαγή σβηστή → αναμμένη)",
  e_NO_TRIAL: "Δεν τρέχει δοκιμή για αυτή τη λειτουργία — πατήστε πρώτα «Δοκιμή»", e_NO_EXECUTED_COMMAND: "Η TV δεν έχει δείξει ακόμη πραγματική αλλαγή στη δοκιμή (π.χ. ξεκλείδωμα ΚΑΙ κλείδωμα) — ακολουθήστε τις οδηγίες της δοκιμής", e_ROOM_OCCUPIED: "Υπάρχει επισκέπτης στο δωμάτιο — η δοκιμή γίνεται μόνο σε άδειο δωμάτιο", e_UNSUPPORTED: "Δεν υποστηρίζεται σε αυτό το μοντέλο", e_BINDING_CHANGED: "Η TV άλλαξε δωμάτιο — ανανεώστε τη σελίδα",
  e_TRIAL_NOT_ALLOWED: "Αυτή η λειτουργία δεν δοκιμάζεται από εδώ", e_OWNER_VERIFICATION_REQUIRED: "Μόνο ο κεντρικός διαχειριστής με επαλήθευση", e_NOT_REPORTED: "Η TV δεν δηλώνει αυτή τη λειτουργία με δικαίωμα (π.χ. λείπει άδεια στην TV)", e_ALREADY_VERIFIED: "Είναι ήδη επαληθευμένη", e_ALL_USERS_CHECK_REQUIRED: "Η δοκιμή πέτυχε, αλλά η εφαρμογή της TV (έως 1.25) κλειδώνει μόνο τον χρήστη Android 0 — η επαλήθευση θα γίνει με την 1.26 που ελέγχει όλους τους χρήστες", e_NOT_ACTIVE: "Η TV δεν είναι ενεργή", e_NO_PROFILE: "Δεν υπάρχει προφίλ για αυτό το μοντέλο", e_INVALID_INPUT: "Μη έγκυρα στοιχεία",
  testedDone: "Καταχωρίστηκε", testedPending: "Καταχωρίστηκε — περιμένει έγκριση από δεύτερο διαχειριστή",
  e_SELFCHECK_RUNNING: "Γίνεται αυτόματος έλεγχος σε αυτή την TV — περιμένετε να τελειώσει και μετά αλλάξτε δωμάτιο", e_TV_UNLOCKED: "Οι ρυθμίσεις της TV είναι ξεκλείδωτες — πατήστε πρώτα «Κλείδωμα» στο δωμάτιο και μετά αλλάξτε δωμάτιο", e_SECOND_FACTOR_NOT_ENABLED: "Ενεργοποιήστε πρώτα τον κωδικό 2FA στο προφίλ σας",
  disconnectForceQ: "Η τηλεόραση μπορεί να είναι ξεκλείδωτη. Αν την αποσυνδέσετε τώρα, το PMS δεν θα μπορεί να την κλειδώσει (κλειδώνει μόνη της σε λίγα λεπτά). Αποσύνδεση ούτως ή άλλως;",
  e_STEP_UP_REQUIRED: "Γράψτε τον κωδικό σύνδεσης για επαλήθευση", e_STEP_UP_FAILED: "Λάθος κωδικός ή 2FA", e_SECOND_FACTOR_REQUIRED: "Χρειάζεται και ο κωδικός 2FA", e_TOTP_REPLAYED: "Ο κωδικός 2FA χρησιμοποιήθηκε ήδη — περιμένετε τον επόμενο κωδικό",
  e_STEP_UP_LOCKED: "Πολλές λάθος προσπάθειες — δοκιμάστε ξανά σε 15 λεπτά", e_SECOND_ADMIN_REQUIRED: "Χρειάζεται δεύτερος διαχειριστής (ή ο κεντρικός διαχειριστής με επαλήθευση)", e_PHYSICAL_EVIDENCE_REQUIRED: "Δεν εγκρίνεται: χωρίς πραγματική TV ή αναφορά στα φυσικά αποδεικτικά (ποτέ VERIFIED από emulator ή δήλωση)", revokeCap: "Ανάκληση", firmware: "Firmware (build fingerprint)", method: "Μέθοδος / τι δοκιμάστηκε", result: "Αποτέλεσμα",
  failed: "Δεν έγινε", unknownModel: "άγνωστο μοντέλο — ασφαλείς προεπιλογές",
  s_SUPPORTED_VERIFIED: "✓ Επαληθευμένη", s_SUPPORTED_UNVERIFIED: "Ανεπιβεβαίωτη", s_UNSUPPORTED: "Δεν υποστηρίζεται", s_NEEDS_STAFF: "Χειροκίνητα (προσωπικό)",
  a_HARDWARE_VERIFIED: "✓ υλικό (Google)", a_SOFTWARE: "λογισμικό", a_NONE: "δεν παρέχεται", a_INVALID: "⚠ άκυρη",
  c_volume_control: "Ήχος", c_settings_lock: "Κλείδωμα ρυθμίσεων", c_standby: "Standby", c_wake: "Αφύπνιση", c_power_control: "Ρεύμα", c_privacy_cleanup: "Καθαρισμός στο check-out", c_app_update: "Ενημέρωση εφαρμογής", c_factory_menu: "Factory / Design Menu",
} as Record<string, string>;
const at = (ms: number | null) => (ms ? new Date(ms).toLocaleString("el-GR", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "Europe/Athens" }) : "—");

function Fingerprint({ fp }: { fp: Fp[] }) {
  return <div className="tv2Fp" aria-label={fp.map((f) => `${f.shape} ${f.el}`).join(", ")}>{fp.map((f, i) => <span key={i} style={{ color: f.hex }} title={f.el}>{f.shape}</span>)}</div>;
}

export function TvDevicesManager({ canAdmin, isOwner = false, roomCode }: { canAdmin: boolean; isOwner?: boolean; roomCode?: string }) {
  const [data, setData] = useState<Data | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const [room, setRoom] = useState<Record<string, number>>({});
  const [win, setWin] = useState({ minutes: 30, maxDevices: 2 });
  // v207: the central administrator's verification — sent with ONE profile / evidence action and then cleared
  const [step, setStep] = useState({ password: "", code: "" });
  const [tested, setTested] = useState<{ deviceId: string; capability: string } | null>(null);
  const postProfile = async (url: string, body: unknown) => { const d = await post(url, { ...(body as object), stepUp: step.password ? step : undefined }); setStep({ password: "", code: "" }); return d; };
  const load = useCallback(async () => { try { const d = await (await fetch("/api/pms/tv-devices", { cache: "no-store" })).json(); if (d.ok) setData(d); } catch { /* next tick */ } }, []);
  useEffect(() => { queueMicrotask(() => void load()); const id = window.setInterval(() => void load(), 5000); return () => window.clearInterval(id); }, [load]);
  async function post(url: string, body: unknown) {
    setBusy(true); setMsg("");
    try {
      const d = await (await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json().catch(() => ({}));
      if (d.ok) setData(d); else setMsg(T[`e_${d.error}`] ?? `${T.failed}${d.error ? ` (${d.error})` : ""}`);
      return d;
    } finally { setBusy(false); }
  }
  if (!data) return null;
  const pending = data.devices.filter((d) => d.status === "PENDING");
  const installed = data.devices.filter((d) => d.status === "ACTIVE");
  const capLabel = (n: string) => T[`c_${n}`] ?? n;
  const deviceFolds = (list: typeof installed) => list.map((d) => (
        <Fold key={d.deviceId} title={`${d.room ?? "?"} · ${d.model}${d.firmwareChange ? " · ⚠ firmware" : ""}`}>
          {d.firmwareChange && <p className="debit">{T.fwChanged.replace("{t}", at(d.firmwareChange.at)).replace("{a}", d.firmwareChange.from.slice(-40) || "—").replace("{b}", d.firmwareChange.to.slice(-40) || "—")}
            {canAdmin && <>{" "}<button type="button" className="secondaryButton" disabled={busy} onClick={() => void post("/api/pms/tv-devices", { action: "ack_firmware", deviceId: d.deviceId })}>{T.fwAck}</button></>}</p>}
          <small className="muted">{d.firmware} · Android {d.android} · v{d.app ?? "?"} · {T.seen} {at(d.lastSeenAt)} · {T.attestation}: {T[`a_${d.attestation}`] ?? d.attestation} · {d.profile ?? T.unknownModel}</small>
          <div className="tableWrap"><table><thead><tr><th>{T.caps}</th><th></th><th></th></tr></thead>
            <tbody>{d.caps.map((c) => <tr key={c.name}><td>{capLabel(c.name)}</td><td className={c.state === "SUPPORTED_VERIFIED" ? "credit" : "muted"}>{T[`s_${c.state}`] ?? c.state}{c.mechanism ? ` · ${c.mechanism}` : ""}</td><td><small className="muted">{c.reason}</small>
              {/* v207: the physical test from the device card (central administrator only) — app_update (already run by the pilot)
                  is confirmed at once; volume / settings lock / standby / wake first get a 15′ owner-verified trial and «✓ δούλεψε»
                  needs a real change measured by the TV (scripts/tv2.mjs trialProof). Cleanup has no trial. */}
              {canAdmin && isOwner && c.state !== "SUPPORTED_VERIFIED" && (c.reason.startsWith("δηλώνεται από την TV") || c.reason.startsWith("επαληθευμένο μόνο σε άλλο firmware") || c.reason.startsWith("επαληθευμένο με ")) && (c.name === "app_update" || (d.trialCaps ?? []).includes(c.name)) && (() => {
                const trialUntil = d.trials?.[c.name] ?? 0;
                const needsTrial = c.name !== "app_update" && !(trialUntil > Date.now());
                const open = tested?.deviceId === d.deviceId && tested.capability === c.name;
                const close = () => { setTested(null); setStep({ password: "", code: "" }); };
                const stepInputs = <>
                  <input type="password" autoComplete="current-password" placeholder={T.stepPw} value={step.password} onChange={(e) => setStep({ ...step, password: e.target.value })} />{" "}
                  <input inputMode="numeric" autoComplete="one-time-code" placeholder={T.stepCode} value={step.code} onChange={(e) => setStep({ ...step, code: e.target.value })} />{" "}</>;
                if (needsTrial) return open
                  ? <div className="inline"><small>{T.trialHelp}</small>{" "}{stepInputs}
                      <button type="button" disabled={busy || !step.password} onClick={async () => { const r = await postProfile("/api/pms/tv-profiles", { action: "start_trial", deviceId: d.deviceId, capability: c.name }) as { ok?: boolean }; if (r?.ok) setTested(null); }}>{T.trialStart}</button>{" "}
                      <button type="button" className="secondaryButton" onClick={close}>{T.cancel}</button>{msg && <>{" "}<small className="debit">{msg}</small></>}</div>
                  : <>{" "}<button type="button" className="secondaryButton" disabled={busy} onClick={() => setTested({ deviceId: d.deviceId, capability: c.name })}>{T.trialBtn}</button></>;
                return <>{trialUntil > Date.now() && <div><small className="credit">{T.trialOn.replace("{t}", at(trialUntil)).replace("{what}", T[`trialWhat_${c.name}`] ?? "")}</small></div>}
                  {open
                    ? <div className="inline"><small>{T.testedHelp}</small>{" "}{stepInputs}
                        <button type="button" disabled={busy || !step.password} onClick={async () => { const r = await postProfile("/api/pms/tv-profiles", { action: "confirm_test", deviceId: d.deviceId, capability: c.name, note: `app v${d.app ?? "?"}` }) as { ok?: boolean }; if (r?.ok) setTested(null); }}>{T.testedOk}</button>{" "}
                        <button type="button" className="secondaryButton" onClick={close}>{T.cancel}</button>{msg && <>{" "}<small className="debit">{msg}</small></>}</div>
                    : <>{" "}<button type="button" className="secondaryButton" disabled={busy} onClick={() => setTested({ deviceId: d.deviceId, capability: c.name })}>{T.testedBtn}</button></>}</>;
              })()}</td></tr>)}</tbody>
          </table></div>
          {canAdmin && <p className="inline">
            <select value={room[d.deviceId] ?? ""} onChange={(e) => setRoom({ ...room, [d.deviceId]: Number(e.target.value) })} aria-label={T.room}>
              <option value="">{T.room}…</option>{data.screens.filter((s) => !s.hasTv).map((s) => <option key={s.screenId} value={s.screenId}>{s.room}</option>)}
            </select>{" "}
            <button type="button" className="secondaryButton" disabled={busy || !room[d.deviceId]} onClick={() => void post("/api/pms/tv-devices", { action: "move", deviceId: d.deviceId, screenId: room[d.deviceId] })}>{T.move}</button>{" "}
            <button type="button" className="secondaryButton" disabled={busy} onClick={() => { if (window.confirm(T.disconnectQ.replace("{d}", d.model).replace("{r}", d.room ?? "?"))) void post("/api/pms/tv-devices", { action: "revoke", deviceId: d.deviceId }).then((r) => { if ((r?.error === "TV_UNLOCKED" || r?.error === "SELFCHECK_RUNNING") && window.confirm(T.disconnectForceQ)) void post("/api/pms/tv-devices", { action: "revoke", deviceId: d.deviceId, force: true }); }); }}>{T.disconnect}</button>
          </p>}
          <Fold title={T.history}><ul>{d.events.map((e, i) => <li key={i}><small>{at(e.at)} · {e.kind}{e.who ? ` · ${e.who}` : ""}</small></li>)}</ul></Fold>
        </Fold>
      ));
  const profileBoxes = (list: Profile[]) => <>
    {canAdmin && <p className="inline"><small>{T.stepUp}</small>{" "}
      <input type="password" autoComplete="current-password" placeholder={T.stepPw} value={step.password} onChange={(e) => setStep({ ...step, password: e.target.value })} />{" "}
      <input inputMode="numeric" autoComplete="one-time-code" placeholder={T.stepCode} value={step.code} onChange={(e) => setStep({ ...step, code: e.target.value })} /></p>}
    {list.map((p) => <ProfileBox key={p.id} p={p} caps={data.capabilities} canAdmin={canAdmin} busy={busy} post={postProfile} capLabel={capLabel} />)}</>;
  // owner 2/12/2026: inside a room's own TV screen — only this room's TV (identity, capabilities, tests, move / disconnect,
  // history) and the evidence of its model
  if (roomCode) {
    const mine = installed.filter((d) => d.room === roomCode);
    if (!mine.length) return <p className="muted">Καμία TV v207 καταχωρισμένη σε αυτό το δωμάτιο.</p>;
    return <div>{msg && <p className="debit">{msg}</p>}{deviceFolds(mine)}
      <Fold title={T.profiles} count={data.profiles.filter((p) => mine.some((d) => d.profile === p.label)).length}><p className="debit"><small>⚠ Τα αποδεικτικά, οι εγκρίσεις και οι ανακλήσεις εδώ αφορούν το ΜΟΝΤΕΛΟ — επηρεάζουν όλες τις TV αυτού του μοντέλου / firmware σε όλα τα δωμάτια.</small></p>{profileBoxes(data.profiles.filter((p) => mine.some((d) => d.profile === p.label)))}</Fold></div>;
  }
  return (
    <Fold card title={T.title} anchor="tv-devices" count={pending.length || undefined}>
      <small className="muted">{T.help}</small>
      {msg && <p className="debit">{msg}</p>}
      <h3>{T.window}</h3>
      {data.window ? <p className="credit">{T.windowOpen.replace("{t}", at(data.window.expiresAt)).replace("{n}", String(data.window.registered)).replace("{m}", String(data.window.maxDevices))}
        {canAdmin && <>{" "}<button type="button" className="secondaryButton" disabled={busy} onClick={() => void post("/api/pms/tv-devices", { action: "close_window" })}>{T.close}</button></>}</p>
        : <p className="muted">{T.windowClosed}</p>}
      {canAdmin && !data.window && <p className="inline">
        <input type="number" min={5} max={120} value={win.minutes} onChange={(e) => setWin({ ...win, minutes: Number(e.target.value) })} style={{ width: "5em" }} aria-label={T.minutes} /> {T.minutes}{" "}
        <input type="number" min={1} max={10} value={win.maxDevices} onChange={(e) => setWin({ ...win, maxDevices: Number(e.target.value) })} style={{ width: "4em" }} aria-label={T.devices} /> {T.devices}{" "}
        <button type="button" className="primaryAction" disabled={busy} onClick={() => void post("/api/pms/tv-devices", { action: "open_window", ...win })}>{T.open}</button></p>}

      <h3>{T.pending}</h3>
      {pending.length === 0 ? <p className="muted">{T.none}</p> : <small className="muted">{T.identifyHelp}</small>}
      {pending.map((d) => {
        const target = room[d.deviceId];
        const tgt = data.screens.find((s) => s.screenId === target);
        return (
          <div key={d.deviceId} className="tv2Card">
            <b>{d.model}</b> <small className="muted">· {d.firmware} · Android {d.android} · v{d.app ?? "?"} · {d.ip} · {at(d.createdAt)}</small><br />
            <small>{T.attestation}: {T[`a_${d.attestation}`] ?? d.attestation}{d.profile ? ` · ${d.profile}` : ` · ${T.unknownModel}`}</small>
            {d.maybeReinstallOf.length > 0 && <><br /><small className="debit">⚠ {T.reinstall}: {d.maybeReinstallOf.join(", ")}</small></>}
            {d.fingerprint && <Fingerprint fp={d.fingerprint} />}
            {canAdmin && <div className="inline">
              <button type="button" className="secondaryButton" disabled={busy} onClick={() => void post("/api/pms/tv-devices", { action: "identify", deviceId: d.deviceId })}>{T.identify}</button>{" "}
              {d.identifyRequestedAt && !d.identifyAckAt && <small className="muted">{T.waitingAck}</small>}
              {d.identifyAckAt && d.correlation !== "VISUAL_MATCH" && <button type="button" className="secondaryButton" disabled={busy} onClick={() => void post("/api/pms/tv-devices", { action: "confirm_match", deviceId: d.deviceId })}>{T.match}</button>}
              {d.correlation === "VISUAL_MATCH" && <>
                <small className="credit">{T.matched}</small>{" "}
                <select value={target ?? ""} onChange={(e) => setRoom({ ...room, [d.deviceId]: Number(e.target.value) })} aria-label={T.room}>
                  <option value="">{T.room}…</option>{data.screens.map((s) => <option key={s.screenId} value={s.screenId}>{s.room}{s.hasTv ? ` (TV ${s.tvKind})` : ""}</option>)}
                </select>{" "}
                <button type="button" disabled={busy || !target} onClick={() => {
                  if (tgt?.hasTv && !window.confirm(T.replaceQ.replace("{r}", tgt.room))) return;
                  void post("/api/pms/tv-devices", { action: "approve", deviceId: d.deviceId, screenId: target, replace: Boolean(tgt?.hasTv) });
                }}>{T.register}</button>
              </>}{" "}
              <button type="button" className="secondaryButton" disabled={busy} onClick={() => void post("/api/pms/tv-devices", { action: "reject", deviceId: d.deviceId })}>{T.reject}</button>
            </div>}
          </div>
        );
      })}

      <h3>{T.installed}</h3>
      {installed.length === 0 && <p className="muted">{T.none}</p>}
      {deviceFolds(installed)}

      <Fold title={T.profiles} count={data.profiles.length}>{profileBoxes(data.profiles)}</Fold>
    </Fold>
  );
}

function ProfileBox({ p, caps, canAdmin, busy, post, capLabel }: { p: Profile; caps: { name: string; mechanisms: string[] }[]; canAdmin: boolean; busy: boolean; post: (u: string, b: unknown) => Promise<unknown>; capLabel: (n: string) => string }) {
  const [f, setF] = useState({ capability: caps[0]?.name ?? "", mechanism: caps[0]?.mechanisms[0] ?? "", buildFingerprint: "", result: "PASS", method: "", evidenceRef: "" });
  const mechs = caps.find((c) => c.name === f.capability)?.mechanisms ?? [];
  return (
    <div className="tv2Card">
      <b>{p.label}</b> <small className="muted">({p.match})</small>
      {p.evidence.length === 0 ? <p className="muted"><small>Καμία απόδειξη — όλες οι δυνατότητες ανενεργές.</small></p> : (
        <div className="tableWrap"><table><tbody>{p.evidence.map((e) => (
          <tr key={e.id}><td>{capLabel(e.capability)} · {e.mechanism}</td><td><small>{e.firmware}</small></td><td className={e.result === "PASS" ? "credit" : "debit"}>{e.result}</td>
            <td><small>{e.method} · {e.by} · {at(e.at)}{e.approvedAt ? ` · ✓ ${e.approvedBy ?? ""} ${at(e.approvedAt)}${e.approvalMode === "owner_verified" ? ` (${T.ownerVerified})` : ""}` : ""}</small>
              {e.proof && <><br /><small className="muted">{e.proof}</small></>}{e.review && <><br /><small className="muted">{e.review}</small></>}
              {canAdmin && e.result === "PASS" && !e.approvedAt && <>{" "}<button type="button" className="secondaryButton" disabled={busy} onClick={() => void post("/api/pms/tv-profiles", { action: "approve_evidence", id: e.id })}>{T.approve}</button></>}
              {canAdmin && e.result === "PASS" && e.approvedAt && caps.some((c) => c.name === e.capability && c.mechanisms.includes(e.mechanism)) && <>{" "}<button type="button" className="secondaryButton" disabled={busy} onClick={() => void post("/api/pms/tv-profiles", { action: "revoke_capability", profileId: p.id, capability: e.capability, mechanism: e.mechanism, buildFingerprint: e.firmware })}>{T.revokeCap}</button></>}</td></tr>
        ))}</tbody></table></div>
      )}
      {canAdmin && <details><summary><small>{T.record}</small></summary><div className="inline">
        <select value={f.capability} onChange={(e) => setF({ ...f, capability: e.target.value, mechanism: caps.find((c) => c.name === e.target.value)?.mechanisms[0] ?? "" })}>{caps.map((c) => <option key={c.name} value={c.name}>{capLabel(c.name)}</option>)}</select>{" "}
        <select value={f.mechanism} onChange={(e) => setF({ ...f, mechanism: e.target.value })}>{mechs.map((m) => <option key={m} value={m}>{m}</option>)}</select>{" "}
        <input placeholder={T.firmware} value={f.buildFingerprint} onChange={(e) => setF({ ...f, buildFingerprint: e.target.value })} />{" "}
        <select value={f.result} onChange={(e) => setF({ ...f, result: e.target.value })} aria-label={T.result}><option>PASS</option><option>FAIL</option></select>{" "}
        <input placeholder={T.method} value={f.method} onChange={(e) => setF({ ...f, method: e.target.value })} />{" "}
        <input placeholder="Αποδεικτικά της φυσικής δοκιμής (φωτογραφίες / logs — πού βρίσκονται)" value={f.evidenceRef} onChange={(e) => setF({ ...f, evidenceRef: e.target.value })} />{" "}
        <button type="button" disabled={busy || !f.buildFingerprint || f.method.length < 3 || (f.result === "PASS" && f.evidenceRef.trim().length < 10)} onClick={() => { const { evidenceRef, ...rest } = f; void post("/api/pms/tv-profiles", { action: "record_evidence", profileId: p.id, ...rest, evidence: { evidenceRef } }); }}>{T.record}</button>
      </div></details>}
    </div>
  );
}
