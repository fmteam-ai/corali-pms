// Social Manager S4 — Meta Ads: proposal, owner approval, creation on Meta (always PAUSED), activation by the owner
// only, three levels of spend limits, automatic pause, insights sync with spend reconciliation, and a kill switch.
//
// Lifecycle: draft → pending_approval → approved → (creating) → created (PAUSED on Meta) → active → paused / ended.
//  • Any change of the proposal (budget, audience, creative, dates…) changes its content hash: the approval is lost and
//    the campaign goes back to «draft» (an active campaign must be paused first). Approval happens in the Approval
//    Center (source «ad_campaigns», permission marketing.approve, owner-only by default) against the exact hash.
//  • Creation on Meta is idempotent: every object's name carries the campaign's idempotency key, ids are saved after
//    each step (write-ahead step marker), the key is searched on Meta before each create, and a write without a reliable
//    answer (timeout after send) makes the campaign «uncertain» — reconciled by looking the key up on Meta, never by
//    blindly creating again. Everything is created PAUSED (enforced in meta-ads-client.ts as well).
//  • Activation: a person holding marketing.spend, after re-checking approval hash, kill switch, app limits, rooms,
//    asset rights, run window and the ad account. NEVER on a real ad account in «sandbox» mode: the sandbox flag is
//    not a Meta feature (the Graph calls reach the real account), so on a real account the app only creates PAUSED
//    objects, updates them while paused and pauses — ACTIVE is sent only in «live» mode, i.e. after the owner typed
//    «ΠΡΑΓΜΑΤΙΚΗ ΔΑΠΑΝΗ». Changing the ad account puts it back in sandbox (confirm again); renewing the token for the
//    same account keeps the mode. A campaign created in sandbox is never activated after going live (MODE_CHANGED: a new
//    proposal is made in live mode). The fake client (nothing leaves the server) may «activate» for tests and demos.
//    Pausing is always allowed (system or person) through any Graph client, whatever mode the campaign was created in; re-activation is only
//    by a person. Nothing in this module ever raises a budget: the only budget writes are the ones in an approved
//    proposal, and the guard only pauses or ends.
//  • Spend limits: (1) app daily + monthly limit (monthly = marketing_settings.maxMonthlyAdsCents, default 0 = no ads;
//    daily = ads_settings.daily_limit_cents, or monthly / 30 when unset); (2) per campaign daily budget (ad set
//    daily_budget) and lifetime budget (campaign spend_cap) on Meta; (3) the ad account's own spending limit, set by the
//    owner in Ads Manager — read and shown, recommended, never written by the app.
//  • Measurement without Pixel / CAPI / custom audiences (closed until legal approval): clicks on the booking-engine
//    link with cid, and PMS bookings carrying that cid (bookings.cid, S3).
// Alias-free so tests can import it. No parameter properties / enums.
import { createHash } from "node:crypto";
import { athensToUtc } from "./calendar-core.ts";
import type { DayAggregate } from "./pms-adapter-core.ts";
import type { MarketingSettings } from "./opportunities-core.ts";
import { ALLOWED_OBJECTIVES, isMetaAdsError, type MetaAdsClient, type Objective, type SafeTargeting } from "./meta-ads-client.ts";

