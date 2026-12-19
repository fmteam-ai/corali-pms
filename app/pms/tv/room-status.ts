import { appRunsLanguage, languageOfValue, type TvLanguageCode } from "../../../scripts/tv-command-core.mjs";
// Owner 13/12/2026 («πολύ μπερδεμένα — απλά και λειτουργικά»): what ONE room's TV needs, in one plain Greek sentence,
// with at most one recommended action — computed from the same data the page already loads (GET /api/pms/tv/sound,
// /api/pms/tv-devices, /api/pms/tv-privacy). The technical states stay here and in the technician area; the texts
// returned from this module are what the main area shows (tests/tv-simple-page.test.ts checks they carry no jargon).

export type SCap = { name: string; state: string; reason?: string; reported?: string[]; mechanism?: string | null };
export type SSelfCheck = { runId: number; status: "RUNNING" | "PASSED" | "FAILED" | "ABORTED"; caps: string[]; passed: string[]; failed: string[]; reason: string | null; confirmed: boolean; stale: boolean; finishedAt: number | null;
  incomplete?: { capability: string; status: string; error: string | null }[]; repeatIncomplete?: Record<string, number>; repeatWhy?: Record<string, { status: string; error: string | null }> };
export type SDevice = {
  deviceId: string; room: string | null; model: string; firmware: string; app: number | null; caps: SCap[]; allow?: Record<string, boolean>;
  trials?: Record<string, number>; trialCaps?: string[]; firmwareChange?: { from: string; to: string; at: number } | null; selfCheck?: SSelfCheck | null;
  profile?: string | null;
  /** what an automatic check cannot cover on this TV now and why (owner 13/12/2026, autoCoverage on the server) */
  autoCover?: { capability: string; why: string }[];
};
export type SScreen = {
  room_id: number; room_code: string; active: number; screen_seen_at: number | null; screen_interactive: number | null; app_version: number | null;
  volume_percent: number | null; volume_muted: number | null; menu_lock_state: string | null; lock_security_state?: string | null;
  /** the Android language (owner request of 15.12.2026) the TV reported in its last check (Corali TV ≥ 1.31) and when */
  system_locale?: string | null; system_locale_at?: number | null;
  /** how the screen is switched on / off (GET /api/pms/tv/sound): only «android_agent» takes SCREEN_ON / SCREEN_OFF from here */
  power_method?: string | null;
};
export type SCommand = { id?: number; room_id: number; command: string; status: string; error: string; created_at: number; source: string; value?: number | null };
export type SJob = { room_id: number; status: string; checks: Record<string, unknown>; ready_at_ms: number | null; staff_checked_at_ms: number | null; id: number; error_code?: string };

export const ONLINE_MS = 90_000;
/** what the automatic self-check covers (the rest — screen off / on — needs a person: «Έλεγχος τηλεόρασης») */
export const AUTO_CAPS = ["volume_control", "language", "settings_lock"];
export const SCREEN_CAPS = ["standby", "wake"];
export const LABEL: Record<string, string> = {
  volume_control: "ένταση", language: "γλώσσα", settings_lock: "κλείδωμα ρυθμίσεων", standby: "σβήσιμο οθόνης", wake: "άναμμα οθόνης", factory_menu: "μενού τεχνικού",
};
const isOk = (st: string | undefined) => st === "SUPPORTED_VERIFIED";
const proven = (d: SDevice | null, cap: string) => Boolean(d && isOk(d.caps.find((c) => c.name === cap)?.state));
const unsupported = (d: SDevice | null, cap: string) => { const c = d?.caps.find((x) => x.name === cap); return !c || c.state === "UNSUPPORTED" || (c.reported ?? []).length === 0 && !isOk(c.state); };
/** A trial / self-check can (re)run: the TV reports it, it is not proven HERE (never, or only on another firmware / app). */
const retrial = (reason?: string) => { const r = reason ?? ""; return r.startsWith("δηλώνεται από την TV") || r.startsWith("επαληθευμένο μόνο σε άλλο firmware") || r.startsWith("επαληθευμένο με "); };
export const needsCheck = (d: SDevice | null, cap: string) => { const c = d?.caps.find((x) => x.name === cap); return Boolean(c && !isOk(c.state) && c.state !== "UNSUPPORTED" && retrial(c.reason)); };
/** Screen on / off from the PMS is handed out only in rooms run by the app (the /api/pms/tv screenCommand rule). */
export const screenByApp = (s: Pick<SScreen, "power_method">) => s.power_method === undefined || s.power_method === "android_agent";
export const SCREEN_METHOD_REASON = "σβήνει / ανάβει από εδώ μόνο με τη μέθοδο «Εφαρμογή Corali TV»";
export const isOnline = (s: SScreen, now: number) => s.screen_seen_at !== null && now - s.screen_seen_at <= ONLINE_MS;
const list = (caps: string[]) => caps.map((c) => LABEL[c] ?? c).join(", ");
const mmss = (ms: number) => { const t = Math.max(0, Math.round(ms / 1000)); return `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`; };

/** Owner 13/12/2026: why an automatic check cannot cover a capability on this TV — in plain words. */
const UNCOVERED_TEXT: Record<string, string> = {
  NO_PROFILE: "άγνωστο μοντέλο τηλεόρασης",
  FAILED_ON_FIRMWARE: "απέτυχε σε αυτή την έκδοση της τηλεόρασης",
  NO_PERMISSION: "η τηλεόραση δεν έχει δώσει άδεια",
  NOT_RETRIAL: "δεν μπορεί να ελεγχθεί αυτόματα",
  NOT_REPORTED: "η τηλεόραση δεν δηλώνει ότι μπορεί να το κάνει (λείπει άδεια ή νέα έκδοση εφαρμογής)",
  NO_VOLUME_READING: "η τηλεόραση δεν έχει στείλει ακόμη την έντασή της",
  APP_TOO_OLD: "χρειάζεται νεότερη έκδοση της εφαρμογής στην τηλεόραση",
};
const INCOMPLETE_TEXT: Record<string, string> = {
  ROOM_OCCUPIED: "μπήκε επισκέπτης στο δωμάτιο",
  SELFCHECK_ABORTED: "ο έλεγχος σταμάτησε πριν φτάσει εδώ",
  SUPERSEDED: "αντικαταστάθηκε από άλλη εντολή",
  CAPABILITY_NOT_VERIFIED: "η τηλεόραση δεν πήρε την εντολή",
  CAPABILITY_CHANGED: "η τηλεόραση άλλαξε τις άδειές της κατά τον έλεγχο",
  CAPABILITY_FAILED: "καταγράφηκε αποτυχία σε άλλη τηλεόραση του ίδιου μοντέλου",
  CAPABILITY_REVOKED: "ανακλήθηκε η έγκριση για αυτό το μοντέλο",
  NOT_DELIVERED: "η εντολή δεν έφτασε στην τηλεόραση",
  NO_REPORT: "η τηλεόραση δεν απάντησε",
  DEVICE_UNBOUND: "η τηλεόραση αποσυνδέθηκε από το δωμάτιο",
};
const incompleteWhy = (x?: { status: string; error: string | null }) => !x ? "δεν ολοκληρώθηκε"
  : (x.error && INCOMPLETE_TEXT[x.error]) || (x.status === "TIMEOUT" || x.status === "UNVERIFIED" ? "η τηλεόραση δεν απάντησε εγκαίρως" : x.status === "PENDING" || x.status === "DELIVERED" ? "η τηλεόραση δεν πρόλαβε" : "δεν ολοκληρώθηκε");
