// Social Manager S4 — Meta Ads bound to the database, the owner's settings and the live booking engine.
// Which Meta client: the FAKE (in-memory, nothing leaves the server) unless the owner has configured an ad account and
// a token that has not expired; then the Graph client in «sandbox» mode (the sandbox flag, on by default) or «live»
// (only after the owner turned the flag off with the typed confirmation). META_ADS_FORCE_FAKE=1 forces the fake.
import { randomBytes } from "node:crypto";
import { raiseAlert } from "../../scripts/alert-core.mjs";
import type { CurrentUser } from "@/lib/auth";
import { db, withTransaction } from "@/lib/db";
import { documentKey, env } from "@/lib/env";
import { can, type Permission } from "@/lib/security/permissions";
import { decryptField, encryptField } from "@/lib/security/encryption";
import { hotelToday } from "@/lib/tape-chart";
import { getPmsSnapshot, marketingQuery } from "@/lib/marketing/pms-adapter";
import { loadMarketingSettings } from "@/lib/marketing/opportunities-core";
import { publicAssetFile, usableAsset } from "@/lib/marketing/assets";
import { buildCheckedLink } from "@/lib/marketing/booking-links";
import { LANGS, type Lang } from "@/lib/marketing/booking-links-core";
import {
  activateCampaign, adEvents, AdsError, appLimits, createAdDraft, createOnMeta, decideAdCampaign, endCampaign, expectedCost, getAdCampaign, listAdCampaigns,
  loadAdsSettings, normalizeAdProposal, pauseCampaign, pauseForKillSwitch, runAdsGuard, saveAdsSettings, setAdsKillSwitch, spendTotals, submitAdForApproval, syncInsights, updateAdDraft,
  type Actor, type AdProposal, type AlertFn, type GuardContext, type ValidationContext,
} from "@/lib/marketing/ads-core";
import { createFakeMetaAdsClient, graphAdsClient, type FakeMetaAdsClient, type MetaAdsClient } from "@/lib/marketing/meta-ads-client";
import { adsKillState } from "@/lib/marketing/kill-switches";

const q = marketingQuery;
export const actorOf = (u: CurrentUser): Actor => ({ kind: "staff", id: u.id, may: (p: string) => can(u.role, p as Permission, u.permissions) });

// One fake per owner for the life of the process: «created» fake campaigns can be paused / activated consistently.
const fakes = new Map<string, FakeMetaAdsClient>();
const fakeFor = (ownerId: string) => { let f = fakes.get(ownerId); if (!f) { f = createFakeMetaAdsClient({ sandbox: true }); fakes.set(ownerId, f); } return f; };

export async function adsClientFor(ownerId: string, now = Date.now()): Promise<MetaAdsClient> {
  if (process.env.META_ADS_FORCE_FAKE === "1" || process.env.NODE_ENV === "test") return fakeFor(ownerId);
  const r = (await q(`SELECT ad_account_id,sandbox,token_encrypted,token_expires_at FROM ads_settings WHERE owner_id=$1`, [ownerId])).rows[0];
  if (!r || !r.ad_account_id || !r.token_encrypted) return fakeFor(ownerId);
  if (r.token_expires_at !== null && r.token_expires_at !== undefined && Number(r.token_expires_at) > 0 && Number(r.token_expires_at) <= now) return fakeFor(ownerId);
  let token = "";
  try { token = decryptField(String(r.token_encrypted), documentKey()); } catch { return fakeFor(ownerId); }
  return graphAdsClient({ accountId: String(r.ad_account_id), token, sandbox: r.sandbox !== false, fetchImpl: fetch });
}

export const adsAlert = (ownerId: string): AlertFn => async (x) => {
  try {
    await raiseAlert({ pool: { query: (sql, params) => db().query(sql, params) as Promise<{ rows: Record<string, unknown>[] }> }, owner: ownerId, key: x.key, area: "ads", severity: x.severity, priority: x.priority, title: x.title, titleEn: x.titleEn, link: "/pms/marketing/ads", details: x.details ?? null });
  } catch (e) { console.error("ads alert failed", x.key, e); }
};

