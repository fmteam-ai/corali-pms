// Owner 26/12/2026 («Ειδοποιήσεις ξενοδοχείου»): the hotel learns at once of every new booking, change, cancellation,
// payment problem, refund due and unfinished online booking — by e-mail to the addresses the owner entered in the PMS and,
// only if the owner switched it on (each message costs money with Meta), by WhatsApp (`hotel_booking_alert`, Greek,
// sent only once Meta approved it) to numbers other than the WhatsApp Business sender.
//
// Transactional outbox: the change's own transaction writes one `hotel_alerts` row (inside a SAVEPOINT, so a problem
// here can never undo or delay the booking); the message cron (scripts/run-message-automations.mjs) sends it. The
// unique (owner, dedupe_key) makes every event + booking + change one alert, however often the code path runs.
// Shared by the Next.js side (lib/hotel-alerts.ts) and the cron scripts (.mjs).

export const HOTEL_ALERT_EVENTS = ["new_booking", "booking_modified", "booking_cancelled", "payment_failed", "refund_due", "abandoned_booking"];
export const HOTEL_ALERT_LABELS = {
  new_booking: "Νέα κράτηση",
  booking_modified: "Αλλαγή κράτησης",
  booking_cancelled: "Ακύρωση κράτησης",
  payment_failed: "Πρόβλημα πληρωμής",
  refund_due: "Οφειλόμενη επιστροφή χρημάτων",
  abandoned_booking: "Μη ολοκληρωμένη online κράτηση",
};
export const HOTEL_ALERT_SOURCES = { online: "Online (booking engine)", reception: "Ρεσεψιόν", ota: "OTA", guest: "Ο επισκέπτης (Η κράτησή μου)", system: "Αυτόματα (σύστημα)" };
export const HOTEL_ALERT_TEMPLATE = "hotel_booking_alert";
export const ABANDONED_DEFAULT_MINUTES = 10;
// review 26/12/2026: an alert nobody received yet is retried with a growing pause (attempts × 2′: 2′, 4′ … 14′, about an
// hour over 8 attempts) before it is marked «failed» — a Meta / SMTP outage of a few minutes never loses it
const MAX_RECIPIENTS = 5, MAX_ATTEMPTS = 8, RETRY_STEP_MS = 2 * 60_000, STALE_PROCESSING_MS = 10 * 60_000, MAX_AGE_MS = 2 * 86400_000;
const OTA = /booking|expedia|airbnb|agoda|hotels\.?com|trip\.?com|ota|channel/i;

