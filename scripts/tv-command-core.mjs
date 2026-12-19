// Corali TV screen commands (PMS → Android agent), pure and unit tested. A command is created by staff or by the
// automatic arrival / check-out rule, delivered once to the room's app on its next check (every ~20 s), and is only
// EXECUTED when the app reports back that the screen really changed (PowerManager.isInteractive()). The HTTP answer
// alone never counts as success.

export const SCREEN_COMMANDS = ["SCREEN_ON", "SCREEN_OFF", "SHOW_WELCOME"];
/** v159: sound, through Android AudioManager (STREAM_MUSIC) in the Corali TV app ≥ 1.9. */
export const VOLUME_COMMANDS = ["SET_VOLUME", "VOLUME_UP", "VOLUME_DOWN", "MUTE", "UNMUTE"];
/**
 * v163: open the TV maker's Factory Menu for a technician in the room (owner only). Changes no setting by itself.
 * v167 (Corali TV 1.16): MENU_LOCK / MENU_UNLOCK — the factory «Lock Menu Key» set by the app's accessibility service
 * on that one row of «Engineer Mode Option», verified afterwards by what Android reports (menuLockVerdict).
 */
export const FACTORY_COMMANDS = ["OPEN_FACTORY_MENU", "MENU_LOCK", "MENU_UNLOCK"];
export const MENU_LOCK_COMMANDS = ["MENU_LOCK", "MENU_UNLOCK"];
/**
 * Corali TV versionCode that can run MENU_LOCK / MENU_UNLOCK: 1.18. (1.16 / 1.17 tried the factory «Lock Menu Key»
 * row; it can only be changed with the factory Hotel Mode ON, which uninstalls apps at start-up — no longer used.)
 */
export const MENU_LOCK_APP = 19;
/**
 * v206 (pilot amendment, owner decision 29/11/2026): a MAINTENANCE unlock while a guest is in the room. Owner / admin
 * only, one room at a time, with a written reason (audited). The settings lock comes back by itself: a MENU_LOCK is
 * queued for MAINTENANCE_UNLOCK_MS later (source «relock»), kept for RELOCK_TTL_MS so a TV that is off meanwhile still
 * gets it, and never cancelled by other commands of the room.
 */
export const MAINTENANCE_UNLOCK_MS = 15 * 60_000;
export const RELOCK_TTL_MS = 24 * 60 * 60_000;
/** The reason staff give for a maintenance unlock: trimmed, one line, 3–200 characters; anything else → null. */
export function maintenanceReason(raw) {
  if (typeof raw !== "string") return null;
  const v = raw.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return v.length >= 3 && v.length <= 200 ? v : null;
}
/** v164: the app reports its power / network diagnostics (Corali TV ≥ 1.15). */
export const DIAG_COMMANDS = ["NETWORK_DIAGNOSTICS"];
/**
 * v172: the Corali TV app updates itself from the PMS (≥ 1.20, versionCode 21): it downloads the APK named here from
 * its own server, checks the SHA-256, installs it through the TV's own ADB and, restarted, reports its new versionCode.
 * EXECUTED only when that is the target. 1.20–1.23: «pm install -r <path>» (refused on the Xiaomi 113: FUSE);
 * 1.24+: the bytes are STREAMED into «cmd package install -S» (Android accepts it only if signed like the installed app).
 */
export const UPDATE_COMMANDS = ["APP_UPDATE"];
export const APP_UPDATE_APP = 21;
/** Download and install take longer than a screen command: no report after this is UNVERIFIED. */
// v207 review: covers download + stream + the 10-min «no answer after the last byte» wait + restart + the restarted
// app's 30 report retries (1/min): a slow network must not turn a real result into UNVERIFIED (a later report is
// judged after expiry, never EXECUTED).
export const APP_UPDATE_ACK_MS = 60 * 60_000;
/** The newest Corali TV build in public/downloads (tests check the hash against the file). */
export const TV_APP_LATEST = { versionCode: 21, name: "1.20", file: "corali-tv-pilot.apk", sha256: "b9d385033fe837a561a129952eb69539d74d56cbdc221814c36886e080f4bdae" };
/**
 * v207 PILOT (test environment only, owner approval 1/12/2026): Corali TV 1.23 (the pilot app) signed with the hotel key, sent from
 * the PMS to ONE chosen room. It never changes TV_APP_LATEST (no other TV is offered it). sha256 stays empty until the
 * hotel-signed build exists; then the pilot is offered only where the file is present with exactly this hash and the
 * database is marked as a Corali TEST environment (lib/tv-pilot.ts).
 */
/**
 * v207 (1/12/2026, Xiaomi 113): the 1.20–1.23 apps install their update with «pm install -r <path>», which this
 * firmware refuses (system_server may not read app storage on FUSE — SELinux). Only an app at or above this version
 * streams its update (1.24). The pilot is offered only FROM such a version: never again to a 1.21–1.23 TV.
 */
export const STREAM_INSTALL_MIN_VERSION = 25;
// v207 (owner 2/12/2026, approvals E1 + E2): the pilot is Corali TV 1.26 (versionCode 27: Settings / Play Store lock of
// EVERY Android user + the TV's own lock watch) to ONE room whose TV runs 1.25 (26). Signed with the hotel key (run
// 46933158068, commit bf08edd, certificate CE:E3…DB:81); offered only in a TEST database with exactly this file
// (lib/tv-pilot.ts). Earlier pilot: 1.25 from 1.24 (run 46829938589) — done, its file removed.
export const TV_APP_PILOT = { versionCode: 28, name: "1.27", file: "corali-tv-1.27-pilot.apk", sha256: "57d5d55d19e4060e0f9df0681654294462759618681e786e7c9928e0982b02c7", fromVersion: 27 };
/**
 * Corali TV 1.29 (owner approval 12/12/2026): the TV's whole Android language. value 1 = Ελληνικά (el-GR), 2 = English
 * (en-US). EXECUTED only when the app read back that Android now uses the requested language.
 */
export const LANGUAGE_COMMANDS = ["SET_LANGUAGE"];
/**
 * The TV languages = the PMS languages (owner 15/12/2026: «Η τηλεόραση θα υποστηρίζει όσες γλώσσες έχει και το PMS,
 * δηλαδή 6 γλώσσες»). Values 1–2 since Corali TV 1.29; 3–6 since 1.31 (versionCode 32).
 */
