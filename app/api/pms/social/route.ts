import { z } from "zod";
import { resolveUncertain, validAssetMediaToken } from "../../../../scripts/social-publish-core.mjs";
import { audited } from "@/lib/audit";
import { forbidden, requireApiUser } from "@/lib/auth";
import { db, withTransaction } from "@/lib/db";
import { env } from "@/lib/env";
import { legacyImageAsset } from "@/lib/marketing/assets";
import { staffSendKilled } from "@/lib/marketing/kill-switches";
import { cancelSocialPost } from "@/lib/marketing/post-blocks";
import { providerCredentials } from "@/lib/provider-connections";
import { DEFAULT_GRAPH_VERSION } from "@/lib/meta-connect-core";
import { can } from "@/lib/security/permissions";
import { assertTrustedOrigin } from "@/lib/security/origin";
import { canApprove, postTransition, socialChannels } from "@/lib/social";
import { socialState } from "@/lib/social-state";
import { draftDmReply } from "@/lib/dm-reply-db";

const post = z.object({ caption: z.string().trim().min(1).max(2200), imageUrl: z.union([z.literal(""), z.url()]), linkUrl: z.union([z.literal(""), z.url()]), channels: z.array(z.enum(socialChannels)).min(1), scheduledAt: z.number().int().positive() });
const input = z.discriminatedUnion("action", [
  z.object({ action: z.literal("create"), ...post.shape }),
  z.object({ action: z.literal("edit"), id: z.number().int().positive(), ...post.shape }),
  z.object({ action: z.enum(["submit", "approve", "reject", "withdraw", "cancel"]), id: z.number().int().positive() }),
  z.object({ action: z.literal("suggest"), messageId: z.number().int().positive() }),
  // v201: a person resolves a platform the publisher could not confirm (checked on Facebook / Instagram).
  z.object({ action: z.literal("resolve_uncertain"), id: z.number().int().positive(), channel: z.enum(["facebook", "instagram"]), outcome: z.enum(["published", "not_published"]), externalId: z.string().trim().max(100).optional() }),
  z.object({ action: z.literal("reply"), platform: z.enum(["facebook", "instagram", "tiktok", "whatsapp"]), senderId: z.string().min(1).max(100), text: z.string().trim().min(1).max(1000) }),
]);

const pgQ = (sql: string, params: unknown[]) => db().query(sql, params) as Promise<{ rows: Record<string, unknown>[] }>;
/** Review fix C4: the image must be a usable S2 asset of ours (room photo / signed asset URL), never an arbitrary URL. */
const imageAsset = (ownerId: string, imageUrl: string, validUntil: number) => legacyImageAsset(pgQ, ownerId, imageUrl, {
  origins: [env().PMS_ORIGIN, env().BOOKING_ORIGIN], validUntil,
  validToken: (assetId, expiresAt, token) => validAssetMediaToken(env().PMS_DOCUMENT_KEY ?? "", ownerId, assetId, expiresAt, token),
});

export async function GET() {
  const u = await requireApiUser("integrations.read");
  if (u instanceof Response) return u;
  return Response.json({ ok: true, ...(await socialState(u.ownerId)) });
}

