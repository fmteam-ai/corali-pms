// Video & Reels — editor API. Every action needs a signed-in staff user with marketing.draft (drafting: recipes,
// preview renders, AI help, automatic subtitles, submission for approval); approving is the OWNER's (marketing.approve)
// and happens only in the Approval Center / Content Studio «decide», on the exact content hash incl. the video
// fingerprint. Owner-scoped, trusted origin, audited. Nothing here posts anything.
import { z } from "zod";
import { audited } from "@/lib/audit";
import { currentUser, forbidden, requireApiUser } from "@/lib/auth";
import { TOPICS } from "@/lib/marketing/content-core";
import { connectedAccounts } from "@/lib/marketing/studio";
import { marketingAi, studioDeps } from "@/lib/marketing/studio-app";
import { aiCaptions, aiOverlays, autoSubtitles, getRecipe, requestRender, saveRecipe, submitVideo, videoState, VideoError, StudioError } from "@/lib/marketing/video";
import { toSrt } from "@/lib/marketing/video-subtitles";
import { mediaRoot, videoQ } from "@/lib/marketing/video-app";
import { can } from "@/lib/security/permissions";
import { assertTrustedOrigin } from "@/lib/security/origin";
import { dateStr, timeStr, whenFrom } from "../_studio";

const id = z.number().int().positive();
const input = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("save_recipe"), id: id.nullable().default(null), title: z.string().max(200).default(""), contentItemId: id.nullable().default(null), recipe: z.record(z.string(), z.unknown()) }),
  z.strictObject({ action: z.literal("preview"), id }),
  z.strictObject({ action: z.literal("submit"), id }),
  z.strictObject({
    action: z.literal("ai_captions"), id, description: z.string().max(1500).default(""), languages: z.array(z.enum(["el", "en"])).min(1).max(2).default(["el", "en"]),
    topic: z.enum(TOPICS).default("general"), market: z.string().regex(/^[A-Z]{2,4}$/).default("INTL"), date: dateStr.nullable().default(null), time: timeStr.nullable().default(null), mode: z.enum(["ai", "fallback"]).default("ai"),
  }),
  z.strictObject({ action: z.literal("ai_overlays"), id, description: z.string().max(1500).default("") }),
  z.strictObject({ action: z.literal("transcribe"), id, language: z.enum(["el", "en", "auto"]).default("auto") }),
  z.strictObject({ action: z.literal("srt"), id }),
]);

function fail(e: unknown) {
  if (e instanceof z.ZodError) return Response.json({ ok: false, error: "INVALID_INPUT", issues: e.issues.map((i) => i.path.join(".")) }, { status: 400 });
  if (e instanceof VideoError || e instanceof StudioError) {
    const status = e.code === "NOT_FOUND" || e.code === "ITEM_NOT_FOUND" ? 404 : /^(INVALID_RECIPE|INVALID_SOURCE|INVALID_INPUT|ITEM_FORMAT_MISMATCH|NO_CONTENT_ITEM)$/.test(e.code) ? 400 : 409;
    return Response.json({ ok: false, error: e.code, problems: e.details }, { status });
  }
  if (e instanceof Error && /^(UNTRUSTED_ORIGIN|NON_CANONICAL_ORIGIN)$/.test(e.message)) return Response.json({ ok: false, error: "FORBIDDEN" }, { status: 403 });
  console.error("marketing video", e);
  return Response.json({ ok: false, error: "FAILED" }, { status: 500 });
}

export async function GET() {
  const u = await requireApiUser("marketing.draft");
  if (u instanceof Response) return u;
  try { return Response.json({ ok: true, ...(await videoState(videoQ, u.ownerId)) }, { headers: { "Cache-Control": "no-store" } }); } catch (e) { return fail(e); }
}

async function handlePOST(request: Request) {
  const u = await currentUser();
  if (!u) return Response.json({ ok: false, error: "UNAUTHENTICATED" }, { status: 401 });
  try {
    assertTrustedOrigin(request);
    const x = input.parse(await request.json());
    // Every editor action is drafting; approval is never possible here (marketing.approve, Approval Center).
    if (!can(u.role, "marketing.draft", u.permissions)) return forbidden(u, "marketing.draft", `marketing.video.${x.action}`);
    let extra: Record<string, unknown> = {};
    if (x.action === "save_recipe") extra = { recipe: await saveRecipe(videoQ, u.ownerId, u.id, { id: x.id, title: x.title, contentItemId: x.contentItemId, recipe: x.recipe }) };
    else if (x.action === "preview") extra = { job: await requestRender(videoQ, u.ownerId, u.id, x.id, "preview") };
    else if (x.action === "submit") extra = await submitVideo(videoQ, u.ownerId, u.id, x.id, await studioDeps(u.ownerId));
    else if (x.action === "ai_captions") {
      // The new caption items go out as «captionItems»: «items» is the editor's state (content items to link) and would
      // overwrite them (route contract audit).
      const made = await aiCaptions(videoQ, u.ownerId, u.id, x.id, {
        description: x.description, languages: x.languages, topic: x.topic, market: x.market, accounts: await connectedAccounts(videoQ, u.ownerId), scheduledAt: whenFrom(x.date, x.time), mode: x.mode,
      }, await studioDeps(u.ownerId, { withAi: x.mode === "ai" }));
      extra = { ids: made.ids, captionItems: made.items };
    } else if (x.action === "ai_overlays") extra = { overlays: await aiOverlays(videoQ, u.ownerId, x.id, x.description, await marketingAi(u.ownerId)) };
    else if (x.action === "transcribe") extra = { subtitles: await autoSubtitles(videoQ, u.ownerId, x.id, x.language, { mediaRoot: mediaRoot() }) };
    else if (x.action === "srt") {
      const r = await getRecipe(videoQ, u.ownerId, x.id);
      if (!r) throw new VideoError("NOT_FOUND");
      extra = { srt: await toSrt(r.recipe.subtitles.segments) };
    }
    return Response.json({ ok: true, ...extra, ...(await videoState(videoQ, u.ownerId)) });
  } catch (e) {
    return fail(e);
  }
}

export const POST = audited("marketing_video", handlePOST);
