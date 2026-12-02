"use client";
// v207 P6 (owner 2/12/2026): ONE card per room for daily TV management — works on a phone. It shows what the TV really
// reported (online, version, firmware, lock / volume / screen) and offers only the simple commands that are allowed for
// THAT TV: verified on its model + firmware, or in a running owner test. Every failure is shown with its cause and the
// next step — never a bare code. Nothing new on the server: the same routes as the detailed sections below.
import { useCallback, useEffect, useState } from "react";
import { Fold } from "./fold";
import type { ComponentProps } from "react";
import { TvManager } from "./tv-manager";
import { SoundManager } from "./sound-manager";
import { TvDevicesManager } from "./tv-devices-manager";
import { PrivacyManager } from "./privacy-manager";
import { TvIr } from "./tv-ir";

/** What the page gives so that each room's own TV screen holds every per-room Corali TV system (owner 2/12/2026). */
export type RoomEmbed = {
  tv: Omit<ComponentProps<typeof TvManager>, "room">;
  sound: { lang: string; canCommand: boolean; canPolicy: boolean };
  devices: { canAdmin: boolean; isOwner: boolean };
  privacy: { lang: string; canAdmin: boolean; canReview: boolean } | null;
  ir: { lang: ComponentProps<typeof TvIr>["lang"]; canSetup: boolean; canSwitch: boolean } | null;
};

type Cap = { name: string; state: string; mechanism: string | null; reason?: string };
type Device = { deviceId: string; status: string; room: string | null; model: string; firmware: string; app: number | null; lastSeenAt: number; caps: Cap[]; trials?: Record<string, number>; trialCaps?: string[]; firmwareChange?: { from: string; to: string; model: string; at: number } | null };
type Screen = { room_id: number; room_code: string; active: number; screen_seen_at: number | null; screen_interactive: number | null; app_version: number | null; volume_percent: number | null; volume_muted: number | null; menu_lock_state: string | null; lock_security_state?: string | null; lock_watch_error?: string | null; lock_watch_seen_at?: number | null; lock_degraded_reason?: string | null };
type Command = { room_id: number; command: string; status: string; error: string; created_at: number; finished_at: number | null; not_before: number | null; source: string; value?: number | null; id?: number; delivered_at?: number | null; result_volume?: number | null; result_muted?: number | null; result_text?: string; by?: string | null };

const ONLINE_MS = 90_000;
const app = (v: number | null) => (v === null ? "—" : v >= 11 ? `1.${v - 1}` : `v${v}`);
const at = (ms: number | null) => (ms ? new Date(ms).toLocaleString("el-GR", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "Europe/Athens" }) : "—");

