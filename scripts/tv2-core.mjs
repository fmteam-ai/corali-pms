// v207 (Corali TV 1.22, zero-touch) — pure rules, no database (docs/V207-TV-ZERO-TOUCH-DESIGN.md).
//
// • Identity: a P-256 key made once in the TV's Android Keystore (never leaves it). deviceId = base32(SHA-256(SPKI))
//   truncated; every request is a signature over a single-use server challenge bound to hotel, origin, device and
//   purpose (and, for register / report, to the hash of the body), so it cannot be replayed, re-targeted or edited.
// • Visual correlation: the fingerprint shown on a PENDING TV (only on the PMS's request) and in the PMS is derived from
//   the public key — staff confirm the physical TV, the server records it, only then may it be approved.
// • Capabilities — FAIL CLOSED: a capability acts automatically only with PASS evidence for the exact model AND firmware
//   (build fingerprint) AND mechanism, approved by a SECOND admin, with no later FAIL / REVOKED, AND reported by the TV
//   with its permission. A TV's own claim, a PASS for another firmware, or pilot documents never enable anything.
import { createHash, createPublicKey, verify, randomBytes } from "node:crypto";

export const PROTOCOL = "corali-tv2";
export const PURPOSES = ["register", "session", "report", "identify-ack", "upgrade"];
export const CHALLENGE_TTL_MS = 60_000;
export const CLOCK_SKEW_MS = 120_000;
export const SESSION_MS = 24 * 3_600_000;
export const PENDING_TTL_MS = 24 * 3_600_000;
export const IDENTIFY_MS = 60_000;
export const WINDOW_DEFAULT_MINUTES = 30;
export const WINDOW_MAX_MINUTES = 120;
export const WINDOW_MAX_DEVICES = 10;
export const MAX_PENDING_TOTAL = 20;
export const REGISTER_PER_IP_HOUR = 10;
export const MAX_BODY_BYTES = 16 * 1024;
export const SESSION_COOKIE = "corali_tv2";

/** Capabilities, whether a wrong automatic use could harm privacy / the device (critical), and known mechanisms. */
export const CAPABILITIES = {
  volume_control: { critical: false, mechanisms: ["audiomanager"] },
  settings_lock: { critical: true, mechanisms: ["menulock"] },
  standby: { critical: true, mechanisms: ["device_admin", "black_screen"] },
  wake: { critical: true, mechanisms: ["wakelock", "ir"] },
  power_control: { critical: true, mechanisms: ["ir", "plug"] },
  privacy_cleanup: { critical: true, mechanisms: ["self_adb", "gateway"] },
  // v207 1.24: only the streamed install. The 1.20–1.23 path install («self_adb») failed on the Xiaomi 113
  // (system_server cannot read FUSE): it is no longer a mechanism, so no evidence can ever verify it again.
  app_update: { critical: true, mechanisms: ["self_adb_stream", "package_installer"] },
  // v207 / Corali TV 1.27 (owner 2/12/2026): open the TV maker's service menu for a technician — it only OPENS the menu
  // (changes nothing by itself). HORIZON: the Realtek / Expressluck activity; Xiaomi MiTV-MZTU0: the MediaTek
  // mediatek.factorymenu.ui activities (Factory / Design Menu), started through the TV's own ADB like the manual command.
  factory_menu: { critical: true, mechanisms: ["realtek_factory", "mediatek_factory"] },
  // Corali TV 1.29 (owner approval 12/12/2026): the TV's whole Android language (el / en), set through the TV's own ADB
  // (LocaleTool via app_process as the shell user) and read back by the app. Not critical: a wrong language harms nothing.
  language: { critical: false, mechanisms: ["self_adb_locale"] },
};
export const CAPABILITY_NAMES = Object.keys(CAPABILITIES);
export const STATES = ["SUPPORTED_VERIFIED", "SUPPORTED_UNVERIFIED", "UNSUPPORTED", "NEEDS_STAFF"];

