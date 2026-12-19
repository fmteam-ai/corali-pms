// Owner 13/12/2026: PMS → Corali TV, simplified — one plain card per room on top, everything technical in ONE closed
// technician section; no English jargon in the main area.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { cleanupGuide, controlReason, privacyLine, NEW_APP_CLEANUP, roomStatus, feedback, actionError, type SDevice, type SScreen } from "../app/pms/tv/room-status.ts";

const JARGON = /UNKNOWN|VERIFIED|DRIFT|SECURITY DEGRADED|UNSUPPORTED|fingerprint|mechanism/;
const MAIN = ["app/pms/tv/room-tv-simple.tsx", "app/pms/tv/tv-check-wizard.tsx"];

test("main area: the room card and the wizard sources carry no UNKNOWN / VERIFIED / DRIFT (or other technical) tokens", () => {
  for (const f of MAIN) assert.doesNotMatch(readFileSync(f, "utf8"), JARGON, f);
});

const now = 1_800_000_000_000;
const screen = (x: Partial<SScreen> = {}): SScreen => ({ room_id: 1, room_code: "113", active: 1, screen_seen_at: now - 5_000, screen_interactive: 1, app_version: 30, volume_percent: 20, volume_muted: 0, menu_lock_state: "LOCKED", lock_security_state: "PROTECTED", ...x });
const ok = (name: string) => ({ name, state: "SUPPORTED_VERIFIED", reason: "PASS", reported: ["x"] });
const drift = (name: string) => ({ name, state: name === "volume_control" ? "SUPPORTED_UNVERIFIED" : "NEEDS_STAFF", reason: "επαληθευμένο μόνο σε άλλο firmware", reported: ["x"] });
const device = (x: Partial<SDevice> = {}): SDevice => ({ deviceId: "a".repeat(20), room: "113", model: "HORIZON", firmware: "fw", app: 30, caps: ["volume_control", "settings_lock", "language", "standby", "wake"].map(ok), allow: { SCREEN_ON: true, SCREEN_OFF: true, VOLUME_UP: true, VOLUME_DOWN: true, MUTE: true, MENU_LOCK: true, MENU_UNLOCK: true, SET_LANGUAGE: true }, firmwareChange: null, selfCheck: null, ...x });
const base = { now, isOwner: true, canAdmin: true, canLock: true };

test("status: one plain sentence with at most one action — never a technical word", () => {
  const cases = [
    roomStatus({ ...base, s: screen(), d: device() }),
    roomStatus({ ...base, s: screen({ screen_seen_at: now - 10 * 60_000 }), d: device() }),
    roomStatus({ ...base, s: screen(), d: device({ selfCheck: { runId: 1, status: "RUNNING", caps: [], passed: [], failed: [], reason: null, confirmed: false, stale: false, finishedAt: null } }) }),
    roomStatus({ ...base, s: screen({ lock_security_state: "SECURITY_DEGRADED" }), d: device() }),
    roomStatus({ ...base, s: screen({ menu_lock_state: "UNLOCKED" }), d: device(), relockAt: now + 125_000 }),
    roomStatus({ ...base, s: screen(), d: device({ caps: ["volume_control", "settings_lock", "language"].map(drift), selfCheck: { runId: 1, status: "FAILED", caps: [], passed: [], failed: ["language"], reason: null, confirmed: false, stale: false, finishedAt: now } }) }),
    roomStatus({ ...base, s: screen(), d: device({ caps: ["volume_control", "settings_lock", "language"].map(drift), selfCheck: { runId: 1, status: "PASSED", caps: [], passed: ["language"], failed: [], reason: null, confirmed: false, stale: false, finishedAt: now } }) }),
    roomStatus({ ...base, s: screen(), d: device({ caps: [ok("volume_control"), drift("standby"), drift("wake")], firmwareChange: { from: "a", to: "b", at: now } }) }),
  ];
  assert.equal(cases[0].text, "✓ Όλα εντάξει"); assert.equal(cases[0].action, null);
  assert.match(cases[1].text, /εκτός σύνδεσης — ελέγξτε ότι είναι στην πρίζα/);
  assert.equal(cases[2].text, "⏳ Γίνεται αυτόματος έλεγχος…");
  assert.equal(cases[3].action?.kind, "lock");
  assert.equal(cases[4].text, "🔓 Ξεκλείδωτη — κλειδώνει αυτόματα σε 02:05"); assert.equal(cases[4].action?.label, "🔒 Κλείδωμα τώρα");
  assert.equal(cases[5].text, "⚠ Χρειάζεται τεχνικό");
  assert.equal(cases[6].action?.label, "Επιβεβαίωση αυτόματου ελέγχου");
  assert.equal(cases[7].text, "⚠ Χρειάζεται: η τηλεόραση ενημερώθηκε μόνη της — πατήστε Έλεγχος τηλεόρασης"); assert.equal(cases[7].action?.kind, "wizard");
  for (const c of cases) { assert.doesNotMatch(`${c.text} ${c.hint ?? ""} ${c.action?.label ?? ""}`, JARGON); }
  // not the owner: no owner-only action button
  assert.equal(roomStatus({ ...base, isOwner: false, s: screen(), d: device({ caps: [drift("standby")] }) }).action, null);
});

test("controls: a control that cannot be used says why in plain words; feedback is ✓ Έγινε / ⏳ / ✗ Δεν έγινε", () => {
  const d = device({ caps: [drift("volume_control"), ok("settings_lock")], allow: { MENU_LOCK: true, VOLUME_UP: false } });
  assert.equal(controlReason({ key: "volUp", s: screen(), d, now, permitted: true }), "χρειάζεται αυτόματος έλεγχος");
  assert.equal(controlReason({ key: "lock", s: screen(), d, now, permitted: true }), null);
  assert.equal(controlReason({ key: "off", s: screen(), d: device({ caps: [drift("standby")], allow: {} }), now, permitted: true }), "χρειάζεται Έλεγχος τηλεόρασης");
  assert.equal(controlReason({ key: "on", s: screen({ screen_seen_at: null }), d, now, permitted: true }), "εκτός σύνδεσης");
  assert.equal(controlReason({ key: "on", s: screen(), d, now, permitted: false }), "δεν έχετε δικαίωμα");
  assert.equal(feedback({ room_id: 1, command: "MUTE", status: "EXECUTED", error: "", created_at: 0, source: "manual" })!.text, "✓ Έγινε");
  assert.equal(feedback({ room_id: 1, command: "MUTE", status: "DELIVERED", error: "", created_at: 0, source: "manual" })!.text, "⏳ Περιμένει την τηλεόραση…");
  assert.match(feedback({ room_id: 1, command: "MUTE", status: "TIMEOUT", error: "NOT_DELIVERED", created_at: 0, source: "manual" })!.text, /^✗ Δεν έγινε: η τηλεόραση δεν απάντησε/);
  for (const code of ["ALREADY_VERIFIED", "OWNER_VERIFICATION_REQUIRED", "UNSUPPORTED", "EMERGENCY_LIMIT"]) assert.doesNotMatch(actionError(code), JARGON, code);
});

