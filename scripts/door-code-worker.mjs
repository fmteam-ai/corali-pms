// Owner request 26/12/2026: a door code per booking on the room's Tuya smart lock (see tuya-lock-core.mjs).
// Run by the automation cron (run-message-automations.mjs: codes every 5 minutes, locks / logs every 10) and by the
// PMS (PMS → Έξυπνες κλειδαριές, the reservation page). Idempotent and safe under concurrent runs: each booking is
// handled inside a transaction holding an advisory lock on it, re-reading its codes first; a unique index allows one
// active code per booking. The code is stored only encrypted (seal) and is never logged or audited.
//
// The owner's lock (manual, 26/12/2026): at most 20 temporary users — an ONLINE code that ended is deleted at Tuya so
// the lock never fills up; without a connection the «time-limited» (offline) type is used. A guest may type random
// digits before / after the code (virtual password, ≤ 16 digits): nothing here checks what the guest types.
import {
  LOCK_API, decryptTicketKey, doorCodePlan, encryptLockPassword, familyOf, isLockCategory, lockCall, lockFromDevice, lockStateFrom, looksLikeLock,
  newPin, normalizeLockSettings, offlineWindow, parseOpenLogs, parseTempPasswords, stateEvents,
} from "./tuya-lock-core.mjs";

const HOUR = 3_600_000, DAY = 86_400_000;
const AUTH_ERROR = /^TUYA_(1010|1011)\b/;
const parse = (v, d) => { try { const x = JSON.parse(String(v ?? "")); return x ?? d; } catch { return d; } };
// errors are stored / shown: never a long digit run (a code could only appear there if Tuya echoed it)
const errText = (e) => String(e instanceof Error ? e.message : e).replace(/\d{5,}/g, "…").slice(0, 200);
const athensDay = (ms) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Athens", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
const sec = (ms) => Math.floor(ms / 1000);
/**
 * Review 26/12/2026 (2nd): the run's clock. `now` is the run's start (injected by tests); a row written later in the
 * run (the «pending» marker before a Tuya request) is stamped with the time it is actually written — start + elapsed —
 * so resolveUncertain never takes a request made late in a long run for one abandoned 2 minutes ago.
 */
const clockFrom = (now) => { const t0 = Date.now(); return () => now + (Date.now() - t0); };

export async function lockSettings(pool, owner) {
  const r = (await pool.query(`SELECT settings_json FROM smart_lock_settings WHERE owner_id=$1`, [owner])).rows[0];
  return normalizeLockSettings(parse(r?.settings_json, {}));
}

/** Check-in / check-out time: the lock settings' own, else the hotel's (PMS → Corali TV), else 13:00 / 11:00. */
export async function hotelTimes(pool, owner, settings) {
  const tv = parse((await pool.query(`SELECT settings_json FROM tv_settings WHERE owner_id=$1`, [owner]).catch(() => ({ rows: [] }))).rows[0]?.settings_json, {});
  const ok = (v) => /^([01]\d|2[0-3]):[0-5]\d$/.test(String(v ?? ""));
  return { inTime: settings.checkInTime || (ok(tv.checkInTime) ? tv.checkInTime : "13:00"), outTime: settings.checkOutTime || (ok(tv.checkOutTime) ? tv.checkOutTime : "11:00") };
}

// ---------- Tuya operations ----------

/** The owner's lock holds 20 temporary users: online codes stay under that (one slot left for a test / staff code). */
export const ONLINE_CAP = 19;
/** Rows that hold (or may hold) an online password on the lock. */
const OPEN_ONLINE = ["active", "pending", "uncertain", "withdrawing"];
const onlineUsed = async (q, owner, deviceId) => Number((await q.query(`SELECT count(*)::int n FROM door_codes WHERE owner_id=$1 AND device_id=$2 AND mode='online' AND status = ANY($3::text[])`, [owner, deviceId, OPEN_ONLINE])).rows[0]?.n ?? 0);

/**
 * ONLINE temporary password (lock online through a gateway / Wi-Fi module): ticket → encrypt the PIN → temp-password.
 * Review 26/12/2026: before the password request a «pending» row is written (track.begin, committed on its own) and
 * the password is named «<reference>#<row id>», so a password created at Tuya whose reply was lost (timeout) — or one
 * whose row could not be saved afterwards — is found by name and deleted by resolveUncertain before any other code.
 */
async function onlineCode(api, lock, from, to, name, digits, track) {
  const pin = newPin(digits);
  let ticket;
  // nothing is created at Tuya by the ticket request: any failure here is a definite «no»
  try { ticket = await api.call(LOCK_API.ticket(lock.device_id)); } catch (e) { throw Object.assign(Error(errText(e)), { uncertain: false }); }
  const key = decryptTicketKey(String(ticket?.ticket_key ?? ""), api.tuya.secret);
  const marker = track ? await track.begin(from, to) : null;
  let r;
  try {
    r = await api.call(LOCK_API.tempPassword(lock.device_id), {
      name: marker ? `${String(name).slice(0, 30)}#${marker}` : name, password: encryptLockPassword(pin, key), password_type: "ticket", ticket_id: String(ticket?.ticket_id ?? ""),
      effective_time: sec(from), invalid_time: sec(to), type: 0,
    });
    if (r?.id === undefined || r?.id === null) throw Object.assign(Error("TUYA_NO_PASSWORD_ID"), { uncertain: true });
  } catch (e) {
    if (marker) await (e?.uncertain ? track.uncertain(marker, errText(e)) : track.end(marker));
    throw e;
  }
  return { mode: "online", code: pin, passwordId: String(r.id), from, to, marker };
}

/** OFFLINE «time-limited» temporary password (no connection): v1.1 (whole hours, an id for a later «clear» code), else v1.0. */
async function offlineCode(api, lock, fromMs, toMs, name) {
  const w = offlineWindow(fromMs, toMs);
  try {
    const r = await api.call(LOCK_API.offlineV11(lock.device_id), { name, type: "multiple", effective_time: sec(w.from), invalid_time: sec(w.to) });
    const code = String(r?.offline_temp_password ?? "");
    if (!code) throw Error("TUYA_NO_OFFLINE_PASSWORD");
    return { mode: "offline", code, passwordId: String(r?.offline_temp_password_id ?? ""), from: r?.effective_time ? Number(r.effective_time) * 1000 : w.from, to: r?.invalid_time ? Number(r.invalid_time) * 1000 : w.to };
  } catch (e11) {
    const r = await api.call(LOCK_API.offlineV10(lock.device_id), { name, type: 0, effective_time: sec(w.from), invalid_time: sec(w.to), lang: "en" }).catch((e) => { throw Error(`${errText(e)} (v1.1: ${errText(e11)})`); });
    const code = String(r?.offline_temp_password ?? "");
    if (!code) throw Error("TUYA_NO_OFFLINE_PASSWORD");
    return { mode: "offline", code, passwordId: "", from: w.from, to: w.to };
  }
}

