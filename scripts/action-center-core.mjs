// v206 (owner request 30/11/2026): one list on the PMS home page of what needs doing today for arrivals, departures,
// room TVs (check-out clearing, settings lock, identity, contact) and room defects. Each item links straight to the
// page and section where it is fixed. Pure: the PMS loads the rows (lib/action-center.ts); this builds the items.

const T = {
  el: {
    notReady: (r, g) => `Άφιξη σήμερα · δωμάτιο ${r} δεν είναι έτοιμο (καθαρισμός ή έγκριση)${g ? ` · ${g}` : ""}`,
    noRoom: (ref, g) => `Άφιξη σήμερα χωρίς δωμάτιο · ${ref}${g ? ` · ${g}` : ""}`,
    overdue: (r, ref) => `Αναχώρηση που έπρεπε να έχει γίνει · δωμάτιο ${r ?? "—"} · ${ref}`,
    privacy: (r, ref, s) => `TV ${r}: ${s === "NEEDS_STAFF" ? "η εκκαθάριση μετά το check-out χρειάζεται ενέργεια" : s === "RETRY_PENDING" ? "η εκκαθάριση μετά το check-out δεν ολοκληρώθηκε ακόμα" : s === "QUEUED" || s === "RUNNING" ? "η εκκαθάριση μετά το check-out δεν ξεκίνησε" : "η εκκαθάριση μετά το check-out απέτυχε"} · ${ref}`,
    uncovered: (r, ref) => `TV ${r}: αναχώρηση χωρίς εκκαθάριση της TV · ${ref}`,
    unlockedOcc: (r) => `TV ${r}: οι ρυθμίσεις είναι ξεκλείδωτες με πελάτη στο δωμάτιο`,
    unlockedRelock: (r, t) => `TV ${r}: ξεκλείδωμα συντήρησης · κλειδώνει αυτόματα στις ${t}`,
    unlockedEmpty: (r) => `TV ${r}: οι ρυθμίσεις είναι ξεκλείδωτες — κλειδώστε πριν τον επόμενο πελάτη`,
    clearingOff: (r) => `TV ${r}: ο αυτόματος καθαρισμός στο check-out είναι απενεργοποιημένος`,
    mismatch: (r) => `TV ${r}: άγνωστη ή ανακληθείσα συσκευή χρησιμοποιεί τον σύνδεσμο του δωματίου`,
    pending: (r) => `TV ${r}: νέα εγκατάσταση Corali TV περιμένει έγκριση`,
    legacy: (r) => `TV ${r}: παλιά Corali TV (πριν την 1.21) — δεν μπορεί να καθαριστεί αυτόματα· χρειάζεται αναβάθμιση και εγγραφή`,
    baseline: (r) => `TV ${r}: λείπει η αρχική κατάσταση (TV χωρίς επισκέπτη) — αποθηκεύστε την στην TV`,
    lost: (r, t, g) => `TV ${r}${g ? " (με πελάτη)" : ""}: αποσυνδέθηκε από το PMS · τελευταία επαφή ${t}`,
    silent: (r, t, g) => `TV ${r}${g ? " (με πελάτη)" : ""}: καμία επαφή με το PMS από ${t}`,
    never: (r) => `TV ${r}: δεν έχει συνδεθεί ποτέ με το PMS`,
    irHint: " — αν είναι σβηστή (π.χ. διακοπή ρεύματος), πατήστε Power (IR)",
    defect: (r, s) => `Δωμάτιο ${r}: ανοιχτή βλάβη${s === "out_of_order" ? " — εκτός λειτουργίας" : s === "major" ? " — σοβαρή" : ""}`,
    actions: { housekeeping: "Housekeeping", booking: "Κράτηση", privacy: "Εκκαθάριση TV", lock: "Κλείδωμα TV", rooms: "Ρύθμιση καθαρισμού", identity: "Ταυτότητα TV", screens: "Οθόνες", ir: "Power (IR)", defect: "Βλάβες" },
  },
  en: {
    notReady: (r, g) => `Arrival today · room ${r} is not ready (cleaning or approval)${g ? ` · ${g}` : ""}`,
    noRoom: (ref, g) => `Arrival today without a room · ${ref}${g ? ` · ${g}` : ""}`,
    overdue: (r, ref) => `Overdue departure · room ${r ?? "—"} · ${ref}`,
    privacy: (r, ref, s) => `TV ${r}: ${s === "NEEDS_STAFF" ? "check-out clearing needs action" : s === "RETRY_PENDING" ? "check-out clearing not finished yet" : s === "QUEUED" || s === "RUNNING" ? "check-out clearing has not started" : "check-out clearing failed"} · ${ref}`,
    uncovered: (r, ref) => `TV ${r}: departure without TV clearing · ${ref}`,
    unlockedOcc: (r) => `TV ${r}: settings unlocked with a guest in the room`,
    unlockedRelock: (r, t) => `TV ${r}: maintenance unlock · locks again automatically at ${t}`,
    unlockedEmpty: (r) => `TV ${r}: settings unlocked — lock before the next guest`,
    clearingOff: (r) => `TV ${r}: automatic check-out clearing is switched off`,
    mismatch: (r) => `TV ${r}: an unknown or revoked device uses the room link`,
    pending: (r) => `TV ${r}: a new Corali TV installation waits for approval`,
    legacy: (r) => `TV ${r}: old Corali TV (before 1.21) — it cannot clear itself; needs the update and enrollment`,
    baseline: (r) => `TV ${r}: the baseline (TV without a guest) is missing — save it on the TV`,
    lost: (r, t, g) => `TV ${r}${g ? " (guest in)" : ""}: disconnected from the PMS · last contact ${t}`,
    silent: (r, t, g) => `TV ${r}${g ? " (guest in)" : ""}: no contact with the PMS since ${t}`,
    never: (r) => `TV ${r}: has never connected to the PMS`,
    irHint: " — if it is off (e.g. after a power cut), press Power (IR)",
    defect: (r, s) => `Room ${r}: open defect${s === "out_of_order" ? " — out of order" : s === "major" ? " — major" : ""}`,
    actions: { housekeeping: "Housekeeping", booking: "Booking", privacy: "TV clearing", lock: "TV lock", rooms: "Clearing settings", identity: "TV identity", screens: "Screens", ir: "Power (IR)", defect: "Defects" },
  },
};

