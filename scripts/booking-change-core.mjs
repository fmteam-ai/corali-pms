// Owner 26/12/2026: what follows a change of a booking (dates, room, guests) or its cancellation, wherever it was made —
// the guest in «My booking», the reception, an OTA — in the change's own transaction: the guest's «modification»
// message (e-mail in the confirmation's design + WhatsApp `booking_modified`; one per change) and the hotel's
// notification (scripts/hotel-alert-core.mjs). Shared by Next.js (lib/*.ts) and the cron scripts (.mjs).
import { athensToday, guestMessaging } from "./automation-core.mjs";
import { bookingSource, queueHotelAlert } from "./hotel-alert-core.mjs";
import { revokeStayArtefacts } from "./booking-cancellation-core.mjs";

const BOOKING_COLUMNS = "id,reference,channel,status,guest_email,guest_phone,whatsapp_opt_in,check_in,check_out,room_id,adults,children,total_cents,balance_cents,rate_policy,cancellation_days,refund_percent,version";

/** The booking as the change left it (null when not found). */
export async function loadChangedBooking(q, owner, bookingId) {
  return (await q.query(`SELECT ${BOOKING_COLUMNS} FROM bookings WHERE owner_id=$1 AND id=$2`, [owner, bookingId])).rows[0] ?? null;
}