/**
 * A code for the lock: online when Tuya reports the lock online, offline otherwise. Review 26/12/2026: the offline
 * fallback is used only when the online request was definitely refused (Tuya answered with an error) or the lock
 * already holds ONLINE_CAP online codes; on a timeout / unknown reply the password may exist, so this throws (the
 * error is `uncertain`) and no other code is made until resolveUncertain has checked the lock.
 */
export async function issueCode(api, lock, from, to, name, digits, track = null) {
  if (Number(lock.online) === 1) {
    if (track && track.used >= ONLINE_CAP) return { ...(await offlineCode(api, lock, from, to, name)), note: `online: lock_full ${track.used}/${ONLINE_CAP}` };
    try { return await onlineCode(api, lock, from, to, name, digits, track); } catch (e) {
      if (e?.uncertain) throw e;
      const off = await offlineCode(api, lock, from, to, name);
      return { ...off, note: `online: ${errText(e)}` };
    }
  }
  return offlineCode(api, lock, from, to, name);
}

/**
 * The «pending → uncertain / deleted» bookkeeping of one online password request (see onlineCode). Review 26/12/2026
 * (2nd): stamped with the clock at the moment of writing, not the run's start (see clockFrom).
 */
function tracker(pool, owner, row, clock) {
  return {
    used: 0,
    begin: async (from, to) => { const t = clock(); return Number((await pool.query(`INSERT INTO door_codes(owner_id,booking_id,room_id,device_id,purpose,mode,status,stay_key,valid_from,valid_to,created_by,created_at,updated_at)
      VALUES($1,$2,$3,$4,$5,'online','pending',$6,$7,$8,$9,$10,$10) RETURNING id`, [owner, row.bookingId, row.roomId, row.deviceId, row.purpose, row.stayKey, from, to, row.by, t])).rows[0].id); },
    uncertain: (id, error) => pool.query(`UPDATE door_codes SET status='uncertain',error=$3,updated_at=$4 WHERE owner_id=$1 AND id=$2`, [owner, id, error, clock()]),
    end: (id) => pool.query(`DELETE FROM door_codes WHERE owner_id=$1 AND id=$2 AND status IN ('pending','uncertain')`, [owner, id]),
  };
}

/**
 * Take a code back. Online: deleted at Tuya (throws on failure, so it is retried). Offline: cannot be cancelled from
 * the cloud — when it would still work, a Tuya «clear» code is asked for (typed on the keypad, it cancels that code).
 */
async function withdraw(api, code, now) {
  if (code.mode === "online" && code.tuya_password_id) {
    await api.call(LOCK_API.deleteTempPassword(code.device_id, code.tuya_password_id));
    return { revoked: true, clearCode: "" };
  }
  if (Number(code.valid_to) <= now || !code.tuya_password_id) return { revoked: false, clearCode: "" };
  try {
    const r = await api.call(LOCK_API.offlineV11(code.device_id), { type: "clear_one", password_id: String(code.tuya_password_id), name: "clear" });
    return { revoked: false, clearCode: String(r?.offline_temp_password ?? "") };
  } catch { return { revoked: false, clearCode: "" }; }
}

/**
 * Signed calls with one token per run. Review 26/12/2026: Tuya refusing the token (1010 / 1011) drops the cached token
 * (provider_tokens, like PMS → «Ανανέωση από Tuya») and the call is tried once more with a fresh one — a rejected
 * token is never kept until its expiry by the cron or «Νέος κωδικός».
 */
function tuyaApi({ pool, owner, tuya, getToken, fetchFn }) {
  let token = null;
  const call = async (req, body, again = true) => {
    token ??= await getToken();
    try { return await lockCall(fetchFn, tuya.host, tuya, token, req, body); } catch (e) {
      if (!AUTH_ERROR.test(String(e?.message ?? ""))) throw e;
      token = null;
      if (pool) await pool.query(`DELETE FROM provider_tokens WHERE owner_id=$1 AND provider_key='tuya'`, [owner]).catch(() => {});
      if (!again) throw e;
      return call(req, body, false);
    }
  };
  return { tuya, call };
}

// ---------- per booking ----------

/** The advisory-lock key of a booking's door codes (test codes: per lock) — shared by the issue path and resolveUncertain. */
const codeLockKey = (owner, bookingId, deviceId) => (bookingId === null || bookingId === undefined ? `door_code:${owner}:test:${deviceId}` : `door_code:${owner}:${bookingId}`);

async function inTx(pool, lockKey, fn) {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [lockKey]);
    const out = await fn(c);
    await c.query("COMMIT");
    return out;
  } catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; } finally { c.release(); }
}

/**
 * Review 26/12/2026 (2nd): a failed attempt for a MANUAL code (staff «Νέος κωδικός», or remaking a manual code after a
 * move) is recorded manual=1 — the old code was already withdrawn, so with automatic codes off the cron must still
 * retry it (doorCodePlan: `manualRetry`), with the usual back-off.
 */
async function markFailed(q, owner, booking, lock, error, now, manual = false) {
  const r = await q.query(`UPDATE door_codes SET error=$3,attempts=attempts+1,updated_at=$4,room_id=$5,device_id=$6,manual=CASE WHEN $7::boolean THEN 1 ELSE manual END WHERE id=(SELECT id FROM door_codes WHERE owner_id=$1 AND booking_id=$2 AND purpose='booking' AND status='failed' ORDER BY id DESC LIMIT 1)`,
    [owner, booking.id, error, now, booking.room_id, lock.device_id, manual]);
  if (!r.rowCount) await q.query(`INSERT INTO door_codes(owner_id,booking_id,room_id,device_id,purpose,mode,status,error,attempts,created_at,updated_at,manual) VALUES($1,$2,$3,$4,'booking',$5,'failed',$6,1,$7,$7,$8)`,
    [owner, booking.id, booking.room_id, lock.device_id, Number(lock.online) === 1 ? "online" : "offline", error, now, manual ? 1 : null]);
}

/**
 * Make (or remake) the booking's code. Skips when another run did it already, a failure is being backed off, or an
 * earlier online request of the booking is still uncertain. Review 26/12/2026: an old online code that cannot be
 * deleted at Tuya is no longer the booking's code («withdrawing»: never shown or sent, deleted later by the cron);
 * a replaced code that the guest had been sent (or whose arrival is today / tomorrow) marks the new one to be sent
 * again (resend_state 'pending' → resendCodes); a staff «Νέος κωδικός» is `manual` (kept when codes are switched off).
 */