const CMD: Record<string, string> = {
  SCREEN_ON: "Άναμμα οθόνης", SCREEN_OFF: "Σβήσιμο οθόνης", SHOW_WELCOME: "Καλωσόρισμα", MENU_LOCK: "Κλείδωμα ρυθμίσεων", MENU_UNLOCK: "Ξεκλείδωμα ρυθμίσεων",
  VOLUME_UP: "Ένταση +", VOLUME_DOWN: "Ένταση −", SET_VOLUME: "Ένταση", MUTE: "Σίγαση", UNMUTE: "Ήχος", OPEN_FACTORY_MENU: "Factory Menu", APP_UPDATE: "Ενημέρωση εφαρμογής", NETWORK_DIAGNOSTICS: "Διάγνωση δικτύου",
};
const STATUS: Record<string, string> = { PENDING: "περιμένει την TV", DELIVERED: "στάλθηκε — περιμένει απάντηση", EXECUTED: "✓ εκτελέστηκε", FAILED: "✗ δεν έγινε", TIMEOUT: "✗ η TV δεν απάντησε", UNVERIFIED: "? δεν επιβεβαιώθηκε", CANCELLED: "ακυρώθηκε" };
/** Cause → what to do next (plain Greek). Unknown codes still say what to do. */
const WHY: Record<string, string> = {
  CAPABILITY_NOT_VERIFIED: "Η λειτουργία δεν έχει επαληθευτεί σε αυτή την TV. Επόμενο: «Τηλεοράσεις (Corali TV v207)» → Εγκατεστημένες TV → «▶ Δοκιμή» (κεντρικός διαχειριστής).",
  ROOM_OCCUPIED: "Υπάρχει επισκέπτης — δεν ξεκλειδώνεται. Επόμενο: ξεκλείδωμα συντήρησης με αιτιολογία στην ενότητα «Ήχος και ρυθμίσεις».",
  SELF_ADB_PORT_CLOSED: "Το ADB της TV είναι κλειστό (π.χ. μετά από επανεκκίνηση). Επόμενο: ειδοποιήστε τον τεχνικό — δεν διορθώνεται από το PMS.",
  SELF_ADB_AUTH_REJECTED: "Η TV δεν έχει εγκρίνει το ADB της εφαρμογής. Επόμενο: τεχνικός μπροστά στην TV.",
  SELF_ADB_TIMEOUT: "Το ADB της TV δεν απάντησε. Επόμενο: δοκιμάστε ξανά σε 1′· αν επαναληφθεί, τεχνικός.",
  STATE_NOT_CONFIRMED: "Η TV δεν επιβεβαίωσε τη νέα κατάσταση. Επόμενο: δοκιμάστε ξανά· αν επαναληφθεί, τεχνικός.",
  STATE_PARTIAL: "Κλειδώθηκε μόνο εν μέρει (π.χ. άλλος χρήστης Android ανοιχτός). Επόμενο: δεν θεωρείται κλειδωμένη — τεχνικός.",
  USERS_UNREADABLE: "Δεν διαβάστηκαν όλοι οι χρήστες Android της TV. Επόμενο: δεν θεωρείται κλειδωμένη — τεχνικός.",
  USER_COMMAND_REFUSED: "Το Android αρνήθηκε την εντολή για κάποιον χρήστη. Επόμενο: τεχνικός.",
  HOTEL_MODE_ON: "Το εργοστασιακό Hotel Mode είναι ενεργό — δεν έγινε τίποτα. Επόμενο: τεχνικός.",
  HOTEL_MODE_CHANGED: "Άλλαξε το εργοστασιακό Hotel Mode — ελέγξτε αμέσως την TV.",
  FACTORY_MENU_NOT_SUPPORTED: "Αυτό το μοντέλο δεν έχει γνωστό Factory Menu που ανοίγει από το PMS.",
  SCREEN_IS_OFF: "Η οθόνη είναι σβηστή. Επόμενο: «Άναμμα» και ξανά.",
  TURNED_ON_BY_REMOTE: "Δεν την άναψε το PMS: άναψε από το τηλεχειριστήριο / Cast.",
  SUPERSEDED: "Αντικαταστάθηκε από νεότερη εντολή.",
  LOCK_APP_TOO_OLD: "Η εφαρμογή της TV είναι παλιά για κλείδωμα. Επόμενο: ενημέρωση εφαρμογής.",
  NO_SCREEN: "Δεν υπάρχει TV συνδεδεμένη σε αυτό το δωμάτιο.",
  TOO_MANY_ATTEMPTS: "Πολλές προσπάθειες — δοκιμάστε ξανά σε 15′.",
  ONE_ROOM_ONLY: "Το ξεκλείδωμα συντήρησης γίνεται σε ένα δωμάτιο τη φορά.",
  REASON_REQUIRED: "Χρειάζεται αιτιολογία για το ξεκλείδωμα συντήρησης (ενότητα «Ήχος και ρυθμίσεις»).",
  SELF_ADB_COMMAND_FAILED: "Το Android απέρριψε την εντολή. Επόμενο: τεχνικός.",
  SELF_ADB_TLS_REQUIRED: "Η TV ζητά άλλο είδος ADB. Επόμενο: τεχνικός.",
  SELF_ADB_PROTOCOL_ERROR: "Απρόσμενη απάντηση του ADB της TV. Επόμενο: δοκιμάστε ξανά· αν επαναληφθεί, τεχνικός.",
  ADB_NOT_TRUSTED: "Η TV δεν εμπιστεύεται πια το ADB της εφαρμογής. Επόμενο: τεχνικός μπροστά στην TV.",
  DEVICE_UNBOUND: "Η TV αποσυνδέθηκε από το δωμάτιο.",
};
const why = (code: string, status: string) => WHY[code] ?? (/^USER_NOT_READABLE_\d+$/.test(code) ? "Ένας χρήστης / προφίλ Android δεν διαβάζεται. Επόμενο: τεχνικός." : undefined) ?? (status === "TIMEOUT" ? "Η TV δεν απάντησε (εκτός δικτύου ή σβηστή). Επόμενο: ελέγξτε ότι είναι αναμμένη και στο Wi-Fi." : status === "UNVERIFIED" ? "Η TV απάντησε χωρίς απόδειξη αποτελέσματος. Επόμενο: ελέγξτε την TV." : code ? `Αιτία: ${code}. Επόμενο: τεχνικός.` : "");

