// Directive 2027 §7 Γ+ (1) — staff decide whether two guest identity keys are the same guest. Trusted origin, audited.
import { z } from "zod";
import { audited } from "@/lib/audit";
import { requireApiUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { decideIdentity } from "@/lib/guest-identity-core";
import { assertTrustedOrigin } from "@/lib/security/origin";

const input = z.object({ a: z.string().max(260), b: z.string().max(260), same: z.boolean() });

async function handlePOST(request: Request) {
  const u = await requireApiUser("reservations.write");
  if (u instanceof Response) return u;
  try {
    assertTrustedOrigin(request);
    const x = input.parse(await request.json());
    await decideIdentity((sql, p) => db().query(sql, p) as Promise<{ rows: Record<string, unknown>[] }>, u.ownerId, x.a, x.b, x.same, u.id);
    return Response.json({ ok: true });
  } catch (e) {
    const known = e instanceof Error && /^(INVALID_KEY|NOT_FOUND|UNTRUSTED_ORIGIN|NON_CANONICAL_ORIGIN)$/.test(e.message) ? e.message : null;
    if (!known && !(e instanceof z.ZodError)) console.error("identity decision failed", e);
    return Response.json({ ok: false, error: e instanceof z.ZodError ? "INVALID_INPUT" : known ?? "FAILED" }, { status: 400 });
  }
}

export const POST = audited("guest_identity", handlePOST);
