import { z } from "zod";
import { audited } from "@/lib/audit";
import { requireApiUser } from "@/lib/auth";
import { withTransaction } from "@/lib/db";
import { assertTrustedOrigin } from "@/lib/security/origin";
import { saveLegacyCommission } from "@/lib/economics-ledger-core";

const input = z.object({ rows: z.array(z.object({ channel: z.string().trim().min(1).max(40).regex(/^[a-z0-9._-]+$/), commissionPercent: z.number().min(0).max(60), paymentFeePercent: z.number().min(0).max(20) })).max(30) });

async function handlePUT(request: Request) {
  const u = await requireApiUser("pricing.write");
  if (u instanceof Response) return u;
  try {
    assertTrustedOrigin(request);
    const x = input.parse(await request.json());
    // Directive 2027 §3: every change is also a dated version from today, so past results never move.
    await withTransaction(async (c) => {
      const q = (sql: string, p: unknown[]) => c.query(sql, p) as Promise<{ rows: Record<string, unknown>[] }>;
      for (const r of x.rows) await saveLegacyCommission(q, u.ownerId, r, u.id);
    });
    return Response.json({ ok: true });
  } catch (e) {
    return Response.json({ ok: false, error: e instanceof z.ZodError ? "INVALID_INPUT" : "SAVE_FAILED" }, { status: 400 });
  }
}

export const PUT = audited("channel_commissions", handlePUT);
