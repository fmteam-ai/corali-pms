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
import { StandbyManager } from "./standby-manager";
import { TvIr } from "./tv-ir";
import { languageOfValue, setupWindowOffered } from "../../../scripts/tv-command-core.mjs";
import { LANGUAGE_BUTTONS, languageButtons } from "./room-status";

/** What the page gives so that each room's own TV screen holds every per-room Corali TV system (owner 2/12/2026). */
export type RoomEmbed = {
  tv: Omit<ComponentProps<typeof TvManager>, "room">;
  sound: { lang: string; canCommand: boolean; canPolicy: boolean };
  devices: { canAdmin: boolean; isOwner: boolean };
  privacy: { lang: string; canAdmin: boolean; canReview: boolean } | null;
  ir: { lang: ComponentProps<typeof TvIr>["lang"]; canSetup: boolean; canSwitch: boolean } | null;
  standby: { lang: string; canAdmin: boolean; canDiag: boolean };
};

type Cap = { name: string; state: string; mechanism: string | null; reported?: string[]; reason?: string };
type Device = { deviceId: string; status: string; room: string | null; model: string; firmware: string; app: number | null; lastSeenAt: number; caps: Cap[]; trials?: Record<string, number>; trialCaps?: string[]; cleanupTrial?: number | null; cleanupResult?: number | null; allow?: Record<string, boolean>; firmwareChange?: { from: string; to: string; model: string; at: number } | null };
type Screen = { room_id: number; room_code: string; active: number; screen_seen_at: number | null; screen_interactive: number | null; app_version: number | null; volume_percent: number | null; volume_muted: number | null; menu_lock_state: string | null; lock_security_state?: string | null; lock_watch_error?: string | null; lock_watch_seen_at?: number | null; lock_degraded_reason?: string | null };
type Command = { room_id: number; command: string; status: string; error: string; created_at: number; finished_at: number | null; not_before: number | null; source: string; value?: number | null; id?: number; delivered_at?: number | null; result_volume?: number | null; result_muted?: number | null; result_text?: string; by?: string | null };

const ONLINE_MS = 90_000;
const app = (v: number | null) => (v === null ? "—" : v >= 11 ? `1.${v - 1}` : `v${v}`);
const at = (ms: number | null) => (ms ? new Date(ms).toLocaleString("el-GR", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "Europe/Athens" }) : "—");

