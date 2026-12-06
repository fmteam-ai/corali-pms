// Directive 2027 §3 — Booking Economics parameters and snapshots: a dated commission version, a dated direct-cost
// version, the OTA's own monthly commission invoice, or locking a finished month as an immutable snapshot.
// Owner / admin with reports.financial, trusted origin, audited. Nothing here touches bookings, folios or documents.
import { z } from "zod";
import { audited } from "@/lib/audit";
import { requireApiUser } from "@/lib/auth";
import { withTransaction } from "@/lib/db";
import { addCommissionVersion, addCostVersion, lockSnapshot, setOtaInvoice } from "@/lib/economics-ledger-core";
import { assertTrustedOrigin } from "@/lib/security/origin";

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
const channel = z.string().trim().toLowerCase().regex(/^[a-z0-9._-]{1,40}$/);
const reason = z.string().max(300).optional();
const input = z.discriminatedUnion("action", [
  z.object({ action: z.literal("commission"), channel, commissionPercent: z.number().min(0).max(60), paymentFeePercent: z.number().min(0).max(20), validFrom: date, reason }),
  z.object({ action: z.literal("cost"), kind: z.enum(["per_stay", "per_night"]), amountCents: z.number().int().min(0).max(1_000_000), validFrom: date, reason }),
  z.object({ action: z.literal("ota_invoice"), channel, month, invoicedCents: z.number().int().min(0).max(100_000_000), reference: z.string().max(120) }),
  z.object({ action: z.literal("lock"), month }),
]);
const KNOWN = /^(INVALID_[A-Z_]+|REASON_REQUIRED|PERIOD_LOCKED|VERSION_EXISTS|FUTURE_MONTH|MONTH_NOT_ENDED|UNTRUSTED_ORIGIN|NON_CANONICAL_ORIGIN)$/;

async function handlePOST(request: Request) {
  const u = await requireApiUser("reports.financial");
  if (u instanceof Response) return u;
  if (u.role !== "owner" && u.role !== "admin") return Response.json({ ok: false, error: "OWNER_ONLY" }, { status: 403 });
  try {
    assertTrustedOrigin(request);
    const x = input.parse(await request.json());
    // One transaction per save: the per-owner economics lock (review §8-7) holds until it commits.
    const snapshot = await withTransaction(async (c) => {
      const q = (sql: string, p: unknown[]) => c.query(sql, p) as Promise<{ rows: Record<string, unknown>[] }>;
      if (x.action === "commission") await addCommissionVersion(q, u.ownerId, x, u.id);
      else if (x.action === "cost") await addCostVersion(q, u.ownerId, x, u.id);
      else if (x.action === "ota_invoice") await setOtaInvoice(q, u.ownerId, x, u.id);
      else return lockSnapshot(q, u.ownerId, x.month, u.id);
      return null;
    });
    return Response.json(snapshot ? { ok: true, snapshot } : { ok: true });
  } catch (e) {
    const known = e instanceof Error && KNOWN.test(e.message) ? e.message : null;
    if (!known && !(e instanceof z.ZodError)) console.error("economics save failed", e);
    return Response.json({ ok: false, error: e instanceof z.ZodError ? "INVALID_INPUT" : known ?? "FAILED" }, { status: 400 });
  }
}

export const POST = audited("economics", handlePOST);