/** the latest automatic check, finished and still about this TV as it is now (same firmware, app, binding) */
const finishedCheck = (d: SDevice | null) => d?.selfCheck && !d.selfCheck.stale && d.selfCheck.status !== "RUNNING" ? d.selfCheck : null;
/** A capability the latest finished check tried but did not finish (a rerun may finish it), with the reason. */
export function incompleteWhyOf(d: SDevice | null, cap: string): string | null {
  const sc = finishedCheck(d);
  if (!sc || sc.passed.includes(cap) || sc.failed.includes(cap)) return null;
  const x = sc.incomplete?.find((i) => i.capability === cap);
  return x || sc.caps.includes(cap) ? incompleteWhy(x) : null;
}
/**
 * A capability an automatic check cannot finish on this TV (a rerun would change nothing) → technician, with the
 * reason: the server's coverage (whatever the run state), or left incomplete by 2 runs in a row.
 */
export function uncoveredWhy(d: SDevice | null, cap: string): string | null {
  const u = d?.autoCover?.find((x) => x.capability === cap);
  if (u?.why === "VOLUME_LIMITS_TOO_NARROW") return null;   // the owner widens the limits (limitsTooNarrow)
  if (u) return UNCOVERED_TEXT[u.why] ?? "δεν μπορεί να ελεγχθεί αυτόματα";
  const sc = finishedCheck(d);
  const n = sc?.repeatIncomplete?.[cap] ?? 0;
  // the reason of the latest COUNTED run (not a later guest stop)
  const w = sc?.repeatWhy?.[cap];
  return n >= 2 ? `ο αυτόματος έλεγχος δεν ολοκληρώθηκε ${n} φορές στη σειρά (${w ? incompleteWhy(w) : incompleteWhyOf(d, cap) ?? "δεν ολοκληρώθηκε"})` : null;
}
/** Re-review 13/12/2026: the room's own volume limits (min ≈ max) leave no change to test — an owner setting. */
export const limitsTooNarrow = (d: SDevice | null) => Boolean(d?.autoCover?.some((x) => x.capability === "volume_control" && x.why === "VOLUME_LIMITS_TOO_NARROW"));
/** Left incomplete by 2+ runs in a row (the technician fixes the cause, then «Ξανά έλεγχος» stays available). */
const repeated = (d: SDevice | null, cap: string) => (finishedCheck(d)?.repeatIncomplete?.[cap] ?? 0) >= 2 && !d?.autoCover?.some((x) => x.capability === cap);
/** Review 13/12/2026: not proven, reported, and NOT a state a check may (re)try (no permission, FAIL, unknown model) → technician. */
export function stuckWhy(d: SDevice | null, cap: string): string | null {
  const c = d?.caps.find((x) => x.name === cap);
  if (!c || isOk(c.state) || unsupported(d, cap) || retrial(c.reason)) return null;
  const r = String(c.reason ?? "");
  if (r.startsWith("λείπει άδεια")) return "η τηλεόραση δεν έχει δώσει άδεια";
  if (r.startsWith("FAIL")) return "απέτυχε σε αυτή την έκδοση της τηλεόρασης";
  if (r.startsWith("άγνωστο μοντέλο")) return "άγνωστο μοντέλο τηλεόρασης";
  return "δεν έχει επιβεβαιωθεί σε αυτή την τηλεόραση";
}

export type Action = "refresh" | "lock" | "lock_now" | "wizard" | "selfcheck" | "confirm_selfcheck" | "ack_firmware";
export type Status = { tone: "ok" | "warn" | "bad" | "wait"; text: string; action: { kind: Action; label: string } | null; hint?: string };

/**
 * The room's ONE status sentence. Order: not reachable → protection not confirmed → unlocked → automatic check
 * running → automatic check failed / to confirm / incomplete → screen off / on still to check → firmware notice → ok.
 */