async function issueForBooking({ pool, owner, api, seal, settings, item, replacing, now, clock = clockFrom(now), by = "automation", force = false, manual = false }) {
  const b = item.booking, lock = item.lock;
  return inTx(pool, codeLockKey(owner, b.id), async (c) => {
    const active = (await c.query(`SELECT * FROM door_codes WHERE owner_id=$1 AND booking_id=$2 AND purpose='booking' AND status='active'`, [owner, b.id])).rows[0];
    if (!force && active && (!replacing || String(active.stay_key) === item.stayKey)) return "skip";
    if ((await c.query(`SELECT 1 FROM door_codes WHERE owner_id=$1 AND booking_id=$2 AND purpose='booking' AND status IN ('pending','uncertain')`, [owner, b.id])).rowCount) return "uncertain";
    if (!force && !active) {
      const failed = (await c.query(`SELECT attempts,updated_at FROM door_codes WHERE owner_id=$1 AND booking_id=$2 AND purpose='booking' AND status='failed' ORDER BY id DESC LIMIT 1`, [owner, b.id])).rows[0];
      if (failed && now - Number(failed.updated_at) < Math.min(6 * HOUR, 15 * 60_000 * Math.max(1, Number(failed.attempts)))) return "backoff";
    }
    if (active) {
      let w = null;
      try { w = await withdraw(api, active, now); } catch (e) {
        await c.query(`UPDATE door_codes SET status='withdrawing',revoked_at=$3,updated_at=$3,note='replaced',error=$4 WHERE owner_id=$1 AND id=$2`, [owner, active.id, now, `revoke: ${errText(e)}`]);
      }
      if (w) await c.query(`UPDATE door_codes SET status='superseded',revoked_at=$3,updated_at=$3,clear_code_encrypted=$4,note=$5,error='' WHERE owner_id=$1 AND id=$2`,
        [owner, active.id, now, w.clearCode ? seal(w.clearCode) : "", w.revoked ? "deleted" : active.mode === "offline" && Number(active.valid_to) > now ? "offline_still_valid" : ""]);
    }
    const track = tracker(pool, owner, { bookingId: b.id, roomId: b.room_id, deviceId: lock.device_id, purpose: "booking", stayKey: item.stayKey, by }, clock);
    track.used = await onlineUsed(c, owner, lock.device_id);
    let made;
    try { made = await issueCode(api, lock, item.window.from, item.window.to, String(b.reference ?? b.id).slice(0, 40), settings.onlineDigits, track); } catch (e) {
      await markFailed(c, owner, b, lock, errText(e), now, manual || Number(active?.manual) === 1);
      return e?.uncertain ? "uncertain" : "failed";
    }
    await c.query(`DELETE FROM door_codes WHERE owner_id=$1 AND booking_id=$2 AND purpose='booking' AND status='failed'`, [owner, b.id]);
    const resend = Boolean(active && (active.sent_at || String(b.check_in).slice(0, 10) <= athensDay(now + DAY)));
    await c.query(`INSERT INTO door_codes(owner_id,booking_id,room_id,device_id,purpose,mode,status,code_encrypted,tuya_password_id,stay_key,valid_from,valid_to,note,created_by,created_at,updated_at,manual,resend_state)
      VALUES($1,$2,$3,$4,'booking',$5,'active',$6,$7,$8,$9,$10,$11,$12,$13,$13,$14,$15)`,
      [owner, b.id, b.room_id, lock.device_id, made.mode, seal(made.code), made.passwordId, item.stayKey, made.from, made.to, made.note ?? "", by, now, manual ? 1 : null, resend ? "pending" : null]);
    if (made.marker) await c.query(`DELETE FROM door_codes WHERE owner_id=$1 AND id=$2`, [owner, made.marker]);
    return "issued";
  });
}

async function revokeOne({ pool, owner, api, seal, code, reason, now }) {
  return inTx(pool, codeLockKey(owner, code.booking_id), async (c) => {
    const cur = (await c.query(`SELECT * FROM door_codes WHERE owner_id=$1 AND id=$2 AND status='active'`, [owner, code.id])).rows[0];
    if (!cur) return "skip";
    let w;
    try { w = await withdraw(api, cur, now); } catch (e) {
      // not the booking's code any more; the cron keeps trying to delete it (retryWithdrawals)
      await c.query(`UPDATE door_codes SET status='withdrawing',revoked_at=$3,updated_at=$3,note=$4,error=$5 WHERE owner_id=$1 AND id=$2`, [owner, cur.id, now, reason, `revoke: ${errText(e)}`]);
      return "failed";
    }
    const status = w.revoked ? "revoked" : reason === "checked_out" ? "ended" : "cancelled";
    await c.query(`UPDATE door_codes SET status=$3,revoked_at=$4,updated_at=$4,clear_code_encrypted=$5,note=$6,error='' WHERE owner_id=$1 AND id=$2`,
      [owner, cur.id, status, now, w.clearCode ? seal(w.clearCode) : "", `${reason}${!w.revoked && cur.mode === "offline" && Number(cur.valid_to) > now ? " · offline_still_valid" : ""}`]);
    return status;
  });
}

/** Ended codes: offline ones simply expired; an online one (booking or test) is deleted at Tuya — the lock holds only 20. */
async function expireCodes({ pool, owner, api, now, bookingIds = null }) {
  const rows = (await pool.query(`SELECT id,mode,device_id,tuya_password_id FROM door_codes WHERE owner_id=$1 AND status='active' AND valid_to<=$2 AND ($3::bigint[] IS NULL OR booking_id=ANY($3::bigint[]))`, [owner, now, bookingIds])).rows;
  let n = 0;
  for (const c of rows) {
    let note = "";
    if (c.mode === "online" && c.tuya_password_id) {
      if (!api) continue; // retried once Tuya is set up again
      try { await api.call(LOCK_API.deleteTempPassword(c.device_id, c.tuya_password_id)); note = "deleted"; } catch (e) {
        await pool.query(`UPDATE door_codes SET error=$3,updated_at=$4 WHERE owner_id=$1 AND id=$2`, [owner, c.id, `delete after expiry: ${errText(e)}`, now]);
        continue;
      }
    }
    await pool.query(`UPDATE door_codes SET status='expired',updated_at=$3,note=$4,error='' WHERE owner_id=$1 AND id=$2 AND status='active'`, [owner, c.id, now, note]);
    n++;
  }
  return n;
}

