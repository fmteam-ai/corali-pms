// Commercial 2027 §7 — AI Gateway: the owner sets (or removes) the monthly AI spending cap. Owner only, audited.
import { z } from "zod";
import { audited } from "@/lib/audit";
import { requireApiUser } from "@/lib/auth";
import { saveAiBudget } from "@/lib/ai-gateway";
import { assertTrustedOrigin } from "@/lib/security/origin";

const input = z.object({ capCents: z.number().int().min(0).max(10_000_000).nullable(), warnPercent: z.number().int().min(1).max(100) });

async function handlePOST(request: Request) {
  const u = await requireApiUser("dashboard.read");
  if (u instanceof Response) return u;
  if (u.role !== "owner") return Response.json({ ok: false, error: "OWNER_ONLY" }, { status: 403 });
  try {
    assertTrustedOrigin(request);
    const x = input.parse(await request.json());
    await saveAiBudget(u.ownerId, x.capCents, x.warnPercent, u.id);
    return Response.json({ ok: true });
  } catch (e) {
    return Response.json({ ok: false, error: e instanceof z.ZodError ? "INVALID_INPUT" : e instanceof Error ? e.message : "FAILED" }, { status: 400 });
  }
}

export const POST = audited("ai_budget", handlePOST);
