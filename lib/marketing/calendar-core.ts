// Social Manager S5 — Content calendar (pure). Weekly / monthly views in Europe/Athens, DST-safe:
//  • a local date + time is turned into an instant through the zone's real offset at that moment (Intl), not a fixed
//    +2/+3; a time that does not exist (spring forward, 03:00–03:59 on the last Sunday of March) moves forward by the
//    gap; an ambiguous time (fall back, 03:00–03:59 on the last Sunday of October) takes the first occurrence (EEST);
//  • days and weeks are calendar dates (YYYY-MM-DD), weeks start on Monday;
//  • suggestions are seeded from the S3 opportunities (window, language, channels) — drafts only, nothing is posted.
// Alias-free so tests can import it.
import type { Opportunity } from "./opportunities-core.ts";
import type { Format, Lang, Topic } from "./content-core.ts";

export const TZ = "Europe/Athens";
const DAY = 86_400_000;

const parts = (ms: number) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}`, y: +p.year, mo: +p.month, d: +p.day, h: +p.hour, mi: +p.minute, s: +p.second };
};
/** Offset of Athens from UTC at an instant, in minutes (120 or 180). */
export function athensOffsetMinutes(ms: number): number {
  const p = parts(ms);
  return Math.round((Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s) - Math.floor(ms / 1000) * 1000) / 60_000);
}
/** Instant (ms) → Athens calendar date and HH:MM. */
export const toAthens = (ms: number) => { const p = parts(ms); return { date: p.date, time: p.time }; };

export const validDate = (d: string) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;
export const validTime = (t: string) => /^([01]\d|2[0-3]):[0-5]\d$/.test(t);

/**
 * Athens local date + HH:MM → instant (ms). Gap (non-existent local time) → shifted forward by the gap; overlap
 * (repeated local time) → the earlier instant. Throws on malformed input.
 */
export function athensToUtc(date: string, time: string): number {
  if (!validDate(date) || !validTime(time)) throw new Error("INVALID_LOCAL_TIME");
  const [y, mo, d] = date.split("-").map(Number), [h, mi] = time.split(":").map(Number);
  const wall = Date.UTC(y, mo - 1, d, h, mi);
  // Candidates with each offset the zone uses; keep those that read back as the same wall time.
  const candidates = [180, 120].map((off) => wall - off * 60_000).filter((ms) => { const p = parts(ms); return p.date === date && p.time === time; });
  if (candidates.length) return Math.min(...candidates);
  // Spring-forward gap: the wall time is skipped — use the instant one hour later on the wall clock's old offset.
  return wall - 120 * 60_000;
}

export const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const weekday = (d: string) => (new Date(`${d}T00:00:00Z`).getUTCDay() + 6) % 7; // Monday = 0

/** The Monday-to-Sunday week containing `d`. */
export function weekOf(d: string): { start: string; end: string; days: string[] } {
  const start = addDays(d, -weekday(d));
  const days = Array.from({ length: 7 }, (_, i) => addDays(start, i));
  return { start, end: days[6], days };
}

/** The month containing `d`, padded to whole Monday-start weeks for a grid. */
export function monthOf(d: string): { start: string; end: string; month: string; days: string[]; grid: string[] } {
  const month = d.slice(0, 7), start = `${month}-01`;
  const next = new Date(Date.UTC(+month.slice(0, 4), +month.slice(5, 7), 1)).toISOString().slice(0, 10);
  const end = addDays(next, -1);
  const days: string[] = [];
  for (let x = start; x <= end; x = addDays(x, 1)) days.push(x);
  const gridStart = weekOf(start).start, gridEnd = weekOf(end).end;
  const grid: string[] = [];
  for (let x = gridStart; x <= gridEnd; x = addDays(x, 1)) grid.push(x);
  return { start, end, month, days, grid };
}

/** [from, to) instants of a range of Athens dates (to = the midnight after `endDate`), DST-safe. */
export const rangeInstants = (startDate: string, endDate: string) => ({ from: athensToUtc(startDate, "00:00"), to: athensToUtc(addDays(endDate, 1), "00:00") });

/** Groups items by their Athens date. */
export function byAthensDay<T extends { scheduledAt: number | null }>(items: T[]): Record<string, T[]> {
  const out: Record<string, T[]> = {};
  for (const i of items) if (i.scheduledAt !== null) (out[toAthens(i.scheduledAt).date] ??= []).push(i);
  for (const k of Object.keys(out)) out[k].sort((a, b) => Number(a.scheduledAt) - Number(b.scheduledAt));
  return out;
}

// ───────────────────────────── suggestions from S3 opportunities ─────────────────────────────

/** Default posting time per format (Athens local). */
export const SLOT_TIME: Record<Format, string> = {
  facebook_feed: "19:00", facebook_story: "12:30", facebook_reel: "20:00", instagram_feed: "19:30", instagram_reel: "20:30", instagram_story: "12:00", tiktok_video: "21:00",
};

export type Suggestion = {
  key: string; opportunityId: string; date: string; time: string; scheduledAt: number;
  format: Format; language: Lang; market: string; topic: Topic; campaignKey: string; why: { el: string; en: string };
};

const MARKET_OF_LANG: Record<string, string> = { el: "GR", de: "DE", it: "IT", fr: "FR", es: "ES", en: "INTL" };

/**
 * Draft suggestions for the range [start, end] from the S3 opportunities: in each opportunity's publishing window,
 * organic social → an Instagram post + a Facebook post on the first day (in range), Stories → an Instagram Story
 * two days later, plus a TikTok package (manual) for summer gaps. Market and language come from the opportunity.
 * Nothing is created here; the page offers «create drafts».
 */
export function suggestFromOpportunities(opps: Opportunity[], start: string, end: string, existingKeys: Set<string> = new Set()): Suggestion[] {
  const out: Suggestion[] = [];
  for (const o of opps) {
    const s = o.suggestion;
    const winFrom = s.window.publishFrom > start ? s.window.publishFrom : start;
    const winTo = s.window.publishUntil < end ? s.window.publishUntil : end;
    if (winFrom > winTo) continue;
    const lang = (["el", "en", "fr", "de", "it", "es"].includes(s.language) ? s.language : "en") as Lang;
    const market = MARKET_OF_LANG[lang] ?? "INTL";
    const plan: { format: Format; dayOffset: number }[] = [];
    if (s.channels.includes("organic_social")) plan.push({ format: "instagram_feed", dayOffset: 0 }, { format: "facebook_feed", dayOffset: 0 });
    if (s.channels.includes("instagram_stories")) plan.push({ format: "instagram_story", dayOffset: 2 });
    if (["06", "07", "08", "09"].includes(o.from.slice(5, 7))) plan.push({ format: "tiktok_video", dayOffset: 1 });
    for (const p of plan) {
      const date = addDays(winFrom, p.dayOffset);
      if (date > winTo) continue;
      const key = `${o.id}:${p.format}:${lang}`;
      if (existingKeys.has(key)) continue;
      const time = SLOT_TIME[p.format];
      out.push({
        key, opportunityId: o.id, date, time, scheduledAt: athensToUtc(date, time), format: p.format, language: lang, market,
        topic: s.offerHint ? "offer" : "rooms", campaignKey: `opp-${o.id}`,
        why: { el: `Κενό ${o.from} → ${o.to}: ${o.avgOccupancyPercent}% έναντι στόχου ${o.targetPercent}%.`, en: `Gap ${o.from} → ${o.to}: ${o.avgOccupancyPercent}% vs target ${o.targetPercent}%.` },
      });
    }
  }
  return out.sort((a, b) => a.scheduledAt - b.scheduledAt || a.key.localeCompare(b.key));
}
