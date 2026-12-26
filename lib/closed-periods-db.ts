// Review 26/12/2026: the closed periods («Κλείσιμο κρατήσεων») of a reception stay, read on their own — not through the
// booking engine's quote, which stops early for a long stay (> 60 nights) and may fail. Every reception path that puts a
// booking on nights (new reservation, a date change / move) asks this, whatever the length of the stay.
import type { Pool, PoolClient } from "pg";
import { CLOSED_PERIOD_KIND, closedNights, closedStay } from "../scripts/closed-periods-core.mjs";

type Queryable = Pick<Pool | PoolClient, "query">;
export type StayClosure = { from: string; to: string; reopensOn: string; message: string; dates: string[] };

/**
 * The closed nights of a stay (check-in … the night before check-out) and the closed block of the first one; null when
 * every night is open. `already` (the booking's current stay, on a move) leaves out nights the booking already held.
 */
export async function stayClosure(c: Queryable, ownerId: string, checkIn: string, checkOut: string, already?: { checkIn: string; checkOut: string } | null): Promise<StayClosure | null> {
  const rows = (await c.query(`SELECT starts_on,ends_on,guest_message,kind,active,stop_sell FROM booking_restrictions WHERE owner_id=$1 AND kind=$2 AND active=1 AND stop_sell=1 AND ends_on>=$3 ORDER BY starts_on,id`, [ownerId, CLOSED_PERIOD_KIND, checkIn])).rows;
  if (!rows.length) return null;
  const held = (d: string) => Boolean(already && already.checkIn <= d && d < already.checkOut);
  const dates = (closedNights(rows, checkIn, checkOut) as string[]).filter((d) => !held(d));
  if (!dates.length) return null;
  // the block of the first new closed night (closedStay over that night alone)
  const first = closedStay(rows, dates[0], new Date(Date.parse(`${dates[0]}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10));
  if (!first) return null;
  return { from: first.from, to: first.to, reopensOn: first.reopensOn, message: first.message, dates };
}
