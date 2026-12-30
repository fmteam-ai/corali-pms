// Social Manager S3 — Revenue Intelligence & Direct Booking Booster: read-only PMS adapter on a real schema (no
// personal data, D-01 room revenue, D-04 unassigned OTA stays), gap detection per horizon, booking links and their
// exclusion rules, attribution sanitising (checkout → booking), and offer guard rails with owner-only approval.
/* eslint-disable @typescript-eslint/no-explicit-any -- dynamic modules loaded from source for PGlite tests */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { createRequire } from "node:module";
import ts from "typescript";
import { PGlite } from "@electric-sql/pglite";
import { STAYS_SQL, buildSnapshot, countryCode, loadPmsSnapshot, type AdapterStay } from "../lib/marketing/pms-adapter-core.ts";
import { DEFAULT_SETTINGS, HORIZONS, findOpportunities, horizonOf, loadMarketingSettings, opportunityAlerts, parseSettings, saveMarketingSettings, type MarketingSettings } from "../lib/marketing/opportunities-core.ts";
import { LINK_CHECK_TTL_MS, attributionFromSearch, buildBookingLink, checkLink, cleanUtm, linkMessage, linkUsable, rankAlternatives, sanitizeAttribution, shiftedStays, specFromSearch, validateLinkSpec, type LinkSpec, type LiveAvailability } from "../lib/marketing/booking-links-core.ts";
import { canonicalContent, decideOffer, normalizeProposal, offerGuard, offerStateFor, proposalHash, proposeOffer, type OfferProposal } from "../lib/marketing/offers-core.ts";
import { APPROVAL_SOURCES, DECIDABLE, decide, loadDecidableItems, type Executor } from "../lib/approval-center-core.ts";
import { couponProblem, type Coupon } from "../lib/direct-pricing.ts";
import { can } from "../lib/security/permissions.ts";

const O = "hotel-corali";
const DAY = 86_400_000;
const at = (d: string, h = 0) => Date.parse(`${d}T00:00:00Z`) + h * 3_600_000;
async function schema() {
  const d = new PGlite();
  await d.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const q = async (sql: string, p: unknown[]) => ({ rows: (await d.query(sql, p)).rows as Record<string, unknown>[] });
  return { d, q };
}

// ───────────────────────────── 1. read-only PMS adapter ─────────────────────────────

async function seededHotel() {
  const { d, q } = await schema();
  for (const [id, code, type] of [[1, "101", "double"], [2, "102", "double"], [3, "201", "suite"]] as const)
    await d.query(`INSERT INTO rooms(id,owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,$2,$3,$4,2,1,10000,'available')`, [id, O, code, type]);
  await d.query(`INSERT INTO rooms(id,owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES(4,$1,'999','double',2,0,10000,'available')`, [O]);
  const book = async (x: { ref: string; name: string; room: number | null; ext?: string; in: string; out: string; channel: string; status?: string; total: number; created: number; cancelled?: number; country: string }) => Number((await d.query<{ id: number }>(
    `INSERT INTO bookings(owner_id,reference,guest_name,guest_email,guest_phone,guest_country,room_id,external_room_type,check_in,check_out,channel,status,total_cents,balance_cents,created_at,cancelled_at,special_requests) VALUES($1,$2,$3,$4,'+30 6999999999',$5,$6,$7,$8,$9,$10,$11,$12,0,$13,$14,'allergic to nuts') RETURNING id`,
    [O, x.ref, x.name, `${x.name.toLowerCase().replace(/\s/g, ".")}@example.com`, x.country, x.room, x.ext ?? null, x.in, x.out, x.channel, x.status ?? "confirmed", x.total, x.created, x.cancelled ?? null])).rows[0].id);
  const a = await book({ ref: "CR-A", name: "Maria Papadopoulou", room: 1, in: "2027-07-01", out: "2027-07-04", channel: "direct", total: 99999, created: at("2027-06-01"), country: "GR" });
  for (const n of ["2027-07-01", "2027-07-02", "2027-07-03"]) await d.query(`INSERT INTO booking_nightly_rates(owner_id,booking_id,stay_date,amount_cents,original_cents,updated_at) VALUES($1,$2,$3,10000,10000,1)`, [O, a, n]);
  await book({ ref: "CR-B", name: "Hans Mueller", room: 3, in: "2027-07-02", out: "2027-07-03", channel: "Booking.com", total: 20000, created: at("2027-06-25"), country: "DE" });
  await book({ ref: "OTA-C", name: "Karl Schmidt", room: null, ext: "double", in: "2027-07-02", out: "2027-07-05", channel: "booking.com", total: 30000, created: at("2027-06-10"), country: "Germany" });
  await book({ ref: "CR-D", name: "Anna Cancelled", room: 2, in: "2027-07-01", out: "2027-07-10", channel: "direct", status: "cancelled", total: 90000, created: at("2027-05-01"), cancelled: at("2027-06-28"), country: "IT" });
  await book({ ref: "OTA-E", name: "Loft Guest", room: null, ext: "Family Loft", in: "2027-07-03", out: "2027-07-04", channel: "expedia", total: 0, created: at("2027-06-10"), country: "FR" });
  await book({ ref: "CR-LY", name: "Last Year", room: 1, in: "2026-07-02", out: "2026-07-04", channel: "direct", total: 18000, created: at("2026-05-01"), country: "DE" });
  return { d, q };
}