export type Q = (sql: string, params: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;

export const AD_STATUSES = ["draft", "pending_approval", "approved", "rejected", "creating", "uncertain", "created", "active", "paused", "ended"] as const;
export type AdStatus = (typeof AD_STATUSES)[number];
/** Legal approval pending (decision 10): these stay OFF in code; there is no setting that turns them on. */
export const ADS_LEGAL_GATES = Object.freeze({ customAudiences: false, lookalikeAudiences: false, pixel: false, conversionsApi: false, remarketing: false });
export const MEASUREMENT_METHODS = ["cid_clicks_bookings"] as const;
export const CREATE_LEASE_MS = 10 * 60_000;
export const UNCERTAIN_SETTLE_MS = 5 * 60_000;
export const STALE_SYNC_MS = 3 * 3_600_000;
export const DEFAULT_NEAR_LIMIT_PERCENT = 90;
export const MIN_DAILY_BUDGET_CENTS = 100;
export const MAX_RUN_DAYS = 60;
export const MAX_STAY_AHEAD_DAYS = 120;
/** Suggested trial (decision 8 / plan §6) — shown as a hint only; the default limit is 0 (no ads until the owner sets it). */
export const SUGGESTED_MONTHLY_LIMIT_CENTS = 30_000;

export class AdsError extends Error {
  code: string;
  problems: string[];
  constructor(code: string, problems: string[] = []) { super(code); this.code = code; this.problems = problems; }
}

export type Actor = { kind: "staff" | "system"; id: number | null; may: (permission: string) => boolean };
export const SYSTEM_ACTOR: Actor = { kind: "system", id: null, may: () => false };

// ───────────────────────────── proposal ─────────────────────────────

export type AdAudience = { countries: string[]; ageMin: number; ageMax: number; languages: string[] };
export type AdCreative = { assetId: number; headline: string; primaryText: string; cta: "BOOK_TRAVEL" | "LEARN_MORE"; lang: string };
export type AdProposal = {
  name: string; objective: Objective;
  stayFrom: string; stayTo: string;
  runFrom: string; runUntil: string;
  audience: AdAudience;
  roomTypes: string[];
  dailyBudgetCents: number; lifetimeBudgetCents: number;
  expectedCostCents: number;
  measurement: (typeof MEASUREMENT_METHODS)[number];
  creative: AdCreative;
  cid: string; landingUrl: string;
};

export type ProposalProblem =
  | "NAME_MISSING" | "OBJECTIVE_INVALID" | "STAY_DATES_INVALID" | "STAY_IN_PAST" | "STAY_TOO_FAR" | "RUN_DATES_INVALID" | "RUN_IN_PAST" | "RUN_AFTER_STAY" | "RUN_TOO_LONG"
  | "AUDIENCE_INVALID" | "TRACKING_DISABLED" | "ROOMS_MISSING" | "ROOMS_UNAVAILABLE" | "ROOMS_UNKNOWN"
  | "DAILY_BUDGET_INVALID" | "LIFETIME_BUDGET_INVALID" | "DAILY_ABOVE_LIFETIME" | "EXPECTED_COST_MISMATCH" | "MEASUREMENT_INVALID"
  | "ADS_LIMIT_NOT_SET" | "DAILY_ABOVE_APP_LIMIT" | "LIFETIME_ABOVE_MONTHLY_LIMIT"
  | "CREATIVE_TEXT_MISSING" | "ASSET_NOT_USABLE" | "CID_INVALID" | "LANDING_INVALID";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const validDate = (d: unknown): d is string => typeof d === "string" && DATE_RE.test(d) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;
const DAY = 86_400_000;
const msOf = (d: string) => Date.parse(`${d}T00:00:00Z`);
export const daysBetween = (a: string, b: string) => Math.round((msOf(b) - msOf(a)) / DAY);
export const addDays = (d: string, n: number) => new Date(msOf(d) + n * DAY).toISOString().slice(0, 10);
const text = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").trim().slice(0, max) : "");
const int = (v: unknown) => { const n = Number(v); return Number.isFinite(n) ? Math.trunc(n) : NaN; };
const TRACKING_KEYS = /custom|lookalike|pixel|capi|conversion|remarket|retarget|interest/i;

/** Run days inclusive (runFrom … runUntil). */
export const runDays = (p: Pick<AdProposal, "runFrom" | "runUntil">) => (validDate(p.runFrom) && validDate(p.runUntil) && p.runUntil >= p.runFrom ? daysBetween(p.runFrom, p.runUntil) + 1 : 0);
/** Expected (maximum) cost: the daily budget over the run, never above the lifetime budget. */
export const expectedCost = (p: Pick<AdProposal, "runFrom" | "runUntil" | "dailyBudgetCents" | "lifetimeBudgetCents">) => Math.min(Math.max(0, p.lifetimeBudgetCents), Math.max(0, p.dailyBudgetCents) * runDays(p));

/** Untrusted input → proposal (shape only). Any audience key outside countries / ages / languages is kept as a flag. */
export function normalizeAdProposal(raw: Record<string, unknown>): AdProposal & { trackingRequested: boolean } {
  const aud = (raw.audience && typeof raw.audience === "object" ? raw.audience : {}) as Record<string, unknown>;
  const cr = (raw.creative && typeof raw.creative === "object" ? raw.creative : {}) as Record<string, unknown>;
  const trackingRequested = Object.keys(aud).some((k) => !["countries", "ageMin", "ageMax", "languages"].includes(k)) || Object.keys(raw).some((k) => TRACKING_KEYS.test(k));
  const list = (v: unknown, re: RegExp, max: number) => (Array.isArray(v) ? [...new Set(v.map((x) => text(x, 40)).filter((x) => re.test(x)))].slice(0, max) : []);
  const p: AdProposal = {
    name: text(raw.name, 120),
    objective: (ALLOWED_OBJECTIVES as readonly string[]).includes(String(raw.objective)) ? (raw.objective as Objective) : ("" as Objective),
    stayFrom: text(raw.stayFrom, 10), stayTo: text(raw.stayTo, 10), runFrom: text(raw.runFrom, 10), runUntil: text(raw.runUntil, 10),
    audience: { countries: list(aud.countries, /^[A-Z]{2}$/, 25).sort(), ageMin: int(aud.ageMin), ageMax: int(aud.ageMax), languages: list(aud.languages, /^[a-z]{2}$/, 6).sort() },
    roomTypes: list(raw.roomTypes, /^[\p{L}\p{N} ._()&'-]{1,40}$/u, 20).sort(),
    dailyBudgetCents: int(raw.dailyBudgetCents), lifetimeBudgetCents: int(raw.lifetimeBudgetCents), expectedCostCents: int(raw.expectedCostCents),
    measurement: raw.measurement === "cid_clicks_bookings" ? "cid_clicks_bookings" : ("" as "cid_clicks_bookings"),
    creative: { assetId: int(cr.assetId), headline: text(cr.headline, 80), primaryText: text(cr.primaryText, 500), cta: cr.cta === "LEARN_MORE" ? "LEARN_MORE" : "BOOK_TRAVEL", lang: text(cr.lang, 2) || "el" },
    cid: text(raw.cid, 64), landingUrl: text(raw.landingUrl, 1000),
  };
  return { ...p, trackingRequested };
}

/** Exactly what the owner approves (fixed key order). Its SHA-256 is the approval's content hash. */
export function canonicalAd(p: AdProposal): string {
  return JSON.stringify({
    name: p.name, objective: p.objective, stayFrom: p.stayFrom, stayTo: p.stayTo, runFrom: p.runFrom, runUntil: p.runUntil,
    audience: { countries: p.audience.countries, ageMin: p.audience.ageMin, ageMax: p.audience.ageMax, languages: p.audience.languages },
    roomTypes: p.roomTypes, dailyBudgetCents: p.dailyBudgetCents, lifetimeBudgetCents: p.lifetimeBudgetCents, expectedCostCents: p.expectedCostCents,
    measurement: p.measurement,
    creative: { assetId: p.creative.assetId, headline: p.creative.headline, primaryText: p.creative.primaryText, cta: p.creative.cta, lang: p.creative.lang },
    cid: p.cid, landingUrl: p.landingUrl,
  });
}
export const adHash = (p: AdProposal) => createHash("sha256").update(canonicalAd(p), "utf8").digest("hex");
/** The proposal without the transient «tracking requested» flag. */
export const withoutFlag = (p: AdProposal & { trackingRequested?: boolean }): AdProposal => { const c = { ...p }; delete c.trackingRequested; return c; };
const parseStored = (json: unknown): AdProposal => withoutFlag(normalizeAdProposal(JSON.parse(String(json)) as Record<string, unknown>));

// ───────────────────────────── limits & rooms ─────────────────────────────

export type AdsSettings = {
  adAccountId: string; pageId: string; sandbox: boolean; tokenConfigured: boolean; tokenExpiresAt: number | null;
  dailyLimitCents: number; nearLimitPercent: number;
  killSwitch: boolean; killSwitchAt: number | null; killSwitchBy: number | null; killSwitchReason: string;
};
export const DEFAULT_ADS_SETTINGS: AdsSettings = { adAccountId: "", pageId: "", sandbox: true, tokenConfigured: false, tokenExpiresAt: null, dailyLimitCents: 0, nearLimitPercent: DEFAULT_NEAR_LIMIT_PERCENT, killSwitch: false, killSwitchAt: null, killSwitchBy: null, killSwitchReason: "" };

export type AdLimits = { monthlyCents: number; dailyCents: number; nearPercent: number };
/** Level 1 (app). Monthly from the owner's marketing settings (0 = none → no ads); daily explicit or monthly / 30. */
export function appLimits(settings: Pick<MarketingSettings, "maxMonthlyAdsCents">, ads: Pick<AdsSettings, "dailyLimitCents" | "nearLimitPercent">): AdLimits {
  const monthlyCents = Math.max(0, Math.trunc(Number(settings.maxMonthlyAdsCents) || 0));
  const explicit = Math.max(0, Math.trunc(Number(ads.dailyLimitCents) || 0));
  const dailyCents = monthlyCents === 0 ? 0 : Math.min(monthlyCents, explicit > 0 ? explicit : Math.floor(monthlyCents / 30));
  const nearPercent = Math.min(100, Math.max(50, Math.trunc(Number(ads.nearLimitPercent) || DEFAULT_NEAR_LIMIT_PERCENT)));
  return { monthlyCents, dailyCents, nearPercent };
}
const near = (spent: number, limit: number, pct: number) => limit > 0 && spent * 100 >= limit * pct;

export type RoomsState = { unknown: boolean; soldOut: boolean; minAvailable: number; nightsWithRooms: number; nights: number };
/** Rooms of the campaign's types over the stay nights [stayFrom, stayTo). Missing nights = unknown (fail closed). */
export function roomsForStay(days: Pick<DayAggregate, "date" | "byType">[] | null, stayFrom: string, stayTo: string, roomTypes: string[]): RoomsState {
  const nights = validDate(stayFrom) && validDate(stayTo) && stayTo > stayFrom ? daysBetween(stayFrom, stayTo) : 0;
  if (!days || nights === 0 || roomTypes.length === 0) return { unknown: true, soldOut: false, minAvailable: 0, nightsWithRooms: 0, nights };
  const byDate = new Map(days.map((d) => [d.date, d]));
  let min = Infinity, withRooms = 0;
  for (let i = 0; i < nights; i++) {
    const d = byDate.get(addDays(stayFrom, i));
    if (!d) return { unknown: true, soldOut: false, minAvailable: 0, nightsWithRooms: withRooms, nights };
    const free = d.byType.filter((t) => roomTypes.includes(t.roomType)).reduce((s, t) => s + Math.max(0, t.available), 0);
    min = Math.min(min, free);
    if (free > 0) withRooms++;
  }
  return { unknown: false, soldOut: withRooms === 0, minAvailable: min === Infinity ? 0 : min, nightsWithRooms: withRooms, nights };
}

export type ValidationContext = { today: string; limits: AdLimits; days: Pick<DayAggregate, "date" | "byType">[] | null; assetUsable: boolean; bookingOrigin: string };

/** Every required field and guard rail. Fail closed: unknown rooms, unset limit, unusable asset → refused. */
export function validateAdProposal(p: AdProposal & { trackingRequested?: boolean }, ctx: ValidationContext): ProposalProblem[] {
  const out: ProposalProblem[] = [];
  if (p.name.length < 3) out.push("NAME_MISSING");
  if (!(ALLOWED_OBJECTIVES as readonly string[]).includes(p.objective)) out.push("OBJECTIVE_INVALID");
  if (!validDate(p.stayFrom) || !validDate(p.stayTo) || p.stayTo <= p.stayFrom) out.push("STAY_DATES_INVALID");
  else {
    if (p.stayFrom < ctx.today) out.push("STAY_IN_PAST");
    if (daysBetween(ctx.today, p.stayTo) > MAX_STAY_AHEAD_DAYS) out.push("STAY_TOO_FAR");
  }
  if (!validDate(p.runFrom) || !validDate(p.runUntil) || p.runUntil < p.runFrom) out.push("RUN_DATES_INVALID");
  else {
    if (p.runUntil < ctx.today) out.push("RUN_IN_PAST");
    if (validDate(p.stayTo) && p.runUntil >= p.stayTo) out.push("RUN_AFTER_STAY");
    if (runDays(p) > MAX_RUN_DAYS) out.push("RUN_TOO_LONG");
  }
  const a = p.audience;
  if (!a.countries.length || !Number.isInteger(a.ageMin) || !Number.isInteger(a.ageMax) || a.ageMin < 18 || a.ageMax > 65 || a.ageMin > a.ageMax) out.push("AUDIENCE_INVALID");
  if (p.trackingRequested) out.push("TRACKING_DISABLED");
  if (!p.roomTypes.length) out.push("ROOMS_MISSING");
  else if (!out.includes("STAY_DATES_INVALID")) {
    const r = roomsForStay(ctx.days, p.stayFrom, p.stayTo, p.roomTypes);
    if (r.unknown) out.push("ROOMS_UNKNOWN");
    else if (r.soldOut) out.push("ROOMS_UNAVAILABLE");
  }
  if (!Number.isInteger(p.dailyBudgetCents) || p.dailyBudgetCents < MIN_DAILY_BUDGET_CENTS) out.push("DAILY_BUDGET_INVALID");
  if (!Number.isInteger(p.lifetimeBudgetCents) || p.lifetimeBudgetCents < MIN_DAILY_BUDGET_CENTS) out.push("LIFETIME_BUDGET_INVALID");
  if (Number.isInteger(p.dailyBudgetCents) && Number.isInteger(p.lifetimeBudgetCents) && p.dailyBudgetCents > p.lifetimeBudgetCents) out.push("DAILY_ABOVE_LIFETIME");
  if (p.expectedCostCents !== expectedCost(p)) out.push("EXPECTED_COST_MISMATCH");
  if (!(MEASUREMENT_METHODS as readonly string[]).includes(p.measurement)) out.push("MEASUREMENT_INVALID");
  if (ctx.limits.monthlyCents <= 0) out.push("ADS_LIMIT_NOT_SET");
  else {
    if (p.dailyBudgetCents > ctx.limits.dailyCents) out.push("DAILY_ABOVE_APP_LIMIT");
    if (p.lifetimeBudgetCents > ctx.limits.monthlyCents) out.push("LIFETIME_ABOVE_MONTHLY_LIMIT");
  }
  if (p.creative.headline.length < 3 || p.creative.primaryText.length < 10) out.push("CREATIVE_TEXT_MISSING");
  if (!(p.creative.assetId > 0) || !ctx.assetUsable) out.push("ASSET_NOT_USABLE");
  if (!/^[A-Za-z0-9_-]{3,64}$/.test(p.cid)) out.push("CID_INVALID");
  try {
    const u = new URL(p.landingUrl), origin = new URL(ctx.bookingOrigin);
    if (u.origin !== origin.origin || u.pathname !== "/book" || u.searchParams.get("cid") !== p.cid) out.push("LANDING_INVALID");
  } catch { out.push("LANDING_INVALID"); }
  return [...new Set(out)];
}

// ───────────────────────────── settings ─────────────────────────────

export async function loadAdsSettings(q: Q, ownerId: string): Promise<AdsSettings> {
  const r = (await q(`SELECT ad_account_id,page_id,sandbox,token_encrypted,token_expires_at,daily_limit_cents,near_limit_percent,kill_switch,kill_switch_at,kill_switch_by,kill_switch_reason FROM ads_settings WHERE owner_id=$1`, [ownerId])).rows[0];
  if (!r) return { ...DEFAULT_ADS_SETTINGS };
  return {
    adAccountId: String(r.ad_account_id ?? ""), pageId: String(r.page_id ?? ""), sandbox: r.sandbox !== false, tokenConfigured: Boolean(r.token_encrypted),
    tokenExpiresAt: r.token_expires_at === null || r.token_expires_at === undefined ? null : Number(r.token_expires_at),
    dailyLimitCents: Number(r.daily_limit_cents ?? 0), nearLimitPercent: Number(r.near_limit_percent ?? DEFAULT_NEAR_LIMIT_PERCENT),
    killSwitch: r.kill_switch === true, killSwitchAt: r.kill_switch_at === null ? null : Number(r.kill_switch_at), killSwitchBy: r.kill_switch_by === null ? null : Number(r.kill_switch_by), killSwitchReason: String(r.kill_switch_reason ?? ""),
  };
}

/** The words the owner types to leave sandbox (real spend). */
/**
 * A campaign created on Meta in one mode is never activated through another (second review N1): one created while the
 * sandbox flag was on stays a sandbox campaign — after switching to real spend, the owner creates a NEW proposal in
 * live mode (approved again). Pausing / ending works whatever the mode.
 */
export const MODE_CHANGED_EL = "Η καμπάνια δημιουργήθηκε σε άλλη λειτουργία (δοκιμαστική ή sandbox) και δεν ενεργοποιείται ποτέ με πραγματική δαπάνη. Δημιουργήστε νέα πρόταση τώρα που ο λογαριασμός είναι σε πραγματική λειτουργία· η παλιά μπορεί μόνο να σταματήσει ή να τερματιστεί.";
export const LIVE_CONFIRMATION = "ΠΡΑΓΜΑΤΙΚΗ ΔΑΠΑΝΗ";
export type AdsSettingsInput = { adAccountId?: string; pageId?: string; sandbox?: boolean; tokenEncrypted?: string | null; tokenExpiresAt?: number | null; dailyLimitCents?: number; nearLimitPercent?: number };
/** Owner (marketing.spend) only. Turning the sandbox flag off (real account) needs the typed confirmation. */
export async function saveAdsSettings(q: Q, ownerId: string, actor: Actor, x: AdsSettingsInput & { confirmLive?: string }, now = Date.now()): Promise<AdsSettings> {
  if (actor.kind !== "staff" || !actor.may("marketing.spend")) throw new AdsError("FORBIDDEN");
  const cur = await loadAdsSettings(q, ownerId);
  if (x.adAccountId !== undefined && x.adAccountId !== "" && !/^(act_)?\d{5,30}$/.test(x.adAccountId)) throw new AdsError("INVALID_INPUT", ["adAccountId"]);
  if (x.pageId !== undefined && x.pageId !== "" && !/^\d{5,30}$/.test(x.pageId)) throw new AdsError("INVALID_INPUT", ["pageId"]);
  // A new ad account = a different spending target: it starts in sandbox again and real spend needs the typed
  // confirmation once more (in the same request, or a later one). A new / removed token for the SAME account keeps the
  // current mode (second review N1): the routine 60-day token renewal must not strand live campaigns in a mode the
  // app no longer runs in.
  const norm = (a: string) => a.replace(/^act_/, "");
  const reset = x.adAccountId !== undefined && norm(x.adAccountId) !== norm(cur.adAccountId);
  if (x.sandbox === false && (cur.sandbox || reset) && x.confirmLive !== LIVE_CONFIRMATION) throw new AdsError("LIVE_CONFIRMATION_REQUIRED");
  const sandbox = x.sandbox === false ? false : x.sandbox === true || reset ? true : cur.sandbox;
  const daily = x.dailyLimitCents === undefined ? cur.dailyLimitCents : Math.max(0, Math.min(10_000_000, Math.trunc(x.dailyLimitCents)));
  const nearPct = x.nearLimitPercent === undefined ? cur.nearLimitPercent : Math.max(50, Math.min(100, Math.trunc(x.nearLimitPercent)));
  const keepToken = x.tokenEncrypted === undefined;
  await q(`INSERT INTO ads_settings(owner_id,ad_account_id,page_id,sandbox,token_encrypted,token_expires_at,daily_limit_cents,near_limit_percent,updated_by,updated_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
    ON CONFLICT (owner_id) DO UPDATE SET ad_account_id=EXCLUDED.ad_account_id,page_id=EXCLUDED.page_id,sandbox=EXCLUDED.sandbox,
      token_encrypted=CASE WHEN $11 THEN ads_settings.token_encrypted ELSE EXCLUDED.token_encrypted END,
      token_expires_at=CASE WHEN $11 THEN ads_settings.token_expires_at ELSE EXCLUDED.token_expires_at END,
      daily_limit_cents=EXCLUDED.daily_limit_cents,near_limit_percent=EXCLUDED.near_limit_percent,updated_by=EXCLUDED.updated_by,updated_at=EXCLUDED.updated_at`,
  [ownerId, x.adAccountId ?? cur.adAccountId, x.pageId ?? cur.pageId, sandbox, keepToken ? null : x.tokenEncrypted, keepToken ? null : (x.tokenExpiresAt ?? null), daily, nearPct, actor.id, now, keepToken]);
  return loadAdsSettings(q, ownerId);
}

// ───────────────────────────── storage helpers ─────────────────────────────

export type AdCampaign = {
  id: number; status: AdStatus; name: string; cid: string; proposal: AdProposal; contentHash: string; approvalRequestId: number | null; approvedHash: string | null; approvedBy: number | null; approvedAt: number | null;
  idempotencyKey: string | null; metaMode: string | null; meta: { campaignId: string | null; adSetId: string | null; creativeId: string | null; adId: string | null; imageHash: string | null; creativeVersion: number | null };
  needsMetaUpdate: boolean; createStep: string | null; uncertainStep: string | null; createStartedAt: number | null; createAttempts: number;
  activatedBy: number | null; activatedAt: number | null; pausedReason: string; pausedBy: number | null; pausedAt: number | null; pauseRequestedAt: number | null; endedAt: number | null;
  spendCents: number; impressions: number; clicks: number; lastSyncAt: number | null; lastSyncError: string; syncFailures: number; reconcileDiffCents: number;
  lastError: string; version: number; createdBy: number | null; createdAt: number; updatedAt: number;
};
const n = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const s = (v: unknown) => (v === null || v === undefined ? null : String(v));
export function rowToCampaign(r: Record<string, unknown>): AdCampaign {
  return {
    id: Number(r.id), status: String(r.status) as AdStatus, name: String(r.name ?? ""), cid: String(r.cid), proposal: parseStored(r.proposal_json), contentHash: String(r.content_hash), approvalRequestId: n(r.approval_request_id),
    approvedHash: s(r.approved_hash), approvedBy: n(r.approved_by), approvedAt: n(r.approved_at), idempotencyKey: s(r.idempotency_key), metaMode: s(r.meta_mode),
    meta: { campaignId: s(r.meta_campaign_id), adSetId: s(r.meta_adset_id), creativeId: s(r.meta_creative_id), adId: s(r.meta_ad_id), imageHash: s(r.meta_image_hash), creativeVersion: n(r.meta_creative_version) },
    needsMetaUpdate: r.needs_meta_update === true, createStep: s(r.create_step), uncertainStep: s(r.uncertain_step), createStartedAt: n(r.create_started_at), createAttempts: Number(r.create_attempts ?? 0),
    activatedBy: n(r.activated_by), activatedAt: n(r.activated_at), pausedReason: String(r.paused_reason ?? ""), pausedBy: n(r.paused_by), pausedAt: n(r.paused_at), pauseRequestedAt: n(r.pause_requested_at), endedAt: n(r.ended_at),
    spendCents: Number(r.spend_cents ?? 0), impressions: Number(r.impressions ?? 0), clicks: Number(r.clicks ?? 0), lastSyncAt: n(r.last_sync_at), lastSyncError: String(r.last_sync_error ?? ""), syncFailures: Number(r.sync_failures ?? 0), reconcileDiffCents: Number(r.reconcile_diff_cents ?? 0),
    lastError: String(r.last_error ?? ""), version: Number(r.version ?? 1), createdBy: n(r.created_by), createdAt: Number(r.created_at), updatedAt: Number(r.updated_at),
  };
}

export async function getAdCampaign(q: Q, ownerId: string, id: number): Promise<AdCampaign | null> {
  const r = (await q(`SELECT * FROM ad_campaigns WHERE owner_id=$1 AND id=$2`, [ownerId, id])).rows[0];
  return r ? rowToCampaign(r) : null;
}
export async function listAdCampaigns(q: Q, ownerId: string, limit = 100): Promise<AdCampaign[]> {
  return (await q(`SELECT * FROM ad_campaigns WHERE owner_id=$1 ORDER BY id DESC LIMIT $2`, [ownerId, limit])).rows.map(rowToCampaign);
}

async function event(q: Q, ownerId: string, campaignId: number, ev: string, from: string | null, to: string | null, actor: Actor, detail: Record<string, unknown> | null, now: number) {
  await q(`INSERT INTO ad_campaign_events(owner_id,campaign_id,event,from_status,to_status,actor_kind,actor_id,detail_json,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [ownerId, campaignId, ev, from, to, actor.kind, actor.kind === "staff" ? actor.id : null, detail ? JSON.stringify(detail).slice(0, 4000) : null, now]);
}
export async function adEvents(q: Q, ownerId: string, campaignId: number, limit = 100) {
  const r = await q(`SELECT e.*,u.display_name FROM ad_campaign_events e LEFT JOIN pms_staff_users u ON u.owner_id=e.owner_id AND u.id=e.actor_id WHERE e.owner_id=$1 AND e.campaign_id=$2 ORDER BY e.id DESC LIMIT $3`, [ownerId, campaignId, limit]);
  return r.rows.map((x) => ({ id: Number(x.id), event: String(x.event), from: s(x.from_status), to: s(x.to_status), actorKind: String(x.actor_kind), actor: x.display_name ? String(x.display_name) : n(x.actor_id), detail: x.detail_json ? JSON.parse(String(x.detail_json)) as Record<string, unknown> : null, at: Number(x.created_at) }));
}

const requireStaff = (actor: Actor, perm: string) => { if (actor.kind !== "staff" || !(Number(actor.id) > 0) || !actor.may(perm)) throw new AdsError("FORBIDDEN"); };

// ───────────────────────────── draft, edit, submit, decide ─────────────────────────────

/** New proposal (marketing.draft). Stored as «draft»; the problems found are returned (submit refuses while any exist). */
export async function createAdDraft(q: Q, ownerId: string, actor: Actor, p: AdProposal & { trackingRequested?: boolean }, ctx: ValidationContext, now = Date.now()) {
  requireStaff(actor, "marketing.draft");
  if (p.trackingRequested) throw new AdsError("TRACKING_DISABLED", ["TRACKING_DISABLED"]);
  const clean = withoutFlag(p);
  assertBudgetsStorable(clean);
  const taken = await q(`SELECT 1 FROM ad_campaigns WHERE owner_id=$1 AND cid=$2`, [ownerId, clean.cid]);
  if (taken.rows.length) throw new AdsError("CID_TAKEN");
  const content = canonicalAd(clean);
  const r = await q(`INSERT INTO ad_campaigns(owner_id,name,cid,objective,stay_from,stay_to,run_from,run_until,daily_budget_cents,lifetime_budget_cents,expected_cost_cents,measurement,asset_id,proposal_json,content_hash,status,version,created_by,created_at,updated_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,'draft',1,$16,$17,$17) RETURNING id`,
  [ownerId, clean.name, clean.cid, clean.objective, clean.stayFrom, clean.stayTo, clean.runFrom, clean.runUntil, clean.dailyBudgetCents, clean.lifetimeBudgetCents, clean.expectedCostCents, clean.measurement, clean.creative.assetId || null, content, adHash(clean), actor.id, now]);
  const id = Number(r.rows[0].id);
  await event(q, ownerId, id, "drafted", null, "draft", actor, null, now);
  return { id, problems: validateAdProposal(clean, ctx) };
}

/** Budgets the database accepts (its CHECKs): refused here with a clear code instead of a generic database error. */
function assertBudgetsStorable(p: AdProposal) {
  if (Number.isInteger(p.dailyBudgetCents) && Number.isInteger(p.lifetimeBudgetCents) && p.dailyBudgetCents > p.lifetimeBudgetCents) throw new AdsError("DAILY_ABOVE_LIFETIME", ["DAILY_ABOVE_LIFETIME"]);
  if (!(Number.isInteger(p.dailyBudgetCents) && p.dailyBudgetCents > 0)) throw new AdsError("DAILY_BUDGET_INVALID", ["DAILY_BUDGET_INVALID"]);
}

const EDITABLE: AdStatus[] = ["draft", "pending_approval", "approved", "rejected", "created", "paused"];
/**
 * Change a proposal (marketing.draft). Any difference in the canonical content (budget, audience, creative, dates…)
 * drops the approval and returns the campaign to «draft»; for a campaign already on Meta (PAUSED there) the change is
 * applied on Meta only after a new approval (needs_meta_update). An active campaign must be paused first.
 */
export async function updateAdDraft(q: Q, ownerId: string, id: number, actor: Actor, p: AdProposal & { trackingRequested?: boolean }, ctx: ValidationContext, now = Date.now()) {
  requireStaff(actor, "marketing.draft");
  if (p.trackingRequested) throw new AdsError("TRACKING_DISABLED", ["TRACKING_DISABLED"]);
  const clean = withoutFlag(p);
  assertBudgetsStorable(clean);
  const cur = await getAdCampaign(q, ownerId, id);
  if (!cur) throw new AdsError("NOT_FOUND");
  if (cur.status === "active") throw new AdsError("PAUSE_FIRST");
  if (!EDITABLE.includes(cur.status)) throw new AdsError("NOT_EDITABLE");
  if (clean.cid !== cur.cid) throw new AdsError("CID_IMMUTABLE");
  // Meta does not change a campaign's objective: once the campaign exists there, a new objective = a new campaign.
  if (cur.meta.campaignId !== null && clean.objective !== cur.proposal.objective) throw new AdsError("OBJECTIVE_LOCKED_ON_META", ["OBJECTIVE_LOCKED_ON_META"]);
  const hash = adHash(clean);
  if (hash === cur.contentHash) return { id, changed: false, problems: validateAdProposal(clean, ctx) };
  const onMeta = cur.meta.campaignId !== null;
  const r = await q(`UPDATE ad_campaigns SET name=$3,objective=$4,stay_from=$5,stay_to=$6,run_from=$7,run_until=$8,daily_budget_cents=$9,lifetime_budget_cents=$10,expected_cost_cents=$11,measurement=$12,asset_id=$13,
      proposal_json=$14,content_hash=$15,status='draft',approved_hash=NULL,approved_by=NULL,approved_at=NULL,submitted_at=NULL,approval_request_id=NULL,needs_meta_update=$16,version=version+1,updated_at=$17
    WHERE owner_id=$1 AND id=$2 AND status=$18 RETURNING id`,
  [ownerId, id, clean.name, clean.objective, clean.stayFrom, clean.stayTo, clean.runFrom, clean.runUntil, clean.dailyBudgetCents, clean.lifetimeBudgetCents, clean.expectedCostCents, clean.measurement, clean.creative.assetId || null, canonicalAd(clean), hash, onMeta, now, cur.status]);
  if (!r.rows.length) throw new AdsError("CONCURRENT_CHANGE");
  await q(`UPDATE ad_approval_requests SET status='superseded',decided_at=$3 WHERE owner_id=$1 AND campaign_id=$2 AND status='pending'`, [ownerId, id, now]);
  await event(q, ownerId, id, cur.approvedHash ? "changed_approval_revoked" : "changed", cur.status, "draft", actor, { from: cur.contentHash.slice(0, 12), to: hash.slice(0, 12) }, now);
  return { id, changed: true, problems: validateAdProposal(clean, ctx) };
}

/** draft → pending_approval (marketing.draft), only when every check passes now. */
export async function submitAdForApproval(q: Q, ownerId: string, id: number, actor: Actor, ctx: ValidationContext, now = Date.now()) {
  requireStaff(actor, "marketing.draft");
  const cur = await getAdCampaign(q, ownerId, id);
  if (!cur) throw new AdsError("NOT_FOUND");
  if (cur.status !== "draft" && cur.status !== "rejected") throw new AdsError("NOT_DRAFT");
  const problems = validateAdProposal(cur.proposal, ctx);
  if (problems.length) throw new AdsError("VALIDATION_FAILED", problems);
  // A new submission = a new Approval Center item (ad_approval_requests.id), even for a campaign decided before.
  const req = await q(`INSERT INTO ad_approval_requests(owner_id,campaign_id,content_hash,status,created_by,created_at) VALUES($1,$2,$3,'pending',$4,$5) RETURNING id`, [ownerId, id, cur.contentHash, actor.id, now]);
  const requestId = Number(req.rows[0].id);
  const r = await q(`UPDATE ad_campaigns SET status='pending_approval',submitted_at=$3,approval_request_id=$6,updated_at=$3 WHERE owner_id=$1 AND id=$2 AND status=$4 AND content_hash=$5 RETURNING id`, [ownerId, id, now, cur.status, cur.contentHash, requestId]);
  if (!r.rows.length) { await q(`UPDATE ad_approval_requests SET status='superseded' WHERE owner_id=$1 AND id=$2`, [ownerId, requestId]); throw new AdsError("CONCURRENT_CHANGE"); }
  await event(q, ownerId, id, "submitted", cur.status, "pending_approval", actor, { hash: cur.contentHash, request: requestId }, now);
  return { requestId };
}

/**
 * The owner's decision on one submission — executor of the Approval Center source «ad_campaigns» (item id = the
 * ad_approval_requests id; permission marketing.approve checked there). Re-checks: the submission is still pending and
 * still the campaign's current one, the campaign is pending approval, and its stored content still hashes to the
 * submitted hash. Throws NOT_FOUND / NOT_PENDING / CONTENT_CHANGED.
 */
export async function decideAdCampaign(q: Q, ownerId: string, requestId: number, approve: boolean, reason: string, actorId: number, now = Date.now()) {
  const req = (await q(`SELECT id,campaign_id,content_hash,status FROM ad_approval_requests WHERE owner_id=$1 AND id=$2 FOR UPDATE`, [ownerId, requestId])).rows[0];
  if (!req) throw new Error("NOT_FOUND");
  if (String(req.status) !== "pending") throw new Error("NOT_PENDING");
  const id = Number(req.campaign_id);
  const row = (await q(`SELECT id,status,proposal_json,content_hash,approval_request_id FROM ad_campaigns WHERE owner_id=$1 AND id=$2 FOR UPDATE`, [ownerId, id])).rows[0];
  if (!row || String(row.status) !== "pending_approval" || Number(row.approval_request_id) !== requestId) throw new Error("NOT_PENDING");
  const p = parseStored(row.proposal_json);
  if (canonicalAd(p) !== String(row.proposal_json) || adHash(p) !== String(row.content_hash) || String(row.content_hash) !== String(req.content_hash)) throw new Error("CONTENT_CHANGED");
  const r = await q(approve
    ? `UPDATE ad_campaigns SET status='approved',approved_hash=content_hash,approved_by=$3,approved_at=$4,decision_reason=$5,updated_at=$4 WHERE owner_id=$1 AND id=$2 AND status='pending_approval' AND content_hash=$6 AND approval_request_id=$7 RETURNING id`
    : `UPDATE ad_campaigns SET status='rejected',decision_reason=$5,updated_at=$4 WHERE owner_id=$1 AND id=$2 AND status='pending_approval' AND content_hash=$6 AND approval_request_id=$7 AND $3::bigint IS NOT NULL RETURNING id`,
  [ownerId, id, actorId, now, String(reason ?? "").slice(0, 300), String(row.content_hash), requestId]);
  if (!r.rows.length) throw new Error("NOT_PENDING");
  await q(`UPDATE ad_approval_requests SET status=$3,decided_by=$4,decided_at=$5 WHERE owner_id=$1 AND id=$2 AND status='pending'`, [ownerId, requestId, approve ? "approved" : "rejected", actorId, now]);
  await event(q, ownerId, id, approve ? "approved" : "rejected", "pending_approval", approve ? "approved" : "rejected", { kind: "staff", id: actorId, may: () => true }, { hash: String(row.content_hash), request: requestId, reason: String(reason ?? "").slice(0, 300) }, now);
}

/** Approval still valid for exactly what is stored? */
export const approvalValid = (c: AdCampaign) => c.approvedHash !== null && c.approvedHash === c.contentHash && c.approvedHash === adHash(c.proposal) && c.approvedBy !== null;

// ───────────────────────────── creation on Meta (always PAUSED, idempotent) ─────────────────────────────

export type CreateContext = ValidationContext & { killSwitch: boolean; pageId: string; assetBase64: string | null; alert?: AlertFn };
export type AlertFn = (x: { key: string; title: string; titleEn: string; severity: "fail" | "warn"; priority: "critical" | "high" | "medium"; details?: Record<string, unknown> }) => Promise<void>;

export const idempotencyKeyFor = (ownerId: string, id: number) => `cor${createHash("sha256").update(ownerId).digest("hex").slice(0, 6)}-ad${id}`;
const metaTime = (date: string, end: boolean) => `${date}T${end ? "21:00:00" : "06:00:00"}+0000`;
const targetingOf = (p: AdProposal): SafeTargeting => ({ countries: p.audience.countries, ageMin: p.audience.ageMin, ageMax: p.audience.ageMax, locales: [] });
const optimizationOf = (o: Objective) => (o === "OUTCOME_AWARENESS" ? "REACH" : o === "OUTCOME_ENGAGEMENT" ? "POST_ENGAGEMENT" : "LINK_CLICKS") as "REACH" | "POST_ENGAGEMENT" | "LINK_CLICKS";
/** spend_cap of the campaign on Meta (level 2): the approved lifetime budget, never above the app's monthly limit. */
export const campaignSpendCap = (p: AdProposal, limits: AdLimits) => Math.min(p.lifetimeBudgetCents, limits.monthlyCents);

/**
 * approved → creating → created. Who: marketing.draft (it spends nothing: everything is PAUSED). Re-checks approval
 * hash, kill switch, limits, rooms and asset rights; then claims the row (one winner) and creates / updates each Meta
 * object, saving its id at once. Result: `created`, or `uncertain` (a write without a reliable answer — reconcile),
 * or back to `approved` with the error (nothing was applied: rate limit, token, refusal — safe to retry).
 */
export async function createOnMeta(q: Q, client: MetaAdsClient, ownerId: string, id: number, actor: Actor, ctx: CreateContext, now = Date.now()) {
  if (actor.kind === "staff") requireStaff(actor, "marketing.draft");
  const cur = await getAdCampaign(q, ownerId, id);
  if (!cur) throw new AdsError("NOT_FOUND");
  if (cur.status !== "approved") throw new AdsError("NOT_APPROVED");
  if (!approvalValid(cur)) throw new AdsError("APPROVAL_INVALID");
  if (ctx.killSwitch) throw new AdsError("KILL_SWITCH");
  if (!/^\d{5,30}$/.test(ctx.pageId)) throw new AdsError("PAGE_NOT_SET");
  const problems = validateAdProposal(cur.proposal, ctx);
  if (problems.length) throw new AdsError("VALIDATION_FAILED", problems);
  const key = cur.idempotencyKey ?? idempotencyKeyFor(ownerId, id);
  const claim = await q(`UPDATE ad_campaigns SET status='creating',idempotency_key=COALESCE(idempotency_key,$3),meta_mode=CASE WHEN meta_campaign_id IS NULL THEN $5 ELSE meta_mode END,create_started_at=$4,create_attempts=create_attempts+1,create_step=NULL,uncertain_step=NULL,last_error='',updated_at=$4
    WHERE owner_id=$1 AND id=$2 AND status='approved' AND approved_hash=content_hash AND (meta_campaign_id IS NULL OR meta_mode=$5) RETURNING *`, [ownerId, id, key, now, client.mode]);
  if (!claim.rows.length) throw new AdsError(cur.meta.campaignId && cur.metaMode !== client.mode ? "MODE_CHANGED" : "ALREADY_IN_PROGRESS");
  const c = rowToCampaign(claim.rows[0]);
  await event(q, ownerId, id, "create_started", "approved", "creating", actor, { attempt: c.createAttempts, update: c.needsMetaUpdate }, now);
  const p = c.proposal;
  const step = (name: string) => q(`UPDATE ad_campaigns SET create_step=$3,updated_at=$4 WHERE owner_id=$1 AND id=$2 AND status='creating'`, [ownerId, id, name, Date.now()]);
  const save = (col: string, value: string | number) => q(`UPDATE ad_campaigns SET ${col}=$3,updated_at=$4 WHERE owner_id=$1 AND id=$2 AND status='creating'`, [ownerId, id, value, Date.now()]);
  const nm = (suffix = "") => `${p.name} [${key}${suffix}]`;
  let current = "campaign";
  try {
    const cap = campaignSpendCap(p, ctx.limits);
    // 1. campaign (spend_cap = level 2 limit)
    current = "campaign"; await step(current);
    let campaignId = c.meta.campaignId;
    if (!campaignId) {
      campaignId = (await client.findByKey("campaign", key)) ?? (await client.createCampaign({ name: nm(), objective: p.objective, spendCapCents: cap }));
      await save("meta_campaign_id", campaignId);
    } else if (c.needsMetaUpdate) await client.updateCampaign(campaignId, { spendCapCents: cap, name: nm() });
    // 2. ad set (daily budget, schedule, safe targeting only)
    current = "adset"; await step(current);
    let adSetId = c.meta.adSetId;
    const adSet = { dailyBudgetCents: p.dailyBudgetCents, lifetimeBudgetCents: null, startTime: metaTime(p.runFrom < ctx.today ? ctx.today : p.runFrom, false), endTime: metaTime(p.runUntil, true), targeting: targetingOf(p) };
    if (!adSetId) {
      adSetId = (await client.findByKey("adset", key)) ?? (await client.createAdSet({ name: nm(":adset"), campaignId, optimizationGoal: optimizationOf(p.objective), ...adSet }));
      await save("meta_adset_id", adSetId);
    } else if (c.needsMetaUpdate) {
      // The start of a campaign that never ran follows the approved run window; one that already delivered keeps it.
      await client.updateAdSet(adSetId, { name: nm(":adset"), dailyBudgetCents: adSet.dailyBudgetCents, endTime: adSet.endTime, targeting: adSet.targeting, ...(c.activatedAt === null ? { startTime: adSet.startTime } : {}) });
    }
    // 3. creative (a new one per approved version; images only from usable assets)
    let creativeId = c.meta.creativeId;
    if (c.meta.creativeVersion !== c.version || !creativeId) {
      current = "image"; await step(current);
      if (!ctx.assetBase64) throw new AdsError("ASSET_NOT_USABLE");
      const imageHash = await client.uploadImage(ctx.assetBase64);
      await save("meta_image_hash", imageHash);
      current = "creative"; await step(current);
      const ckey = `${key}:v${c.version}`;
      creativeId = (await client.findByKey("creative", ckey)) ?? (await client.createCreative({ name: `${p.name} [${ckey}]`, pageId: ctx.pageId, link: p.landingUrl, message: p.creative.primaryText, headline: p.creative.headline, imageHash, cta: p.creative.cta }));
      await save("meta_creative_id", creativeId);
      await save("meta_creative_version", c.version);
    }
    // 4. ad
    current = "ad"; await step(current);
    if (!c.meta.adId) {
      const adId = (await client.findByKey("ad", key)) ?? (await client.createAd({ name: nm(":ad"), adSetId, creativeId }));
      await save("meta_ad_id", adId);
    } else if (c.meta.creativeId !== creativeId) await client.updateAd(c.meta.adId, { creativeId });
    // Done: on Meta and PAUSED. A re-approved change of a paused campaign stays paused (re-activation = a person).
    const r = await q(`UPDATE ad_campaigns SET status='created',needs_meta_update=false,create_step=NULL,updated_at=$3 WHERE owner_id=$1 AND id=$2 AND status='creating' RETURNING id`, [ownerId, id, Date.now()]);
    if (r.rows.length) await event(q, ownerId, id, "created_paused", "creating", "created", actor, { campaign: campaignId }, Date.now());
    return { status: "created" as const };
  } catch (e) {
    const t = Date.now();
    if (isMetaAdsError(e) && e.uncertain) {
      await q(`UPDATE ad_campaigns SET status='uncertain',uncertain_step=$3,last_error=$4,updated_at=$5 WHERE owner_id=$1 AND id=$2 AND status='creating'`, [ownerId, id, current, e.code, t]);
      await event(q, ownerId, id, "create_uncertain", "creating", "uncertain", actor, { step: current, code: e.code }, t);
      await ctx.alert?.({ key: `ads:uncertain:${id}`, title: `Διαφήμιση «${p.name}»: αβέβαιη δημιουργία στη Meta (${current}) — θα γίνει έλεγχος`, titleEn: `Ad «${p.name}»: uncertain creation on Meta (${current}) — will be reconciled`, severity: "warn", priority: "high", details: { campaign: id, step: current } });
      return { status: "uncertain" as const, step: current, code: e.code };
    }
    const code = isMetaAdsError(e) ? e.code : e instanceof AdsError ? e.code : "FAILED";
    await q(`UPDATE ad_campaigns SET status='approved',create_step=NULL,last_error=$3,updated_at=$4 WHERE owner_id=$1 AND id=$2 AND status='creating'`, [ownerId, id, code, t]);
    await event(q, ownerId, id, "create_failed", "creating", "approved", actor, { step: current, code }, t);
    if (code === "TOKEN_EXPIRED") await ctx.alert?.({ key: "ads:token", title: "Meta Ads: το token έληξε — συνδέστε ξανά τον λογαριασμό διαφημίσεων", titleEn: "Meta Ads: token expired — reconnect the ad account", severity: "fail", priority: "high" });
    return { status: "failed" as const, step: current, code };
  }
}

/**
 * Lease expiry and reconciliation of «uncertain» creations: the step's object is looked up on Meta by the key —
 * found → its id is adopted and the campaign returns to «approved» (the next create continues after it); not found
 * after UNCERTAIN_SETTLE_MS → back to «approved» (the next attempt searches the key again before creating anything).
 */
export async function reconcileCreations(q: Q, client: MetaAdsClient, ownerId: string, now = Date.now()) {
  const expired = await q(`UPDATE ad_campaigns SET status='uncertain',uncertain_step=COALESCE(create_step,'campaign'),last_error='LEASE_EXPIRED',updated_at=$2 WHERE owner_id=$1 AND status='creating' AND create_started_at<$3 RETURNING id`, [ownerId, now, now - CREATE_LEASE_MS]);
  for (const r of expired.rows) await event(q, ownerId, Number(r.id), "lease_expired", "creating", "uncertain", SYSTEM_ACTOR, null, now);
  const rows = (await q(`SELECT * FROM ad_campaigns WHERE owner_id=$1 AND status='uncertain'`, [ownerId])).rows.map(rowToCampaign);
  const out: { id: number; outcome: string }[] = [];
  const col: Record<string, string> = { campaign: "meta_campaign_id", adset: "meta_adset_id", creative: "meta_creative_id", ad: "meta_ad_id" };
  for (const c of rows) {
    const stepName = c.uncertainStep ?? "campaign";
    const key = c.idempotencyKey ?? idempotencyKeyFor(ownerId, c.id);
    try {
      let found: string | null = null;
      if (col[stepName]) found = await client.findByKey(stepName as "campaign" | "adset" | "creative" | "ad", stepName === "creative" ? `${key}:v${c.version}` : key);
      if (found) {
        await q(`UPDATE ad_campaigns SET ${col[stepName]}=$3,${stepName === "creative" ? "meta_creative_version=version," : ""}status='approved',uncertain_step=NULL,last_error='',updated_at=$4 WHERE owner_id=$1 AND id=$2 AND status='uncertain'`, [ownerId, c.id, found, now]);
        await event(q, ownerId, c.id, "reconciled_found", "uncertain", "approved", SYSTEM_ACTOR, { step: stepName, id: found }, now);
        out.push({ id: c.id, outcome: "found" });
      } else if (now - c.updatedAt >= UNCERTAIN_SETTLE_MS || stepName === "image") {
        await q(`UPDATE ad_campaigns SET status='approved',uncertain_step=NULL,updated_at=$3 WHERE owner_id=$1 AND id=$2 AND status='uncertain'`, [ownerId, c.id, now]);
        await event(q, ownerId, c.id, "reconciled_not_found", "uncertain", "approved", SYSTEM_ACTOR, { step: stepName }, now);
        out.push({ id: c.id, outcome: "not_found" });
      } else out.push({ id: c.id, outcome: "wait" });
    } catch (e) {
      out.push({ id: c.id, outcome: `error:${isMetaAdsError(e) ? e.code : "FAILED"}` });
    }
  }
  return out;
}

// ───────────────────────────── spend ─────────────────────────────

export const monthStart = (today: string) => `${today.slice(0, 7)}-01`;
/** App-level spend (all campaigns of the owner), from the synced daily insights. */
export async function spendTotals(q: Q, ownerId: string, today: string) {
  const r = (await q(`SELECT COALESCE(sum(spend_cents) FILTER (WHERE day=$2),0)::bigint AS today,COALESCE(sum(spend_cents) FILTER (WHERE day>=$3 AND day<=$2),0)::bigint AS month FROM ad_spend_daily WHERE owner_id=$1`, [ownerId, today, monthStart(today)])).rows[0] ?? {};
  return { todayCents: Number(r.today ?? 0), monthCents: Number(r.month ?? 0) };
}

/**
 * For S7 (analytics): spend, impressions and clicks per campaign and day in [from, to], plus the PMS bookings that
 * carry each campaign's cid (attributed demand, measured without Pixel). Read-only.
 */
export async function adsSpendSummary(q: Q, ownerId: string, from: string, to: string) {
  const days = await q(`SELECT d.campaign_id,c.name,c.cid,d.day,d.spend_cents,d.impressions,d.clicks FROM ad_spend_daily d JOIN ad_campaigns c ON c.owner_id=d.owner_id AND c.id=d.campaign_id WHERE d.owner_id=$1 AND d.day>=$2 AND d.day<=$3 ORDER BY d.day,d.campaign_id`, [ownerId, from, to]);
  // Hotel days (Europe/Athens, DST-safe), like the S7 metrics — not UTC days.
  const bookings = await q(`SELECT b.cid,count(*)::int AS n,COALESCE(sum(b.total_cents),0)::bigint AS cents FROM bookings b WHERE b.owner_id=$1 AND b.cid IN (SELECT cid FROM ad_campaigns WHERE owner_id=$1) AND b.status NOT IN ('cancelled','no_show') AND b.created_at>=$2 AND b.created_at<$3 GROUP BY b.cid`, [ownerId, athensToUtc(from, "00:00"), athensToUtc(addDays(to, 1), "00:00")]);
  const byCid = new Map(bookings.rows.map((r) => [String(r.cid), { bookings: Number(r.n), revenueCents: Number(r.cents) }]));
  const perCampaign = new Map<number, { campaignId: number; name: string; cid: string; spendCents: number; impressions: number; clicks: number; bookings: number; revenueCents: number }>();
  for (const r of days.rows) {
    const id = Number(r.campaign_id);
    const cur = perCampaign.get(id) ?? { campaignId: id, name: String(r.name), cid: String(r.cid), spendCents: 0, impressions: 0, clicks: 0, ...(byCid.get(String(r.cid)) ?? { bookings: 0, revenueCents: 0 }) };
    cur.spendCents += Number(r.spend_cents); cur.impressions += Number(r.impressions); cur.clicks += Number(r.clicks);
    perCampaign.set(id, cur);
  }
  const campaigns = [...perCampaign.values()];
  return {
    from, to, measurement: "cid_clicks_bookings" as const,
    days: days.rows.map((r) => ({ campaignId: Number(r.campaign_id), day: String(r.day), spendCents: Number(r.spend_cents), impressions: Number(r.impressions), clicks: Number(r.clicks) })),
    campaigns,
    totals: campaigns.reduce((t, c) => ({ spendCents: t.spendCents + c.spendCents, impressions: t.impressions + c.impressions, clicks: t.clicks + c.clicks, bookings: t.bookings + c.bookings, revenueCents: t.revenueCents + c.revenueCents }), { spendCents: 0, impressions: 0, clicks: 0, bookings: 0, revenueCents: 0 }),
  };
}

// ───────────────────────────── activation (a person with marketing.spend) ─────────────────────────────

export type GuardContext = {
  today: string; now: number; limits: AdLimits; killSwitch: boolean; tokenExpiresAt: number | null;
  days: Pick<DayAggregate, "date" | "byType">[] | null;
  assetUsable: (assetId: number) => Promise<boolean>;
  alert?: AlertFn;
  /** S7: a campaign-scope kill switch (marketing_kill_switches, key = the ad's cid) stops that campaign too. */
  campaignKilled?: (cid: string) => boolean;
};

export type ActivationProblem = "SANDBOX_NO_ACTIVATION" | "MODE_CHANGED" | "KILL_SWITCH" | "APPROVAL_INVALID" | "NEEDS_META_UPDATE" | "NOT_ON_META" | "ADS_LIMIT_NOT_SET" | "DAILY_LIMIT_EXCEEDED" | "MONTHLY_LIMIT_NEAR" | "CAMPAIGN_BUDGET_NEAR" | "ROOMS_SOLD_OUT" | "ROOMS_UNKNOWN" | "ASSET_NOT_USABLE" | "RUN_ENDED" | "TOKEN_EXPIRED" | "ACCOUNT_NOT_RESPONDING" | "ACCOUNT_DISABLED";

/** Activate (created / paused → active). marketing.spend only, a person, after every check passes right now. */
export async function activateCampaign(q: Q, client: MetaAdsClient, ownerId: string, id: number, actor: Actor, ctx: GuardContext) {
  requireStaff(actor, "marketing.spend");
  const c = await getAdCampaign(q, ownerId, id);
  if (!c) throw new AdsError("NOT_FOUND");
  if (c.status !== "created" && c.status !== "paused") throw new AdsError("NOT_ACTIVATABLE");
  const problems: ActivationProblem[] = [];
  if (client.mode === "sandbox") problems.push("SANDBOX_NO_ACTIVATION");
  if (c.metaMode !== client.mode) problems.push("MODE_CHANGED");
  if (ctx.killSwitch || ctx.campaignKilled?.(c.cid)) problems.push("KILL_SWITCH");
  if (!approvalValid(c)) problems.push("APPROVAL_INVALID");
  if (c.needsMetaUpdate) problems.push("NEEDS_META_UPDATE");
  if (!c.meta.campaignId || !c.meta.adSetId || !c.meta.adId) problems.push("NOT_ON_META");
  if (ctx.limits.monthlyCents <= 0) problems.push("ADS_LIMIT_NOT_SET");
  const spend = await spendTotals(q, ownerId, ctx.today);
  const others = (await q(`SELECT COALESCE(sum(daily_budget_cents),0)::bigint AS d FROM ad_campaigns WHERE owner_id=$1 AND status='active' AND id<>$2`, [ownerId, id])).rows[0];
  if (Number(others?.d ?? 0) + c.proposal.dailyBudgetCents > ctx.limits.dailyCents || near(spend.todayCents, ctx.limits.dailyCents, ctx.limits.nearPercent)) problems.push("DAILY_LIMIT_EXCEEDED");
  if (near(spend.monthCents + c.proposal.dailyBudgetCents, ctx.limits.monthlyCents, ctx.limits.nearPercent)) problems.push("MONTHLY_LIMIT_NEAR");
  if (near(c.spendCents + c.proposal.dailyBudgetCents, c.proposal.lifetimeBudgetCents, ctx.limits.nearPercent)) problems.push("CAMPAIGN_BUDGET_NEAR");
  const rooms = roomsForStay(ctx.days, c.proposal.stayFrom, c.proposal.stayTo, c.proposal.roomTypes);
  if (rooms.unknown) problems.push("ROOMS_UNKNOWN"); else if (rooms.soldOut) problems.push("ROOMS_SOLD_OUT");
  if (!(await ctx.assetUsable(c.proposal.creative.assetId))) problems.push("ASSET_NOT_USABLE");
  if (c.proposal.runUntil < ctx.today) problems.push("RUN_ENDED");
  if (ctx.tokenExpiresAt && ctx.tokenExpiresAt <= ctx.now) problems.push("TOKEN_EXPIRED");
  if (!problems.length) {
    try {
      const acc = await client.getAccount();
      if (acc.status !== 1) problems.push("ACCOUNT_DISABLED");
    } catch (e) { problems.push(isMetaAdsError(e) && e.code === "TOKEN_EXPIRED" ? "TOKEN_EXPIRED" : "ACCOUNT_NOT_RESPONDING"); }
  }
  if (problems.length) throw new AdsError("ACTIVATION_REFUSED", problems);
  // Children first, the campaign last: until the campaign is ACTIVE nothing can spend.
  try {
    await client.setStatus("ad", c.meta.adId!, "ACTIVE");
    await client.setStatus("adset", c.meta.adSetId!, "ACTIVE");
    await client.setStatus("campaign", c.meta.campaignId!, "ACTIVE");
  } catch (e) {
    // Fail safe: whatever happened, try to leave the campaign paused on Meta.
    try { await client.setStatus("campaign", c.meta.campaignId!, "PAUSED"); } catch { /* reported below */ }
    const code = isMetaAdsError(e) ? e.code : "FAILED";
    await q(`UPDATE ad_campaigns SET last_error=$3,updated_at=$4 WHERE owner_id=$1 AND id=$2`, [ownerId, id, `ACTIVATION_${code}`, ctx.now]);
    await event(q, ownerId, id, "activation_failed", c.status, c.status, actor, { code }, ctx.now);
    if (isMetaAdsError(e) && e.uncertain) await ctx.alert?.({ key: `ads:activation:${id}`, title: `Διαφήμιση «${c.name}»: αβέβαιη ενεργοποίηση — έγινε προσπάθεια παύσης, ελέγξτε στο Ads Manager`, titleEn: `Ad «${c.name}»: uncertain activation — pause attempted, check Ads Manager`, severity: "fail", priority: "critical", details: { campaign: id } });
    throw new AdsError(isMetaAdsError(e) && e.uncertain ? "ACTIVATION_UNCERTAIN" : "ACTIVATION_FAILED", [code]);
  }
  const r = await q(`UPDATE ad_campaigns SET status='active',activated_by=$3,activated_at=$4,paused_reason='',paused_by=NULL,paused_at=NULL,pause_requested_at=NULL,last_error='',updated_at=$4 WHERE owner_id=$1 AND id=$2 AND status=$5 RETURNING id`, [ownerId, id, actor.id, ctx.now, c.status]);
  if (!r.rows.length) {
    try { await client.setStatus("campaign", c.meta.campaignId!, "PAUSED"); } catch { /* best effort */ }
    throw new AdsError("CONCURRENT_CHANGE");
  }
  await event(q, ownerId, id, "activated", c.status, "active", actor, { dailyBudgetCents: c.proposal.dailyBudgetCents }, ctx.now);
}

// ───────────────────────────── pause / end / kill switch ─────────────────────────────

/**
 * Pause — always allowed (a person with marketing.killswitch / marketing.spend, or the system). Only ever sets PAUSED.
 * If Meta does not confirm, the campaign stays «active» with pause_requested_at set and a critical alert (retried by
 * the next guard run) — it is never shown as paused while it may still spend.
 */
/**
 * Can this client read / pause the campaign on Meta? Sandbox and live are both the real Graph API (the sandbox flag
 * only refuses activation), so either reaches a campaign created in the other; the fake client reaches only fake
 * campaigns and a Graph client never «reaches» a fake one (it never existed on Meta).
 */
export const reachesCampaign = (c: Pick<AdCampaign, "metaMode">, client: Pick<MetaAdsClient, "mode">) =>
  c.metaMode === null || (c.metaMode === "fake") === (client.mode === "fake");

export async function pauseCampaign(q: Q, client: MetaAdsClient, ownerId: string, id: number, actor: Actor, reason: string, now = Date.now(), alert?: AlertFn) {
  if (actor.kind === "staff" && !(actor.may("marketing.killswitch") || actor.may("marketing.spend"))) throw new AdsError("FORBIDDEN");
  const c = await getAdCampaign(q, ownerId, id);
  if (!c) throw new AdsError("NOT_FOUND");
  if (c.status === "paused" || c.status === "ended") return { ok: true, already: true };
  if (c.status !== "active" && c.status !== "created") throw new AdsError("NOT_PAUSABLE");
  // A campaign created by the fake client never existed on Meta: pausing it needs no call. A campaign on a real
  // account is paused through whatever Graph client the app has now — sandbox or live, whichever mode it was created
  // in (second review N1: a mode mismatch never blocks a pause; PAUSED is allowed in sandbox). Only when the app has
  // no Graph client at all (token removed / undecryptable / expired → the fake client) can it not reach Meta.
  const local = c.metaMode === "fake" && client.mode !== "fake";
  if (c.status === "active" && !local) {
    try {
      if (!reachesCampaign(c, client)) throw new AdsError("ACCOUNT_NOT_RESPONDING");
      await client.setStatus("campaign", c.meta.campaignId!, "PAUSED");
    }
    catch (e) {
      const code = isMetaAdsError(e) ? e.code : e instanceof AdsError ? e.code : "FAILED";
      await q(`UPDATE ad_campaigns SET pause_requested_at=COALESCE(pause_requested_at,$3),last_error=$4,updated_at=$3 WHERE owner_id=$1 AND id=$2`, [ownerId, id, now, `PAUSE_${code}`]);
      await event(q, ownerId, id, "pause_failed", c.status, c.status, actor, { reason, code }, now);
      await alert?.({ key: `ads:pause-failed:${id}`, title: `Διαφήμιση «${c.name}»: η παύση ΔΕΝ επιβεβαιώθηκε από τη Meta (${code}) — σταματήστε την στο Ads Manager`, titleEn: `Ad «${c.name}»: pause NOT confirmed by Meta (${code}) — stop it in Ads Manager`, severity: "fail", priority: "critical", details: { campaign: id, reason } });
      return { ok: false, code };
    }
  }
  const r = await q(`UPDATE ad_campaigns SET status='paused',paused_reason=$3,paused_by=$4,paused_at=$5,pause_requested_at=NULL,updated_at=$5 WHERE owner_id=$1 AND id=$2 AND status IN ('active','created') RETURNING id`, [ownerId, id, reason.slice(0, 200), actor.kind === "staff" ? actor.id : null, now]);
  if (r.rows.length) await event(q, ownerId, id, actor.kind === "system" ? "auto_paused" : "paused", c.status, "paused", actor, { reason }, now);
  return { ok: true, already: false };
}

/** End (no more delivery). Paused on Meta first when active. */
export async function endCampaign(q: Q, client: MetaAdsClient, ownerId: string, id: number, actor: Actor, reason: string, now = Date.now(), alert?: AlertFn) {
  const c = await getAdCampaign(q, ownerId, id);
  if (!c) throw new AdsError("NOT_FOUND");
  if (c.status === "active") {
    const p = await pauseCampaign(q, client, ownerId, id, actor, reason, now, alert);
    if (!p.ok) return p;
  } else if (actor.kind === "staff" && !(actor.may("marketing.killswitch") || actor.may("marketing.spend") || actor.may("marketing.draft"))) throw new AdsError("FORBIDDEN");
  const from = (await getAdCampaign(q, ownerId, id))!.status;
  if (from === "ended") return { ok: true };
  if (from === "creating" || from === "uncertain") throw new AdsError("BUSY");
  await q(`UPDATE ad_campaigns SET status='ended',ended_at=$3,paused_reason=CASE WHEN paused_reason='' THEN $4 ELSE paused_reason END,updated_at=$3 WHERE owner_id=$1 AND id=$2 AND status=$5`, [ownerId, id, now, reason.slice(0, 200), from]);
  await event(q, ownerId, id, "ended", from, "ended", actor, { reason }, now);
  return { ok: true };
}

/**
 * Ads kill switch. ON: marketing.killswitch or marketing.spend — pauses every active campaign now and blocks creation
 * and activation. OFF: the owner (marketing.spend) only; it re-activates nothing (each campaign needs a person again).
 */
export async function setAdsKillSwitch(q: Q, client: MetaAdsClient, ownerId: string, on: boolean, actor: Actor, reason: string, now = Date.now(), alert?: AlertFn) {
  if (actor.kind !== "staff") throw new AdsError("FORBIDDEN");
  if (on ? !(actor.may("marketing.killswitch") || actor.may("marketing.spend")) : !actor.may("marketing.spend")) throw new AdsError("FORBIDDEN");
  await q(`INSERT INTO ads_settings(owner_id,kill_switch,kill_switch_at,kill_switch_by,kill_switch_reason,updated_by,updated_at) VALUES($1,$2,$3,$4,$5,$4,$3)
    ON CONFLICT (owner_id) DO UPDATE SET kill_switch=EXCLUDED.kill_switch,kill_switch_at=EXCLUDED.kill_switch_at,kill_switch_by=EXCLUDED.kill_switch_by,kill_switch_reason=EXCLUDED.kill_switch_reason,updated_by=EXCLUDED.updated_by,updated_at=EXCLUDED.updated_at`,
  [ownerId, on, now, actor.id, String(reason ?? "").slice(0, 300)]);
  // S7: the one source of truth is marketing_kill_switches — the S4 button writes its 'ads' channel row as well.
  if (on) await q(`INSERT INTO marketing_kill_switches(owner_id,scope,scope_key,active,reason,engaged_by,engaged_at) VALUES($1,'channel','ads',true,$2,$3,$4)
    ON CONFLICT (owner_id,scope,scope_key) DO UPDATE SET active=true,reason=EXCLUDED.reason,engaged_by=EXCLUDED.engaged_by,engaged_at=EXCLUDED.engaged_at,released_by=NULL,released_at=NULL`, [ownerId, String(reason ?? "").slice(0, 300), actor.id, now]);
  else await q(`UPDATE marketing_kill_switches SET active=false,released_by=$2,released_at=$3 WHERE owner_id=$1 AND scope='channel' AND scope_key='ads' AND active`, [ownerId, actor.id, now]);
  const results: { id: number; ok: boolean }[] = [];
  if (on) {
    const active = (await q(`SELECT id FROM ad_campaigns WHERE owner_id=$1 AND status='active'`, [ownerId])).rows;
    for (const r of active) { const p = await pauseCampaign(q, client, ownerId, Number(r.id), SYSTEM_ACTOR, "KILL_SWITCH", now, alert); results.push({ id: Number(r.id), ok: p.ok }); }
  }
  return { on, paused: results };
}

/**
 * S7: a kill switch engaged in the one source of truth (marketing_kill_switches) stops ads at once — channel 'all' /
 * 'ads' pauses every active campaign, a campaign row pauses the campaign whose cid it names. Only pauses (system actor);
 * nothing is ever re-activated here.
 */
export async function pauseForKillSwitch(q: Q, client: MetaAdsClient, ownerId: string, scope: "channel" | "campaign", key: string, now = Date.now(), alert?: AlertFn) {
  if (scope === "channel" && key !== "all" && key !== "ads") return { paused: [] as { id: number; ok: boolean }[] };
  const rows = scope === "channel"
    ? (await q(`SELECT id FROM ad_campaigns WHERE owner_id=$1 AND status='active' ORDER BY id`, [ownerId])).rows
    : (await q(`SELECT id FROM ad_campaigns WHERE owner_id=$1 AND status='active' AND cid=$2 ORDER BY id`, [ownerId, key])).rows;
  const paused: { id: number; ok: boolean }[] = [];
  for (const r of rows) { const p = await pauseCampaign(q, client, ownerId, Number(r.id), SYSTEM_ACTOR, "KILL_SWITCH", now, alert); paused.push({ id: Number(r.id), ok: p.ok }); }
  return { paused };
}

// ───────────────────────────── automatic pause (guard) ─────────────────────────────

export type AutoPauseReason = "KILL_SWITCH" | "TOKEN_EXPIRED" | "ACCOUNT_NOT_RESPONDING" | "ACCOUNT_DISABLED" | "LIMIT_NOT_SET" | "DAILY_LIMIT_NEAR" | "MONTHLY_LIMIT_NEAR" | "CAMPAIGN_BUDGET_NEAR" | "ROOMS_SOLD_OUT" | "INSUFFICIENT_DATA" | "ASSET_NOT_USABLE";
export type AutoPauseInput = {
  now: number; killSwitch: boolean; account: { ok: boolean; reason: "TOKEN_EXPIRED" | "ACCOUNT_NOT_RESPONDING" | "ACCOUNT_DISABLED" | null };
  limits: AdLimits; todaySpendCents: number; monthSpendCents: number;
  campaign: Pick<AdCampaign, "spendCents" | "activatedAt" | "lastSyncAt"> & { lifetimeBudgetCents: number };
  rooms: Pick<RoomsState, "soldOut" | "unknown">; assetUsable: boolean;
};
/** Why an active campaign must be paused now (pure). Empty = may keep running. */
export function autoPauseReasons(x: AutoPauseInput): AutoPauseReason[] {
  const out: AutoPauseReason[] = [];
  if (x.killSwitch) out.push("KILL_SWITCH");
  if (!x.account.ok) out.push(x.account.reason ?? "ACCOUNT_NOT_RESPONDING");
  if (x.limits.monthlyCents <= 0) out.push("LIMIT_NOT_SET");
  if (near(x.todaySpendCents, x.limits.dailyCents, x.limits.nearPercent)) out.push("DAILY_LIMIT_NEAR");
  if (near(x.monthSpendCents, x.limits.monthlyCents, x.limits.nearPercent)) out.push("MONTHLY_LIMIT_NEAR");
  if (near(x.campaign.spendCents, x.campaign.lifetimeBudgetCents, x.limits.nearPercent)) out.push("CAMPAIGN_BUDGET_NEAR");
  if (x.rooms.soldOut) out.push("ROOMS_SOLD_OUT");
  const since = x.campaign.lastSyncAt ?? x.campaign.activatedAt ?? x.now;
  if (x.rooms.unknown || x.now - since > STALE_SYNC_MS) out.push("INSUFFICIENT_DATA");
  if (!x.assetUsable) out.push("ASSET_NOT_USABLE");
  return out;
}

/**
 * One guard run: lease / uncertain reconciliation, account check, then for every active campaign the automatic-pause
 * rules; campaigns whose run window is over are ended. Only pauses / ends — it never activates and never changes a
 * budget. Pauses that Meta does not confirm are retried on the next run (pause_requested_at) and alerted.
 */
export async function runAdsGuard(q: Q, client: MetaAdsClient, ownerId: string, ctx: GuardContext) {
  await reconcileCreations(q, client, ownerId, ctx.now).catch(() => []);
  let account: AutoPauseInput["account"] = { ok: true, reason: null };
  if (ctx.tokenExpiresAt && ctx.tokenExpiresAt <= ctx.now) account = { ok: false, reason: "TOKEN_EXPIRED" };
  const active = (await q(`SELECT * FROM ad_campaigns WHERE owner_id=$1 AND status='active' ORDER BY id`, [ownerId])).rows.map(rowToCampaign);
  if (account.ok && active.length) {
    try { const a = await client.getAccount(); if (a.status !== 1) account = { ok: false, reason: "ACCOUNT_DISABLED" }; }
    catch (e) { account = { ok: false, reason: isMetaAdsError(e) && e.code === "TOKEN_EXPIRED" ? "TOKEN_EXPIRED" : "ACCOUNT_NOT_RESPONDING" }; }
  }
  const spend = await spendTotals(q, ownerId, ctx.today);
  const paused: { id: number; reasons: AutoPauseReason[]; ok: boolean }[] = [], ended: number[] = [];
  // A campaign on a real account the app no longer talks to (token removed / undecryptable / expired → the fake
  // client): its spend cannot be read, so it counts as «account not responding». Sandbox ↔ live is reachable (N1).
  const unreachable = (c: AdCampaign) => c.metaMode !== null && c.metaMode !== "fake" && !reachesCampaign(c, client);
  for (const c of active) {
    if (c.proposal.runUntil < ctx.today) {
      const r = await endCampaign(q, client, ownerId, c.id, SYSTEM_ACTOR, "RUN_ENDED", ctx.now, ctx.alert);
      if (r.ok) ended.push(c.id);
      continue;
    }
    const reasons = autoPauseReasons({
      now: ctx.now, killSwitch: ctx.killSwitch || (ctx.campaignKilled?.(c.cid) ?? false), account: unreachable(c) ? { ok: false, reason: "ACCOUNT_NOT_RESPONDING" } : account, limits: ctx.limits, todaySpendCents: spend.todayCents, monthSpendCents: spend.monthCents,
      campaign: { spendCents: c.spendCents, activatedAt: c.activatedAt, lastSyncAt: c.lastSyncAt, lifetimeBudgetCents: c.proposal.lifetimeBudgetCents },
      rooms: roomsForStay(ctx.days, c.proposal.stayFrom, c.proposal.stayTo, c.proposal.roomTypes),
      assetUsable: await ctx.assetUsable(c.proposal.creative.assetId),
    });
    if (!reasons.length) continue;
    const r = await pauseCampaign(q, client, ownerId, c.id, SYSTEM_ACTOR, reasons.join(","), ctx.now, ctx.alert);
    paused.push({ id: c.id, reasons, ok: r.ok });
    if (r.ok) await ctx.alert?.({ key: `ads:auto-paused:${c.id}`, title: `Διαφήμιση «${c.name}» σε αυτόματη παύση: ${reasons.join(", ")} — επανενεργοποίηση μόνο από άνθρωπο`, titleEn: `Ad «${c.name}» auto-paused: ${reasons.join(", ")} — only a person can re-activate`, severity: "warn", priority: "high", details: { campaign: c.id, reasons } });
  }
  return { account, spend, paused, ended };
}

// ───────────────────────────── insights sync + spend reconciliation ─────────────────────────────

export const RECONCILE_TOLERANCE = (total: number) => Math.max(100, Math.round(total * 0.01));

/**
 * Pull daily spend / impressions / clicks for every campaign on Meta (created, active, paused, recently ended), store
 * them per day (ad_spend_daily) and reconcile: the sum of the days must match Meta's lifetime total (±1%, ≥ €1), and
 * the spend must not exceed the approved lifetime budget. Differences are kept on the campaign and alerted.
 */
export async function syncInsights(q: Q, client: MetaAdsClient, ownerId: string, x: { today: string; now: number; alert?: AlertFn }) {
  const rows = (await q(`SELECT * FROM ad_campaigns WHERE owner_id=$1 AND meta_campaign_id IS NOT NULL AND (status IN ('created','active','paused') OR (status='ended' AND ended_at>$2))`, [ownerId, x.now - 7 * DAY])).rows.map(rowToCampaign);
  const out: { id: number; ok: boolean; diffCents?: number; code?: string }[] = [];
  for (const c of rows) {
    // Never read a campaign through another client (e.g. the fake one after the token was removed): that would store
    // «0 spend, synced now» and the limits would never trip. Left stale (last_sync_at untouched) and alerted.
    if (!reachesCampaign(c, client)) {
      if (c.metaMode !== "fake") {
        await q(`UPDATE ad_campaigns SET last_sync_error='ACCOUNT_NOT_RESPONDING',sync_failures=sync_failures+1 WHERE owner_id=$1 AND id=$2`, [ownerId, c.id]);
        await x.alert?.({ key: `ads:unreachable:${c.id}`, title: `Διαφήμιση «${c.name}»: ο λογαριασμός Meta δεν είναι προσβάσιμος (token / λειτουργία) — η δαπάνη ΔΕΝ ελέγχεται, ελέγξτε στο Ads Manager`, titleEn: `Ad «${c.name}»: the Meta account is not reachable (token / mode) — spend is NOT monitored, check Ads Manager`, severity: "fail", priority: "critical", details: { campaign: c.id, campaignMode: c.metaMode, clientMode: client.mode } });
      }
      out.push({ id: c.id, ok: false, code: "ACCOUNT_NOT_RESPONDING" });
      continue;
    }
    const since = c.proposal.runFrom > x.today ? x.today : (daysBetween(c.proposal.runFrom, x.today) > 90 ? addDays(x.today, -90) : c.proposal.runFrom);
    try {
      const ins = await client.getInsights(c.meta.campaignId!, since, x.today);
      for (const d of ins.days) {
        await q(`INSERT INTO ad_spend_daily(owner_id,campaign_id,day,spend_cents,impressions,clicks,synced_at) VALUES($1,$2,$3,$4,$5,$6,$7)
          ON CONFLICT (owner_id,campaign_id,day) DO UPDATE SET spend_cents=EXCLUDED.spend_cents,impressions=EXCLUDED.impressions,clicks=EXCLUDED.clicks,synced_at=EXCLUDED.synced_at`,
        [ownerId, c.id, d.day, Math.max(0, d.spendCents), Math.max(0, d.impressions), Math.max(0, d.clicks), x.now]);
      }
      const stored = (await q(`SELECT COALESCE(sum(spend_cents),0)::bigint AS s,COALESCE(sum(impressions),0)::bigint AS i,COALESCE(sum(clicks),0)::bigint AS c FROM ad_spend_daily WHERE owner_id=$1 AND campaign_id=$2`, [ownerId, c.id])).rows[0] ?? {};
      const sumDays = Number(stored.s ?? 0);
      const diff = ins.totalSpendCents - sumDays;
      const total = Math.max(ins.totalSpendCents, sumDays);
      await q(`UPDATE ad_campaigns SET spend_cents=$3,impressions=$4,clicks=$5,last_sync_at=$6,last_sync_error='',sync_failures=0,reconcile_diff_cents=$7 WHERE owner_id=$1 AND id=$2`,
        [ownerId, c.id, total, Number(stored.i ?? 0), Number(stored.c ?? 0), x.now, Math.abs(diff) > RECONCILE_TOLERANCE(total) ? diff : 0]);
      if (Math.abs(diff) > RECONCILE_TOLERANCE(total)) await x.alert?.({ key: `ads:reconcile:${c.id}`, title: `Διαφήμιση «${c.name}»: η δαπάνη ανά ημέρα (${(sumDays / 100).toFixed(2)} €) δεν συμφωνεί με το σύνολο της Meta (${(ins.totalSpendCents / 100).toFixed(2)} €)`, titleEn: `Ad «${c.name}»: daily spend (${(sumDays / 100).toFixed(2)} €) does not match Meta's total (${(ins.totalSpendCents / 100).toFixed(2)} €)`, severity: "warn", priority: "medium", details: { campaign: c.id, sumDays, total: ins.totalSpendCents } });
      if (total > c.proposal.lifetimeBudgetCents + RECONCILE_TOLERANCE(c.proposal.lifetimeBudgetCents)) await x.alert?.({ key: `ads:overspend:${c.id}`, title: `Διαφήμιση «${c.name}»: δαπάνη ${(total / 100).toFixed(2)} € πάνω από το εγκεκριμένο ${(c.proposal.lifetimeBudgetCents / 100).toFixed(2)} €`, titleEn: `Ad «${c.name}»: spend ${(total / 100).toFixed(2)} € above the approved ${(c.proposal.lifetimeBudgetCents / 100).toFixed(2)} €`, severity: "fail", priority: "critical", details: { campaign: c.id } });
      out.push({ id: c.id, ok: true, diffCents: diff });
    } catch (e) {
      const code = isMetaAdsError(e) ? e.code : "FAILED";
      const r = (await q(`UPDATE ad_campaigns SET last_sync_error=$3,sync_failures=sync_failures+1 WHERE owner_id=$1 AND id=$2 RETURNING sync_failures`, [ownerId, c.id, code])).rows[0];
      if (Number(r?.sync_failures ?? 0) >= 3) await x.alert?.({ key: `ads:sync:${c.id}`, title: `Διαφήμιση «${c.name}»: τα στοιχεία δαπάνης δεν ενημερώνονται (${code})`, titleEn: `Ad «${c.name}»: spend data not updating (${code})`, severity: "warn", priority: "high", details: { campaign: c.id } });
      out.push({ id: c.id, ok: false, code });
    }
  }
  return out;
}
