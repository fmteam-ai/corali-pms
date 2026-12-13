// Social Manager S7 — analytics / continuous-improvement API. GET (marketing.analytics): the dashboard state, a period's
// metrics (?from&to) or a stored weekly report (?report=YYYY-MM-DD). POST (trusted origin, audited, owner-scoped):
//   weekly_review                       marketing.draft    — run the review now (report + proposals, idempotent per week)
//   ab_create / ab_start / ab_stop      marketing.draft    — the A/B registry (definition fixed at registration)
//   ab_conclude                         marketing.approve  — only after the end date with the minimum sample; the rule picks
//   settings                            marketing.approve  — attribution window, VAT %, reference OTA, minimum sample
// Proposals are decided in the Approval Center (/pms/approvals, content hash), never here.
import { z } from "zod";
import { getPmsLang } from "@/lib/pms-lang";
import { audited } from "@/lib/audit";
import { currentUser, forbidden, requireApiUser } from "@/lib/auth";
import { can } from "@/lib/security/permissions";
import { assertTrustedOrigin } from "@/lib/security/origin";
import { hotelToday } from "@/lib/tape-chart";
import {
  AnalyticsError, concludeAbTest, createAbTest, evaluateTest, getAbTest, latestReport, marketingMetrics, runWeeklyReview, saveAnalyticsSettings, startAbTest, stopAbTest,
} from "@/lib/marketing/analytics";
import { analyticsQ, dashboardState } from "@/lib/marketing/analytics-app";
import { MONEY_PERMISSION, REPORT_WITHHELD_EL, moneyFor } from "@/lib/marketing/money-visibility";

const id = z.number().int().positive();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const arm = z.strictObject({ key: z.string().trim().min(1).max(20), cid: z.string().trim().min(1).max(80), label: z.string().trim().max(120).default("") });
const input = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("weekly_review") }),
  z.strictObject({
    action: z.literal("ab_create"), name: z.string().trim().min(1).max(120), hypothesis: z.string().trim().max(500).default(""), kpi: z.string(), baselineValue: z.number().finite(),
    minSamplePerArm: z.number().int().positive(), startDate: date, endDate: date, audience: z.string().trim().min(1).max(300), arms: z.array(arm).min(2).max(4),
  }),
  z.strictObject({ action: z.literal("ab_start"), id }),
  z.strictObject({ action: z.literal("ab_stop"), id }),
  z.strictObject({ action: z.literal("ab_evaluate"), id }),
  z.strictObject({ action: z.literal("ab_conclude"), id }),
  z.strictObject({
    action: z.literal("settings"), attributionWindowDays: z.number().int().optional(), vatPercent: z.number().finite().nullable().optional(),
    referenceOta: z.string().trim().max(40).optional(), minSampleBookings: z.number().int().optional(),
  }),
]);

function fail(e: unknown) {
  if (e instanceof z.ZodError) return Response.json({ ok: false, error: "INVALID_INPUT", issues: e.issues.map((i) => i.path.join(".")) }, { status: 400 });
  if (e instanceof AnalyticsError) {
    const status = e.code === "NOT_FOUND" ? 404 : /^(INVALID_TEST|INVALID_SETTINGS)$/.test(e.code) ? 400 : 409;
    return Response.json({ ok: false, error: e.code, problems: e.problems }, { status });
  }
  const m = e instanceof Error ? e.message : "";
  if (/^(UNTRUSTED_ORIGIN|NON_CANONICAL_ORIGIN)$/.test(m)) return Response.json({ ok: false, error: m }, { status: 403 });
  if (m === "INVALID_PERIOD") return Response.json({ ok: false, error: m }, { status: 400 });
  console.error("marketing analytics", e);
  return Response.json({ ok: false, error: "FAILED" }, { status: 500 });
}

export async function GET(request: Request) {
  const u = await requireApiUser("marketing.analytics");
  if (u instanceof Response) return u;
  try {
    const sp = new URL(request.url).searchParams;
    const report = sp.get("report"), from = sp.get("from"), to = sp.get("to");
    // Review fix K1: marketing.analytics (also the read-only role) sees the pages; amounts only with reports.financial.
    const mayMoney = can(u.role, MONEY_PERMISSION, u.permissions);
    if (report !== null) {
      const r = date.safeParse(report).success ? await latestReport(analyticsQ, u.ownerId, report) : null;
      return r ? Response.json({ ok: true, report: mayMoney ? r : { ...moneyFor(false, r), text: REPORT_WITHHELD_EL } }) : Response.json({ ok: false, error: "NOT_FOUND" }, { status: 404 });
    }
    if (from && to) return Response.json({ ok: true, metrics: moneyFor(mayMoney, await marketingMetrics(analyticsQ, u.ownerId, from, to)) });
    // The staff UI language, as the dashboard page reads it (app/pms/marketing/page.tsx).
    return Response.json({ ok: true, ...moneyFor(mayMoney, await dashboardState(u, (await getPmsLang()) === "en" ? "en" : "el")) });
  } catch (e) { return fail(e); }
}

async function handlePOST(request: Request) {
  const u = await currentUser();
  if (!u) return Response.json({ ok: false, error: "UNAUTHENTICATED" }, { status: 401 });
  try {
    assertTrustedOrigin(request);
    const x = input.parse(await request.json());
    const need = x.action === "ab_conclude" || x.action === "settings" ? "marketing.approve" : x.action === "ab_evaluate" ? "marketing.analytics" : "marketing.draft";
    if (!can(u.role, need, u.permissions)) return forbidden(u, need, `marketing.analytics.${x.action}`);
    const today = hotelToday();
    let extra: Record<string, unknown> = {};
    if (x.action === "weekly_review") {
      const r = await runWeeklyReview(analyticsQ, u.ownerId, { today, actorId: u.id });
      extra = { week: r.week, proposals: r.proposals.length, proposalCount: r.proposalCount };
    } else if (x.action === "ab_create") {
      const { action: _a, ...def } = x;
      void _a;
      extra = { id: await createAbTest(analyticsQ, u.ownerId, def, u.id, today) };
    } else if (x.action === "ab_start") await startAbTest(analyticsQ, u.ownerId, x.id, u.id);
    else if (x.action === "ab_stop") await stopAbTest(analyticsQ, u.ownerId, x.id);
    else if (x.action === "ab_evaluate") {
      const t = await getAbTest(analyticsQ, u.ownerId, x.id);
      if (!t) throw new AnalyticsError("NOT_FOUND");
      extra = await evaluateTest(analyticsQ, u.ownerId, t, today);
    } else if (x.action === "ab_conclude") extra = { evaluation: await concludeAbTest(analyticsQ, u.ownerId, x.id, u.id, today) };
    else {
      const { action: _a, ...s } = x;
      void _a;
      extra = { settings: await saveAnalyticsSettings(analyticsQ, u.ownerId, s, u.id) };
    }
    return Response.json({ ok: true, ...extra });
  } catch (e) { return fail(e); }
}

export const POST = audited("marketing_analytics", handlePOST);
