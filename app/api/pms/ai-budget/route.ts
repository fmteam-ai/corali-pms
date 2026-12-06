// Commercial 2027 §7 / Directive §5 — AI Gateway: the owner sets (or removes) the monthly AI cap, the € rate shown next
// to USD, a per-feature cap, or records Anthropic's invoice for a month. Owner only, trusted origin, audited.
import { z } from "zod";
import { audited } from "@/lib/audit";
import { requireApiUser } from "@/lib/auth";
import { saveAiBudget, saveAiFeatureBudget, saveAiInvoice } from "@/lib/ai-gateway";
import { assertTrustedOrigin } from "@/lib/security/origin";

const cents = z.number().int().min(0).max(10_000_000);
const input = z.discriminatedUnion("action", [
  z.object({ action: z.literal("budget"), capCents: cents.nullable(), warnPercent: z.number().int().min(1).max(100), eurPerUsd: z.number().min(0.1).max(10).nullable().optional() }),
  z.object({ action: z.literal("feature"), feature: z.string().regex(/^[a-z][a-z0-9_]{1,59}$/), capCents: cents.nullable() }),
  z.object({ action: z.literal("invoice"), month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/), invoicedCents: z.number().int().min(0).max(100_000_000) }),
]);

async function handlePOST(request: Request) {
  const u = await requireApiUser("dashboard.read");
  if (u instanceof Response) return u;
  if (u.role !== "owner") return Response.json({ ok: false, error: "OWNER_ONLY" }, { status: 403 });
  try {
    assertTrustedOrigin(request);
    const raw = await request.json();
    const x = input.parse(raw && typeof raw === "object" && !("action" in raw) ? { ...raw, action: "budget" } : raw);
    if (x.action === "budget") await saveAiBudget(u.ownerId, x.capCents, x.warnPercent, u.id, x.eurPerUsd);
    else if (x.action === "feature") await saveAiFeatureBudget(u.ownerId, x.feature, x.capCents, u.id);
    else await saveAiInvoice(u.ownerId, Date.parse(`${x.month}-01T00:00:00Z`), x.invoicedCents, u.id);
    return Response.json({ ok: true });
  } catch (e) {
    // Only our own validation codes go back to the browser; anything else (e.g. database text) is logged, not shown.
    const known = e instanceof Error && /^(INVALID_[A-Z_]+|FUTURE_MONTH|UNTRUSTED_ORIGIN|NON_CANONICAL_ORIGIN)$/.test(e.message) ? e.message : null;
    if (!known && !(e instanceof z.ZodError)) console.error("AI budget save failed", e);
    return Response.json({ ok: false, error: e instanceof z.ZodError ? "INVALID_INPUT" : known ?? "FAILED" }, { status: 400 });
  }
}

export const POST = audited("ai_budget", handlePOST);
