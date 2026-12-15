// v205 (Phase 0): ONE answer to «has the departed guest's data really been removed from the room TV?», shared by the
// Room Turnover step, the check-in rule and the reliability alert, so the three classify every case the same way
// (they differ only in how loudly they say it: a TV without any check-out clearing is a notice at check-in and a
// grouped warning, a clearing that failed / is unproven is a check-in warning or block and a high-priority alert).
//
// Success only with POSITIVE proof:
//   • READY (Corali TV clears its own TV, v162): only when the stored evidence shows every mandatory check passed —
//     ADB PASS, a saved baseline, every streaming app cleared / not installed, guest apps cleared, caches trimmed,
//     back on the welcome screen, and 0 guest Google accounts / profiles / Bluetooth pairings, each READ (a count
//     that could not be read is unknown, never 0). A READY without that evidence is not trusted (READY_UNCONFIRMED).
//   • CLEARED_LOCAL_NEEDS_REVIEW (gateway, v161): only after a member of staff checked the TV («Ελέγχθηκε»).
// Anything else — queued, running, waiting for a retry or for staff, unknown, unverified, dry run, blocked — is not a
// success. An unknown status is «pending», never «done».
// (Separate module: scripts/tv-privacy-core.mjs is shared byte-for-byte with the on-prem gateway kit.)
import { APPROVED_PACKAGES } from "./tv-privacy-core.mjs";

/** Not finished yet: the TV is expected to complete or retry these on its own. */
const IN_PROGRESS = { STAFF_CHECK: "αναμένει χειροκίνητο έλεγχο της TV από το προσωπικό", QUEUED: "σε αναμονή — η TV δεν έχει ξεκινήσει ακόμη την εκκαθάριση", RUNNING: "η εκκαθάριση εκτελείται", RETRY_PENDING: "απέτυχε προσωρινά — νέα αυτόματη προσπάθεια", NEEDS_STAFF: "χρειάζεται ενέργεια προσωπικού", CLEARED_LOCAL_NEEDS_REVIEW: "καθαρίστηκε — χρειάζεται έλεγχος από το προσωπικό" };
/** Final without success: data may still be on the TV. */
const FAILED = { FAILED: "η εκκαθάριση απέτυχε", PARTIAL: "η εκκαθάριση ολοκληρώθηκε μόνο εν μέρει", UNVERIFIED: "το αποτέλεσμα δεν επαληθεύτηκε", DRY_RUN: "δοκιμαστική λειτουργία — δεν διαγράφηκε τίποτα", BLOCKED_NEW_GUEST: "σταμάτησε: μπήκε νέος επισκέπτης πριν ολοκληρωθεί", BLOCKED_UNREGISTERED: "σταμάτησε: η TV ή το check-out δεν ήταν πλέον έγκυρα", BLOCKED_SECURITY: "σταμάτησε: η ταυτότητα της TV δεν ταίριαξε" };
/**
 * Statuses a member of staff may settle by checking the TV by hand: every unsuccessful or stuck one — finished
 * failures, and a clearing that cannot run (TV offline: QUEUED; ADB / staff issues: RETRY_PENDING, NEEDS_STAFF) —
 * never one that is RUNNING right now. A re-queue by an admin (retry, approved app removal) clears the staff check.
 * (Review round 2: without this a stuck clearing blocked the room's check-in under «block» with no way out.)
 */
