// Social Manager S7 — Owner commercial dashboard (PMS app). Gathers, read-only, everything the /pms/marketing page shows:
// pending approvals, proposed actions, scheduled posts / campaigns, spend vs limits, sales results (attributed and
// incremental, separately), net contribution, opportunity alerts and every kill switch. Nothing here calls Meta or sends.
import type { CurrentUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { aiSpend } from "@/lib/ai-gateway";
import { loadApprovals } from "@/lib/approval-center-core";
import { mayFor } from "@/lib/approval-center";
import { hotelToday } from "@/lib/tape-chart";
import { getPmsSnapshot } from "@/lib/marketing/pms-adapter";
import { findOpportunities, loadMarketingSettings, opportunityAlerts } from "@/lib/marketing/opportunities-core";
import { killStatus } from "@/lib/marketing/kill-switches";
import { addDays } from "@/lib/marketing/calendar-core";
import { attributionRuleEl } from "@/lib/marketing/analytics-core";
import {
  incrementalRows, latestReport, listAbTests, listProposals, loadAnalyticsSettings, marketingMetrics, reportWeeks, scheduledWork, spendVsLimits, type Q,
} from "@/lib/marketing/analytics";

export const analyticsQ: Q = (sql, params) => db().query(sql, params) as Promise<{ rows: Record<string, unknown>[] }>;

/** Each block fails alone: a broken source shows «unavailable», never a blank dashboard. */
async function safe<T>(work: () => Promise<T>): Promise<T | null> {
  try { return await work(); } catch (e) { console.error("marketing dashboard", e); return null; }
}

export async function dashboardState(u: CurrentUser, lang: "el" | "en" = "el") {
  const ownerId = u.ownerId, today = hotelToday(), now = Date.now();
  const may = mayFor(u);
  const settings = await loadAnalyticsSettings(analyticsQ, ownerId);
  const [approvals, proposals, scheduled, spend, last7, last30, incremental, alerts, kill, ai, report, weeks, tests] = await Promise.all([
    safe(() => loadApprovals(analyticsQ, ownerId, may, lang, now)),
    safe(() => listProposals(analyticsQ, ownerId, 20)),
    safe(() => scheduledWork(analyticsQ, ownerId, now)),
    safe(() => spendVsLimits(analyticsQ, ownerId, today)),
    safe(() => marketingMetrics(analyticsQ, ownerId, addDays(today, -7), addDays(today, -1))),
    safe(() => marketingMetrics(analyticsQ, ownerId, addDays(today, -30), addDays(today, -1))),
    safe(() => incrementalRows(analyticsQ, ownerId, addDays(today, -30), addDays(today, -1), settings.minSampleBookings, today)),
    safe(async () => opportunityAlerts(findOpportunities(await getPmsSnapshot(ownerId), await loadMarketingSettings(analyticsQ, ownerId)), lang, 5)),
    safe(() => killStatus(analyticsQ, ownerId)),
    safe(() => aiSpend(ownerId, now)),
    safe(() => latestReport(analyticsQ, ownerId)),
    safe(() => reportWeeks(analyticsQ, ownerId, 12)),
    safe(() => listAbTests(analyticsQ, ownerId, 20)),
  ]);
  return {
    today, settings, rule: attributionRuleEl(settings.attributionWindowDays),
    approvals: approvals?.filter((a) => a.count > 0 || a.error) ?? null,
    proposals, scheduled, spend, last7, last30, incremental, alerts, kill,
    ai: ai ? { spentMicros: ai.spentMicros, capCents: ai.capCents, state: ai.state, eurPerUsd: ai.eurPerUsd } : null,
    report: report ? { weekStart: report.weekStart, weekEnd: report.weekEnd, createdAt: report.createdAt } : null,
    weeks, tests,
  };
}
export type DashboardState = Awaited<ReturnType<typeof dashboardState>>;
