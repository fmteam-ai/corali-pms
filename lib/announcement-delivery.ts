// Hotel messages (PMS → Μηνύματα προς πελάτες) on the room TVs and the guests' phones. A message that starts now goes
// out when it is saved; one scheduled for later is marked pending and sent by the cron (every minute) when it starts.
import { db } from "@/lib/db";
import { sendTvMessage } from "@/lib/tv-messages";
import { pushAnnouncement } from "@/lib/guest-push";
import { addPersonalMessage, audienceBookings } from "@/lib/guest-portal";

/** A scheduled message that the cron reaches this long after its start (server down) is no longer sent. */
export const LATE_DELIVERY_MS = 6 * 3_600_000;

type Message = { bookingId: number | null; targets: number[] | null; kind: string; titleEl: string; titleEn: string; bodyEl: string; bodyEn: string };

/**
 * The room TVs: every screen, or only the rooms of the guest / the offer's audience. Only guests who have checked in:
 * a room's TV never shows a message meant for the next guest while the previous one is still there.
 */
export async function announcementToTv(ownerId: string, userId: number, m: Message): Promise<number> {
  const body = { el: [m.titleEl, m.bodyEl].filter(Boolean).join("\n") || undefined, en: [m.titleEn, m.bodyEn].filter(Boolean).join("\n") || undefined };
  const ids = m.bookingId !== null ? [m.bookingId] : m.targets;
  const rooms: number[] | "all" = ids === null ? "all" : (await db().query(`SELECT DISTINCT room_id FROM bookings WHERE owner_id=$1 AND id=ANY($2::bigint[]) AND room_id IS NOT NULL AND status='checked_in'`, [ownerId, ids])).rows.map((r) => Number(r.room_id));
  if (rooms !== "all" && !rooms.length) return 0;
  const sent = await sendTvMessage(ownerId, userId, body, rooms, "tonight", false, null, m.kind === "info" ? "standard" : "celebration", true, false);
  return sent.roomIds.length;
}

const targetsOf = (json: unknown): number[] | null => {
  if (json === null || json === undefined || json === "") return null;
  try { const t = JSON.parse(String(json)); return Array.isArray(t) ? t.map(Number) : null; } catch { return null; }
};

export type DeliveryResult = "sent" | "tv_none" | "tv_failed" | "failed" | "ended" | "late" | "no_audience" | "booking_gone";

/**
 * Sends the scheduled messages whose time has come: phones (guests with the app) and, when asked, the room TVs. One
 * message at a time is claimed (deliver_pending 1 → 0, SKIP LOCKED) and its outcome saved (deliver_result, shown in
 * the PMS), so two runs never send it twice and a crash loses at most the message being sent. A group offer is
 * re-matched now (who is in the hotel when it starts), and the app shows it to the same guests.
 */
export async function deliverDueAnnouncements(ownerId: string, now = Date.now(), limit = 50): Promise<{ delivered: number; skipped: number; failed: number }> {
  let delivered = 0, skipped = 0, failed = 0;
  for (let i = 0; i < limit; i++) {
    const a = (await db().query(
      // delivered_at = when this message is claimed (the list shows «being sent» for 10 minutes after it).
      `UPDATE guest_announcements SET deliver_pending=0, delivered_at=$3 WHERE id=(SELECT id FROM guest_announcements WHERE owner_id=$1 AND deliver_pending=1 AND deleted_at IS NULL AND starts_at<=$2 ORDER BY starts_at, id LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *`,
      [ownerId, now, Date.now()],
    )).rows[0];
    if (!a) break;
    const id = Number(a.id);
    const result = await deliverOne(ownerId, a, now).catch((e) => { console.error("Scheduled message failed", id, e); return "failed" as DeliveryResult; });
    await db().query(`UPDATE guest_announcements SET deliver_result=$3 WHERE owner_id=$1 AND id=$2`, [ownerId, id, result]);
    if (result === "sent" || result === "tv_none") delivered++;
    else if (result === "failed" || result === "tv_failed") failed++;
    else skipped++;
  }
  return { delivered, skipped, failed };
}

async function deliverOne(ownerId: string, a: Record<string, unknown>, now: number): Promise<DeliveryResult> {
  const startsAt = Number(a.starts_at), endsAt = a.ends_at === null ? null : Number(a.ends_at);
  if (endsAt !== null && endsAt <= now) return "ended";
  if (now - startsAt > LATE_DELIVERY_MS) return "late";
  const id = Number(a.id), bookingId = a.booking_id === null ? null : Number(a.booking_id);
  let targets = targetsOf(a.target_bookings_json);
  if (bookingId === null && targets !== null) {
    targets = (await audienceBookings(ownerId, (() => { try { return JSON.parse(String(a.audience_json || "{}")); } catch { return {}; } })(), a.department_id === null ? null : Number(a.department_id))) ?? null;
    await db().query(`UPDATE guest_announcements SET target_bookings_json=$3 WHERE owner_id=$1 AND id=$2`, [ownerId, id, targets === null ? null : JSON.stringify(targets)]);
    if (targets !== null && !targets.length) return "no_audience";
  }
  const m: Message = { bookingId, targets, kind: String(a.kind), titleEl: String(a.title_el ?? ""), titleEn: String(a.title_en ?? ""), bodyEl: String(a.body_el ?? ""), bodyEn: String(a.body_en ?? "") };
  // The booking was cancelled / checked out before the start: nobody would get it (push and TV need an active stay).
  if (bookingId !== null && !(await addPersonalMessage(db(), ownerId, bookingId, m))) return "booking_gone";
  await pushAnnouncement(ownerId, bookingId ?? targets, m);
  if (Number(a.on_tv) === 1) {
    // No checked-in guest in the message's rooms: phones only (tv_none, shown in the list); a TV error is tv_failed.
    try { if (!(await announcementToTv(ownerId, Number(a.created_by ?? 0), m))) return "tv_none"; } catch (e) { console.error("Scheduled message TV failed", id, e); return "tv_failed"; }
  }
  return "sent";
}
