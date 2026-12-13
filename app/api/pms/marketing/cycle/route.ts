// Social Manager S7 — the marketing cron's entry point (scripts/run-marketing-cycle.mjs). No session: the request must be
// signed with the document key and a fresh timestamp (scripts/marketing-cycle-core.mjs). It runs only two jobs, both
// read / stop-only: the S4 ads cycle (insights sync + guard, which can only PAUSE; the fake client when no ad account is
// connected) and the S7 weekly review (report + proposals for the Approval Center). Nothing is activated, sent or raised.
import { documentKey } from "@/lib/env";
import { hotelToday } from "@/lib/tape-chart";
import { runAdsCycle } from "@/lib/marketing/ads";
import { runWeeklyReview } from "@/lib/marketing/analytics";
import { analyticsQ } from "@/lib/marketing/analytics-app";
import { CYCLE_SIG_HEADER, CYCLE_TS_HEADER, parseCycleBody, validCycleSignature } from "../../../../../scripts/marketing-cycle-core.mjs";

export async function POST(request: Request) {
  const body = await request.text();
  if (!validCycleSignature(documentKey(), request.headers.get(CYCLE_TS_HEADER), body, request.headers.get(CYCLE_SIG_HEADER))) {
    return Response.json({ ok: false, error: "UNAUTHORIZED" }, { status: 401 });
  }
  const x = parseCycleBody(body);
  if (!x) return Response.json({ ok: false, error: "INVALID_INPUT" }, { status: 400 });
  try {
    if (x.job === "ads") {
      const r = await runAdsCycle(x.owner);
      return Response.json({ ok: true, result: { mode: r.mode, sync: r.sync, guard: r.guard } });
    }
    const r = await runWeeklyReview(analyticsQ, x.owner, { today: hotelToday(), actorId: null });
    return Response.json({ ok: true, result: { week: r.week, proposals: r.proposals.length, proposalCount: r.proposalCount } });
  } catch (e) {
    console.error(`marketing cycle ${x.job}`, e);
    return Response.json({ ok: false, error: "FAILED" }, { status: 500 });
  }
}
