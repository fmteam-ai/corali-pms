// Owner request 26/12/2026: Tuya smart locks (Bluetooth; fingerprint / code / card), already in the hotel's Smart Life
// app. The same Tuya Cloud connection as the presence sensors (tuya-core.mjs: hosts, signing, token).
//
// Two ways to give a guest a door code, chosen per lock:
//   • OFFLINE temporary password — no gateway needed: Tuya computes a code the lock accepts by itself between two
//     times. It cannot be cancelled early from the cloud (only by a «clear» code typed on the lock's keypad).
//   • ONLINE temporary password — only when the lock is online (through a Tuya Bluetooth gateway): the code is sent to
//     the lock and can be deleted at once (cancellation, room change, check-out); open logs arrive at once too.
//
// EVERY Tuya endpoint detail (paths, versions, bodies, response fields) is in LOCK_API / the parsers below, so the
// owner's one-door physical test can confirm or correct them in one place. Verified 26/12/2026 against
// developer.tuya.com «Password Management APIs» (updated 2025-01-02): password-ticket, temp-password, delete,
// offline-temp-password v1.0 and v1.1 (incl. the whole-hour rounding of v1.1), the ticket encryption.
// NOT verified (best knowledge, see the report): the device list endpoint, the open-logs response fields, the
// lock-state data point codes, and which unlock id the lock reports for an offline code.
import { createCipheriv, createDecipheriv, randomInt } from "node:crypto";
import { tuyaHeaders } from "./tuya-core.mjs";

const ID = /^[A-Za-z0-9_-]{6,64}$/;
const dev = (id) => { if (!ID.test(String(id))) throw Error("BAD_ID"); return String(id); };
const q = (pairs) => {
  // Tuya signs the URL with its query keys in alphabetical order — build it that way so what is signed is what is sent.
  const keys = Object.keys(pairs).filter((k) => pairs[k] !== undefined && pairs[k] !== null && pairs[k] !== "").sort();
  return keys.length ? `?${keys.map((k) => `${k}=${encodeURIComponent(String(pairs[k]))}`).join("&")}` : "";
};

/** Tuya lock categories (door locks; safes «bxx» excluded). */
export const LOCK_CATEGORIES = ["ms", "jtmspro", "jtmsbh", "gyms", "videolock", "mk", "jtms", "hotelms", "ms_category"];
export const isLockCategory = (c) => LOCK_CATEGORIES.includes(String(c ?? "").toLowerCase());
/**
 * Review 26/12/2026: a device added by its id is stored only when it is a door lock — a lock category, or (a lock model
 * whose category we do not know) data points only a lock reports. A plug / sensor / safe id is refused.
 */
const LOCK_DP = /^(unlock_|lock_motor_state$|closed_opened$|reverse_lock$|door_opened$|normal_open_switch$|residual_electricity$)/;
export const looksLikeLock = (d) => isLockCategory(d?.category) || (!/^bxx/i.test(String(d?.category ?? "")) && (Array.isArray(d?.status) ? d.status : []).some((x) => LOCK_DP.test(String(x?.code ?? ""))));

export const LOCK_API = {
  // UNVERIFIED: devices of the Smart Life accounts linked to the cloud project (Devices → Link App Account).
  devices: (lastRowKey) => ({ method: "GET", path: `/v1.0/iot-01/associated-users/devices${q({ last_row_key: lastRowKey, size: 100 })}` }),
  device: (id) => ({ method: "GET", path: `/v1.0/devices/${dev(id)}` }),
  ticket: (id) => ({ method: "POST", path: `/v1.0/devices/${dev(id)}/door-lock/password-ticket` }),
  tempPassword: (id) => ({ method: "POST", path: `/v1.0/devices/${dev(id)}/door-lock/temp-password` }),
  // UNVERIFIED response fields (see parseTempPasswords): the lock's temporary passwords, to find one whose creation
  // timed out (review 26/12/2026: never a second code before the uncertain one is found and deleted).
  tempPasswords: (id) => ({ method: "GET", path: `/v1.0/devices/${dev(id)}/door-lock/temp-passwords${q({ valid: "true" })}` }),
  deleteTempPassword: (id, pid) => ({ method: "DELETE", path: `/v1.0/devices/${dev(id)}/door-lock/temp-passwords/${encodeURIComponent(String(pid))}` }),
  offlineV11: (id) => ({ method: "POST", path: `/v1.1/devices/${dev(id)}/door-lock/offline-temp-password` }),
  offlineV10: (id) => ({ method: "POST", path: `/v1.0/devices/${dev(id)}/door-lock/offline-temp-password` }),
  // UNVERIFIED response fields (see parseOpenLogs)
  openLogs: (id, fromMs, toMs, page = 1) => ({ method: "GET", path: `/v1.0/devices/${dev(id)}/door-lock/open-logs${q({ end_time: toMs, page_no: page, page_size: 50, start_time: fromMs })}` }),
};

