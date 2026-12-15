// Directive 2027 §4 — Approval Center (PMS app): the module executors behind the one decision procedure
// (lib/approval-center-core.ts). Each executor is the module's own approve / reject, with its own checks.
import { decideAction } from "@/lib/assistant-actions";
import type { CurrentUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { confirmOrder, declineOrder } from "@/lib/guest-orders";
import { decideItemChange, decideOffer } from "@/lib/partners";
import { decideMarketingOffer } from "@/lib/marketing/offers";
import { decideAdCampaignFromCenter } from "@/lib/marketing/ads";
import { decideItem } from "@/lib/marketing/studio";
import { studioDeps, studioQ } from "@/lib/marketing/studio-app";
import { decideProposal } from "@/lib/marketing/analytics";
import { can, type Permission } from "@/lib/security/permissions";
import { decide, decisionHistory, loadDecidableItems, releaseStuck, type DecisionInput, type Executor } from "@/lib/approval-center-core";

const q = (sql: string, params: unknown[]) => db().query(sql, params) as Promise<{ rows: Record<string, unknown>[] }>;
export const mayFor = (u: CurrentUser) => (perm: string) => can(u.role, perm as Permission, u.permissions);

export function executorsFor(u: CurrentUser): Record<string, Executor> {
  return {
    // decideAction re-checks the action type's own permission and runs it once (status 'pending' → 'running').
    assistant_actions: async ({ itemId, approve }) => { const r = await decideAction(u, itemId, approve); if (r.status === "failed") throw Error("ACTION_FAILED"); },
    // (an upgrade into a room whose TV clearing is unproven also leaves a PMS notification — see confirmOrder)
    guest_orders: async ({ ownerId, itemId, approve, reason, actorId }) => { if (approve) await confirmOrder(ownerId, itemId, actorId); else await declineOrder(ownerId, itemId, actorId, reason); },
    partner_changes: ({ ownerId, itemId, approve, reason, actorId }) => decideItemChange(ownerId, itemId, approve, reason, actorId),
    partner_offers: ({ ownerId, itemId, approve, reason, actorId }) => decideOffer(ownerId, itemId, approve, reason, actorId, true),
    // Social Manager S3: the code is activated only here, after the guard rails are re-checked (never automatic).
    marketing_offers: ({ ownerId, itemId, approve, reason, actorId }) => decideMarketingOffer(ownerId, itemId, approve, reason, actorId),
    // Social Manager S4: approval of the exact ad proposal (content hash); creation on Meta stays PAUSED, activation is separate.
    ad_campaigns: ({ ownerId, itemId, approve, reason, actorId }) => decideAdCampaignFromCenter(ownerId, itemId, approve, reason, actorId),
    // Social Manager S5: the content item is re-checked (truth, platform, asset, kill switch, live link) and, if a Graph
    // format, becomes a scheduled social post; TikTok becomes a ready manual package.
    marketing_content: async ({ ownerId, itemId, approve, reason, actorId, hash }) => decideItem(studioQ, ownerId, itemId, approve, reason, actorId, await studioDeps(ownerId), hash),
    // Social Manager S7: an improvement proposal — the decision is recorded; nothing is executed or spent automatically.
    marketing_proposals: ({ ownerId, itemId, approve, reason, actorId }) => decideProposal(studioQ, ownerId, itemId, approve, reason, actorId),
  };
}

/** The decidable items plus the server time they were read at (the STALE_VIEW check uses it). */
export const pendingDecisions = async (u: CurrentUser, lang: "el" | "en") => ({ ...(await loadDecidableItems(q, u.ownerId, mayFor(u), lang)), viewedAt: Date.now() });
export const history = (ownerId: string) => decisionHistory(q, ownerId, 50);
export const releaseFromCenter = (u: CurrentUser, decisionId: number) => releaseStuck(q, u.ownerId, decisionId, { id: u.id, may: mayFor(u) });
export const decideFromCenter = (u: CurrentUser, x: Omit<DecisionInput, "ownerId" | "actor">) => decide(q, { ...x, ownerId: u.ownerId, actor: { id: u.id, may: mayFor(u) } }, executorsFor(u));
