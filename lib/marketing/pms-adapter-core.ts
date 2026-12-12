// Social Manager S3 — read-only PMS adapter (pure core + SQL). The marketing modules (opportunity engine, booking
// links, Content Studio, Ads, Analytics) read the hotel ONLY through this: occupancy per date, available rooms per
// category, pace / pickup, cancellations, ADR, booking origin, seasonality and STLY. Aggregates only — no guest
// names, e-mails, phones or references ever leave this module (the SQL does not even select them).
//
// Definitions reused, not re-invented:
//  • room revenue = D-01 (lib/room-revenue-sql.ts): per-night accommodation rates, else the stay price;
//  • on the books / pace / STLY / pickup = lib/revenue-analytics.ts;
//  • occupied = every stay that is not cancelled / no-show — INCLUDING OTA stays without an assigned room (D-04: the
//    old occupancy.ts missed them). An unassigned stay counts in its room type when the type is known, otherwise it
//    reduces the hotel's total and every category is capped by that total (fail closed: never shows a room that may
//    not exist).
// Alias-free so tests can import it.
import { addDays, lastYear, onTheBooks, paceByMonth, type PaceRow, type Stay } from "../revenue-analytics.ts";
import { roomRevenueSql } from "../room-revenue-sql.ts";

export type Q = (sql: string, params: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;

/** One stay as the adapter sees it — no personal data. */
export type AdapterStay = {
  checkIn: string; checkOut: string; status: string; channel: string; roomType: string | null; assigned: boolean;
  createdAt: number; cancelledAt: number | null; roomRevenueCents: number; country: string;
};

export type TypeDay = { roomType: string; capacity: number; occupied: number; available: number };
export type DayAggregate = {
  date: string; capacity: number; occupied: number; available: number; occupancyPercent: number; soldOut: boolean;
  /** Same weekday-aligned date last year (364 days earlier), final occupancy. */
  lyOccupancyPercent: number;
  byType: TypeDay[];
};
export type OriginShare = { channel: string; bookings: number; roomNights: number; sharePercent: number };
export type CountryShare = { country: string; roomNights: number; sharePercent: number };
export type SeasonRow = { month: string; capacity: number; otbOccupancyPercent: number; stlyOccupancyPercent: number; lyFinalOccupancyPercent: number; pickup7: number; pickup30: number };

export type PmsSnapshot = {
  generatedAt: number; today: string; horizonDays: number;
  capacity: { total: number; byType: Record<string, number> };
  days: DayAggregate[];
  pickup: { last7RoomNights: number; last30RoomNights: number };
  cancellations: { last30Bookings: number; last30RoomNights: number; last30RatePercent: number };
  adr: { horizonCents: number; stlyCents: number; horizonRoomNights: number; stlyRoomNights: number };
  originMix: OriginShare[]; originMixStly: OriginShare[];
  seasonality: SeasonRow[];
  /** Guest countries (ISO-2, aggregated) by check-in month "01".."12", from the last two years of stays. */
  countryMixByMonth: Record<string, CountryShare[]>;
  pace: PaceRow[];
};

const DAY = 86_400_000;
const NOT_ON_BOOKS = new Set(["cancelled", "no_show"]);
const ms = (date: string) => Date.parse(`${date}T00:00:00Z`);
const pct = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 1000) / 10 : 0);
const int = (v: unknown) => { const n = Math.trunc(Number(v)); return Number.isSafeInteger(n) ? n : 0; };
const isoDate = (v: unknown) => { const s = String(v ?? "").slice(0, 10); return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : ""; };

/** ISO-2 country of a free-text value (the engine stores codes); anything else is «OTHER» — never the raw text. */
export function countryCode(value: unknown): string {
  const s = String(value ?? "").trim().toUpperCase();
  return /^[A-Z]{2}$/.test(s) ? s : "OTHER";
}

export function normalizeChannel(value: unknown): string {
  const s = String(value ?? "").trim().toLowerCase();
  return s ? s.slice(0, 40) : "direct";
}

/** Rows from STAYS_SQL → stays (the only mapping from the database; personal columns are never selected). */
export function staysFromRows(rows: Record<string, unknown>[]): AdapterStay[] {
  return rows.flatMap((r) => {
    const checkIn = isoDate(r.check_in), checkOut = isoDate(r.check_out);
    if (!checkIn || !checkOut || checkOut <= checkIn) return [];
    return [{
      checkIn, checkOut, status: String(r.status ?? ""), channel: normalizeChannel(r.channel),
      roomType: r.room_type === null || r.room_type === undefined || String(r.room_type).trim() === "" ? null : String(r.room_type),
      assigned: r.assigned === true || r.assigned === 1 || r.assigned === "t", createdAt: int(r.created_at),
      cancelledAt: r.cancelled_at === null || r.cancelled_at === undefined ? null : int(r.cancelled_at),
      roomRevenueCents: Math.max(0, int(r.room_cents)), country: countryCode(r.country),
    }];
  });
}