test("adapter: occupancy per date and rooms per category on a real schema — unassigned OTA stays count, sold-out flagged", async () => {
  const { q } = await seededHotel();
  const s = await loadPmsSnapshot(q, O, { today: "2027-07-01", now: at("2027-07-01", 12), horizonDays: 14 });
  assert.deepEqual(s.capacity, { total: 3, byType: { double: 2, suite: 1 } }, "inactive room 999 is not capacity");
  const day = (d: string) => s.days.find((x) => x.date === d)!;
  assert.deepEqual([day("2027-07-01").occupied, day("2027-07-01").available, day("2027-07-01").soldOut], [1, 2, false], "cancelled CR-D does not occupy");
  assert.deepEqual([day("2027-07-02").occupied, day("2027-07-02").soldOut], [3, true], "A + B + unassigned OTA double (D-04)");
  assert.deepEqual(day("2027-07-02").byType, [{ roomType: "double", capacity: 2, occupied: 2, available: 0 }, { roomType: "suite", capacity: 1, occupied: 1, available: 0 }]);
  const third = day("2027-07-03");
  assert.equal(third.soldOut, true, "an unknown-type stay (Family Loft) reduces the hotel total");
  assert.equal(third.byType.find((t) => t.roomType === "suite")!.available, 0, "every category is capped by what the hotel has left (fail closed)");
  assert.equal(day("2027-07-05").occupancyPercent, 0);
  assert.equal(day("2027-07-02").lyOccupancyPercent, 33.3, "364 days earlier (same weekday) last year");
});

test("adapter: ADR from D-01 room revenue, pace / pickup / STLY, cancellations, origin and country mix", async () => {
  const { q } = await seededHotel();
  const s = await loadPmsSnapshot(q, O, { today: "2027-07-01", now: at("2027-07-01", 12), horizonDays: 60 });
  assert.equal(s.adr.horizonRoomNights, 8);
  assert.equal(s.adr.horizonCents, 10000, "A counts its nightly rates (3 × 100 €), not total_cents 999.99 €");
  assert.equal(s.adr.stlyRoomNights, 2); assert.equal(s.adr.stlyCents, 9000);
  assert.equal(s.pickup.last7RoomNights, 8 - 16, "B picked up 1, D's 9 nights were cancelled within 7 days");
  assert.deepEqual(s.cancellations, { last30Bookings: 1, last30RoomNights: 9, last30RatePercent: 33.3 });
  assert.deepEqual(s.originMix.map((o) => [o.channel, o.roomNights, o.sharePercent]), [["booking.com", 4, 50], ["direct", 3, 37.5], ["expedia", 1, 12.5]], "channel names normalised");
  assert.equal(s.seasonality[0].month, "2027-07"); assert.equal(s.seasonality.length, 12);
  assert.ok(s.pace.length === 12 && s.pace[0].stly.roomNights === 2);
  assert.deepEqual(s.countryMixByMonth["07"].map((c) => c.country), ["DE"], "last year's July guest; free text never passes through");
  assert.equal(countryCode("Germany"), "OTHER"); assert.equal(countryCode(" gr "), "GR");
});

test("adapter: aggregates only — no guest names, e-mails, phones, references or notes; read-only", async () => {
  const { d, q } = await seededHotel();
  const before = (await d.query(`SELECT md5(string_agg(t::text,'' ORDER BY t.id)) h FROM bookings t`)).rows;
  const s = await loadPmsSnapshot(q, O, { today: "2027-07-01", now: at("2027-07-01", 12) });
  const json = JSON.stringify(s);
  for (const pii of ["Maria", "Papadopoulou", "Mueller", "Schmidt", "example.com", "6999999999", "CR-A", "OTA-C", "allergic", "Germany"]) assert.equal(json.includes(pii), false, pii);
  for (const col of ["guest_name", "guest_email", "guest_phone", "reference", "special_requests", "guest_first_name"]) assert.equal(STAYS_SQL.includes(col), false, col);
  assert.deepEqual((await d.query(`SELECT md5(string_agg(t::text,'' ORDER BY t.id)) h FROM bookings t`)).rows, before);
  assert.equal((await loadPmsSnapshot(q, "other-hotel", { today: "2027-07-01" })).capacity.total, 0, "owner scoped");
});

// ───────────────────────────── 2. opportunity engine ─────────────────────────────

const TODAY = "2027-05-01";
const stay = (checkIn: string, checkOut: string, roomType = "double", extra: Partial<AdapterStay> = {}): AdapterStay => ({ checkIn, checkOut, status: "confirmed", channel: "direct", roomType, assigned: true, createdAt: at("2027-01-01"), cancelledAt: null, roomRevenueCents: 10000, country: "DE", ...extra });
const plus = (d: string, n: number) => new Date(at(d) + n * DAY).toISOString().slice(0, 10);

function fixture(stays: AdapterStay[], capacity = { double: 8, suite: 2 }) {
  return buildSnapshot({ stays, capacity, today: TODAY, now: at(TODAY, 12), horizonDays: 60 });
}

