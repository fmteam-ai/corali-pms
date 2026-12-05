// D-03 / D-04 (commercial 2027, Κύμα 0): one "current price" and one occupancy for every pricing engine.
// D-03: the old SQL took the latest rate rule by id, ignoring weekdays, room-specific rules and precedence, and let a
//       rule for specific rooms (room_type NULL) price every type. Now: lib/season-rates.ts nightlyPrice (same as the
//       booking engine and the Channex push) with roomCode null = the room type in general.
// D-04: rooms-only occupancy left out bookings without a room (OTA imports not yet assigned). Now a booking counts for
//       its room's type, or for its external_room_type (the mapped local type) when it has no room — the definition
//       the auto-pricing worker already uses.
// Alias-free (relative imports, a query function argument) so tests run it on PGlite.

import { nightlyPrice, type SeasonRule } from "../season-rates.ts";

export type Query = (sql: string, params: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
export type TypeNight = { date: string; roomType: string; total: number; occupied: number; recent: number; lastYear: number; rateCents: number };

const DAY = 86_400_000;
export const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
export function datesFrom(from: string, until: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= until && out.length < 800; d = addDays(d, 1)) out.push(d);
  return out;
}

/** Statuses that hold a room for occupancy (forward looking). */
export const OCCUPYING = ["confirmed", "checked_in"];

/** The single occupancy rule: room's type, else the booking's mapped external type. SQL expression over `b` and `r`. */
export const BOOKING_TYPE_SQL = "COALESCE(r.room_type, NULLIF(b.external_room_type,''))";

/** Current public nightly price of a room type (cents): the winning season rule for the type, else the type's base. */
export function currentTypeRate(rules: SeasonRule[], date: string, roomType: string, baseCents: number): number {
  return nightlyPrice(rules, date, roomType, null, baseCents);
}

/**
 * Per night and room type, between two dates inclusive: sellable rooms, occupied (incl. roomless bookings), occupied by
 * bookings created since `recentSince`, the same night last year (364 days before) and the current nightly price.
 */
export async function typeNights(q: Query, ownerId: string, from: string, until: string, recentSince = 0): Promise<TypeNight[]> {
  const lyFrom = addDays(from, -364), lyUntil = addDays(until, -364);
  const [rooms, rules, booked] = await Promise.all([
    q(`SELECT room_type,count(*)::int AS n,max(COALESCE(base_rate_cents,0))::bigint AS base FROM rooms WHERE owner_id=$1 AND active=1 AND operational_status<>'out_of_order' GROUP BY room_type`, [ownerId]),
    q(`SELECT id,room_type,room_codes,weekdays,starts_on,ends_on,price_cents,active,updated_at FROM rate_rules WHERE owner_id=$1 AND active=1 AND price_cents IS NOT NULL AND starts_on<=$3 AND ends_on>=$2`, [ownerId, from, until]),
    q(`SELECT ${BOOKING_TYPE_SQL} AS room_type,b.check_in,b.check_out,b.status,COALESCE(b.created_at,0)::bigint AS created_at
         FROM bookings b LEFT JOIN rooms r ON r.id=b.room_id AND r.owner_id=b.owner_id
        WHERE b.owner_id=$1 AND b.status NOT IN ('cancelled','no_show')
          AND ((b.check_in<=$3 AND b.check_out>$2) OR (b.check_in<=$5 AND b.check_out>$4))`, [ownerId, from, until, lyFrom, lyUntil]),
  ]);
  const ruleRows = rules.rows as unknown as SeasonRule[];
  const out: TypeNight[] = [];
  for (const date of datesFrom(from, until)) {
    const ly = addDays(date, -364);
    for (const r of rooms.rows) {
      const roomType = String(r.room_type);
      let occupied = 0, recent = 0, lastYear = 0;
      for (const b of booked.rows) {
        if (String(b.room_type) !== roomType) continue;
        if (OCCUPYING.includes(String(b.status)) && String(b.check_in) <= date && String(b.check_out) > date) {
          occupied++;
          if (Number(b.created_at) >= recentSince) recent++;
        }
        if (String(b.check_in) <= ly && String(b.check_out) > ly) lastYear++;
      }
      const total = Number(r.n);
      out.push({ date, roomType, total, occupied: Math.min(total, occupied), recent: Math.min(total, recent), lastYear: Math.min(total, lastYear), rateCents: currentTypeRate(ruleRows, date, roomType, Number(r.base) || 0) });
    }
  }
  return out;
}

/** Hotel-wide occupied rooms per night (same rule; capped by the sellable rooms of each type). */
export function occupiedPerNight(nights: TypeNight[]): { date: string; occupied: number; total: number }[] {
  const by = new Map<string, { occupied: number; total: number }>();
  for (const n of nights) {
    const x = by.get(n.date) ?? { occupied: 0, total: 0 };
    x.occupied += n.occupied; x.total += n.total;
    by.set(n.date, x);
  }
  return [...by].map(([date, x]) => ({ date, ...x }));
}

/** Lowest current public price over the room types per night (the revenue report's "reference public rate"). */
export function lowestRatePerNight(nights: TypeNight[]): { date: string; rate: number }[] {
  const by = new Map<string, number>();
  for (const n of nights) if (n.rateCents > 0) by.set(n.date, Math.min(by.get(n.date) ?? Infinity, n.rateCents));
  return [...by].map(([date, rate]) => ({ date, rate }));
}