/** Online codes that could not be deleted (replace / revoke): deleted now; given up a week after their end. */
async function retryWithdrawals({ pool, owner, api, now, bookingIds = null }) {
  if (!api) return 0;
  const rows = (await pool.query(`SELECT id,device_id,tuya_password_id,note,valid_to FROM door_codes WHERE owner_id=$1 AND status='withdrawing' AND ($2::bigint[] IS NULL OR booking_id=ANY($2::bigint[]))`, [owner, bookingIds])).rows;
  let n = 0;
  for (const c of rows) {
    try {
      await api.call(LOCK_API.deleteTempPassword(c.device_id, c.tuya_password_id));
      await pool.query(`UPDATE door_codes SET status=$3,note='deleted',error='',updated_at=$4 WHERE owner_id=$1 AND id=$2 AND status='withdrawing'`, [owner, c.id, c.note === "replaced" ? "superseded" : "revoked", now]);
      n++;
    } catch (e) {
      if (Number(c.valid_to) + 7 * DAY < now) await pool.query(`UPDATE door_codes SET status='expired',note='delete_failed',updated_at=$3 WHERE owner_id=$1 AND id=$2`, [owner, c.id, now]);
      else await pool.query(`UPDATE door_codes SET error=$3,updated_at=$4 WHERE owner_id=$1 AND id=$2`, [owner, c.id, `revoke: ${errText(e)}`, now]);
    }
  }
  return n;
}

/**
 * Online password requests whose result is unknown (timeout, or the row not saved after Tuya made it): the lock's
 * temporary passwords are listed and the one named «…#<row id>» deleted; then the row is «resolved» and the booking
 * may get a code again. A request younger than 2 minutes may still be running in another run: left alone.
 *
 * Review 26/12/2026 (2nd): the 2 minutes alone are not enough — «Νέος κωδικός» / syncBookingDoorCodeSoon run outside
 * the cron lease, and a request may take longer. Each row is handled only while holding the same per-booking advisory
 * lock as the issue path (pg_try_advisory_xact_lock: a booking whose code is being made right now is skipped, never
 * waited for), and re-read under it. A reply that cannot be read as a list leaves the rows «uncertain» (never
 * «not_created» on a reply we did not understand). `bookingId` / `bookingIds` limit it to those bookings.
 */
export async function resolveUncertain({ pool, owner, api, now = Date.now(), bookingId = null, bookingIds = null }) {
  const scope = bookingIds ?? (bookingId === null || bookingId === undefined ? null : [Number(bookingId)]);
  const cutoff = now - 2 * 60_000;
  const candidates = (await pool.query(`SELECT id,booking_id,device_id FROM door_codes WHERE owner_id=$1 AND mode='online' AND status IN ('pending','uncertain') AND updated_at<$2 AND ($3::bigint[] IS NULL OR booking_id=ANY($3::bigint[])) ORDER BY id`, [owner, cutoff, scope])).rows;
  if (!candidates.length || !api) return 0;
  const c = await pool.connect();
  let n = 0;
  try {
    await c.query("BEGIN");
    const locked = [];
    for (const r of candidates) {
      const ok = (await c.query(`SELECT pg_try_advisory_xact_lock(hashtext($1)) AS ok`, [codeLockKey(owner, r.booking_id, r.device_id)])).rows[0]?.ok;
      if (ok === true || ok === "t") locked.push(Number(r.id));
    }
    // re-read under the locks: a run that finished meanwhile deleted its marker or stamped it again
    const rows = locked.length ? (await c.query(`SELECT id,device_id FROM door_codes WHERE owner_id=$1 AND id=ANY($2::bigint[]) AND mode='online' AND status IN ('pending','uncertain') AND updated_at<$3 ORDER BY id`, [owner, locked, cutoff])).rows : [];
    for (const dev of [...new Set(rows.map((r) => String(r.device_id)))]) {
      const mine = rows.filter((r) => String(r.device_id) === dev);
      let list;
      try {
        list = parseTempPasswords(await api.call(LOCK_API.tempPasswords(dev)));
        if (!list) throw Error("TUYA_UNREADABLE_PASSWORD_LIST");
      } catch (e) {
        for (const r of mine) await c.query(`UPDATE door_codes SET status='uncertain',error=$3,updated_at=$4 WHERE owner_id=$1 AND id=$2`, [owner, r.id, `check: ${errText(e)}`, now]);
        continue;
      }
      for (const r of mine) {
        const found = list.filter((p) => p.name.endsWith(`#${r.id}`));
        try {
          for (const p of found) await api.call(LOCK_API.deleteTempPassword(dev, p.id));
          await c.query(`UPDATE door_codes SET status='resolved',note=$3,error='',updated_at=$4 WHERE owner_id=$1 AND id=$2`, [owner, r.id, found.length ? "deleted" : "not_created", now]);
          n++;
        } catch (e) {
          await c.query(`UPDATE door_codes SET status='uncertain',error=$3,updated_at=$4 WHERE owner_id=$1 AND id=$2`, [owner, r.id, `check: ${errText(e)}`, now]);
        }
      }
    }
    await c.query("COMMIT");
  } catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; } finally { c.release(); }
  return n;
}

/**
 * The new code of a replaced one the guest had (resend_state 'pending'): e-mailed with the same text as «Αποστολή
 * κωδικού στον επισκέπτη»; staff see «νέος κωδικός στάλθηκε» (resend_state 'sent' + sent_at). Claimed first, so two
 * runs never send it twice. No e-mail address / no current code / a failed send: recorded for staff, not retried.
 */
/**
 * Review 26/12/2026 (2nd): a claim («sending», stamped) left by a run that died mid-send is taken again after 10 minutes
 * (the guest may get the e-mail twice — better than never; the Reliability Center flags one stuck for 30 minutes).
 */
