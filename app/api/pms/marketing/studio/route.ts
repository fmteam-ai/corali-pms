// Social Manager S5 — AI Content Studio API. Drafting needs marketing.draft; the brand profile (the hotel's official
// facts) and every approval are the owner's (marketing.approve, checked again by the Approval Center procedure on the
// exact content hash). Every request is owner-scoped and audited. Nothing here posts anything: an approved Graph item
// becomes a scheduled post that the publisher sends behind its own guards; TikTok is a manual package.
import { z } from "zod";
import { audited } from "@/lib/audit";
import { currentUser, forbidden, requireApiUser } from "@/lib/auth";
import { decideFromCenter } from "@/lib/approval-center";
import { listAssets } from "@/lib/marketing/assets";
import { FORMATS, LANGS, TOPICS } from "@/lib/marketing/content-core";
import { cancelItem, connectedAccounts, createItems, editItem, getItem, markManualPublished, recheckItem, refuseVideoFormats, saveBrand, studioState, submitItem, StudioError } from "@/lib/marketing/studio";
import { linkFacts, studioDeps, studioQ } from "@/lib/marketing/studio-app";
import { can } from "@/lib/security/permissions";
import { assertTrustedOrigin } from "@/lib/security/origin";
import { dateStr, studioFail, timeStr, whenFrom } from "../_studio";

const id = z.number().int().positive();
const input = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("save_brand"), profile: z.record(z.string(), z.unknown()) }),
  z.strictObject({
    action: z.literal("generate"), formats: z.array(z.enum(FORMATS)).min(1).max(7), languages: z.array(z.enum(LANGS)).min(1).max(6),
    market: z.string().regex(/^[A-Z]{2,4}$/), topic: z.enum(TOPICS), staffBrief: z.string().max(1500).default(""), guestQuotes: z.array(z.string().max(400)).max(5).default([]),
    linkUrl: z.string().max(1000).default(""), assetId: id.nullable().default(null), date: dateStr.nullable().default(null), time: timeStr.nullable().default(null),
    campaignKey: z.string().regex(/^[A-Za-z0-9_-]{0,100}$/).default(""), opportunityId: z.string().max(40).nullable().default(null), mode: z.enum(["ai", "fallback"]).default("ai"),
  }),
  z.strictObject({
    action: z.literal("edit"), id, caption: z.string().max(2200).optional(), hashtags: z.array(z.string().max(60)).max(30).optional(), cta: z.string().max(200).optional(),
    assetId: id.nullable().optional(), date: dateStr.nullable().optional(), time: timeStr.nullable().optional(), linkUrl: z.string().max(1000).optional(),
    topic: z.enum(TOPICS).optional(), accountKey: z.string().max(120).optional(), regenerate: z.enum(["ai", "fallback"]).optional(),
  }),
  z.strictObject({ action: z.enum(["recheck", "submit", "cancel"]), id }),
  z.strictObject({ action: z.literal("decide"), id, approve: z.boolean(), reason: z.string().max(300).default(""), hash: z.string().regex(/^[0-9a-f]{64}$/), viewedAt: z.number().int(), idempotencyKey: z.string().min(16).max(80) }),
  z.strictObject({ action: z.literal("tiktok_published"), id, url: z.string().max(500) }),
]);

const state = async (ownerId: string) => {
  const [s, assets] = await Promise.all([studioState(studioQ, ownerId), listAssets(studioQ, ownerId)]);
  // Same list as the page's first render (app/pms/marketing/studio/page.tsx): music tracks are not post media.
  return { ...s, assets: assets.filter((a) => a.usable && a.kind !== "audio").map((a) => ({ id: a.id, title: a.title, kind: a.kind, previewUrl: a.previewUrl })), viewedAt: Date.now() };
};

export async function GET() {
  const u = await requireApiUser("marketing.draft");
  if (u instanceof Response) return u;
  try { return Response.json({ ok: true, ...(await state(u.ownerId)) }, { headers: { "Cache-Control": "no-store" } }); } catch (e) { return studioFail(e, "studio state"); }
}

async function handlePOST(request: Request) {
  const u = await currentUser();
  if (!u) return Response.json({ ok: false, error: "UNAUTHENTICATED" }, { status: 401 });
  try {
    assertTrustedOrigin(request);
    const x = input.parse(await request.json());
    const may = (p: "marketing.draft" | "marketing.approve") => can(u.role, p, u.permissions);
    let extra: Record<string, unknown> = {};
    if (x.action === "save_brand" || x.action === "decide") {
      if (!may("marketing.approve")) return forbidden(u, "marketing.approve", `marketing.studio.${x.action}`);
    } else if (!may("marketing.draft")) return forbidden(u, "marketing.draft", `marketing.studio.${x.action}`);
    if (x.action === "save_brand") extra = { brand: await saveBrand(studioQ, u.ownerId, x.profile, u.id) };
    else if (x.action === "generate") {
      refuseVideoFormats(x.formats); // review fix S2: no video upload yet
      const link = x.linkUrl ? await linkFacts(u.ownerId, x.linkUrl) : null;
      if (x.linkUrl && !link?.ok) throw new StudioError("LINK_NOT_USABLE");
      const ids = await createItems(studioQ, u.ownerId, {
        formats: x.formats, languages: x.languages, market: x.market, topic: x.topic, staffBrief: x.staffBrief, guestQuotes: x.guestQuotes, link, assetId: x.assetId,
        scheduledAt: whenFrom(x.date, x.time), campaignKey: x.campaignKey, opportunityId: x.opportunityId, accounts: await connectedAccounts(studioQ, u.ownerId), mode: x.mode,
      }, u.id, await studioDeps(u.ownerId, { withAi: x.mode === "ai" }));
      extra = { ids };
    } else if (x.action === "edit") {
      const link = x.linkUrl === undefined ? undefined : x.linkUrl ? await linkFacts(u.ownerId, x.linkUrl) : null;
      if (x.linkUrl && !link?.ok) throw new StudioError("LINK_NOT_USABLE");
      await editItem(studioQ, u.ownerId, x.id, {
        caption: x.caption, hashtags: x.hashtags, cta: x.cta, assetId: x.assetId, topic: x.topic, accountKey: x.accountKey, regenerate: x.regenerate, link,
        scheduledAt: x.date === undefined ? undefined : whenFrom(x.date, x.time),
      }, u.id, await studioDeps(u.ownerId, { withAi: x.regenerate === "ai" }));
    } else if (x.action === "recheck") await recheckItem(studioQ, u.ownerId, x.id);
    else if (x.action === "submit") {
      const it = await getItem(studioQ, u.ownerId, x.id);
      if (it) refuseVideoFormats([it.format]); // review fix S2: a video item can never pass its checks yet
      await submitItem(studioQ, u.ownerId, x.id);
    }
    else if (x.action === "cancel") await cancelItem(studioQ, u.ownerId, x.id);
    else if (x.action === "tiktok_published") await markManualPublished(studioQ, u.ownerId, x.id, x.url, u.id);
    else if (x.action === "decide") {
      const r = await decideFromCenter(u, { source: "marketing_content", itemId: x.id, approve: x.approve, reason: x.reason, hash: x.hash, viewedAt: x.viewedAt, idempotencyKey: x.idempotencyKey });
      extra = { decision: r };
    }
    return Response.json({ ok: true, ...extra, ...(await state(u.ownerId)) });
  } catch (e) {
    return studioFail(e, "studio");
  }
}

export const POST = audited("marketing_content", handlePOST);
