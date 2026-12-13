// Social Manager S3 — the owner's occupancy target and offer guard rails (per owner). Reading needs marketing.analytics;
// changing them is the owner's (marketing.approve), audited.
import { can } from "@/lib/security/permissions";
import { MONEY_PERMISSION, moneyFor } from "@/lib/marketing/money-visibility";
import { z } from "zod";
import { audited } from "@/lib/audit";
import { requireApiUser } from "@/lib/auth";
import { assertTrustedOrigin } from "@/lib/security/origin";
import { marketingQuery } from "@/lib/marketing/pms-adapter";
import { loadMarketingSettings, saveMarketingSettings } from "@/lib/marketing/opportunities-core";
import { marketingFail } from "../_shared";

const input = z.object({
  occupancyTargetPercent: z.number().int().min(1).max(100),
  maxMonthlyAdsCents: z.number().int().min(0).max(10_000_000),
  maxDiscountPercent: z.number().int().min(0).max(50),
  minMarginPercent: z.number().int().min(0).max(95),
  costPerRoomNightCents: z.number().int().min(0).max(1_000_000).nullable(),
  maxOfferValidityDays: z.number().int().min(1).max(365),
  minGapRoomNights: z.number().int().min(1).max(1000),
}).partial();

export async function GET() {
  const u = await requireApiUser("marketing.analytics");
  if (u instanceof Response) return u;
  // Review fix K1: the ads limit and cost per room night only with reports.financial.
  try { return Response.json({ ok: true, settings: moneyFor(can(u.role, MONEY_PERMISSION, u.permissions), await loadMarketingSettings(marketingQuery, u.ownerId)) }); } catch (e) { return marketingFail(e, "Marketing settings read failed"); }
}

async function handlePUT(request: Request) {
  const u = await requireApiUser("marketing.approve");
  if (u instanceof Response) return u;
  try {
    assertTrustedOrigin(request);
    const x = input.parse(await request.json());
    const current = await loadMarketingSettings(marketingQuery, u.ownerId);
    const settings = await saveMarketingSettings(marketingQuery, u.ownerId, { ...current, ...x }, u.id);
    return Response.json({ ok: true, settings });
  } catch (e) {
    return marketingFail(e, "Marketing settings save failed");
  }
}

export const PUT = audited("marketing_settings", handlePUT);