/** Which capability a TV command needs (null: harmless — shows the welcome page or reads diagnostics). Unknown: never. */
export const COMMAND_CAPABILITY = {
  SHOW_WELCOME: null, NETWORK_DIAGNOSTICS: null,
  SCREEN_ON: "wake", SCREEN_OFF: "standby",
  SET_VOLUME: "volume_control", VOLUME_UP: "volume_control", VOLUME_DOWN: "volume_control", MUTE: "volume_control", UNMUTE: "volume_control",
  MENU_LOCK: "settings_lock", MENU_UNLOCK: "settings_lock",
  // review 2/12/2026: the Factory Menu is its OWN capability, never carried by the settings lock; allowed on a v207
  // device only when VERIFIED for its model + firmware (a test proved the menu really came to the front) or in a test.
  OPEN_FACTORY_MENU: "factory_menu",
  APP_UPDATE: "app_update",
  SET_LANGUAGE: "language",
  // security review 14/12/2026 (Corali TV 1.30): opens the TV's own set-up screen for staff for 1–15 minutes. No device
  // capability (nothing on the TV is changed by it); gated where it is queued — owner only (like the emergency unlock), password + 2FA, reason,
  // audited — and handed only to an app ≥ 1.30 (lib/tv-commands.ts deliver).
  SETUP_WINDOW: null,
};

const sha = (b) => createHash("sha256").update(b).digest();
const B32 = "abcdefghijklmnopqrstuvwxyz234567";
function base32(buf) {
  let bits = 0, value = 0, out = "";
  for (const byte of buf) { value = (value << 8) | byte; bits += 8; while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; } }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

/** A P-256 public key in SPKI DER (base64). Returns the KeyObject or null (wrong curve / format / size). */
export function parseSpki(spkiB64) {
  if (typeof spkiB64 !== "string" || spkiB64.length > 300 || !/^[A-Za-z0-9+/]+={0,2}$/.test(spkiB64)) return null;
  try {
    const der = Buffer.from(spkiB64, "base64");
    const key = createPublicKey({ key: der, format: "der", type: "spki" });
    if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") return null;
    // canonical encoding only (one key = one deviceId)
    if (!key.export({ type: "spki", format: "der" }).equals(der)) return null;
    return key;
  } catch { return null; }
}
export const deviceIdOf = (spkiB64) => base32(sha(Buffer.from(spkiB64, "base64"))).slice(0, 20);
export const normalizeDeviceId = (v) => (typeof v === "string" && /^[a-z2-7]{20}$/.test(v) ? v : null);
export const normalizeNonce = (v) => (typeof v === "string" && /^[A-Za-z0-9_-]{43}$/.test(v) ? v : null);
export const newNonce = (rand = randomBytes) => rand(32).toString("base64url");
export const nonceHash = (nonce) => createHash("sha256").update(`corali-tv2-nonce:${nonce}`).digest("hex");
export const newSession = (rand = randomBytes) => rand(32).toString("hex");
export const sessionHash = (s) => createHash("sha256").update(`corali-tv2-session:${s}`).digest("hex");