test("opportunities: gaps below the owner's target per horizon 7 / 14 / 30 / 60, split at horizon edges", () => {
  // 80% booked everywhere (8 of 10) except: 8 May–20 May (2 rooms) and 15 Jun–20 Jun (5 rooms).
  const stays: AdapterStay[] = [];
  for (let i = 0; i < 60; i++) {
    const d = plus(TODAY, i), low = d >= "2027-05-08" && d < "2027-05-20", mid = d >= "2027-06-15" && d < "2027-06-20";
    const n = low ? 2 : mid ? 5 : 8;
    for (let r = 0; r < n; r++) stays.push(stay(d, plus(d, 1), r < 7 ? "double" : "suite"));
  }
  const s = fixture(stays);
  const opps = findOpportunities(s, { ...DEFAULT_SETTINGS, occupancyTargetPercent: 75 });
  assert.equal(horizonOf(TODAY, TODAY), 7); assert.equal(horizonOf(TODAY, plus(TODAY, 59)), 60);
  // Review fix M1: the buckets are inclusive as documented — 0–7 → 7, 8–14 → 14, 15–30 → 30, 31–60 → 60, beyond → null.
  assert.equal(horizonOf(TODAY, plus(TODAY, 7)), 7); assert.equal(horizonOf(TODAY, plus(TODAY, 8)), 14);
  assert.equal(horizonOf(TODAY, plus(TODAY, 14)), 14); assert.equal(horizonOf(TODAY, plus(TODAY, 15)), 30);
  assert.equal(horizonOf(TODAY, plus(TODAY, 30)), 30); assert.equal(horizonOf(TODAY, plus(TODAY, 31)), 60);
  assert.equal(horizonOf(TODAY, plus(TODAY, 60)), 60); assert.equal(horizonOf(TODAY, plus(TODAY, 61)), null); assert.equal(horizonOf(TODAY, plus(TODAY, -1)), null);
  const ranges = opps.map((o) => [o.horizon, o.from, o.to]).sort((a, b) => String(a[1]).localeCompare(String(b[1])));
  // Day 7 (8 May) is the last night of the 7-day bucket (M1), so the low stretch splits 7 / 14 / 30.
  assert.deepEqual(ranges, [[7, "2027-05-08", "2027-05-09"], [14, "2027-05-09", "2027-05-16"], [30, "2027-05-16", "2027-05-20"], [60, "2027-06-15", "2027-06-20"]]);
  const first = opps.find((o) => o.from === "2027-05-09")!;
  assert.equal(first.avgOccupancyPercent, 20); assert.equal(first.roomNightsToTarget, 7 * 6, "ceil(75% of 10) − 2 = 6 per night");
  assert.equal(first.severity, "high");
  assert.deepEqual(first.availableByType, [{ roomType: "double", minAvailable: 6 }, { roomType: "suite", minAvailable: 2 }]);
  assert.ok(HORIZONS.includes(first.horizon));
  // Above the target → nothing; a higher target finds the 80% nights too.
  assert.equal(findOpportunities(s, { ...DEFAULT_SETTINGS, occupancyTargetPercent: 10 }).length, 0);
  assert.ok(findOpportunities(s, { ...DEFAULT_SETTINGS, occupancyTargetPercent: 90 }).some((o) => o.from === TODAY));
});

test("opportunities: sold-out nights are never part of a gap (and split it); tiny gaps are noise", () => {
  const stays = [stay("2027-05-10", "2027-05-11", "double"), ...Array.from({ length: 10 }, (_, i) => stay("2027-05-12", "2027-05-13", i < 8 ? "double" : "suite"))];
  const s = fixture(stays);
  const sold = s.days.find((d) => d.date === "2027-05-12")!;
  assert.equal(sold.soldOut, true);
  const opps = findOpportunities(s, { ...DEFAULT_SETTINGS, occupancyTargetPercent: 75 });
  for (const o of opps) assert.ok(!(o.from <= "2027-05-12" && o.to > "2027-05-12"), `${o.from}→${o.to} contains a sold-out night`);
  assert.ok(opps.some((o) => o.to === "2027-05-12") && opps.some((o) => o.from === "2027-05-13"), "the gap is split at the sold-out night");
  // 80% everywhere, one night at 70%: 1 room night short of 75% → below minGapRoomNights (2) → not an opportunity.
  const tiny = fixture(Array.from({ length: 60 }, (_, i) => Array.from({ length: plus(TODAY, i) === "2027-05-20" ? 7 : 8 }, (_, r) => stay(plus(TODAY, i), plus(TODAY, i + 1), r < 6 ? "double" : "suite"))).flat());
  assert.equal(findOpportunities(tiny, { ...DEFAULT_SETTINGS, occupancyTargetPercent: 75 }).length, 0, "below minGapRoomNights → dropped");
  assert.equal(findOpportunities(tiny, { ...DEFAULT_SETTINGS, occupancyTargetPercent: 75, minGapRoomNights: 1 }).length, 1);
});

test("opportunities: reasoned suggestion — market, language, channel, window, cost; paid only within the owner's limit", () => {
  // The 60-day horizon starts on day 31 (1 June, review fix M1): last year's June guests are Italian.
  const ly = Array.from({ length: 6 }, () => stay("2026-06-10", "2026-06-14", "double", { country: "IT" }));
  const s = fixture(ly);
  const noBudget = findOpportunities(s, { ...DEFAULT_SETTINGS, occupancyTargetPercent: 75 });
  const late = noBudget.find((o) => o.horizon === 60)!;
  assert.equal(late.suggestion.market, "IT", "last year's main market for the gap's month (June)"); assert.equal(late.suggestion.language, "it");
  assert.ok(!late.suggestion.channels.includes("meta_ads"), "no monthly ads limit → no paid suggestion");
  assert.deepEqual(late.suggestion.expectedCost, { minCents: 0, maxCents: 0, paid: false });
  assert.ok(late.suggestion.reasons.some((r) => /όριο δαπάνης/.test(r.el)));
  assert.equal(late.suggestion.window.publishFrom, plus(late.from, -21)); assert.equal(late.suggestion.window.publishUntil, plus(late.from, -1));
  const withBudget = findOpportunities(s, { ...DEFAULT_SETTINGS, occupancyTargetPercent: 75, maxMonthlyAdsCents: 20000 }).find((o) => o.horizon === 60)!;
  assert.ok(withBudget.suggestion.channels.includes("meta_ads"));
  assert.ok(withBudget.suggestion.expectedCost.paid && withBudget.suggestion.expectedCost.maxCents <= 20000 && withBudget.suggestion.expectedCost.minCents > 0, "capped at the monthly limit");
  const soon = noBudget.find((o) => o.horizon === 7)!;
  assert.equal(soon.suggestion.market, "GR"); assert.equal(soon.suggestion.language, "el");
  assert.ok(soon.suggestion.channels.includes("instagram_stories") && !soon.suggestion.channels.includes("meta_ads"));
  assert.equal(soon.suggestion.window.publishFrom, TODAY);
  assert.ok(soon.suggestion.offerHint, "large gap close to arrival → consider an offer (approval needed)");
  assert.match(soon.suggestion.creativeIdea.el, /τελευταίας στιγμής/);
  const alerts = opportunityAlerts(noBudget, "el");
  assert.ok(alerts.length >= 1 && alerts[0].level === "warning" && alerts[0].href.startsWith("/pms/marketing/opportunities#"));
  assert.match(alerts[0].title, /στόχος 75%/);
});