/**
 * One signed Tuya request (same signing as the presence sensors); throws TUYA_<code> <msg> on failure. Review
 * 26/12/2026: an error Tuya itself answered (a code) is a definite refusal; a timeout / network error / reply without a
 * Tuya body is marked `uncertain` — the request may have been carried out (e.g. a password created before the reply).
 */
export async function lockCall(fetchFn, host, creds, token, req, payload = undefined) {
  const body = payload === undefined ? "" : JSON.stringify(payload);
  const headers = tuyaHeaders({ accessId: creds.accessId, secret: creds.secret, token, method: req.method, path: req.path, body });
  if (body) headers["Content-Type"] = "application/json";
  let res;
  try { res = await fetchFn(`${host}${req.path}`, { method: req.method, headers, body: body || undefined, signal: AbortSignal.timeout(15_000) }); } catch (e) {
    throw Object.assign(Error(`TUYA_NETWORK ${String(e?.name === "TimeoutError" || e?.name === "AbortError" ? "timeout" : e?.name ?? "error")}`), { uncertain: true });
  }
  const out = await res.json().catch(() => null);
  if (!out || (out.success !== true && (out.code === undefined || out.code === null))) throw Object.assign(Error(`TUYA_${res.status}`), { uncertain: true });
  if (!res.ok || !out.success) throw Object.assign(Error(`TUYA_${out.code ?? res.status}${out.msg ? ` ${String(out.msg).slice(0, 120)}` : ""}`), { uncertain: false });
  return out.result;
}

/** The lock's temporary passwords (UNVERIFIED shape: an array, or {list|passwords|records}) → {id,name,from,to}. */
/**
 * Review 26/12/2026 (2nd): null when the reply is not a list we understand (another shape, or an entry without an id
 * or name) — the caller then leaves its rows «uncertain»; only a well-formed list without the «#<row id>» name
 * proves a password was not created.
 */
export function parseTempPasswords(result) {
  const list = Array.isArray(result) ? result : Array.isArray(result?.list) ? result.list : Array.isArray(result?.passwords) ? result.passwords : Array.isArray(result?.records) ? result.records : null;
  if (!list) return null;
  if (!list.every((p) => p && typeof p === "object" && p.id !== undefined && p.id !== null && p.id !== "" && (typeof p.name === "string" || typeof p.name === "number"))) return null;
  return list.map((p) => ({ id: String(p.id), name: String(p.name), from: msOf(p.effective_time), to: msOf(p.invalid_time) }));
}

// ---------- pure helpers ----------

/** Battery from the lock's data points: percent (residual_electricity / battery_percentage) or a level word. */
export function batteryFrom(status) {
  const list = Array.isArray(status) ? status : [];
  const get = (c) => list.find((x) => x && x.code === c)?.value;
  for (const c of ["residual_electricity", "battery_percentage", "battery_value", "va_battery"]) {
    const v = Number(get(c));
    if (get(c) !== undefined && Number.isFinite(v)) return { percent: Math.max(0, Math.min(100, Math.round(v))), state: null };
  }
  const s = get("battery_state") ?? get("battery_status");
  return s === undefined ? { percent: null, state: null } : { percent: null, state: String(s).slice(0, 20) };
}

/** Our view of a Tuya device record (device list or GET device). */
export function lockFromDevice(d) {
  const b = batteryFrom(d?.status);
  const codes = Array.isArray(d?.status) ? d.status.map((x) => String(x?.code ?? "")).filter(Boolean) : [];
  return { deviceId: String(d?.id ?? ""), name: String(d?.name ?? "").slice(0, 80), category: String(d?.category ?? ""), online: d?.online === true || d?.isOnline === true,
    battery: b.percent, batteryState: b.state, dpCodes: [...new Set(codes)].slice(0, 80), status: Array.isArray(d?.status) ? d.status : [] };
}

/** Milliseconds of a local date + time in a time zone (default Europe/Athens), DST-correct. */
export function zonedMs(date, time, tz = "Europe/Athens") {
  const [y, m, d] = String(date).slice(0, 10).split("-").map(Number), [hh, mm] = String(time).split(":").map(Number);
  const guess = Date.UTC(y, m - 1, d, hh || 0, mm || 0);
  const offset = (ms) => {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
    return Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second)) - ms;
  };
  const first = guess - offset(guess);
  return guess - offset(first);
}

