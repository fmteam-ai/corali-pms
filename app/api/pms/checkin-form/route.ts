// The online check-in «Your preferences» fields (owner 30/12/2026): built-ins on/off and relabelled, the owner's own
// fields added / removed. Same permissions, origin check and audit as the arrival settings next to it.
import { z } from "zod";
import { audited } from "@/lib/audit";
import { requireApiUser } from "@/lib/auth";
import { loadCheckinPrefsConfig, saveCheckinPrefsConfig } from "@/lib/checkin-prefs-db";
import { db } from "@/lib/db";
import { assertTrustedOrigin } from "@/lib/security/origin";
import { validateCheckinPrefsConfig } from "../../../../scripts/checkin-prefs-core.mjs";

const input = z.object({ config: z.record(z.string(), z.unknown()) });

export async function GET() {
  const u = await requireApiUser("integrations.read");
  if (u instanceof Response) return u;
  return Response.json({ ok: true, config: await loadCheckinPrefsConfig(db(), u.ownerId) });
}

async function handlePUT(request: Request) {
  const u = await requireApiUser("integrations.write");
  if (u instanceof Response) return u;
  try {
    assertTrustedOrigin(request);
    const checked = validateCheckinPrefsConfig(input.parse(await request.json()).config);
    if (!checked.ok) return Response.json({ ok: false, error: "INVALID_CONFIG", errors: checked.errors }, { status: 400 });
    await saveCheckinPrefsConfig(db(), u.ownerId, checked.config, u.id);
    return Response.json({ ok: true, config: checked.config });
  } catch (e) {
    return Response.json({ ok: false, error: e instanceof z.ZodError ? "INVALID_INPUT" : "SAVE_FAILED" }, { status: 400 });
  }
}

export const PUT = audited("checkin_form_settings", handlePUT, { snapshot: (ownerId) => loadCheckinPrefsConfig(db(), ownerId) });