test("opportunities: owner settings per owner — defaults, clamping, malformed JSON", async () => {
  assert.deepEqual(parseSettings(null), DEFAULT_SETTINGS);
  assert.equal(parseSettings({ occupancy_target_percent: 400, settings_json: "{bad" }).occupancyTargetPercent, 100);
  assert.equal(parseSettings({ settings_json: JSON.stringify({ maxDiscountPercent: 99, costPerRoomNightCents: -5 }) }).maxDiscountPercent, 50);
  const { q } = await schema();
  assert.deepEqual(await loadMarketingSettings(q, O), DEFAULT_SETTINGS);
  const saved = await saveMarketingSettings(q, O, { ...DEFAULT_SETTINGS, occupancyTargetPercent: 82, costPerRoomNightCents: 2500 }, 1, 1);
  assert.equal(saved.occupancyTargetPercent, 82);
  assert.deepEqual(await loadMarketingSettings(q, O), saved);
  assert.deepEqual(await loadMarketingSettings(q, "other-hotel"), DEFAULT_SETTINGS, "stored per owner");
  await saveMarketingSettings(q, O, { ...saved, occupancyTargetPercent: 60 }, 1, 2);
  assert.equal((await loadMarketingSettings(q, O)).occupancyTargetPercent, 60, "upsert");
});

// ───────────────────────────── 3. booking links ─────────────────────────────

const spec: LinkSpec = { checkIn: "2027-06-10", checkOut: "2027-06-13", adults: 2, children: 0, rooms: 1, lang: "el", roomType: "double", offerCode: "JUNE10", cid: "opp-abc123", utm: { source: "instagram", medium: "social", campaign: "june-gap" } };
const live = (over: Partial<LiveAvailability> = {}): LiveAvailability => ({ checkedAt: at("2027-05-01", 12), bookingOpen: true, rooms: [{ roomType: "double", name: "Δίκλινο", availableCount: 2, plans: [{ key: "flexible", totalCents: 36000 }, { key: "direct_web", totalCents: 34200 }] }, { roomType: "suite", name: "Σουίτα", availableCount: 1, plans: [{ key: "flexible", totalCents: 60000 }] }], coupon: { code: "JUNE10", problem: null, applied: true }, ...over });
const approved = { code: "JUNE10", status: "approved" as const, couponActive: true, validTo: "2027-06-01" };

test("links: URL carries dates, party, room type, approved offer, cid and UTM; invalid specs get no link", () => {
  const url = new URL(buildBookingLink("https://booking.hotelcorali.gr", spec, TODAY));
  assert.equal(url.pathname, "/book");
  const p = url.searchParams;
  assert.deepEqual([p.get("checkIn"), p.get("checkOut"), p.get("adults"), p.get("rooms"), p.get("lang"), p.get("roomType"), p.get("coupon"), p.get("cid"), p.get("utm_source"), p.get("utm_medium"), p.get("utm_campaign")], ["2027-06-10", "2027-06-13", "2", "1", "el", "double", "JUNE10", "opp-abc123", "instagram", "social", "june-gap"]);
  assert.deepEqual(specFromSearch(url.search).cid, "opp-abc123");
  assert.equal(specFromSearch(url.search).offerCode, "JUNE10");
  assert.throws(() => buildBookingLink("https://x.test", { ...spec, checkIn: "2027-04-01", checkOut: "2027-04-03" }, TODAY), /DATES_PAST/);
  assert.throws(() => buildBookingLink("https://x.test", { ...spec, cid: "bad id<script>" }, TODAY), /INVALID_CID/);
  assert.throws(() => buildBookingLink("https://x.test", { ...spec, checkOut: "2027-09-10" }, TODAY), /TOO_LONG/);
  assert.throws(() => buildBookingLink("https://x.test", { ...spec, utm: { ...spec.utm, source: "<img src=x>" } }, TODAY), /INVALID_UTM/);
  assert.deepEqual(validateLinkSpec({ ...spec, offerCode: "bad code" }, TODAY), ["INVALID_OFFER"]);
});