const RESEND_STUCK = 10 * 60_000;
export async function resendCodes({ pool, owner, unseal, sendEmail, now = Date.now(), bookingIds = null }) {
  const rows = (await pool.query(`SELECT c.id,c.booking_id,b.guest_email,b.guest_language,b.reference FROM door_codes c JOIN bookings b ON b.owner_id=c.owner_id AND b.id=c.booking_id
     WHERE c.owner_id=$1 AND c.purpose='booking' AND c.status='active' AND (c.resend_state='pending' OR (c.resend_state='sending' AND c.updated_at<$3)) AND b.status IN ('confirmed','checked_in') AND ($2::bigint[] IS NULL OR c.booking_id=ANY($2::bigint[]))`, [owner, bookingIds, now - RESEND_STUCK])).rows;
  const set = (id, state, extra = "", params = []) => pool.query(`UPDATE door_codes SET resend_state=$3${extra} WHERE owner_id=$1 AND id=$2`, [owner, id, state, ...params]);
  let n = 0;
  for (const r of rows) {
    const to = String(r.guest_email ?? "").trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) { await set(r.id, "no_email"); continue; }
    const lang = String(r.guest_language ?? "en").slice(0, 2).toLowerCase();
    const line = await doorCodeLine({ pool, owner, bookingId: Number(r.booking_id), lang, unseal, now });
    if (!line) { await set(r.id, "skipped"); continue; }
    if (!(await pool.query(`UPDATE door_codes SET resend_state='sending',updated_at=$3 WHERE owner_id=$1 AND id=$2 AND (resend_state='pending' OR (resend_state='sending' AND updated_at<$4))`, [owner, r.id, now, now - RESEND_STUCK])).rowCount) continue;
    try { await sendEmail(to, `${doorCodeTitle(lang)} · ${String(r.reference ?? r.booking_id)}`, line.text, { lang: texts[lang] ? lang : "en" }); } catch (e) {
      await set(r.id, "failed", ",error=$4", [`resend: ${errText(e)}`]);
      continue;
    }
    await set(r.id, "sent", ",sent_at=$4", [now]);
    n++;
  }
  return n;
}

/** The cron step. Returns null when door codes are off and nothing is active. */
export async function runDoorCodes({ pool, owner, tuya, getToken, seal, unseal = null, sendEmail = null, fetchFn = fetch, now = Date.now(), bookingIds = null, by = "automation" }) {
  const clock = clockFrom(now);
  const settings = await lockSettings(pool, owner);
  const codes = (await pool.query(`SELECT id,booking_id,room_id,device_id,stay_key,mode,valid_from,valid_to,tuya_password_id,manual FROM door_codes WHERE owner_id=$1 AND purpose='booking' AND status='active' AND ($2::bigint[] IS NULL OR booking_id=ANY($2::bigint[]))`, [owner, bookingIds])).rows;
  // 3rd review: a failed manual remake whose stay is over (cancelled, checked out, ended) is cleaned up, so it is not
  // kept open for ever (it held runDoorCodes awake with codes off)
  await pool.query(`DELETE FROM door_codes f WHERE f.owner_id=$1 AND f.purpose='booking' AND f.status='failed' AND f.manual=1
    AND NOT EXISTS (SELECT 1 FROM bookings b WHERE b.owner_id=f.owner_id AND b.id=f.booking_id AND b.status IN ('confirmed','checked_in') AND left(b.check_out,10) >= $2)`, [owner, athensDay(now)]).catch(() => {});
  const anyOpen = Number((await pool.query(`SELECT count(*)::int n FROM door_codes WHERE owner_id=$1 AND (status IN ('active','withdrawing','pending','uncertain') OR (status='failed' AND manual=1))`, [owner])).rows[0]?.n ?? 0);
  if (!settings.enabled && !anyOpen) return null;
  const locks = (await pool.query(`SELECT device_id,room_id,enabled,online FROM smart_locks WHERE owner_id=$1`, [owner])).rows;
  const today = athensDay(now);
  const bookings = (await pool.query(
    `SELECT id,reference,status,room_id,check_in,check_out FROM bookings WHERE owner_id=$1 AND ($3::bigint[] IS NULL OR id=ANY($3::bigint[]))
       AND (id=ANY($2::bigint[]) OR (status IN ('confirmed','checked_in') AND check_out>=$4 AND check_in<=$5))`,
    [owner, codes.map((c) => Number(c.booking_id)), bookingIds, today, new Date(Date.parse(`${today}T00:00:00Z`) + (settings.leadDays + 1) * DAY).toISOString().slice(0, 10)],
  )).rows;
  const { inTime, outTime } = await hotelTimes(pool, owner, settings);
  // review 26/12/2026 (2nd): a manual code whose remake failed (the old one already withdrawn) is retried even with
  // automatic codes off / beyond the lead time
  const manualRetry = (await pool.query(`SELECT DISTINCT booking_id FROM door_codes f WHERE owner_id=$1 AND purpose='booking' AND status='failed' AND manual=1 AND booking_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM door_codes a WHERE a.owner_id=f.owner_id AND a.booking_id=f.booking_id AND a.purpose='booking' AND a.status='active') AND ($2::bigint[] IS NULL OR booking_id=ANY($2::bigint[]))`, [owner, bookingIds])).rows.map((r) => Number(r.booking_id));
  let bookingsAll = bookings;
  const missing = manualRetry.filter((id) => !bookings.some((b) => Number(b.id) === id));
  if (missing.length) bookingsAll = [...bookings, ...(await pool.query(`SELECT id,reference,status,room_id,check_in,check_out FROM bookings WHERE owner_id=$1 AND id=ANY($2::bigint[]) AND status IN ('confirmed','checked_in')`, [owner, missing])).rows];
  const plan = doorCodePlan({ bookings: bookingsAll, codes, locks, settings, today, now, inTime, outTime, manualRetry });
  const out = { issued: 0, replaced: 0, revoked: 0, expired: 0, failed: 0, waiting: 0, kept: 0, resent: 0 };
  const api = tuya ? tuyaApi({ pool, owner, tuya, getToken, fetchFn }) : null;
  // review 26/12/2026 (2nd): a run for some bookings (syncBookingDoorCodeSoon, outside the cron lease) touches only theirs
  out.expired = await expireCodes({ pool, owner, api, now, bookingIds });
  await retryWithdrawals({ pool, owner, api, now, bookingIds });
  await resolveUncertain({ pool, owner, api, now, bookingIds });
  // hotel times changed: the code is kept (it covers the new times, or the stay has started — flagged for staff)
  for (const x of plan.keep) {
    await pool.query(`UPDATE door_codes SET stay_key=$3,updated_at=$4,note=CASE WHEN $5 OR note LIKE '%times_changed%' THEN note WHEN note='' THEN 'times_changed' ELSE note||' · times_changed' END WHERE owner_id=$1 AND id=$2 AND status='active'`,
      [owner, x.code.id, x.stayKey, now, x.covered]);
    out.kept++;
  }
  const work = plan.create.length + plan.replace.length + plan.revoke.length;
  if (work && !api) { out.failed = work; out.error = "TUYA_NOT_SET_UP"; return out; }
  const count = (r, ok) => { if (r === "issued") out[ok]++; else if (r === "failed" || r === "uncertain") out.failed++; else if (r === "backoff") out.waiting++; };
  for (const x of plan.revoke) { const r = await revokeOne({ pool, owner, api, seal, code: x.code, reason: x.reason, now }); if (r === "failed") out.failed++; else if (r !== "skip") out.revoked++; }
  for (const x of plan.replace) count(await issueForBooking({ pool, owner, api, seal, settings, item: x, replacing: true, now, clock, by, manual: x.manual }), "replaced");
  for (const x of plan.create) count(await issueForBooking({ pool, owner, api, seal, settings, item: x, replacing: false, now, clock, by, manual: Boolean(x.manual) }), "issued");
  if (sendEmail && unseal) out.resent = await resendCodes({ pool, owner, unseal, sendEmail, now, bookingIds });
  // retention: a code that ended a month ago is not kept (not even encrypted)
  await pool.query(`UPDATE door_codes SET code_encrypted='',clear_code_encrypted='' WHERE owner_id=$1 AND status<>'active' AND GREATEST(updated_at,COALESCE(valid_to,0))<$2 AND (code_encrypted<>'' OR clear_code_encrypted<>'')`, [owner, now - 30 * DAY]);
  return out;
}

