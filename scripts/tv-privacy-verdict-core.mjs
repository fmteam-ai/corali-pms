// v205 (Phase 0): ONE answer to «has the departed guest's data really been removed from the room TV?», shared by the
// Room Turnover step, the check-in rule and the reliability alert, so the three can never disagree.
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
const IN_PROGRESS = { QUEUED: "σε αναμονή — η TV δεν έχει ξεκινήσει ακόμη την εκκαθάριση", RUNNING: "η εκκαθάριση εκτελείται", RETRY_PENDING: "απέτυχε προσωρινά — νέα αυτόματη προσπάθεια", NEEDS_STAFF: "χρειάζεται ενέργεια προσωπικού", CLEARED_LOCAL_NEEDS_REVIEW: "καθαρίστηκε — χρειάζεται έλεγχος από το προσωπικό" };
/** Final without success: data may still be on the TV. */
const FAILED = { FAILED: "η εκκαθάριση απέτυχε", PARTIAL: "η εκκαθάριση ολοκληρώθηκε μόνο εν μέρει", UNVERIFIED: "το αποτέλεσμα δεν επαληθεύτηκε", DRY_RUN: "δοκιμαστική λειτουργία — δεν διαγράφηκε τίποτα", BLOCKED_NEW_GUEST: "σταμάτησε: μπήκε νέος επισκέπτης πριν ολοκληρωθεί", BLOCKED_UNREGISTERED: "σταμάτησε: η TV ή το check-out δεν ήταν πλέον έγκυρα", BLOCKED_SECURITY: "σταμάτησε: η ταυτότητα της TV δεν ταίριαξε" };
const STAFF_PENDING = { GUEST_GOOGLE_ACCOUNT: "λογαριασμός Google επισκέπτη στην TV", GUEST_PROFILE: "προφίλ επισκέπτη στην TV", GUEST_BLUETOOTH: "σύζευξη Bluetooth επισκέπτη", BASELINE: "δεν έχει αποθηκευτεί αρχική κατάσταση στην TV", ADB: "η TV δεν έδωσε πρόσβαση ADB", APPS: "εφαρμογές δεν καθαρίστηκαν", GUEST_APPS: "εφαρμογές επισκέπτη δεν καθαρίστηκαν", CACHE: "τα προσωρινά αρχεία δεν καθαρίστηκαν", CHECKS: "έλεγχοι δεν διαβάστηκαν", WELCOME: "δεν επέστρεψε στην οθόνη καλωσορίσματος" };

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
  if (Array.isArray(c.guestApps) && c.guestApps.some((g) => !g || g.status !== "CLEARED_LOCAL")) gaps.push("GUEST_APPS");
  if (c.cache !== true) gaps.push("CACHE");
  if (c.welcome !== true) gaps.push("WELCOME");
  if (!zero(c.accounts)) gaps.push("ACCOUNTS");
  if (!zero(c.profiles)) gaps.push("PROFILES");
  if (!zero(c.bluetooth)) gaps.push("BLUETOOTH");
  if (Array.isArray(c.pending) && c.pending.length) gaps.push("PENDING");
  return gaps;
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
    if (gaps.length || !(Number(job.readyAt) > 0)) return { state: "failed", code: "READY_UNCONFIRMED", detail: `δηλώθηκε έτοιμη χωρίς πλήρη απόδειξη (${(gaps.length ? gaps : ["READY_AT"]).join(", ")}) — δεν θεωρείται επιτυχία` };
    return { state: "done", code: "READY", detail: "η TV επιβεβαίωσε την εκκαθάριση όλων των προσωπικών δεδομένων" };
  }
  if (status === "CLEARED_LOCAL_NEEDS_REVIEW" && job.staffCheckedAt) return { state: "done", code: "REVIEWED", detail: "καθαρίστηκε και ελέγχθηκε από το προσωπικό" };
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
 * Check-in rule: the room's LAST departure left a TV whose clearing is not proven. lastJob: the privacy job of the
 * room's most recent check-out (null if that check-out has none). Returns null (no risk) or { code, detail }.
 */
export function checkinPrivacyRisk({ hasTv, lastJob }) {
  if (!hasTv || !lastJob) return null;
  const v = privacyJobVerdict(lastJob);
  return v.state === "done" ? null : { code: v.code, detail: v.detail };
}

export const TV_PRIVACY_CHECKIN_RULES = ["off", "warn", "block"];
export const normalizeCheckinRule = (v) => (TV_PRIVACY_CHECKIN_RULES.includes(String(v)) ? String(v) : "warn");