export const TV_LANGUAGES = ["el", "en", "fr", "de", "it", "es"];
// own keys only (never "toString" & co.); also runs in guests' older browsers (booking form), so no Object.hasOwn
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
export const LANGUAGE_VALUES = { el: 1, en: 2, fr: 3, de: 4, it: 5, es: 6 };
/** The Android language tag each value sets (LocaleTool / WakeService.setLanguage accept exactly these). */
export const LANGUAGE_TAGS = { el: "el-GR", en: "en-US", fr: "fr-FR", de: "de-DE", it: "it-IT", es: "es-ES" };
/** Corali TV versionCode that runs SET_LANGUAGE for Ελληνικά / English (1.29). */
export const LANGUAGE_APP = 30;
/** Corali TV versionCode that also runs Français / Deutsch / Italiano / Español (1.31). */
export const LANGUAGE_APP_ALL = 32;
/** The TV language after a check-out and in an empty room (owner 15/12/2026: «στο check out θα γυρίζει στα Αγγλικά»). */
export const HOTEL_TV_LANGUAGE = "en";
export const languageOfValue = (v) => TV_LANGUAGES.find((l) => LANGUAGE_VALUES[l] === Number(v)) ?? null;
/** True when a TV app of this versionCode can switch to this language. */
export function appRunsLanguage(appVersion, lang) {
  const v = Number(appVersion);
  if (appVersion === null || appVersion === undefined || !Number.isFinite(v) || !own(LANGUAGE_VALUES, String(lang))) return false;
  return v >= (lang === "el" || lang === "en" ? LANGUAGE_APP : LANGUAGE_APP_ALL);
}
/**
 * The language to send a TV whose «language» is verified (so ≥ 1.29: Ελληνικά / English always run): Français, Deutsch,
 * Italiano, Español only on ≥ 1.31 — an older or unknown app version gets English instead.
 */
export const languageForApp = (lang, appVersion) => (lang === "el" || lang === "en" || appRunsLanguage(appVersion, lang) ? lang : "en");

// ISO 3166 alpha-2 → language, for the countries where that language is the main one.
const COUNTRY_LANGUAGE = {
  el: ["GR", "CY"],
  es: ["ES", "MX", "AR", "CO", "CL", "PE", "VE", "EC", "GT", "CU", "BO", "DO", "HN", "PY", "SV", "NI", "CR", "PA", "UY", "PR", "GQ", "AD"],
  fr: ["FR", "MC", "LU", "SN", "CI", "CM", "ML", "BF", "NE", "TD", "GN", "BJ", "TG", "CG", "CD", "GA", "MG", "HT", "RE", "GP", "MQ", "GF", "YT", "PF", "NC", "PM", "WF", "BL", "MF"],
  de: ["DE", "AT", "LI", "CH"],
  it: ["IT", "SM", "VA"],
};
// the usual ISO 3166 alpha-3 codes of those countries (a booking from another system may carry these)
const COUNTRY_ALPHA3 = {
  GRC: "el", CYP: "el", ESP: "es", MEX: "es", ARG: "es", COL: "es", CHL: "es", PER: "es", VEN: "es", ECU: "es", GTM: "es", CUB: "es", BOL: "es", DOM: "es",
  HND: "es", PRY: "es", SLV: "es", NIC: "es", CRI: "es", PAN: "es", URY: "es", PRI: "es", GNQ: "es", AND: "es", FRA: "fr", MCO: "fr", LUX: "fr", SEN: "fr",
  CIV: "fr", CMR: "fr", MLI: "fr", BFA: "fr", NER: "fr", TCD: "fr", GIN: "fr", BEN: "fr", TGO: "fr", COG: "fr", COD: "fr", GAB: "fr", MDG: "fr", HTI: "fr",
  REU: "fr", GLP: "fr", MTQ: "fr", GUF: "fr", MYT: "fr", PYF: "fr", NCL: "fr", DEU: "de", AUT: "de", LIE: "de",
  CHE: "de", ITA: "it", SMR: "it", VAT: "it",
};
const COUNTRY_NAME_LANGUAGE = {
  greece: "el", "ελλάδα": "el", "ελλαδα": "el", "ελλάς": "el", hellas: "el", cyprus: "el", "κύπρος": "el", "κυπρος": "el",
  spain: "es", "españa": "es", espana: "es", mexico: "es", "méxico": "es", argentina: "es", colombia: "es", chile: "es", peru: "es", "perú": "es",
  venezuela: "es", ecuador: "es", uruguay: "es", paraguay: "es", bolivia: "es", cuba: "es", guatemala: "es", honduras: "es", nicaragua: "es",
  panama: "es", "panamá": "es", "costa rica": "es", "el salvador": "es", "dominican republic": "es", "puerto rico": "es", "ισπανία": "es", "μεξικό": "es",
  france: "fr", monaco: "fr", luxembourg: "fr", "γαλλία": "fr", germany: "de", deutschland: "de", austria: "de", "österreich": "de", switzerland: "de",
  liechtenstein: "de", "γερμανία": "de", "αυστρία": "de", "ελβετία": "de", italy: "it", italia: "it", "san marino": "it", "ιταλία": "it",
};
/** A country value that means Greece (ISO code or name, Greek or English). */
export function isGreekCountry(country) {
  const c = String(country ?? "").trim().toLowerCase();
  return c === "gr" || c === "grc" || c === "greece" || c === "ελλάδα" || c === "ελλαδα" || c === "ελλάς" || c === "hellas";
}
/**
 * The Android language a TV reports (BCP-47), as the PMS keeps it: without regional preferences («-u-fw-mon») or
 * private parts; null for anything else or «und» (no language).
 */
export function cleanLocale(raw) {
  const t = String(raw ?? "").replace(/-[uxUX]-.*$/, "");
  return /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,3}$/.test(t) && !/^und\b/i.test(t) ? t : null;
}
/** True when the booking names a country at all. */
export const countryKnown = (country) => String(country ?? "").trim() !== "";
/**
 * The language of a country (owner 15/12/2026: a guest from Spain or Mexico gets Spanish): one of the 6, English for
 * every other country. GR/CY → Ελληνικά; Spanish-, French-, German-, Italian-speaking countries → that language.
 */
export function countryTvLanguage(country) {
  const raw = String(country ?? "").trim();
  if (raw === "") return "en";
  const code = raw.toUpperCase();
  if (own(COUNTRY_ALPHA3, code)) return COUNTRY_ALPHA3[code];
  for (const [lang, codes] of Object.entries(COUNTRY_LANGUAGE)) if (codes.includes(code)) return lang;
  const name = raw.toLowerCase();
  return own(COUNTRY_NAME_LANGUAGE, name) ? COUNTRY_NAME_LANGUAGE[name] : "en";
}
/**
 * The TV language for a guest (owner 15/12/2026): the language of the country in the booking; without a country, the
 * booking's language when it is one of the 6; otherwise English.
 */