async function limitsFor(ownerId: string) {
  const [settings, ads] = await Promise.all([loadMarketingSettings(q, ownerId), loadAdsSettings(q, ownerId)]);
  return { ads, limits: appLimits(settings, ads) };
}
const daysFor = async (ownerId: string) => (await getPmsSnapshot(ownerId, { horizonDays: 120 }).catch(() => null))?.days ?? null;
const assetOk = (ownerId: string) => async (assetId: number) => assetId > 0 && Boolean(await usableAsset(q, ownerId, assetId));

async function validationContext(ownerId: string, assetId: number): Promise<ValidationContext> {
  const [{ limits }, days, assetUsable] = await Promise.all([limitsFor(ownerId), daysFor(ownerId), assetOk(ownerId)(assetId)]);
  return { today: hotelToday(), limits, days, assetUsable, bookingOrigin: env().BOOKING_ORIGIN };
}

async function guardContext(ownerId: string): Promise<GuardContext> {
  // S7: the stop comes from the one source of truth (marketing_kill_switches 'all' / 'ads' / campaign cid) + the legacy flag.
  const [{ ads, limits }, days, kill] = await Promise.all([limitsFor(ownerId), daysFor(ownerId), adsKillState(q, ownerId)]);
  return { today: hotelToday(), now: Date.now(), limits, killSwitch: kill.killSwitch, campaignKilled: kill.campaignKilled, tokenExpiresAt: ads.tokenExpiresAt, days, assetUsable: assetOk(ownerId), alert: adsAlert(ownerId) };
}

/** The landing page: the booking engine with dates, room type and cid, built only when the live check passes now. */
async function landingFor(ownerId: string, p: AdProposal) {
  const lang = ((LANGS as readonly string[]).includes(p.creative.lang) ? p.creative.lang : "en") as Lang;
  const link = await buildCheckedLink(ownerId, { checkIn: p.stayFrom, checkOut: p.stayTo, adults: 2, children: 0, rooms: 1, lang, roomType: p.roomTypes.length === 1 ? p.roomTypes[0] : null, cid: p.cid, utm: { source: "facebook", medium: "paid_social", campaign: p.cid } });
  if (!link.ok) throw new AdsError("LANDING_UNAVAILABLE", link.check.problems);
  return link.url;
}

async function prepare(ownerId: string, raw: Record<string, unknown>, cid: string) {
  const p = normalizeAdProposal({ ...raw, cid });
  p.expectedCostCents = expectedCost(p);
  p.landingUrl = await landingFor(ownerId, p);
  return p;
}

export async function proposeAdCampaign(u: CurrentUser, raw: Record<string, unknown>) {
  const p = await prepare(u.ownerId, raw, `ads-${randomBytes(5).toString("hex")}`);
  return createAdDraft(q, u.ownerId, actorOf(u), p, await validationContext(u.ownerId, p.creative.assetId));
}
export async function editAdCampaign(u: CurrentUser, id: number, raw: Record<string, unknown>) {
  const cur = await getAdCampaign(q, u.ownerId, id);
  if (!cur) throw new AdsError("NOT_FOUND");
  const p = await prepare(u.ownerId, raw, cur.cid);
  return updateAdDraft(q, u.ownerId, id, actorOf(u), p, await validationContext(u.ownerId, p.creative.assetId));
}
export async function submitAdCampaign(u: CurrentUser, id: number) {
  const cur = await getAdCampaign(q, u.ownerId, id);
  if (!cur) throw new AdsError("NOT_FOUND");
  return submitAdForApproval(q, u.ownerId, id, actorOf(u), await validationContext(u.ownerId, cur.proposal.creative.assetId));
}
/** Approval Center executor (source «ad_campaigns»). */
// One transaction: the FOR UPDATE row locks hold until the request and the campaign are both updated (or neither).
export const decideAdCampaignFromCenter = (ownerId: string, id: number, approve: boolean, reason: string, actorId: number) =>
  withTransaction((c) => decideAdCampaign((sql, params) => c.query(sql, params) as Promise<{ rows: Record<string, unknown>[] }>, ownerId, id, approve, reason, actorId));