/** Stable JSON (sorted keys) of a body part, hashed — the signature covers exactly what the server stores. */
export function canonicalJson(v) {
  if (v === null || typeof v !== "object") return JSON.stringify(v ?? null);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(",")}}`;
}
/** The signed body: a STRING (the exact JSON text the TV sent — no canonicalisation to disagree on), hashed as is. */
export const bodyHash = (v) => createHash("sha256").update(typeof v === "string" ? v : canonicalJson(v ?? null), "utf8").digest("hex");
/** The JSON object inside a signed payload string (≤ MAX_BODY_BYTES), or null. */
export function parsePayload(text) {
  if (typeof text !== "string" || text.length > MAX_BODY_BYTES) return null;
  try { const v = JSON.parse(text); return v && typeof v === "object" && !Array.isArray(v) ? v : null; } catch { return null; }
}

/** The exact text the TV signs (UTF-8). */
export function signedMessage({ owner, origin, deviceId, purpose, nonce, ts, body = null }) {
  return [PROTOCOL, owner, origin, deviceId, purpose, nonce, String(ts), body === null ? "-" : bodyHash(body)].join("|");
}

/** Verify an ECDSA P-256 / SHA-256 signature (DER, base64) over the message. */
export function verifySignature(key, message, sigB64) {
  if (!key || typeof sigB64 !== "string" || sigB64.length > 200 || !/^[A-Za-z0-9+/]+={0,2}$/.test(sigB64)) return false;
  try { return verify("sha256", Buffer.from(message, "utf8"), { key, dsaEncoding: "der" }, Buffer.from(sigB64, "base64")); } catch { return false; }
}

/** Timestamp inside the allowed clock skew. */
export const tsValid = (ts, now = Date.now()) => Number.isSafeInteger(ts) && Math.abs(Number(ts) - now) <= CLOCK_SKEW_MS;

/** Visual fingerprint: 4 (shape, colour) pairs from the key hash — compared on the TV and in the PMS, never typed. */
export const SHAPES = ["●", "■", "▲", "★", "◆", "♥", "✚", "☀", "☾", "♣", "♠", "⬟", "⬢", "✿", "⚑", "⌂"];
export const COLOURS = [
  { key: "red", el: "κόκκινο", hex: "#d62828" }, { key: "blue", el: "μπλε", hex: "#1d4ed8" }, { key: "green", el: "πράσινο", hex: "#15803d" },
  { key: "yellow", el: "κίτρινο", hex: "#eab308" }, { key: "purple", el: "μωβ", hex: "#7e22ce" }, { key: "orange", el: "πορτοκαλί", hex: "#ea580c" },
  { key: "white", el: "λευκό", hex: "#f8fafc" }, { key: "cyan", el: "γαλάζιο", hex: "#06b6d4" },
];
export function fingerprint(spkiB64, identifyNonce = "") {
  // 6 symbols (≈ 42 bits) from the key AND the server's nonce of this identify request (cannot be precomputed)
  const h = sha(Buffer.concat([Buffer.from(`corali-tv2-visual:${identifyNonce}:`), Buffer.from(spkiB64, "base64")]));
  return [0, 1, 2, 3, 4, 5].map((i) => ({ shape: SHAPES[h[i] % 16], colour: COLOURS[h[i + 8] % 8].key }));
}

/** Lowercase, collapsed — the profile match key of a manufacturer / model as Android reports it. */
export const normalizeModelKey = (v) => String(v ?? "").toLowerCase().normalize("NFKC").replace(/\s+/g, "").replace(/[^a-z0-9/._+-]/g, "").slice(0, 80);
const clip = (v, n) => String(v ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, "").slice(0, n);

/** What the TV reports about itself (strings bounded, nothing trusted). Returns null if unusable. */
export function parseDeviceInfo(d) {
  if (!d || typeof d !== "object") return null;
  const sdk = Number(d.sdkInt), app = Number(d.appVersion);
  const info = {
    manufacturer: clip(d.manufacturer, 60), model: clip(d.model, 80), deviceName: clip(d.deviceName, 80),
    androidRelease: clip(d.androidRelease, 20), sdkInt: Number.isInteger(sdk) && sdk > 0 && sdk < 100 ? sdk : null,
    buildFingerprint: clip(d.buildFingerprint, 200), appVersion: Number.isInteger(app) && app > 0 && app < 100000 ? app : null,
    keySecurity: ["STRONGBOX", "TEE", "SOFTWARE"].includes(d.keySecurity) ? d.keySecurity : "",
  };
  return info.manufacturer && info.model && info.buildFingerprint ? info : null;
}

/** Reported capabilities: { cap: { mechanisms:[…known only], permission: bool } } — a claim, never a permission. */
export function parseReportedCaps(c) {
  const out = {};
  if (!c || typeof c !== "object") return out;
  for (const name of CAPABILITY_NAMES) {
    const v = c[name];
    if (!v || typeof v !== "object") continue;
    const mechanisms = (Array.isArray(v.mechanisms) ? v.mechanisms : []).filter((m) => CAPABILITIES[name].mechanisms.includes(m));
    out[name] = { mechanisms: [...new Set(mechanisms)].slice(0, 4), permission: v.permission === true };
    // quality gate (item 1): Corali TV ≥ 1.29 names the account-cleanup APK it would drive (versionCode + SHA-256 of the
    // installed file, or «none»); older versions say nothing (undefined)
    if (name === "privacy_cleanup") { const k = componentKey(v.component); if (k !== undefined) out[name].component = k; }
  }
  return out;
}
/** "none" | "v<versionCode>:<sha256>" | undefined (not reported / malformed). */
export function componentKey(x) {
  if (x === "none") return "none";
  if (typeof x === "string") return /^v[1-9][0-9]{0,8}:[0-9a-f]{64}$/.test(x) ? x : undefined; // the stored (normalized) form
  if (!x || typeof x !== "object") return undefined;
  const vc = Number(x.versionCode), sha = String(x.sha256 ?? "");
  return Number.isInteger(vc) && vc > 0 && vc < 1e9 && /^[0-9a-f]{64}$/.test(sha) ? `v${vc}:${sha}` : undefined;
}

/**
 * The state of each capability for ONE device. evidence: rows of the device's profile
 * { capability, mechanism, build_fingerprint, result, approved_at, approved_by, by_user, at, id }.
 * Returns { cap: { state, mechanism|null, reason } } — only SUPPORTED_VERIFIED may act automatically.
 */
export function effectiveCapabilities({ device, profileMatched, evidence = [] }) {
  const reported = parseReportedCaps(typeof device?.caps === "string" ? safeJson(device.caps) : device?.caps);
  const fp = String(device?.buildFingerprint ?? "");
  const out = {};
  for (const name of CAPABILITY_NAMES) {
    const r = reported[name];
    const rows = profileMatched ? evidence.filter((e) => e.capability === name) : [];
    // latest result per (mechanism, firmware); approved PASS only, and only for THIS firmware
    const verifiedMechanisms = (CAPABILITIES[name].mechanisms).filter((m) => {
      const forThis = rows.filter((e) => e.mechanism === m && e.build_fingerprint === fp).sort((a, b) => Number(b.at) - Number(a.at) || Number(b.id ?? 0) - Number(a.id ?? 0));
      const latest = forThis[0];
      // approved by a second person — or by the owner alone after a verified step-up (approval_mode «owner_verified»)
      return latest && latest.result === "PASS" && latest.approved_at && latest.approved_by
        && (String(latest.approved_by) !== String(latest.by_user) || latest.approval_mode === "owner_verified")
        && r && r.mechanisms.includes(m) && r.permission === true
        // final quality gate (review 3): the latest record decides PASS / revoked; a scope-bound capability is then
        // verified by ANY approved TV-measured PASS since the last non-PASS on this firmware whose scope this TV is in
        // (a new trial for 1.29 does not de-certify the 1.28 TVs of the 4/12 trial)
        && (!APP_BOUND.includes(name) || forThis.slice(0, forThis.findIndex((e) => e.result !== "PASS") >>> 0)
          .some((e) => e.approved_at && e.approved_by && (String(e.approved_by) !== String(e.by_user) || e.approval_mode === "owner_verified") && scopeDiff(e, device, r) === ""));
    });
    const verifiedMechanism = verifiedMechanisms[0] ?? null;
    let state, reason;
    const scoped = !verifiedMechanism && APP_BOUND.includes(name) ? rows.filter((e) => e.result === "PASS" && e.build_fingerprint === fp && e.approved_at).map((e) => scopeDiff(e, device, r)).filter((x) => x !== "") : [];
    const otherApp = scoped.length > 0;
    if (verifiedMechanism) { state = "SUPPORTED_VERIFIED"; reason = APP_BOUND.includes(name) ? "PASS · ίδιο μοντέλο, firmware, μηχανισμός, έκδοση Corali TV, πρόσθετο λογαριασμών, περιβάλλον PMS · εγκεκριμένο" : "PASS · ίδιο μοντέλο, firmware, μηχανισμός · εγκεκριμένο"; }
    else if (otherApp && r && r.mechanisms.length > 0) { state = CAPABILITIES[name].critical ? "NEEDS_STAFF" : "SUPPORTED_UNVERIFIED"; reason = `επαληθευμένο με ${SCOPE_TEXT[scoped[0]] ?? "άλλη έκδοση Corali TV"} — νέα δοκιμή υπό επίβλεψη`; }
    else if (!r || r.mechanisms.length === 0) {
      const failed = rows.some((e) => e.build_fingerprint === fp && e.result !== "PASS");
      state = CAPABILITIES[name].critical ? "NEEDS_STAFF" : "UNSUPPORTED";
      reason = failed ? "FAIL / ανάκληση σε αυτό το firmware" : "η TV δεν τη δηλώνει";
      if (failed && !CAPABILITIES[name].critical) state = "UNSUPPORTED";
    } else {
      const otherFw = rows.some((e) => e.result === "PASS" && e.build_fingerprint !== fp);
      const failed = rows.some((e) => e.build_fingerprint === fp && e.result !== "PASS");
      state = CAPABILITIES[name].critical ? "NEEDS_STAFF" : "SUPPORTED_UNVERIFIED";
      reason = !profileMatched ? "άγνωστο μοντέλο — ασφαλείς προεπιλογές"
        : failed ? "FAIL / ανάκληση σε αυτό το firmware"
          : !r.permission ? "λείπει άδεια στην TV"
            : otherFw ? "επαληθευμένο μόνο σε άλλο firmware" : "δηλώνεται από την TV, χωρίς εγκεκριμένη απόδειξη";
      if (!CAPABILITIES[name].critical && failed) state = "UNSUPPORTED";
    }
    // every verified mechanism (a TV may have more than one, e.g. device_admin AND black_screen for standby)
    out[name] = { state, mechanism: verifiedMechanism, mechanisms: verifiedMechanisms, reported: r?.mechanisms ?? [], reason };
  }
  return out;
}
const safeJson = (s) => { try { return JSON.parse(String(s)); } catch { return {}; } };
/**
 * Post-certification review (item 7): the automatic check-out cleanup is certified for the EXACT Corali TV version that
 * ran the approved trial (its evidence records the app's versionCode). Another version — newer or older — clears only
 * after a new supervised trial on that version. Evidence without a recorded version never counts.
 */
export const APP_BOUND = Object.freeze(["privacy_cleanup"]);
function sameApp(e, appVersion) {
  const x = safeJson(e.evidence_json);
  // red team: a TYPED record could name any version — only the version the PMS itself recorded for a supervised trial
  // the TV measured (confirmCleanupTrial: measuredProof + proof kind cleanup_trial) is trusted
  if (x.measuredProof !== true || x.proof?.kind !== "cleanup_trial") return false;
  const v = Number(x.appVersion);
  return Number.isInteger(v) && v > 0 && v === Number(appVersion);
}
/**
 * Final quality gate (item 1): the certification scope of a supervised-trial PASS. "" = this device is inside it; else
 * what differs: APP (Corali TV versionCode), COMPONENT (account-cleanup APK versionCode + SHA-256, or none), ENV (the
 * PMS environment: test / production). Model and firmware are checked by the caller; the selector pack is compiled into
 * the component and chosen by the firmware, so it is fixed by those two (the trial's pack is recorded for the audit).
 * Evidence approved before 1.29 records no component: it covers only a device that reports none either (an app older
 * than 1.29, which cannot report it — the documented legacy limitation of the 4/12 certification).
 */
export const COMPONENT_REPORT_MIN_VERSION = 30;
export function scopeDiff(e, device, reportedCap) {
  if (!sameApp(e, device?.appVersion)) return "APP";
  const x = safeJson(e.evidence_json);
  const certified = typeof x.component === "string" ? componentKey(x.component) : undefined;
  // review 1: from 1.29 the APK MUST be identified (a hash or «none») on both sides — unreadable / malformed / missing
  // never matches (fail closed); only a pre-1.29 app (which cannot report it) is matched as «not reported»
  if (Number(device?.appVersion) >= COMPONENT_REPORT_MIN_VERSION && (certified === undefined || reportedCap?.component === undefined)) return "COMPONENT";
  if (certified !== reportedCap?.component) return "COMPONENT";
  // a record without an environment predates 18/12/2026, when the trial ran only on a TEST database: it is a test one; review 5: a device whose
  // environment is not stated is production (never matches a test certification)
  if ((x.environment === "production" ? "production" : "test") !== (device?.environment === "test" ? "test" : "production")) return "ENV";
  return "";
}
const SCOPE_TEXT = Object.freeze({ APP: "άλλη έκδοση Corali TV", COMPONENT: "άλλο πρόσθετο λογαριασμών (έκδοση / SHA-256)", ENV: "άλλο περιβάλλον PMS" });

/** May a command be handed to a v207 device with these effective capabilities? */
export function commandAllowed(command, effective) {
  if (!Object.prototype.hasOwnProperty.call(COMMAND_CAPABILITY, command)) return false;
  const cap = COMMAND_CAPABILITY[command];
  return cap === null || effective?.[cap]?.state === "SUPPORTED_VERIFIED";
}

/** Did a report change something that must drop capabilities at once (firmware, model, permission / mechanism lost)? */
export function capabilityRelevantChange(prev, next) {
  if (!prev) return false;
  if (String(prev.buildFingerprint) !== String(next.buildFingerprint) || normalizeModelKey(prev.model) !== normalizeModelKey(next.model) || normalizeModelKey(prev.manufacturer) !== normalizeModelKey(next.manufacturer)) return true;
  const a = parseReportedCaps(prev.caps), b = parseReportedCaps(next.caps);
  return CAPABILITY_NAMES.some((n) => (a[n]?.permission === true && b[n]?.permission !== true) || (a[n]?.mechanisms ?? []).some((m) => !(b[n]?.mechanisms ?? []).includes(m)))
    // quality gate: another account-cleanup APK (or none) is a relevant change — pending clearing is re-checked at once
    || (a.privacy_cleanup?.component ?? null) !== (b.privacy_cleanup?.component ?? null);
}