test("check-out cleaning: one line, one button only when staff must check", () => {
  assert.equal(privacyLine({ d: device(), enabled: true, verdict: { state: "done", code: "READY" }, canReview: true }).text, "Καθαρισμός στο check-out: ✓ καθαρίστηκε από τα στοιχεία του επισκέπτη — έτοιμη για τον επόμενο");
  const need = privacyLine({ d: device(), enabled: true, verdict: { state: "failed", code: "FAILED" }, canReview: true });
  assert.equal(need.review, true); assert.doesNotMatch(need.text, JARGON);
  assert.equal(privacyLine({ d: device(), enabled: true, verdict: { state: "pending", code: "RUNNING" }, canReview: true }).review, false);
  // owner 16/12/2026: after an app update the last «done» was the old version's — the new one is not certified → never «✓»
  const updated = device({ caps: [...device().caps, { name: "privacy_cleanup", state: "NEEDS_STAFF", reason: "επαληθευμένο με άλλη έκδοση Corali TV — νέα δοκιμή", reported: ["self_adb"] } as never] });
  const line = privacyLine({ d: updated, enabled: true, verdict: { state: "done", code: "READY" }, canReview: true });
  assert.equal(line.tone, "warn"); assert.equal(line.text, NEW_APP_CLEANUP); assert.equal(line.review, false); assert.doesNotMatch(line.text, JARGON);
  // certified for this version → ✓ as before
  const certified = device({ caps: [...device().caps, { name: "privacy_cleanup", state: "SUPPORTED_VERIFIED", reason: "PASS", reported: ["self_adb"] } as never] });
  assert.equal(privacyLine({ d: certified, enabled: true, verdict: { state: "done", code: "READY" }, canReview: true }).tone, "ok");
});

