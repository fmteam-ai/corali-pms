// Social Manager S3 — marketing offers: list, and propose one (guard rails: max discount, min margin, expiry, use
// limit, terms). A proposal creates an INACTIVE promo code; only the owner's approval in the Approval Center
// (source «marketing_offers») activates it. Never an automatic discount.
import { can } from "@/lib/security/permissions";
import { MONEY_PERMISSION, moneyFor } from "@/lib/marketing/money-visibility";
import { z } from "zod";
import { audited } from "@/lib/audit";
import { requireApiUser } from "@/lib/auth";
import { assertTrustedOrigin } from "@/lib/security/origin";
import { marketingQuery } from "@/lib/marketing/pms-adapter";
import { proposeMarketingOffer } from "@/lib/marketing/offers";
import { listOffers, normalizeProposal } from "@/lib/marketing/offers-core";
import { marketingFail } from "../_shared";

const input = z.object({
  code: z.string().trim().min(3).max(40), discountType: z.enum(["percentage", "fixed"]), discountValue: z.number().int().positive(),
  validFrom: z.iso.date(), validTo: z.iso.date(), stayFrom: z.iso.date().nullable().optional(), stayTo: z.iso.date().nullable().optional(),
  maxUses: z.number().int().min(1).max(500), combinable: z.boolean().default(false),
  termsEl: z.string().trim().min(20).max(1000), termsEn: z.string().trim().min(20).max(1000),
  opportunityId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).nullable().optional(), cid: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).nullable().optional(),
});

export async function GET() {
  const u = await requireApiUser("marketing.analytics");
  if (u instanceof Response) return u;
  // Review fix K1: margins / reference ADR / net per night only with reports.financial.
  try { return Response.json({ ok: true, offers: moneyFor(can(u.role, MONEY_PERMISSION, u.permissions), await listOffers(marketingQuery, u.ownerId)) }); } catch (e) { return marketingFail(e, "Marketing offers read failed"); }
}

async function handlePOST(request: Request) {
  const u = await requireApiUser("marketing.draft");
  if (u instanceof Response) return u;
  try {
    assertTrustedOrigin(request);
    const proposal = normalizeProposal(input.parse(await request.json()));
    const r = await proposeMarketingOffer(u.ownerId, u.id, proposal);
    return Response.json({ ok: true, id: r.id, guard: r.guard, approval: "/pms/approvals" });
  } catch (e) {
    return marketingFail(e, "Marketing offer proposal failed");
  }
}

export const POST = audited("marketing_offer", handlePOST);