export const STAFF_SETTLES = new Set(["FAILED", "PARTIAL", "UNVERIFIED", "DRY_RUN", "BLOCKED_NEW_GUEST", "BLOCKED_UNREGISTERED", "BLOCKED_SECURITY", "READY", "QUEUED", "RETRY_PENDING", "NEEDS_STAFF", "CLEARED_LOCAL_NEEDS_REVIEW", "STAFF_CHECK"]);
const STAFF_PENDING = { GUEST_GOOGLE_ACCOUNT: "λογαριασμός Google επισκέπτη στην TV", GUEST_PROFILE: "προφίλ επισκέπτη στην TV", GUEST_BLUETOOTH: "σύζευξη Bluetooth επισκέπτη", BASELINE: "δεν έχει αποθηκευτεί αρχική κατάσταση στην TV", ADB: "η TV δεν έδωσε πρόσβαση ADB", APPS: "εφαρμογές δεν καθαρίστηκαν", GUEST_APPS: "εφαρμογές επισκέπτη δεν καθαρίστηκαν", CACHE: "τα προσωρινά αρχεία δεν καθαρίστηκαν", CHECKS: "έλεγχοι δεν διαβάστηκαν", WELCOME: "δεν επέστρεψε στην οθόνη καλωσορίσματος",
  // v206 (Phase 1+2)
  IDENTITY: "η ταυτότητα της εγκατάστασης της TV δεν επιβεβαιώθηκε", BASELINE_BINDING: "η αρχική κατάσταση ανήκει σε άλλο δωμάτιο / εγκατάσταση ή είναι παλιά — αποθηκεύστε νέα", ACCOUNTS_UNKNOWN: "οι λογαριασμοί της TV δεν διαβάστηκαν (άγνωστο)", PROFILES_UNKNOWN: "τα προφίλ της TV δεν διαβάστηκαν (άγνωστο)", BLUETOOTH_UNKNOWN: "οι συζεύξεις Bluetooth δεν διαβάστηκαν (άγνωστο)", HOTEL_ACCOUNT_MISSING: "ο λογαριασμός Google του ξενοδοχείου λείπει ή άλλαξε", HOTEL_ACCOUNT_UNKNOWN: "ο λογαριασμός του ξενοδοχείου δεν επιβεβαιώθηκε", PROTECTED_SETTINGS: "ρυθμίσεις του ξενοδοχείου (δίκτυο, κλείδωμα, εφαρμογές, ήχος) άλλαξαν ή δεν επιβεβαιώθηκαν", AUTHORIZE: "η TV δεν ζήτησε έγκριση πριν την εκκαθάριση", SETTINGS_NOT_LOCKED: "οι ρυθμίσεις της TV δεν είναι κλειδωμένες", PROTECTED_GUEST_APP: "εφαρμογή επισκέπτη με προστατευμένο όνομα (π.χ. com.google.*) — δεν καθαρίζεται αυτόματα, ελέγξτε την" };

const parse = (v) => {
  if (v && typeof v === "object") return v;
  try { const x = JSON.parse(String(v ?? "")); return x && typeof x === "object" ? x : null; } catch { return null; }
};
const zero = (v) => v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v)) && Number(v) === 0;

/** The mandatory checks missing from a READY job's stored evidence ([] = complete). */
export function readyEvidenceGaps(checks) {
  const c = parse(checks);
  if (!c) return ["NO_EVIDENCE"];
  const gaps = [];
  if (c.adb !== "PASS") gaps.push("ADB");
  if (c.baseline !== true) gaps.push("BASELINE");
  const apps = Array.isArray(c.apps) ? c.apps : [];
  if (APPROVED_PACKAGES.some((p) => !apps.some((a) => a && a.package === p && (a.status === "CLEARED_LOCAL" || a.status === "NOT_INSTALLED")))) gaps.push("APPS");
  // 1.32: an app the guest installed is REMOVED by the TV (its data cleared first) — as good as CLEARED_LOCAL
  if (Array.isArray(c.guestApps) && c.guestApps.some((g) => !g || (g.status !== "CLEARED_LOCAL" && g.status !== "REMOVED"))) gaps.push("GUEST_APPS");
  if (c.cache !== true) gaps.push("CACHE");
  if (c.welcome !== true) gaps.push("WELCOME");
  if (!zero(c.accounts)) gaps.push("ACCOUNTS");
  if (!zero(c.profiles)) gaps.push("PROFILES");
  if (!zero(c.bluetooth)) gaps.push("BLUETOOTH");
  if (Array.isArray(c.pending) && c.pending.length) gaps.push("PENDING");
  // v206 (Phase 1+2): evidence v2 (Corali TV ≥ 1.21) must also prove the installation's identity, a baseline of this
  // room / installation / binding, READ (not unknown) empty account / profile / Bluetooth lists, the hotel account
  // and the protected settings unchanged. v1 evidence (v205 and older history) keeps the v205 rules above.
  if (Number(c.evidence) >= 2) {
    const p = c.protected && typeof c.protected === "object" ? c.protected : {};
    if (c.identity !== "VERIFIED") gaps.push("IDENTITY");
    if (c.guestAppsRead !== true && !gaps.includes("GUEST_APPS")) gaps.push("GUEST_APPS");
    if (c.baselineState !== "VALID") gaps.push("BASELINE_BINDING");
    if (c.accountsState !== "EMPTY" || c.profilesState !== "EMPTY" || c.bluetoothState !== "EMPTY") gaps.push("UNKNOWN_OR_ENTRIES");
    if (p.hotelAccount !== "PRESENT") gaps.push("HOTEL_ACCOUNT");
    if (p.network !== "SAME" || p.lock !== "SAME" || p.apps !== "SAME" || !(p.policy === "SAME" || p.policy === "NONE")) gaps.push("PROTECTED_SETTINGS");
    if (p.lockState !== "LOCKED") gaps.push("SETTINGS_NOT_LOCKED");
    if (!zero(p.protectedGuestApps)) gaps.push("PROTECTED_GUEST_APP");
  }
  return gaps;
}