test("page: simple cards on top; ONE collapsed technician section holds every technical part (nothing removed)", () => {
  const page = readFileSync("app/pms/tv/page.tsx", "utf8");
  const top = page.indexOf("<SimpleRoomCards"), tech = page.indexOf("<TechSection");
  assert.ok(top > 0 && tech > top, "simple cards first");
  for (const c of ["<RoomTvCards", "<TvManager", "<SoundManager", "<TvIr", "<TvDevicesManager", "<PrivacyManager"]) assert.ok(page.indexOf(c) > tech, `${c} inside the technician section`);
  assert.match(page, /title="Για τεχνικό \/ προχωρημένες ρυθμίσεις"/);
  assert.match(page, /βγάλτε την τηλεόραση από την πρίζα για 1 λεπτό[\s\S]{0,200}adb connect/, "the physical fallback is documented");
  assert.match(readFileSync("app/pms/tv/tech-section.tsx", "utf8"), /<details ref=\{ref\} className="tvTech"/, "closed by default (<details> without open)");
  // the wizard: one verification at the start (start_trials), one at the end (confirm_tests), only screen off / on
  const wiz = readFileSync("app/pms/tv/tv-check-wizard.tsx", "utf8");
  assert.match(wiz, /action: "start_trials", deviceId, capabilities: order, stepUp/);
  assert.match(wiz, /action: "confirm_tests", deviceId, capabilities: passed/);
  assert.match(wiz, /Τελείωσε: \{result\.ok\} από \{result\.total\} λειτουργίες εντάξει/);
  // the emergency unlock: owner only, behind a small link
  const simple = readFileSync("app/pms/tv/room-tv-simple.tsx", "utf8");
  assert.match(simple, /\{isOwner && d && \(open === "emergency"/);
  assert.match(simple, /className="tvsLink tvsEmergencyLink".{0,80}>Έκτακτη ανάγκη</);
  assert.match(simple, /action: "emergency_unlock"/);
});

test("13/12: a control the automatic check cannot cover says why (missing permission / FAIL); tv-profiles returns per-capability results", async () => {
  const { controlReason } = await import("../app/pms/tv/room-status.ts");
  const s = { room_id: 1, room_code: "112", active: 1, screen_seen_at: Date.now(), screen_interactive: 1, app_version: 30, volume_percent: 10, volume_muted: 0, menu_lock_state: "LOCKED" };
  const d = (reason: string) => ({ deviceId: "x", room: "112", model: "m", firmware: "f", app: 30, caps: [{ name: "language", state: "SUPPORTED_UNVERIFIED", reason, reported: ["self_adb_locale"] }] });
  assert.match(controlReason({ key: "en" as never, s, d: d("λείπει άδεια στην TV"), now: Date.now(), permitted: true }) ?? "", /δεν έχει δώσει άδεια/);
  assert.match(controlReason({ key: "en" as never, s, d: d("FAIL / ανάκληση σε αυτό το firmware"), now: Date.now(), permitted: true }) ?? "", /απέτυχε/);
  assert.match(readFileSync("app/api/pms/tv-profiles/route.ts", "utf8"), /results: extra\.results/);
});

// ───────────── owner 13/12/2026 («αν προστεθούν 20 δωμάτια πώς θα είναι;»): the compact list ─────────────
test("list with 25 rooms: summary line, attention first then room number, filter «Χρειάζονται προσοχή» by default, search", async () => {
  const { roomRow, sortRows, filterRows, defaultFilter, summaryLine, shortStatus } = await import("../app/pms/tv/room-status.ts");
  // 25 rooms 101 … 125: 1001-style numbers sort as numbers; 107 offline, 112 unlocked, 120 to confirm, 115 checking
  const codes = Array.from({ length: 25 }, (_, i) => String(101 + i));
  const rows = codes.map((code, i) => {
    const s = screen({ room_id: i + 1, room_code: code,
      screen_seen_at: code === "107" ? now - 10 * 60_000 : now - 5_000,
      menu_lock_state: code === "112" ? "UNLOCKED" : "LOCKED" });
    const sc = code === "120" ? { runId: 1, status: "PASSED" as const, caps: [], passed: ["language"], failed: [], reason: null, confirmed: false, stale: false, finishedAt: now }
      : code === "115" ? { runId: 2, status: "RUNNING" as const, caps: [], passed: [], failed: [], reason: null, confirmed: false, stale: false, finishedAt: null } : null;
    const d = device({ room: code, selfCheck: sc, caps: code === "120" ? ["volume_control", "settings_lock", "language"].map(drift) : device().caps });
    const online = code !== "107";
    return roomRow(s, roomStatus({ ...base, s, d }), online);
  });
  // shuffled input → the same sorted output
  const sorted = sortRows([...rows].reverse());
  assert.deepEqual(sorted.slice(0, 3).map((r) => r.room_code), ["107", "112", "120"], "attention first, by room number");
  assert.deepEqual(sorted.slice(3).map((r) => r.room_code), codes.filter((c) => !["107", "112", "120"].includes(c)), "then every other room by number");
  assert.deepEqual(sorted.slice(0, 3).map((r) => r.short), ["εκτός σύνδεσης", "ξεκλείδωτη", "χρειάζεται επιβεβαίωση"]);
  assert.equal(rows.find((r) => r.room_code === "115")!.short, "αυτόματος έλεγχος…");
  assert.equal(rows.find((r) => r.room_code === "101")!.short, "εντάξει");
  assert.equal(summaryLine(rows), "25 τηλεοράσεις · 21 εντάξει · 2 χρειάζονται προσοχή · 1 σε έλεγχο · 1 εκτός σύνδεσης");
  assert.equal(summaryLine(rows.filter((r) => r.room_code !== "107" && r.room_code !== "112")), "23 τηλεοράσεις · 21 εντάξει · 1 χρειάζεται προσοχή · 1 σε έλεγχο");
  // default filter: «Χρειάζονται προσοχή» when any room needs it, «Όλα» otherwise
  assert.equal(defaultFilter(rows), "attention");
  assert.equal(defaultFilter(rows.filter((r) => !r.attention)), "all");
  assert.deepEqual(filterRows(sorted, "attention", "").map((r) => r.room_code), ["107", "112", "120"]);
  assert.equal(filterRows(sorted, "all", "").length, 25);
  assert.deepEqual(filterRows(sorted, "all", " 12").map((r) => r.room_code), ["112", "120", "121", "122", "123", "124", "125"]);
  assert.deepEqual(filterRows(sorted, "attention", "", 5).map((r) => r.room_code), ["107", "112", "120", "105"], "the open row (105) stays visible under the filter");
  assert.equal(sortRows([roomRow({ room_id: 1, room_code: "1001" }, { tone: "ok", text: "", action: null }, true), roomRow({ room_id: 2, room_code: "201" }, { tone: "ok", text: "", action: null }, true)])[0].room_code, "201", "numbers, not text");
  for (const r of rows) assert.doesNotMatch(r.short, JARGON);
  assert.equal(shortStatus({ tone: "bad", text: "⚠ Χρειάζεται: η προστασία των ρυθμίσεων δεν επιβεβαιώνεται — πατήστε Κλείδωμα", action: null }, true), "χρειάζεται κλείδωμα");
});

test("list: the language as last confirmed; a bulk result in one plain line", async () => {
  const { roomLanguage, bulkResult } = await import("../app/pms/tv/room-status.ts");
  const h = (id: number, value: number, status = "EXECUTED") => ({ id, room_id: 1, command: "SET_LANGUAGE", status, error: "", created_at: id, source: "manual", value });
  assert.equal(roomLanguage([h(1, 1), h(2, 2)]), "en");
  assert.equal(roomLanguage([h(1, 1), h(2, 2, "FAILED")]), "el");
  assert.equal(roomLanguage([]), null);
  const r = bulkResult({ 1: { queued: true }, 2: { queued: true }, 3: { queued: false, error: "ROOM_OCCUPIED" }, 4: { queued: false, error: "NOT_ANDROID_AGENT" } }, (id) => String(100 + id));
  assert.equal(r.text, "✓ Στάλθηκε σε 2 δωμάτια. Δεν στάλθηκε: 103 (υπάρχει επισκέπτης στο δωμάτιο), 104 (σβήνει / ανάβει από εδώ μόνο με τη μέθοδο «Εφαρμογή Corali TV»).");
  assert.equal(bulkResult({ 1: { queued: false, error: "AT_MAX" } }, String).tone, "bad");
});

test("list page: summary, filter, search, one row per room with two quick buttons, one open row, bulk actions with a confirm", () => {
  const src = readFileSync("app/pms/tv/room-tv-simple.tsx", "utf8");
  for (const t of ["Όλα", "Χρειάζονται προσοχή", "Αναζήτηση δωματίου", "🔒 Κλείδωμα όλων", "Ένταση όλων σε", "🌙 Σβήσιμο οθόνης όλων τα άδεια δωμάτια", "Για όλα τα δωμάτια"]) assert.ok(src.includes(t), t);
  assert.match(src, /summaryLine\(rows\)/);
  assert.match(src, /const shownFilter = filter \?\? defaultFilter\(rows\)/);
  assert.match(src, /filterRows\(rows, shownFilter, query, expanded\)/);
  // one open row at a time (a single id), the full controls only under it
  assert.match(src, /useState<number \| null>\(null\)/);
  assert.match(src, /aria-expanded=\{isOpen\} onClick=\{\(\) => setExpanded\(isOpen \? null : s\.room_id\)\}/);
  assert.match(src, /\{isOpen && \(\s*<article className=\{`tvsCard/);
  // two quick buttons: screen on / off and lock
  assert.match(src, /quick\("off", "🌙", "Σβήσιμο οθόνης"/); assert.match(src, /quick\("on", "🔆", "Άναμμα οθόνης"/); assert.match(src, /quick\("lock", "🔒", "Κλείδωμα ρυθμίσεων", canLock/);
  // bulk: a confirm first, then the existing multi-room routes (same gates: menu_lock owner / admin, sound reception, screen integrations)
  assert.match(src, /if \(!ids\.length \|\| !window\.confirm\(ask\)\) return;/);
  assert.match(src, /action: "menu_lock", roomIds: ids, lock: true, confirm: true/);
  assert.match(src, /action: "command", roomIds: ids, command: "SET_VOLUME", value: bulkVol, emptyOnly: true/);
  assert.match(src, /action: "screenOffEmpty", roomIds: ids, confirm: true/);
  assert.match(src, /\{canLock && <button[^\n]*Κλείδωμα όλων/); assert.match(src, /\{canSound && \(/); assert.match(src, /\{canScreen && <button[^\n]*Σβήσιμο οθόνης όλων/);
  // the server never switches off an occupied room in the bulk action, and only rooms run by the app
  const tv = readFileSync("app/api/pms/tv/route.ts", "utf8");
  assert.match(tv, /if \(occupied\.has\(roomId\)\) \{ results\[roomId\] = \{ queued: false, error: "ROOM_OCCUPIED" \}; continue; \}/);
  assert.match(tv, /const occupied = await roomsInUse\(u\.ownerId, x\.roomIds\);/); // the power automation's rule (tests/tv-review-fixes.test.ts)
  assert.match(tv, /if \(rows\.get\(roomId\) !== "android_agent"\)/);
  assert.match(tv, /action: z\.literal\("screenOffEmpty"\), roomIds: z\.array\(z\.number\(\)\.int\(\)\.positive\(\)\)\.min\(1\)\.max\(200\), confirm: z\.literal\(true\)/);
  // phone: one column, no horizontal scroll (min(100%, …) columns, wrapping rows)
  const css = readFileSync("app/styles.css", "utf8");
  assert.match(css, /\.tvsList\{display:grid;gap:8px;grid-template-columns:repeat\(auto-fill,minmax\(min\(100%,460px\),1fr\)\)/);
  assert.match(css, /\.tvsRowMain\{flex:1;min-width:0;display:flex;flex-wrap:wrap/);
});

// Owner 13/12/2026 («παλι λαθος εχει»): 112 read «✓ Όλα εντάξει» after a confirmed check that passed volume + lock but
// left language out. A finished check that left something out must say so — never «Όλα εντάξει».
test("13/12 112 case: a confirmed check that left language out is NOT «Όλα εντάξει» — it says what and why", () => {
  const sc = (x: Record<string, unknown>) => ({ runId: 7, status: "ABORTED" as const, caps: ["volume_control", "language", "settings_lock"], passed: ["volume_control", "settings_lock"], failed: [], reason: "STEP_FAILED", confirmed: true, stale: false, finishedAt: now - 60_000, ...x });
  const lang = { name: "language", state: "SUPPORTED_UNVERIFIED", reason: "δηλώνεται από την TV, χωρίς εγκεκριμένη απόδειξη", reported: ["self_adb_locale"] };
  const caps = [ok("volume_control"), ok("settings_lock"), lang, ok("standby"), ok("wake")];
  // tried, did not finish → «Ξανά έλεγχος» with the reason
  const inc = device({ caps, allow: { SCREEN_ON: true, SCREEN_OFF: true, SET_LANGUAGE: false }, selfCheck: sc({ incomplete: [{ capability: "language", status: "CANCELLED", error: "SELFCHECK_ABORTED" }], repeatIncomplete: { language: 1 } }), autoCover: [] });
  const a = roomStatus({ ...base, s: screen(), d: inc });
  assert.notEqual(a.text, "✓ Όλα εντάξει");
  assert.match(a.text, /δεν ολοκληρώθηκε \(γλώσσα\)/); assert.equal(a.action?.label, "Ξανά έλεγχος");
  assert.match(a.hint ?? "", /γλώσσα: ο έλεγχος σταμάτησε πριν φτάσει εδώ/);
  assert.equal(controlReason({ key: "el", s: screen(), d: inc, now, permitted: true }), "ο έλεγχος δεν ολοκληρώθηκε (ο έλεγχος σταμάτησε πριν φτάσει εδώ) — Ξανά έλεγχος");
  // not in the run at all because the TV does not report it → technician with the reason, no rerun loop
  const unc = device({ caps, allow: { SCREEN_ON: true, SCREEN_OFF: true, SET_LANGUAGE: false }, selfCheck: sc({ caps: ["volume_control", "settings_lock"], status: "PASSED", reason: null, incomplete: [] }), autoCover: [{ capability: "language", why: "NOT_REPORTED" }] });
  const b = roomStatus({ ...base, s: screen(), d: unc });
  assert.equal(b.text, "⚠ Χρειάζεται τεχνικό: γλώσσα"); assert.equal(b.action, null);
  assert.match(b.hint ?? "", /δεν δηλώνει/);
  assert.match(controlReason({ key: "en", s: screen(), d: unc, now, permitted: true }) ?? "", /^χρειάζεται τεχνικό — η τηλεόραση δεν δηλώνει/);
  // a run that never covered it and left no reason (older server) → still a rerun, never «Όλα εντάξει»
  const old = device({ caps, allow: { SCREEN_ON: true, SCREEN_OFF: true }, selfCheck: sc({ caps: ["volume_control", "settings_lock"], status: "PASSED", reason: null }) });
  const c = roomStatus({ ...base, s: screen(), d: old });
  assert.notEqual(c.text, "✓ Όλα εντάξει"); assert.equal(c.action?.label, "Ξανά έλεγχος");
  // not owner / admin: the text stays, no button
  assert.equal(roomStatus({ ...base, canLock: false, s: screen(), d: inc }).action, null);
  for (const x of [a, b, c]) assert.doesNotMatch(`${x.text} ${x.hint ?? ""}`, JARGON);
});


// Review 13/12/2026 of cb5971c: EVERY unverified capability is accounted for before «Όλα εντάξει».
test("review 13/12: no unverified capability ever reads «Όλα εντάξει» (no permission, FAIL, unknown model, screen)", () => {
  const st = (name: string, state: string, reason: string, reported = ["x"]) => ({ name, state, reason, reported });
  const all = ["volume_control", "settings_lock", "language", "standby", "wake"];
  const withCap = (c: ReturnType<typeof st>) => device({ caps: all.map((n) => (n === c.name ? c : ok(n))), selfCheck: null });
  const states = [
    st("language", "SUPPORTED_UNVERIFIED", "λείπει άδεια στην TV"),
    st("settings_lock", "NEEDS_STAFF", "FAIL / ανάκληση σε αυτό το firmware"),
    st("volume_control", "SUPPORTED_UNVERIFIED", "άγνωστο μοντέλο — ασφαλείς προεπιλογές"),
    st("wake", "SUPPORTED_UNVERIFIED", "λείπει άδεια στην TV"),
    st("standby", "NEEDS_STAFF", "FAIL / ανάκληση σε αυτό το firmware"),
  ];
  for (const c of states) {
    const r = roomStatus({ ...base, s: screen(), d: withCap(c) });
    assert.match(r.text, /^⚠ Χρειάζεται τεχνικό: /, `${c.name} ${c.reason}`);
    assert.notEqual(r.text, "✓ Όλα εντάξει");
    assert.doesNotMatch(`${r.text} ${r.hint ?? ""}`, JARGON);
  }
  // every capability of an unknown model → one technician line naming all of them
  const unknown = device({ caps: all.map((n) => st(n, "SUPPORTED_UNVERIFIED", "άγνωστο μοντέλο — ασφαλείς προεπιλογές")), selfCheck: null });
  assert.match(roomStatus({ ...base, s: screen(), d: unknown }).hint ?? "", /άγνωστο μοντέλο/);
  // a screen capability of a room NOT run by the app is not asked for (no false alarm)
  assert.equal(roomStatus({ ...base, s: screen({ power_method: "ir" } as Partial<SScreen>), d: withCap(st("wake", "SUPPORTED_UNVERIFIED", "λείπει άδεια στην TV")) }).text, "✓ Όλα εντάξει");
  // a capability the TV does not report at all is «not supported» (buttons say so), not a technician alarm
  assert.equal(roomStatus({ ...base, s: screen(), d: withCap(st("language", "UNSUPPORTED", "η TV δεν τη δηλώνει", [])) }).text, "✓ Όλα εντάξει");
});

test("review 13/12: no «Ξανά έλεγχος» that would cover nothing; 2 incomplete runs → technician; confirm says what is missing", () => {
  const lang = { name: "language", state: "SUPPORTED_UNVERIFIED", reason: "δηλώνεται από την TV, χωρίς εγκεκριμένη απόδειξη", reported: ["self_adb_locale"] };
  const vol = { name: "volume_control", state: "SUPPORTED_UNVERIFIED", reason: "δηλώνεται από την TV, χωρίς εγκεκριμένη απόδειξη", reported: ["audiomanager"] };
  // no run at all, the server says the check cannot cover it → technician, no «Αυτόματος έλεγχος» button
  const a = roomStatus({ ...base, s: screen(), d: device({ caps: [ok("volume_control"), ok("settings_lock"), lang, ok("standby"), ok("wake")], selfCheck: null, autoCover: [{ capability: "language", why: "NOT_REPORTED" }] }) });
  assert.equal(a.text, "⚠ Χρειάζεται τεχνικό: γλώσσα"); assert.equal(a.action, null);
  // volume without a reading → technician with the reason
  const b = roomStatus({ ...base, s: screen(), d: device({ caps: [vol, ok("settings_lock"), ok("language"), ok("standby"), ok("wake")], selfCheck: null, autoCover: [{ capability: "volume_control", why: "NO_VOLUME_READING" }] }) });
  assert.equal(b.text, "⚠ Χρειάζεται τεχνικό: ένταση"); assert.match(b.hint ?? "", /δεν έχει στείλει ακόμη την έντασή της/);
  // left incomplete by 2 runs in a row → technician (no endless «Ξανά έλεγχος»)
  const sc2 = { runId: 9, status: "ABORTED" as const, caps: ["language"], passed: [], failed: [], reason: "TIMEOUT", confirmed: false, stale: false, finishedAt: now, incomplete: [{ capability: "language", status: "UNVERIFIED", error: "NO_REPORT" }], repeatIncomplete: { language: 2 } };
  const c = roomStatus({ ...base, s: screen(), d: device({ caps: [ok("volume_control"), ok("settings_lock"), lang, ok("standby"), ok("wake")], selfCheck: sc2, autoCover: [] }) });
  assert.equal(c.text, "⚠ Χρειάζεται τεχνικό: γλώσσα"); assert.match(c.hint ?? "", /2 φορές στη σειρά \(η τηλεόραση δεν απάντησε\)/);
  assert.equal(c.action?.label, "Ξανά έλεγχος", "after the technician fixed the cause the owner can run it again");
  // the confirmation tells the owner what was NOT checked (the exact 112 flow)
  const sc3 = { runId: 10, status: "ABORTED" as const, caps: ["volume_control", "language", "settings_lock"], passed: ["volume_control", "settings_lock"], failed: [], reason: "TIMEOUT", confirmed: false, stale: false, finishedAt: now, incomplete: [{ capability: "language", status: "UNVERIFIED", error: "NO_REPORT" }], repeatIncomplete: { language: 1 } };
  const dd = device({ caps: ["volume_control", "settings_lock", "language"].map(drift), selfCheck: sc3, autoCover: [] });
  const e = roomStatus({ ...base, s: screen(), d: dd });
  assert.equal(e.action?.kind, "confirm_selfcheck"); assert.match(e.hint ?? "", /Δεν ολοκληρώθηκε: γλώσσα \(η τηλεόραση δεν απάντησε\)/);
  // reception (no lock permission): the text does not tell them to press a button they do not have
  const recep = roomStatus({ ...base, canLock: false, s: screen(), d: device({ caps: [ok("volume_control"), ok("settings_lock"), lang, ok("standby"), ok("wake")], selfCheck: { ...sc2, repeatIncomplete: { language: 1 } }, autoCover: [] }) });
  assert.match(recep.text, /ο ιδιοκτήτης πατά Ξανά έλεγχος/); assert.equal(recep.action, null);
  // a RUNNING run of an older app version is still shown as running (no button that would answer «already running»)
  const run = roomStatus({ ...base, s: screen(), d: device({ caps: [ok("volume_control"), ok("settings_lock"), lang, ok("standby"), ok("wake")], selfCheck: { ...sc2, status: "RUNNING", stale: true }, autoCover: [] }) });
  assert.equal(run.text, "⏳ Γίνεται αυτόματος έλεγχος…");
});


test("re-review 13/12: narrow volume limits → the owner (⚙ Ένταση), not a technician; hints name everything outstanding; button texts", () => {
  const vol = { name: "volume_control", state: "SUPPORTED_UNVERIFIED", reason: "δηλώνεται από την TV, χωρίς εγκεκριμένη απόδειξη", reported: ["audiomanager"] };
  const narrowD = device({ caps: [vol, ok("settings_lock"), ok("language"), ok("standby"), ok("wake")], selfCheck: null, allow: {}, autoCover: [{ capability: "volume_control", why: "VOLUME_LIMITS_TOO_NARROW" }] });
  const a = roomStatus({ ...base, s: screen(), d: narrowD });
  assert.match(a.text, /όρια έντασης είναι πολύ κοντά/); assert.doesNotMatch(a.text, /τεχνικό/);
  assert.equal(controlReason({ key: "volUp", s: screen(), d: narrowD, now, permitted: true }), "τα όρια έντασης είναι πολύ κοντά μεταξύ τους — αλλάξτε τα στο ⚙ Ένταση");
  // the confirmation names the technician item and the screen test still to do
  const noPerm = { name: "wake", state: "SUPPORTED_UNVERIFIED", reason: "λείπει άδεια στην TV", reported: ["wakelock"] };
  const sb = { name: "standby", state: "SUPPORTED_UNVERIFIED", reason: "δηλώνεται από την TV, χωρίς εγκεκριμένη απόδειξη", reported: ["device_admin"] };
  const sc = { runId: 3, status: "PASSED" as const, caps: ["volume_control", "language", "settings_lock"], passed: ["volume_control", "language", "settings_lock"], failed: [], reason: null, confirmed: false, stale: false, finishedAt: now, incomplete: [], repeatIncomplete: {} };
  const dd = device({ caps: [...["volume_control", "settings_lock", "language"].map(drift), sb, noPerm], selfCheck: sc, allow: {}, autoCover: [] });
  const c = roomStatus({ ...base, s: screen(), d: dd });
  assert.equal(c.action?.kind, "confirm_selfcheck");
  assert.match(c.hint ?? "", /Μετά: Έλεγχος τηλεόρασης \(σβήσιμο οθόνης\)/);
  assert.match(c.hint ?? "", /Χρειάζεται και τεχνικό: άναμμα οθόνης \(η τηλεόραση δεν έχει δώσει άδεια\)/);
  // a passed capability waiting for confirmation is not «χρειάζεται αυτόματος έλεγχος»
  assert.equal(controlReason({ key: "el", s: screen(), d: dd, now, permitted: true }), "πέτυχε — περιμένει επιβεβαίωση από τον ιδιοκτήτη");
  // reception: the button text does not tell them to press what they do not have
  const lang = { name: "language", state: "SUPPORTED_UNVERIFIED", reason: "δηλώνεται από την TV, χωρίς εγκεκριμένη απόδειξη", reported: ["self_adb_locale"] };
  const inc = device({ caps: [ok("volume_control"), ok("settings_lock"), lang, ok("standby"), ok("wake")], selfCheck: { ...sc, status: "ABORTED", caps: ["language"], passed: [], reason: "TIMEOUT", incomplete: [{ capability: "language", status: "UNVERIFIED", error: "NO_REPORT" }], repeatIncomplete: { language: 1 } }, allow: {}, autoCover: [] });
  assert.equal(controlReason({ key: "el", s: screen(), d: inc, now, permitted: true, canRerun: false }), "ο έλεγχος δεν ολοκληρώθηκε (η τηλεόραση δεν απάντησε) — ο ιδιοκτήτης πατά Ξανά έλεγχος");
  for (const x of [a, c]) assert.doesNotMatch(`${x.text} ${x.hint ?? ""}`, JARGON);
});


test("re-review 3: technician first (limits in the hint); the reason of the counted run; who-aware limits text", () => {
  const vol = { name: "volume_control", state: "SUPPORTED_UNVERIFIED", reason: "δηλώνεται από την TV, χωρίς εγκεκριμένη απόδειξη", reported: ["audiomanager"] };
  const noPermLang = { name: "language", state: "SUPPORTED_UNVERIFIED", reason: "λείπει άδεια στην TV", reported: ["self_adb_locale"] };
  const both = device({ caps: [vol, ok("settings_lock"), noPermLang, ok("standby"), ok("wake")], selfCheck: null, allow: {}, autoCover: [{ capability: "volume_control", why: "VOLUME_LIMITS_TOO_NARROW" }] });
  const a = roomStatus({ ...base, s: screen(), d: both });
  assert.equal(a.text, "⚠ Χρειάζεται τεχνικό: γλώσσα"); assert.match(a.hint ?? "", /όρια έντασης.*αλλάξτε τα στο ⚙ Ένταση/);
  // staff without the volume-settings right: «ο ιδιοκτήτης ανοίγει…»
  const narrowOnly = device({ caps: [vol, ok("settings_lock"), ok("language"), ok("standby"), ok("wake")], selfCheck: null, allow: {}, autoCover: [{ capability: "volume_control", why: "VOLUME_LIMITS_TOO_NARROW" }] });
  assert.match(roomStatus({ ...base, canPolicy: false, s: screen(), d: narrowOnly }).text, /ο ιδιοκτήτης τα αλλάζει στο ⚙ Ένταση/);
  assert.match(controlReason({ key: "volUp", s: screen(), d: narrowOnly, now, permitted: true, canPolicy: false }) ?? "", /ο ιδιοκτήτης τα αλλάζει/);
  // 2 counted runs (no answer) then a guest stop: the reason is the TV not answering, never «μπήκε επισκέπτης»
  const lang = { name: "language", state: "SUPPORTED_UNVERIFIED", reason: "δηλώνεται από την TV, χωρίς εγκεκριμένη απόδειξη", reported: ["self_adb_locale"] };
  const sc = { runId: 12, status: "ABORTED" as const, caps: ["language"], passed: [], failed: [], reason: "ROOM_OCCUPIED", confirmed: false, stale: false, finishedAt: now, incomplete: [{ capability: "language", status: "FAILED", error: "ROOM_OCCUPIED" }], repeatIncomplete: { language: 2 }, repeatWhy: { language: { status: "UNVERIFIED", error: "NO_REPORT" } } };
  const g = roomStatus({ ...base, s: screen(), d: device({ caps: [ok("volume_control"), ok("settings_lock"), lang, ok("standby"), ok("wake")], selfCheck: sc, allow: {}, autoCover: [] }) });
  assert.match(g.hint ?? "", /2 φορές στη σειρά \(η τηλεόραση δεν απάντησε\)/); assert.doesNotMatch(g.hint ?? "", /επισκέπτης/);
});


test("re-review 4: a capability proven meanwhile is not listed from the old run; app too old → «νεότερη έκδοση»", () => {
  // the old run failed volume, a technician's test has verified it since → no «Χρειάζεται τεχνικό … ένταση»
  const sc = { runId: 20, status: "FAILED" as const, caps: ["volume_control"], passed: [], failed: ["volume_control"], reason: null, confirmed: false, stale: false, finishedAt: now, incomplete: [], repeatIncomplete: {}, repeatWhy: {} };
  const a = roomStatus({ ...base, s: screen(), d: device({ selfCheck: sc, autoCover: [] }) });
  assert.equal(a.text, "✓ Όλα εντάξει");
  // the passed list too: nothing left to confirm once proven
  const b = roomStatus({ ...base, s: screen(), d: device({ selfCheck: { ...sc, status: "PASSED", failed: [], passed: ["volume_control"] }, autoCover: [] }) });
  assert.equal(b.text, "✓ Όλα εντάξει");
  // a lock check the app cannot prove for every user → technician «νεότερη έκδοση», no endless rerun
  const lock = { name: "settings_lock", state: "NEEDS_STAFF", reason: "δηλώνεται από την TV, χωρίς εγκεκριμένη απόδειξη", reported: ["menulock"] };
  const c = roomStatus({ ...base, s: screen(), d: device({ caps: [ok("volume_control"), lock, ok("language"), ok("standby"), ok("wake")], selfCheck: null, autoCover: [{ capability: "settings_lock", why: "APP_TOO_OLD" }] }) });
  assert.equal(c.text, "⚠ Χρειάζεται τεχνικό: κλείδωμα ρυθμίσεων"); assert.match(c.hint ?? "", /νεότερη έκδοση της εφαρμογής/);
});


test("re-review 5: a passed capability whose confirmation was refused says so (not «δεν ελέγχθηκε ακόμη»)", () => {
  const lang = { name: "language", state: "SUPPORTED_UNVERIFIED", reason: "δηλώνεται από την TV, χωρίς εγκεκριμένη απόδειξη", reported: ["self_adb_locale"] };
  const sc = { runId: 30, status: "PASSED" as const, caps: ["volume_control", "language"], passed: ["volume_control", "language"], failed: [], reason: null, confirmed: true, stale: false, finishedAt: now, incomplete: [], repeatIncomplete: {}, repeatWhy: {} };
  const r = roomStatus({ ...base, s: screen(), d: device({ caps: [ok("volume_control"), ok("settings_lock"), lang, ok("standby"), ok("wake")], selfCheck: sc, allow: {}, autoCover: [] }) });
  assert.equal(r.action?.label, "Ξανά έλεγχος");
  assert.match(r.hint ?? "", /γλώσσα: πέτυχε, αλλά η επιβεβαίωση δεν έγινε δεκτή/);
});

test("history: a check-out the TV proved clean shows no staff «Ελέγχθηκε» button (owner 16/12/2026, TV 112)", () => {
  const src = readFileSync("app/pms/tv/privacy-manager.tsx", "utf8");
  const cell = src.slice(src.indexOf("<td>{j.staff_checked_at_ms ?"), src.indexOf("T.markReviewed}</button>"));
  assert.match(cell, /canReview && !autoReady\(j\) && \[/, "the review button is offered only when the TV did not prove the room clean");
});

// Owner 18/12/2026 («φτιάξ' το πιο απλό… ένας αυτόματος οδηγός»): the check-out cleaning as one guide per room
test("cleaning guide: unknown account → whose? · cleaning pending → «Καθαρισμός τώρα» · running → wait · result → approve; plain words", () => {
  const cleanCap = (state: string, reported = ["x"]) => ({ name: "privacy_cleanup", state, reason: "", reported });
  const d = (x: Record<string, unknown> = {}) => ({ ...device({ caps: [cleanCap("SUPPORTED_UNVERIFIED")] }), ...x });
  const room = (accounts: { tag: string; cls: string }[] = []) => ({ enabled: true, executor: "tv_agent", accounts });
  const job = (status: string, staff: number | null = null, error_code = "CAPABILITY_NOT_VERIFIED") => ({ room_id: 1, id: 9, status, checks: {}, ready_at_ms: null, staff_checked_at_ms: staff, error_code });
  const T = "3806f6aa11223344";
  // nothing to do / not this executor / switched off → the ordinary line
  assert.equal(cleanupGuide({ d: d(), room: room(), job: null, now, isOwner: true }), null);
  assert.equal(cleanupGuide({ d: d(), room: { ...room(), executor: "gateway" }, job: job("NEEDS_STAFF"), now, isOwner: true }), null);
  assert.equal(cleanupGuide({ d: d(), room: { ...room(), enabled: false }, job: job("NEEDS_STAFF"), now, isOwner: true }), null);
  assert.equal(cleanupGuide({ d: null, room: room(), job: job("NEEDS_STAFF"), now, isOwner: true }), null);
  // 1. an account nobody classified comes first (hotel accounts are never asked about)
  const c = cleanupGuide({ d: d(), room: room([{ tag: "a7aa42bb11223344", cls: "HOTEL" }, { tag: T, cls: "UNKNOWN" }]), job: job("NEEDS_STAFF"), now, isOwner: true });
  assert.equal(c?.step, "classify"); assert.equal(c && "tag" in c ? c.tag : "", T); assert.match(c!.text, /#3806f6/);
  assert.equal(c?.step === "classify" ? c.jobId : 0, 9, "the job to run again after the answer");
  assert.equal(c?.step === "classify" && c.rerun && !c.byHand, true);
  const q = cleanupGuide({ d: d(), room: room([{ tag: T, cls: "UNKNOWN" }]), job: job("QUEUED", null, ""), now, isOwner: true });
  assert.equal(q?.step === "classify" ? q.rerun : true, false, "a queued clearing reads the answer itself — no «Επανάληψη»");
  const u = cleanupGuide({ d: d(), room: room([{ tag: T, cls: "UNKNOWN" }]), job: job("NEEDS_STAFF", null, "CLEANUP_TRIAL_RESULT"), now, isOwner: true });
  assert.equal(u?.step === "classify" ? u.byHand : false, true, "after an unclean supervised result: check by hand");
  // review: while a cleaning runs → «wait», even if the run reports a new account
  assert.equal(cleanupGuide({ d: d({ cleanupTrial: now + 60_000 }), room: room([{ tag: T, cls: "UNKNOWN" }]), job: job("NEEDS_STAFF"), now, isOwner: true })?.step, "running");
  // review: «Καθαρισμός τώρα» only for what the server starts (NEEDS_STAFF · not certified / a trial) — never a refused button
  for (const [st, code] of [["NEEDS_STAFF", "CLEANUP_TRIAL_RESULT"], ["NEEDS_STAFF", "ACCOUNT_UNCLASSIFIED"], ["RETRY_PENDING", "CAPABILITY_NOT_VERIFIED"], ["QUEUED", ""]])
    assert.equal(cleanupGuide({ d: d(), room: room(), job: job(st, null, code), now, isOwner: true }), null, `${st}/${code}`);
  assert.equal(cleanupGuide({ d: d(), room: room(), job: job("NEEDS_STAFF", null, "CLEANUP_TRIAL"), now, isOwner: true })?.step, "start");
  // …but never during a stay / after a finished check-out (the check-out decides the guest's account by itself)
  assert.equal(cleanupGuide({ d: d(), room: room([{ tag: T, cls: "UNKNOWN" }]), job: null, now, isOwner: true }), null);
  assert.equal(cleanupGuide({ d: d(), room: room([{ tag: T, cls: "UNKNOWN" }]), job: job("READY"), now, isOwner: true }), null);
  assert.equal(cleanupGuide({ d: d(), room: room([{ tag: T, cls: "UNKNOWN" }]), job: job("NEEDS_STAFF", now - 1), now, isOwner: true }), null);
  // 2. a pending check-out, not certified yet → start the cleaning (only while the job waits; a staff-checked one is done)
  assert.equal(cleanupGuide({ d: d(), room: room([{ tag: T, cls: "GUEST" }]), job: job("NEEDS_STAFF"), now, isOwner: true })?.step, "start");
  assert.equal(cleanupGuide({ d: d(), room: room(), job: job("NEEDS_STAFF", now - 1), now, isOwner: true }), null);
  assert.equal(cleanupGuide({ d: d(), room: room(), job: job("READY"), now, isOwner: true }), null);
  // certified (automatic) or not supported → no supervised cleaning offered
  assert.equal(cleanupGuide({ d: d({ caps: [cleanCap("SUPPORTED_VERIFIED")] }), room: room(), job: job("NEEDS_STAFF"), now, isOwner: true }), null);
  assert.equal(cleanupGuide({ d: d({ caps: [cleanCap("UNSUPPORTED")] }), room: room(), job: job("NEEDS_STAFF"), now, isOwner: true }), null);
  assert.equal(cleanupGuide({ d: d({ caps: [cleanCap("SUPPORTED_UNVERIFIED", [])] }), room: room(), job: job("NEEDS_STAFF"), now, isOwner: true }), null);
  // 3. running → wait; 4. a result → look at the TV and approve
  assert.equal(cleanupGuide({ d: d({ cleanupTrial: now + 60_000 }), room: room(), job: job("NEEDS_STAFF"), now, isOwner: true })?.step, "running");
  assert.equal(cleanupGuide({ d: d({ cleanupTrial: now - 1, cleanupResult: 9 }), room: room(), job: job("READY"), now, isOwner: true })?.step, "approve");
  // not the owner → the step is shown, the owner does it
  const staff = cleanupGuide({ d: d(), room: room(), job: job("NEEDS_STAFF"), now, isOwner: false });
  assert.equal(staff && "owner" in staff ? staff.owner : true, false);
  // plain Greek, no technical words
  for (const g of [c, staff, cleanupGuide({ d: d({ cleanupTrial: now + 60_000 }), room: room(), job: null, now, isOwner: true }), cleanupGuide({ d: d({ cleanupResult: 9 }), room: room(), job: null, now, isOwner: true })])
    assert.doesNotMatch(g!.text, JARGON);
});

test("cleaning guide UI: answer → the check-out clearing runs again; the manual «Ελέγχθηκε» stays while the guide is shown", () => {
  const src = readFileSync("app/pms/tv/room-tv-simple.tsx", "utf8");
  assert.match(src, /action: "classifyAccount", roomId, tag: guide\.tag/);
  assert.match(src, /if \(guide\.rerun && !guide\.byHand\) await fetch\("\/api\/pms\/tv-privacy"[\s\S]{0,160}action: "retry", jobId: guide\.jobId/);
  assert.match(src, /\{pl && guide && pl\.review && lastJob && [\s\S]{0,400}action: "review", jobId: lastJob\.id/);
  assert.match(src, /action: "start_cleanup_trial", roomId, stepUp/);
  assert.match(src, /action: "confirm_cleanup_trial", roomId, stepUp/);
});