export function roomStatus(x: { s: SScreen; d: SDevice | null; now: number; isOwner: boolean; canAdmin: boolean; canLock: boolean; canPolicy?: boolean; relockAt?: number | null }): Status {
  const { s, d, now, isOwner, canAdmin, canLock } = x;
  const ownerOrAdmin = canLock;   // «Ξανά έλεγχος»: owner / admin only (the same people who may lock / unlock)
  if (!isOnline(s, now)) return { tone: "bad", text: "⚠ Χρειάζεται: η τηλεόραση είναι εκτός σύνδεσης — ελέγξτε ότι είναι στην πρίζα και στο Wi-Fi", action: { kind: "refresh", label: "Έλεγχος ξανά" } };
  // review 13/12/2026: open settings come FIRST (also during a self-check) — with the Lock button
  if (s.lock_security_state === "SECURITY_DEGRADED" || s.menu_lock_state === "PARTIAL") {
    return { tone: "bad", text: "⚠ Χρειάζεται: η προστασία των ρυθμίσεων δεν επιβεβαιώνεται — πατήστε Κλείδωμα", action: canLock ? { kind: "lock", label: "🔒 Κλείδωμα" } : null };
  }
  if (s.menu_lock_state === "UNLOCKED") {
    if (x.relockAt && x.relockAt > now) return { tone: "warn", text: `🔓 Ξεκλείδωτη — κλειδώνει αυτόματα σε ${mmss(x.relockAt - now)}`, action: canLock ? { kind: "lock_now", label: "🔒 Κλείδωμα τώρα" } : null };
    return { tone: "warn", text: "⚠ Χρειάζεται: οι ρυθμίσεις της τηλεόρασης είναι ξεκλείδωτες — πατήστε Κλείδωμα", action: canLock ? { kind: "lock", label: "🔒 Κλείδωμα" } : null };
  }
  // review 13/12/2026: a run still going on is shown as running even when the TV changed meanwhile (the tick ends it)
  if (d?.selfCheck?.status === "RUNNING") return { tone: "wait", text: "⏳ Γίνεται αυτόματος έλεγχος…", action: null, hint: "Η τηλεόραση δοκιμάζει μόνη της ένταση, γλώσσα και κλείδωμα. Στο τέλος κλειδώνει πάντα. Το «Κλείδωμα» δουλεύει και τώρα." };
  // re-review 13/12/2026: a capability proven meanwhile (e.g. a technician's test) is no longer listed from the old run
  const sc0 = finishedCheck(d);
  const sc = sc0 ? { ...sc0, passed: sc0.passed.filter((c) => !proven(d, c)), failed: sc0.failed.filter((c) => !proven(d, c)), incomplete: (sc0.incomplete ?? []).filter((i) => !proven(d, i.capability)) } : null;
  const label = (c: string) => LABEL[c] ?? c;
  // owner 13/12/2026 («παλι λαθος εχει»): EVERY capability not proven is accounted for before «Όλα εντάξει» —
  // retry (a check can do it) → owner / admin; screen on / off → «Έλεγχος τηλεόρασης»; volume limits too narrow →
  // the owner; everything else → technician. Every message also names the OTHER outstanding items.
  const autoLeft = AUTO_CAPS.filter((c) => needsCheck(d, c));
  const screenCaps = screenByApp(s) ? SCREEN_CAPS : [];
  const narrow = limitsTooNarrow(d) && autoLeft.includes("volume_control");
  const retry = autoLeft.filter((c) => !uncoveredWhy(d, c) && !(c === "volume_control" && narrow));
  const screenLeft = screenCaps.filter((c) => needsCheck(d, c));
  const tech: [string, string][] = [
    ...autoLeft.filter((c) => uncoveredWhy(d, c)).map((c) => [c, uncoveredWhy(d, c)!] as [string, string]),
    ...[...AUTO_CAPS, ...screenCaps].filter((c) => stuckWhy(d, c)).map((c) => [c, stuckWhy(d, c)!] as [string, string]),
  ];
  const left = (sc?.incomplete ?? []).filter((i) => !sc!.passed.includes(i.capability) && !sc!.failed.includes(i.capability));
  const leftText = left.length ? ` Δεν ολοκληρώθηκε: ${left.map((i) => `${label(i.capability)} (${incompleteWhy(i)})`).join(", ")}.` : "";
  const techText = tech.length ? ` Χρειάζεται και τεχνικό: ${tech.map(([c, w]) => `${label(c)} (${w})`).join(", ")}.` : "";
  const screenText = screenLeft.length ? ` Μετά: Έλεγχος τηλεόρασης (${list(screenLeft)}).` : "";
  const widen = x.canPolicy === false ? "ο ιδιοκτήτης τα αλλάζει στο ⚙ Ένταση" : "αλλάξτε τα στο ⚙ Ένταση";
  const narrowText = narrow ? ` Ένταση: τα όρια έντασης του δωματίου είναι πολύ κοντά μεταξύ τους για δοκιμή — ${widen}.` : "";
  const others = `${screenText}${narrowText}${techText}`;
  if (sc && sc.failed.length) return { tone: "bad", text: "⚠ Χρειάζεται τεχνικό", action: ownerOrAdmin ? { kind: "selfcheck", label: "Ξανά έλεγχος" } : null, hint: `Ο αυτόματος έλεγχος δεν πέτυχε για: ${list(sc.failed)}.${leftText}${others}` };
  if (sc && sc.passed.length && !sc.confirmed) {
    // the owner confirms knowing what was NOT checked (112: language left out, «Πέτυχαν: ένταση, κλείδωμα» only)
    return { tone: "warn", text: "⚠ Χρειάζεται: επιβεβαίωση του αυτόματου ελέγχου από τον ιδιοκτήτη", action: isOwner ? { kind: "confirm_selfcheck", label: "Επιβεβαίωση αυτόματου ελέγχου" } : null, hint: `Πέτυχαν: ${list(sc.passed)}.${leftText}${others}` };
  }
  if (retry.length) {
    // a capability that passed but whose confirmation was refused (the TV changed how it does it) is not «not checked»
    const whyOf = (c: string) => incompleteWhyOf(d, c) ?? (sc0?.confirmed && sc0.passed.includes(c) ? "πέτυχε, αλλά η επιβεβαίωση δεν έγινε δεκτή" : "δεν ελέγχθηκε ακόμη");
    const why = sc ? `${retry.map((c) => `${label(c)}: ${whyOf(c)}`).join(" · ")}. ` : "";
    const who = ownerOrAdmin ? "πατήστε" : "ο ιδιοκτήτης πατά";
    return sc
      ? { tone: "warn", text: `⚠ Χρειάζεται: ο αυτόματος έλεγχος δεν ολοκληρώθηκε (${list(retry)}) — ${who} Ξανά έλεγχος`, action: ownerOrAdmin ? { kind: "selfcheck", label: "Ξανά έλεγχος" } : null, hint: `${why}Γίνεται μόνο σε άδειο δωμάτιο. Στο τέλος η τηλεόραση κλειδώνει πάντα.${others}` }
      : { tone: "warn", text: `⚠ Χρειάζεται: αυτόματος έλεγχος (${list(retry)})`, action: ownerOrAdmin ? { kind: "selfcheck", label: "Αυτόματος έλεγχος" } : null, hint: `Γίνεται μόνο σε άδειο δωμάτιο. Στο τέλος η τηλεόραση κλειδώνει πάντα.${others}` };
  }
  // review 13/12/2026: standby / wake are tested only where the screen is run by the app — a room on another power
  // method never waits for a screen test (it would stay in «Χρειάζονται προσοχή» for nothing)
  if (screenLeft.length) {
    const text = d?.firmwareChange ? "⚠ Χρειάζεται: η τηλεόραση ενημερώθηκε μόνη της — πατήστε Έλεγχος τηλεόρασης" : `⚠ Χρειάζεται: δοκιμή εκκρεμεί (${list(screenLeft)})`;
    const hint = `${isOwner ? "" : "Τη δοκιμή την κάνει ο ιδιοκτήτης."}${narrowText}${techText}`.trim();
    return { tone: "warn", text, action: isOwner ? { kind: "wizard", label: "Έλεγχος τηλεόρασης" } : null, hint: hint || undefined };
  }
  if (tech.length) {
    // left incomplete twice: after the technician fixed the cause, the owner / admin can still run the check again
    const again = ownerOrAdmin && tech.some(([c]) => repeated(d, c));
    return { tone: "bad", text: `⚠ Χρειάζεται τεχνικό: ${list(tech.map(([c]) => c))}`, action: again ? { kind: "selfcheck", label: "Ξανά έλεγχος" } : null, hint: tech.map(([c, w]) => `${label(c)}: ${w}`).join(" · ") + "." + narrowText };
  }
  if (narrow) return { tone: "warn", text: `⚠ Χρειάζεται: τα όρια έντασης είναι πολύ κοντά μεταξύ τους για να ελεγχθεί η ένταση — ${widen}`, action: null };
  if (d?.firmwareChange) return { tone: "warn", text: "⚠ Χρειάζεται: η τηλεόραση ενημερώθηκε μόνη της — πατήστε Ελέγχθηκε", action: canAdmin ? { kind: "ack_firmware", label: "Ελέγχθηκε" } : null };
  return { tone: "ok", text: "✓ Όλα εντάξει", action: null };
}

/**
 * The row's quick 🔒 is «already locked» (disabled) only when the lock is confirmed — not while the status itself asks
 * for a lock (LOCKED but SECURITY_DEGRADED: the protection is not confirmed, «πατήστε Κλείδωμα»).
 */
export const quickLockDone = (s: Pick<SScreen, "menu_lock_state">, st: Pick<Status, "action">) => s.menu_lock_state === "LOCKED" && st.action?.kind !== "lock";

/** The main controls: which server command each one is, and which capability it depends on. */
export const CONTROLS = {
  on: { cap: "wake", cmd: "SCREEN_ON" }, off: { cap: "standby", cmd: "SCREEN_OFF" },
  volDown: { cap: "volume_control", cmd: "VOLUME_DOWN" }, volUp: { cap: "volume_control", cmd: "VOLUME_UP" }, mute: { cap: "volume_control", cmd: "MUTE" },
  lock: { cap: "settings_lock", cmd: "MENU_LOCK" }, unlock: { cap: "settings_lock", cmd: "MENU_UNLOCK" },
  el: { cap: "language", cmd: "SET_LANGUAGE" }, en: { cap: "language", cmd: "SET_LANGUAGE" }, fr: { cap: "language", cmd: "SET_LANGUAGE" },
  de: { cap: "language", cmd: "SET_LANGUAGE" }, it: { cap: "language", cmd: "SET_LANGUAGE" }, es: { cap: "language", cmd: "SET_LANGUAGE" },
} as const;
export type ControlKey = keyof typeof CONTROLS;