const toAnalytics = (s: AdapterStay): Stay => ({ check_in: s.checkIn, check_out: s.checkOut, total_cents: s.roomRevenueCents, created_at: s.createdAt, cancelled_at: s.cancelledAt, status: s.status, channel: s.channel });

/** Occupied rooms for one night, per room type, plus stays whose type is unknown / not a room type of the hotel. */
function nightLoad(stays: AdapterStay[], date: string, capacity: Record<string, number>) {
  const byType: Record<string, number> = {};
  let unmapped = 0;
  for (const s of stays) {
    if (NOT_ON_BOOKS.has(s.status) || !(s.checkIn <= date && s.checkOut > date)) continue;
    if (s.roomType && capacity[s.roomType] !== undefined) byType[s.roomType] = (byType[s.roomType] ?? 0) + 1;
    else unmapped++;
  }
  return { byType, unmapped };
}

/** Occupancy and availability per date for [from, from+days), per category. Sold-out = no room left at all. */
export function occupancyByDate(stays: AdapterStay[], capacity: Record<string, number>, from: string, days: number): DayAggregate[] {
  const total = Object.values(capacity).reduce((s, n) => s + Math.max(0, n), 0);
  const span = Math.min(400, Math.max(0, Math.trunc(days)));
  const out: DayAggregate[] = [];
  for (let i = 0; i < span; i++) {
    const date = addDays(from, i);
    const { byType, unmapped } = nightLoad(stays, date, capacity);
    const occupied = Math.min(total, Object.values(byType).reduce((s, n) => s + n, 0) + unmapped);
    const available = Math.max(0, total - occupied);
    const ly = nightLoad(stays, addDays(date, -364), capacity);
    const lyOccupied = Math.min(total, Object.values(ly.byType).reduce((s, n) => s + n, 0) + ly.unmapped);
    out.push({
      date, capacity: total, occupied, available, occupancyPercent: pct(occupied, total), soldOut: available === 0, lyOccupancyPercent: pct(lyOccupied, total),
      byType: Object.keys(capacity).sort().map((roomType) => {
        const cap = Math.max(0, capacity[roomType]), occ = Math.min(cap, byType[roomType] ?? 0);
        return { roomType, capacity: cap, occupied: occ, available: Math.min(cap - occ, available) };
      }),
    });
  }
  return out;
}

/** Bookings / room nights per channel for stay nights in [from, to), as on the books at `asOf`. */
export function originMix(stays: AdapterStay[], from: string, to: string, asOf: number): OriginShare[] {
  const groups = new Map<string, AdapterStay[]>();
  for (const s of stays) groups.set(s.channel, [...(groups.get(s.channel) ?? []), s]);
  const rows = [...groups.entries()].map(([channel, list]) => {
    const otb = onTheBooks(list.map(toAnalytics), from, to, asOf);
    return { channel, bookings: otb.bookings, roomNights: otb.roomNights, sharePercent: 0 };
  }).filter((r) => r.roomNights > 0);
  const totalNights = rows.reduce((s, r) => s + r.roomNights, 0);
  return rows.map((r) => ({ ...r, sharePercent: pct(r.roomNights, totalNights) })).sort((a, b) => b.roomNights - a.roomNights || a.channel.localeCompare(b.channel));
}

/** Guest countries by check-in month (room nights of counted stays), top 5 per month. */
export function countryMixByMonth(stays: AdapterStay[]): Record<string, CountryShare[]> {
  const months: Record<string, Map<string, number>> = {};
  for (const s of stays) {
    if (NOT_ON_BOOKS.has(s.status)) continue;
    const m = s.checkIn.slice(5, 7), nights = Math.round((ms(s.checkOut) - ms(s.checkIn)) / DAY);
    (months[m] ??= new Map()).set(s.country, (months[m].get(s.country) ?? 0) + nights);
  }
  return Object.fromEntries(Object.entries(months).sort().map(([m, map]) => {
    const total = [...map.values()].reduce((a, b) => a + b, 0);
    return [m, [...map.entries()].map(([country, roomNights]) => ({ country, roomNights, sharePercent: pct(roomNights, total) })).sort((a, b) => b.roomNights - a.roomNights || a.country.localeCompare(b.country)).slice(0, 5)];
  }));
}

/** Calendar months touched by [from, from+days) plus the following ones up to `count` months, as "YYYY-MM". */
export function monthsFrom(from: string, count: number): string[] {
  const [y, m] = from.split("-").map(Number);
  return Array.from({ length: Math.max(1, Math.min(24, count)) }, (_, i) => { const d = new Date(Date.UTC(y, m - 1 + i, 1)); return d.toISOString().slice(0, 7); });
}

export type SnapshotInput = { stays: AdapterStay[]; capacity: Record<string, number>; today: string; now: number; horizonDays?: number };

