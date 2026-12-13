// Social Manager S5 — Content calendar API (Europe/Athens, DST-safe): the week / month with its items and the
// suggestions seeded from the S3 opportunities; «create drafts» from suggestions (marketing.draft); batch approval of
// the week / month by per-item hash through the Approval Center (marketing.approve — an item changed since it was
// shown is refused alone); kill switches per channel / campaign (engage: marketing.killswitch, release: owner only).
import { z } from "zod";
import { audited } from "@/lib/audit";
import { currentUser, forbidden, requireApiUser } from "@/lib/auth";
import { decideFromCenter } from "@/lib/approval-center";
import { calendarData } from "@/lib/marketing/calendar-app";
import { KILL_CHANNELS, connectedAccounts, createItems, decideBatch, engageKillSwitch, refuseVideoFormats, releaseKillSwitch } from "@/lib/marketing/studio";
import { studioDeps, studioQ } from "@/lib/marketing/studio-app";
import { pauseAdsAfterKill } from "@/lib/marketing/ads";
import { can } from "@/lib/security/permissions";
import { assertTrustedOrigin } from "@/lib/security/origin";
import { hotelToday } from "@/lib/tape-chart";
import { dateStr, studioFail } from "../_studio";

const view = z.enum(["week", "month"]);
const input = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("seed"), view, date: dateStr, keys: z.array(z.string().max(120)).min(1).max(60), mode: z.enum(["ai", "fallback"]).default("fallback") }),
  z.strictObject({ action: z.literal("approve_batch"), items: z.array(z.strictObject({ id: z.number().int().positive(), hash: z.string().regex(/^[0-9a-f]{64}$/) })).min(1).max(200), viewedAt: z.number().int(), batchKey: z.string().regex(/^[A-Za-z0-9_-]{16,60}$/) }),
  z.strictObject({ action: z.literal("kill"), scope: z.enum(["channel", "campaign"]), key: z.string().trim().min(1).max(100), reason: z.string().max(300).default("") }),
  z.strictObject({ action: z.literal("release"), scope: z.enum(["channel", "campaign"]), key: z.string().trim().min(1).max(100) }),
]);

export async function GET(request: Request) {
  const u = await requireApiUser("marketing.draft");
  if (u instanceof Response) return u;
  try {
    const p = new URL(request.url).searchParams;
    const v = p.get("view") === "month" ? "month" : "week";
    const date = dateStr.safeParse(p.get("date")).success ? String(p.get("date")) : hotelToday();
    return Response.json({ ok: true, ...(await calendarData(u.ownerId, v, date)) }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) { return studioFail(e, "calendar"); }
}

async function handlePOST(request: Request) {
  const u = await currentUser();
  if (!u) return Response.json({ ok: false, error: "UNAUTHENTICATED" }, { status: 401 });
  try {
    assertTrustedOrigin(request);
    const x = input.parse(await request.json());
    let extra: Record<string, unknown> = {};
    if (x.action === "seed") {
      if (!can(u.role, "marketing.draft", u.permissions)) return forbidden(u, "marketing.draft", "marketing.calendar.seed");
      const data = await calendarData(u.ownerId, x.view, x.date);
      const chosen = data.suggestions.filter((s) => x.keys.includes(s.key));
      refuseVideoFormats(chosen.map((s) => s.format)); // review fix S2 (calendarData already leaves them out)
      const deps = await studioDeps(u.ownerId, { withAi: x.mode === "ai" });
      const accounts = await connectedAccounts(studioQ, u.ownerId);
      const ids: number[] = [];
      for (const s of chosen) ids.push(...await createItems(studioQ, u.ownerId, { formats: [s.format], languages: [s.language], market: s.market, topic: s.topic, staffBrief: "", assetId: null, scheduledAt: s.scheduledAt, campaignKey: s.campaignKey, opportunityId: s.opportunityId, suggestionKey: s.key, accounts, mode: x.mode }, u.id, deps));
      extra = { ids };
    } else if (x.action === "approve_batch") {
      if (!can(u.role, "marketing.approve", u.permissions)) return forbidden(u, "marketing.approve", "marketing.calendar.approve_batch");
      extra = { results: await decideBatch((d) => decideFromCenter(u, { source: "marketing_content", itemId: d.itemId, approve: true, reason: "", hash: d.hash, viewedAt: x.viewedAt, idempotencyKey: d.idempotencyKey }), x.items, x.batchKey) };
    } else if (x.action === "kill") {
      if (!can(u.role, "marketing.killswitch", u.permissions)) return forbidden(u, "marketing.killswitch", "marketing.killswitch.engage");
      if (x.scope === "channel" && !(KILL_CHANNELS as readonly string[]).includes(x.key)) return Response.json({ ok: false, error: "INVALID_SCOPE" }, { status: 400 });
      extra = await engageKillSwitch(studioQ, u.ownerId, x.scope, x.key, x.reason, u.id);
      // S7: one source of truth — 'all' / 'ads' / a campaign also pause the matching Meta ads now (the guard re-checks).
      if (x.scope === "campaign" || x.key === "all" || x.key === "ads") extra = { ...extra, ads: await pauseAdsAfterKill(u.ownerId, x.scope, x.key).catch(() => ({ paused: [], error: "ADS_PAUSE_DEFERRED_TO_GUARD" })) };
    } else {
      await releaseKillSwitch(studioQ, u.ownerId, x.scope, x.key, { id: u.id, isOwner: can(u.role, "marketing.approve", u.permissions) });
    }
    return Response.json({ ok: true, ...extra });
  } catch (e) {
    return studioFail(e, "calendar");
  }
}

export const POST = audited("marketing_calendar", handlePOST);