const UNPROVEN = { AMBIENT_NOT_CHECKED: "η «Λειτουργία Ambient» (Google Photos)", INTERNET_NOT_CHECKED: "η σύνδεση στο internet μετά την εκκαθάριση" };
/** v2 evidence: what a READY job did not prove beyond the mandatory checks (cleanupState's AMBIENT / INTERNET items). */
export function readyUnproven(checks) {
  const c = parse(checks);
  if (!c || !(Number(c.evidence) >= 2)) return [];
  const p = c.protected && typeof c.protected === "object" ? c.protected : {};
  const out = [];
  if ((Number(c.agent) || 0) < 29 || p.ambient !== "SAME") out.push("AMBIENT_NOT_CHECKED");
  if (p.internet !== "VALIDATED") out.push("INTERNET_NOT_CHECKED");
  return out;
}

/**
 * The verdict for one privacy job: { state: done | pending | failed, code, detail }.
 * job: { status, checks?, readyAt?, staffCheckedAt?, error? } — null/undefined when no job exists (see tvPrivacyStep).
 */
export function privacyJobVerdict(job) {
  const status = String(job?.status ?? "");
  const error = job?.error ? ` · ${String(job.error).slice(0, 60)}` : "";
  if (status === "READY") {
    const gaps = readyEvidenceGaps(job.checks);
    if ((gaps.length || !(Number(job.readyAt) > 0)) && job.staffCheckedAt) return { state: "done", code: "STAFF_VERIFIED", detail: `η TV ελέγχθηκε χειροκίνητα από το προσωπικό (αυτόματο αποτέλεσμα: READY χωρίς πλήρη απόδειξη — ${(gaps.length ? gaps : ["READY_AT"]).join(", ")})` };
    if (gaps.length || !(Number(job.readyAt) > 0)) return { state: "failed", code: "READY_UNCONFIRMED", detail: `δηλώθηκε έτοιμη χωρίς πλήρη απόδειξη (${(gaps.length ? gaps : ["READY_AT"]).join(", ")}) — δεν θεωρείται επιτυχία` };
    // certification review: the same rule as cleanupState — a v2 READY without Ambient Mode checked (agent ≥ 29) or
    // without the internet validated after the clean-up is not «everything confirmed» (staff check settles it)
    const unproven = readyUnproven(job.checks);
    if (unproven.length && job.staffCheckedAt) return { state: "done", code: "STAFF_VERIFIED", detail: `η TV ελέγχθηκε χειροκίνητα από το προσωπικό (δεν είχαν επιβεβαιωθεί: ${unproven.join(", ")})` };
    if (unproven.length) return { state: "pending", code: "READY_PARTIAL", detail: `η TV καθάρισε, αλλά δεν επιβεβαιώθηκαν: ${unproven.map((u) => UNPROVEN[u]).join(", ")} — ελέγξτε την TV` };
    return { state: "done", code: "READY", detail: "η TV επιβεβαίωσε την εκκαθάριση όλων των προσωπικών δεδομένων" };
  }
  if (status === "CLEARED_LOCAL_NEEDS_REVIEW" && job.staffCheckedAt) return { state: "done", code: "REVIEWED", detail: "καθαρίστηκε και ελέγχθηκε από το προσωπικό" };
  // A clearing that did not succeed or cannot run is settled only by a person who checked the TV by hand
  // («Ελέγχθηκε» in PMS → Corali TV); STAFF_CHECK = a departure that had no job at all, checked by hand.
  if (job.staffCheckedAt && STAFF_SETTLES.has(status)) return { state: "done", code: "STAFF_VERIFIED", detail: status === "STAFF_CHECK" ? "η TV ελέγχθηκε χειροκίνητα από το προσωπικό (χωρίς αυτόματη εκκαθάριση)" : `η TV ελέγχθηκε χειροκίνητα από το προσωπικό (αυτόματο αποτέλεσμα: ${status})` };
  if (status === "NEEDS_STAFF" || status === "RETRY_PENDING") {
    const pending = (parse(job.checks)?.pending ?? []).map((p) => STAFF_PENDING[p] ?? String(p)).slice(0, 4);
    return { state: "pending", code: status, detail: `${IN_PROGRESS[status]}${pending.length ? `: ${pending.join(", ")}` : ""}${error}` };
  }
  if (IN_PROGRESS[status]) return { state: "pending", code: status, detail: `${IN_PROGRESS[status]}${error}` };
  if (FAILED[status]) return { state: "failed", code: status, detail: `${FAILED[status]}${error}` };
  return { state: "pending", code: "UNKNOWN", detail: `άγνωστη κατάσταση «${status.slice(0, 40) || "—"}» — δεν θεωρείται επιτυχία` };
}