/** Why a control cannot be used now — a short plain reason shown UNDER it (null: it can be used). */
export function controlReason(x: { key: ControlKey; s: SScreen; d: SDevice | null; now: number; permitted: boolean; canRerun?: boolean; canPolicy?: boolean }): string | null {
  const { s, d, now } = x;
  const { cap, cmd } = CONTROLS[x.key];
  if (!x.permitted) return "δεν έχετε δικαίωμα";
  if (!isOnline(s, now)) return "εκτός σύνδεσης";
  // 13/12/2026: the server refuses screen on / off in a room not run by the app (NOT_ANDROID_AGENT) — say so before
  if ((cmd === "SCREEN_ON" || cmd === "SCREEN_OFF") && !screenByApp(s)) return SCREEN_METHOD_REASON;
  if (!d) return null;                                   // an older TV without its own identity: the old rules
  if (cmd === "MENU_LOCK") return null;                  // locking is always possible (the server lets every lock through)
  if (d.allow ? d.allow[cmd] : proven(d, cap)) return null;
  if (d.selfCheck?.status === "RUNNING" && AUTO_CAPS.includes(cap)) return "περιμένει τον αυτόματο έλεγχο";
  if (unsupported(d, cap)) return "δεν υποστηρίζεται σε αυτή την τηλεόραση";
  // 13/12/2026: the real reason when the automatic check cannot cover it
  const why = String(d.caps.find((c) => c.name === cap)?.reason ?? "");
  if (why.startsWith("λείπει άδεια")) return "η τηλεόραση δεν έχει δώσει άδεια — χρειάζεται τεχνικό";
  if (why.startsWith("FAIL")) return "απέτυχε σε αυτή την έκδοση — χρειάζεται τεχνικό";
  if (why.startsWith("άγνωστο μοντέλο")) return "άγνωστο μοντέλο — χρειάζεται τεχνικό";
  if (AUTO_CAPS.includes(cap)) {
    const sc = finishedCheck(d);
    if (sc && sc.passed.includes(cap) && !sc.confirmed) return "πέτυχε — περιμένει επιβεβαίωση από τον ιδιοκτήτη";
    if (cap === "volume_control" && limitsTooNarrow(d)) return x.canPolicy === false ? "τα όρια έντασης είναι πολύ κοντά μεταξύ τους — ο ιδιοκτήτης τα αλλάζει στο ⚙ Ένταση" : "τα όρια έντασης είναι πολύ κοντά μεταξύ τους — αλλάξτε τα στο ⚙ Ένταση";
    const u = uncoveredWhy(d, cap);
    if (u) return `χρειάζεται τεχνικό — ${u}`;
    const inc = incompleteWhyOf(d, cap);
    const press = x.canRerun === false ? "ο ιδιοκτήτης πατά Ξανά έλεγχος" : "Ξανά έλεγχος";
    return inc ? `ο έλεγχος δεν ολοκληρώθηκε (${inc}) — ${press}` : "χρειάζεται αυτόματος έλεγχος";
  }
  if (SCREEN_CAPS.includes(cap)) return "χρειάζεται Έλεγχος τηλεόρασης";
  return "χρειάζεται τεχνικό";
}

/** A command's outcome in plain words. */
export const SHORT: Record<string, string> = {
  CAPABILITY_NOT_VERIFIED: "δεν έχει ελεγχθεί σε αυτή την τηλεόραση", ROOM_OCCUPIED: "υπάρχει επισκέπτης στο δωμάτιο", SCREEN_IS_OFF: "η οθόνη είναι σβηστή — πατήστε πρώτα Άναμμα",
  NOT_DELIVERED: "η τηλεόραση δεν απάντησε (σβηστή ή εκτός Wi-Fi)", NO_REPORT: "η τηλεόραση δεν επιβεβαίωσε", SUPERSEDED: "αντικαταστάθηκε από νεότερη εντολή",
  APP_TOO_OLD: "η εφαρμογή της τηλεόρασης χρειάζεται ενημέρωση", LOCK_APP_TOO_OLD: "η εφαρμογή της τηλεόρασης χρειάζεται ενημέρωση", NO_SCREEN: "δεν υπάρχει τηλεόραση σε αυτό το δωμάτιο",
  LANGUAGE_NOT_SUPPORTED: "η τηλεόραση δεν δέχεται αλλαγή γλώσσας", LANGUAGE_NOT_APPLIED: "η γλώσσα δεν άλλαξε", STATE_NOT_CONFIRMED: "η τηλεόραση δεν επιβεβαίωσε την αλλαγή",
  TOO_MANY_ATTEMPTS: "πολλές προσπάθειες — δοκιμάστε σε 15 λεπτά", NETWORK: "δεν στάλθηκε (δίκτυο)", OWNER_ADMIN_ONLY: "μόνο ιδιοκτήτης ή διαχειριστής",
  SELFCHECK_ABORTED: "σταμάτησε ο αυτόματος έλεγχος",
  // the TV's own lock results (menuLockVerdict)
  HOTEL_MODE_ON: "η «λειτουργία ξενοδοχείου» της τηλεόρασης είναι ανοιχτή — τεχνικός", NO_STATE: "η τηλεόραση δεν ανέφερε την κατάσταση", STATE_PARTIAL: "κλείδωσε μόνο εν μέρει", REJECTED: "η τηλεόραση το αρνήθηκε",
  ATTESTATION_INVALID: "η τηλεόραση δεν πέρασε τον έλεγχο γνησιότητας — τεχνικός",
  AT_MIN: "είναι ήδη στην ελάχιστη ένταση", AT_MAX: "είναι ήδη στη μέγιστη ένταση",
  NOT_ANDROID_AGENT: SCREEN_METHOD_REASON, NOT_FOUND: "δεν υπάρχει τηλεόραση σε αυτό το δωμάτιο",
  MIN_NEEDS_MAX: "η ελάχιστη ισχύει μόνο μαζί με μέγιστη", REASON_REQUIRED: "γράψτε την αιτία", ONE_ROOM_ONLY: "με επισκέπτη μέσα ξεκλειδώνεται ένα δωμάτιο τη φορά", VALUE_REQUIRED: "λείπει η τιμή της έντασης",
  UNAUTHENTICATED: "συνδεθείτε ξανά", FORBIDDEN: "δεν έχετε δικαίωμα", INVALID_INPUT: "μη έγκυρα στοιχεία", INVALID: "μη έγκυρα στοιχεία", NOT_ALLOWED: "δεν επιτρέπεται τώρα",
  // the technician section (/api/pms/tv, tv-devices, tv-profiles, tv-privacy) — the same plain words everywhere
  NO_HOTEL: "δεν έχει οριστεί η θέση του ξενοδοχείου", ALREADY_LATEST: "η εφαρμογή της τηλεόρασης είναι ήδη η πιο πρόσφατη",
  PILOT_NOT_AVAILABLE: "η δοκιμαστική ενημέρωση δεν είναι διαθέσιμη εδώ", PILOT_ONLY_FROM_1_21: "η δοκιμαστική ενημέρωση γίνεται μόνο από την έκδοση 1.21",
  IDENTITIES_FULL: "η λίστα προστατευμένων λογαριασμών είναι γεμάτη", INVALID_EMAIL: "μη έγκυρο email", PROTECTED_PACKAGE: "αυτή η εφαρμογή δεν αφαιρείται",
  NO_INSTALL_WINDOW: "δεν είναι ανοιχτή η εγγραφή τηλεοράσεων", NOT_PENDING: "η τηλεόραση δεν περιμένει έγκριση", NO_IDENTIFY_REQUEST: "πατήστε πρώτα «Αναγνώριση»",
  NO_IDENTIFY_ACK: "η τηλεόραση δεν έδειξε ακόμη την αναγνώριση", CORRELATION_REQUIRED: "επιβεβαιώστε πρώτα ότι είναι η σωστή τηλεόραση",
  ROOM_HAS_TV: "το δωμάτιο έχει ήδη τηλεόραση", SAME_ROOM: "η τηλεόραση είναι ήδη σε αυτό το δωμάτιο", EXISTS: "υπάρχει ήδη",
  INVALID_CAPABILITY: "άγνωστη λειτουργία", ADMIN_REQUIRED: "μόνο διαχειριστής", NOT_APPROVABLE: "δεν μπορεί να εγκριθεί",
  PHYSICAL_EVIDENCE_REQUIRED: "χρειάζεται πραγματική δοκιμή στην τηλεόραση", SECOND_ADMIN_REQUIRED: "χρειάζεται έγκριση από δεύτερο διαχειριστή",
  FAILED_ON_FIRMWARE: "απέτυχε σε αυτή την έκδοση της τηλεόρασης",
  COMPONENT_NOT_REPORTED: "η τηλεόραση δεν δηλώνει αυτή τη λειτουργία", TRIAL_RUNNING: "γίνεται ήδη δοκιμή", NO_JOB: "δεν υπάρχει καθαρισμός check-out για δοκιμή",
  NO_TRIAL_RESULT: "δεν υπάρχει αποτέλεσμα δοκιμής", ALREADY_RAN: "ο αυτόματος έλεγχος έγινε ήδη για αυτή την έκδοση",
  ROOM_OCCUPIED_CONFIRM: "υπάρχει επισκέπτης — χρειάζεται επιβεβαίωση", NOT_BOUND: "η τηλεόραση δεν είναι συνδεδεμένη με δωμάτιο",
  NOT_VERIFIED: "η τηλεόραση δεν είναι επιβεβαιωμένη", PAIRING_CODE_INVALID: "λάθος κωδικός σύζευξης", ROOM_HAS_VERIFIED_TV: "το δωμάτιο έχει ήδη επιβεβαιωμένη τηλεόραση",
  NOT_PAIRED: "η τηλεόραση δεν είναι συζευγμένη",
};
export const plainError = (code: string, status = "FAILED") => SHORT[code] ?? ACTION_ERR[code] ?? (status === "TIMEOUT" ? SHORT.NOT_DELIVERED : status === "UNVERIFIED" ? SHORT.NO_REPORT : status === "CANCELLED" ? "ακυρώθηκε" : "η τηλεόραση δεν το έκανε — αν επαναληφθεί, τεχνικός");
export function feedback(c: SCommand | null | undefined): { tone: "ok" | "wait" | "bad"; text: string } | null {
  if (!c) return null;
  if (c.status === "EXECUTED") return { tone: "ok", text: "✓ Έγινε" };
  if (c.status === "PENDING" || c.status === "DELIVERED") return { tone: "wait", text: "⏳ Περιμένει την τηλεόραση…" };
  return { tone: "bad", text: `✗ Δεν έγινε: ${plainError(c.error, c.status)}` };
}