test("links: live check excludes sold-out dates, a room type no longer free, unapproved / expired / non-applying offers, closed booking", () => {
  const ok = checkLink(spec, live(), { today: TODAY, offer: approved });
  assert.deepEqual([ok.ok, ok.problems, ok.priceFromCents], [true, [], 34200]);
  assert.deepEqual(checkLink(spec, live({ rooms: [] }), { today: TODAY, offer: approved }).problems, ["SOLD_OUT"]);
  assert.deepEqual(checkLink(spec, live({ rooms: live().rooms.filter((r) => r.roomType !== "double") }), { today: TODAY, offer: approved }).problems, ["ROOM_TYPE_UNAVAILABLE"]);
  assert.ok(checkLink(spec, live(), { today: TODAY, offer: { ...approved, status: "pending" } }).problems.includes("OFFER_NOT_APPROVED"));
  assert.ok(checkLink(spec, live(), { today: TODAY, offer: { ...approved, couponActive: false } }).problems.includes("OFFER_NOT_APPROVED"));
  assert.ok(checkLink(spec, live(), { today: TODAY, offer: null }).problems.includes("OFFER_NOT_APPROVED"), "a code that is not a marketing offer");
  assert.ok(checkLink(spec, live(), { today: "2027-06-02", offer: approved }).problems.includes("OFFER_EXPIRED"));
  assert.ok(checkLink(spec, live({ coupon: { code: "JUNE10", problem: "EXPIRED", applied: false } }), { today: TODAY, offer: approved }).problems.includes("OFFER_EXPIRED"));
  assert.ok(checkLink(spec, live({ coupon: { code: "JUNE10", problem: "STAY_OUTSIDE", applied: false } }), { today: TODAY, offer: approved }).problems.includes("OFFER_NOT_APPLICABLE"));
  assert.ok(checkLink(spec, live({ coupon: { code: "JUNE10", problem: null, applied: false } }), { today: TODAY, offer: approved }).problems.includes("OFFER_NOT_APPLICABLE"), "engine did not apply it");
  assert.ok(checkLink(spec, live({ bookingOpen: false }), { today: TODAY, offer: approved }).problems.includes("BOOKING_CLOSED"));
  assert.ok(checkLink({ ...spec, rooms: 2 }, live(), { today: TODAY, offer: approved }).problems.includes("ROOM_TYPE_UNAVAILABLE") === false, "2 doubles free");
  assert.ok(checkLink({ ...spec, rooms: 3 }, live(), { today: TODAY, offer: approved }).problems.includes("SOLD_OUT"));
});

test("links: a check goes stale after 15 minutes; alternatives and the guest message when a link no longer holds", () => {
  const c = checkLink(spec, live(), { today: TODAY, offer: approved });
  assert.equal(linkUsable(c, c.checkedAt + LINK_CHECK_TTL_MS).usable, true);
  const stale = linkUsable(c, c.checkedAt + LINK_CHECK_TTL_MS + 1);
  assert.deepEqual([stale.usable, stale.problems], [false, ["STALE_AVAILABILITY"]]);
  assert.equal(linkUsable(c, c.checkedAt - 5 * 60_000).usable, false, "a check from the future is not trusted");
  assert.deepEqual(shiftedStays(spec, TODAY, 2).map((x) => x.checkIn), ["2027-06-11", "2027-06-09", "2027-06-12", "2027-06-08"]);
  assert.deepEqual(shiftedStays({ checkIn: "2027-05-01", checkOut: "2027-05-03" }, "2027-05-01", 1).map((x) => x.checkIn), ["2027-05-02"], "never before today");
  const sameDates = live({ rooms: live().rooms.filter((r) => r.roomType === "suite") });
  const alts = rankAlternatives(spec, sameDates, [
    { checkIn: "2027-06-11", checkOut: "2027-06-14", live: live({ rooms: [] }) },
    { checkIn: "2027-06-09", checkOut: "2027-06-12", live: live() },
    { checkIn: "2027-06-12", checkOut: "2027-06-15", live: live({ bookingOpen: false }) },
  ]);
  assert.deepEqual(alts.map((a) => [a.kind, a.roomType, a.checkIn, a.priceFromCents]), [["other_room", "suite", "2027-06-10", 60000], ["other_dates", "double", "2027-06-09", 34200]]);
  assert.match(linkMessage(["SOLD_OUT"], "el"), /εναλλακτικές/);
  assert.match(linkMessage(["ROOM_TYPE_UNAVAILABLE"], "en"), /no longer available/);
  assert.match(linkMessage(["OFFER_EXPIRED"], "el"), /έχει λήξει/);
  assert.equal(linkMessage([], "el"), "");
});