const CMD: Record<string, string> = {
  SCREEN_ON: "Άναμμα οθόνης", SCREEN_OFF: "Σβήσιμο οθόνης", SHOW_WELCOME: "Καλωσόρισμα", MENU_LOCK: "Κλείδωμα ρυθμίσεων", MENU_UNLOCK: "Ξεκλείδωμα ρυθμίσεων",
  VOLUME_UP: "Ένταση +", VOLUME_DOWN: "Ένταση −", SET_VOLUME: "Ένταση", MUTE: "Σίγαση", UNMUTE: "Ήχος", OPEN_FACTORY_MENU: "Factory Menu", SET_LANGUAGE: "Γλώσσα TV", SETUP_WINDOW: "Άνοιγμα ρύθμισης TV", APP_UPDATE: "Ενημέρωση εφαρμογής", NETWORK_DIAGNOSTICS: "Διάγνωση δικτύου",
};
const STATUS: Record<string, string> = { PENDING: "περιμένει την TV", DELIVERED: "στάλθηκε — περιμένει απάντηση", EXECUTED: "✓ εκτελέστηκε", FAILED: "✗ δεν έγινε", TIMEOUT: "✗ η TV δεν απάντησε", UNVERIFIED: "? δεν επιβεβαιώθηκε", CANCELLED: "ακυρώθηκε" };
/** Cause → what to do next (plain Greek). Unknown codes still say what to do. */
const WHY: Record<string, string> = {
  NOT_ANDROID_AGENT: "Το σβήσιμο / άναμμα από το PMS θέλει μέθοδο ρεύματος «Εφαρμογή Corali TV». Επόμενο: «Σύνδεση και ρυθμίσεις της TV» → στήλη «Μέθοδος» → «Εφαρμογή Corali TV».",
  APP_TOO_OLD: "Η εφαρμογή της TV είναι παλιά για αυτή τη λειτουργία. Επόμενο: ενημέρωση εφαρμογής.",
  CAPABILITY_NOT_VERIFIED: "Η λειτουργία δεν έχει επαληθευτεί σε αυτή την TV. Επόμενο: στην κάρτα του δωματίου (πάνω) «Αυτόματος έλεγχος» ή «Έλεγχος τηλεόρασης» (ιδιοκτήτης).",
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
  LANGUAGE_NOT_SUPPORTED: "Αυτή η TV δεν δέχεται αλλαγή γλώσσας από το PMS (το Android την αρνήθηκε). Επόμενο: η γλώσσα αλλάζει μόνο από τις Ρυθμίσεις της TV.",
  LANGUAGE_NOT_APPLIED: "Η εντολή στάλθηκε αλλά η TV δεν άλλαξε γλώσσα. Επόμενο: ξαναδοκιμάστε μία φορά· αν επαναληφθεί, η αλλαγή γλώσσας δεν δουλεύει σε αυτό το μοντέλο.",
  FACTORY_MENU_NOT_IN_FRONT: "Η εντολή στάλθηκε αλλά το μενού δεν ήρθε μπροστά στην οθόνη. Επόμενο: η οθόνη αναμμένη στο καλωσόρισμα και ξανά.",
  FACTORY_MENU_NOT_AVAILABLE: "Η TV δεν άνοιξε το μενού (το Android το αρνήθηκε). Επόμενο: τεχνικός.",
  WELCOME_NOT_IN_FRONT: "Η οθόνη καλωσορίσματος δεν ήταν μπροστά — δεν μπορεί να επιβεβαιωθεί ότι άνοιξε το μενού. Επόμενο: ξανά με την TV στο καλωσόρισμα.",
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
  // 3rd independent review of Corali TV 1.30 (finding 2): the TV has no boot counter — a set-up window could never open
  NO_BOOT_COUNT: "Η TV δεν δίνει μετρητή εκκινήσεων (BOOT_COUNT), οπότε η ρύθμιση ΔΕΝ άνοιξε — με ασφάλεια ανοίγει μόνο σε TV που τον δίνει. Επόμενο: τεχνικός (π.χ. ενημέρωση firmware).",
  // 5th independent review (NIT 6): only an early TEST build of the app refuses a value — not «an older 1.30»
  BAD_VALUE: "Η TV δεν δέχτηκε την τιμή της εντολής (παλιά δοκιμαστική έκδοση της εφαρμογής — χρειάζεται ενημέρωση).",
};
/** «Σβήσιμο → άναμμα μετά από…» choices (minutes), as the standby test allows: 10′ – 24 h. */
const OFF_FOR = [10, 15, 30, 60, 120, 240, 480, 720, 1440];
/** the same OPEN_FACTORY_MENU opens the Design Menu with value 1 */
const cmdName = (x: { command: string; value?: number | null }) => (x.command === "SETUP_WINDOW" && x.value === 0 ? "Κλείσιμο ρύθμισης TV" : x.command === "SETUP_WINDOW" && (x.value ?? 0) > 100 ? "Άνοιγμα ρύθμισης TV (συντήρηση)" : x.command === "OPEN_FACTORY_MENU" && x.value === 1 ? "Design Menu" : x.command === "SET_LANGUAGE" ? `Γλώσσα TV${((l) => (l ? `: ${l.label.split(" ").slice(1).join(" ")}` : ""))(LANGUAGE_BUTTONS.find((b) => b.lang === languageOfValue(x.value)))}` : CMD[x.command] ?? x.command);
/** 3rd independent review (finding 7): a declined «guest in the room» confirmation — nothing was sent */
const CANCELLED_NO_CHANGE = "Ακυρώθηκε — η TV δεν άλλαξε.";
/** «sent, waiting for the TV» stops being shown once the TV answered (the status line says the rest) */
const SENT = "Στάλθηκε — η κατάσταση ενημερώνεται μόλις απαντήσει η TV.";
const live = (m: string | undefined, x: { status: string } | null | undefined) => (m && !(m === SENT && x && !["PENDING", "DELIVERED"].includes(x.status)) ? m : "");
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
const TRIAL_LABEL: Record<string, string> = { settings_lock: "Κλείδωμα ρυθμίσεων", volume_control: "Ένταση", standby: "Σβήσιμο οθόνης", wake: "Άναμμα οθόνης", factory_menu: "Factory / Design Menu", language: "Γλώσσα TV (Ελληνικά / English)" };
const TRIAL_DO: Record<string, string> = {
  language: "πατήστε «Γλώσσα TV: Ελληνικά» → «✓ εκτελέστηκε» (τα μενού της TV αλλάζουν γλώσσα), μετά «Γλώσσα TV: English» → «✓ εκτελέστηκε» (το άδειο δωμάτιο μένει στα Αγγλικά)",
  factory_menu: "με την οθόνη αναμμένη πατήστε «Factory Menu» → «✓ εκτελέστηκε» (το μενού ήρθε μπροστά)· ΜΗΝ αλλάξετε τίποτα μέσα, Πίσω για έξοδο",
  settings_lock: "πατήστε «Ξεκλείδωμα» → «✓ εκτελέστηκε», μετά «Κλείδωμα» → «✓ εκτελέστηκε»",
  volume_control: "αλλάξτε την ένταση δύο φορές («Ένταση +» / «−») → «✓ εκτελέστηκε»",
  standby: "με την οθόνη αναμμένη πατήστε «Σβήσιμο» → «✓ εκτελέστηκε»",
  wake: "με την οθόνη σβηστή από το PMS πατήστε «Άναμμα» → «✓ εκτελέστηκε»",
};
/** A test is offered only where the server can start it: not verified, reported by the TV with permission (review 2/12/2026). */
/** A trial may (re)start when the TV reports the function but it is not verified HERE: never proven, or proven only on another firmware / app version (after an OTA or app update). */
const retrialReason = (reason?: string | null) => { const r = reason ?? ""; return r.startsWith("δηλώνεται από την TV") || r.startsWith("επαληθευμένο μόνο σε άλλο firmware") || r.startsWith("επαληθευμένο με "); };
const trialable = (d: Device, cap: string) => { const x = d.caps.find((y) => y.name === cap); if (!x || x.state === "SUPPORTED_VERIFIED" || x.state === "UNSUPPORTED") return false; return retrialReason(x.reason) || (d.trials?.[cap] ?? 0) > Date.now(); };
/** v207 (owner 4/12/2026): the supervised check-out clearing test is offered while the clearing is not verified and the TV reports it. */
const cleanupTrialable = (d: Device) => { const x = d.caps.find((y) => y.name === "privacy_cleanup"); return Boolean(x && x.state !== "SUPPORTED_VERIFIED" && x.state !== "UNSUPPORTED" && (x.reported ?? []).length > 0) || (d.cleanupTrial ?? 0) > Date.now() || Boolean(d.cleanupResult); };
const TRIAL_ERR: Record<string, string> = {
  NO_TRIAL_RESULT: "Δεν υπάρχει καθαρό αποτέλεσμα δοκιμής για έγκριση (μόνο ο τελευταίος καθαρισμός, χωρίς άλλες εκκρεμότητες, τις τελευταίες 24 ώρες).",
  TEST_ENVIRONMENT_ONLY: "Μόνο στο περιβάλλον δοκιμών (pms-test).", NO_JOB: "Δεν υπάρχει check-out αυτού του δωματίου που περιμένει καθαρισμό («Εκκρεμεί…»). Κάντε πρώτα check-in και check-out.",
  TRIAL_RUNNING: "Τρέχει ήδη δοκιμή καθαρισμού.", FAILED_ON_FIRMWARE: "Έχει καταγραφεί αποτυχία σε αυτό το firmware.", NO_PROFILE: "Άγνωστο μοντέλο TV.",
  TRIAL_NOT_ALLOWED: "Αυτή η λειτουργία δεν δοκιμάζεται σε αυτή την TV / με αυτό τον τρόπο σβησίματος.", NOT_ACTIVE: "Η TV δεν είναι ενεργή.", BINDING_CHANGED: "Η TV άλλαξε δωμάτιο — ανανεώστε τη σελίδα.", NETWORK: "Δεν στάλθηκε (δίκτυο).",
  NO_EXECUTED_COMMAND: "Η TV δεν έχει δείξει ακόμη μετρημένη αλλαγή — κάντε πρώτα τα βήματα της δοκιμής.", NO_TRIAL: "Δεν τρέχει δοκιμή — πατήστε πρώτα «▶ Δοκιμή».",
  ROOM_OCCUPIED: "Υπάρχει επισκέπτης — η δοκιμή γίνεται μόνο σε άδειο δωμάτιο.", STEP_UP_REQUIRED: "Γράψτε τον κωδικό σύνδεσης.", STEP_UP_FAILED: "Λάθος κωδικός ή 2FA.",
  SECOND_FACTOR_REQUIRED: "Χρειάζεται και ο κωδικός 2FA.", TOTP_REPLAYED: "Ο κωδικός 2FA χρησιμοποιήθηκε ήδη — περιμένετε τον επόμενο κωδικό.", SECOND_FACTOR_NOT_ENABLED: "Ενεργοποιήστε πρώτα τον κωδικό 2FA στο προφίλ σας.", STEP_UP_LOCKED: "Πολλές λάθος προσπάθειες — ξανά σε 15′.", OWNER_VERIFICATION_REQUIRED: "Μόνο ο κεντρικός διαχειριστής.",
  OWNER_ADMIN_ONLY: "Μόνο διαχειριστής.", OWNER_ONLY: "Μόνο ο ιδιοκτήτης.", APP_TOO_OLD: "Η εφαρμογή της TV είναι παλιά (χρειάζεται 1.30+). Επόμενο: ενημέρωση εφαρμογής.", NO_SCREEN: "Δεν υπάρχει TV σε αυτό το δωμάτιο.",
  TOO_MANY_ATTEMPTS: "Πολλές προσπάθειες — ξανά σε 1 ώρα.", INVALID_INPUT: "Γράψτε την αιτία (τουλάχιστον 5 γράμματα).",
  ALREADY_VERIFIED: "Είναι ήδη επαληθευμένη.", NOT_REPORTED: "Η TV δεν δηλώνει αυτή τη λειτουργία.", UNSUPPORTED: "Δεν υποστηρίζεται σε αυτό το μοντέλο.",
};