/** Deep links: the TV page opens the section with this anchor (see app/pms/tv/fold.tsx). */
export const ACTION_LINKS = {
  housekeeping: "/pms/housekeeping",
  privacy: "/pms/tv#tv-privacy-history",
  uncovered: "/pms/tv#tv-uncovered",
  lock: "/pms/tv#tv-sound",
  rooms: "/pms/tv#tv-privacy-rooms",
  identity: "/pms/tv#tv-identity",
  screens: "/pms/tv#tv-screens",
  // v206: a TV that stopped answering (e.g. after a power cut) is switched on by the room IR hub → «Power (IR)».
  ir: "/pms/tv#tv-ir",
  defect: "/pms/maintenance",
  booking: (ref) => `/pms/reservations?q=${encodeURIComponent(String(ref))}`,
};

const RANK = { fail: 0, warn: 1, info: 2 };
/**
 * A TV counts as disconnected when it has not checked in (every ~20 s) for LOST_MS while its screen was on, or
 * STANDBY_LOST_MS while in standby (Corali TV keeps the network in standby — owner, 30/11/2026 — the longer margin only
 * covers the TV's own sleep / wake), or when it was set up SETUP_GRACE_MS ago and never connected.
 */
export const LOST_MS = 15 * 60_000, STANDBY_LOST_MS = 30 * 60_000, SILENT_MS = 24 * 3600_000, SETUP_GRACE_MS = 3600_000;
const when = (ms, now) => (now - ms > 20 * 3600_000 ? new Date(ms).toLocaleString("el-GR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "Europe/Athens" }) : hhmmAt(ms));
const hhmmAt = (ms) => new Date(ms).toLocaleTimeString("el-GR", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "Europe/Athens" });
const hhmm = (ms) => new Date(ms).toLocaleTimeString("el-GR", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "Europe/Athens" });

/**
 * @param {object} x rows loaded by lib/action-center.ts (each list may be missing → nothing for that area)
 * @param {"el"|"en"} lang
 * @returns {{key:string, level:"fail"|"warn"|"info", area:string, text:string, link:string, action:string}[]}
 */