export const NEW_APP_CLEANUP = "Καθαρισμός στο check-out: ⚠ η εφαρμογή της τηλεόρασης ενημερώθηκε — ο ιδιοκτήτης κάνει μία δοκιμή καθαρισμού μετά το επόμενο check-out (Δοκιμές σε αυτή την TV)· μέχρι τότε ελέγχει το προσωπικό";
/** Check-out cleaning in one line + at most one button. `verdict` is the shared privacy verdict of the room's latest job. */
export function privacyLine(x: { d: SDevice | null; enabled: boolean; verdict: { state: string; code: string } | null; canReview: boolean }): { tone: "ok" | "warn" | "wait" | "muted"; text: string; review: boolean } {
  const auto = proven(x.d, "privacy_cleanup");
  if (!x.enabled) return { tone: "muted", text: "Καθαρισμός στο check-out: δεν είναι ενεργός σε αυτό το δωμάτιο", review: false };
  if (!x.verdict) return { tone: "muted", text: auto ? "Καθαρισμός στο check-out: γίνεται αυτόματα στο επόμενο check-out" : "Καθαρισμός στο check-out: στο επόμενο check-out ελέγχει το προσωπικό", review: false };
  // owner 16/12/2026 (TV 112, Corali TV 1.32): the last clearing was done by the PREVIOUS app version — the new one is
  // not certified yet, so the next check-out would NOT clear by itself. Never «✓ ready» then: say what is needed.
  if (x.verdict.state === "done" && needsCheck(x.d, "privacy_cleanup")) return { tone: "warn", text: NEW_APP_CLEANUP, review: false };
  if (x.verdict.state === "done") return { tone: "ok", text: "Καθαρισμός στο check-out: ✓ καθαρίστηκε από τα στοιχεία του επισκέπτη — έτοιμη για τον επόμενο", review: false };
  if (["QUEUED", "RUNNING", "RETRY_PENDING"].includes(x.verdict.code)) return { tone: "wait", text: "Καθαρισμός στο check-out: ⏳ γίνεται τώρα…", review: false };
  return { tone: "warn", text: "Καθαρισμός στο check-out: ⚠ χρειάζεται έλεγχος — δείτε ότι οι εφαρμογές (YouTube, Netflix…) είναι αποσυνδεδεμένες και πατήστε Ελέγχθηκε", review: x.canReview };
}

/** Refusals of the owner's actions (verification, tests, emergency) in plain words. */
export const ACTION_ERR: Record<string, string> = {
  STEP_UP_REQUIRED: "γράψτε τον κωδικό σύνδεσης", STEP_UP_FAILED: "λάθος κωδικός ή κωδικός 2FA", SECOND_FACTOR_REQUIRED: "χρειάζεται και ο κωδικός 2FA", TOTP_REPLAYED: "ο κωδικός 2FA χρησιμοποιήθηκε ήδη — περιμένετε τον επόμενο κωδικό",
  SECOND_FACTOR_NOT_ENABLED: "ενεργοποιήστε πρώτα τον κωδικό 2FA στο προφίλ σας", STEP_UP_LOCKED: "πολλές λάθος προσπάθειες — ξανά σε 15 λεπτά",
  OWNER_VERIFICATION_REQUIRED: "μόνο ο ιδιοκτήτης", OWNER_ONLY: "μόνο ο ιδιοκτήτης", ROOM_OCCUPIED: "υπάρχει επισκέπτης — γίνεται μόνο σε άδειο δωμάτιο",
  BINDING_CHANGED: "η τηλεόραση άλλαξε δωμάτιο — ανανεώστε τη σελίδα", NOT_ACTIVE: "η τηλεόραση δεν είναι ενεργή", UNSUPPORTED: "δεν υποστηρίζεται σε αυτή την τηλεόραση",
  NOT_REPORTED: "η τηλεόραση δεν το δηλώνει", ALREADY_VERIFIED: "είναι ήδη εντάξει", TRIAL_NOT_ALLOWED: "δεν δοκιμάζεται με αυτόν τον τρόπο σβησίματος",
  NO_TRIAL: "η δοκιμή έληξε (15 λεπτά) — ξεκινήστε ξανά", NO_EXECUTED_COMMAND: "η τηλεόραση δεν έδειξε πραγματική αλλαγή", ALL_USERS_CHECK_REQUIRED: "χρειάζεται νεότερη εφαρμογή στην τηλεόραση",
  NO_PROFILE: "άγνωστο μοντέλο τηλεόρασης", SELFCHECK_RUNNING: "γίνεται ήδη αυτόματος έλεγχος", NOTHING_TO_CHECK: "δεν υπάρχει κάτι να ελεγχθεί αυτόματα",
  NO_SELFCHECK_RESULT: "δεν υπάρχει αποτέλεσμα για επιβεβαίωση", ALREADY_CONFIRMED: "έχει ήδη επιβεβαιωθεί", SELFCHECK_STALE: "ο έλεγχος είναι παλιός — πατήστε Ξανά έλεγχος",
  REASON_REQUIRED: "γράψτε την αιτία (τουλάχιστον 5 γράμματα)", TV_OFFLINE: "η τηλεόραση είναι εκτός σύνδεσης", EMERGENCY_LIMIT: "έγιναν ήδη 3 έκτακτα ξεκλειδώματα σήμερα σε αυτό το δωμάτιο",
  TV_UNLOCKED: "οι ρυθμίσεις είναι ξεκλείδωτες — πατήστε πρώτα Κλείδωμα", OWNER_ADMIN_ONLY: "μόνο ιδιοκτήτης ή διαχειριστής", NOT_NEEDED: "δεν χρειάζεται έλεγχος", CHANGED: "η τηλεόραση άλλαξε — δοκιμάστε ξανά",
  NO_JOB: "δεν υπάρχει check-out που περιμένει καθαρισμό", TRIAL_RUNNING: "ο καθαρισμός τρέχει ήδη — περιμένετε",
  FAILED_ON_FIRMWARE: "ο καθαρισμός έχει αποτύχει σε αυτή την τηλεόραση — καλέστε τον τεχνικό", NO_TRIAL_RESULT: "δεν υπάρχει ακόμη αποτέλεσμα — περιμένετε λίγο",
  COMPONENT_NOT_REPORTED: "λείπει το πρόσθετο καθαρισμού στην τηλεόραση — καλέστε τον τεχνικό",
  NO_SCREEN: "δεν υπάρχει τηλεόραση σε αυτό το δωμάτιο", NOTHING_TO_ACK: "δεν υπάρχει κάτι να ελεγχθεί", INVALID_INPUT: "μη έγκυρα στοιχεία", NETWORK: "δεν στάλθηκε (δίκτυο)", FORBIDDEN: "δεν επιτρέπεται",
};
export const actionError = (code: string) => ACTION_ERR[code] ?? SHORT[code] ?? "δεν έγινε — δοκιμάστε ξανά";