export function guestTvLanguage(guestLanguage, guestCountry = null) {
  if (countryKnown(guestCountry)) return countryTvLanguage(guestCountry);
  const l = String(guestLanguage ?? "").trim().toLowerCase().slice(0, 2);
  return TV_LANGUAGES.includes(l) ? l : "en";
}
/**
 * The automatic language for the room's newest stay event (pure). stay: the checked-in booking (or null); lastOut: the
 * newest checked-out booking (or null); done: keys already acted on. Check-in → the guest's language; check-out →
 * English (HOTEL_TV_LANGUAGE). Once per event (key), so a staff change during the stay is never undone.
 */
export function autoLanguageDecision(stay, lastOut, done = new Set()) {
  const pick = stay ? { key: `in:${stay.id}`, lang: guestTvLanguage(stay.guestLanguage, stay.guestCountry) } : lastOut ? { key: `out:${lastOut.id}`, lang: HOTEL_TV_LANGUAGE } : null;
  return pick && !done.has(pick.key) ? pick : null;
}
/**
 * Corali TV 1.30 (security review 14/12/2026): on a TV with a room the staff set-up screen (Back held 3 s) no longer
 * opens for anyone — only inside a set-up window the PMS opens for that TV (value = minutes, 1–15), or during an
 * outage of its server the TV observed itself (recovery: a new code only). Owner only, password + 2FA, a written reason,
 * audited; a guest in the room must be confirmed. Only a TV app ≥ 1.30 (versionCode 31) gets it (older apps do not
 * know it). EXECUTED only when the app reports the window it opened («SETUP_WINDOW:<minutes>»).
 */
export const SETUP_COMMANDS = ["SETUP_WINDOW"];
export const SETUP_WINDOW_APP = 31;
export const SETUP_WINDOW_MINUTES = 10;
export const SETUP_WINDOW_MAX_MINUTES = 15;
/**
 * 4th independent review of 1.30 (14/12/2026, MED 2): the PMS card offers «Άνοιγμα / Κλείσιμο ρύθμισης TV» exactly when
 * the route accepts them — the screen's tv_screens.app_version ≥ SETUP_WINDOW_APP — also for a TV paired the legacy way
 * (no v207 identity, so no tv2 device row).
 */
export function setupWindowOffered(appVersion) {
  return appVersion !== null && appVersion !== undefined && Number(appVersion) >= SETUP_WINDOW_APP;
}
/** Minutes for a set-up window: an integer 1–15 (default 10); anything else → null. */
export function setupWindowMinutes(raw = SETUP_WINDOW_MINUTES) {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= SETUP_WINDOW_MAX_MINUTES ? n : null;
}
/**
 * 3rd independent review of 1.30 (14/12/2026): the SETUP_WINDOW value on the wire (an INTEGER column, read by the TV as
 * a long — only Corali TV 1.30 parses it, see TvGuard.setupWindowMinutes / setupWindowError):
 * • 0 = close the window now (finding 1b: «Κλείσιμο ρύθμισης TV», and automatically at check-in);
 * • 1–15 = a set-up window of that many minutes;
 * • 101–115 = a MAINTENANCE window (100 + minutes) sent knowingly to an OCCUPIED room — on the TV only a new code (bound host), basic info, ADB check, wake setting (5th review LOW 2)
 *   (finding 1c). Backward-safe: an earlier 1.30 build refuses any value above 15 (BAD_VALUE) instead of
 *   opening a full window.
 */
export const SETUP_WINDOW_CLOSE = 0;
export const SETUP_WINDOW_MAINTENANCE_OFFSET = 100;
/** A check-in closes a window opened (a SETUP_WINDOW > 0 queued) within this long — longer than any window lasts. */
export const SETUP_WINDOW_CLOSE_LOOKBACK_MS = 20 * 60_000;
/** The wire value of a window of `minutes` (1–15), maintenance or not; null for invalid minutes. */
export function setupWindowValue(minutes, { maintenance = false } = {}) {
  const m = setupWindowMinutes(minutes);
  return m === null ? null : maintenance ? SETUP_WINDOW_MAINTENANCE_OFFSET + m : m;
}
/** What a wire value means: { close: true } | { close: false, minutes, maintenance } | null (not a valid value). */
export function parseSetupWindowValue(v) {
  if (typeof v !== "number" || !Number.isInteger(v)) return null;
  if (v === SETUP_WINDOW_CLOSE) return { close: true };
  if (v >= 1 && v <= SETUP_WINDOW_MAX_MINUTES) return { close: false, minutes: v, maintenance: false };
  const m = v - SETUP_WINDOW_MAINTENANCE_OFFSET;
  if (m >= 1 && m <= SETUP_WINDOW_MAX_MINUTES) return { close: false, minutes: m, maintenance: true };
  return null;
}
export const ALL_COMMANDS = [...SCREEN_COMMANDS, ...VOLUME_COMMANDS, ...FACTORY_COMMANDS, ...DIAG_COMMANDS, ...UPDATE_COMMANDS, ...LANGUAGE_COMMANDS, ...SETUP_COMMANDS];
/** A volume read back within this many percentage points of the target counts as applied (Android volume steps). */
export const VOLUME_TOLERANCE = 7;
export const COMMAND_STATUSES = ["PENDING", "DELIVERED", "EXECUTED", "FAILED", "TIMEOUT", "UNVERIFIED", "CANCELLED"];
export const FINAL_STATUSES = ["EXECUTED", "FAILED", "TIMEOUT", "UNVERIFIED", "CANCELLED"];
/** Not delivered within this time (TV asleep / offline): TIMEOUT — never executed later by surprise. */
export const COMMAND_TTL_MS = 5 * 60_000;
/** Delivered but no report from the app within this time: UNVERIFIED. */
export const ACK_TIMEOUT_MS = 2 * 60_000;
/** The app checks every 20 s: no check for this long means it is not reachable now. */
export const AGENT_ONLINE_MS = 60_000;

/** How each room's TV is powered on / off. Only the first three exist today; the others are placeholders. */
export const POWER_METHODS = ["manual", "shelly", "android_agent", "ir_controller", "network_wake", "hdmi_cec"];
export const AVAILABLE_POWER_METHODS = ["manual", "shelly", "android_agent"];
export const validPowerMethod = (m) => AVAILABLE_POWER_METHODS.includes(String(m));

