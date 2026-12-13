// Social Manager S5 — calendar data for the page and the API (app side: PMS snapshot via the S3 read-only adapter).
import { monthOf, rangeInstants, suggestFromOpportunities, weekOf } from "@/lib/marketing/calendar-core";
import { findOpportunities, loadMarketingSettings } from "@/lib/marketing/opportunities-core";
import { getPmsSnapshot } from "@/lib/marketing/pms-adapter";
import { studioState } from "@/lib/marketing/studio";
import { studioQ } from "@/lib/marketing/studio-app";
import { videoNotSupportedYet } from "@/lib/marketing/studio-labels";
import { hotelToday } from "@/lib/tape-chart";

/** The calendar for a week / month around `date`: items, suggestions from opportunities, kill switches. */
export async function calendarData(ownerId: string, v: "week" | "month", date: string) {
  const r = v === "week" ? weekOf(date) : monthOf(date);
  const range = rangeInstants(r.start, r.end);
  const [s, settings, snapshot] = await Promise.all([studioState(studioQ, ownerId, range), loadMarketingSettings(studioQ, ownerId), getPmsSnapshot(ownerId)]);
  const existing = new Set((await studioQ(`SELECT suggestion_key FROM content_items WHERE owner_id=$1 AND suggestion_key IS NOT NULL`, [ownerId])).rows.map((x) => String(x.suggestion_key)));
  const today = hotelToday();
  const suggestions = suggestFromOpportunities(findOpportunities(snapshot, settings), r.start < today ? today : r.start, r.end, existing)
    .filter((s) => !videoNotSupportedYet(s.format)); // review fix S2: no video upload yet
  return { view: v, start: r.start, end: r.end, ...s, suggestions, viewedAt: Date.now() };
}

