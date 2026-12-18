// The contract between the simple Corali TV page (app/pms/tv/room-tv-simple.tsx, tv-check-wizard.tsx, the response
// types in room-status.ts) and the routes it calls: every response field the UI reads, per call site. Bug 13/12/2026:
// confirm_selfcheck / start_trials / confirm_tests answered without `results` and the card showed «0 από 0».
//
// tests/tv-route-contract.test.ts runs every site against the REAL route (PGlite) and checks these paths are there, and
// statically checks that the UI reads no field missing here. Path syntax: `a.b` object key, `a[].b` every array element,
// `a{}.b` every value of a map keyed by id (room id → …). A trailing `?` = may be absent (the UI reads it with ?. / ??).
// `ok` = the paths of a successful answer, `fail` = of a refusal (ok:false) the UI still reads.

export type Site = { method: "GET" | "POST"; url: string; action?: string; ok: string[]; fail: string[] };

const SCREEN = ["room_id", "room_code", "active", "screen_seen_at", "screen_interactive", "app_version", "volume_percent", "volume_muted", "menu_lock_state", "lock_security_state", "power_method", "system_locale", "system_locale_at"];
const COMMAND = ["id", "room_id", "command", "status", "error", "created_at", "source", "value"];
const DEVICE = ["deviceId", "status", "room", "model", "firmware", "app", "caps", "allow", "trials", "trialCaps", "firmwareChange", "selfCheck", "profile", "autoCover"];
const POLICY = ["defaultVolume", "minVolume", "maxVolume", "enforceMax"];
const JOB = ["id", "room_id", "status", "error_code", "checks", "ready_at_ms", "staff_checked_at_ms"];
const CAP = ["name", "state", "reason", "reported", "mechanism"];
const SELFCHECK = ["runId", "status", "caps", "passed", "failed", "reason", "confirmed", "stale", "finishedAt", "incomplete", "repeatIncomplete", "repeatWhy"];
const FIRMWARE = ["from", "to", "at"];
const FAIL = ["ok", "error"];