// ───────────── owner 13/12/2026 («ρύθμιση για ελάχιστη και μέγιστη ένταση») ─────────────
/** A room's volume settings as the simple page edits them (the sound policy: start volume at arrival, minimum, maximum). */
export type VolumeSettings = { defaultVolume: number | null; minVolume: number | null; maxVolume: number | null; enforceMax: boolean };
/** The TV model's own range, from its profile (e.g. HORIZON / Xiaomi: 5–60 %, 20 % at power-on). */
export type VolumeHint = { min?: number; max?: number; defaultOn?: number };

/** The one line on the card, e.g. «Ένταση: 8% στην άφιξη · όρια 5–30%». */
export function volumeLine(p: VolumeSettings | null | undefined): string {
  if (!p || (p.defaultVolume === null && p.maxVolume === null && p.minVolume === null)) return "Ένταση: δεν έχει ρυθμιστεί";
  const start = p.defaultVolume === null ? "" : `${p.defaultVolume}% στην άφιξη`;
  const limits = !enforcedLimits(p) ? "χωρίς όρια" : p.minVolume ? `όρια ${p.minVolume}–${p.maxVolume}%` : `έως ${p.maxVolume}%`;
  return `Ένταση: ${[start, limits].filter(Boolean).join(" · ")}`;
}

const pct = (v: number) => Math.min(100, Math.max(0, Math.round(v)));
/** Keep «Ελάχιστη ≤ Αρχική ≤ Μέγιστη» after one value changed: the other two move with it, the changed one stays. */
export function orderVolumes(v: { defaultVolume: number; minVolume: number; maxVolume: number }, changed: "defaultVolume" | "minVolume" | "maxVolume") {
  let { defaultVolume: d, minVolume: lo, maxVolume: hi } = { defaultVolume: pct(v.defaultVolume), minVolume: pct(v.minVolume), maxVolume: pct(v.maxVolume) };
  if (changed === "minVolume") { if (d < lo) d = lo; if (hi < d) hi = d; }
  else if (changed === "maxVolume") { if (d > hi) d = hi; if (lo > d) lo = d; }
  else { if (lo > d) lo = d; if (hi < d) hi = d; }
  return { defaultVolume: d, minVolume: lo, maxVolume: hi };
}

type NullableVolumes = { defaultVolume: number | null; minVolume?: number | null; maxVolume: number | null };
/**
 * review 13/12/2026 (technician «Ήχος»): orderVolumes for fields that may be empty — after one value changed, the
 * other set values move so that min ≤ start ≤ max holds (the API refuses any other order, never reorders it).
 */
export function keepOrder<T extends NullableVolumes>(p: T, changed: "defaultVolume" | "minVolume" | "maxVolume"): T {
  let d = p.defaultVolume, lo = p.minVolume ?? null, hi = p.maxVolume;
  if (changed === "minVolume" && lo !== null) { if (d !== null && d < lo) d = lo; if (hi !== null && hi < (d ?? lo)) hi = d ?? lo; }
  else if (changed === "maxVolume" && hi !== null) { if (d !== null && d > hi) d = hi; if (lo !== null && lo > (d ?? hi)) lo = d ?? hi; }
  else if (changed === "defaultVolume" && d !== null) { if (lo !== null && lo > d) lo = d; if (hi !== null && hi < d) hi = d; }
  return { ...p, defaultVolume: d, minVolume: lo, maxVolume: hi };
}
/** Why the API would refuse this policy (the same rule as lib/tv-sound-input.ts volumeOrderOk), or null. */
export function policyProblem(p: NullableVolumes): "MIN_NEEDS_MAX" | "INVALID_INPUT" | null {
  const lo = p.minVolume ?? null, d = p.defaultVolume, hi = p.maxVolume;
  if (lo !== null && hi === null) return "MIN_NEEDS_MAX";
  if ((lo !== null && hi !== null && lo > hi) || (lo !== null && d !== null && d < lo) || (hi !== null && d !== null && d > hi)) return "INVALID_INPUT";
  return null;
}

/**
 * review 13/12/2026 (technician «Ήχος», bulk policy): the minimum each selected room gets.
 * - limits switched off, or «χωρίς ελάχιστη» ticked → no minimum for any room (cleared, never refused);
 * - a minimum typed → that minimum;
 * - empty → each room keeps its own minimum.
 * A kept / typed minimum is lowered to the new start and maximum when above them. `groups` = one save per minimum;
 * `cleared` = the rooms that had a minimum and lose it (named in the confirm).
 */
export function bulkMinimums(p: NullableVolumes & { enforceMax: boolean }, clearMin: boolean, roomIds: number[], current: Record<number, { minVolume?: number | null } | null | undefined>) {
  const fit = (lo: number | null) => (lo === null ? null : Math.min(lo, p.defaultVolume ?? lo, p.maxVolume ?? lo));
  const none = clearMin || !p.enforceMax;
  const groups = new Map<number | null, number[]>();
  const cleared: number[] = [];
  for (const id of roomIds) {
    const had = current[id]?.minVolume ?? null;
    const lo = none ? null : fit(p.minVolume ?? had);
    if (lo === null && had !== null) cleared.push(id);
    groups.set(lo, [...(groups.get(lo) ?? []), id]);
  }
  return { groups, cleared, none };
}

/** What the «Ένταση» panel opens with: the room's settings, else the hotel's preset inside the TV model's range. */
export function volumeDraft(p: VolumeSettings | null | undefined, preset: Partial<VolumeSettings> | null | undefined, hint: VolumeHint | null | undefined) {
  const lo0 = hint?.min ?? 0, hi0 = hint?.max ?? 100, fit = (v: number) => Math.min(hi0, Math.max(lo0, v));
  const has = p && (p.defaultVolume !== null || p.maxVolume !== null);
  const d = has ? p!.defaultVolume ?? p!.minVolume ?? 8 : fit(preset?.defaultVolume ?? hint?.defaultOn ?? 8);
  const hi = has ? p!.maxVolume ?? 100 : fit(preset?.maxVolume ?? 30);
  const lo = has ? p!.minVolume ?? 0 : fit(preset?.minVolume ?? hint?.min ?? 0);
  const enforce = has ? p!.enforceMax : preset?.enforceMax ?? true;
  return { ...orderVolumes({ defaultVolume: d, minVolume: Math.min(lo, d), maxVolume: Math.max(hi, d) }, "defaultVolume"), enforceMax: enforce };
}