type Row = { label: string; cap: string | null; value: string };
/** An unlock the PMS executed: the TV locks again by itself at the end of its window (the unlock's minutes). */
function relockText(s: Screen, c: Command | undefined): string {
  if (s.menu_lock_state !== "UNLOCKED" || !c || c.command !== "MENU_UNLOCK" || c.status !== "EXECUTED" || !c.finished_at) return "";
  return ` · κλειδώνει ξανά μόνη της έως ${at(c.finished_at + Math.min(c.value ?? 60, 1440) * 60_000)}`;
}
/** The profile protection as the card may show it: never «✓» from an old reading (5 min without a report = not confirmed now). */
function protection(s: Screen, now: number): string {
  const st = s.lock_security_state;
  if (!st || st === "NOT_MONITORED") return "δεν παρακολουθείται (χρειάζεται Corali TV 1.26)";
  if (st === "SECURITY_DEGRADED") return `⚠ SECURITY DEGRADED — ${DEGRADED[s.lock_degraded_reason ?? ""] ?? DEGRADED[s.lock_watch_error ?? ""] ?? "η προστασία δεν επιβεβαιώνεται"}. Επόμενο: τεχνικός· η TV συνεχίζει να κλειδώνει μόνη της όταν μπορεί.`;
  if (now > 0 && s.lock_watch_seen_at && now - s.lock_watch_seen_at > 5 * 60_000) return `δεν επιβεβαιώνεται τώρα (TV σε αναμονή ή εκτός σύνδεσης) · τελευταία επιβεβαίωση ${at(s.lock_watch_seen_at)}`;
  if (st === "PROTECTED") return "✓ όλοι οι χρήστες Android (προφίλ Google TV) κλειδωμένοι — έλεγχος από την TV κάθε λεπτό. Οι λογαριασμοί Google είναι χωριστό θέμα: μετρώνται στον έλεγχο check-out";
  if (st === "UNLOCKED") return "ξεκλείδωτη μετά από εντολή του PMS — κλειδώνει ξανά μόνη της στη λήξη";
  return st;
}
/**
 * Directive 2/12/2026 E (configuration integrity), from what the PMS already knows — nothing new on the TV:
 * UNKNOWN when the TV does not answer; DRIFT after a firmware / model change (OTA: the TV's verified capabilities are
 * already off until checked) or when the lock is not what Corali TV set; otherwise unchanged since verification.
 * Restoring touches only Corali TV's own changes: «Κλείδωμα» re-applies the lock; an unlock gives back only what the
 * app itself locked.
 */
function integrity(s: Screen, d: Device | null, online: boolean): string {
  if (!online) return "UNKNOWN — η TV δεν απαντά· δεν θεωρείται ούτε σωστή ούτε λάθος";
  if (!d) return "UNKNOWN — TV χωρίς ταυτότητα v207 (δεν συγκρίνεται)";
  if (d.firmwareChange) return `⚠ DRIFT — άλλαξε ${d.firmwareChange.model ? "μοντέλο / " : ""}firmware (ενημέρωση OTA, ${at(d.firmwareChange.at)}): οι επαληθευμένες λειτουργίες της απενεργοποιήθηκαν. Επόμενο: «Ελέγχθηκε» στις «Εγκατεστημένες TV» και νέα δοκιμή.`;
  if (s.lock_security_state === "SECURITY_DEGRADED") return "⚠ DRIFT — το κλείδωμα δεν είναι όπως το έβαλε η Corali TV (βλ. «Προστασία προφίλ»). Επαναφορά: «Κλείδωμα».";
  if (s.menu_lock_state === "PARTIAL") return "⚠ DRIFT — μερικώς κλειδωμένη. Επαναφορά: «Κλείδωμα» (επαναφέρει μόνο ό,τι αλλάζει η Corali TV).";
  if (!s.menu_lock_state || s.menu_lock_state === "UNKNOWN") return "UNKNOWN — η κατάσταση κλειδώματος δεν διαβάστηκε";
  return `✓ χωρίς αλλαγή — ίδιο μοντέλο και firmware (…${d.firmware.slice(-22)}), κλείδωμα όπως το έβαλε η Corali TV`;
}
const DEGRADED: Record<string, string> = { TV_OFFLINE: "η TV δεν επικοινωνεί (οθόνη αναμμένη)", WATCH_STALE: "ο έλεγχος της TV δεν έτρεξε πρόσφατα", USER_UNLOCKED: "ένας χρήστης / προφίλ Android είναι ξεκλείδωτος", STATE_UNKNOWN: "άγνωστη κατάσταση κλειδώματος", UNEXPECTED_UNLOCK: "ξεκλείδωτη χωρίς εντολή από το PMS", USERS_UNREADABLE: "δεν διαβάζονται οι χρήστες Android", USER_COMMAND_REFUSED: "το Android αρνήθηκε το κλείδωμα ενός χρήστη", STATE_NOT_CONFIRMED: "δεν επιβεβαιώθηκε το κλείδωμα", HOTEL_MODE_ON: "ενεργό εργοστασιακό Hotel Mode", WATCH_ERROR: "σφάλμα του τοπικού ελέγχου", SELF_ADB_PORT_CLOSED: "το ADB της TV είναι κλειστό", SELF_ADB_TIMEOUT: "το ADB της TV δεν απαντά", SELF_ADB_AUTH_REJECTED: "η TV δεν εμπιστεύεται το ADB της εφαρμογής", ADB_NOT_TRUSTED: "η TV δεν εμπιστεύεται το ADB της εφαρμογής", SELF_ADB_COMMAND_FAILED: "το Android απέρριψε εντολή" };