/**
 * Status after time passes, for a stored command: PENDING past its expiry → TIMEOUT; DELIVERED without a report for
 * ACK_TIMEOUT_MS → UNVERIFIED. Final states never change.
 */
export function expiredStatus(cmd, now) {
  if (FINAL_STATUSES.includes(cmd.status)) return cmd.status;
  if (cmd.status === "PENDING" && now >= Number(cmd.expires_at)) return "TIMEOUT";
  const ack = cmd.command === "APP_UPDATE" ? APP_UPDATE_ACK_MS : ACK_TIMEOUT_MS;
  if (cmd.status === "DELIVERED" && cmd.delivered_at !== null && cmd.delivered_at !== undefined && now - Number(cmd.delivered_at) >= ack) return "UNVERIFIED";
  return cmd.status;
}

/**
 * The app's report for a delivered command. Only a DELIVERED command can be closed, once (a repeated report changes
 * nothing). EXECUTED needs the measured screen state to match the command.
 */
export function reportStatus(cmd, report) {
  if (cmd.status !== "DELIVERED") return null;
  const interactive = report && typeof report.interactive === "boolean" ? report.interactive : null;
  if (report?.status !== "EXECUTED") return "FAILED";
  if (VOLUME_COMMANDS.includes(cmd.command)) return volumeStatus(cmd, report);
  // Factory Menu: EXECUTED only when the app saw it come to the front (the welcome screen left the foreground).
  if (cmd.command === "NETWORK_DIAGNOSTICS") return typeof report?.detail === "string" && report.detail.length > 0 ? "EXECUTED" : "UNVERIFIED";
  if (cmd.command === "OPEN_FACTORY_MENU") return report?.opened === true ? "EXECUTED" : report?.opened === false ? "FAILED" : "UNVERIFIED";
  if (MENU_LOCK_COMMANDS.includes(cmd.command)) return menuLockVerdict(cmd.command, report).status;
  if (cmd.command === "SET_LANGUAGE") {
    const want = languageOfValue(cmd.value);
    return want && typeof report?.locale === "string" && report.locale.toLowerCase().startsWith(want) ? "EXECUTED" : "FAILED";
  }
  if (cmd.command === "SETUP_WINDOW") return report?.detail === `SETUP_WINDOW:${Number(cmd.value)}` ? "EXECUTED" : "UNVERIFIED";
  if (cmd.command === "APP_UPDATE") return Number.isInteger(report?.version) && report.version >= Number(cmd.value ?? Infinity) ? "EXECUTED" : "FAILED";
  if (interactive === null) return "UNVERIFIED";
  // v167: «off» as a black screen (Corali TV 1.16): the TV stays on, the app reports the black screen in front.
  if (cmd.command === "SCREEN_OFF") return report?.blank === true ? "EXECUTED" : interactive ? "FAILED" : "EXECUTED";
  return interactive ? "EXECUTED" : "FAILED"; // SCREEN_ON, SHOW_WELCOME
}

/** What the PMS may say about the room's TV, from the agent's last check: never "on" without a recent report. */
export function agentState(seenAt, interactive, now) {
  if (seenAt === null || seenAt === undefined) return "unknown";
  if (now - Number(seenAt) > AGENT_ONLINE_MS) return "offline";
  if (interactive === null || interactive === undefined) return "online";
  return Number(interactive) === 1 ? "screen_on" : "screen_off";
}

/** Automatic command when the arrival / check-out decision changes (null: nothing to send). */
export function autoCommand(previous, want, settings) {
  const next = want ? "on" : "off";
  if (previous === next) return { state: next, command: null };
  // The first decision after the method is chosen only records the state.
  if (previous === null || previous === undefined || previous === "") return { state: next, command: null };
  if (want && settings.autoOn) return { state: next, command: "SCREEN_ON" };
  if (!want && settings.autoOff) return { state: next, command: "SCREEN_OFF" };
  return { state: next, command: null };
}

/**
 * Owner 19/12/2026 («Στο check-in θα ανοίγει με τον ανιχνευτή κίνησης, και μόνο στο check-in, όχι κάθε φορά που υπάρχει
 * κίνηση»): should an app-run («android_agent») room's TV be on for the stay? Only after the CHECK-IN (no longer from the
 * switch-on time of the arrival day): with the room's presence sensor, once it has seen someone after the check-in; without
 * a sensor (or one that has not answered for SENSOR_SILENT_MS since the check-in), at the check-in itself. The automation
 * sends ONE «on» when this becomes true (autoScreenCommand: state off → on); later motion changes nothing — the guest
 * decides with the remote until the check-out.
 * stays: [{status, checked_in_at}] of the room; sensor: null (none) or { motionAt, checkedAt } (ms, null = never).
 */
export const SENSOR_SILENT_MS = 10 * 60_000;
export const ROOM_NOT_READY_CAP_MS = 2 * 3600_000;
export const STAFF_LEAVE_MS = 15 * 60_000;
export const STAFF_MIN_MS = 5 * 60_000;
export function agentStayWant(stays, sensor, now, room) {
  // Owner 19/12/2026 («αν γίνει check-in πριν ετοιμαστεί το δωμάτιο, η TV ανάβει μόλις μπει η καμαριέρα»): while the room
  // is still being prepared (housekeeping not approved: room-ready-core ROOM_READY_SQL) nobody in it is the guest — the
  // TV waits; once it is ready only motion AFTER it became ready counts (room: { ready, readySince }; omitted = ready).
  // Review 19/12/2026: a room left «not ready» (a hotel that never approves, a task left at «cleaned») never keeps the
  // guest's TV off for good — ROOM_NOT_READY_CAP_MS after the check-in it counts as ready from then. When the room became
  // ready AFTER the check-in, staff were just in it (the approval is tapped in the room): their motion does not count —
  // the sensor must first see the room empty (and STAFF_MIN_MS have passed), or STAFF_LEAVE_MS since it became ready.
  return (stays ?? []).some((s) => {
    if (s.status !== "checked_in") return false;
    const checkin = Number(s.checked_in_at ?? 0) || 0;
    let readySince = room && room.readySince != null ? Number(room.readySince) || 0 : 0;
    if (room && room.ready === false) {
      if (now - checkin < ROOM_NOT_READY_CAP_MS) return false;
      readySince = Math.max(readySince, checkin + ROOM_NOT_READY_CAP_MS);
    }
    if (!sensor) return true;
    const since = Math.max(checkin, readySince);
    const motion = sensor.motionAt == null ? null : Number(sensor.motionAt);
    if (motion != null && motion >= since) {
      if (!(readySince > checkin)) return true;
      const empty = sensor.emptyAt == null ? null : Number(sensor.emptyAt);
      // (re-review: a PIR sensor reads «nobody» after ~1 min of standing still — one empty reading alone is not enough
      // within STAFF_MIN_MS of the approval)
      if ((empty != null && empty > since && motion > empty && motion >= since + STAFF_MIN_MS) || motion >= since + STAFF_LEAVE_MS) return true;
    }
    // a sensor that has not answered since then for SENSOR_SILENT_MS: never leave the guest's TV off for it
    return !(sensor.checkedAt != null && Number(sensor.checkedAt) >= since) && now - since >= SENSOR_SILENT_MS;
  });
}

