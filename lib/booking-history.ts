import type { Pool, PoolClient } from "pg";
import { bookingSource, buildTimeline, LOG_ENTITIES, type BookingSource, type HistoryEvent } from "./booking-history-core";

type Queryable = Pick<Pool | PoolClient, "query">;
type HistoryBooking = { id: number; created_at: number | string; channel?: unknown; booking_session_id?: unknown; external_channel?: unknown; payment_provider?: unknown };

export type BookingHistory = { events: HistoryEvent[]; source: BookingSource; createdAt: number };

/** Who changed a booking, when, and what: reservation_audit + folio + fiscal documents + staff audit trail + online
 *  check-in. The audit trail is read by entity / action only (plus a link's channel), never its payload. */
export async function bookingHistory(c: Queryable, ownerId: string, booking: HistoryBooking): Promise<BookingHistory> {
  const id = Number(booking.id);
  const [audit, folio, logs, checkins, fiscal, rooms] = await Promise.all([
    c.query(`SELECT a.id,a.actor_id,a.action,a.before_json,a.after_json,a.created_at,u.display_name AS actor_name FROM reservation_audit a
              LEFT JOIN pms_staff_users u ON u.owner_id=a.owner_id AND u.id::text=a.actor_id
              WHERE a.owner_id=$1 AND a.booking_id=$2 ORDER BY a.created_at DESC,a.id DESC LIMIT 300`, [ownerId, id]),
    c.query(`SELECT f.id,f.entry_type,f.description,f.amount_cents,f.actor_id,f.created_at,u.display_name AS actor_name FROM folio_entries f
              LEFT JOIN pms_staff_users u ON u.owner_id=f.owner_id AND u.id::text=f.actor_id
              WHERE f.owner_id=$1 AND f.booking_id=$2 ORDER BY f.created_at DESC,f.id DESC LIMIT 300`, [ownerId, id]),
    c.query(`SELECT l.id,l.entity_name,l.action,l.user_id,l.ip_address,l.created_at,u.display_name,l.payload_after->>'channel' AS channel FROM audit_logs l
              LEFT JOIN pms_staff_users u ON u.owner_id=l.owner_id AND u.id=l.user_id
              WHERE l.owner_id=$1 AND l.entity_name=ANY($2::text[]) AND l.entity_id=$3 ORDER BY l.created_at DESC LIMIT 300`, [ownerId, [...LOG_ENTITIES], String(id)]),
    c.query(`SELECT submitted_at FROM guest_checkins WHERE owner_id=$1 AND booking_id=$2`, [ownerId, id]),
    c.query(`SELECT d.id,d.invoice_type,d.series,d.aa,d.total_cents,d.status,d.created_by,d.created_at,u.display_name AS actor_name FROM fiscal_documents d
              LEFT JOIN pms_staff_users u ON u.owner_id=d.owner_id AND u.id::text=d.created_by
              WHERE d.owner_id=$1 AND d.booking_id=$2 ORDER BY d.created_at DESC LIMIT 100`, [ownerId, id]),
    c.query(`SELECT id,code FROM rooms WHERE owner_id=$1`, [ownerId]),
  ]);
  const roomCodes = Object.fromEntries(rooms.rows.map((r) => [String(r.id), String(r.code)]));
  const created = audit.rows.filter((a) => a.action === "created").sort((x, y) => Number(x.created_at) - Number(y.created_at) || Number(x.id) - Number(y.id))[0];
  const events = buildTimeline({ booking, audit: audit.rows, folio: folio.rows, logs: logs.rows, checkins: checkins.rows, fiscal: fiscal.rows, rooms: roomCodes });
  return { events, source: bookingSource(booking, created ?? null), createdAt: Number(booking.created_at) };
}
