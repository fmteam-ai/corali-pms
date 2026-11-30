import { z } from "zod";
import { audited } from "@/lib/audit";
import { requireApiUser } from "@/lib/auth";
import { withTransaction } from "@/lib/db";
import { getNotice, resolveNotice } from "@/lib/maintenance-db";
import { mayOverrideSecondPerson, overrideReason } from "@/lib/maintenance";
import { assertTrustedOrigin } from "@/lib/security/origin";

const input = z.object({
  resolutionNotes: z.string().trim().min(5).max(4000),
  laborHours: z.number().min(0).max(999).nullable().default(null),
  costCents: z.number().int().min(0).max(100_000_000).nullable().default(null),
  vendorReference: z.string().trim().max(200).nullable().default(null),
  postRepairState: z.enum(["clean", "dirty"]),
  // v206: owner / admin signs off a defect they reported themselves — reason required, recorded.
  adminOverride: z.boolean().optional(),
  overrideReason: z.string().max(1000).optional(),
});
const errorStatus: Record<string, number> = { NOT_FOUND: 404, ALREADY_RESOLVED: 409, SECOND_REVIEW_REQUIRED: 409, OVERRIDE_NOT_ALLOWED: 403, OVERRIDE_REASON_REQUIRED: 400 };

async function id(params: Promise<{ id: string }>) {
  const value = Number((await params).id);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

export async function GET(_: Request, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireApiUser("housekeeping.read");
  if (u instanceof Response) return u;
  const noticeId = await id(params);
  const notice = noticeId ? await getNotice(u.ownerId, noticeId) : null;
  return notice ? Response.json({ ok: true, notice }) : Response.json({ ok: false, error: "NOT_FOUND" }, { status: 404 });
}

async function handlePATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireApiUser("maintenance.resolve");
  if (u instanceof Response) return u;
  try {
    assertTrustedOrigin(request);
    const noticeId = await id(params);
    if (!noticeId) return Response.json({ ok: false, error: "INVALID_ID" }, { status: 400 });
    const x = input.parse(await request.json());
    let secondReviewOverride: string | null = null;
    if (x.adminOverride) {
      if (!mayOverrideSecondPerson(u.role)) return Response.json({ ok: false, error: "OVERRIDE_NOT_ALLOWED" }, { status: 403 });
      secondReviewOverride = overrideReason(x.overrideReason);
      if (!secondReviewOverride) return Response.json({ ok: false, error: "OVERRIDE_REASON_REQUIRED" }, { status: 400 });
    }
    const result = await withTransaction((c) => resolveNotice(c, u.ownerId, { id: noticeId, resolverId: u.id, notes: x.resolutionNotes, laborHours: x.laborHours, costCents: x.costCents, vendorReference: x.vendorReference, override: x.postRepairState, secondReviewOverride }));
    return Response.json({ ok: true, ...result });
  } catch (e) {
    const m = e instanceof Error ? e.message : "";
    if (e instanceof z.ZodError) return Response.json({ ok: false, error: "RESOLUTION_REQUIRED" }, { status: 400 });
    // The form offers the override to the people allowed to use it.
    const canOverride = m === "SECOND_REVIEW_REQUIRED" && mayOverrideSecondPerson(u.role);
    return Response.json({ ok: false, error: errorStatus[m] ? m : "UPDATE_FAILED", ...(canOverride ? { canOverride: true } : {}) }, { status: errorStatus[m] ?? 500 });
  }
}

export const PATCH = audited("maintenance_notice", handlePATCH);
