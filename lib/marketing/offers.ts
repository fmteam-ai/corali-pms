// Social Manager S3 — marketing offers bound to the database (proposal + the owner's decision in one transaction).
import { withTransaction } from "@/lib/db";
import { hotelToday } from "@/lib/tape-chart";
import { getPmsSnapshot, marketingQuery } from "@/lib/marketing/pms-adapter";
import { loadMarketingSettings } from "@/lib/marketing/opportunities-core";
import { decideOffer, proposeOffer, type GuardContext, type OfferProposal, type Q } from "@/lib/marketing/offers-core";

const txQ = (client: { query: (sql: string, params: unknown[]) => Promise<unknown> }): Q => (sql, params) => client.query(sql, params) as Promise<{ rows: Record<string, unknown>[] }>;

/**
 * Reference rate and card fee for the margin check: ADR on the books for the next 60 days (D-01 room revenue), else
 * the same period last year; the card fee of the direct channel (configured, else the assumed 1.5%).
 */
export async function guardContext(ownerId: string): Promise<GuardContext> {
  const [snap, fee] = await Promise.all([
    getPmsSnapshot(ownerId),
    marketingQuery(`SELECT payment_fee_percent FROM channel_commissions WHERE owner_id=$1 AND lower(channel)='direct' LIMIT 1`, [ownerId]).catch(() => ({ rows: [] })),
  ]);
  const configured = fee.rows[0]?.payment_fee_percent;
  return { today: hotelToday(), referenceAdrCents: snap.adr.horizonCents || snap.adr.stlyCents, paymentFeePercent: configured === undefined || configured === null ? 1.5 : Number(configured) };
}

export async function proposeMarketingOffer(ownerId: string, actorId: number, p: OfferProposal) {
  const [settings, ctx] = await Promise.all([loadMarketingSettings(marketingQuery, ownerId), guardContext(ownerId)]);
  return withTransaction((client) => proposeOffer(txQ(client), ownerId, actorId, p, settings, ctx));
}

/** Approval Center executor (source «marketing_offers»). */
export async function decideMarketingOffer(ownerId: string, offerId: number, approve: boolean, reason: string, actorId: number) {
  const [settings, ctx] = await Promise.all([loadMarketingSettings(marketingQuery, ownerId), approve ? guardContext(ownerId) : Promise.resolve({ today: hotelToday(), referenceAdrCents: 0, paymentFeePercent: 0 })]);
  return withTransaction((client) => decideOffer(txQ(client), ownerId, offerId, approve, reason, actorId, settings, ctx));
}