const parse = (v, fallback) => { try { const x = JSON.parse(String(v ?? "")); return x ?? fallback; } catch { return fallback; } };
const EMAIL = /^[^\s@<>"',;]{1,64}@[^\s@<>"',;]{1,190}\.[a-z]{2,24}$/i;
/** A WhatsApp number as digits only (country code included, 10–15 digits), or "" when it is not one. */
export function phoneDigits(v) { const d = String(v ?? "").replace(/[\s().-]/g, "").replace(/^00/, "+"); return /^\+?\d{10,15}$/.test(d) ? d.replace(/\D/g, "") : ""; }

/** The stored settings with their defaults: e-mail on (once an address is set), WhatsApp OFF, every event on, unpaid-booking reminder on after 10′. */
export function normalizeNoticeSettings(row) {
  const r = row && typeof row === "object" ? row : {};
  const ev = parse(r.events_json, {});
  const events = Object.fromEntries(HOTEL_ALERT_EVENTS.map((e) => [e, ev && typeof ev === "object" && e in ev ? Boolean(ev[e]) : true]));
  const list = (v) => (Array.isArray(parse(v, [])) ? parse(v, []) : []).map((x) => String(x ?? "").trim()).filter(Boolean);
  const minutes = Number(r.abandoned_minutes ?? ABANDONED_DEFAULT_MINUTES);
  return {
    emails: list(r.emails_json).filter((x) => EMAIL.test(x)).slice(0, MAX_RECIPIENTS),
    whatsapp: list(r.whatsapp_json).map(phoneDigits).filter(Boolean).slice(0, MAX_RECIPIENTS),
    events,
    emailEnabled: r.email_enabled === undefined || r.email_enabled === null ? true : Number(r.email_enabled) === 1,
    whatsappEnabled: Number(r.whatsapp_enabled ?? 0) === 1,
    abandonedEnabled: r.abandoned_enabled === undefined || r.abandoned_enabled === null ? true : Number(r.abandoned_enabled) === 1,
    abandonedMinutes: Number.isFinite(minutes) && minutes >= 5 && minutes <= 120 ? Math.round(minutes) : ABANDONED_DEFAULT_MINUTES,
  };
}

/**
 * Checks a settings form: addresses and numbers, at most 5 each; WhatsApp on needs a number; a number equal to the
 * WhatsApp Business sender (`senderNumber`, digits; empty when unknown) is refused — WhatsApp does not deliver a message
 * from a number to itself. Returns { ok: true, value } (normalized) or { ok: false, error, field? }.
 */
export function validateNoticeSettings(input, { senderNumber = "" } = {}) {
  const i = input && typeof input === "object" ? input : {};
  const emails = (Array.isArray(i.emails) ? i.emails : []).map((x) => String(x ?? "").trim()).filter(Boolean);
  const numbers = (Array.isArray(i.whatsapp) ? i.whatsapp : []).map((x) => String(x ?? "").trim()).filter(Boolean);
  if (emails.length > MAX_RECIPIENTS || numbers.length > MAX_RECIPIENTS) return { ok: false, error: "TOO_MANY_RECIPIENTS" };
  const badEmail = emails.find((x) => !EMAIL.test(x));
  if (badEmail) return { ok: false, error: "INVALID_EMAIL", field: badEmail };
  const badPhone = numbers.find((x) => !phoneDigits(x) || !/^\s*(\+|00)/.test(x));
  if (badPhone) return { ok: false, error: "INVALID_WHATSAPP_NUMBER", field: badPhone };
  const digits = [...new Set(numbers.map(phoneDigits))];
  const sender = String(senderNumber ?? "").replace(/\D/g, "");
  const same = sender && digits.find((d) => d === sender);
  if (same) return { ok: false, error: "WHATSAPP_SAME_AS_SENDER", field: same };
  const whatsappEnabled = Boolean(i.whatsappEnabled);
  if (whatsappEnabled && !digits.length) return { ok: false, error: "WHATSAPP_NUMBER_REQUIRED" };
  const minutes = Number(i.abandonedMinutes ?? ABANDONED_DEFAULT_MINUTES);
  if (!Number.isInteger(minutes) || minutes < 5 || minutes > 120) return { ok: false, error: "INVALID_MINUTES" };
  const ev = i.events && typeof i.events === "object" ? i.events : {};
  return { ok: true, value: {
    emails: [...new Set(emails.map((x) => x.toLowerCase()))], whatsapp: digits,
    events: Object.fromEntries(HOTEL_ALERT_EVENTS.map((e) => [e, e in ev ? Boolean(ev[e]) : true])),
    emailEnabled: i.emailEnabled === undefined ? true : Boolean(i.emailEnabled), whatsappEnabled,
    abandonedEnabled: i.abandonedEnabled === undefined ? true : Boolean(i.abandonedEnabled), abandonedMinutes: minutes,
  } };
}

export async function loadNoticeSettings(q, owner) {
  const r = await q.query(`SELECT * FROM booking_notice_settings WHERE owner_id=$1`, [owner]).catch(() => ({ rows: [] }));
  return normalizeNoticeSettings(r.rows[0] ?? null);
}

/** Whether an event reaches someone: e-mail with an address, or WhatsApp switched on with a number. */
export function noticeChannels(s, event) {
  if (!s.events[event]) return { email: false, whatsapp: false };
  return { email: s.emailEnabled && s.emails.length > 0, whatsapp: s.whatsappEnabled && s.whatsapp.length > 0 };
}

/** True when the hotel's e-mail notifications cover `event` (older plain mails to the SMTP sender address are then not sent twice). */
export async function hotelAlertsCover(q, owner, event) { return noticeChannels(await loadNoticeSettings(q, owner), event).email; }

/** Where a booking came from, by its channel: «ota» for channel-manager bookings, else the caller's own source. */
export function bookingSource(channel, fallback = "reception") { return OTA.test(String(channel ?? "")) && !/^direct$/i.test(String(channel ?? "")) ? "ota" : fallback; }

async function bookingSnapshot(q, owner, bookingId) {
  const r = await q.query(
    `SELECT b.id,b.reference,b.guest_name,b.check_in,b.check_out,b.status,b.total_cents,b.balance_cents,b.channel,b.adults,b.children,b.room_id,b.version,
            r.code AS room_code,COALESCE(NULLIF(rc.name_el,''),r.room_type,b.external_room_type) AS room_type
       FROM bookings b LEFT JOIN rooms r ON r.id=b.room_id AND r.owner_id=b.owner_id LEFT JOIN room_categories rc ON rc.id=r.category_id AND rc.owner_id=b.owner_id
      WHERE b.owner_id=$1 AND b.id=$2`, [owner, bookingId]);
  const b = r.rows[0];
  if (!b) return null;
  return { reference: String(b.reference ?? ""), guest: String(b.guest_name ?? ""), checkIn: String(b.check_in ?? ""), checkOut: String(b.check_out ?? ""), status: String(b.status ?? ""),
    totalCents: Number(b.total_cents ?? 0), balanceCents: Number(b.balance_cents ?? 0), channel: String(b.channel ?? ""), adults: Number(b.adults ?? 0), children: Number(b.children ?? 0),
    roomId: b.room_id === null || b.room_id === undefined ? null : Number(b.room_id), room: [b.room_code, b.room_type].filter((x) => x && String(x).trim()).join(" · "),
    version: b.version === null || b.version === undefined ? null : Number(b.version) };
}

async function sessionSnapshot(q, owner, sessionId) {
  const r = await q.query(`SELECT id,guest_first_name,guest_last_name,guest_email,check_in,check_out,total_cents,payable_cents,room_key,guests,children,status FROM booking_sessions WHERE owner_id=$1 AND id=$2`, [owner, sessionId]);
  const s = r.rows[0];
  if (!s) return null;
  return { reference: `#${s.id}`, guest: `${s.guest_first_name ?? ""} ${s.guest_last_name ?? ""}`.trim(), email: String(s.guest_email ?? ""), checkIn: String(s.check_in ?? ""), checkOut: String(s.check_out ?? ""),
    status: String(s.status ?? ""), totalCents: Number(s.total_cents ?? 0), balanceCents: Number(s.total_cents ?? 0), payableCents: Number(s.payable_cents ?? s.total_cents ?? 0), adults: Number(s.guests ?? 0), children: Number(s.children ?? 0), room: String(s.room_key ?? "") };
}

/**
 * Writes the alert (once per event + booking/session + change). `changeKey` names the change; without one the
 * booking's state after the change is used (dates, room, guests, total), so the same change is one alert while a later,
 * different change is another. `keyVersion` adds the booking's version (bumped by every change) to the key: the same
 * event retried is still one alert, while cancel → reinstate → cancel or A → B → A → B is one alert per event — the
 * default for a cancellation or a change without a `changeKey`. Runs inside the caller's transaction (a SAVEPOINT keeps a failure here from aborting it)
 * or on a pool. Never throws: returns the new row's id, 0 for a duplicate or an event nobody receives, null on error.
 */
export async function queueHotelAlert(q, owner, { event, bookingId = null, sessionId = null, actorLabel = "", source = "", details = {}, changeKey = null, keyVersion = null }, { now = Date.now(), log = console, inTransaction = true } = {}) {
  if (!HOTEL_ALERT_EVENTS.includes(event) || (!bookingId && !sessionId)) return 0;
  // in a transaction: a SAVEPOINT, so a failure here never aborts the caller's change (`inTransaction: false` on a pool)
  let savepoint = false;
  if (inTransaction) try { await q.query("SAVEPOINT hotel_alert"); savepoint = true; } catch { savepoint = false; }
  try {
    const settings = await loadNoticeSettings(q, owner);
    const ch = noticeChannels(settings, event);
    if (!ch.email && !ch.whatsapp) { if (savepoint) await q.query("RELEASE SAVEPOINT hotel_alert"); return 0; }
    const snap = bookingId ? await bookingSnapshot(q, owner, Number(bookingId)) : await sessionSnapshot(q, owner, Number(sessionId));
    if (!snap) { if (savepoint) await q.query("RELEASE SAVEPOINT hotel_alert"); return 0; }
    const state = changeKey ?? (event === "new_booking" ? "new" : event === "booking_cancelled" ? "cancelled" : event === "abandoned_booking" ? "abandoned" : [snap.checkIn, snap.checkOut, snap.roomId ?? snap.room, snap.adults, snap.children, snap.totalCents].join("|"));
    const versioned = (keyVersion ?? (changeKey === null && (event === "booking_cancelled" || event === "booking_modified"))) && bookingId && snap.version !== null && snap.version !== undefined;
    const dedupe = `${event}:${bookingId ? `b${bookingId}` : `s${sessionId}`}:${String(state).slice(0, 200)}${versioned ? `@v${snap.version}` : ""}`;
    const r = await q.query(
      `INSERT INTO hotel_alerts(owner_id,event,dedupe_key,booking_id,session_id,source,actor_label,details_json,status,attempts,delivered_json,created_at,updated_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,'pending',0,'[]',$9,$9) ON CONFLICT (owner_id,dedupe_key) DO NOTHING RETURNING id`,
      [owner, event, dedupe, bookingId ? Number(bookingId) : null, sessionId ? Number(sessionId) : null, String(source || "").slice(0, 40), String(actorLabel || "").slice(0, 120), JSON.stringify({ ...details, snapshot: snap }).slice(0, 20_000), now]);
    if (savepoint) await q.query("RELEASE SAVEPOINT hotel_alert");
    return r.rows[0] ? Number(r.rows[0].id) : 0;
  } catch (e) {
    if (savepoint) await q.query("ROLLBACK TO SAVEPOINT hotel_alert").catch(() => {});
    log.error?.("hotel alert not queued", event, e instanceof Error ? e.message : e);
    return null;
  }
}

const euro = (c) => new Intl.NumberFormat("el-GR", { style: "currency", currency: "EUR" }).format(Number(c || 0) / 100);
const dmy = (d) => (/^\d{4}-\d{2}-\d{2}$/.test(String(d)) ? `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}` : String(d ?? ""));
const oneLine = (v, max = 160) => String(v ?? "").replace(/[\r\n\t]+/g, " · ").replace(/ {2,}/g, " ").trim().slice(0, max) || "-";

/** The alert's text: e-mail subject + plain body, and the 7 WhatsApp parameters of `hotel_booking_alert`. */
export function composeHotelAlert(row, { pmsOrigin = "" } = {}) {
  const d = parse(row.details_json, {}) ?? {};
  const s = d.snapshot ?? {};
  const label = HOTEL_ALERT_LABELS[row.event] ?? row.event;
  const sourceLabel = row.source === "ota" ? `OTA${s.channel ? ` (${s.channel})` : ""}` : HOTEL_ALERT_SOURCES[row.source] ?? (row.source || "-");
  const who = [sourceLabel, row.actor_label].filter((x) => x && x !== "-").join(" · ");
  const dates = s.checkIn ? `${dmy(s.checkIn)} → ${dmy(s.checkOut)}` : "-";
  const paid = row.session_id && !row.booking_id ? 0 : Math.max(0, Number(s.totalCents ?? 0) - Number(s.balanceCents ?? 0));
  const amounts = row.event === "abandoned_booking" ? `Σύνολο ${euro(s.totalCents)} · προς πληρωμή ${euro(s.payableCents ?? s.totalCents)} · δεν πληρώθηκε`
    : row.event === "refund_due" ? `Επιστροφή ${euro(d.refundCents ?? 0)} · σύνολο ${euro(s.totalCents)}`
    : row.event === "payment_failed" ? `Οφειλή ${euro(d.amountCents ?? s.balanceCents)} · σύνολο ${euro(s.totalCents)}`
    // owner 27/12/2026: a cancelled / no-show booking owes nothing — never «υπόλοιπο X» as a debt
    : row.event === "booking_cancelled" || ["cancelled", "no_show"].includes(String(s.status ?? "")) ? `Σύνολο ${euro(s.totalCents)} · πληρωμένο ${euro(paid)} · ακυρωμένη κράτηση, δεν οφείλεται`
    : `Σύνολο ${euro(s.totalCents)} · πληρωμένο ${euro(paid)} · υπόλοιπο ${euro(s.balanceCents)}`;
  const guests = `${Number(s.adults ?? 0)} ενήλικες${Number(s.children ?? 0) ? ` + ${Number(s.children)} παιδιά` : ""}`;
  const origin = String(pmsOrigin || "").replace(/\/$/, "");
  const link = origin && row.booking_id ? `${origin}/pms/reservations/${row.booking_id}` : "";
  const lines = [
    `${label}`,
    "",
    `Κράτηση: ${s.reference || "-"}`,
    `Επισκέπτης: ${s.guest || "-"}${s.email ? ` (${s.email})` : ""}`,
    `Ημερομηνίες: ${dates}`,
    `Δωμάτιο: ${s.room || "-"}`,
    `Άτομα: ${guests}`,
    `Ποσά: ${amounts}`,
  ];
  if (d.old && (d.old.checkIn || d.old.room)) lines.push(`Πριν την αλλαγή: ${d.old.checkIn ? `${dmy(d.old.checkIn)} → ${dmy(d.old.checkOut)}` : ""}${d.old.room ? ` · ${d.old.room}` : ""}${d.old.totalCents !== undefined ? ` · ${euro(d.old.totalCents)}` : ""}`);
  if (d.reason) lines.push(`Αιτία: ${oneLine(d.reason, 300)}`);
  lines.push(`Πηγή: ${who || "-"}`);
  if (link) lines.push("", `Άνοιγμα στο PMS: ${link}`);
  const subject = `[Corali PMS] ${label} · ${s.reference || "-"} · ${oneLine(s.guest, 60)}`;
  const params = [label, s.reference, s.guest, dates, s.room, amounts, who].map((x) => oneLine(x));
  return { subject, text: lines.join("\n"), params };
}

/**
 * Sends the waiting alerts (the message cron, every minute). Claims rows with SKIP LOCKED (two runs never send the same
 * alert), remembers each recipient that got it (a retry never repeats one), up to 8 attempts with a growing pause;
 * alerts older than 2 days are dropped (a fixed setting must not flood the hotel with old news). WhatsApp only when
 * switched on, to numbers other than the sender, and only when `whatsappReady()` (Meta approved the template);
 * otherwise e-mail alone (asked once per run, only when an alert needs WhatsApp). «sent» only when somebody got it:
 * an alert that reached nobody (e-mail failing, WhatsApp not approved and no e-mail, Meta not answering) is retried and
 * finally «failed» with its error. A `whatsappReady()` that throws (Meta could not be read) is a temporary error, not
 * «not approved».
 * `send.email(to, subject, text)`, `send.whatsapp(digits, params)`.
 */
export async function deliverHotelAlerts({ pool, owner, send, whatsappReady = async () => false, senderNumber = "", pmsOrigin = "", now = Date.now(), log = console }) {
  const out = { sent: 0, retry: 0, failed: 0, expired: 0 };
  await pool.query(`UPDATE hotel_alerts SET status='expired',updated_at=$2 WHERE owner_id=$1 AND status IN ('pending','processing') AND created_at<$3`, [owner, now, now - MAX_AGE_MS]).then((r) => { out.expired = r.rowCount ?? 0; });
  const claimed = (await pool.query(
    `UPDATE hotel_alerts SET status='processing',attempts=attempts+1,updated_at=$2 WHERE id IN (
       SELECT id FROM hotel_alerts WHERE owner_id=$1 AND attempts<$4 AND ((status='pending' AND (attempts=0 OR updated_at<=$2::bigint-attempts*$5::bigint)) OR (status='processing' AND updated_at<$3)) ORDER BY id LIMIT 20 FOR UPDATE SKIP LOCKED)
     RETURNING *`, [owner, now, now - STALE_PROCESSING_MS, MAX_ATTEMPTS, RETRY_STEP_MS])).rows;
  if (!claimed.length) return out;
  const settings = await loadNoticeSettings(pool, owner);
  let sender = String(senderNumber ?? "").replace(/\D/g, "");
  let ready = null, readyError = "";
  for (const row of claimed) {
    const ch = noticeChannels(settings, row.event);
    const done = new Set(parse(row.delivered_json, []));
    const msg = composeHotelAlert(row, { pmsOrigin });
    const errors = [];
    if (ch.email) for (const to of settings.emails) {
      if (done.has(`email:${to}`)) continue;
      try { await send.email(to, msg.subject, msg.text); done.add(`email:${to}`); } catch (e) { errors.push(`email ${e instanceof Error ? e.message : e}`); }
    }
    if (ch.whatsapp) {
      // `whatsappReady()` → true/false, or { ready, sender } (the sender's own number, never messaged)
      // (a Meta read failure is temporary — WHATSAPP_STATUS_UNKNOWN, retried — never taken for «not approved»)
      if (ready === null) {
        try { const w = await whatsappReady(); ready = Boolean(w && typeof w === "object" ? w.ready : w); if (w && typeof w === "object" && w.sender) sender = String(w.sender).replace(/\D/g, ""); }
        catch (e) { ready = false; readyError = `WHATSAPP_STATUS_UNKNOWN ${e instanceof Error ? e.message : e}`.trim(); }
      }
      if (!ready) errors.push(readyError || "WHATSAPP_TEMPLATE_NOT_APPROVED");
      else for (const to of settings.whatsapp) {
        if (done.has(`wa:${to}`) || (sender && to === sender)) continue;
        try { await send.whatsapp(to, msg.params); done.add(`wa:${to}`); } catch (e) { errors.push(`whatsapp ${e instanceof Error ? e.message : e}`); }
      }
    }
    // «sent» only when somebody got it (now or on an earlier attempt) and nothing temporary is left to retry; WhatsApp
    // truly not approved is not retried once e-mail delivered. Nobody reached: retried, then «failed» — never «sent».
    if (!done.size && !errors.length) errors.push("NO_RECIPIENT");
    const transient = errors.filter((x) => x !== "WHATSAPP_TEMPLATE_NOT_APPROVED");
    const status = done.size && !transient.length ? "sent" : Number(row.attempts) >= MAX_ATTEMPTS ? "failed" : "pending";
    // (accepted: a crash between a send above and this UPDATE re-sends that recipient once, at the next attempt)
    await pool.query(`UPDATE hotel_alerts SET status=$3,delivered_json=$4,last_error=$5,updated_at=$6,sent_at=CASE WHEN $3='sent' THEN $6 ELSE sent_at END WHERE owner_id=$1 AND id=$2`,
      [owner, row.id, status, JSON.stringify([...done]), errors.length ? errors.join("; ").slice(0, 500) : null, Date.now()]);
    if (status === "sent") out.sent++; else if (status === "failed") { out.failed++; log.error?.("hotel alert failed", row.id, errors.join("; ")); } else out.retry++;
  }
  return out;
}
