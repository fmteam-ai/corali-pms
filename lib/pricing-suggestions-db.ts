import { typeNights } from "@/lib/commercial/rates";
import { db } from "@/lib/db";
import { addDays, hotelToday } from "@/lib/tape-chart";
import { applyCompset, buildSuggestions, suggestionKey, type CompsetNote, type Suggestion } from "@/lib/pricing-suggestions";
import { compsetIndex } from "@/lib/revenue-analytics";

const HORIZON_DAYS = 60;

/** Open suggestions for the next 60 days (already approved or dismissed ones are hidden). */
export async function openSuggestions(ownerId: string): Promise<(Suggestion & CompsetNote & { key: string; rooms: number })[]> {
  const today = hotelToday();
  // D-03/D-04: occupancy (incl. bookings without a room) and the current price from lib/commercial/rates.ts.
  const [nights, decided, comp] = await Promise.all([
    typeNights((sql, params) => db().query(sql, params), ownerId, today, addDays(today, HORIZON_DAYS)),
    db().query(`SELECT suggestion_key FROM pricing_suggestion_decisions WHERE owner_id=$1`, [ownerId]),
    db().query(`SELECT cr.stay_date,cr.rate_cents FROM competitor_rates cr JOIN competitors c ON c.id=cr.competitor_id AND c.owner_id=cr.owner_id AND c.active=1 WHERE cr.owner_id=$1 AND cr.stay_date>=$2 AND cr.stay_date<=$3 AND cr.sold_out=0 AND cr.rate_cents IS NOT NULL`, [ownerId, today, addDays(today, HORIZON_DAYS)]),
  ]);
  const done = new Set(decided.rows.map((r) => String(r.suggestion_key)));
  const totals = new Map<string, number>();
  for (const r of nights) totals.set(r.roomType, Math.max(totals.get(r.roomType) ?? 0, r.total));
  const ourRate = new Map(nights.map((r) => [`${r.roomType}|${r.date}`, r.rateCents]));
  const compByDate = new Map<string, number[]>();
  for (const r of comp.rows) compByDate.set(String(r.stay_date), [...(compByDate.get(String(r.stay_date)) ?? []), Number(r.rate_cents)]);
  // Average compset index over the suggestion's nights that have competitor data.
  const compset = (s: Suggestion) => {
    const idx: number[] = [], med: number[] = [];
    for (let d = s.startsOn; d <= s.endsOn; d = addDays(d, 1)) {
      const c = compsetIndex(ourRate.get(`${s.roomType}|${d}`) ?? 0, compByDate.get(d) ?? []);
      if (c.index !== null) { idx.push(c.index); med.push(c.median!); }
    }
    return idx.length ? { index: Math.round(idx.reduce((a, b) => a + b, 0) / idx.length), median: Math.round(med.reduce((a, b) => a + b, 0) / med.length) } : { index: null, median: null };
  };
  return buildSuggestions(nights.map((r) => ({ date: r.date, roomType: r.roomType, occupied: r.occupied, total: r.total })), today)
    .map((s) => { const c = compset(s); return applyCompset(s, c.index, c.median); })
    .map((s) => ({ ...s, key: suggestionKey(s), rooms: totals.get(s.roomType) ?? 0 }))
    .filter((s) => !done.has(s.key));
}
