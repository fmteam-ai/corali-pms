// v180: security rules shared by the PMS (Next.js) and the cron worker — pure functions, no database.
//
// 1. The visitor's address. Through Cloudflare the real address is in CF-Connecting-IP (a visitor cannot set it
//    through Cloudflare) — but only a request that carried the origin key provably came through Cloudflare; one sent
//    straight to the server can set the header itself, so then it is ignored (see pickClientIp). The FIRST
//    X-Forwarded-For entry is never trusted: every hop appends to whatever the visitor sent, so it can be forged.
// 2. The origin lock. Cloudflare adds a secret header to every request it forwards (a «Transform Rule» the hotel sets
//    once); when the lock is on, the PMS refuses requests without it — someone who found the server's own address
//    (it is public through the mail record) can no longer bypass Cloudflare's protection.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export const EDGE_HEADER = "x-corali-edge";
/** Set by proxy.ts for the routes: the address it decided to trust (any value sent by the visitor is replaced). */
export const CLIENT_IP_HEADER = "x-corali-client-ip";
/** Locked but no request with the key for this long (the TVs ask every minute): the Cloudflare rule is gone → open. */
export const EDGE_STALE_MS = 30 * 60_000;

const ipLike = (v) => /^[0-9A-Fa-f:.]{2,45}$/.test(String(v ?? "").trim());

/**
 * The address to trust. `get` reads a request header.
 *
 * CF-Connecting-IP is trusted ONLY with `{ viaCloudflare: true }`, i.e. when the request carried the origin key
 * (EDGE_HEADER matched — proxy.ts decides): the server's own address is public and the lock is off by default, so a
 * request sent straight to it can carry any CF-Connecting-IP it likes (review finding 5 — that dodged every per-address
 * limit and wrote fake addresses into the Security center). Otherwise: the LAST X-Forwarded-For entry (the one the
 * last hop in front of the application — Cloudflare, Apache/Passenger — appends; a visitor can only write the entries
 * before it), else X-Real-IP, else "unknown".
 */
