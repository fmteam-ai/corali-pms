// Commercial 2027 §7 — Unified AI Gateway (PMS app): `aiClient(owner, feature, options)` replaces `new Anthropic(options)`
// everywhere in the PMS; the cron jobs use the same core (scripts/ai-gateway-core.mjs) through dbGatewayFetch.
// Directive §5: every attempt reserves its worst case inside a transaction (per-owner lock) before it is sent.
import Anthropic, { type ClientOptions } from "@anthropic-ai/sdk";
import { aiReconciliation, aiSpend as spendOn, aiUsageByFeature, dbGatewayFetch, poolTx, setAiBudget, setAiFeatureBudget, setAiInvoice } from "../scripts/ai-gateway-core.mjs";
import { db } from "@/lib/db";

const q = (sql: string, params: unknown[]) => db().query(sql, params) as Promise<{ rows: Record<string, unknown>[] }>;

export const aiSpend = (ownerId: string, now = Date.now()) => spendOn(q, ownerId, now);
export const aiUsage = (ownerId: string, now = Date.now()) => aiUsageByFeature(q, ownerId, now);
export const aiRecon = (ownerId: string, months = 6) => aiReconciliation(q, ownerId, months);
export const saveAiBudget = (ownerId: string, capCents: number | null, warnPercent: number, actorId: number | string, eurPerUsd?: number | null) => setAiBudget(q, ownerId, capCents, warnPercent, actorId, Date.now(), eurPerUsd);
export const saveAiFeatureBudget = (ownerId: string, feature: string, capCents: number | null, actorId: number | string) => setAiFeatureBudget(q, ownerId, feature, capCents, actorId);
export const saveAiInvoice = (ownerId: string, monthMs: number, invoicedCents: number, actorId: number | string) => setAiInvoice(q, ownerId, monthMs, invoicedCents, actorId);

/** An Anthropic client whose every API attempt reserves its worst-case cost first and is settled after. */
export function aiClient(ownerId: string, feature: string, options: ClientOptions): Anthropic {
  return new Anthropic({ ...options, fetch: dbGatewayFetch(q, ownerId, feature, undefined, poolTx(db())) });
}
