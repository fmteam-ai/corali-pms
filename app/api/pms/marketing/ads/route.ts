// Social Manager S4 — Meta Ads API. Server-side permissions per action (the core re-checks them):
//  • propose / edit / submit / create (on Meta, always PAUSED): marketing.draft;
//  • approval: only in the Approval Center (source «ad_campaigns», marketing.approve) — there is no approve action here;
//  • activate, account settings, kill switch OFF: marketing.spend (owner only);
//  • pause, end, kill switch ON, run the guard now: marketing.killswitch or marketing.spend.
// Every successful change is written to audit_logs (audited); the token is never logged.
import { z } from "zod";
import { audited } from "@/lib/audit";
import { currentUser, forbidden, requireApiUser } from "@/lib/auth";
import { can, type Permission } from "@/lib/security/permissions";
import { assertTrustedOrigin } from "@/lib/security/origin";
import { AdsError, MODE_CHANGED_EL } from "@/lib/marketing/ads-core";
import { MONEY_PERMISSION, moneyFor } from "@/lib/marketing/money-visibility";
import { activateAd, adCampaignEvents, adsState, createAdOnMeta, editAdCampaign, endAd, pauseAd, proposeAdCampaign, runAdsCycle, saveAdAccount, setAdsKill, submitAdCampaign } from "@/lib/marketing/ads";

const id = z.number().int().positive();
const date = z.iso.date();
// The audience accepts countries, ages and languages only; any other key (custom / lookalike audiences, pixel…) is refused.
const proposal = {
  name: z.string().trim().min(3).max(120),
  objective: z.enum(["OUTCOME_TRAFFIC", "OUTCOME_AWARENESS", "OUTCOME_ENGAGEMENT"]),
  stayFrom: date, stayTo: date, runFrom: date, runUntil: date,
  audience: z.strictObject({ countries: z.array(z.string().regex(/^[A-Z]{2}$/)).min(1).max(25), ageMin: z.number().int().min(18).max(65), ageMax: z.number().int().min(18).max(65), languages: z.array(z.string().regex(/^[a-z]{2}$/)).max(6).default([]) }),
  roomTypes: z.array(z.string().trim().min(1).max(40)).min(1).max(20),
  dailyBudgetCents: z.number().int().positive().max(10_000_000), lifetimeBudgetCents: z.number().int().positive().max(10_000_000),
  measurement: z.literal("cid_clicks_bookings"),
  creative: z.strictObject({ assetId: id, headline: z.string().trim().min(3).max(80), primaryText: z.string().trim().min(10).max(500), cta: z.enum(["BOOK_TRAVEL", "LEARN_MORE"]), lang: z.string().regex(/^[a-z]{2}$/) }),
};
const input = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("propose"), ...proposal }),
  z.strictObject({ action: z.literal("edit"), id, ...proposal }),
  z.strictObject({ action: z.literal("submit"), id }),
  z.strictObject({ action: z.literal("create"), id }),
  z.strictObject({ action: z.literal("activate"), id }),
  z.strictObject({ action: z.literal("pause"), id, reason: z.string().trim().max(200).default("") }),
  z.strictObject({ action: z.literal("end"), id, reason: z.string().trim().max(200).default("") }),
  z.strictObject({ action: z.literal("kill"), on: z.boolean(), reason: z.string().trim().max(300).default("") }),
  z.strictObject({ action: z.literal("run") }),
  z.strictObject({
    action: z.literal("settings"),
    adAccountId: z.string().trim().regex(/^((act_)?\d{5,30})?$/).optional(), pageId: z.string().trim().regex(/^(\d{5,30})?$/).optional(),
    sandbox: z.boolean().optional(), token: z.string().trim().max(1000).optional(), clearToken: z.boolean().optional(), tokenExpiresAt: z.number().int().positive().nullable().optional(),
    dailyLimitCents: z.number().int().min(0).max(10_000_000).optional(), nearLimitPercent: z.number().int().min(50).max(100).optional(), confirmLive: z.string().max(40).optional(),
  }),
]);

const NEEDS: Record<string, Permission[]> = {
  propose: ["marketing.draft"], edit: ["marketing.draft"], submit: ["marketing.draft"], create: ["marketing.draft"],
  activate: ["marketing.spend"], settings: ["marketing.spend"],
  pause: ["marketing.killswitch", "marketing.spend"], end: ["marketing.killswitch", "marketing.spend"], run: ["marketing.killswitch", "marketing.spend"],
};