/** 4th independent review (NIT 1): «Κλείσιμο ρύθμισης TV» is limited to 30 tries per 15 minutes. */
const CLOSE_TOO_MANY = "Πολλές προσπάθειες — δοκιμάστε ξανά σε λίγα λεπτά.";

export function RoomTvCards({ canSound, canScreen, canLock, isOwner = false, embed = null }: { canSound: boolean; canScreen: boolean; canLock: boolean; isOwner?: boolean; embed?: RoomEmbed | null }) {
  const [screens, setScreens] = useState<Screen[]>([]);
  const [commands, setCommands] = useState<Record<number, Command>>({});
  const [relocks, setRelocks] = useState<Record<number, number>>({});
  // owner 2/12/2026: the result appears where the button was pressed (the section / the test row), not only at the top
  const [where, setWhere] = useState<Record<number, string>>({});
  const [subs, setSubs] = useState<Record<string, boolean>>({});
  const [openRooms, setOpenRooms] = useState<Record<number, boolean>>({});
  const [history, setHistory] = useState<Record<number, Command[]>>({});
  const [step, setStep] = useState<{ key: string; password: string; code: string }>({ key: "", password: "", code: "" });
  const [devices, setDevices] = useState<Device[]>([]);
  const [busyRoom, setBusyRoom] = useState<number | null>(null);
  const [msg, setMsg] = useState<Record<number, string>>({});
  // v164 standby test, now in the room screen: OFF now, ON from the PMS after the chosen time (10′ – 24 h)
  const [offFor, setOffFor] = useState<Record<number, number>>({});
  const [setupReason, setSetupReason] = useState<Record<number, string>>({});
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

  async function send(roomId: number, url: string, body: unknown, area = ""): Promise<string> {
    setWhere((w) => ({ ...w, [roomId]: area })); setBusyRoom(roomId); setMsg((m) => ({ ...m, [roomId]: "" }));
    try {
      const d = await (await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json().catch(() => ({}));
      const err = d.ok === false ? String(d.error ?? "") : d.results?.[roomId]?.error ? String(d.results[roomId].error) : "";
      setMsg((m) => ({ ...m, [roomId]: err ? why(err, "FAILED") || err : SENT }));
      void load();
      return err;
    } catch { setMsg((m) => ({ ...m, [roomId]: "Δεν στάλθηκε (δίκτυο). Δοκιμάστε ξανά." })); return "NETWORK"; } finally { setBusyRoom(null); }
  }
  /** Unlock; with a guest in the room the server asks for a MAINTENANCE unlock with a written reason (relocks by itself). */
  async function unlock(roomId: number, code: string) {
    if (!window.confirm(`Ξεκλείδωμα ρυθμίσεων στο ${code}; Θα ξανακλειδώσει αυτόματα όταν λήξει η δοκιμή / η συντήρηση.`)) return;
    const err = await send(roomId, "/api/pms/tv/sound", { action: "menu_lock", roomIds: [roomId], lock: false, confirm: true }, "lock");
    if (err !== "ROOM_OCCUPIED") return;
    const reason = window.prompt(`Υπάρχει επισκέπτης στο ${code}. Ξεκλείδωμα ΣΥΝΤΗΡΗΣΗΣ (καταγράφεται, ξανακλειδώνει αυτόματα) — γράψτε την αιτία:`);
    if (reason && reason.trim()) await send(roomId, "/api/pms/tv/sound", { action: "menu_lock", roomIds: [roomId], lock: false, confirm: true, maintenance: true, reason: reason.trim() }, "lock");
  }

  /** 1.30 (security review 14/12/2026): the TV's setup screen opens only inside a window the PMS opens (10′),
   *  owner only (like the emergency unlock) with password + 2FA and a written reason; recorded. With a guest in the room
   *  the server asks first (before the 2FA code is used — 2nd review finding 2) and the card sends once more, confirmed. */
  async function setupWindow(roomId: number, code: string, reason: string, confirmOccupied = false): Promise<void> {
    setWhere((w) => ({ ...w, [roomId]: "setup" })); setBusyRoom(roomId); setMsg((m) => ({ ...m, [roomId]: "" }));
    // 3rd independent review (finding 7): «guest in the room — continue?» declined → nothing was sent (the 2FA code is
    // unused) and the fields stay as they were; the card SAYS that nothing changed instead of clearing them silently
    let again = false, declined = false;
    try {
      const r = await (await fetch("/api/pms/tv/sound", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "setup_window", roomId, minutes: 10, reason, confirmOccupied, stepUp: { password: step.password, code: step.code } }) })).json().catch(() => ({}));
      if (r.ok === false && r.error === "ROOM_OCCUPIED_CONFIRM" && !confirmOccupied) {
        // 5th independent review (LOW 2): say plainly that the guest could open the set-up screen too while it is open
        again = window.confirm(`Υπάρχει επισκέπτης στο ${code}. Άνοιγμα ρύθμισης της TV για συντήρηση παρ' όλα αυτά; (καταγράφεται) Όσο είναι ανοιχτή, και ο επισκέπτης μπορεί να ανοίξει τη ρύθμιση της TV (χωρίς επαναφορά ή ρυθμίσεις Android).`);
        declined = !again;
        if (declined) setMsg((m) => ({ ...m, [roomId]: CANCELLED_NO_CHANGE }));
      } else setMsg((m) => ({ ...m, [roomId]: r.ok ? `Στάλθηκε: για ${r.minutes ?? 10}′ η ρύθμιση ανοίγει στην TV κρατώντας πατημένο το «Πίσω» 3 δευτερόλεπτα${r.maintenance ? " (συντήρηση: μόνο νέος κωδικός και έλεγχοι)" : ""}. Κλείνει μόλις ο τεχνικός βγει από την οθόνη ρύθμισης ή με «Κλείσιμο ρύθμισης TV».` : `✗ ${TRIAL_ERR[String(r.error)] ?? String(r.error ?? "αποτυχία")}` }));
      void load();
    } catch { setMsg((m) => ({ ...m, [roomId]: "✗ Δεν στάλθηκε (δίκτυο)." })); } finally { setBusyRoom(null); if (!again && !declined) setStep({ key: "", password: "", code: "" }); }
    if (again) await setupWindow(roomId, code, reason, true);
  }
  /** 3rd independent review (finding 1b): close the TV's set-up window now — owner only, no 2FA (it only reduces rights), recorded. */
  async function setupClose(roomId: number): Promise<void> {
    setWhere((w) => ({ ...w, [roomId]: "setup" })); setBusyRoom(roomId); setMsg((m) => ({ ...m, [roomId]: "" }));
    try {
      const r = await (await fetch("/api/pms/tv/sound", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "setup_window_close", roomId }) })).json().catch(() => ({}));
      // 4th independent review (NIT 1): the close allows 30 tries per 15′ — not the opening's «ξανά σε 1 ώρα»
      setMsg((m) => ({ ...m, [roomId]: r.ok ? "Στάλθηκε: η ρύθμιση της TV κλείνει μόλις η TV πάρει την εντολή." : `✗ ${r.error === "TOO_MANY_ATTEMPTS" ? CLOSE_TOO_MANY : TRIAL_ERR[String(r.error)] ?? String(r.error ?? "αποτυχία")}` }));
      void load();
    } catch { setMsg((m) => ({ ...m, [roomId]: "✗ Δεν στάλθηκε (δίκτυο)." })); } finally { setBusyRoom(null); }
  }
  /** Start / confirm a physical test from the card (central administrator, with password + 2FA; recorded). */
  /** v207 (owner 4/12/2026): the supervised check-out clearing test of this room's latest check-out (30′). */
  async function cleanupTrial(roomId: number) {
    setWhere((w) => ({ ...w, [roomId]: "trial:privacy_cleanup" })); setBusyRoom(roomId); setMsg((m) => ({ ...m, [roomId]: "" }));
    try {
      const r = await (await fetch("/api/pms/tv-profiles", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "start_cleanup_trial", roomId, stepUp: { password: step.password, code: step.code } }) })).json().catch(() => ({}));
      setMsg((m) => ({ ...m, [roomId]: r.ok ? "Η δοκιμή καθαρισμού ξεκίνησε (30′): η TV θα τρέξει τον καθαρισμό του τελευταίου check-out σε λίγα λεπτά. Το αποτέλεσμα φαίνεται στο «Καθαρισμός στο check-out»." : `✗ ${TRIAL_ERR[String(r.error)] ?? String(r.error ?? "αποτυχία")}` }));
      void load();
    } catch { setMsg((m) => ({ ...m, [roomId]: "✗ Δεν στάλθηκε (δίκτυο)." })); } finally { setBusyRoom(null); setStep({ key: "", password: "", code: "" }); }
  }
  /** …and the approval of its result (the TV's own measured clearing): privacy_cleanup VERIFIED → automatic at every check-out. */
  async function cleanupApprove(roomId: number) {
    setWhere((w) => ({ ...w, [roomId]: "trial:privacy_cleanup" })); setBusyRoom(roomId); setMsg((m) => ({ ...m, [roomId]: "" }));
    try {
      const r = await (await fetch("/api/pms/tv-profiles", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "confirm_cleanup_trial", roomId, stepUp: { password: step.password, code: step.code } }) })).json().catch(() => ({}));
      setMsg((m) => ({ ...m, [roomId]: r.ok ? "✓ Ο καθαρισμός επιβεβαιώθηκε για αυτό το μοντέλο και firmware: από τώρα γίνεται αυτόματα μετά από κάθε check-out." : `✗ ${TRIAL_ERR[String(r.error)] ?? String(r.error ?? "αποτυχία")}` }));
      void load();
    } catch { setMsg((m) => ({ ...m, [roomId]: "✗ Δεν στάλθηκε (δίκτυο)." })); } finally { setBusyRoom(null); setStep({ key: "", password: "", code: "" }); }
  }
  async function trial(roomId: number, action: "start_trial" | "confirm_test", d: Device, capability: string) {
    setWhere((w) => ({ ...w, [roomId]: `trial:${capability}` })); setBusyRoom(roomId); setMsg((m) => ({ ...m, [roomId]: "" }));
    try {
      const r = await (await fetch("/api/pms/tv-profiles", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action, deviceId: d.deviceId, capability, ...(action === "confirm_test" ? { note: `app v${d.app ?? "?"}` } : {}), stepUp: { password: step.password, code: step.code } }) })).json().catch(() => ({}));
      setMsg((m) => ({ ...m, [roomId]: r.ok ? (action === "start_trial" ? `Δοκιμή «${TRIAL_LABEL[capability]}» ξεκίνησε (15′): ${TRIAL_DO[capability]}.` : `✓ Καταγράφηκε η απόδειξη για «${TRIAL_LABEL[capability]}» (μετρημένη από την TV).`) : `✗ ${TRIAL_ERR[String(r.error)] ?? String(r.error ?? "αποτυχία")}` }));
      void load();
    } catch { setMsg((m) => ({ ...m, [roomId]: "✗ Δεν στάλθηκε (δίκτυο)." })); } finally { setBusyRoom(null); setStep({ key: "", password: "", code: "" }); } // the password never stays in state, even on a network error
  }

  const visible = screens.filter((s) => s.active === 1 && (s.app_version !== null || devices.some((d) => d.room === s.room_code)));
  return (
    <Fold card title="Αναλυτικά ανά δωμάτιο (τεχνικές λεπτομέρειες)" anchor="tv-rooms" count={visible.length || undefined}>
      <small className="muted">Ένα δωμάτιο ανά γραμμή: πατήστε το βελάκι και όλες οι λειτουργίες της TV του δωματίου είναι μέσα — τηλεόραση, ήχος, κλειδώματα, καθαρισμός, δοκιμές, ιστορικό. Μόνο οι εντολές που επιτρέπονται σε κάθε TV (επαληθευμένες ή σε δοκιμή).</small>
      {visible.length === 0 && <p className="muted">Καμία TV με την εφαρμογή Corali TV.</p>}
      <div className="rtvList">
        {visible.map((s) => {
          const d = devices.find((x) => x.room === s.room_code) ?? null;
          const online = s.screen_seen_at !== null && now - s.screen_seen_at <= ONLINE_MS;
          // allowed: a v207 TV only with the capability VERIFIED or in a running test; a v206 TV (no v207 identity) as before
          // review 2/12/2026: the server's own delivery gate per command (verified + the room's off mode, a trial, the relock
          // rule) — a button is never enabled for a command the server would refuse; older PMS data: the capability rule
          const CMD_OF: Record<string, string> = { wake: "SCREEN_ON", standby: "SCREEN_OFF", volume_control: "VOLUME_UP", settings_lock: "MENU_UNLOCK", factory_menu: "OPEN_FACTORY_MENU", language: "SET_LANGUAGE" };
          const verified = (cap: string) => Boolean(d?.caps.find((y) => y.name === cap)?.state === "SUPPORTED_VERIFIED");
          const allowed = (cap: string) => !d || (d.allow ? Boolean(d.allow[CMD_OF[cap] ?? cap]) : d.caps.find((c) => c.name === cap)?.state === "SUPPORTED_VERIFIED" || (d.trials?.[cap] ?? 0) > now);
          const lockAllowed = !d || !d.allow || Boolean(d.allow.MENU_LOCK);
          const busy = busyRoom === s.room_id;
          const lock = s.menu_lock_state === "LOCKED" ? "🔒 κλειδωμένες" : s.menu_lock_state === "UNLOCKED" ? "🔓 ξεκλείδωτες" : s.menu_lock_state === "PARTIAL" ? "⚠ μερικώς κλειδωμένες" : "άγνωστο";
          // 1.27: which service menu the TV reports (MediaTek on the Xiaomi, Realtek on the HORIZON), if any
          const fmCap = d?.caps.find((x) => x.name === "factory_menu");
          const fm = fmCap ? fmCap.mechanism ?? fmCap.reported?.[0] ?? null : null;
          const rows: Row[] = [
            { label: "Οθόνη", cap: "standby", value: !online ? "εκτός σύνδεσης" : s.screen_interactive === 1 ? "αναμμένη" : "σβηστή / standby" },
            { label: "Ρυθμίσεις", cap: "settings_lock", value: !s.lock_security_state || s.lock_security_state === "NOT_MONITORED" ? `${lock} (μόνο ο κύριος χρήστης Android)`
              : s.lock_security_state === "SECURITY_DEGRADED" ? "⚠ δεν επιβεβαιώνεται (βλ. «Προστασία προφίλ»)" : `${lock}${relockText(s, commands[s.room_id])}` },
            { label: "Προστασία προφίλ", cap: null, value: protection(s, now) },
            { label: "Ακεραιότητα ρυθμίσεων", cap: null, value: integrity(s, d, online) },
            { label: "Ένταση", cap: "volume_control", value: s.volume_percent === null ? "—" : `${s.volume_percent}%${s.volume_muted ? " (σίγαση)" : ""}` },
            { label: "Factory Menu", cap: d && fm ? "factory_menu" : null, value: !d ? "μόνο από την ενότητα «Ήχος και ρυθμίσεις»" : fm === "mediatek_factory" ? "MediaTek (Xiaomi): Factory Menu και Design Menu — ανοίγει μόνο το μενού, δεν αλλάζει τίποτα" : fm === "realtek_factory" ? "Realtek: Factory Menu — ανοίγει μόνο το μενού, δεν αλλάζει τίποτα" : "η εφαρμογή της TV δεν βρίσκει γνωστό μενού (χρειάζεται Corali TV 1.27)" },
            { label: "Καθαρισμός check-out", cap: "privacy_cleanup", value: d && d.caps.find((c) => c.name === "privacy_cleanup")?.state === "SUPPORTED_VERIFIED" ? "αυτόματος μετά από κάθε check-out (επιβεβαιωμένος σε αυτή την TV) · λογαριασμοί Google επισκέπτη: αφαιρούνται αυτόματα όπου είναι ανοιχτός ο διακόπτης του δωματίου" : "UNSUPPORTED — ο αυτόματος καθαρισμός (privacy_cleanup) δεν έχει επιβεβαιωθεί για αυτό το μοντέλο / firmware: η TV δεν εκτελεί τίποτα, έλεγχος από το προσωπικό· λογαριασμοί Google επισκέπτη: UNSUPPORTED (χωρίς Device Owner)" },
          ];
          const c = commands[s.room_id];
          const relock = relocks[s.room_id];
          // a capability's state as a coloured pill: VERIFIED / UNKNOWN / UNSUPPORTED / under test
          const pill = (cap: string | null) => {
            if (!cap || !d) return null;
            const st = d.caps.find((x) => x.name === cap)?.state;
            // VERIFIED wins over a test still running: once the proof is recorded the function IS verified
            if (st !== "SUPPORTED_VERIFIED" && (d.trials?.[cap] ?? 0) > now) return <span className="rtvPill test" title="Δοκιμή 15′ σε εξέλιξη">ΣΕ ΔΟΚΙΜΗ</span>;
            return st === "SUPPORTED_VERIFIED" ? <span className="rtvPill ok" title="Μετρημένη απόδειξη στη φυσική TV">VERIFIED</span>
              : st === "UNSUPPORTED" ? <span className="rtvPill off" title="Δεν υποστηρίζεται σε αυτό το μοντέλο">UNSUPPORTED</span>
              : <span className="rtvPill warn" title="Δεν έχει αποδειχθεί στη φυσική TV">UNKNOWN</span>;
          };
          const btn = (cap: string, icon: string, label: string, need: boolean, onClick: () => void, kind = "") =>
            <button key={`${icon}${label}`} type="button" className={`rtvBtn ${kind}`} disabled={busy || !need || !online || !allowed(cap)} title={!need ? "Δεν έχετε δικαίωμα" : !allowed(cap) ? "Δεν έχει επαληθευτεί σε αυτή την TV — κάντε πρώτα «▶ Δοκιμή»" : !online ? "Η TV είναι εκτός σύνδεσης" : undefined} onClick={onClick}><span aria-hidden>{icon}</span>{label}</button>;
          const open = openRooms[s.room_id] ?? false;
          const bad = (st: string) => ["FAILED", "TIMEOUT", "UNVERIFIED"].includes(st);
          const row = (label: string) => { const r = rows.find((x) => x.label === label); return r ? <div key={label} className="rtvRow"><span className="rtvLabel">{r.label}</span><span className="rtvValue">{r.value}</span>{pill(r.cap)}</div> : null; };
          // the outcome of the last action of THIS section, right under its buttons: what was sent and the TV's answer
          const AREA: Record<string, string[]> = { tv: ["SCREEN_ON", "SCREEN_OFF", "OPEN_FACTORY_MENU", "SET_LANGUAGE"], sound: ["VOLUME_UP", "VOLUME_DOWN", "SET_VOLUME", "MUTE", "UNMUTE"], lock: ["MENU_LOCK", "MENU_UNLOCK"] };
          const inline = (area: string) => {
            if (where[s.room_id] !== area) return null;
            const own = c && (AREA[area] ?? []).includes(c.command) ? c : null;
            return (
              <div className={`rtvInline ${own ? (own.status === "EXECUTED" ? "ok" : bad(own.status) ? "bad" : "wait") : ""}`} role="status">
                {own && <div><b>{cmdName(own)}</b> · {at(own.created_at)} → <b>{STATUS[own.status] ?? own.status}</b>{bad(own.status) ? <div className="rtvWhy">{why(own.error, own.status)}</div> : null}</div>}
                {live(msg[s.room_id], own) && <div className="rtvMsg">{msg[s.room_id]}</div>}
              </div>);
          };
          // a section whose detail panel (link / device) is open takes the whole row — its tables never squeeze or overlap
          const wideTv = Boolean(subs[`tv${s.room_id}`] || subs[`dev${s.room_id}`] || subs[`sb${s.room_id}`]);
          const section = (icon: string, title: string, labels: string[], buttons?: React.ReactNode, extra?: React.ReactNode, note?: React.ReactNode, area = "") => (
            <section className={`rtvSection${(area === "tv" && wideTv) || area === "privacy" ? " full" : ""}`}>
              <h4><span aria-hidden>{icon}</span>{title}</h4>
              {labels.map(row)}
              {note}
              {buttons && <div className="rtvActions">{buttons}</div>}
              {area ? inline(area) : null}
              {open && extra ? <div className="rtvExtra">{extra}</div> : null}
            </section>);
          const degraded = s.lock_security_state === "SECURITY_DEGRADED";
          return (
            <details key={s.room_id} className={`rtvRoom${degraded || (c && bad(c.status)) ? " alert" : ""}`} open={open} onToggle={(e) => { const o = e.currentTarget.open; setOpenRooms((x) => (x[s.room_id] === o ? x : { ...x, [s.room_id]: o })); }}>
              {/* owner 2/12/2026: each room is one line with an arrow; everything for its TV is inside */}
              <summary>
                <span className="rtvChevron" aria-hidden />
                <span className="rtvRoomNo">{s.room_code}</span>
                <span className="rtvChips">
                  <span className={`rtvChip ${online ? "ok" : "bad"}`}><i />{online ? "Σε σύνδεση" : "Εκτός σύνδεσης"}</span>
                  <span className={`rtvChip ${s.menu_lock_state === "LOCKED" ? "ok" : s.menu_lock_state === "UNLOCKED" ? "warn" : "bad"}`}>{s.menu_lock_state === "LOCKED" ? "🔒 Κλειδωμένη" : s.menu_lock_state === "UNLOCKED" ? "🔓 Ξεκλείδωτη" : s.menu_lock_state === "PARTIAL" ? "⚠ Μερικώς" : "? Κλείδωμα"}</span>
                  <span className="rtvChip">{online ? (s.screen_interactive === 1 ? "📺 Αναμμένη" : "📺 Σβηστή") : "📺 —"}</span>
                  <span className="rtvChip">🔊 {s.volume_percent === null ? "—" : `${s.volume_percent}%${s.volume_muted ? " · σίγαση" : ""}`}</span>
                  {degraded && <span className="rtvChip bad">⚠ SECURITY DEGRADED</span>}
                  {c && bad(c.status) && <span className="rtvChip bad">⚠ {cmdName(c)}: {STATUS[c.status]}</span>}
                </span>
                <span className="rtvSeen">{at(s.screen_seen_at)}</span>
              </summary>
              <div className="rtvBody">
                <div className="rtvDevice">{d ? d.model : "TV χωρίς ταυτότητα v207"} · Corali TV {app(d?.app ?? s.app_version)}{d ? ` · firmware …${d.firmware.slice(-26)}` : ""}</div>
                {(c || msg[s.room_id]) && (
                  <div className={`rtvLast ${msg[s.room_id] && !c ? "" : c && c.status === "EXECUTED" ? "ok" : c && bad(c.status) ? "bad" : "wait"}`}>
                    {c && <div><b>Τελευταία εντολή:</b> {cmdName(c)} · {at(c.created_at)} → <b>{STATUS[c.status] ?? c.status}</b></div>}
                    {c && bad(c.status) && <div className="rtvWhy">{why(c.error, c.status)}</div>}
                    {live(msg[s.room_id], c) && <div className="rtvMsg">{msg[s.room_id]}</div>}
                  </div>
                )}
                <div className="rtvGrid">
                  {section("📺", "Τηλεόραση", ["Οθόνη", "Factory Menu"], <>
                    {btn("wake", "🔆", "Άναμμα", canScreen, () => void send(s.room_id, "/api/pms/tv", { action: "screenCommand", roomId: s.room_id, command: "SCREEN_ON" }, "tv"), "primary")}
                    {btn("standby", "🌙", "Σβήσιμο", canScreen, () => void send(s.room_id, "/api/pms/tv", { action: "screenCommand", roomId: s.room_id, command: "SCREEN_OFF" }, "tv"))}
                    {isOwner && d && <span key="offon" className="rtvTimed"><select aria-label="Σβηστή για" value={offFor[s.room_id] ?? 60} disabled={busy} onChange={(e) => { const v = Number(e.target.value); setOffFor((x) => ({ ...x, [s.room_id]: v })); }}>{OFF_FOR.map((m) => <option key={m} value={m}>{m < 60 ? `${m}′` : `${m / 60} ώρ.`}</option>)}</select>
                      {btn("standby", "⏱", "Σβήσιμο → άναμμα", canScreen && verified("wake") && verified("standby"), () => { const m = offFor[s.room_id] ?? 60; if (window.confirm(`Η TV του ${s.room_code} σβήνει ΤΩΡΑ και το PMS την ανάβει μετά από ${m < 60 ? `${m}′` : `${m / 60} ώρ.`} Συνέχεια;`)) void send(s.room_id, "/api/pms/tv/standby", { action: "start_test", roomId: s.room_id, minutes: m }, "tv"); })}</span>}
                    {/* 1.29 (owner 12/12/2026): the TV's whole Android language — only where the server lets SET_LANGUAGE through
                        (verified on this TV, or its 15′ test); by itself on check-in (the language of the guest's country, one of 6 on ≥ 1.31) / check-out (English) once verified */}
                    {d && d.caps.some((x) => x.name === "language") && languageButtons(s.app_version).map((b) => btn("language", b.label.split(" ")[0], `Γλώσσα TV: ${b.label.split(" ").slice(1).join(" ")}`, canSound, () => void send(s.room_id, "/api/pms/tv/sound", { action: "language", roomId: s.room_id, lang: b.lang }, "tv")))}
                    {/* 1.27 (owner 2/12/2026): the service menus — owner only, only where the server allows OPEN_FACTORY_MENU */}
                    {isOwner && d && fm && btn("factory_menu", "🛠", "Factory Menu", true, () => { if (window.confirm(`Άνοιγμα Factory Menu στην TV του ${s.room_code}; Ανοίγει μόνο το μενού. ΜΗΝ αλλάξετε ρυθμίσεις χωρίς τεκμηρίωση.`)) void send(s.room_id, "/api/pms/tv/sound", { action: "factory_menu", roomId: s.room_id, confirm: true, menu: "factory" }, "tv"); })}
                    {isOwner && d && fm === "mediatek_factory" && btn("factory_menu", "🧩", "Design Menu", true, () => { if (window.confirm(`Άνοιγμα Design Menu στην TV του ${s.room_code}; Ανοίγει μόνο το μενού. ΜΗΝ αλλάξετε ρυθμίσεις χωρίς τεκμηρίωση.`)) void send(s.room_id, "/api/pms/tv/sound", { action: "factory_menu", roomId: s.room_id, confirm: true, menu: "design" }, "tv"); })}</>,
                    embed ? <>
                      <details className="rtvSub" open={Boolean(subs[`tv${s.room_id}`])} onToggle={(e) => { const o = e.currentTarget.open; setSubs((x) => ({ ...x, [`tv${s.room_id}`]: o })); }}><summary>Σύνδεση και ρυθμίσεις της TV <small>σύνδεσμος · Wi-Fi · εφαρμογή</small></summary>{subs[`tv${s.room_id}`] && <TvManager {...embed.tv} room={s.room_id} />}</details>
                      <details className="rtvSub" open={Boolean(subs[`sb${s.room_id}`])} onToggle={(e) => { const o = e.currentTarget.open; setSubs((x) => ({ ...x, [`sb${s.room_id}`]: o })); }}><summary>Ρεύμα & δίκτυο σε αναμονή <small>δοκιμή σβήσιμο → άναμμα · διάγνωση · συμβάντα</small></summary>{subs[`sb${s.room_id}`] && <StandbyManager {...embed.standby} room={s.room_id} />}</details>
                      {embed.ir && <TvIr {...embed.ir} rooms={[{ id: s.room_id, code: s.room_code }]} bare />}
                      <details className="rtvSub" open={Boolean(subs[`dev${s.room_id}`])} onToggle={(e) => { const o = e.currentTarget.open; setSubs((x) => ({ ...x, [`dev${s.room_id}`]: o })); }}><summary>Συσκευή <small>μοντέλο · λειτουργίες · αποδεικτικά · αλλαγή δωματίου</small></summary>{subs[`dev${s.room_id}`] && <TvDevicesManager {...embed.devices} roomCode={s.room_code} />}</details>
                    </> : null, undefined, "tv")}
                  {section("🔊", "Ήχος", ["Ένταση"], <>
                    {btn("volume_control", "−", "Ένταση", canSound, () => void send(s.room_id, "/api/pms/tv/sound", { action: "command", roomIds: [s.room_id], command: "VOLUME_DOWN" }, "sound"))}
                    {btn("volume_control", "+", "Ένταση", canSound, () => void send(s.room_id, "/api/pms/tv/sound", { action: "command", roomIds: [s.room_id], command: "VOLUME_UP" }, "sound"))}
                    {btn("volume_control", s.volume_muted ? "🔊" : "🔇", s.volume_muted ? "Ήχος" : "Σίγαση", canSound, () => void send(s.room_id, "/api/pms/tv/sound", { action: "command", roomIds: [s.room_id], command: s.volume_muted ? "UNMUTE" : "MUTE" }, "sound"))}</>,
                    embed ? <SoundManager {...embed.sound} room={s.room_id} allowSet={online && allowed("volume_control")} /> : null, undefined, "sound")}
                  {section("🔒", "Κλείδωμα μενού", ["Ρυθμίσεις", "Προστασία προφίλ", "Ακεραιότητα ρυθμίσεων"], <>
                    {/* locking only restores protection: enabled whenever the server lets MENU_LOCK through (relock rule), only online */}
                    <button key="lock" type="button" className="rtvBtn primary" disabled={busy || !canLock || !online || !lockAllowed} title={!canLock ? "Δεν έχετε δικαίωμα" : !lockAllowed ? "Η TV δεν δηλώνει κλείδωμα — δοκιμή πρώτα" : !online ? "Η TV είναι εκτός σύνδεσης" : undefined} onClick={() => void send(s.room_id, "/api/pms/tv/sound", { action: "menu_lock", roomIds: [s.room_id], lock: true, confirm: true }, "lock")}><span aria-hidden>🔒</span>Κλείδωμα</button>
                    {btn("settings_lock", "🔓", "Ξεκλείδωμα", canLock, () => void unlock(s.room_id, s.room_code), "warn")}</>,
                    undefined, relock ? <div className="rtvNote">⏱ Αυτόματο ξανακλείδωμα στις {at(relock)}</div> : null, "lock")}
                  {section("🧹", "Καθαρισμός στο check-out", ["Καθαρισμός check-out"], undefined, embed?.privacy ? <PrivacyManager {...embed.privacy} roomId={s.room_id} /> : null, undefined, "privacy")}
                </div>
                {/* owner 2/12/2026: the physical tests on the same screen — start (15′) and «✓ worked» (only with a real change measured by the TV) */}
                {isOwner && d && ((d.trialCaps ?? []).some((cap) => trialable(d, cap)) || cleanupTrialable(d)) && (
                  <section className="rtvSection wide">
                    <h4><span aria-hidden>🧪</span>Δοκιμές σε αυτή την TV <small>κεντρικός διαχειριστής · κωδικός + 2FA · καταγράφεται</small></h4>
                    {(d.trialCaps ?? []).filter((cap) => trialable(d, cap)).map((cap) => {
                      const until = d.trials?.[cap] ?? 0;
                      const running = until > now;
                      const key = `${s.room_id}:${cap}:${running ? "confirm" : "start"}`;
                      return (
                        <div key={cap} className="rtvTrial">
                          <span className="rtvLabel">{TRIAL_LABEL[cap] ?? cap}</span>
                          <span className="rtvValue">{running ? <><span className="rtvPill test">ΣΕ ΔΟΚΙΜΗ έως {at(until)}</span> <small>{TRIAL_DO[cap]}</small></> : <span className="rtvPill warn">UNKNOWN</span>}</span>
                          {step.key === key
                            ? <span className="rtvStep">
                                <input type="password" autoComplete="current-password" placeholder="Κωδικός σύνδεσης" value={step.password} onChange={(e) => setStep({ ...step, password: e.target.value })} />
                                <input inputMode="numeric" autoComplete="one-time-code" placeholder="2FA" value={step.code} onChange={(e) => setStep({ ...step, code: e.target.value })} />
                                <button type="button" className="rtvBtn primary" disabled={busy || !step.password} onClick={() => void trial(s.room_id, running ? "confirm_test" : "start_trial", d, cap)}>{running ? "Επιβεβαίωση" : "Έναρξη"}</button>
                                <button type="button" className="rtvBtn" onClick={() => setStep({ key: "", password: "", code: "" })}>Άκυρο</button>
                              </span>
                            : <button type="button" className={`rtvBtn ${running ? "primary" : ""}`} disabled={busy || (!running && !online)} onClick={() => setStep({ key, password: "", code: "" })}>{running ? "✓ Δοκιμάστηκε και δούλεψε" : "▶ Δοκιμή 15′"}</button>}
                          {where[s.room_id] === `trial:${cap}` && msg[s.room_id] ? <div className={`rtvInline ${msg[s.room_id].startsWith("✗") ? "bad" : "ok"}`} role="status" style={{ gridColumn: "1 / -1" }}>{msg[s.room_id]}</div> : null}
                        </div>
                      );
                    })}
                    {cleanupTrialable(d) && (() => {
                      const running = (d.cleanupTrial ?? 0) > now;
                      const result = !running && Boolean(d.cleanupResult);
                      const key = `${s.room_id}:privacy_cleanup`;
                      return (
                        <div className="rtvTrial">
                          <span className="rtvLabel">Καθαρισμός check-out</span>
                          <span className="rtvValue">{running ? <><span className="rtvPill test">ΣΕ ΔΟΚΙΜΗ έως {at(d.cleanupTrial ?? 0)}</span> <small>η TV τρέχει τον καθαρισμό του τελευταίου check-out· δείτε το αποτέλεσμα στο «Καθαρισμός στο check-out»</small></>
                            : result ? <><span className="rtvPill test">ΑΠΟΤΕΛΕΣΜΑ ΔΟΚΙΜΗΣ</span> <small>η TV καθάρισε χωρίς λάθη — ελέγξτε την TV (μόνο ο λογαριασμός του ξενοδοχείου, internet) και εγκρίνετε: από εκεί και πέρα ο καθαρισμός γίνεται αυτόματα σε κάθε check-out</small></>
                            : <><span className="rtvPill warn">UNKNOWN</span> <small>μόνο pms-test · άδειο δωμάτιο · μετά από check-out</small></>}</span>
                          {running ? null : step.key === key
                            ? <span className="rtvStep">
                                <input type="password" autoComplete="current-password" placeholder="Κωδικός σύνδεσης" value={step.password} onChange={(e) => setStep({ ...step, password: e.target.value })} />
                                <input inputMode="numeric" autoComplete="one-time-code" placeholder="2FA" value={step.code} onChange={(e) => setStep({ ...step, code: e.target.value })} />
                                <button type="button" className="rtvBtn primary" disabled={busy || !step.password} onClick={() => void (result ? cleanupApprove(s.room_id) : cleanupTrial(s.room_id))}>{result ? "Έγκριση" : "Έναρξη"}</button>
                                <button type="button" className="rtvBtn" onClick={() => setStep({ key: "", password: "", code: "" })}>Άκυρο</button>
                              </span>
                            : <span className="rtvStep">
                                {result && <button type="button" className="rtvBtn primary" disabled={busy} onClick={() => setStep({ key, password: "", code: "" })}>✓ Έγκριση αποτελέσματος</button>}
                                {!result && <button type="button" className="rtvBtn" disabled={busy || !online} onClick={() => setStep({ key, password: "", code: "" })}>▶ Δοκιμή καθαρισμού 30′</button>}
                              </span>}
                          {where[s.room_id] === "trial:privacy_cleanup" && msg[s.room_id] ? <div className={`rtvInline ${msg[s.room_id].startsWith("✗") ? "bad" : "ok"}`} role="status" style={{ gridColumn: "1 / -1" }}>{msg[s.room_id]}</div> : null}
                        </div>
                      );
                    })()}
                  </section>
                )}
                {/* 1.30 (security review): open the TV's setup screen for 10′ — owner only (like the emergency unlock), password + 2FA, reason; only apps 1.30+ */}
                {/* 4th independent review (MED 2): gated on the screen's app_version — what the route checks — so a TV paired
                    the legacy way (no v207 identity, d === null) on 1.30 gets the open and close buttons too */}
                {isOwner && setupWindowOffered(s.app_version) && (() => {
                  const key = `${s.room_id}:setup`;
                  return (
                    <section className="rtvSection wide">
                      <h4><span aria-hidden>⚙</span>Για τεχνικό: ρύθμιση της TV <small>ιδιοκτήτης · κωδικός + 2FA · καταγράφεται</small></h4>
                      <div className="rtvTrial">
                        <span className="rtvLabel">Άνοιγμα ρύθμισης TV (10′)</span>
                        <span className="rtvValue"><small>Η οθόνη ρύθμισης της TV (σύνδεσμος δωματίου) ανοίγει μόνο μετά από αυτό, για 10 λεπτά: στην TV κρατήστε πατημένο το «Πίσω» 3 δευτερόλεπτα.</small></span>
                        {step.key === key
                          ? <span className="rtvStep">
                              <input placeholder="Αιτία, τουλάχιστον 5 χαρακτήρες (π.χ. αλλαγή Wi-Fi)" aria-describedby={`setupReasonHint-${s.room_id}`} value={setupReason[s.room_id] ?? ""} onChange={(e) => { const v = e.target.value; setSetupReason((x) => ({ ...x, [s.room_id]: v })); }} />
                              <input type="password" autoComplete="current-password" placeholder="Κωδικός σύνδεσης" value={step.password} onChange={(e) => setStep({ ...step, password: e.target.value })} />
                              <input inputMode="numeric" autoComplete="one-time-code" placeholder="2FA" value={step.code} onChange={(e) => setStep({ ...step, code: e.target.value })} />
                              <button type="button" className="rtvBtn primary" disabled={busy || !step.password || (setupReason[s.room_id] ?? "").trim().length < 5} onClick={() => void setupWindow(s.room_id, s.room_code, (setupReason[s.room_id] ?? "").trim())}>Άνοιγμα</button>
                              <button type="button" className="rtvBtn" onClick={() => setStep({ key: "", password: "", code: "" })}>Άκυρο</button>
                              {/* owner 15/12/2026: the button stayed grey with no explanation — say what is missing */}
                              <small id={`setupReasonHint-${s.room_id}`} className="rtvHint">{(setupReason[s.room_id] ?? "").trim().length < 5 ? "Γράψτε την αιτία με τουλάχιστον 5 χαρακτήρες." : !step.password ? "Γράψτε τον κωδικό σύνδεσης." : "\u00a0"}</small>
                            </span>
                          : <button type="button" className="rtvBtn" disabled={busy || !online} title={!online ? "Η TV είναι εκτός σύνδεσης" : undefined} onClick={() => setStep({ key, password: "", code: "" })}>⚙ Άνοιγμα ρύθμισης TV (10′)</button>}
                        {/* 3rd independent review (finding 1b): close it now (owner, no 2FA — it only takes rights away; recorded) */}
                        <button type="button" className="rtvBtn" disabled={busy} onClick={() => void setupClose(s.room_id)}>✕ Κλείσιμο ρύθμισης TV</button>
                        {where[s.room_id] === "setup" && msg[s.room_id] ? <div className={`rtvInline ${msg[s.room_id].startsWith("✗") ? "bad" : "ok"}`} role="status" style={{ gridColumn: "1 / -1" }}>{msg[s.room_id]}</div> : null}
                      </div>
                    </section>
                  );
                })()}
                {/* owner 2/12/2026: the report of every command with its confirmation, on the room's own screen —
                    who sent it, when it reached the TV, what the TV measured afterwards, and the cause of a failure */}
                {(history[s.room_id] ?? []).length > 0 && (
                  <section className="rtvSection wide">
                    <h4><span aria-hidden>📋</span>Αναφορές εντολών και επιβεβαιώσεις <small>τελευταίες {(history[s.room_id] ?? []).length}</small></h4>
                    <ol className="rtvTimeline">{(history[s.room_id] ?? []).map((h) => (
                      <li key={h.id ?? h.created_at + h.command} className={h.status === "EXECUTED" ? "ok" : bad(h.status) ? "bad" : "wait"}>
                        <div className="rtvTlHead"><b>{cmdName(h)}{h.value !== null && h.value !== undefined && h.command === "SET_VOLUME" ? ` ${h.value}%` : ""}</b><span className={`rtvPill ${h.status === "EXECUTED" ? "ok" : bad(h.status) ? "bad" : "off"}`}>{STATUS[h.status] ?? h.status}</span><span className="rtvTlTime">{at(h.created_at)}</span></div>
                        <div className="rtvTlMeta">
                          {h.source === "relock" ? "αυτόματο ξανακλείδωμα" : h.source === "auto" ? "αυτόματο" : h.source === "maintenance" ? "συντήρηση" : `από ${h.by ?? "χρήστη PMS"}`}
                          {h.not_before && h.not_before > h.created_at ? ` · για ${at(h.not_before)}` : ""}
                          {h.delivered_at ? ` · έφτασε στην TV ${at(h.delivered_at)}` : h.finished_at || bad(h.status) ? " · δεν έφτασε στην TV" : " · δεν έφτασε ακόμη στην TV"}
                          {h.finished_at ? ` · απάντηση ${at(h.finished_at)}` : ""}
                        </div>
                        {(h.result_volume !== null && h.result_volume !== undefined) || h.result_muted === 1 ? <div className="rtvTlProof">Μέτρηση TV: ένταση {h.result_volume ?? "—"}%{h.result_muted === 1 ? " · σίγαση" : ""}</div> : null}
                        {h.result_text ? <div className="rtvTlProof">Αναφορά TV: <code>{h.result_text}</code></div> : null}
                        {h.error ? <div className={bad(h.status) ? "rtvWhy" : "rtvTlMeta"}>{why(h.error, h.status) || h.error}</div> : bad(h.status) ? <div className="rtvWhy">{why("", h.status)}</div> : null}
                      </li>
                    ))}</ol>
                  </section>
                )}
              </div>
            </details>
          );
        })}
      </div>
    </Fold>
  );
}