test("links wiring: the booking page checks a link when opened and keeps attribution; the engine still decides", () => {
  const page = readFileSync("app/book/page.tsx", "utf8");
  assert.match(page, /<BookingLinkNotice\/><BookingForm\/>/);
  const notice = readFileSync("app/book/link-notice.tsx", "utf8");
  assert.match(notice, /\/api\/public\/booking-link\?/); assert.match(notice, /sessionStorage/);
  const form = readFileSync("app/book/booking-form.tsx", "utf8");
  assert.match(form, /attribution:storedAttribution\(\)/);
  assert.match(form, /setCouponCode\(linkCode\)/);
  const route = readFileSync("app/api/public/booking-link/route.ts", "utf8");
  assert.match(route, /allowAttempt\(`booking-link:ip:/); assert.match(route, /withAlternatives: true/);
  const lib = readFileSync("lib/marketing/booking-links.ts", "utf8");
  assert.match(lib, /publicAvailability\(/, "same engine function as the booking page and checkout");
  assert.match(lib, /if \(!result\.usable\) return \{ ok: false/);
});

// ───────────────────────────── 4. attribution ─────────────────────────────

test("attribution: sanitised, length-limited, ids strict, landing time bounded; junk never throws", () => {
  const now = at("2027-05-01", 12);
  const a = sanitizeAttribution({ utm_source: " instagram ", utm_medium: "social<script>alert(1)</script>", utm_campaign: "Καλοκαίρι 2027 — προσφορά!", utm_content: "x".repeat(500), utm_term: { evil: 1 }, cid: "opp-abc_123", lead_id: "lead 42", landing_at: now - 60_000, total_cents: 1, price: 0 }, now);
  assert.equal(a.utm_source, "instagram");
  assert.equal(a.utm_medium, "socialscriptalert1/script");
  assert.equal(a.utm_campaign, "Καλοκαίρι 2027 προσφορά", "Greek letters kept, punctuation dropped");
  assert.equal(a.utm_content!.length, 100);
  assert.equal(a.utm_term, null);
  assert.equal(a.cid, "opp-abc_123"); assert.equal(a.lead_id, null, "an id is never repaired");
  assert.equal(a.landing_at, now - 60_000);
  assert.deepEqual(Object.keys(a).sort(), ["cid", "landing_at", "lead_id", "utm_campaign", "utm_content", "utm_medium", "utm_source", "utm_term"], "money-like keys are ignored");
  assert.equal(sanitizeAttribution({ cid: "c1", landing_at: now - 200 * DAY }, now).landing_at, null);
  assert.equal(sanitizeAttribution({ cid: "c1", landing_at: now + DAY }, now).landing_at, null);
  assert.equal(sanitizeAttribution({ landing_at: now }, now).landing_at, null, "a landing time alone is not attribution");
  for (const junk of [null, undefined, "x", 5, [1, 2], { utm_source: "\u0000\u0007" }]) assert.doesNotThrow(() => sanitizeAttribution(junk, now));
  assert.equal(cleanUtm("\u0000\u0007"), null);
  const fromUrl = attributionFromSearch("?utm_source=facebook&utm_medium=dm&cid=c-9&lead=L_1", now);
  assert.deepEqual([fromUrl.utm_source, fromUrl.utm_medium, fromUrl.cid, fromUrl.lead_id, fromUrl.landing_at], ["facebook", "dm", "c-9", "L_1", now]);
});

const require = createRequire(import.meta.url);
function moduleFromSource(path: string, dependencies: Record<string, unknown> = {}) {
  const compiled = ts.transpileModule(readFileSync(path, "utf8"), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  const exports: Record<string, unknown> = {};
  vm.runInNewContext(compiled, { exports, require: (name: string) => (name in dependencies ? dependencies[name] : require(name)), console, Date, JSON, String, Number, Math, Map, Set, Array, Error, Promise, Object, Buffer, Intl, crypto }, { filename: path });
  return exports as Record<string, any>;
}

test("attribution: written at the engine's checkout and copied to the booking it creates (never used as money)", async () => {
  const route = readFileSync("app/api/public/checkout/route.ts", "utf8");
  assert.match(route, /attribution:z\.unknown\(\)\.optional\(\)/, "bad attribution can never fail a checkout");
  assert.match(route, /const a=sanitizeAttribution\(i\.attribution,now\)/);
  assert.match(route, /refund_percent,utm_source,utm_medium,utm_campaign,utm_content,utm_term,cid,lead_id,landing_at(,room_prices_json)?(,extras_breakdown)?\) VALUES/);
  assert.match(route, /plan\.refundPercent,a\.utm_source,a\.utm_medium,a\.utm_campaign,a\.utm_content,a\.utm_term,a\.cid,a\.lead_id,a\.landing_at(,JSON\.stringify\(roomPrices\))?(,JSON\.stringify\(extraItems\))?(,i\.accessAcknowledged===true\?1:0)?\]/);
  const cols = route.match(/INSERT INTO booking_sessions\(([^)]*)\)/)![1].split(",").length, vals = route.match(/VALUES\((\$1,[^)]*)\) RETURNING id/)![1].split(",").length;
  assert.equal(cols, vals, "every column has a value");
  assert.equal(/a\.(utm|cid|lead|landing)[^,;]*(Cents|total|price)/i.test(route), false);
  const { d } = await schema();
  const pool = { query: async (sql: string, p: unknown[] = []) => { const r = await d.query(sql, p); return { rows: r.rows as Record<string, any>[], rowCount: r.affectedRows || r.rows.length }; } };
  await d.query(`INSERT INTO rooms(id,owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES(1,$1,'101','double',2,1,10000,'available')`, [O]);
  const a = sanitizeAttribution({ utm_source: "instagram", utm_medium: "social", utm_campaign: "june-gap", cid: "opp-abc", lead_id: "L1", landing_at: Date.now() - 1000 });
  const s = (await d.query<Record<string, any>>(`INSERT INTO booking_sessions(owner_id,token,guest_first_name,guest_last_name,guest_email,guest_phone,country,check_in,check_out,guests,rooms_count,room_allocations,room_key,room_subtotal_cents,total_cents,status,recovery_due_at,created_at,updated_at,utm_source,utm_medium,utm_campaign,utm_content,utm_term,cid,lead_id,landing_at)
    VALUES($1,'tok','Anna','G','a@example.com','+30','GR','2027-07-10','2027-07-12',2,1,'[1]','double',20000,20000,'payment_pending',$2,$2,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`, [O, Date.now() + 60_000, a.utm_source, a.utm_medium, a.utm_campaign, a.utm_content, a.utm_term, a.cid, a.lead_id, a.landing_at])).rows[0];
  const fulfillment = moduleFromSource("lib/booking-fulfillment.ts", { "@/lib/folio-db": { postOnlineFolio: async () => undefined }, "@/lib/pms-notifications": { pushNotification: async () => 1 }, "@/lib/stripe-fulfillment": moduleFromSource("lib/stripe-fulfillment.ts"), "@/lib/channel-sync": { enqueueAvailability: async () => undefined } });
  const id = await fulfillment.fulfillBookingSession(pool, O, s, { provider: "stripe", reference: "pi_1", amountCents: 20000 });
  const b = (await d.query<Record<string, any>>(`SELECT channel,total_cents,utm_source,utm_medium,utm_campaign,utm_content,cid,lead_id,landing_at FROM bookings WHERE id=$1`, [id])).rows[0];
  assert.deepEqual({ ...b, landing_at: Number(b.landing_at), total_cents: Number(b.total_cents) }, { channel: "direct", total_cents: 20000, utm_source: "instagram", utm_medium: "social", utm_campaign: "june-gap", utm_content: null, cid: "opp-abc", lead_id: "L1", landing_at: a.landing_at });
});

// ───────────────────────────── 5. offers: guard rails + owner approval ─────────────────────────────

const rails: MarketingSettings = { ...DEFAULT_SETTINGS, maxDiscountPercent: 15, minMarginPercent: 30, costPerRoomNightCents: 3000, maxOfferValidityDays: 60 };
const ctx = { today: TODAY, referenceAdrCents: 10000, paymentFeePercent: 1.5 };
const proposal: OfferProposal = normalizeProposal({ code: "june10", discountType: "percentage", discountValue: 10, validFrom: TODAY, validTo: "2027-06-01", stayFrom: "2027-06-01", stayTo: "2027-06-30", maxUses: 20, combinable: false, termsEl: "Έκπτωση 10% για διαμονές Ιουνίου, κράτηση έως 1/6.", termsEn: "10% off June stays, book by 1 June.", opportunityId: "abc", cid: "opp-abc" });

test("offers: guard rails — max discount, min margin (cost known), expiry within limit, use limit, terms", () => {
  assert.equal(proposal.code, "JUNE10");
  const ok = offerGuard(proposal, rails, ctx);
  assert.deepEqual([ok.ok, ok.discountPercent, ok.marginPercent], [true, 10, 65.2], "90 € − 1.35 € fee − 30 € cost = 58.65 € of 90 €");
  assert.ok(offerGuard({ ...proposal, discountValue: 20 }, rails, ctx).problems.includes("DISCOUNT_TOO_HIGH"));
  assert.ok(offerGuard({ ...proposal, discountType: "fixed", discountValue: 2000 }, rails, ctx).problems.includes("DISCOUNT_TOO_HIGH"), "20 € of a 100 € night = 20%");
  assert.ok(offerGuard(proposal, { ...rails, costPerRoomNightCents: null }, ctx).problems.includes("MARGIN_UNKNOWN"), "unknown cost → refused (fail closed)");
  assert.ok(offerGuard(proposal, rails, { ...ctx, referenceAdrCents: 0 }).problems.includes("MARGIN_UNKNOWN"));
  assert.ok(offerGuard(proposal, { ...rails, costPerRoomNightCents: 6500 }, ctx).problems.includes("MARGIN_TOO_LOW"));
  assert.ok(offerGuard({ ...proposal, validTo: "2027-12-31" }, rails, ctx).problems.includes("EXPIRY_TOO_FAR"));
  assert.ok(offerGuard({ ...proposal, validTo: "2027-04-01", validFrom: "2027-03-01" }, rails, ctx).problems.includes("EXPIRED"));
  assert.ok(offerGuard({ ...proposal, validTo: "" }, rails, ctx).problems.includes("EXPIRY_INVALID"), "no expiry → refused");
  assert.ok(offerGuard({ ...proposal, maxUses: NaN }, rails, ctx).problems.includes("MAX_USES_INVALID"), "unlimited codes are refused");
  assert.ok(offerGuard({ ...proposal, termsEn: "" }, rails, ctx).problems.includes("TERMS_MISSING"));
  assert.ok(offerGuard({ ...proposal, code: "Ω!" }, rails, ctx).problems.includes("CODE_INVALID"));
  assert.equal(proposalHash(proposal), proposalHash(normalizeProposal(JSON.parse(canonicalContent(proposal)))), "stable content hash");
});

test("offers: a proposal creates an INACTIVE code; only the owner's approval (re-checked) activates it — never automatic", async () => {
  const { d, q } = await schema();
  await assert.rejects(proposeOffer(q, O, 2, { ...proposal, discountValue: 40 }, rails, ctx, 1), /GUARD_FAILED/);
  assert.equal(Number((await d.query<{ n: number }>(`SELECT count(*)::int n FROM coupons`)).rows[0].n), 0, "nothing stored when the guard fails");
  const { id, couponId } = await proposeOffer(q, O, 2, proposal, rails, ctx, at(TODAY, 9));
  await assert.rejects(proposeOffer(q, O, 2, proposal, rails, ctx, 2), /CODE_TAKEN/);
  const coupon = (await d.query<Record<string, any>>(`SELECT * FROM coupons WHERE id=$1`, [couponId])).rows[0];
  assert.deepEqual([Number(coupon.active), coupon.purpose, coupon.code], [0, "marketing", "JUNE10"]);
  assert.equal(couponProblem(coupon as Coupon, { today: TODAY }), "INACTIVE", "the booking engine refuses it until approved");
  assert.deepEqual(await offerStateFor(q, O, "june10"), { code: "JUNE10", status: "pending", couponActive: false, validTo: "2027-06-01" });

  // Approval Center: listed under marketing.approve with the hash of the exact proposal; admin cannot approve.
  assert.ok(APPROVAL_SOURCES.some((s) => s.key === "marketing_offers" && s.permission === "marketing.approve"));
  assert.equal(DECIDABLE.marketing_offers.permission, "marketing.approve");
  const owner = (p: string) => can("owner", p as never), admin = (p: string) => can("admin", p as never);
  assert.equal((await loadDecidableItems(q, O, admin, "el")).items.length, 0, "admin does not even see it as decidable");
  const { items } = await loadDecidableItems(q, O, owner, "el", at(TODAY, 10));
  const item = items.find((i) => i.source === "marketing_offers" && i.id === id)!;
  assert.equal(item.hash, proposalHash(proposal)); assert.match(item.title, /Προσφορά marketing: JUNE10/);
  const ex: Record<string, Executor> = { marketing_offers: ({ ownerId, itemId, approve, reason, actorId }) => decideOffer(q, ownerId, itemId, approve, reason, actorId, rails, ctx) };
  const base = { ownerId: O, source: "marketing_offers", itemId: id, approve: true, reason: "", hash: item.hash, viewedAt: at(TODAY, 10) };
  assert.equal((await decide(q, { ...base, idempotencyKey: "adm-key-000000001", actor: { id: 3, may: admin } }, ex, at(TODAY, 10) + 1000)).code, "FORBIDDEN");
  assert.equal(Number((await d.query<Record<string, any>>(`SELECT active FROM coupons WHERE id=$1`, [couponId])).rows[0].active), 0);

  // Someone edits the inactive code before approval → the approval fails, the code stays off.
  await d.query(`UPDATE coupons SET discount_value=30 WHERE id=$1`, [couponId]);
  const changed = await decide(q, { ...base, idempotencyKey: "own-key-000000001", actor: { id: 1, may: owner } }, ex, at(TODAY, 10) + 2000);
  assert.deepEqual([changed.outcome, changed.code], ["failed", "COUPON_CHANGED"]);
  await d.query(`UPDATE coupons SET discount_value=10 WHERE id=$1`, [couponId]);
  // Guard rails are re-checked at approval with today's settings.
  await assert.rejects(decideOffer(q, O, id, true, "", 1, { ...rails, maxDiscountPercent: 5 }, ctx), /GUARD_FAILED/);
  const ok = await decide(q, { ...base, idempotencyKey: "own-key-000000002", actor: { id: 1, may: owner } }, ex, at(TODAY, 10) + 3000);
  assert.equal(ok.outcome, "approved");
  assert.equal(Number((await d.query<Record<string, any>>(`SELECT active FROM coupons WHERE id=$1`, [couponId])).rows[0].active), 1);
  assert.deepEqual(await offerStateFor(q, O, "JUNE10"), { code: "JUNE10", status: "approved", couponActive: true, validTo: "2027-06-01" });
  await assert.rejects(decideOffer(q, O, id, false, "late", 1, rails, ctx), /NOT_PENDING/);

  // Reject: the code never becomes active.
  const second = await proposeOffer(q, O, 2, { ...proposal, code: "JUNE05", discountValue: 5 }, rails, ctx, 3);
  await decideOffer(q, O, second.id, false, "όχι τώρα", 1, rails, ctx);
  assert.equal(Number((await d.query<Record<string, any>>(`SELECT active FROM coupons WHERE id=$1`, [second.couponId])).rows[0].active), 0);
  assert.equal((await offerStateFor(q, O, "JUNE05"))!.status, "rejected");
});

test("offers wiring: no bypass — the coupon list cannot switch a marketing code on; the executor is the module's own", () => {
  const coupons = readFileSync("app/api/pms/coupons/route.ts", "utf8");
  assert.match(coupons, /purpose<>'marketing' OR \$1=0 OR EXISTS \(SELECT 1 FROM marketing_offers m WHERE m\.owner_id=coupons\.owner_id AND m\.coupon_id=coupons\.id AND m\.status='approved'\)/);
  assert.match(coupons, /WHERE owner_id=\$15 AND id=\$16 AND purpose='general'/, "the full edit already excludes non-general codes");
  const center = readFileSync("lib/approval-center.ts", "utf8");
  assert.match(center, /marketing_offers: \(\{ ownerId, itemId, approve, reason, actorId \}\) => decideMarketingOffer\(ownerId, itemId, approve, reason, actorId\)/);
  const offers = readFileSync("lib/marketing/offers-core.ts", "utf8");
  assert.equal((offers.match(/UPDATE coupons SET active=1/g) ?? []).length, 1, "exactly one place activates a code: the owner's approval");
  assert.match(readFileSync("app/api/pms/marketing/settings/route.ts", "utf8"), /requireApiUser\("marketing\.approve"\)/, "only the owner changes targets and guard rails");
  assert.match(readFileSync("app/api/pms/marketing/opportunities/route.ts", "utf8"), /requireApiUser\("marketing\.analytics"\)/);
});

test("schema: S3 block at the end — nullable columns only, PostgreSQL 10 syntax", () => {
  const sql = readFileSync("server/postgres-schema.sql", "utf8");
  const block = sql.slice(sql.indexOf("-- S3 attribution"));
  assert.ok(block.length > 500 && sql.trimEnd().endsWith(block.trimEnd()), "block is at the end of the schema");
  for (const t of ["booking_sessions", "bookings"]) for (const c of ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term", "cid", "lead_id", "landing_at"])
    assert.match(block, new RegExp(`ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS ${c} (TEXT|BIGINT);`), `${t}.${c}`);
  assert.equal(/ADD COLUMN[^;]*(NOT NULL|DEFAULT)/i.test(block), false, "no rewrite on PostgreSQL 10");
  assert.equal(/GENERATED|INCLUDE\s*\(|NULLS NOT DISTINCT|EXECUTE FUNCTION/i.test(block), false);
});