function fail(e: unknown) {
  if (e instanceof z.ZodError) return Response.json({ ok: false, error: "INVALID_INPUT", issues: e.issues.map((i) => i.path.join(".")) }, { status: 400 });
  if (e instanceof AdsError) {
    const status = e.code === "NOT_FOUND" ? 404 : e.code === "FORBIDDEN" ? 403 : /^(DAILY_ABOVE_LIFETIME|DAILY_BUDGET_INVALID)$/.test(e.code) ? 400 : /^(CONCURRENT_CHANGE|ALREADY_IN_PROGRESS|CID_TAKEN|BUSY|NOT_EDITABLE|NOT_DRAFT|NOT_APPROVED|NOT_ACTIVATABLE|NOT_PAUSABLE|PAUSE_FIRST|MODE_CHANGED|OBJECTIVE_LOCKED_ON_META)$/.test(e.code) ? 409 : 422;
    const modeChanged = e.code === "MODE_CHANGED" || e.problems.includes("MODE_CHANGED");
    return Response.json({ ok: false, error: e.code, problems: e.problems, ...(modeChanged ? { message: MODE_CHANGED_EL } : {}) }, { status });
  }
  const m = e instanceof Error ? e.message : "";
  if (/^(UNTRUSTED_ORIGIN|NON_CANONICAL_ORIGIN)$/.test(m)) return Response.json({ ok: false, error: m }, { status: 403 });
  console.error("marketing ads", e);
  return Response.json({ ok: false, error: "FAILED" }, { status: 500 });
}

export async function GET(request: Request) {
  const u = await requireApiUser("marketing.analytics");
  if (u instanceof Response) return u;
  try {
    const eventsFor = Number(new URL(request.url).searchParams.get("events"));
    // Review fix K1: spend / budgets / limits only for users with reports.financial (not the read-only role).
    const mayMoney = can(u.role, MONEY_PERMISSION, u.permissions);
    if (Number.isInteger(eventsFor) && eventsFor > 0) return Response.json({ ok: true, events: moneyFor(mayMoney, await adCampaignEvents(u.ownerId, eventsFor)) });
    return Response.json({ ok: true, ...moneyFor(mayMoney, await adsState(u.ownerId)) });
  } catch (e) { return fail(e); }
}

async function handlePOST(request: Request) {
  const u = await currentUser();
  if (!u) return Response.json({ ok: false, error: "UNAUTHENTICATED" }, { status: 401 });
  try {
    assertTrustedOrigin(request);
    const x = input.parse(await request.json());
    const may = (p: Permission) => can(u.role, p, u.permissions);
    const needs = x.action === "kill" ? (x.on ? ["marketing.killswitch", "marketing.spend"] : ["marketing.spend"]) as Permission[] : NEEDS[x.action];
    if (!needs.some(may)) return forbidden(u, needs[0], `marketing.ads.${x.action}`);
    // After the permission check (403 before 400). The database refuses it too (CHECK): answered here as a clear 400.
    if ((x.action === "propose" || x.action === "edit") && x.dailyBudgetCents > x.lifetimeBudgetCents) return Response.json({ ok: false, error: "DAILY_ABOVE_LIFETIME", problems: ["DAILY_ABOVE_LIFETIME"] }, { status: 400 });
    let result: unknown = null;
    switch (x.action) {
      case "propose": result = await proposeAdCampaign(u, { ...x, action: undefined }); break;
      case "edit": result = await editAdCampaign(u, x.id, { ...x, action: undefined, id: undefined }); break;
      case "submit": result = await submitAdCampaign(u, x.id); break;
      case "create": result = await createAdOnMeta(u, x.id); break;
      case "activate": result = await activateAd(u, x.id); break;
      case "pause": result = await pauseAd(u, x.id, x.reason); break;
      case "end": result = await endAd(u, x.id, x.reason); break;
      case "kill": result = await setAdsKill(u, x.on, x.reason); break;
      case "run": result = await runAdsCycle(u.ownerId); break;
      case "settings": await saveAdAccount(u, x); break;
    }
    return Response.json({ ok: true, ...moneyFor(may(MONEY_PERMISSION), { result, ...(await adsState(u.ownerId)) }) });
  } catch (e) {
    return fail(e);
  }
}

export const POST = audited("marketing_ads", handlePOST, { redact: (b) => ({ ...b, token: b.token ? "[secret]" : undefined }) });