/**
 * Staff «Νέος κωδικός» on a reservation: remake the code now (online: the old one is deleted). Review 26/12/2026: the
 * code is `manual` — the cron keeps it even when automatic codes are off / the arrival is beyond the lead time.
 */
export async function regenerateForBooking({ pool, owner, tuya, getToken, seal, unseal = null, sendEmail = null, fetchFn = fetch, bookingId, by, now = Date.now() }) {
  const clock = clockFrom(now);
  const settings = await lockSettings(pool, owner);
  const b = (await pool.query(`SELECT id,reference,status,room_id,check_in,check_out FROM bookings WHERE owner_id=$1 AND id=$2`, [owner, bookingId])).rows[0];
  if (!b) return { error: "NOT_FOUND" };
  if (!["confirmed", "checked_in"].includes(String(b.status))) return { error: "NOT_ACTIVE" };
  const locks = (await pool.query(`SELECT device_id,room_id,enabled,online FROM smart_locks WHERE owner_id=$1`, [owner])).rows;
  const { inTime, outTime } = await hotelTimes(pool, owner, settings);
  const plan = doorCodePlan({ bookings: [b], codes: [], locks, settings: { ...settings, enabled: true, leadDays: 60 }, today: athensDay(now), now, inTime, outTime });
  const item = plan.create[0];
  if (!item) return { error: "NO_LOCK" };
  if (!tuya) return { error: "TUYA_NOT_SET_UP" };
  const api = tuyaApi({ pool, owner, tuya, getToken, fetchFn });
  await resolveUncertain({ pool, owner, api, now, bookingId: Number(b.id) });
  const r = await issueForBooking({ pool, owner, api, seal, settings, item, replacing: true, now, clock, by, force: true, manual: true });
  if (r === "issued" && sendEmail && unseal) await resendCodes({ pool, owner, unseal, sendEmail, now, bookingIds: [Number(b.id)] });
  return r === "issued" ? { ok: true } : { error: r === "uncertain" ? "TUYA_UNCERTAIN" : "TUYA_FAILED" };
}

/**
 * The owner's one-door test: kind «now» = a code valid from now for (at least) 30 minutes; kind «future» = a code
 * that starts only in 1–2 hours, so trying it now must be REFUSED by the lock (the «εκτός ισχύος» check).
 */
export async function createTestCode({ pool, owner, tuya, getToken, seal, fetchFn = fetch, deviceId, kind, by, now = Date.now() }) {
  if (!tuya) return { error: "TUYA_NOT_SET_UP" };
  const lock = (await pool.query(`SELECT device_id,room_id,online FROM smart_locks WHERE owner_id=$1 AND device_id=$2`, [owner, deviceId])).rows[0];
  if (!lock) return { error: "NO_LOCK" };
  const settings = await lockSettings(pool, owner);
  const from = kind === "future" ? Math.ceil(now / HOUR) * HOUR + HOUR : now;
  const to = kind === "future" ? from + HOUR : now + 30 * 60_000;
  const api = tuyaApi({ pool, owner, tuya, getToken, fetchFn });
  // review 26/12/2026 (2nd): under the lock's test advisory lock, so resolveUncertain never deletes a test password
  // whose request is still running
  return inTx(pool, codeLockKey(owner, null, deviceId), () => testCodeLocked({ pool, owner, api, seal, lock, deviceId, kind, by, from, to, settings, clock: clockFrom(now), now }));
}

async function testCodeLocked({ pool, owner, api, seal, lock, deviceId, kind, by, from, to, settings, clock, now }) {
  const track = tracker(pool, owner, { bookingId: null, roomId: lock.room_id, deviceId, purpose: "test", stayKey: kind, by: String(by) }, clock);
  track.used = await onlineUsed(pool, owner, deviceId);
  let made;
  try { made = await issueCode(api, lock, from, to, kind === "future" ? "PMS test (future)" : "PMS test", settings.onlineDigits, track); } catch (e) {
    await pool.query(`INSERT INTO door_codes(owner_id,room_id,device_id,purpose,mode,status,error,stay_key,created_by,created_at,updated_at) VALUES($1,$2,$3,'test',$4,'failed',$5,$6,$7,$8,$8)`,
      [owner, lock.room_id, deviceId, Number(lock.online) === 1 ? "online" : "offline", errText(e), kind, String(by), now]);
    return { error: errText(e) };
  }
  const r = await pool.query(`INSERT INTO door_codes(owner_id,room_id,device_id,purpose,mode,status,code_encrypted,tuya_password_id,stay_key,valid_from,valid_to,note,created_by,created_at,updated_at)
    VALUES($1,$2,$3,'test',$4,'active',$5,$6,$7,$8,$9,$10,$11,$12,$12) RETURNING id`,
    [owner, lock.room_id, deviceId, made.mode, seal(made.code), made.passwordId, kind, made.from, made.to, made.note ?? "", String(by), now]);
  if (made.marker) await pool.query(`DELETE FROM door_codes WHERE owner_id=$1 AND id=$2`, [owner, made.marker]);
  return { ok: true, id: Number(r.rows[0].id), code: made.code, mode: made.mode, from: made.from, to: made.to, note: made.note ?? "" };
}

// ---------- locks, lock state, open logs ----------

