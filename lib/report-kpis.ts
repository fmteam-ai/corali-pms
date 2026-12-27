// T12 (Phase A go-live): the hotel report's room KPIs (occupancy, ADR, RevPAR, room revenue) in one place, moved
// unchanged from app/pms/reports/page.tsx so a test can run them on the real schema (PGlite). Read-only.
//
// Definitions (as the report has always computed them):
// - period: from … to inclusive (`until` = the day after `to`), 1 to 366 nights;
// - available room-nights = rooms with active=1 × nights of the period. A room that is out of order
//   (rooms.operational_status='out_of_order') still counts: that status is today's state, not a dated block, so it
//   cannot be applied to past nights. An inactive room (active=0) never counts;
// - sold room-nights = the nights inside the period of every booking that is not cancelled / no-show (a stay crossing
//   the period edge counts only its nights inside the period);
// - room revenue (D-01, lib/room-revenue-sql.ts) spread evenly over the stay's nights; only the nights inside the
//   period count;
// - occupancy = sold / available; ADR = revenue / sold; RevPAR = revenue / available.
// Alias-free (relative import) so tests import it directly.
import { roomRevenueSql } from "./room-revenue-sql.ts";

export type ReportPeriod = { from: string; to: string; until: string; days: number; dateError: boolean; previousFrom: string };

function validDate(value: string | undefined) {
  return value && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) ? value : undefined;
}

/** The report period from the query string; default = the current month (UTC) and the 1st of the next month. */
export function reportPeriod(params: { from?: string; to?: string }, today: Date): ReportPeriod {
  const first = `${today.getUTCFullYear()}-${String(today.getUTCMonth() + 1).padStart(2, "0")}-01`;
  const next = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 1)).toISOString().slice(0, 10);
  const from = validDate(params.from) ?? first;
  const to = validDate(params.to) ?? next;
  const end = new Date(`${to}T00:00:00Z`);
  end.setUTCDate(end.getUTCDate() + 1);
  const until = end.toISOString().slice(0, 10);
  const days = Math.round((Date.parse(`${until}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000);
  const dateError = days < 1 || days > 366;
  const previousFrom = new Date(Date.parse(`${from}T00:00:00Z`) - days * 86400000).toISOString().slice(0, 10);
  return { from, to, until, days, dateError, previousFrom };
}

/** $1 owner → rooms: the active rooms (the report's inventory). */
export const ROOM_INVENTORY_SQL = "SELECT count(*)::int AS rooms FROM rooms WHERE owner_id=$1 AND active=1";

/** $1 owner, $2 from, $3 until (exclusive) → per month: sold_nights, bookings, revenue_cents (room revenue, D-01). */
export const SOLD_NIGHTS_BY_MONTH_SQL = `WITH stays AS (
      SELECT b.id, b.channel, ${roomRevenueSql("b")} AS total_cents, b.check_in::date AS arrival, b.check_out::date AS departure,
        (b.check_out::date - b.check_in::date) AS stay_nights
      FROM bookings b WHERE b.owner_id=$1 AND b.status NOT IN ('cancelled','no_show')
        AND b.check_in::date < $3::date AND b.check_out::date > $2::date
    ), sold AS (
      SELECT s.id, s.channel, date_trunc('month', d.night)::date AS report_month,
        s.total_cents::numeric / NULLIF(s.stay_nights,0) AS nightly_cents
      FROM stays s CROSS JOIN LATERAL generate_series(
        GREATEST(s.arrival,$2::date), LEAST(s.departure,$3::date) - 1,
        interval '1 day') AS d(night)
      WHERE s.stay_nights > 0
    ) SELECT report_month, count(*)::int AS sold_nights, count(DISTINCT id)::int AS bookings,
      COALESCE(sum(nightly_cents),0) AS revenue_cents FROM sold GROUP BY report_month ORDER BY report_month`;

export type RoomKpis = { available: number; sold: number; revenueCents: number; occupancyPercent: number; adrCents: number; revparCents: number };

/** Occupancy, ADR and RevPAR from the inventory and the monthly rows of SOLD_NIGHTS_BY_MONTH_SQL. */
export function roomKpis(roomCount: number, days: number, monthly: { sold_nights: unknown; revenue_cents: unknown }[] | null | undefined): RoomKpis {
  const available = roomCount * days;
  const sold = monthly?.reduce((sum, row) => sum + Number(row.sold_nights), 0) ?? 0;
  const revenueCents = monthly?.reduce((sum, row) => sum + Number(row.revenue_cents), 0) ?? 0;
  return {
    available, sold, revenueCents,
    occupancyPercent: available ? (sold / available) * 100 : 0,
    adrCents: sold ? revenueCents / sold : 0,
    revparCents: available ? revenueCents / available : 0,
  };
}