export async function createAdOnMeta(u: CurrentUser, id: number) {
  const cur = await getAdCampaign(q, u.ownerId, id);
  if (!cur) throw new AdsError("NOT_FOUND");
  const [ctx, ads, client, file, kill] = await Promise.all([validationContext(u.ownerId, cur.proposal.creative.assetId), loadAdsSettings(q, u.ownerId), adsClientFor(u.ownerId), publicAssetFile(q, u.ownerId, cur.proposal.creative.assetId), adsKillState(q, u.ownerId)]);
  return createOnMeta(q, client, u.ownerId, id, actorOf(u), { ...ctx, killSwitch: kill.campaignKilled(cur.cid), pageId: ads.pageId || (client.mode === "fake" ? "100000" : ""), assetBase64: file ? Buffer.from(file.bytes).toString("base64") : null, alert: adsAlert(u.ownerId) });
}
export async function activateAd(u: CurrentUser, id: number) {
  return activateCampaign(q, await adsClientFor(u.ownerId), u.ownerId, id, actorOf(u), await guardContext(u.ownerId));
}
export async function pauseAd(u: CurrentUser, id: number, reason: string) {
  return pauseCampaign(q, await adsClientFor(u.ownerId), u.ownerId, id, actorOf(u), reason || "MANUAL", Date.now(), adsAlert(u.ownerId));
}
export async function endAd(u: CurrentUser, id: number, reason: string) {
  return endCampaign(q, await adsClientFor(u.ownerId), u.ownerId, id, actorOf(u), reason || "MANUAL", Date.now(), adsAlert(u.ownerId));
}
export async function setAdsKill(u: CurrentUser, on: boolean, reason: string) {
  return setAdsKillSwitch(q, await adsClientFor(u.ownerId), u.ownerId, on, actorOf(u), reason, Date.now(), adsAlert(u.ownerId));
}
export async function saveAdAccount(u: CurrentUser, x: { adAccountId?: string; pageId?: string; sandbox?: boolean; token?: string; clearToken?: boolean; tokenExpiresAt?: number | null; dailyLimitCents?: number; nearLimitPercent?: number; confirmLive?: string }) {
  const token = x.clearToken ? null : x.token && x.token.trim() ? encryptField(x.token.trim(), documentKey()) : undefined;
  return saveAdsSettings(q, u.ownerId, actorOf(u), { adAccountId: x.adAccountId, pageId: x.pageId, sandbox: x.sandbox, tokenEncrypted: token, tokenExpiresAt: token === undefined ? undefined : (x.tokenExpiresAt ?? null), dailyLimitCents: x.dailyLimitCents, nearLimitPercent: x.nearLimitPercent, confirmLive: x.confirmLive });
}

/** S7: after a kill switch was engaged in the master table (calendar / dashboard), pause the affected ads now. */
export async function pauseAdsAfterKill(ownerId: string, scope: "channel" | "campaign", key: string) {
  return pauseForKillSwitch(q, await adsClientFor(ownerId), ownerId, scope, key, Date.now(), adsAlert(ownerId));
}

/** One cycle (cron / «run now»): sync insights, then the guard (auto-pause, end, reconcile uncertain creations). */
export async function runAdsCycle(ownerId: string) {
  const client = await adsClientFor(ownerId);
  const ctx = await guardContext(ownerId);
  const sync = await syncInsights(q, client, ownerId, { today: ctx.today, now: ctx.now, alert: ctx.alert });
  const guard = await runAdsGuard(q, client, ownerId, { ...ctx, now: Date.now() });
  return { mode: client.mode, sync, guard };
}

/** Everything the ads page shows. Reading only: the account is NOT called here (a page view never reaches Meta). */
export async function adsState(ownerId: string) {
  const [{ ads, limits }, campaigns, client] = await Promise.all([limitsFor(ownerId), listAdCampaigns(q, ownerId, 100), adsClientFor(ownerId)]);
  const today = hotelToday();
  const spend = await spendTotals(q, ownerId, today);
  // limitSet: whether a monthly limit exists, without the amount (second review N4: a proposer without
  // reports.financial sees the amounts as «—» but the form must still know a limit is set).
  return { mode: client.mode, today, ads, limits: { ...limits, limitSet: limits.monthlyCents > 0 }, spend, campaigns };
}
export const adCampaignEvents = (ownerId: string, id: number) => adEvents(q, ownerId, id, 50);