/** Read the project's locks from Tuya and store them (name, online, battery, data point names, state changes). */
export async function syncLocks({ pool, owner, tuya, getToken, fetchFn = fetch, now = Date.now(), addDeviceId = null }) {
  if (!tuya) return { error: "TUYA_NOT_SET_UP", locks: 0 };
  const api = tuyaApi({ pool, owner, tuya, getToken, fetchFn });
  const found = [];
  let listError = "";
  try {
    let last = "";
    for (let page = 0; page < 10; page++) {
      const r = await api.call(LOCK_API.devices(last));
      const list = Array.isArray(r?.devices) ? r.devices : Array.isArray(r?.list) ? r.list : Array.isArray(r) ? r : [];
      for (const d of list) if (isLockCategory(d?.category)) found.push(lockFromDevice(d));
      if (!r?.has_more || !r?.last_row_key || r.last_row_key === last) break;
      last = String(r.last_row_key);
    }
  } catch (e) { listError = errText(e); }
  // locks added by id (or the list failing): read each one
  const known = (await pool.query(`SELECT device_id,state_json,room_id FROM smart_locks WHERE owner_id=$1`, [owner])).rows;
  const ids = [...known.map((k) => String(k.device_id)), ...(addDeviceId ? [String(addDeviceId)] : [])];
  let addError = "";
  for (const id of ids) {
    if (found.some((f) => f.deviceId === id)) continue;
    try {
      const d = await api.call(LOCK_API.device(id));
      // review 26/12/2026: a device id that is not a door lock (plug, sensor, safe…) is never stored as one
      if (!looksLikeLock(d)) { if (id === addDeviceId) addError = "NOT_A_LOCK"; else await pool.query(`UPDATE smart_locks SET error='NOT_A_LOCK',updated_at=$3 WHERE owner_id=$1 AND device_id=$2`, [owner, id, now]); continue; }
      found.push(lockFromDevice(d));
    } catch (e) {
      if (id === addDeviceId) addError = errText(e);
      else await pool.query(`UPDATE smart_locks SET error=$3,updated_at=$4 WHERE owner_id=$1 AND device_id=$2`, [owner, id, errText(e), now]);
    }
  }
  let events = 0;
  for (const l of found) {
    if (!l.deviceId) continue;
    const prev = known.find((k) => String(k.device_id) === l.deviceId);
    const state = lockStateFrom(l.status);
    await pool.query(`INSERT INTO smart_locks(owner_id,device_id,name,category,online,battery,battery_state,dp_codes,state_json,synced_at,error,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'',$10)
      ON CONFLICT(owner_id,device_id) DO UPDATE SET name=$3,category=$4,online=$5,battery=$6,battery_state=$7,dp_codes=$8,state_json=$9,synced_at=$10,error='',updated_at=$10`,
      [owner, l.deviceId, l.name, l.category, l.online ? 1 : 0, l.battery, l.batteryState, JSON.stringify(l.dpCodes), JSON.stringify(state), now]);
    for (const ev of stateEvents(parse(prev?.state_json, null), state, now)) {
      const r = await pool.query(`INSERT INTO lock_events(owner_id,device_id,room_id,event_key,kind,happened_at,approx,imported_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(owner_id,device_id,event_key) DO NOTHING`,
        [owner, l.deviceId, prev?.room_id ?? null, `state|${ev.kind}|${ev.at}`, ev.kind, ev.at, ev.approx ? 1 : 0, now]);
      events += r.rowCount ?? 0;
    }
  }
  return { locks: found.length, events, error: addError || listError || undefined };
}

/** Who an unlock was: a named identity (staff), the booking / test whose code it was, else Tuya's own name. */
export function attribute(entry, idents, codes) {
  const id = idents.find((x) => x.unlock_family === familyOf(entry.method) && String(x.unlock_id) === entry.unlockId);
  if (id) return { who: String(id.label), staffUserId: id.staff_user_id ? Number(id.staff_user_id) : null, bookingId: null, codeId: null, byTime: false };
  if (entry.method === "temp_code" || entry.method === "offline_code") {
    const exact = entry.unlockId ? codes.find((c) => c.tuya_password_id && String(c.tuya_password_id) === entry.unlockId) : null;
    // UNVERIFIED which id an offline code reports: by time when exactly one booking code of this lock covered it
    const covering = codes.filter((c) => c.purpose === "booking" && Number(c.valid_from) <= entry.at && entry.at <= Number(c.valid_to));
    const c = exact ?? (covering.length === 1 ? covering[0] : null);
    if (c) return { who: c.purpose === "test" ? "PMS test" : String(c.reference ?? ""), staffUserId: null, bookingId: c.booking_id ? Number(c.booking_id) : null, codeId: Number(c.id), byTime: !exact };
  }
  return { who: entry.nick, staffUserId: null, bookingId: null, codeId: null, byTime: false };
}

/**
 * Import the open logs of the rooms' locks (last 3 days, idempotent by event key). Without a gateway the logs reach
 * Tuya only when someone's phone syncs with the lock over Bluetooth — late or missing. Then the estimated exits.
 */
export async function importLockLogs({ pool, owner, tuya, getToken, fetchFn = fetch, now = Date.now() }) {
  if (!tuya) return { error: "TUYA_NOT_SET_UP", imported: 0 };
  const api = tuyaApi({ pool, owner, tuya, getToken, fetchFn });
  const locks = (await pool.query(`SELECT device_id,room_id FROM smart_locks WHERE owner_id=$1 AND room_id IS NOT NULL`, [owner])).rows;
  const idents = (await pool.query(`SELECT device_id,unlock_family,unlock_id,label,staff_user_id FROM lock_identities WHERE owner_id=$1`, [owner])).rows;
  let imported = 0, failed = 0;
  for (const l of locks) {
    const codes = (await pool.query(`SELECT c.id,c.booking_id,c.purpose,c.tuya_password_id,c.valid_from,c.valid_to,b.reference FROM door_codes c LEFT JOIN bookings b ON b.owner_id=c.owner_id AND b.id=c.booking_id
      WHERE c.owner_id=$1 AND c.device_id=$2 AND c.status NOT IN ('failed','pending','uncertain','resolved') AND c.valid_to>$3`, [owner, l.device_id, now - 10 * DAY])).rows;
    const mine = idents.filter((x) => String(x.device_id) === String(l.device_id));
    try {
      for (let page = 1; page <= 3; page++) {
        const r = await api.call(LOCK_API.openLogs(l.device_id, now - 3 * DAY, now, page));
        const entries = parseOpenLogs(r);
        for (const e of entries) {
          const a = attribute(e, mine, codes);
          const ins = await pool.query(`INSERT INTO lock_events(owner_id,device_id,room_id,event_key,kind,happened_at,method,unlock_id,who,booking_id,staff_user_id,door_code_id,approx,imported_at)
            VALUES($1,$2,$3,$4,'entry',$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT(owner_id,device_id,event_key) DO NOTHING`,
            [owner, l.device_id, l.room_id, e.key, e.at, e.method, e.unlockId, a.who, a.bookingId, a.staffUserId, a.codeId, a.byTime ? 1 : 0, now]);
          imported += ins.rowCount ?? 0;
        }
        const total = Number(r?.total ?? 0);
        if (entries.length < 50 || (total && page * 50 >= total)) break;
      }
      await pool.query(`UPDATE smart_locks SET logs_synced_at=$3 WHERE owner_id=$1 AND device_id=$2`, [owner, l.device_id, now]);
    } catch (e) {
      failed++;
      await pool.query(`UPDATE smart_locks SET error=$3,updated_at=$4 WHERE owner_id=$1 AND device_id=$2`, [owner, l.device_id, `logs: ${errText(e)}`, now]);
    }
  }
  await estimateExits(pool, owner, now);
  return { imported, failed };
}