/** The room's enforced limits, as the server applies them (one switch for both, only with a maximum), or null. */
export function enforcedLimits(p: VolumeSettings | null | undefined): { lo: number; hi: number } | null {
  return p && p.enforceMax && p.maxVolume !== null ? { lo: p.minVolume ?? 0, hi: p.maxVolume } : null;
}
/**
 * The confirm of «Ένταση όλων σε N%» — true to what the server does (emptyOnly + limitVolumeCommand): rooms in use are
 * skipped, rooms whose limits do not allow N get the nearest volume inside them, all others exactly N.
 */
export function volumeAsk(value: number, roomIds: number[], policies: Record<number, VolumeSettings | undefined>): string {
  const moved = roomIds.filter((id) => { const l = enforcedLimits(policies[id]); return l !== null && (value < l.lo || value > l.hi); });
  const exact = roomIds.length - moved.length;
  return [`Ένταση ${value}% στις τηλεοράσεις των άδειων δωματίων;`,
    "Τα δωμάτια με επισκέπτη (ή με άφιξη σήμερα) δεν αλλάζουν.",
    exact ? `${exact === 1 ? "1 δωμάτιο παίρνει" : `${exact} δωμάτια παίρνουν`} ακριβώς ${value}%.` : "",
    moved.length ? `${moved.length === 1 ? "1 δωμάτιο έχει" : `${moved.length} δωμάτια έχουν`} όρια που δεν το επιτρέπουν: ${moved.length === 1 ? "παίρνει" : "παίρνουν"} την πιο κοντινή ένταση μέσα στα όριά ${moved.length === 1 ? "του" : "τους"}.` : ""].filter(Boolean).join("\n\n");
}

// ───────────── owner 13/12/2026 («αν προστεθούν 20 δωμάτια πώς θα είναι;»): the compact list ─────────────
/** One row of the list: the room's ONE status (roomStatus) shortened to a few words, and whether it needs attention. */
export type RoomRow = { room_id: number; room_code: string; tone: Status["tone"]; short: string; attention: boolean; offline: boolean };

/** The status sentence of roomStatus in a few words for the row («εντάξει», «εκτός σύνδεσης», «χρειάζεται επιβεβαίωση» …). */
export function shortStatus(st: Status, online: boolean): string {
  if (!online) return "εκτός σύνδεσης";
  if (st.tone === "ok") return "εντάξει";
  if (st.tone === "wait") return "αυτόματος έλεγχος…";
  const t = st.text;
  if (t.includes("επιβεβαίωση")) return "χρειάζεται επιβεβαίωση";
  if (t.includes("προστασία")) return "χρειάζεται κλείδωμα";
  if (t.includes("ξεκλείδωτ") || t.startsWith("🔓")) return "ξεκλείδωτη";
  if (t.includes("τεχνικό")) return "χρειάζεται τεχνικό";
  if (t.includes("ενημερώθηκε")) return "ενημερώθηκε μόνη της";
  if (t.includes("δεν ολοκληρώθηκε")) return "ο έλεγχος δεν ολοκληρώθηκε";
  if (t.includes("αυτόματος έλεγχος")) return "χρειάζεται αυτόματος έλεγχος";
  if (t.includes("δοκιμή")) return "χρειάζεται δοκιμή";
  return "χρειάζεται προσοχή";
}

export function roomRow(s: Pick<SScreen, "room_id" | "room_code">, st: Status, online: boolean): RoomRow {
  return { room_id: s.room_id, room_code: s.room_code, tone: online ? st.tone : "bad", short: shortStatus(st, online), attention: !online || st.tone === "bad" || st.tone === "warn", offline: !online };
}

/** Rows needing attention first, then by room number (101, 102 … 1001: numbers in order, not as text). */
export function sortRows<T extends RoomRow>(rows: T[]): T[] {
  return [...rows].sort((a, b) => Number(b.attention) - Number(a.attention) || a.room_code.localeCompare(b.room_code, "el", { numeric: true }));
}

export type RowFilter = "all" | "attention";
/** The filter and the room search; `keep` (the open row) always stays visible. */
export function filterRows<T extends RoomRow>(rows: T[], filter: RowFilter, query: string, keep: number | null = null): T[] {
  const q = query.trim().toLowerCase();
  return rows.filter((r) => r.room_id === keep || ((filter === "all" || r.attention) && (!q || r.room_code.toLowerCase().includes(q))));
}

/** «Χρειάζονται προσοχή» when any room needs it, otherwise «Όλα» — until the person picks one. */
export const defaultFilter = (rows: RoomRow[]): RowFilter => (rows.some((r) => r.attention) ? "attention" : "all");

/** «20 τηλεοράσεις · 18 εντάξει · 1 χρειάζεται προσοχή · 1 εκτός σύνδεσης» (a part with 0 is left out, except «εντάξει»). */
export function summaryLine(rows: RoomRow[]): string {
  const n = rows.length, off = rows.filter((r) => r.offline).length, att = rows.filter((r) => r.attention && !r.offline).length, ok = rows.filter((r) => r.tone === "ok").length;
  const checking = rows.filter((r) => !r.offline && r.tone === "wait").length;
  return [`${n} ${n === 1 ? "τηλεόραση" : "τηλεοράσεις"}`, `${ok} εντάξει`, att ? `${att} ${att === 1 ? "χρειάζεται" : "χρειάζονται"} προσοχή` : "", checking ? `${checking} σε έλεγχο` : "", off ? `${off} εκτός σύνδεσης` : ""].filter(Boolean).join(" · ");
}

/** The TV's language as last set and confirmed from the PMS (values: LANGUAGE_VALUES); null: not known. */
export function roomLanguage(history: SCommand[] | undefined): TvLanguageCode | null {
  const last = lastLanguageCommand(history);
  return last ? languageOfValue(last.value) : null;
}
/** The newest SET_LANGUAGE the TV confirmed. */
const lastLanguageCommand = (history: SCommand[] | undefined) =>
  [...(history ?? [])].filter((h) => h.command === "SET_LANGUAGE" && h.status === "EXECUTED").sort((a, b) => (b.id ?? b.created_at) - (a.id ?? a.created_at))[0];

/** The language buttons of a room's card: the six PMS languages on Corali TV ≥ 1.31, Ελληνικά / English before. */
export const LANGUAGE_BUTTONS: { lang: TvLanguageCode; label: string; short: string }[] = [
  { lang: "el", label: "🇬🇷 Ελληνικά", short: "ΕΛ" }, { lang: "en", label: "🇬🇧 English", short: "EN" }, { lang: "fr", label: "🇫🇷 Français", short: "FR" },
  { lang: "de", label: "🇩🇪 Deutsch", short: "DE" }, { lang: "it", label: "🇮🇹 Italiano", short: "IT" }, { lang: "es", label: "🇪🇸 Español", short: "ES" },
];
/**
 * The TV's language for the room's card (owner 15/12/2026: «να υπάρχει ένδειξη στο PMS, σε ποια γλώσσα είναι η
 * τηλεόραση τη κάθε στιγμή»): what the TV itself reports (Corali TV ≥ 1.31, every ~20 s) — «now» while it is online;
 * otherwise the last report with its time; on an older app the language the PMS last set and the TV confirmed. null: not
 * known. Never guessed from the booking.
 */
