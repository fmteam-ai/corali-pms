// Commercial 2027 §7 — Unified AI Gateway (PMS app): `aiClient(owner, feature, options)` replaces `new Anthropic(options)`
// everywhere in the PMS; the cron jobs use the same core (scripts/ai-gateway-core.mjs) through dbGatewayFetch.
import Anthropic, { type ClientOptions } from "@anthropic-ai/sdk";
import { aiSpend as spendOn, aiUsageByFeature, dbGatewayFetch, setAiBudget } from "../scripts/ai-gateway-core.mjs";
import { db } from "@/lib/db";

const q = (sql: string, params: unknown[]) => db().query(sql, params) as Promise<{ rows: Record<string, unknown>[] }>;

export const aiSpend = (ownerId: string, now = Date.now()) => spendOn(q, ownerId, now);
export const aiUsage = (ownerId: string, now = Date.now()) => aiUsageByFeature(q, ownerId, now);
export const saveAiBudget = (ownerId: string, capCents: number | null, warnPercent: number, actorId: number | string) => setAiBudget(q, ownerId, capCents, warnPercent, actorId);

/** An Anthropic client whose every API attempt is budget-checked first and recorded after. */
export function aiClient(ownerId: string, feature: string, options: ClientOptions): Anthropic {
  return new Anthropic({ ...options, fetch: dbGatewayFetch(q, ownerId, feature) });
}