/**
 * «Εκτιμώμενη έξοδος (αισθητήρας)»: leaving from inside is usually not logged by the lock. For the latest entry of a
 * room (last 24 h, no later entry): the presence sensor's last «someone» reading after it, once the room reads empty.
 */
export async function estimateExits(pool, owner, now = Date.now()) {
  const rows = (await pool.query(`SELECT e.id,e.happened_at,a.presence_motion_at,a.presence_empty_at FROM lock_events e
      JOIN room_ac_devices a ON a.owner_id=e.owner_id AND a.room_id=e.room_id
     WHERE e.owner_id=$1 AND e.kind='entry' AND e.happened_at>$2 AND COALESCE(a.presence_device_id,'')<>''
       AND NOT EXISTS (SELECT 1 FROM lock_events n WHERE n.owner_id=e.owner_id AND n.room_id=e.room_id AND n.kind='entry' AND n.happened_at>e.happened_at)`, [owner, now - DAY])).rows;
  let n = 0;
  for (const r of rows) {
    const motion = Number(r.presence_motion_at ?? 0), empty = Number(r.presence_empty_at ?? 0);
    if (motion >= Number(r.happened_at) && empty > motion) { await pool.query(`UPDATE lock_events SET exit_estimated_at=$3 WHERE owner_id=$1 AND id=$2`, [owner, r.id, motion]); n++; }
  }
  return n;
}

// ---------- the code for the guest ----------

const texts = {
  el: { line: (room, code, from, to) => `Κωδικός πόρτας δωματίου ${room}: ${code} (ισχύει από ${from} έως ${to}). Πληκτρολογήστε τον στο πληκτρολόγιο της κλειδαριάς.`, title: "Κωδικός πόρτας" },
  en: { line: (room, code, from, to) => `Door code for room ${room}: ${code} (valid from ${from} to ${to}). Enter it on the lock's keypad.`, title: "Door code" },
  fr: { line: (room, code, from, to) => `Code de la porte de la chambre ${room} : ${code} (valable du ${from} au ${to}). Saisissez-le sur le clavier de la serrure.`, title: "Code de la porte" },
  de: { line: (room, code, from, to) => `Türcode für Zimmer ${room}: ${code} (gültig von ${from} bis ${to}). Geben Sie ihn am Tastenfeld des Schlosses ein.`, title: "Türcode" },
  it: { line: (room, code, from, to) => `Codice della porta della camera ${room}: ${code} (valido dal ${from} al ${to}). Digitalo sulla tastiera della serratura.`, title: "Codice della porta" },
  es: { line: (room, code, from, to) => `Código de la puerta de la habitación ${room}: ${code} (válido del ${from} al ${to}). Introdúzcalo en el teclado de la cerradura.`, title: "Código de la puerta" },
};
const locales = { el: "el-GR", en: "en-GB", fr: "fr-FR", de: "de-DE", it: "it-IT", es: "es-ES" };
export const doorCodeTitle = (lang) => (texts[lang] ?? texts.en).title;
const when = (ms, lang) => new Intl.DateTimeFormat(locales[lang] ?? "en-GB", { timeZone: "Europe/Athens", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(Number(ms)));

/**
 * The booking's active code as a sentence in the guest's language, or null. Review 26/12/2026: only a code made for
 * the booking's CURRENT room, that room's lock and its CURRENT dates (stay_key) — after a move / date change, until
 * the new code exists, nothing is shown or sent (never a code for another door or other dates).
 */
export async function doorCodeLine({ pool, owner, bookingId, lang, unseal, now = Date.now() }) {
  const r = (await pool.query(`SELECT c.id,c.code_encrypted,c.valid_from,c.valid_to,r.code AS room FROM door_codes c
     JOIN bookings b ON b.owner_id=c.owner_id AND b.id=c.booking_id AND b.status IN ('confirmed','checked_in') AND b.room_id=c.room_id
     JOIN smart_locks l ON l.owner_id=c.owner_id AND l.room_id=b.room_id AND l.device_id=c.device_id
     LEFT JOIN rooms r ON r.owner_id=c.owner_id AND r.id=c.room_id
     WHERE c.owner_id=$1 AND c.booking_id=$2 AND c.purpose='booking' AND c.status='active' AND c.valid_to>$3
       AND split_part(c.stay_key,'|',1)=b.room_id::text AND split_part(c.stay_key,'|',3)=left(b.check_in,10) AND split_part(c.stay_key,'|',4)=left(b.check_out,10)`, [owner, bookingId, now])).rows[0];
  if (!r?.code_encrypted) return null;
  let code;
  try { code = unseal(String(r.code_encrypted)); } catch { return null; }
  const l = texts[lang] ? lang : "en";
  return { id: Number(r.id), text: texts[l].line(String(r.room ?? ""), code, when(r.valid_from, l), when(r.valid_to, l)), code, room: String(r.room ?? ""), from: Number(r.valid_from), to: Number(r.valid_to) };
}

/** For the automatic messages: {{doorCode}} where the template has it, else (setting on) added at the end. */
export async function doorCodeForMessage({ pool, owner, bookingId, lang, unseal, now = Date.now() }) {
  const s = await lockSettings(pool, owner);
  const line = await doorCodeLine({ pool, owner, bookingId, lang, unseal, now });
  // review 26/12/2026 (2nd): the id of the code in the message, so exactly that code is marked sent
  return line ? { id: line.id, text: line.text, append: s.includeInEmail } : null;
}
/** After a message carrying the code was sent: that exact code (still active) is marked sent — never whichever is active now. */
export const markMessageDoorCodeSent = (pool, owner, door, at = Date.now()) => (door?.id ? pool.query(`UPDATE door_codes SET sent_at=$3 WHERE owner_id=$1 AND id=$2 AND purpose='booking' AND status='active'`, [owner, door.id, at]) : Promise.resolve(null));
export const withDoorCode = (body, door) => (door?.append && door.text && !String(body).includes("{{doorCode}}") ? `${body}\n\n{{doorCode}}` : String(body));