/**
 * The Room Turnover «TV» step. hasTv: an active Corali TV in the room; protectedRoom: its check-out clearing is on;
 * job: this departure's privacy job or null. age: ms since the check-out (missing evidence turns «failed» after 1 h).
 */
export function tvPrivacyStep({ hasTv, protectedRoom, job, age }) {
  if (!hasTv) return { state: "na", code: "NO_TV", detail: "χωρίς Corali TV στο δωμάτιο" };
  const late = age > 3_600_000;
  if (!job && !protectedRoom) return { state: late ? "failed" : "pending", code: "NOT_PROTECTED", detail: "η εκκαθάριση στο check-out δεν είναι ενεργή για αυτή την TV — η διαγραφή των δεδομένων του επισκέπτη δεν επιβεβαιώνεται" };
  if (!job) return { state: late ? "failed" : "pending", code: "NO_JOB", detail: "δεν έχει ξεκινήσει εκκαθάριση λογαριασμών" };
  return privacyJobVerdict(job);
}

/**
 * Check-in rule: what the room's LAST departure left on its TV. lastDeparture: the room has a previous check-out;
 * lastJob: that check-out's privacy job (null if none was created). Returns null (no risk) or
 *   { kind: "unproven", code, detail } — a clearing that ran (or should have) without proven success: warned or blocked;
 *   { kind: "not_protected", code: "NOT_PROTECTED", detail } — the TV has no check-out clearing at all: a notice only
 *     (a configuration, not a pending clearing — blocking it would close every room whose TV is not in the pilot).
 */
export function checkinPrivacyRisk({ hasTv, protectedRoom = true, lastDeparture = true, lastJob }) {
  if (!hasTv || !lastDeparture) return null;
  if (!lastJob) return protectedRoom
    ? { kind: "unproven", code: "NO_JOB", detail: "δεν δημιουργήθηκε εκκαθάριση για την τελευταία αναχώρηση" }
    : { kind: "not_protected", code: "NOT_PROTECTED", detail: "η TV δεν έχει ενεργή εκκαθάριση στο check-out — τα δεδομένα του προηγούμενου επισκέπτη δεν διαγράφονται αυτόματα" };
  const v = privacyJobVerdict(lastJob);
  return v.state === "done" ? null : { kind: "unproven", code: v.code, detail: v.detail };
}

export const TV_PRIVACY_CHECKIN_RULES = ["off", "warn", "block"];
export const normalizeCheckinRule = (v) => (TV_PRIVACY_CHECKIN_RULES.includes(String(v)) ? String(v) : "warn");