export const SITES = {
  "sound.GET": { method: "GET", url: "/api/pms/tv/sound", ok: ["ok", "screens", "history", "relocks", "policies", "preset", ...SCREEN.map((k) => `screens[].${k}`), ...COMMAND.map((k) => `history{}[].${k}`), ...POLICY.map((k) => `policies{}.${k}`), ...POLICY.map((k) => `preset.${k}`)], fail: [] },
  "devices.GET": { method: "GET", url: "/api/pms/tv-devices", ok: ["ok", "devices", "profiles", "profiles[].label", "profiles[].limits?", ...DEVICE.map((k) => `devices[].${k}`), ...CAP.map((k) => `devices[].caps[].${k}`), ...SELFCHECK.map((k) => `devices[].selfCheck.${k}`), ...FIRMWARE.map((k) => `devices[].firmwareChange.${k}`)], fail: [] },
  "privacy.GET": { method: "GET", url: "/api/pms/tv-privacy", ok: ["ok", "jobs", "rooms", "rooms[].room_id", "rooms[].enabled", "rooms[].executor", "rooms[].accounts", "rooms[].accounts[].tag", "rooms[].accounts[].cls", ...JOB.map((k) => `jobs[].${k}`)], fail: [] },
  "privacy.review": { method: "POST", url: "/api/pms/tv-privacy", action: "review", ok: ["ok"], fail: FAIL },
  // the cleaning guide (GuidePanel in room-tv-simple): «Του επισκέπτη / Του ξενοδοχείου», «Καθαρισμός τώρα», «Ναι, όλα σωστά»
  "privacy.classifyAccount": { method: "POST", url: "/api/pms/tv-privacy", action: "classifyAccount", ok: ["ok"], fail: FAIL },
  "profiles.start_cleanup_trial": { method: "POST", url: "/api/pms/tv-profiles", action: "start_cleanup_trial", ok: ["ok"], fail: FAIL },
  "profiles.confirm_cleanup_trial": { method: "POST", url: "/api/pms/tv-profiles", action: "confirm_cleanup_trial", ok: ["ok"], fail: FAIL },
  // the room controls (command() in room-tv-simple): the room's own result under results[roomId]
  // (also the bulk «Ένταση όλων σε N%»: SET_VOLUME to every room, each kept inside its limits → results{}.command / value)
  "sound.command": { method: "POST", url: "/api/pms/tv/sound", action: "command", ok: ["ok", "results", "results{}.queued", "results{}.error?", "results{}.command?", "results{}.value?", "commands"], fail: FAIL },
  "sound.menu_lock": { method: "POST", url: "/api/pms/tv/sound", action: "menu_lock", ok: ["ok", "results", "results{}.queued", "results{}.error?", "commands", "relocks"], fail: FAIL },
  "sound.emergency_lock": { method: "POST", url: "/api/pms/tv/sound", action: "emergency_lock", ok: ["ok", "results?", "commands"], fail: FAIL },
  "sound.emergency_unlock": { method: "POST", url: "/api/pms/tv/sound", action: "emergency_unlock", ok: ["ok", "commands", "relocks"], fail: FAIL },
  "sound.language": { method: "POST", url: "/api/pms/tv/sound", action: "language", ok: ["ok", "results?", "commands"], fail: FAIL },
  "sound.policy": { method: "POST", url: "/api/pms/tv/sound", action: "policy", ok: ["ok", "saved", "policies", ...POLICY.map((k) => `policies{}.${k}`)], fail: FAIL },
  "tv.screenCommand": { method: "POST", url: "/api/pms/tv", action: "screenCommand", ok: ["ok", "results?"], fail: FAIL },
  // the bulk «Σβήσιμο οθόνης όλων τα άδεια δωμάτια» (bulkResult reads results{}.queued / error)
  "tv.screenOffEmpty": { method: "POST", url: "/api/pms/tv", action: "screenOffEmpty", ok: ["ok", "results", "results{}.queued", "results{}.error?", "commands"], fail: FAIL },
  "devices.selfcheck_rerun": { method: "POST", url: "/api/pms/tv-devices", action: "selfcheck_rerun", ok: ["ok"], fail: FAIL },
  "devices.ack_firmware": { method: "POST", url: "/api/pms/tv-devices", action: "ack_firmware", ok: ["ok"], fail: FAIL },
  "profiles.confirm_selfcheck": { method: "POST", url: "/api/pms/tv-profiles", action: "confirm_selfcheck", ok: ["ok", "results", "results[].ok", "results[].capability", "results[].error?", "confirmed"], fail: FAIL },
  "profiles.start_trials": { method: "POST", url: "/api/pms/tv-profiles", action: "start_trials", ok: ["ok", "results", "results[].capability", "results[].ok", "results[].error?"], fail: [...FAIL, "results?", "results[].capability", "results[].ok", "results[].error"] },
  "profiles.confirm_tests": { method: "POST", url: "/api/pms/tv-profiles", action: "confirm_tests", ok: ["ok", "results", "results[].capability", "results[].ok", "results[].error?", "confirmed"], fail: [...FAIL, "results?", "results[].capability", "results[].ok", "results[].error"] },
} satisfies Record<string, Site>;
export type SiteKey = keyof typeof SITES;

/** The response types in room-status.ts and where each lives in a response (the guard checks every key is covered). */
export const TYPES: Record<string, { site: SiteKey; prefix: string; file?: string }> = {
  VolumeSettings: { site: "sound.GET", prefix: "policies{}." },
  SJob: { site: "privacy.GET", prefix: "jobs[]." },
  PrivacyRoom: { site: "privacy.GET", prefix: "rooms[].", file: "app/pms/tv/room-tv-simple.tsx" },
  Profile: { site: "devices.GET", prefix: "profiles[].", file: "app/pms/tv/room-tv-simple.tsx" },
  SScreen: { site: "sound.GET", prefix: "screens[]." },
  SCommand: { site: "sound.GET", prefix: "history{}[]." },
  SDevice: { site: "devices.GET", prefix: "devices[]." },
  SCap: { site: "devices.GET", prefix: "devices[].caps[]." },
  SSelfCheck: { site: "devices.GET", prefix: "devices[].selfCheck." },
};

/**
 * The known call sites in the UI: the code region that reads the answer, the name of the answer variable there and the
 * sites whose answers flow through it. The guard extracts `<var>.field` / `<var>.results…` reads (and the element types
 * written inline for results) from each region and checks them against SITES.
 */