/** The physical test of one function, started and confirmed on the same card (owner 2/12/2026: one screen for everything). */
const TRIAL_LABEL: Record<string, string> = { settings_lock: "Κλείδωμα ρυθμίσεων", volume_control: "Ένταση", standby: "Σβήσιμο οθόνης", wake: "Άναμμα οθόνης" };
const TRIAL_DO: Record<string, string> = {
  settings_lock: "πατήστε «Ξεκλείδωμα» → «✓ εκτελέστηκε», μετά «Κλείδωμα» → «✓ εκτελέστηκε»",
  volume_control: "αλλάξτε την ένταση δύο φορές («Ένταση +» / «−») → «✓ εκτελέστηκε»",
  standby: "με την οθόνη αναμμένη πατήστε «Σβήσιμο» → «✓ εκτελέστηκε»",
  wake: "με την οθόνη σβηστή από το PMS πατήστε «Άναμμα» → «✓ εκτελέστηκε»",
};
const TRIAL_ERR: Record<string, string> = {
  NO_EXECUTED_COMMAND: "Η TV δεν έχει δείξει ακόμη μετρημένη αλλαγή — κάντε πρώτα τα βήματα της δοκιμής.", NO_TRIAL: "Δεν τρέχει δοκιμή — πατήστε πρώτα «▶ Δοκιμή».",
  ROOM_OCCUPIED: "Υπάρχει επισκέπτης — η δοκιμή γίνεται μόνο σε άδειο δωμάτιο.", STEP_UP_REQUIRED: "Γράψτε τον κωδικό σύνδεσης.", STEP_UP_FAILED: "Λάθος κωδικός ή 2FA.",
  SECOND_FACTOR_REQUIRED: "Χρειάζεται και ο κωδικός 2FA.", STEP_UP_LOCKED: "Πολλές λάθος προσπάθειες — ξανά σε 15′.", OWNER_VERIFICATION_REQUIRED: "Μόνο ο κεντρικός διαχειριστής.",
  ALREADY_VERIFIED: "Είναι ήδη επαληθευμένη.", NOT_REPORTED: "Η TV δεν δηλώνει αυτή τη λειτουργία.", UNSUPPORTED: "Δεν υποστηρίζεται σε αυτό το μοντέλο.",
};