export function buildActionItems(x, lang = "el", now = Date.now()) {
  const t = T[lang] ?? T.el, out = [];
  const add = (key, level, area, text, link, action) => out.push({ key, level, area, text, link, action: t.actions[action] ?? action });
  for (const a of x.arrivalsNotReady ?? []) add(`arr-ready:${a.bookingId}`, "fail", "arrivals", t.notReady(a.room, a.guest), ACTION_LINKS.housekeeping, "housekeeping");
  for (const a of x.arrivalsNoRoom ?? []) add(`arr-room:${a.bookingId}`, "fail", "arrivals", t.noRoom(a.ref, a.guest), ACTION_LINKS.booking(a.ref), "booking");
  for (const d of x.overdueDepartures ?? []) add(`dep-overdue:${d.bookingId}`, "warn", "departures", t.overdue(d.room, d.ref), ACTION_LINKS.booking(d.ref), "booking");
  for (const j of x.privacyPending ?? []) add(`tv-privacy:${j.jobId}`, j.status === "RETRY_PENDING" || j.status === "QUEUED" || j.status === "RUNNING" ? "warn" : "fail", "tv", t.privacy(j.room, j.ref, j.status), ACTION_LINKS.privacy, "privacy");
  for (const u of x.uncovered ?? []) add(`tv-uncovered:${u.bookingId}`, "warn", "tv", t.uncovered(u.room, u.ref), ACTION_LINKS.uncovered, "privacy");
  for (const l of x.unlocked ?? []) {
    if (l.relockAt) add(`tv-lock:${l.room}`, "info", "tv", t.unlockedRelock(l.room, hhmm(l.relockAt)), ACTION_LINKS.lock, "lock");
    else if (l.occupied) add(`tv-lock:${l.room}`, "fail", "tv", t.unlockedOcc(l.room), ACTION_LINKS.lock, "lock");
    else add(`tv-lock:${l.room}`, "warn", "tv", t.unlockedEmpty(l.room), ACTION_LINKS.lock, "lock");
  }
  for (const r of x.clearingOff ?? []) add(`tv-clear-off:${r.room}`, "warn", "tv", t.clearingOff(r.room), ACTION_LINKS.rooms, "rooms");
  for (const i of x.identity ?? []) {
    if (i.kind === "mismatch") add(`tv-id:${i.room}`, "fail", "tv", t.mismatch(i.room), ACTION_LINKS.identity, "identity");
    else if (i.kind === "pending") add(`tv-id-pending:${i.room}`, "warn", "tv", t.pending(i.room), ACTION_LINKS.identity, "identity");
    else if (i.kind === "legacy") add(`tv-legacy:${i.room}`, "warn", "tv", t.legacy(i.room), ACTION_LINKS.identity, "identity");
    else if (i.kind === "baseline") add(`tv-baseline:${i.room}`, "warn", "tv", t.baseline(i.room), ACTION_LINKS.identity, "identity");
  }
  for (const c of x.tvContact ?? []) {
    // v206 review: only a TV running Corali TV reports itself (every ~20 s, in standby too). A browser TV is seen only
    // while its page is open, and a TV switched off at the plug (Shelly) sends nothing — neither is «disconnected».
    if (c.app === false || c.power === "shelly") continue;
    if (c.seenAt === null) { if (now - c.createdAt > SETUP_GRACE_MS) add(`tv-offline:${c.room}`, "warn", "tv", t.never(c.room), ACTION_LINKS.screens, "screens"); continue; }
    const quiet = now - c.seenAt, ir = c.ir === true;
    const offline = (text) => add(`tv-offline:${c.room}`, c.occupied ? "fail" : "warn", "tv", ir ? text + t.irHint : text, ir ? ACTION_LINKS.ir : ACTION_LINKS.screens, ir ? "ir" : "screens");
    if (quiet > SILENT_MS) offline(t.silent(c.room, when(c.seenAt, now), c.occupied));
    else if (quiet > (c.screenOn === true ? LOST_MS : STANDBY_LOST_MS)) offline(t.lost(c.room, when(c.seenAt, now), c.occupied));
  }
  for (const d of x.defects ?? []) add(`defect:${d.id}`, d.severity === "out_of_order" || d.severity === "major" ? "warn" : "info", "rooms", t.defect(d.room, d.severity), ACTION_LINKS.defect, "defect");
  const seen = new Set();
  return out.filter((i) => (seen.has(i.key) ? false : (seen.add(i.key), true)))
    .sort((a, b) => RANK[a.level] - RANK[b.level] || a.area.localeCompare(b.area) || a.text.localeCompare(b.text, "el"));
}