/** Last day of free cancellation for the booking's (new) arrival, or null for a non-refundable booking. */
export function freeCancellationUntil({ rate_policy, cancellation_days, refund_percent, check_in }) {
  if (String(rate_policy ?? "") === "non_refundable" || (refund_percent !== null && refund_percent !== undefined && refund_percent !== "" && Number(refund_percent) === 0)) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(check_in ?? ""))) return null;
  const d = new Date(`${check_in}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - Math.max(0, Number(cancellation_days ?? 0) || 0));
  return d.toISOString().slice(0, 10);
}

/** Whether dates, room or guests differ between the booking before (`old`) and after the change. */
export function stayChanged(old, now) {
  if (!old || !now) return false;
  return String(old.check_in) !== String(now.check_in) || String(old.check_out) !== String(now.check_out) || String(old.room_id ?? "") !== String(now.room_id ?? "")
    || (old.adults !== undefined && Number(old.adults) !== Number(now.adults)) || (old.children !== undefined && Number(old.children) !== Number(now.children));
}

/**
 * The change's key: the state before → after, and the booking's version after it (bumped by every change) — the same
 * change retried is one message / alert, while A → B → A → B is one per change (review 26/12/2026).
 */
export function changeKeyOf(old, now) {
  const s = (b) => [b.check_in, b.check_out, b.room_id ?? "", b.adults ?? "", b.children ?? ""].join("|");
  return `${s(old)}>${s(now)}${now.version !== undefined && now.version !== null ? `@v${now.version}` : ""}`;
}

/**
 * Queues the guest's «modification» message for a booking whose stay changed: e-mail when the guest has an address,
 * WhatsApp when they opted in (sent by the cron only once its Meta template is filled in). OTA bookings are skipped (the
 * channel informs its guests). The same change queued twice is one message: the row is replaced only by a different
 * change (its payload differs). A row the cron is sending right now («processing») is replaced too: the cron's own
 * final UPDATE only applies to the payload it sent (scripts/run-message-automations.mjs), so the later change stays
 * «pending» and is sent once after it. The free-cancellation deadline is shown only while it is today or later (hotel
 * time); a deadline already passed is left out. Returns the number of channels queued.
 */
export async function queueModificationMessage(q, owner, booking, old, now = Date.now()) {
  if (!booking || !guestMessaging(booking.channel) || !["confirmed", "checked_in"].includes(String(booking.status))) return 0;
  const free = freeCancellationUntil(booking);
  const freeUntil = free && free >= athensToday(now) ? free : null;
  const payload = JSON.stringify({ changeKey: changeKeyOf(old, booking), oldCheckIn: old.check_in, oldCheckOut: old.check_out, totalCents: Number(booking.total_cents ?? 0), balanceCents: Number(booking.balance_cents ?? 0), freeUntil, nonRefundable: free === null });
  const channels = [booking.guest_email ? "email" : null, Number(booking.whatsapp_opt_in) === 1 && booking.guest_phone ? "whatsapp" : null].filter(Boolean);
  let queued = 0;
  for (const channel of channels) {
    const r = await q.query(
      `INSERT INTO message_deliveries(owner_id,booking_id,event_key,channel,scheduled_at,status,payload_json,created_at,updated_at) VALUES($1,$2,'modification',$3,$4,'pending',$5,$4,$4)
       ON CONFLICT(owner_id,booking_id,event_key,channel) DO UPDATE SET status='pending',attempts=0,last_error=NULL,provider_reference=NULL,sent_at=NULL,payload_json=EXCLUDED.payload_json,scheduled_at=EXCLUDED.scheduled_at,updated_at=EXCLUDED.updated_at
       WHERE message_deliveries.payload_json IS DISTINCT FROM EXCLUDED.payload_json`,
      [owner, Number(booking.id), channel, now, payload]);
    queued += r.rowCount ?? 0;
  }
  return queued;
}

/**
 * After a change of dates / room / guests, in the change's transaction: the guest's message (unless `guestMessage` is
 * false) and the hotel's notification. `old`: the booking before the change (check_in, check_out, room_id, adults,
 * children, total_cents, room label optional). Never throws (logged): the change itself always goes on.
 */
export async function afterBookingChange(q, owner, bookingId, old, { source = "reception", actorLabel = "", guestMessage = true, changeKey = null, oldRoomLabel = "", log = console } = {}) {
  try {
    // the reads too run inside a SAVEPOINT (review 26/12/2026): a failing query here never leaves the caller's
    // transaction aborted (none outside a transaction)
    let now = null, readSp = false;
    try { await q.query("SAVEPOINT booking_change_read"); readSp = true; } catch { readSp = false; }
    try {
      now = await loadChangedBooking(q, owner, bookingId);
      // "auto" (reception): the guest hears of new dates / guests or another room TYPE — not of a swap to another room of
      // the same type (an internal matter of the hotel)
      if (now && stayChanged(old, now) && guestMessage === "auto") guestMessage = String(old.check_in) !== String(now.check_in) || String(old.check_out) !== String(now.check_out) || (old.adults !== undefined && Number(old.adults) !== Number(now.adults)) || (old.children !== undefined && Number(old.children) !== Number(now.children)) || await roomTypeChanged(q, owner, old.room_id, now.room_id);
      if (readSp) await q.query("RELEASE SAVEPOINT booking_change_read");
    } catch (e) {
      if (readSp) await q.query("ROLLBACK TO SAVEPOINT booking_change_read").catch(() => {});
      throw e;
    }
    if (!now || !stayChanged(old, now)) return { guest: 0, alert: 0 };
    let guest = 0;
    if (guestMessage) {
      // a SAVEPOINT in the caller's transaction: a failure here never aborts the change (none outside a transaction)
      let sp = false;
      try { await q.query("SAVEPOINT booking_change_msg"); sp = true; } catch { sp = false; }
      try { guest = await queueModificationMessage(q, owner, now, old); if (sp) await q.query("RELEASE SAVEPOINT booking_change_msg"); }
      catch (e) { if (sp) await q.query("ROLLBACK TO SAVEPOINT booking_change_msg").catch(() => {}); log.error?.("modification message not queued", e instanceof Error ? e.message : e); }
    }
    const alert = await queueHotelAlert(q, owner, { event: "booking_modified", bookingId, source: source === "reception" ? bookingSource(now.channel, "reception") : source, actorLabel, changeKey: changeKey ?? changeKeyOf(old, now),
      details: { old: { checkIn: old.check_in, checkOut: old.check_out, room: oldRoomLabel || "", ...(old.total_cents !== undefined ? { totalCents: Number(old.total_cents) } : {}) } } }, { log });
    return { guest, alert: alert ?? 0 };
  } catch (e) {
    log.error?.("after booking change failed", e instanceof Error ? e.message : e);
    return { guest: 0, alert: 0 };
  }
}

async function roomTypeChanged(q, owner, a, b) {
  if (String(a ?? "") === String(b ?? "")) return false;
  if (!a || !b) return true;
  const r = (await q.query(`SELECT id,COALESCE(category_id::text,room_type) AS kind FROM rooms WHERE owner_id=$1 AND id IN ($2,$3)`, [owner, Number(a), Number(b)])).rows;
  const kind = (id) => r.find((x) => Number(x.id) === Number(id))?.kind ?? `?${id}`;
  return kind(a) !== kind(b);
}

/**
 * After a cancellation, in its transaction: the stay's guest-facing artefacts switched off (owner 02/01/2027:
 * scripts/booking-cancellation-core revokeStayArtefacts — check-in links, waiting messages, pending requests, digital
 * keys, queued Wi-Fi; nothing deleted), the hotel's notification and, when money is owed back, «refund due».
 */
export async function afterBookingCancel(q, owner, bookingId, { source = "reception", actorLabel = "", reason = "", refundCents = 0, log = console } = {}) {
  await revokeStayArtefacts(q, owner, bookingId, { log });
  // one alert per cancellation (the key carries the booking's version): cancel → reinstate → cancel is told twice
  const a = await queueHotelAlert(q, owner, { event: "booking_cancelled", bookingId, source, actorLabel, details: { reason }, keyVersion: true }, { log });
  const r = await refundDueAlert(q, owner, bookingId, { source, actorLabel, reason, refundCents, changeKey: "cancel", log });
  return { cancelled: a ?? 0, refund: r ?? 0 };
}

/** «Refund due» to the hotel (money to give back after a cancellation or a cheaper change); nothing for 0. One per event: the key carries the booking's version. */
export async function refundDueAlert(q, owner, bookingId, { source = "reception", actorLabel = "", reason = "", refundCents = 0, changeKey = "", log = console } = {}) {
  const cents = Math.trunc(Number(refundCents) || 0);
  if (cents <= 0) return 0;
  return (await queueHotelAlert(q, owner, { event: "refund_due", bookingId, source, actorLabel, changeKey: `refund:${changeKey}:${cents}`, keyVersion: true, details: { reason, refundCents: cents } }, { log })) ?? 0;
}