export function RoomTvCards({ canSound, canScreen, canLock, isOwner = false, embed = null }: { canSound: boolean; canScreen: boolean; canLock: boolean; isOwner?: boolean; embed?: RoomEmbed | null }) {
  const [screens, setScreens] = useState<Screen[]>([]);
  const [commands, setCommands] = useState<Record<number, Command>>({});
  const [relocks, setRelocks] = useState<Record<number, number>>({});
  const [openRooms, setOpenRooms] = useState<Record<number, boolean>>({});
  const [history, setHistory] = useState<Record<number, Command[]>>({});
  const [step, setStep] = useState<{ key: string; password: string; code: string }>({ key: "", password: "", code: "" });
  const [devices, setDevices] = useState<Device[]>([]);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<Record<number, string>>({});
  const [now, setNow] = useState(0);
  const load = useCallback(async () => {
    try {
      const [s, d] = await Promise.all([fetch("/api/pms/tv/sound", { cache: "no-store" }).then((r) => r.json()), fetch("/api/pms/tv-devices", { cache: "no-store" }).then((r) => r.json())]);
      if (s.ok) { setScreens(s.screens ?? []); setCommands(s.commands ?? {}); setRelocks(s.relocks ?? {}); setHistory(s.history ?? {}); }
      if (d.ok) setDevices((d.devices ?? []).filter((x: Device) => x.status === "ACTIVE"));
      setNow(Date.now());
    } catch { /* next tick */ }
  }, []);
  useEffect(() => { queueMicrotask(() => void load()); const id = window.setInterval(() => void load(), 8000); return () => window.clearInterval(id); }, [load]);

  async function send(roomId: number, url: string, body: unknown) {
    setBusy(true); setMsg((m) => ({ ...m, [roomId]: "" }));
    try {
      const d = await (await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json().catch(() => ({}));
      const err = d.ok === false ? String(d.error ?? "") : d.results?.[roomId]?.error ? String(d.results[roomId].error) : "";
      setMsg((m) => ({ ...m, [roomId]: err ? why(err, "FAILED") || err : "Στάλθηκε — η κατάσταση ενημερώνεται μόλις απαντήσει η TV." }));
      void load();
    } finally { setBusy(false); }
  }

  /** Start / confirm a physical test from the card (central administrator, with password + 2FA; recorded). */
  async function trial(roomId: number, action: "start_trial" | "confirm_test", d: Device, capability: string) {
    setBusy(true); setMsg((m) => ({ ...m, [roomId]: "" }));
    try {
      const r = await (await fetch("/api/pms/tv-profiles", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action, deviceId: d.deviceId, capability, ...(action === "confirm_test" ? { note: `app v${d.app ?? "?"}` } : {}), stepUp: { password: step.password, code: step.code } }) })).json().catch(() => ({}));
      setStep({ key: "", password: "", code: "" });
      setMsg((m) => ({ ...m, [roomId]: r.ok ? (action === "start_trial" ? `Δοκιμή «${TRIAL_LABEL[capability]}» ξεκίνησε (15′): ${TRIAL_DO[capability]}.` : `✓ Καταγράφηκε η απόδειξη για «${TRIAL_LABEL[capability]}» (μετρημένη από την TV).`) : `✗ ${TRIAL_ERR[String(r.error)] ?? String(r.error ?? "αποτυχία")}` }));
      void load();
    } finally { setBusy(false); }
  }

  const visible = screens.filter((s) => s.active === 1 && (s.app_version !== null || devices.some((d) => d.room === s.room_code)));
  return (
    <Fold card title="Τηλεοράσεις δωματίων" anchor="tv-rooms" count={visible.length || undefined}>
      <small className="muted">Ένα δωμάτιο ανά γραμμή: πατήστε το βελάκι και όλες οι λειτουργίες της TV του δωματίου είναι μέσα — τηλεόραση, ήχος, κλειδώματα, καθαρισμός, δοκιμές, ιστορικό. Μόνο οι εντολές που επιτρέπονται σε κάθε TV (επαληθευμένες ή σε δοκιμή).</small>
      {visible.length === 0 && <p className="muted">Καμία TV με την εφαρμογή Corali TV.</p>}
      <div style={{ display: "flex", flexDirection: "column", gap: 10, marginTop: 8 }}>
        {visible.map((s) => {
          const d = devices.find((x) => x.room === s.room_code) ?? null;
          const online = s.screen_seen_at !== null && now - s.screen_seen_at <= ONLINE_MS;
          // allowed: a v207 TV only with the capability VERIFIED or in a running test; a v206 TV (no v207 identity) as before
          const allowed = (cap: string) => !d || d.caps.find((c) => c.name === cap)?.state === "SUPPORTED_VERIFIED" || (d.trials?.[cap] ?? 0) > now;
          const capText = (cap: string | null) => {
            if (!cap || !d) return "";
            const c = d.caps.find((x) => x.name === cap);
            if ((d.trials?.[cap] ?? 0) > now) return "δοκιμή σε εξέλιξη";
            return c?.state === "SUPPORTED_VERIFIED" ? "✓ VERIFIED (μετρημένη απόδειξη στην TV)" : c?.state === "UNSUPPORTED" ? "UNSUPPORTED — δεν υποστηρίζεται" : "UNKNOWN — μη επαληθευμένη στην TV";
          };
          const lock = s.menu_lock_state === "LOCKED" ? "🔒 κλειδωμένες" : s.menu_lock_state === "UNLOCKED" ? "🔓 ξεκλείδωτες" : s.menu_lock_state === "PARTIAL" ? "⚠ μερικώς κλειδωμένες" : "άγνωστο";
          const rows: Row[] = [
            { label: "Οθόνη", cap: "standby", value: !online ? "εκτός σύνδεσης" : s.screen_interactive === 1 ? "αναμμένη" : "σβηστή / standby" },
            { label: "Ρυθμίσεις", cap: "settings_lock", value: !s.lock_security_state || s.lock_security_state === "NOT_MONITORED" ? `${lock} (μόνο ο κύριος χρήστης Android)`
              : s.lock_security_state === "SECURITY_DEGRADED" ? "⚠ δεν επιβεβαιώνεται (βλ. «Προστασία προφίλ»)" : `${lock}${relockText(s, commands[s.room_id])}` },
            { label: "Προστασία προφίλ", cap: null, value: protection(s, now) },
            { label: "Ακεραιότητα ρυθμίσεων", cap: null, value: integrity(s, d, online) },
            { label: "Ένταση", cap: "volume_control", value: s.volume_percent === null ? "—" : `${s.volume_percent}%${s.volume_muted ? " (σίγαση)" : ""}` },
            { label: "Factory Menu", cap: null, value: d ? "δεν υποστηρίζεται από το PMS σε αυτή την TV" : "μόνο από την ενότητα «Ήχος και ρυθμίσεις»" },
            { label: "Καθαρισμός check-out", cap: "privacy_cleanup", value: d && d.caps.find((c) => c.name === "privacy_cleanup")?.state === "SUPPORTED_VERIFIED" ? "αυτόματος (επιβεβαιωμένος από την TV)" : "MANUAL CLEANUP REQUIRED — έλεγχος από το προσωπικό· η αποσύνδεση λογαριασμών δεν επιβεβαιώνεται αυτόματα" },
          ];
          const c = commands[s.room_id];
          const relock = relocks[s.room_id];
          const btn = (cap: string, label: string, need: boolean, onClick: () => void) =>
            <button key={label} type="button" className="secondaryButton" disabled={busy || !need || !online || !allowed(cap)} title={!need ? "Δεν έχετε δικαίωμα" : !allowed(cap) ? "Δεν έχει επαληθευτεί σε αυτή την TV" : !online ? "Η TV είναι εκτός σύνδεσης" : undefined} onClick={onClick}>{label}</button>;
          return (
            <details key={s.room_id} className="card" style={{ padding: "10px 14px", minWidth: 0 }} open={openRooms[s.room_id] ?? false} onToggle={(e) => { const o = e.currentTarget.open; setOpenRooms((x) => (x[s.room_id] === o ? x : { ...x, [s.room_id]: o })); }}>
              {/* owner 2/12/2026: each room is one line with an arrow; everything for its TV is inside */}
              <summary style={{ cursor: "pointer", display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", listStyle: "revert" }}>
                <strong style={{ fontSize: "1.15em" }}>{s.room_code}</strong>
                <small className={online ? "credit" : "debit"}>{online ? "● σε σύνδεση" : "● εκτός σύνδεσης"} · {at(s.screen_seen_at)}</small>
                <small>{s.menu_lock_state === "LOCKED" ? "🔒" : s.menu_lock_state === "UNLOCKED" ? "🔓" : "?"} · {online ? (s.screen_interactive === 1 ? "οθόνη αναμμένη" : "οθόνη σβηστή") : "—"} · ήχος {s.volume_percent === null ? "—" : `${s.volume_percent}%${s.volume_muted ? " (σίγαση)" : ""}`}</small>
                {s.lock_security_state === "SECURITY_DEGRADED" && <small className="debit">⚠ SECURITY DEGRADED</small>}
                {c && ["FAILED", "TIMEOUT", "UNVERIFIED"].includes(c.status) && <small className="debit">⚠ τελευταία εντολή: {STATUS[c.status]}</small>}
              </summary>
              <small className="muted" style={{ display: "block", overflowWrap: "anywhere" }}>{d ? d.model : "TV (χωρίς ταυτότητα v207)"} · Corali TV {app(d?.app ?? s.app_version)}{d ? ` · firmware …${d.firmware.slice(-22)}` : ""}</small>
              {(() => {
                const row = (label: string) => { const r = rows.find((x) => x.label === label); return r ? <tr key={label}><td style={{ paddingRight: 10, width: 200, whiteSpace: "nowrap", verticalAlign: "top" }}>{r.label}</td><td>{r.value}{r.cap && d ? <><br /><small className="muted">{capText(r.cap)}</small></> : null}</td></tr> : null; };
                const open = openRooms[s.room_id] ?? false;
                const section = (title: string, labels: string[], buttons?: React.ReactNode, extra?: React.ReactNode) => (
                  <div style={{ marginTop: 12 }}>
                    <div style={{ fontWeight: 600, borderBottom: "1px solid var(--line, #e5e7eb)", paddingBottom: 2 }}>{title}</div>
                    <table style={{ width: "100%", marginTop: 4 }}><tbody>{labels.map(row)}</tbody></table>
                    {buttons && <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 6 }}>{buttons}</div>}
                    {open && extra ? <div style={{ marginTop: 8 }}>{extra}</div> : null}
                  </div>);
                return <>
                  {section("📺 Τηλεόραση", ["Οθόνη", "Factory Menu"], <>
                    {btn("wake", "Άναμμα", canScreen, () => void send(s.room_id, "/api/pms/tv", { action: "screenCommand", roomId: s.room_id, command: "SCREEN_ON" }))}
                    {btn("standby", "Σβήσιμο", canScreen, () => void send(s.room_id, "/api/pms/tv", { action: "screenCommand", roomId: s.room_id, command: "SCREEN_OFF" }))}</>,
                    embed ? <>
                      <details><summary style={{ cursor: "pointer" }}>Σύνδεση και ρυθμίσεις της TV (σύνδεσμος, Wi-Fi, ρεύμα, εφαρμογή)</summary><TvManager {...embed.tv} room={s.room_id} /></details>
                      {embed.ir && <TvIr {...embed.ir} rooms={[{ id: s.room_id, code: s.room_code }]} bare />}
                      <details><summary style={{ cursor: "pointer" }}>Συσκευή (μοντέλο, λειτουργίες, αποδεικτικά, αλλαγή δωματίου / αποσύνδεση)</summary><TvDevicesManager {...embed.devices} roomCode={s.room_code} /></details>
                    </> : null)}
                  {section("🔊 Ήχος", ["Ένταση"], <>
                    {btn("volume_control", "Ένταση −", canSound, () => void send(s.room_id, "/api/pms/tv/sound", { action: "command", roomIds: [s.room_id], command: "VOLUME_DOWN" }))}
                    {btn("volume_control", "Ένταση +", canSound, () => void send(s.room_id, "/api/pms/tv/sound", { action: "command", roomIds: [s.room_id], command: "VOLUME_UP" }))}
                    {btn("volume_control", s.volume_muted ? "Ήχος" : "Σίγαση", canSound, () => void send(s.room_id, "/api/pms/tv/sound", { action: "command", roomIds: [s.room_id], command: s.volume_muted ? "UNMUTE" : "MUTE" }))}</>,
                    embed ? <SoundManager {...embed.sound} room={s.room_id} /> : null)}
                  {section("🔒 Κλειδώματα", ["Ρυθμίσεις", "Προστασία προφίλ", "Ακεραιότητα ρυθμίσεων"], <>
                    {/* locking only restores protection: allowed on every TV with the app (the server lets MENU_LOCK through), only online */}
                    <button key="lock" type="button" className="secondaryButton" disabled={busy || !canLock || !online} title={!canLock ? "Δεν έχετε δικαίωμα" : !online ? "Η TV είναι εκτός σύνδεσης" : undefined} onClick={() => void send(s.room_id, "/api/pms/tv/sound", { action: "menu_lock", roomIds: [s.room_id], lock: true, confirm: true })}>Κλείδωμα</button>
                    {btn("settings_lock", "Ξεκλείδωμα", canLock, () => { if (window.confirm(`Ξεκλείδωμα ρυθμίσεων στο ${s.room_code}; Θα ξανακλειδώσει αυτόματα όταν λήξει η δοκιμή / η συντήρηση.`)) void send(s.room_id, "/api/pms/tv/sound", { action: "menu_lock", roomIds: [s.room_id], lock: false, confirm: true }); })}</>)}
                  {section("🧹 Καθαρισμός στο check-out", ["Καθαρισμός check-out"], undefined, embed?.privacy ? <PrivacyManager {...embed.privacy} roomId={s.room_id} /> : null)}
                </>;
              })()}
              {relock && <small className="muted" style={{ display: "block", marginTop: 4 }}>Αυτόματο ξανακλείδωμα στις {at(relock)}</small>}
              {c && <div style={{ marginTop: 6 }}><small className={c.status === "EXECUTED" ? "credit" : ["FAILED", "TIMEOUT", "UNVERIFIED"].includes(c.status) ? "debit" : ""}>
                Τελευταία εντολή: {CMD[c.command] ?? c.command} ({at(c.created_at)}) → <b>{STATUS[c.status] ?? c.status}</b></small>
                {["FAILED", "TIMEOUT", "UNVERIFIED"].includes(c.status) && <small className="debit" style={{ display: "block" }}>{why(c.error, c.status)}</small>}</div>}
              {msg[s.room_id] && <small style={{ display: "block", marginTop: 4 }}>{msg[s.room_id]}</small>}
              {/* owner 2/12/2026: the physical tests on the same card — start (15′) and «✓ worked» (only with a real change measured by the TV) */}
              {isOwner && d && (d.trialCaps ?? []).some((cap) => d.caps.find((x) => x.name === cap)?.state !== "SUPPORTED_VERIFIED") && (
                <div style={{ marginTop: 10, borderTop: "1px solid var(--line, #e5e7eb)", paddingTop: 8 }}>
                  <strong style={{ fontSize: ".95em" }}>Δοκιμές σε αυτή την TV (κεντρικός διαχειριστής)</strong>
                  {(d.trialCaps ?? []).filter((cap) => { const x = d.caps.find((y) => y.name === cap); return x && x.state !== "SUPPORTED_VERIFIED" && x.state !== "UNSUPPORTED"; }).map((cap) => {
                    const until = d.trials?.[cap] ?? 0;
                    const running = until > now;
                    const key = `${s.room_id}:${cap}:${running ? "confirm" : "start"}`;
                    return (
                      <div key={cap} style={{ marginTop: 6 }}>
                        <span>{TRIAL_LABEL[cap] ?? cap}: </span>
                        {running ? <small className="credit">δοκιμή έως {at(until)} — {TRIAL_DO[cap]} </small> : <small className="muted">UNKNOWN — μη επαληθευμένη </small>}
                        {step.key === key
                          ? <span className="inline">
                              <input type="password" autoComplete="current-password" placeholder="Κωδικός σύνδεσης" value={step.password} onChange={(e) => setStep({ ...step, password: e.target.value })} style={{ width: "11em" }} />{" "}
                              <input inputMode="numeric" autoComplete="one-time-code" placeholder="2FA" value={step.code} onChange={(e) => setStep({ ...step, code: e.target.value })} style={{ width: "6em" }} />{" "}
                              <button type="button" disabled={busy || !step.password} onClick={() => void trial(s.room_id, running ? "confirm_test" : "start_trial", d, cap)}>{running ? "Επιβεβαίωση" : "Έναρξη"}</button>{" "}
                              <button type="button" className="secondaryButton" onClick={() => setStep({ key: "", password: "", code: "" })}>Άκυρο</button>
                            </span>
                          : <button type="button" className="secondaryButton" disabled={busy || (!running && !online)} onClick={() => setStep({ key, password: "", code: "" })}>{running ? "✓ Δοκιμάστηκε και δούλεψε" : "▶ Δοκιμή 15′"}</button>}
                      </div>
                    );
                  })}
                </div>
              )}
              {/* owner 2/12/2026: the report of every command with its confirmation, on the room's own screen —
                  who sent it, when it reached the TV, what the TV measured afterwards, and the cause of a failure */}
              {(history[s.room_id] ?? []).length > 0 && (
                <details style={{ marginTop: 10 }}>
                  <summary style={{ cursor: "pointer" }}>Αναφορές εντολών και επιβεβαιώσεις ({(history[s.room_id] ?? []).length})</summary>
                  <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 6 }}>{(history[s.room_id] ?? []).map((h) => (
                    <div key={h.id ?? h.created_at + h.command} style={{ borderLeft: `3px solid ${h.status === "EXECUTED" ? "#16a34a" : ["FAILED", "TIMEOUT", "UNVERIFIED"].includes(h.status) ? "#dc2626" : "#9ca3af"}`, paddingLeft: 8 }}>
                      <div><b>{CMD[h.command] ?? h.command}</b>{h.value !== null && h.value !== undefined && ["SET_VOLUME"].includes(h.command) ? ` ${h.value}%` : ""} → <b className={h.status === "EXECUTED" ? "credit" : ["FAILED", "TIMEOUT", "UNVERIFIED"].includes(h.status) ? "debit" : ""}>{STATUS[h.status] ?? h.status}</b></div>
                      <small className="muted">
                        {h.source === "relock" ? "αυτόματο ξανακλείδωμα" : h.source === "auto" ? "αυτόματο" : h.source === "maintenance" ? "συντήρηση" : `από ${h.by ?? "χρήστη PMS"}`} · στάλθηκε {at(h.created_at)}
                        {h.not_before && h.not_before > h.created_at ? ` · για ${at(h.not_before)}` : ""}
                        {h.delivered_at ? ` · έφτασε στην TV ${at(h.delivered_at)}` : ""}
                        {h.finished_at ? ` · απάντηση ${at(h.finished_at)}` : ""}
                      </small>
                      {(h.result_volume !== null && h.result_volume !== undefined) || h.result_muted === 1 ? <div><small>Μέτρηση TV: ένταση {h.result_volume ?? "—"}%{h.result_muted === 1 ? " · σίγαση" : ""}</small></div> : null}
                      {h.result_text ? <div><small className="muted" style={{ overflowWrap: "anywhere" }}>Αναφορά TV: {h.result_text}</small></div> : null}
                      {h.error ? <div><small className={["FAILED", "TIMEOUT", "UNVERIFIED"].includes(h.status) ? "debit" : "muted"}>{why(h.error, h.status) || h.error}</small></div> : ["TIMEOUT", "UNVERIFIED"].includes(h.status) ? <div><small className="debit">{why("", h.status)}</small></div> : null}
                    </div>
                  ))}</div>
                </details>
              )}
            </details>
          );
        })}
      </div>
    </Fold>
  );
}