const isTime = (v) => /^([01]\d|2[0-3]):[0-5]\d$/.test(String(v ?? ""));

/** Door code settings (PMS → Έξυπνες κλειδαριές). Everything off until the owner switches it on. */
export function normalizeLockSettings(raw) {
  const r = raw && typeof raw === "object" ? raw : {};
  const int = (v, lo, hi, d) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
  return {
    enabled: r.enabled === true, // per-booking codes (each lock must also be switched on)
    leadDays: int(r.leadDays, 0, 60, 7), // code made this many days before arrival (7: ready for the pre-arrival message)
    includeInEmail: r.includeInEmail !== false, // added to the pre-arrival / online check-in / welcome e-mail
    showInPortal: r.showInPortal !== false, // «Η κράτησή μου»
    onlineDigits: int(r.onlineDigits, 6, 10, 6), // Tuya: 6 digits for Bluetooth / Zigbee locks, 7 for Wi-Fi locks
    checkInTime: isTime(r.checkInTime) ? r.checkInTime : "", // empty: the hotel's (PMS → Corali TV)
    checkOutTime: isTime(r.checkOutTime) ? r.checkOutTime : "",
    logs: r.logs !== false, // read open logs and lock state
  };
}

/** The stay's code window: arrival day at check-in time → departure day at check-out time (hotel time). */
export function stayWindow(checkIn, checkOut, inTime, outTime) {
  return { from: zonedMs(checkIn, isTime(inTime) ? inTime : "13:00"), to: zonedMs(checkOut, isTime(outTime) ? outTime : "11:00") };
}

const HOUR = 3_600_000;
/** Offline v1.1 codes start / end on whole hours (Tuya rounds down): start rounded down, end rounded UP so the guest never loses time. */
export function offlineWindow(fromMs, toMs) {
  const from = Math.floor(fromMs / HOUR) * HOUR, to = Math.ceil(toMs / HOUR) * HOUR;
  return { from, to: Math.max(to, from + HOUR) };
}

/** Random numeric code; no runs like 111111 / 123456. */
export function newPin(digits = 6) {
  for (;;) {
    let s = "";
    for (let i = 0; i < digits; i++) s += String(randomInt(10));
    if (/^(\d)\1+$/.test(s) || "01234567890123456789".includes(s) || "98765432109876543210".includes(s)) continue;
    return s;
  }
}

/** Tuya ticket_key → the key for the password: AES-256-ECB decrypt with the project's Access Secret. */
export function decryptTicketKey(ticketKeyHex, accessSecret) {
  const key = Buffer.from(String(accessSecret), "utf8");
  if (key.length !== 32) throw Error("TUYA_SECRET_LENGTH");
  const d = createDecipheriv("aes-256-ecb", key, null);
  return Buffer.concat([d.update(Buffer.from(String(ticketKeyHex), "hex")), d.final()]).toString("utf8");
}

/** The password for temp-password: AES-128-ECB (PKCS7) with the decrypted ticket key, upper-case hex. */
export function encryptLockPassword(password, plainKey) {
  const key = Buffer.from(String(plainKey), "utf8");
  if (![16, 24, 32].includes(key.length)) throw Error("TUYA_TICKET_KEY_LENGTH");
  const c = createCipheriv(`aes-${key.length * 8}-ecb`, key, null);
  return Buffer.concat([c.update(String(password), "utf8"), c.final()]).toString("hex").toUpperCase();
}

// ---------- unlock methods, open logs, lock state ----------

/** Tuya lock data point / log code → how the door was opened. */
const METHODS = [
  [/finger/i, "fingerprint"], [/card/i, "card"], [/face/i, "face"], [/offline/i, "offline_code"], [/temporary|temp/i, "temp_code"],
  [/dynamic/i, "temp_code"], [/password|pwd/i, "code"], [/app|ble|remote|phone|bluetooth/i, "app"], [/key/i, "key"],
];
export function methodOf(code) {
  const c = String(code ?? "");
  if (!/^unlock|open|remote/i.test(c)) return null;
  for (const [re, m] of METHODS) if (re.test(c)) return m;
  return "other";
}
/** The family an identity is stored under (a fingerprint id and a card id with the same number are different people). */
export const familyOf = (method) => (method === "temp_code" || method === "offline_code" ? "code" : method ?? "other");

const msOf = (v) => { const n = Number(v); if (!Number.isFinite(n) || n <= 0) return null; return n < 1e12 ? n * 1000 : n; };

