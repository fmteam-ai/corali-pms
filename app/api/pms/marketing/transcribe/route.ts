// Social Manager — automatic subtitles API (speech-to-text for a video asset).
//  • GET  ?assetId=&language=  → the estimated cost before running (ffmpeg reads the duration locally; nothing is sent);
//  • POST { assetId, language } → runs transcribeAsset and returns the segments for the subtitle editor.
// Both need marketing.draft (whoever prepares content); the paid service itself is switched on, keyed and capped only
// by the owner (marketing.spend, /api/pms/marketing/transcribe/settings). POST follows the marketing CSRF convention
// (assertTrustedOrigin) and a run that went through is written to audit_logs (audited; the body holds no secret).
import { z } from "zod";
import { audited } from "@/lib/audit";
import { requireApiUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { documentKey } from "@/lib/env";
import { can } from "@/lib/security/permissions";
import { assertTrustedOrigin } from "@/lib/security/origin";
import { MONEY_PERMISSION, moneyFor } from "@/lib/marketing/money-visibility";
import { marketingQuery } from "@/lib/marketing/pms-adapter";
import { estimateTranscription, transcribeAsset } from "@/lib/marketing/transcribe";
import { poolTx } from "../../../../../scripts/ai-gateway-core.mjs";
import { marketingFail } from "../_shared";

const language = z.enum(["el", "en", "auto"]).default("auto");
const input = z.strictObject({ assetId: z.number().int().positive(), language });
const secret = () => { try { return documentKey(); } catch { return ""; } };

export async function GET(request: Request) {
  const u = await requireApiUser("marketing.draft");
  if (u instanceof Response) return u;
  try {
    const url = new URL(request.url);
    const x = z.object({ assetId: z.coerce.number().int().positive(), language }).parse({ assetId: url.searchParams.get("assetId"), language: url.searchParams.get("language") ?? undefined });
    // K1: amounts only with reports.financial (others see the duration, not the cost).
    return Response.json({ ok: true, estimate: moneyFor(can(u.role, MONEY_PERMISSION, u.permissions), await estimateTranscription(marketingQuery, u.ownerId, x.assetId, { language: x.language }, { secret: secret() })) });
  } catch (e) {
    return marketingFail(e, "Transcription estimate failed");
  }
}

async function handlePOST(request: Request) {
  const u = await requireApiUser("marketing.draft");
  if (u instanceof Response) return u;
  try {
    assertTrustedOrigin(request);
    const x = input.parse(await request.json());
    const r = await transcribeAsset(marketingQuery, u.ownerId, x.assetId, { language: x.language }, { secret: secret(), tx: poolTx(db()) });
    if (r.status === "ok") return Response.json({ ok: true, ...moneyFor(can(u.role, MONEY_PERMISSION, u.permissions), r) });
    return Response.json({ ok: false, status: r.status, error: r.reason }, { status: r.status === "disabled" ? 409 : 422 });
  } catch (e) {
    return marketingFail(e, "Transcription failed");
  }
}

export const POST = audited("marketing_transcribe", handlePOST);