/** Every aggregate the marketing modules need, from stays + room capacity. Pure. */
export function buildSnapshot(x: SnapshotInput): PmsSnapshot {
  const horizonDays = Math.min(120, Math.max(7, Math.trunc(x.horizonDays ?? 60)));
  const total = Object.values(x.capacity).reduce((s, n) => s + Math.max(0, n), 0);
  const analytics = x.stays.map(toAnalytics);
  const end = addDays(x.today, horizonDays);
  const lyFrom = lastYear(x.today), lyTo = lastYear(end), lyNow = x.now - (ms(x.today) - ms(lyFrom));
  const now = onTheBooks(analytics, x.today, end, x.now), stly = onTheBooks(analytics, lyFrom, lyTo, lyNow);
  const pickup = (days: number) => now.roomNights - onTheBooks(analytics, x.today, end, x.now - days * DAY).roomNights;
  const recentCancels = x.stays.filter((s) => s.status === "cancelled" && s.cancelledAt !== null && s.cancelledAt > x.now - 30 * DAY && s.cancelledAt <= x.now);
  const recentCreated = x.stays.filter((s) => s.createdAt > x.now - 30 * DAY && s.createdAt <= x.now).length;
  const months = monthsFrom(x.today, 12);
  const pace = paceByMonth(analytics, months, x.now, total);
  return {
    generatedAt: x.now, today: x.today, horizonDays,
    capacity: { total, byType: { ...x.capacity } },
    days: occupancyByDate(x.stays, x.capacity, x.today, horizonDays),
    pickup: { last7RoomNights: pickup(7), last30RoomNights: pickup(30) },
    cancellations: {
      last30Bookings: recentCancels.length,
      last30RoomNights: recentCancels.reduce((s, c) => s + Math.round((ms(c.checkOut) - ms(c.checkIn)) / DAY), 0),
      last30RatePercent: pct(recentCancels.length, recentCreated),
    },
    adr: { horizonCents: now.roomNights ? Math.round(now.revenueCents / now.roomNights) : 0, stlyCents: stly.roomNights ? Math.round(stly.revenueCents / stly.roomNights) : 0, horizonRoomNights: now.roomNights, stlyRoomNights: stly.roomNights },
    originMix: originMix(x.stays, x.today, end, x.now),
    originMixStly: originMix(x.stays, lyFrom, lyTo, lyNow),
    seasonality: pace.map((p) => ({ month: p.month, capacity: p.capacity, otbOccupancyPercent: pct(p.otb.roomNights, p.capacity), stlyOccupancyPercent: pct(p.stly.roomNights, p.capacity), lyFinalOccupancyPercent: pct(p.lyFinal.roomNights, p.capacity), pickup7: p.pickup7, pickup30: p.pickup30 })),
    countryMixByMonth: countryMixByMonth(x.stays.filter((s) => s.checkIn >= addDays(x.today, -730) && s.checkIn < x.today)),
    pace,
  };
}

/**
 * Stays touching [$2, $3) — only the columns aggregates need. NO guest name / e-mail / phone / reference / notes.
 * `$1` owner. The room type of an unassigned OTA stay is its external room type (may not match a room type).
 */
export const STAYS_SQL = `SELECT b.check_in,b.check_out,b.status,COALESCE(NULLIF(lower(b.channel),''),'direct') AS channel,
  COALESCE(r.room_type,NULLIF(b.external_room_type,'')) AS room_type,(b.room_id IS NOT NULL) AS assigned,b.created_at,b.cancelled_at,
  ${roomRevenueSql("b")} AS room_cents,b.guest_country AS country
 FROM bookings b LEFT JOIN rooms r ON r.owner_id=b.owner_id AND r.id=b.room_id
 WHERE b.owner_id=$1 AND b.check_out>$2 AND b.check_in<$3`;

/** Sellable capacity per room type: active rooms. `$1` owner. */
export const CAPACITY_SQL = `SELECT room_type,count(*)::int AS n FROM rooms WHERE owner_id=$1 AND active=1 GROUP BY room_type`;

/** Read-only: loads stays (two years back for STLY / seasonality, a year ahead) and capacity, then aggregates. */
export async function loadPmsSnapshot(q: Q, ownerId: string, opts: { today: string; now?: number; horizonDays?: number }): Promise<PmsSnapshot> {
  const now = opts.now ?? Date.now();
  const from = addDays(lastYear(lastYear(opts.today)), -31), to = addDays(opts.today, 400);
  const [stays, cap] = await Promise.all([q(STAYS_SQL, [ownerId, from, to]), q(CAPACITY_SQL, [ownerId])]);
  const capacity = Object.fromEntries(cap.rows.map((r) => [String(r.room_type), Number(r.n)]));
  return buildSnapshot({ stays: staysFromRows(stays.rows), capacity, today: opts.today, now, horizonDays: opts.horizonDays });
}
