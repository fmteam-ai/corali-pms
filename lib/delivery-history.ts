// Owner 27/12/2026 (Αυτόματα μηνύματα → «Ιστορικό αποστολών»): the list would grow into a very long page. By default it
// shows the last 7 Athens days (and anything scheduled later, still waiting); a from–to date filter (Athens calendar
// days, both inclusive) and a booking-reference search reach older messages. Filtered by the server, with a row limit —
// one extra row is read to tell the page that there are more. Alias-free so tests can import it.
import { athensToUtc, toAthens, validDate } from "./marketing/calendar-core.ts";

export const HISTORY_DEFAULT_DAYS = 7;
export const HISTORY_LIMIT = 200;
const DAY = 86_400_000;

export type HistoryFilter = { from: string; to: string; ref: string; limit: number };

/** The previous Athens calendar date (YYYY-MM-DD), n days back. */
export function athensDaysBack(today: string, n: number): string {
  const d = new Date(`${today}T12:00:00Z`);
  return new Date(d.getTime() - n * DAY).toISOString().slice(0, 10);
}

/** Query-string → filter. Bad dates are ignored; a reference alone searches all dates; nothing → the last 7 days. */
export function historyFilter(params: URLSearchParams, now = Date.now()): HistoryFilter {
  const from = validDate(params.get("from") ?? "") ? String(params.get("from")) : "";
  const to = validDate(params.get("to") ?? "") ? String(params.get("to")) : "";
  const ref = (params.get("ref") ?? "").trim().slice(0, 64);
  const asked = Number(params.get("limit"));
  const limit = Number.isInteger(asked) && asked > 0 ? Math.min(asked, 1000) : HISTORY_LIMIT;
  if (!from && !to && !ref) return { from: athensDaysBack(toAthens(now).date, HISTORY_DEFAULT_DAYS - 1), to: "", ref, limit };
  return from && to && from > to ? { from: to, to: from, ref, limit } : { from, to, ref, limit };
}

/** SQL (WHERE + LIMIT) for message_deliveries d JOIN bookings b, owner as $1. */
export function historyQuery(ownerId: string, f: HistoryFilter): { sql: string; params: unknown[] } {
  const params: unknown[] = [ownerId];
  const where = ["d.owner_id=$1"];
  if (f.from) { params.push(athensToUtc(f.from, "00:00")); where.push(`d.scheduled_at>=$${params.length}`); }
  if (f.to) { params.push(athensToUtc(athensDaysBack(f.to, -1), "00:00")); where.push(`d.scheduled_at<$${params.length}`); }
  if (f.ref) { params.push(`%${f.ref.replace(/[\\%_]/g, (c) => `\\${c}`)}%`); where.push(`b.reference ILIKE $${params.length}`); }
  params.push(f.limit + 1);
  return {
    sql: `SELECT d.id,d.event_key,d.channel,d.scheduled_at,d.status,d.attempts,d.last_error,d.sent_at,b.reference FROM message_deliveries d JOIN bookings b ON b.id=d.booking_id AND b.owner_id=d.owner_id WHERE ${where.join(" AND ")} ORDER BY d.scheduled_at DESC,d.id DESC LIMIT $${params.length}`,
    params,
  };
}

/** Rows read with LIMIT n+1 → the first n and whether there are more. */
export function historyPage<T>(rows: T[], limit: number): { history: T[]; more: boolean } {
  return { history: rows.slice(0, limit), more: rows.length > limit };
}