/**
 * Review 19/12/2026: the «on» of a stay is latched to that stay. screen_auto_state holds "on:<booking ids>" while a guest's
 * TV is on (plain "on" from before v207.5 is read as a latch of the current stay unless a clearing is pending). While that
 * booking is still checked in the target stays "on" whatever the sensor says later; once it is gone (check-out, also one
 * the TV never saw because it was offline) the old «on» no longer counts: the room is treated as "off" so the clearing is
 * woken for and the new guest gets their own «on».
 * stays: [{id, status, checked_in_at}] checked in now; returns { prev, target, state } — prev/target for autoScreenCommand,
 * state the value to store.
 */
export function agentScreenTarget(prevState, stays, sensor, now, clearing, room) {
  const raw = prevState === null || prevState === undefined ? "" : String(prevState);
  const list = stays ?? [];
  const onIds = raw.startsWith("on:") ? raw.slice(3).split(",").filter(Boolean) : null;
  const latched = list.length > 0 && (onIds !== null ? list.some((x) => onIds.includes(String(x.id))) : raw === "on" && !clearing);
  const prev = raw.startsWith("on") && list.length > 0 && !latched ? "off" : raw.startsWith("on") ? "on" : raw;
  const target = list.length > 0 && (latched || agentStayWant(list, sensor, now, room)) ? "on" : clearing ? "clean" : "off";
  let state = target;
  if (target === "on") {
    // every guest checked in now (two bookings sharing a room: the one who stays keeps the latch)
    const ids = list.map((x) => Number(x.id)).filter(Number.isFinite).sort((a, b) => a - b);
    state = ids.length ? `on:${ids.join(",")}` : "on";
  }
  return { prev, target, state };
}

/**
 * The automatic screen command of an app-run room (owner 19/12/2026: «όταν ο πελάτης έχει κάνει checkout και η τηλεόραση
 * είναι κλειστή, πρέπει να ανοίγει να γίνεται ο καθαρισμός … και να ξανακλείνει»). target: "clean" while the TV has a
 * check-out clearing to run (agentClearingPending), else "on" (agentStayWant) / "off". States are stored in
 * tv_screens.screen_auto_state.
 *  - "clean": the screen must be ON for the clearing — SCREEN_ON on the change off → clean, and whenever the TV reports
 *    it off (also when the guest had switched it off before leaving), at most once per onRecently window;
 *  - "on": SCREEN_ON once, on the change off → on (the check-in); after "clean" only if the TV does not report its screen on;
 *  - "off": SCREEN_OFF once, on leaving "clean" (always: the clearing has ended) or "on" (if autoOff).
 * The first decision after the method is chosen only records the state (as autoCommand).
 * interactive: the TV's last report (true / false / null unknown); onRecently: a SCREEN_ON was queued in the last minutes.
 */
export function autoScreenCommand(previous, target, settings, interactive, onRecently) {
  const prev = previous === null || previous === undefined ? "" : String(previous);
  if (prev === "") return { state: target, command: null };
  if (target === "clean") {
    // the change off → clean always wakes (the TV may not have reported yet); afterwards, a TV that reports
    // its screen off is woken again, at most once per onRecently window
    if (prev === "off") return { state: target, command: "SCREEN_ON" };
    return { state: target, command: interactive === false && !onRecently ? "SCREEN_ON" : null };
  }
  if (prev === target) return { state: target, command: null };
  if (target === "on") {
    if (prev === "off") return { state: target, command: settings.autoOn ? "SCREEN_ON" : null };
    // clean → on (the next guest checked in during a clearing): the TV may have been switched off meanwhile
    return { state: target, command: settings.autoOn && interactive !== true ? "SCREEN_ON" : null };
  }
  // «… και να ξανακλείνει»: after a clearing the screen goes off again whatever autoOff says (the automation woke it)
  if (prev === "clean") return { state: target, command: "SCREEN_OFF" };
  return { state: target, command: settings.autoOff ? "SCREEN_OFF" : null };
}

/**
 * A sound command is EXECUTED only when the volume / mute state read back from the TV after the change matches:
 * SET_VOLUME within VOLUME_TOLERANCE of the target (capped by an enforced maximum), MUTE / UNMUTE by the mute flag,
 * VOLUME_UP / DOWN when a volume was read back. A TV with fixed volume (e.g. sound through HDMI ARC) fails.
 */
export function volumeStatus(cmd, report) {
  const volume = Number.isInteger(report?.volume) ? report.volume : null;
  const muted = typeof report?.muted === "boolean" ? report.muted : null;
  if (report?.fixed === true) return "FAILED";
  if (cmd.command === "MUTE") return muted === null ? "UNVERIFIED" : muted ? "EXECUTED" : "FAILED";
  if (cmd.command === "UNMUTE") return muted === null ? "UNVERIFIED" : muted ? "FAILED" : "EXECUTED";
  if (volume === null) return "UNVERIFIED";
  if (cmd.command === "SET_VOLUME") {
    const target = cmd.cap !== null && cmd.cap !== undefined ? Math.min(Number(cmd.value), Number(cmd.cap)) : Number(cmd.value);
    return Math.abs(volume - target) <= VOLUME_TOLERANCE ? "EXECUTED" : "FAILED";
  }
  return "EXECUTED"; // VOLUME_UP / VOLUME_DOWN: the new level is reported and shown
}

/**
 * The room's sound policy: power-on volume and maximum volume in %, null = not set. The maximum is enforced only by
 * the Corali TV app (software, best effort: the remote can still raise it for a moment) — never a factory lock.
 * Owner 13/12/2026 («ελάχιστη και μέγιστη ένταση»): also a minimum volume; always min ≤ default ≤ max (a minimum above
 * the maximum is lowered to it, a default outside the range is moved into it). enforceMax is ONE switch for both
 * limits («Να ισχύουν τα όρια»), and it needs a maximum: a minimum alone is never enforced (the API refuses a minimum
 * without a maximum — lib/tv-sound-input.ts). With it the PMS keeps every volume command it sends inside [min, max]
 * (limitVolumeCommand); the TV app (≤ 1.29) enforces only the maximum.
 */