/**
 * Open logs → entries. UNVERIFIED shape (best knowledge): result.logs[] each with `status` ({code,value} or an array
 * of them), `update_time` (ms), `nick_name` / `unlock_name`. Anything not recognised as an unlock is ignored.
 */
export function parseOpenLogs(result) {
  const logs = Array.isArray(result?.logs) ? result.logs : Array.isArray(result?.records) ? result.records : Array.isArray(result) ? result : [];
  const out = [];
  for (const l of logs) {
    const sts = Array.isArray(l?.status) ? l.status : l?.status ? [l.status] : l?.code ? [{ code: l.code, value: l.value }] : [];
    const at = msOf(l?.update_time ?? l?.gmt_create ?? l?.time ?? l?.event_time);
    if (!at) continue;
    for (const s of sts) {
      const method = methodOf(s?.code);
      if (!method) continue;
      const unlockId = s?.value === undefined || s?.value === null ? "" : String(s.value).slice(0, 60);
      out.push({ key: `${at}|${s.code}|${unlockId}`, at, code: String(s.code).slice(0, 60), method, unlockId, nick: String(l?.nick_name ?? l?.unlock_name ?? l?.user_name ?? "").slice(0, 80) });
    }
  }
  return out;
}

/**
 * Lock / door state from the data points (Tuya lock standard instruction set; codes UNVERIFIED for this model):
 * lock_motor_state (true = locked on most locks), closed_opened ("closed"/"open"), door_opened, reverse_lock,
 * automatic_lock, a «normally open» switch. null for what the lock does not report.
 */
export function lockStateFrom(status) {
  const list = Array.isArray(status) ? status : [];
  const dp = (c) => list.find((x) => x && x.code === c);
  const boolish = (v) => (typeof v === "boolean" ? v : ["true", "1", "locked", "lock", "on"].includes(String(v).toLowerCase()) ? true : ["false", "0", "unlocked", "unlock", "off"].includes(String(v).toLowerCase()) ? false : null);
  const motor = dp("lock_motor_state") ?? dp("lock_state") ?? dp("locked_state");
  const door = dp("closed_opened") ?? dp("door_opened") ?? dp("door_state");
  let doorClosed = null;
  if (door) {
    const v = String(door.value).toLowerCase();
    doorClosed = door.code === "door_opened" ? (boolish(door.value) === null ? null : !boolish(door.value)) : v === "closed" || v === "close" ? true : v === "open" || v === "opened" ? false : null;
  }
  const rev = dp("reverse_lock");
  // «always-on / normally open» mode (the owner's lock: *5#) — the door opens without a code while it is on
  const no = list.find((x) => /normal(ly)?_?open|always_?open|passage_?mode|normal_open_switch/i.test(String(x?.code ?? "")));
  return {
    locked: motor ? boolish(motor.value) : null, lockedAt: motor ? msOf(motor.t ?? motor.time) : null,
    doorClosed, doorAt: door ? msOf(door.t ?? door.time) : null,
    deadbolt: rev ? boolish(rev.value) : null,
    normallyOpen: no ? boolish(no.value) : null,
    reports: { lock: Boolean(motor), door: Boolean(door) },
  };
}

/**
 * Lock-state changes between two readings → «locked» / «unlocked» / «door closed» / «door open» events. The time is
 * the data point's own `t` when Tuya sends it, else the reading time (marked approximate).
 */
export function stateEvents(prev, next, readAt) {
  const ev = [];
  if (next.locked !== null && prev?.locked !== undefined && prev?.locked !== null && next.locked !== prev.locked) ev.push({ kind: next.locked ? "locked" : "unlocked", at: next.lockedAt ?? readAt, approx: !next.lockedAt });
  if (next.doorClosed !== null && prev?.doorClosed !== undefined && prev?.doorClosed !== null && next.doorClosed !== prev.doorClosed) ev.push({ kind: next.doorClosed ? "door_closed" : "door_open", at: next.doorAt ?? readAt, approx: !next.doorAt });
  return ev;
}

// ---------- the per-booking plan (pure) ----------

const ACTIVE_BOOKING = new Set(["confirmed", "checked_in"]);

