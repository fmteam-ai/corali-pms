// Social Manager S3 — revenue opportunities for the dashboard: gaps below the owner's occupancy target in the next
// 7 / 14 / 30 / 60 days with a reasoned suggestion each, plus the PMS aggregates behind them (no personal data).
// Read-only; nothing is drafted, sent or spent from here.
import { can } from "@/lib/security/permissions";
import { MONEY_PERMISSION, moneyFor } from "@/lib/marketing/money-visibility";
import { requireApiUser } from "@/lib/auth";
import { getPmsSnapshot, marketingQuery } from "@/lib/marketing/pms-adapter";
import { findOpportunities, loadMarketingSettings, opportunityAlerts } from "@/lib/marketing/opportunities-core";
import { marketingFail } from "../_shared";

export async function GET(request: Request) {
  const u = await requireApiUser("marketing.analytics");
  if (u instanceof Response) return u;
  try {
    const lang = new URL(request.url).searchParams.get("lang") === "en" ? "en" : "el";
    const [settings, snapshot] = await Promise.all([loadMarketingSettings(marketingQuery, u.ownerId), getPmsSnapshot(u.ownerId)]);
    const opportunities = findOpportunities(snapshot, settings);
    const { pace: _pace, ...summary } = snapshot;
    void _pace;
    // Review fix K1: ADR / expected cost / money settings only with reports.financial.
    const mayMoney = can(u.role, MONEY_PERMISSION, u.permissions);
    return Response.json({ ok: true, ...moneyFor(mayMoney, { settings, opportunities, alerts: opportunityAlerts(opportunities, lang), snapshot: summary }) }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return marketingFail(e, "Marketing opportunities failed");
  }
}