export function normalizeSoundPolicy(raw) {
  const x = raw && typeof raw === "object" ? raw : {};
  const pct = (v) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Math.min(100, Math.max(0, Math.round(Number(v)))));
  const maxVolume = pct(x.maxVolume);
  let minVolume = pct(x.minVolume);
  if (minVolume !== null && maxVolume !== null && minVolume > maxVolume) minVolume = maxVolume;
  let defaultVolume = pct(x.defaultVolume);
  if (defaultVolume !== null && maxVolume !== null && defaultVolume > maxVolume) defaultVolume = maxVolume;
  if (defaultVolume !== null && minVolume !== null && defaultVolume < minVolume) defaultVolume = minVolume;
  return { defaultVolume, minVolume, maxVolume, enforceMax: (x.enforceMax === true || x.enforceMax === 1) && maxVolume !== null };
}

/** A tv_sound_policies row (any columns: a row read with to_jsonb from a database without min_volume works too). */
export function soundPolicyFromRow(r) {
  if (!r || typeof r !== "object") return null;
  return normalizeSoundPolicy({ defaultVolume: r.default_volume, minVolume: r.min_volume, maxVolume: r.max_volume, enforceMax: Number(r.enforce_max) === 1 });
}

/** The size of one Android volume step in % as a guess (15 steps ≈ 6.7 %), when the TV model's profile gives none (limits.volume.step). */
export const VOLUME_STEP_GUESS = 7;

/**
 * Owner 13/12/2026: every volume command the PMS sends stays inside the room's limits [min, max] when its policy
 * enforces them (enforceMax — one switch for both limits). SET_VOLUME is clamped. With the current volume known
 * (`current`: the volume the TV last reported):
 *  - VOLUME_DOWN with a minimum: at / below it → not sent (AT_MIN); otherwise SET_VOLUME(max(min, cur − step)), so a
 *    step of any size can never cross the minimum (the TV app ≤ 1.29 does not know the minimum itself);
 *  - VOLUME_UP: at / above the maximum → not sent (AT_MAX); less than one step below it → SET_VOLUME(max).
 * `step` is the TV's volume step in % (the profile's limits.volume.step, else VOLUME_STEP_GUESS). Unknown volume:
 * the TV's own step (only SET_VOLUME can be clamped then). MUTE / UNMUTE pass unchanged.
 * Returns { command, value } to queue, or { skip } with the reason.
 */
export function limitVolumeCommand(policy, command, value, current, step = VOLUME_STEP_GUESS) {
  const p = policy ? normalizeSoundPolicy(policy) : null;
  if (!p || !p.enforceMax) return { command, value };
  const lo = p.minVolume ?? 0, hi = p.maxVolume ?? 100;
  const cur = Number.isInteger(current) ? current : null;
  const st = Number.isFinite(Number(step)) && Number(step) >= 1 ? Math.round(Number(step)) : VOLUME_STEP_GUESS;
  if (command === "SET_VOLUME") return { command, value: value === null || value === undefined ? value : Math.min(hi, Math.max(lo, Math.round(Number(value)))) };
  if (command === "VOLUME_DOWN" && cur !== null && p.minVolume !== null) {
    if (cur <= lo) return { skip: "AT_MIN" };
    return { command: "SET_VOLUME", value: Math.min(hi, Math.max(lo, cur - st)) };
  }
  if (command === "VOLUME_UP" && cur !== null) {
    if (cur >= hi) return { skip: "AT_MAX" };
    if (cur + st > hi) return { command: "SET_VOLUME", value: hi };
  }
  return { command, value };
}

/**
 * The two SET_VOLUME steps of an automatic self-check («change, then back»), inside the room's enforced limits:
 * [changed, back]. «back» is the volume the TV is left at: its volume before the check (v0) moved into the limits —
 * v0 itself when it is inside them, else the nearest limit (a TV found above the maximum ends AT the maximum).
 * The change is taken from that «back» volume (back − 10 from 15 %, else back + 10, each kept inside the limits; the
 * direction with the larger change inside narrow limits). Without limits exactly the old steps. null only when the
 * limits leave no change at all (min = max).
 */
export function selfCheckVolumes(v0, policy) {
  const p = policy ? normalizeSoundPolicy(policy) : null;
  const lo = p?.enforceMax ? p.minVolume ?? 0 : 0, hi = p?.enforceMax ? p.maxVolume ?? 100 : 100;
  const clamp = (v) => Math.min(hi, Math.max(lo, v));
  const back = clamp(v0);
  const [a, b] = (back >= 15 ? [back - 10, back + 10] : [back + 10, back - 10]).map(clamp);
  const v1 = Math.abs(b - back) > Math.abs(a - back) ? b : a;
  return v1 === back ? null : [v1, back];
}

/** Factory / hotel capabilities as reported by the app: each one separately, never assumed. */
export const CAPABILITY_LABELS = ["volume", "mute", "fixedVolume", "factoryApp", "factoryHotelMode", "factoryMaxVolume", "factoryPowerVolume", "factoryMenuLock"];
export function parseCapabilities(raw) {
  const out = {};
  if (!raw || typeof raw !== "object") return out;
  for (const k of CAPABILITY_LABELS) if (k in raw) out[k] = raw[k] === null ? null : String(raw[k]).slice(0, 40);
  return out;
}

/** The hotel's sound preset (PMS → Corali TV → Ήχος): what «Επαναφορά προεπιλογών» applies. Pilot room 112: 8% / 30%. */
export function normalizeSoundPreset(raw) {
  const p = normalizeSoundPolicy(raw && typeof raw === "object" ? raw : { defaultVolume: 8, maxVolume: 30, enforceMax: true });
  // owner 13/12/2026: the minimum (null = none) stays at or below the preset's default and maximum
  const maxVolume = p.maxVolume ?? 30, defaultVolume = Math.min(p.defaultVolume ?? 8, maxVolume);
  const minVolume = p.minVolume === null ? null : Math.min(p.minVolume, defaultVolume);
  return { defaultVolume, minVolume, maxVolume, enforceMax: raw && typeof raw === "object" && "enforceMax" in raw ? p.enforceMax : true };
}

export const RESET_PRESETS = ["hotel_default", "no_max_enforcement", "hotel_mode"];

