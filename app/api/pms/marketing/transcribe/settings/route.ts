// Social Manager — automatic subtitles: the owner's settings (provider, encrypted API key, on/off, monthly cap).
// Owner only: marketing.spend — switching on a paid service and setting its cap is spending (the same permission that
// activates Meta ads and changes budgets); marketing.approve is for approving content. The key is accepted here, stored
// encrypted, and never returned (the answer only says keyConfigured); audit_logs get «[secret]» in its place.
import { z } from "zod";
import { audited } from "@/lib/audit";
import { requireApiUser } from "@/lib/auth";
import { documentKey } from "@/lib/env";
import { assertTrustedOrigin } from "@/lib/security/origin";
import { marketingQuery } from "@/lib/marketing/pms-adapter";
import { loadTranscribeSettings, saveTranscribeSettings, TranscribeSettingsError } from "@/lib/marketing/transcribe";
import { PROVIDERS } from "@/lib/marketing/transcribe-provider";
import { marketingFail } from "../../_shared";

const input = z.strictObject({
  enabled: z.boolean().optional(),
  provider: z.enum(PROVIDERS).optional(),
  model: z.string().trim().max(60).optional(),
  endpointHost: z.string().trim().max(253).optional(),
  priceMicrosPerMin: z.number().int().min(0).max(1_000_000).optional(),
  apiKey: z.string().max(400).optional(),
  clearKey: z.boolean().optional(),
  capCents: z.number().int().min(0).max(1_000_000).optional(),
});

export async function GET() {
  const u = await requireApiUser("marketing.spend");
  if (u instanceof Response) return u;
  try { return Response.json({ ok: true, settings: await loadTranscribeSettings(marketingQuery, u.ownerId) }); } catch (e) { return marketingFail(e, "Transcription settings read failed"); }
}

async function handlePUT(request: Request) {
  const u = await requireApiUser("marketing.spend");
  if (u instanceof Response) return u;
  try {
    assertTrustedOrigin(request);
    const x = input.parse(await request.json());
    let secret = "";
    try { secret = documentKey(); } catch { secret = ""; }
    const settings = await saveTranscribeSettings(marketingQuery, u.ownerId, u.id, x, secret);
    return Response.json({ ok: true, settings });
  } catch (e) {
    if (e instanceof TranscribeSettingsError) return Response.json({ ok: false, error: e.code }, { status: 400 });
    return marketingFail(e, "Transcription settings save failed");
  }
}

export const PUT = audited("marketing_transcribe_settings", handlePUT, { redact: (b) => ({ ...b, apiKey: b.apiKey ? "[secret]" : undefined }) });