export function pickClientIp(get, { viaCloudflare = false } = {}) {
  if (viaCloudflare) {
    const cf = String(get("cf-connecting-ip") ?? "").trim();
    if (ipLike(cf)) return cf;
  }
  const chain = String(get("x-forwarded-for") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const last = chain[chain.length - 1];
  if (ipLike(last)) return last;
  const real = String(get("x-real-ip") ?? "").trim();
  return ipLike(real) ? real : "unknown";
}

/** A new origin-lock key (shown once to the owner, pasted into Cloudflare). */
export const newEdgeSecret = (rand = randomBytes) => `ce_${rand(24).toString("base64url")}`;
export const edgeSecretHash = (secret) => createHash("sha256").update(String(secret)).digest("hex");

/** Does a request's header carry the key? Constant-time compare of the hashes. */
/**
 * v184: the installer's own checks of a new release. smoke-runtime.sh starts the staged application on 127.0.0.1 with
 * a random one-time CORALI_SMOKE_TOKEN (never in runtime.env, so the live applications have none) and sends it in this
 * header; only then does the request pass the origin lock — the installer's requests never go through Cloudflare.
 */
export const SMOKE_HEADER = "x-corali-smoke";
export function smokeBypass(envToken, headerValue) {
  if (!envToken || String(envToken).length < 32 || !headerValue) return false;
  const a = Buffer.from(String(headerValue)), b = Buffer.from(String(envToken));
  return a.length === b.length && timingSafeEqual(a, b);
}

export function edgeKeyMatches(headerValue, storedHash) {
  if (!storedHash || !headerValue || String(headerValue).length > 200) return false;
  const a = Buffer.from(edgeSecretHash(headerValue)), b = Buffer.from(String(storedHash));
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Let a request in? `allow` — no lock, or the key is right; `block` — locked and no key; `open` — locked, but no
 * request has carried the key for EDGE_STALE_MS (the Cloudflare rule was removed or stopped working).
 *
 * v198: what «stale» does is the hotel's documented choice (Security center → «Όταν το κλειδί σταματήσει»):
 *   open_all       (default, as before v198) every route opens, so the hotel never loses the PMS because of a
 *                  Cloudflare mistake — the owner is told IMMEDIATELY (alert + push/email), not at the hourly check;
 *   protect_admin  guest-facing routes open, but the administration routes (PMS, sign-in, staff, PMS API) stay
 *                  locked; access is recovered safely from the server itself (`node scripts/edge-lock.mjs off` in the
 *                  cPanel terminal), never by a general fail-open.
 */
export const EDGE_STALE_POLICIES = ["open_all", "protect_admin"];
const ADMIN_PREFIXES = ["/pms", "/api/pms", "/login", "/api/auth", "/hk", "/staff"];
export const isAdminPath = (path) => ADMIN_PREFIXES.some((p) => path === p || path.startsWith(`${p}/`));
export function edgeDecision({ enforce, keyOk, lastSeenAt, now, path = "", policy = "open_all" }) {
  if (!enforce || keyOk) return "allow";
  if (!lastSeenAt || now - Number(lastSeenAt) > EDGE_STALE_MS) return policy === "protect_admin" && isAdminPath(path) ? "block" : "open";
  return "block";
}

/** Paths never locked: the health checks used by the installer and monitoring, and the public files (logo, photos,
 * icons, the TV app download — v183). They reveal nothing, and the image optimizer (/_next/image) asks the server
 * itself for them without Cloudflare's key: locking them left the booking page without its logo. */
const PUBLIC_FILE = /\.(png|jpe?g|webp|avif|gif|svg|ico|css|js|map|woff2?|ttf|txt|xml|webmanifest|apk|pdf|mp4|webm)$/i;
export const edgeExempt = (path) => path === "/api/health" || path.startsWith("/api/health/") || (!path.startsWith("/api/") && PUBLIC_FILE.test(path));

export const SECURITY_EVENT_KINDS = ["origin_blocked", "rate_limited", "bad_api_key", "bad_bridge_token", "bad_tv_token", "bad_webhook", "login_failed"];

/** The hour an event is counted in (events are kept as «kind × address × hour» counters, so a flood stays small). */
export const eventHour = (now) => Math.floor(Number(now) / 3_600_000) * 3_600_000;

// Hourly alert thresholds (per hour, all addresses together). A removed TV that still polls makes 60 a hour, so the
// TV threshold is well above that.
export const ALERT_LIMITS = { login_failed: 15, rate_limited: 200, bad_api_key: 30, bad_bridge_token: 20, bad_tv_token: 300, bad_webhook: 20, origin_blocked: 300 };

/**
 * What to tell the owner, from the last hour's counters and the state of the accounts. Each alert has a stable key,
 * so the same problem is told once (until it goes away and comes back).
 *   counts: { [kind]: number } in the last hour; admins: [{ username, role, totp }]; edge: { enforce, lastSeenAt }
 */
export function securityAlerts({ counts, admins, edge, now }) {
  const out = [];
  for (const [kind, limit] of Object.entries(ALERT_LIMITS)) {
    const n = Number(counts?.[kind] ?? 0);
    if (n >= limit) out.push({ key: `${kind}:${eventHour(now)}`, kind, n });
  }
  for (const a of admins ?? []) if (!a.totp && ["owner", "admin", "manager"].includes(String(a.role))) out.push({ key: `no2fa:${a.username}`, kind: "no_2fa", user: String(a.username) });
  if (edge?.enforce && edgeDecision({ enforce: true, keyOk: false, lastSeenAt: edge.lastSeenAt, now }) === "open") out.push({ key: "edge_stale", kind: "edge_stale" });
  return out;
}

const KIND_TEXT = {
  login_failed: ["αποτυχημένες συνδέσεις στο PMS", "failed PMS sign-ins"],
  rate_limited: ["αιτήματα κόπηκαν από το όριο προσπαθειών", "requests stopped by the attempt limit"],
  bad_api_key: ["αιτήματα API με λάθος κλειδί", "API requests with a wrong key"],
  bad_bridge_token: ["αιτήματα στη γέφυρα Wi-Fi με λάθος κλειδί", "Wi-Fi bridge requests with a wrong key"],
  bad_tv_token: ["αιτήματα τηλεόρασης με άγνωστο κλειδί", "TV requests with an unknown key"],
  bad_webhook: ["webhooks με λάθος υπογραφή", "webhooks with a wrong signature"],
  origin_blocked: ["αιτήματα που παρέκαμψαν το Cloudflare (κόπηκαν)", "requests that bypassed Cloudflare (stopped)"],
};
export const eventLabel = (kind, lang = "el") => (KIND_TEXT[kind] ?? [kind, kind])[lang === "el" ? 0 : 1];

/** Notification texts for one alert. */
export function alertText(a) {
  if (a.kind === "no_2fa") return { el: `🔐 Ο χρήστης «${a.user}» έχει δικαιώματα διαχείρισης χωρίς κωδικό δύο βημάτων (2FA)`, en: `🔐 User «${a.user}» has admin rights without two-step sign-in (2FA)` };
  if (a.kind === "edge_stale") return { el: "🛡️ Το κλείδωμα Cloudflare δεν λαμβάνει το κλειδί εδώ και 30′ — ελέγξτε τον κανόνα στο Cloudflare (το PMS έμεινε ανοιχτό)", en: "🛡️ The Cloudflare lock has not received its key for 30′ — check the Cloudflare rule (the PMS was left open)" };
  return { el: `🛡️ Ασφάλεια: ${a.n} ${eventLabel(a.kind, "el")} την τελευταία ώρα`, en: `🛡️ Security: ${a.n} ${eventLabel(a.kind, "en")} in the last hour` };
}