/**
 * v160 resets (software policies only — never a factory reset, never vendor settings, never the room token, Wi-Fi,
 * power method or welcome screen). Returns the policy to save (null: leave it) and the sound commands to queue, in order.
 *  hotel_default:      policy = hotel preset, then UNMUTE
 *  no_max_enforcement: the room's policy with enforceMax=false (power-on volume kept)
 *  hotel_mode:         policy = hotel preset, then UNMUTE + SET_VOLUME(power-on volume)
 *  restore_sound:      no policy change; UNMUTE + SET_VOLUME(room's power-on volume, else the preset's)
 */
export function resetPlan(action, current, preset) {
  const cur = current ? normalizeSoundPolicy(current) : null;
  const p = normalizeSoundPreset(preset);
  if (action === "hotel_default") return { policy: p, commands: [{ command: "UNMUTE", value: null }] };
  if (action === "no_max_enforcement") return { policy: { defaultVolume: cur?.defaultVolume ?? null, minVolume: cur?.minVolume ?? null, maxVolume: cur?.maxVolume ?? null, enforceMax: false }, commands: [] };
  if (action === "hotel_mode") return { policy: p, commands: [{ command: "UNMUTE", value: null }, { command: "SET_VOLUME", value: p.defaultVolume }] };
  if (action === "restore_sound") return { policy: null, commands: [{ command: "UNMUTE", value: null }, { command: "SET_VOLUME", value: cur?.defaultVolume ?? p.defaultVolume }] };
  throw new Error("UNKNOWN_RESET");
}

/** Per-room result shown after a reset: the command chain's state, never «success» without the TV's report. */
export function resetRoomStatus({ appVersion, online, commands, policyRev, appliedRev, needsPolicyAck }) {
  if (appVersion === null || appVersion === undefined || appVersion < 10) return "APP_TOO_OLD";
  const st = commands.map((c) => c.status);
  if (st.includes("FAILED")) return "FAILED";
  if (st.includes("CANCELLED")) return "SUPERSEDED"; // a newer command / reset for the room replaced it
  if (st.includes("TIMEOUT")) return "OFFLINE";
  if (st.includes("UNVERIFIED")) return "UNVERIFIED";
  if (st.some((s) => s === "PENDING")) return online ? "PENDING" : "OFFLINE";
  if (st.some((s) => s === "DELIVERED")) return "DELIVERED";
  if (needsPolicyAck && policyRev !== null && policyRev !== undefined) {
    if (appliedRev === null || appliedRev === undefined) return appVersion < 11 ? "UNVERIFIED" : online ? "PENDING" : "OFFLINE";
    if (Number(appliedRev) < Number(policyRev)) return online ? "PENDING" : "OFFLINE";
  }
  return "EXECUTED";
}

// v163: the TV's «Lock Menu Key» as it really is on the TV. The factory app locks by DISABLING the Settings app
// (com.android.tv.settings, state 2) and the Google TV side panel (launcherx …dashboard.DashboardActivity and
// …DashboardHandler, state 2); the global setting hotel_menu_key_lock alone is not proof. The Corali TV app (≥ 1.14)
// reads the three enabled states with PackageManager (no ADB, no permission) and sends them as "s<n>a<n>h<n>"
// (n = Android COMPONENT_ENABLED_STATE 0..4, or x when it could not be read).
export const MENU_LOCK_STATES = ["LOCKED", "UNLOCKED", "PARTIAL", "UNKNOWN"];
// 1.16 adds "g<n>e<n>": Settings.Global hotel_menu_key_lock and hotel_enable (Hotel Status), 0..9 or x.
// 1.18 adds "p<n>" after h: the Play Store's enabled state (disabled with the lock: no app installs by guests).
/**
 * The «menuLock» a TV reports with a MENU_LOCK / MENU_UNLOCK result — exactly what parseMenuLockRaw reads. Physical
 * test 2/12/2026 (Xiaomi 113, 1.26): the report «s1a0h0p1g0e0uU» was refused (HTTP 400) because the command route
 * still had the 1.18 pattern without the 1.26 «u» (every Android user); the TV had unlocked, the PMS showed UNVERIFIED.
 */
export const MENU_LOCK_REPORT_RE = /^s[0-4x]a[0-4x]h[0-4x](?:p[0-4x])?(?:g[0-9x]e[0-9x])?(?:u[LUM?])?$/;
export function parseMenuLockRaw(raw) {
  const m = /^s([0-4x])a([0-4x])h([0-4x])(?:p([0-4x]))?(?:g([0-9x])e([0-9x]))?(?:u([LUM?]))?$/.exec(String(raw ?? ""));
  if (!m) return null;
  const n = (v) => (v === undefined || v === "x" ? null : Number(v));
  // 1.26: «u» = every Android user of the TV (L all locked · U all unlocked · M mixed · ? unreadable); absent before 1.26
  return { settings: n(m[1]), dashboardActivity: n(m[2]), dashboardHandler: n(m[3]), playStore: n(m[4]), menuKeyLock: n(m[5]), hotelEnable: n(m[6]), users: m[7] ?? null };
}
/**
 * v168 (Corali TV 1.18): LOCKED = the TV's Settings app is disabled (by the PMS lock, user state 3, or by the factory
 * lock, 2) — Wi-Fi, apps, reset and every page of Settings closed. UNLOCKED = Settings enabled / default and the side
 * panel too. PARTIAL = Settings enabled but the side panel disabled (left over from a factory lock).
 */
// 1.18: with the Play Store reported, LOCKED needs it disabled too (PARTIAL: Settings locked, apps still installable).
export function menuLockState(raw) {
  const p = parseMenuLockRaw(raw);
  if (!p || p.settings === null) return "UNKNOWN";
  const off = (v) => v === 2 || v === 3 || v === 4;
  // 1.26: LOCKED / UNLOCKED only when EVERY Android user agrees; another user left open (Xiaomi 113: user 10) = PARTIAL
  if (p.users === "?") return "UNKNOWN";
  if (p.users === "M") return "PARTIAL";
  if (off(p.settings)) return (p.playStore === null || off(p.playStore)) && p.users !== "U" ? "LOCKED" : "PARTIAL";
  if (p.users === "L") return "PARTIAL";
  if (p.settings !== 0 && p.settings !== 1) return "UNKNOWN";
  return [p.dashboardActivity, p.dashboardHandler, p.playStore].some((v) => v !== null && off(v)) ? "PARTIAL" : "UNLOCKED";
}