export const REGIONS: { file: string; from: string; to: string; v: string; sites: SiteKey[] }[] = [
  { file: "app/pms/tv/room-tv-simple.tsx", from: "const [s, d, p] = await Promise.all", to: "setLoaded(true)", v: "s", sites: ["sound.GET"] },
  { file: "app/pms/tv/room-tv-simple.tsx", from: "const [s, d, p] = await Promise.all", to: "setLoaded(true)", v: "d", sites: ["devices.GET"] },
  { file: "app/pms/tv/room-tv-simple.tsx", from: "const [s, d, p] = await Promise.all", to: "setLoaded(true)", v: "p", sites: ["privacy.GET"] },
  { file: "app/pms/tv/room-tv-simple.tsx", from: "async function command(", to: "return err;", v: "r", sites: ["sound.command", "sound.menu_lock", "sound.emergency_lock", "sound.language", "tv.screenCommand"] },
  { file: "app/pms/tv/room-tv-simple.tsx", from: "async function act(", to: "return r;", v: "r", sites: ["devices.selfcheck_rerun", "devices.ack_firmware", "profiles.confirm_selfcheck", "sound.policy", "privacy.review", "privacy.classifyAccount", "profiles.start_cleanup_trial", "profiles.confirm_cleanup_trial"] },
  { file: "app/pms/tv/room-tv-simple.tsx", from: "async function bulk(", to: "void load();\n  }", v: "r", sites: ["sound.menu_lock", "sound.command", "tv.screenOffEmpty"] },
  { file: "app/pms/tv/room-tv-simple.tsx", from: "onSave={async (v, all) => {", to: "setPolicies(r.policies); }", v: "r", sites: ["sound.policy"] },
  { file: "app/pms/tv/room-tv-simple.tsx", from: `case "selfcheck": if (d) void act(`, to: "break;", v: "r", sites: ["devices.selfcheck_rerun"] },
  { file: "app/pms/tv/room-tv-simple.tsx", from: `{ action: "confirm_selfcheck"`, to: "setOpen(null); }", v: "r", sites: ["profiles.confirm_selfcheck"] },
  { file: "app/pms/tv/room-tv-simple.tsx", from: `{ action: "selfcheck_rerun", deviceId: d.deviceId, stepUp }`, to: "if (r.ok) setOpen(null);", v: "r", sites: ["devices.selfcheck_rerun"] },
  { file: "app/pms/tv/room-tv-simple.tsx", from: `{ action: "emergency_unlock", roomId: s.room_id, ...body }`, to: "return String(r.error", v: "r", sites: ["sound.emergency_unlock"] },
  { file: "app/pms/tv/tv-check-wizard.tsx", from: `const d = await (await fetch("/api/pms/tv/sound"`, to: "catch { return []; }", v: "d", sites: ["sound.GET"] },
  { file: "app/pms/tv/tv-check-wizard.tsx", from: `{ action: "start_trials"`, to: `setPhase("press");\n  }`, v: "r", sites: ["profiles.start_trials"] },
  { file: "app/pms/tv/tv-check-wizard.tsx", from: `{ action: "screenCommand", roomId, command: cur.cmd }`, to: `setPhase("wait");`, v: "r", sites: ["tv.screenCommand"] },
  { file: "app/pms/tv/tv-check-wizard.tsx", from: `{ action: "confirm_tests"`, to: `setPhase("done");`, v: "r", sites: ["profiles.confirm_tests"] },
  { file: "app/pms/tv/sound-manager.tsx", from: "async function savePolicy(", to: "setEdit(", v: "d", sites: ["sound.policy"] },
];

/** Error codes the UI branches on by name: each must be one the route (or the code it calls) can really return. */
export const UI_ERROR_CODES: { file: string; code: string; sources: string[] }[] = [
  { file: "app/pms/tv/room-tv-simple.tsx", code: "ROOM_OCCUPIED", sources: ["app/api/pms/tv/sound/route.ts"] },
  { file: "app/pms/tv/room-tv-simple.tsx", code: "STEP_UP_REQUIRED", sources: ["app/api/pms/tv-devices/route.ts", "scripts/tv2.mjs"] },
  { file: "app/pms/tv/room-tv-simple.tsx", code: "ROOM_OCCUPIED_CONFIRM", sources: ["scripts/tv2.mjs"] },
  // the cleaning guide: «Καθαρισμός τώρα» refused (start_cleanup_trial → scripts/tv2.mjs startCleanupTrial)
  { file: "app/pms/tv/room-tv-simple.tsx", code: "NO_JOB", sources: ["scripts/tv2.mjs"] },
  { file: "app/pms/tv/room-tv-simple.tsx", code: "FAILED_ON_FIRMWARE", sources: ["scripts/tv2.mjs"] },
  { file: "app/pms/tv/room-tv-simple.tsx", code: "COMPONENT_NOT_REPORTED", sources: ["scripts/tv2.mjs"] },
  { file: "app/pms/tv/room-tv-simple.tsx", code: "NO_PROFILE", sources: ["scripts/tv2.mjs"] },
];
