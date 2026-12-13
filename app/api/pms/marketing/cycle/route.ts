// Social Manager S7 — the marketing cron's entry point (scripts/run-marketing-cycle.mjs). No session: the request must be
// signed with the document key and a fresh timestamp (scripts/marketing-cycle-core.mjs). It runs only two jobs, both
// read / stop-only: the S4 ads cycle (insights sync + guard, which can only PAUSE; the fake client when no ad account is
// connected) — preceded by the S2 asset-expiry sweep (expired licences → EXPIRED, posts using an unusable asset taken
// out of the queue; review fix S1: it no longer waits for someone to open the assets page) — and the S7 weekly review (report + proposals for the Approval Center). Nothing is activated, sent or raised.
import { hotelToday } from "@/lib/tape-chart";
import { runAdsCycle } from "@/lib/marketing/ads";
import { sweepAndBlock } from "@/lib/marketing/assets";
import { marketingQuery } from "@/lib/marketing/pms-adapter";
import { runWeeklyReview } from "@/lib/marketing/analytics";
import { analyticsQ } from "@/lib/marketing/analytics-app";
import { validAssetMediaToken } from "../../../../../scripts/social-publish-core.mjs";
import { documentKey, env } from "@/lib/env";
import { CYCLE_SIG_HEADER, CYCLE_TS_HEADER, parseCycleBody, validCycleSignature } from "../../../../../scripts/marketing-cycle-core.mjs";

// Second review C4 residual: legacy posts with an image that is not a usable asset of ours are taken out of the queue.
const legacyImageCheck = (ownerId: string) => ({
  origins: [env().PMS_ORIGIN, env().BOOKING_ORIGIN],
  validToken: (assetId: number, expiresAt: number, token: string) => validAssetMediaToken(env().PMS_DOCUMENT_KEY ?? "", ownerId, assetId, expiresAt, token),
});

export async function POST(request: Request) {
  const body = await request.text();
  if (!validCycleSignature(documentKey(), request.headers.get(CYCLE_TS_HEADER), body, request.headers.get(CYCLE_SIG_HEADER))) {
    return Response.json({ ok: false, error: "UNAUTHORIZED" }, { status: 401 });
  }
  const x = parseCycleBody(body);
  if (!x) return Response.json({ ok: false, error: "INVALID_INPUT" }, { status: 400 });
  try {
    if (x.job === "ads") {
      // The sweep only blocks (never publishes); its failure is reported but does not stop the ads guard.
      const assets = await sweepAndBlock(marketingQuery, x.owner, Date.now(), legacyImageCheck(x.owner)).then((s) => ({ ok: true, expired: s.expiredAssetIds, blocked: s.blockedNow }), (e) => { console.error("marketing cycle asset sweep", e); return { ok: false, expired: [], blocked: [] }; });
      const r = await runAdsCycle(x.owner);
      return Response.json({ ok: true, result: { mode: r.mode, sync: r.sync, guard: r.guard, assets } });
    }
    const r = await runWeeklyReview(analyticsQ, x.owner, { today: hotelToday(), actorId: null });
    return Response.json({ ok: true, result: { week: r.week, proposals: r.proposals.length, proposalCount: r.proposalCount } });
  } catch (e) {
    console.error(`marketing cycle ${x.job}`, e);
    return Response.json({ ok: false, error: "FAILED" }, { status: 500 });
  }
}