export function tvLanguageNow(s: SScreen, history: SCommand[] | undefined, now: number): { text: string; source: "tv" | "tv_old" | "command" } | null {
  const name = (tag: string) => {
    const b = LANGUAGE_BUTTONS.find((x) => x.lang === tag.split("-")[0].toLowerCase());
    return b ? b.label.split(" ").slice(1).join(" ") : tag;
  };
  const cmd = lastLanguageCommand(history);
  if (s.system_locale && s.system_locale_at) {
    if (isOnline(s, now) && now - s.system_locale_at <= ONLINE_MS) return { text: name(s.system_locale), source: "tv" };
    // a language the PMS set (and the TV confirmed) after the last report wins over that old report
    if (cmd && cmd.created_at > s.system_locale_at && languageOfValue(cmd.value)) return { text: `${name(languageOfValue(cmd.value)!)} (από την τελευταία εντολή)`, source: "command" };
    const d = new Date(s.system_locale_at);
    const at = `${String(d.getDate()).padStart(2, "0")}/${String(d.getMonth() + 1).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    return { text: `${name(s.system_locale)} (τελευταία ένδειξη ${at})`, source: "tv_old" };
  }
  const l = roomLanguage(history);
  return l ? { text: `${name(l)} (από την τελευταία εντολή)`, source: "command" } : null;
}
export const languageButtons = (appVersion: number | null) => LANGUAGE_BUTTONS.filter((b) => appRunsLanguage(appVersion, b.lang));

/** The result of a bulk action in one plain line: how many rooms got it, and which did not and why. */
export function bulkResult(results: Record<string, { queued: boolean; error?: string; command?: string; value?: number | null }> | undefined, codeOf: (roomId: number) => string, want: number | null = null): { tone: "ok" | "bad"; text: string } {
  const all = Object.entries(results ?? {});
  const sent = all.filter(([, r]) => r.queued).length;
  const not = all.filter(([, r]) => !r.queued).map(([id, r]) => `${codeOf(Number(id))} (${plainError(r.error ?? "")})`);
  // «Ένταση όλων σε N%»: the rooms whose limits gave another volume, with the volume they got
  const moved = want === null ? [] : all.filter(([, r]) => r.queued && r.value !== undefined && r.value !== null && r.value !== want).map(([id, r]) => `${codeOf(Number(id))} → ${r.value}%`);
  return { tone: sent ? "ok" : "bad", text: `${sent ? `✓ Στάλθηκε σε ${sent} ${sent === 1 ? "δωμάτιο" : "δωμάτια"}.` : "✗ Δεν στάλθηκε σε κανένα δωμάτιο."}${moved.length ? ` Μέσα στα όριά τους: ${moved.join(", ")}.` : ""}${not.length ? ` Δεν στάλθηκε: ${not.join(", ")}.` : ""}` };
}

/**
 * Owner 18/12/2026 («δεν καταλαβαίνω, φτιάξ' το πιο απλό… ένας αυτόματος οδηγός»): the check-out cleaning of ONE room as
 * a guide — one plain sentence and the one button that moves it on, in order: an unknown Google account on the TV (whose
 * is it?) → the supervised cleaning while the TV is not certified yet (start it; it wakes the TV) → wait while it runs →
 * look at the TV and approve the result (from then on it is automatic). null: nothing for the guide — the ordinary line.
 * It only orders the existing owner actions (each still checked by the server, with password + 2FA); it decides nothing.
 */
export type GuideRoom = { enabled: boolean; executor?: string; accounts?: { tag: string; cls: string }[] };
export type GuideDevice = SDevice & { cleanupTrial?: number | null; cleanupResult?: number | null };
export type CleanupGuide =
  | { step: "classify"; tone: "warn"; text: string; tag: string; jobId: number; owner: boolean; rerun: boolean; byHand: boolean }
  | { step: "running"; tone: "wait"; text: string }
  | { step: "approve"; tone: "warn"; text: string; owner: boolean }
  | { step: "start"; tone: "warn"; text: string; owner: boolean };
const PENDING_JOB = ["QUEUED", "RUNNING", "RETRY_PENDING", "NEEDS_STAFF"];
/** the server starts the supervised cleaning only for these (scripts/tv2.mjs startCleanupTrial) */
const TRIAL_CODES = ["CAPABILITY_NOT_VERIFIED", "CLEANUP_TRIAL"];
export function cleanupGuide(x: { d: GuideDevice | null; room: GuideRoom | null; job: SJob | null; now: number; isOwner: boolean }): CleanupGuide | null {
  const { d, room, job, now, isOwner } = x;
  if (!d || !room?.enabled || (room.executor ?? "tv_agent") !== "tv_agent") return null;
  // review: while it runs, «wait» — even if the run itself reports a new account
  if ((d.cleanupTrial ?? 0) > now) return { step: "running", tone: "wait",
    text: "⏳ Η τηλεόραση καθαρίζει τώρα (λογαριασμός επισκέπτη, εφαρμογές). Περιμένετε 2–5 λεπτά — η σελίδα ενημερώνεται μόνη της." };
  if (d.cleanupResult) return { step: "approve", tone: "warn", owner: isOwner,
    text: "Η τηλεόραση τελείωσε τον καθαρισμό. Κοιτάξτε την: έμεινε μόνο ο λογαριασμός του ξενοδοχείου και δουλεύει το internet;" };
  // only for a check-out still waiting: during a stay the guest's account is «unknown» until the check-out decides it
  // by itself (never ask about every guest's account while they are still in the room)
  const waiting = job && PENDING_JOB.includes(job.status) && job.staff_checked_at_ms === null ? job : null;
  const unknown = waiting ? (room.accounts ?? []).find((a) => a.cls === "UNKNOWN") : undefined;
  // rerun: the clearing can be queued again («Επανάληψη» accepts only these; a QUEUED / RUNNING one reads the answer itself)
  // byHand: after an unclean supervised result nothing runs again by itself — staff check by hand («Ελέγχθηκε»)
  if (waiting && unknown) return { step: "classify", tone: "warn", tag: unknown.tag, jobId: waiting.id, owner: isOwner,
    rerun: waiting.status === "NEEDS_STAFF" || waiting.status === "RETRY_PENDING", byHand: (waiting.error_code ?? "").startsWith("CLEANUP_TRIAL_RESULT"),
    text: `Στην τηλεόραση υπάρχει λογαριασμός Google (#${unknown.tag.slice(0, 6)}) και δεν ξέρουμε σε ποιον ανήκει. Τον έβαλε ο επισκέπτης ή το ξενοδοχείο;` };
  const cap = d.caps.find((c) => c.name === "privacy_cleanup");
  const canTrial = Boolean(cap && cap.state !== "SUPPORTED_VERIFIED" && cap.state !== "UNSUPPORTED" && (cap.reported ?? []).length > 0);
  // review: exactly what the server accepts (a waiting job for another reason → the ordinary line and «Ελέγχθηκε»)
  if (canTrial && waiting && waiting.status === "NEEDS_STAFF" && TRIAL_CODES.includes(waiting.error_code ?? "")) return { step: "start", tone: "warn", owner: isOwner,
    text: "Ο επισκέπτης έφυγε, αλλά η τηλεόραση δεν έχει καθαριστεί ακόμη. Πατήστε «Καθαρισμός τώρα»: η τηλεόραση ανάβει και καθαρίζει μόνη της." };
  return null;
}
