// Social Manager S5 — the app-side dependencies of the Content Studio (lib/marketing/studio.ts stays alias-free for tests):
//  • ai: every model call goes through the AI gateway, feature «marketing_content» (budget caps, ai_usage); no key or
//    any failure → the studio uses its safe non-AI fallback;
//  • recheckLink: a booking link's facts come from the live S3 check (publicAvailability), never from the text;
//  • mediaUrl: a signed, expiring public URL for an approved asset (what Meta fetches when the publisher runs).
import { aiClient } from "@/lib/ai-gateway";
import { db, withTransaction } from "@/lib/db";
import { env } from "@/lib/env";
import { ASSISTANT_MODEL } from "@/lib/guest-assistant";
import { anthropicApiKey } from "@/lib/provider-connections";
import { checkBookingLink } from "@/lib/marketing/booking-links";
import { specFromSearch } from "@/lib/marketing/booking-links-core";
import type { LinkFacts } from "@/lib/marketing/content-core";
import type { Q, StudioDeps } from "@/lib/marketing/studio";
import { assetMediaToken } from "../../scripts/social-publish-core.mjs";

export const studioQ: Q = (sql, params) => db().query(sql, params) as Promise<{ rows: Record<string, unknown>[] }>;

/** The gateway-backed generator, or null when no Anthropic key is configured. */
export async function marketingAi(ownerId: string): Promise<StudioDeps["ai"]> {
  const apiKey = await anthropicApiKey(ownerId);
  if (!apiKey) return null;
  const client = aiClient(ownerId, "marketing_content", { apiKey, maxRetries: 1, timeout: 45_000 });
  return async ({ system, user }) => {
    const r = await client.messages.create({ model: ASSISTANT_MODEL, max_tokens: 2000, system, messages: [{ role: "user", content: user }] });
    if (r.stop_reason === "refusal") throw Error("REFUSED");
    return r.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
  };
}

/** Live facts of a booking link built by S3 (/book?checkIn=…): ok only when the engine confirms it right now. */
export async function linkFacts(ownerId: string, url: string): Promise<LinkFacts | null> {
  let u: URL;
  try { u = new URL(url); } catch { return null; }
  if (u.origin !== new URL(env().BOOKING_ORIGIN).origin || u.pathname !== "/book") return null;
  const spec = specFromSearch(u.searchParams);
  const r = await checkBookingLink(ownerId, spec);
  const nights = Math.round((Date.parse(`${spec.checkOut}T00:00:00Z`) - Date.parse(`${spec.checkIn}T00:00:00Z`)) / 86_400_000) || null;
  let discountPercents: number[] = [];
  if (spec.offerCode) {
    const o = (await studioQ(`SELECT proposal_json FROM marketing_offers WHERE owner_id=$1 AND code=$2 AND status='approved'`, [ownerId, spec.offerCode])).rows[0];
    try { const p = JSON.parse(String(o?.proposal_json ?? "{}")); if (p.discountType === "percentage") discountPercents = [Number(p.discountValue)]; } catch { discountPercents = []; }
  }
  return { url: u.toString(), checkedAt: r.check.checkedAt, ok: r.usable, priceFromCents: r.check.priceFromCents, nights, discountPercents };
}

/** Signed public URL of an asset (served only while the asset is usable — app/api/public/marketing-asset/[id]). */
export function assetMediaUrl(ownerId: string, assetId: number, until: number): string {
  const key = env().PMS_DOCUMENT_KEY;
  if (!key) return "";
  return `${env().PMS_ORIGIN}/api/public/marketing-asset/${assetId}?e=${until}&t=${assetMediaToken(key, ownerId, assetId, until)}`;
}

export async function studioDeps(ownerId: string, opts: { withAi?: boolean } = {}): Promise<StudioDeps> {
  return {
    ai: opts.withAi ? await marketingAi(ownerId) : null,
    recheckLink: (url) => linkFacts(ownerId, url),
    mediaUrl: (assetId, until) => assetMediaUrl(ownerId, assetId, until),
    // Review fix C2: edit / decide run in one transaction with the item row locked (SELECT … FOR UPDATE).
    tx: (work) => withTransaction((c) => work((sql, params) => c.query(sql, params) as Promise<{ rows: Record<string, unknown>[] }>)),
  };
}
