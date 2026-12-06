// Directive 2027 §4 — Approval Center: approve / reject from one place (PMS and phone). Signed-in staff, trusted
// origin, audited; the source's permission, exact-content hash, expiry, idempotency and one-decision-per-item rules
// are enforced in lib/approval-center-core.ts (decide).
import { z } from "zod";
import { audited } from "@/lib/audit";
import { requireApiUser } from "@/lib/auth";
import { decideFromCenter, releaseFromCenter } from "@/lib/approval-center";
import { assertTrustedOrigin } from "@/lib/security/origin";

const input = z.object({
  source: z.string().regex(/^[a-z_]{3,40}$/), itemId: z.number().int().positive(), approve: z.boolean(),
  reason: z.string().trim().max(300).default(""), hash: z.string().regex(/^[0-9a-f]{64}$/), viewedAt: z.number().int().positive(),
  idempotencyKey: z.string().regex(/^[A-Za-z0-9_-]{16,80}$/),
});

async function handlePOST(request: Request) {
  const u = await requireApiUser("dashboard.read");
  if (u instanceof Response) return u;
  try {
    assertTrustedOrigin(request);
    const body = await request.json();
    if (body?.action === "release") {
      // An owner/admin releases a decision stuck in «executing» (review §8-6).
      if (u.role !== "owner" && u.role !== "admin") return Response.json({ ok: false, error: "FORBIDDEN" }, { status: 403 });
      const id = z.number().int().positive().parse(body.decisionId);
      const r = await releaseFromCenter(u, id);
      return Response.json(r, { status: r.ok ? 200 : r.code === "FORBIDDEN" ? 403 : 409 });
    }
    const x = input.parse(body);
    const r = await decideFromCenter(u, x);
    const status = r.outcome === "approved" || r.outcome === "rejected" ? 200 : r.code === "FORBIDDEN" ? 403 : r.outcome === "failed" ? 500 : 409;
    return Response.json({ ok: status === 200, ...r }, { status });
  } catch (e) {
    if (e instanceof z.ZodError) return Response.json({ ok: false, error: "INVALID_INPUT" }, { status: 400 });
    const m = e instanceof Error ? e.message : "";
    if (/^(UNTRUSTED_ORIGIN|NON_CANONICAL_ORIGIN)$/.test(m)) return Response.json({ ok: false, error: m }, { status: 403 });
    console.error("Approval decision failed", e);
    return Response.json({ ok: false, error: "FAILED" }, { status: 500 });
  }
}

export const POST = audited("approval_center", handlePOST);