/**
 * MENU_LOCK / MENU_UNLOCK result (Corali TV 1.18). EXECUTED only when the TV's report, read after the change, shows
 * the target state (LOCKED: Settings disabled; UNLOCKED: Settings and side panel enabled) and Hotel Status
 * (hotel_enable) still 0. A refusal keeps the TV's own error code (e.g. HOTEL_MODE_ON, SELF_ADB_PORT_CLOSED).
 */
export function menuLockVerdict(command, report) {
  const lock = command === "MENU_LOCK";
  const p = parseMenuLockRaw(report?.menuLock);
  if (report?.status !== "EXECUTED") return { status: "FAILED", error: String(report?.error || "REJECTED") };
  if (!p || p.hotelEnable === null) return { status: "UNVERIFIED", error: "NO_STATE" };
  if (p.hotelEnable !== 0) return { status: "FAILED", error: "HOTEL_MODE_ON" };
  const state = menuLockState(report.menuLock);
  if (state === (lock ? "LOCKED" : "UNLOCKED")) return { status: "EXECUTED", error: "" };
  return { status: "FAILED", error: state === "PARTIAL" ? "STATE_PARTIAL" : "STATE_NOT_CONFIRMED" };
}

// v164: power state of a room's TV as the PMS may show it. Never ON because the agent is connected or a wake lock is
// held: ON / STANDBY only from the screen state the app measured (PowerManager.isInteractive) in a recent check.
export const POWER_STATES = ["ON", "STANDBY", "WAKING", "UNKNOWN", "ERROR"];
export const POWER_OFF_MODES = ["device_admin", "sleep_key", "black_screen"];
/** A check is expected every 20 s; a silence longer than this is recorded as a gap (TV / network asleep). */
export const GAP_MS = 90_000;
/** Power events (gaps, screen on / off) are kept for the last 24 hours only. */
export const EVENT_KEEP_MS = 24 * 60 * 60_000;
export function powerState({ seenAt, interactive, now, waking = false, lastFailedAt = null }) {
  const fresh = seenAt !== null && seenAt !== undefined && now - Number(seenAt) <= AGENT_ONLINE_MS;
  if (waking) return { state: "WAKING", reachable: fresh };
  if (lastFailedAt !== null && lastFailedAt !== undefined && now - Number(lastFailedAt) < 10 * 60_000 && !fresh) return { state: "ERROR", reachable: false };
  if (seenAt === null || seenAt === undefined) return { state: "UNKNOWN", reachable: false };
  const i = interactive === null || interactive === undefined ? null : Number(interactive);
  if (fresh) return { state: i === 1 ? "ON" : i === 0 ? "STANDBY" : "UNKNOWN", reachable: true };
  // Not heard from: a TV last seen with the screen off is in standby (unreachable); otherwise unknown.
  return { state: i === 0 ? "STANDBY" : "UNKNOWN", reachable: false };
}
/** Standby diagnostics the app sends in its check (≥ 1.15): flags 1 / 0, or null when unknown. */
export function parseStandbyDiag(q) {
  const f = (k) => (q[k] === "1" ? true : q[k] === "0" ? false : null);
  return { networkStandby: f("ns"), cpuWakeLockHeld: f("cpu"), wifiLockHeld: f("wl"), lowPowerStandbyEnabled: f("lps"), lowPowerStandbyExempt: f("lpx"), deviceIdle: f("idl"), networkValidated: f("nv") };
}
/**
 * Verdict of one PMS standby test (OFF now, ON after N minutes). PASS only when the TV, after the wait, took the ON
 * command and reported the screen really on. FAIL_UNREACHABLE: the app never checked in to take it (TV / Wi-Fi asleep).
 */
export function standbyVerdict(test, off, on, now) {
  if (!off || off.status === "PENDING" || off.status === "DELIVERED") return "STARTING";
  if (off.status !== "EXECUTED") return "OFF_FAILED";
  if (!on) return "ERROR";
  if (on.status === "EXECUTED") return "PASS";
  if (on.status === "PENDING") return now < Number(on.not_before ?? 0) ? "WAITING" : "WAKE_DUE";
  if (on.status === "DELIVERED") return "WAKING";
  if (on.status === "TIMEOUT") return "FAIL_UNREACHABLE";
  if (on.status === "FAILED") return "FAIL_WAKE_REFUSED";
  if (on.status === "CANCELLED") return "CANCELLED";
  return "UNVERIFIED";
}

// ───────────── v207 / Corali TV 1.26 (owner approval 2/12/2026): Google TV profile security ─────────────
/** The TV's own lock watch runs every 60 s; older than this (s) it is not confirmed any more. */
export const LOCK_WATCH_STALE_S = 180;
/** 1.26: an unlock without another relock time: the TV itself locks again after this many minutes. */
export const UNLOCK_LOCAL_RELOCK_MIN = 60;
/** No check from the TV for this long: the protection cannot be confirmed (the TV keeps it locally). */
export const LOCK_WATCH_OFFLINE_MS = 5 * 60_000;
/** SECURITY DEGRADED is notified only after it has lasted this long (a restart / one ADB timeout is not an alarm). */
export const LOCK_DEGRADED_NOTIFY_MS = 3 * 60_000;
/**
 * The settings protection of a room's TV as the PMS may show it. PROTECTED only when every Android user is locked AND
 * the TV's own watch confirmed it recently; UNLOCKED when it was opened on purpose; NOT_MONITORED for an app without the
 * watch (< 1.26); otherwise SECURITY_DEGRADED with the reason — never «protected» without proof.
 */
export function lockSecurity({ appVersion, lockState, watchAge, watchError, watchSeenAt, now }) {
  if (!(Number(appVersion) >= 27) || watchSeenAt === null || watchSeenAt === undefined) return { state: "NOT_MONITORED", reason: "" };
  if (now - Number(watchSeenAt) > LOCK_WATCH_OFFLINE_MS) return { state: "SECURITY_DEGRADED", reason: "TV_OFFLINE" };
  if (watchError) return { state: "SECURITY_DEGRADED", reason: String(watchError) };
  if (lockState === "UNLOCKED") return { state: "UNLOCKED", reason: "" };
  if (watchAge === null || watchAge === undefined || Number(watchAge) < 0 || Number(watchAge) > LOCK_WATCH_STALE_S) return { state: "SECURITY_DEGRADED", reason: "WATCH_STALE" };
  if (lockState === "LOCKED") return { state: "PROTECTED", reason: "" };
  return { state: "SECURITY_DEGRADED", reason: lockState === "PARTIAL" ? "USER_UNLOCKED" : "STATE_UNKNOWN" };
}