/**
 * What to do with door codes. bookings: {id,status,room_id,check_in,check_out}; codes: the booking codes that are
 * active ({id,booking_id,room_id,device_id,stay_key,mode,valid_from,valid_to,manual}); locks: {room_id,device_id,enabled}.
 * Returns create (booking has none), replace (room / dates / lock changed), revoke (cancelled, checked out, deleted,
 * lock switched off / unassigned), expire (past its end) and keep (only the hotel check-in / check-out TIME changed and
 * the code is kept — see below). Never a code for a cancelled booking.
 *
 * Review 26/12/2026:
 *   • the settings (door codes on, lead days) only decide whether a NEW code is made. An existing code — automatic or
 *     a staff «Νέος κωδικός» (manual) — is kept when the owner switches door codes off or shortens the lead time;
 *     it is taken back only when the booking is cancelled / checked out / deleted, its lock is switched off or
 *     unassigned, and it is remade when the room, the lock or the dates change (a manual one always, an automatic one
 *     only while new codes are being made — else revoked, reason «changed»).
 *   • a change of the hotel check-in / check-out TIME alone never re-issues codes in bulk: a code whose validity
 *     already covers the new window is kept as it is (the guest is never locked out), and a stay that has started
 *     keeps its code too (no new code mid-stay) — `keep` with covered=false, flagged for staff. Only a stay that has
 *     not started and whose code does not cover the new times gets a new code (and the guest is sent it again).
 *   • 2nd review: `manualRetry` — bookings whose MANUAL code's remake failed (the old code already withdrawn): a new
 *     code is planned for them whatever the settings (create, manual), so a failure is retried with codes off too.
 */
export function doorCodePlan({ bookings, codes, locks, settings, today, now, inTime, outTime, manualRetry = [] }) {
  const retry = new Set((manualRetry ?? []).map(Number));
  const s = normalizeLockSettings(settings);
  const lockOf = new Map(locks.filter((l) => l.room_id !== null && l.room_id !== undefined && Number(l.enabled) === 1).map((l) => [Number(l.room_id), l]));
  const byId = new Map(bookings.map((b) => [Number(b.id), b]));
  const plan = { create: [], replace: [], revoke: [], expire: [], keep: [] };
  const handled = new Set();
  const lead = new Date(Date.parse(`${today}T00:00:00Z`) + s.leadDays * 86_400_000).toISOString().slice(0, 10);
  // where the booking's code must be (room's enabled lock, stay window), whatever the settings
  const target = (b) => {
    if (!ACTIVE_BOOKING.has(String(b.status)) || b.room_id === null || b.room_id === undefined) return null;
    const lock = lockOf.get(Number(b.room_id));
    if (!lock) return null;
    const ci = String(b.check_in).slice(0, 10), co = String(b.check_out).slice(0, 10);
    const w = stayWindow(ci, co, inTime, outTime);
    if (w.to <= now) return null;
    return { lock, window: w, ci, stayKey: `${b.room_id}|${lock.device_id}|${ci}|${co}|${inTime}|${outTime}` };
  };
  const wantNew = (t) => Boolean(t && s.enabled && t.ci <= lead);
  const stayPart = (k) => String(k ?? "").split("|").slice(0, 4).join("|");
  for (const c of codes) {
    if (Number(c.valid_to) <= now) { plan.expire.push({ code: c }); continue; }
    const b = byId.get(Number(c.booking_id));
    if (!b || !ACTIVE_BOOKING.has(String(b.status))) { plan.revoke.push({ code: c, reason: !b ? "deleted" : String(b.status) === "checked_out" ? "checked_out" : "cancelled" }); continue; }
    handled.add(Number(b.id));
    const t = target(b);
    if (!t) { plan.revoke.push({ code: c, reason: "lock_off" }); continue; }
    if (t.stayKey === String(c.stay_key)) continue;
    const manual = Number(c.manual) === 1;
    if (stayPart(t.stayKey) === stayPart(c.stay_key)) {
      // only the hotel times changed
      const covered = Number(c.valid_from) <= t.window.from && Number(c.valid_to) >= t.window.to;
      const started = Number(c.valid_from) <= now;
      if (covered || started) { plan.keep.push({ code: c, booking: b, stayKey: t.stayKey, covered }); continue; }
    }
    if (manual || wantNew(t)) plan.replace.push({ code: c, booking: b, manual, lock: t.lock, window: t.window, stayKey: t.stayKey });
    else plan.revoke.push({ code: c, reason: "changed" });
  }
  for (const b of bookings) {
    if (handled.has(Number(b.id))) continue;
    const t = target(b);
    // 3rd review: a manual remake that failed stays manual on retry, also when automatic codes are on
    if (t && retry.has(Number(b.id))) plan.create.push({ booking: b, lock: t.lock, window: t.window, stayKey: t.stayKey, manual: true });
    else if (wantNew(t)) plan.create.push({ booking: b, lock: t.lock, window: t.window, stayKey: t.stayKey });
  }
  return plan;
}