async function handlePOST(request: Request) {
  const u = await requireApiUser("integrations.read");
  if (u instanceof Response) return u;
  try {
    assertTrustedOrigin(request);
    const x = input.parse(await request.json());
    const now = Date.now();
    if (x.action === "resolve_uncertain") {
      if (!can(u.role, "integrations.write", u.permissions)) return forbidden(u, "integrations.write", "social.resolve");
      const r = await resolveUncertain({ pool: db(), owner: u.ownerId, id: x.id, channel: x.channel, outcome: x.outcome, externalId: x.externalId || null, by: String(u.displayName || u.username), now });
      if (!r.ok) return Response.json(r, { status: 409 });
    } else if (x.action === "suggest") {
      // Re-draft with availability as of now (the draft is only shown to staff).
      if (!can(u.role, "reservations.write", u.permissions)) return forbidden(u, "reservations.write", "social.reply");
      const m = (await db().query(`SELECT id,platform,body FROM social_messages WHERE owner_id=$1 AND id=$2 AND direction='in'`, [u.ownerId, x.messageId])).rows[0];
      if (!m) return Response.json({ ok: false, error: "NOT_FOUND" }, { status: 404 });
      const draft = await draftDmReply(u.ownerId, m.body, m.platform);
      await db().query(`UPDATE social_messages SET suggested_reply=$1,stay_request_json=$2 WHERE id=$3`, [draft.reply, draft.request ? JSON.stringify(draft.request) : null, m.id]);
    } else if (x.action === "reply" && await staffSendKilled(pgQ, u.ownerId)) {
      // Second review K3: the «all» kill switch stops every send, staff replies included (lib/marketing/kill-switches.ts).
      return Response.json({ ok: false, error: "KILL_SWITCH_ALL" }, { status: 409 });
    } else if (x.action === "reply" && x.platform === "tiktok") {
      // TikTok replies are approved here and sent by staff from TikTok Business Center / the app.
      if (!can(u.role, "reservations.write", u.permissions)) return forbidden(u, "reservations.write", "social.reply");
      await db().query(`INSERT INTO social_messages(owner_id,platform,sender_id,direction,body,status,sent_by,created_at) VALUES($1,'tiktok',$2,'out',$3,'approved_manual',$4,$5)`, [u.ownerId, x.senderId, x.text, u.id, now]);
      await db().query(`UPDATE social_messages SET status='answered' WHERE owner_id=$1 AND platform='tiktok' AND sender_id=$2 AND direction='in' AND status='new'`, [u.ownerId, x.senderId]);
    } else if (x.action === "reply" && x.platform === "whatsapp") {
      // Free-text reply to a guest on WhatsApp: Meta accepts it within 24 hours of the guest's last message.
      if (!can(u.role, "reservations.write", u.permissions)) return forbidden(u, "reservations.write", "social.reply");
      const wa = await providerCredentials(u.ownerId, "whatsapp");
      const api = /^v\d+\.\d+$/.test(wa?.settings.apiVersion ?? "") ? wa!.settings.apiVersion : "v22.0";
      if (!wa?.active || !wa.secrets.accessToken || !wa.settings.phoneNumberId) return Response.json({ ok: false, error: "WHATSAPP_NOT_CONFIGURED" }, { status: 409 });
      if (!/^\d{6,15}$/.test(x.senderId)) return Response.json({ ok: false, error: "INVALID_INPUT" }, { status: 400 });
      const r = await fetch(`https://graph.facebook.com/${api}/${wa.settings.phoneNumberId}/messages`, { method: "POST", headers: { Authorization: `Bearer ${wa.secrets.accessToken}`, "Content-Type": "application/json" }, body: JSON.stringify({ messaging_product: "whatsapp", recipient_type: "individual", to: x.senderId, type: "text", text: { body: x.text, preview_url: true } }), signal: AbortSignal.timeout(15_000) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) return Response.json({ ok: false, error: "SEND_FAILED", detail: String(d.error?.error_data?.details ?? d.error?.message ?? r.status).slice(0, 200) }, { status: 502 });
      await db().query(`INSERT INTO social_messages(owner_id,platform,sender_id,direction,body,external_id,status,sent_by,created_at) VALUES($1,'whatsapp',$2,'out',$3,$4,'sent',$5,$6)`, [u.ownerId, x.senderId, x.text, d.messages?.[0]?.id ?? null, u.id, now]);
      await db().query(`UPDATE social_messages SET status='answered' WHERE owner_id=$1 AND platform='whatsapp' AND sender_id=$2 AND direction='in' AND status='new'`, [u.ownerId, x.senderId]);
    } else if (x.action === "reply") {
      // Staff-approved reply within Meta's 24-hour messaging window; never sent automatically.
      if (!can(u.role, "reservations.write", u.permissions)) return forbidden(u, "reservations.write", "social.reply");
      const meta = await providerCredentials(u.ownerId, "meta");
      if (!meta?.active || !meta.secrets.pageAccessToken) return Response.json({ ok: false, error: "META_NOT_CONFIGURED" }, { status: 409 });
      const version = meta.settings.graphVersion || DEFAULT_GRAPH_VERSION;
      const target = x.platform === "instagram" ? meta.settings.instagramAccountId : meta.settings.pageId;
      const r = await fetch(`https://graph.facebook.com/${version}/${target}/messages`, { method: "POST", headers: { Authorization: `Bearer ${meta.secrets.pageAccessToken}`, "Content-Type": "application/json" }, body: JSON.stringify({ recipient: { id: x.senderId }, message: { text: x.text }, messaging_type: "RESPONSE" }), signal: AbortSignal.timeout(15_000) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) return Response.json({ ok: false, error: "SEND_FAILED", detail: String(d.error?.message ?? r.status).slice(0, 200) }, { status: 502 });
      await db().query(`INSERT INTO social_messages(owner_id,platform,sender_id,direction,body,external_id,status,sent_by,created_at) VALUES($1,$2,$3,'out',$4,$5,'sent',$6,$7)`, [u.ownerId, x.platform, x.senderId, x.text, d.message_id ?? null, u.id, now]);
      await db().query(`UPDATE social_messages SET status='answered' WHERE owner_id=$1 AND platform=$2 AND sender_id=$3 AND direction='in' AND status='new'`, [u.ownerId, x.platform, x.senderId]);
    } else {
      if (!can(u.role, "integrations.write", u.permissions)) return forbidden(u, "integrations.write", "social.post");
      let assetId: number | null = null;
      if ((x.action === "create" || x.action === "edit") && x.imageUrl) {
        const a = await imageAsset(u.ownerId, x.imageUrl, x.scheduledAt);
        if (!a.ok) return Response.json({ ok: false, error: a.code }, { status: 400 });
        assetId = a.assetId;
      }
      if (x.action === "create") {
        await db().query(`INSERT INTO social_posts(owner_id,channels,caption,image_url,link_url,scheduled_at,status,created_by,created_at,updated_at,asset_id) VALUES($1,$2,$3,$4,$5,$6,'draft',$7,$8,$8,$9)`, [u.ownerId, JSON.stringify(x.channels), x.caption, x.imageUrl, x.linkUrl, x.scheduledAt, u.id, now, assetId]);
      } else {
        const row = (await db().query(`SELECT * FROM social_posts WHERE owner_id=$1 AND id=$2`, [u.ownerId, x.id])).rows[0];
        if (!row) return Response.json({ ok: false, error: "NOT_FOUND" }, { status: 404 });
        const next = postTransition(row.status, x.action);
        if (!next) return Response.json({ ok: false, error: "INVALID_TRANSITION" }, { status: 409 });
        // S5: posts made from a Content Studio item are changed there (approval by the owner on the exact content); here
        // they can only be cancelled. A post blocked because its photo may no longer be used needs an edit first.
        if (row.content_item_id && x.action !== "cancel") return Response.json({ ok: false, error: "MANAGED_IN_STUDIO" }, { status: 409 });
        // Review fix C4: publishing for real is the owner's decision (marketing.approve), as for Content Studio items.
        if (x.action === "approve" && !can(u.role, "marketing.approve", u.permissions)) return forbidden(u, "marketing.approve", "social.approve");
        if (x.action === "approve" && row.image_url) {
          const a = await imageAsset(u.ownerId, String(row.image_url), Number(row.scheduled_at));
          if (!a.ok) return Response.json({ ok: false, error: a.code }, { status: 409 });
          await db().query(`UPDATE social_posts SET asset_id=$1 WHERE owner_id=$2 AND id=$3`, [a.assetId, u.ownerId, x.id]);
        }
        if (x.action === "approve" && row.blocked_reason) return Response.json({ ok: false, error: "ASSET_BLOCKED" }, { status: 409 });
        if (x.action === "approve" && !canApprove(Number(row.created_by), u.id, u.role)) return Response.json({ ok: false, error: "SECOND_APPROVER_REQUIRED" }, { status: 409 });
        if (x.action === "approve" && JSON.parse(row.channels).includes("instagram") && !row.image_url) return Response.json({ ok: false, error: "INSTAGRAM_NEEDS_IMAGE" }, { status: 409 });
        if (x.action === "edit") await db().query(`UPDATE social_posts SET channels=$1,caption=$2,image_url=$3,link_url=$4,scheduled_at=$5,status='draft',approved_by=NULL,approved_at=NULL,blocked_reason=NULL,asset_id=$8,updated_at=$6 WHERE id=$7`, [JSON.stringify(x.channels), x.caption, x.imageUrl, x.linkUrl, x.scheduledAt, now, x.id, assetId]);
        else if (x.action === "cancel") {
          // Second review N2: the item is cancelled only together with the post (the publisher may have claimed it).
          const done = await withTransaction((c) => cancelSocialPost((sql, p) => c.query(sql, p) as Promise<{ rows: Record<string, unknown>[] }>, u.ownerId, x.id, now));
          if (!done) return Response.json({ ok: false, error: "ALREADY_PUBLISHING" }, { status: 409 });
        }
        else await db().query(`UPDATE social_posts SET status=$1,approved_by=CASE WHEN $1='approved' THEN $2::bigint ELSE NULL END,approved_at=CASE WHEN $1='approved' THEN $3::bigint ELSE NULL END,updated_at=$3 WHERE id=$4`, [next, u.id, now, x.id]);
      }
    }
    return Response.json({ ok: true, ...(await socialState(u.ownerId)) });
  } catch (e) {
    // A request from outside the PMS page is a 403, not a failed save (route contract audit).
    if (e instanceof Error && /^(UNTRUSTED_ORIGIN|NON_CANONICAL_ORIGIN)$/.test(e.message)) return Response.json({ ok: false, error: "FORBIDDEN" }, { status: 403 });
    if (!(e instanceof z.ZodError)) console.error("social", e);
    return Response.json({ ok: false, error: e instanceof z.ZodError ? "INVALID_INPUT" : "SAVE_FAILED" }, { status: 400 });
  }
}

export const POST = audited("social", handlePOST);
