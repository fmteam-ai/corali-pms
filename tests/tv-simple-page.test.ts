// Owner 13/12/2026: PMS → Corali TV, simplified — one plain card per room on top, everything technical in ONE closed
// technician section; no English jargon in the main area.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { controlReason, privacyLine, roomStatus, feedback, actionError, type SDevice, type SScreen } from "../app/pms/tv/room-status.ts";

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
  assert.equal(privacyLine({ d: device(), enabled: true, verdict: { state: "done", code: "READY" }, canReview: true }).text, "Καθαρισμός στο check-out: ✓ έτοιμη για τον επόμενο επισκέπτη");
  const need = privacyLine({ d: device(), enabled: true, verdict: { state: "failed", code: "FAILED" }, canReview: true });
  assert.equal(need.review, true); assert.doesNotMatch(need.text, JARGON);
  assert.equal(privacyLine({ d: device(), enabled: true, verdict: { state: "pending", code: "RUNNING" }, canReview: true }).review, false);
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
