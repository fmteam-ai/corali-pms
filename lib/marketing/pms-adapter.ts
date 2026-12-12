// Social Manager S3 — read-only PMS adapter bound to the database. Every marketing module reads the hotel through
// this (never writes bookings, prices or availability; principle 5). Aggregates only, no personal data.
import { db } from "@/lib/db";
import { hotelToday } from "@/lib/tape-chart";
import { loadPmsSnapshot, type PmsSnapshot, type Q } from "@/lib/marketing/pms-adapter-core";

export type { PmsSnapshot, DayAggregate, TypeDay, OriginShare, CountryShare, SeasonRow } from "@/lib/marketing/pms-adapter-core";

export const marketingQuery: Q = (sql, params) => db().query(sql, params) as Promise<{ rows: Record<string, unknown>[] }>;

export function getPmsSnapshot(ownerId: string, opts: { horizonDays?: number; now?: number } = {}): Promise<PmsSnapshot> {
  return loadPmsSnapshot(marketingQuery, ownerId, { today: hotelToday(), now: opts.now, horizonDays: opts.horizonDays ?? 60 });
}
