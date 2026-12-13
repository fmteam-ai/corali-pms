// Social Manager S6 — the platform call behind inbox_outbox (lib/marketing/inbox.ts sendViaOutbox). One call per
// outbox row, never retried here: an HTTP error answer → failed; a timeout / network error after the request left →
// uncertain (a person checks on the platform). Replies only: DM to the sender, or a reply under their comment.
import { providerCredentials } from "@/lib/provider-connections";
import { validGraphVersion } from "@/lib/meta-connect-core";
import { META_GRAPH_VERSION } from "../../scripts/meta-graph-version.mjs";
import type { SendRequest, SendResult } from "@/lib/marketing/inbox";

async function post(url: string, token: string, body: unknown): Promise<SendResult> {
  let r: Response;
  try {
    r = await fetch(url, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.name : "NETWORK", uncertain: true };
  }
  const d = (await r.json().catch(() => ({}))) as { id?: string; message_id?: string; messages?: { id?: string }[]; error?: { message?: string } };
  if (!r.ok) return { ok: false, error: String(d.error?.message ?? r.status).slice(0, 200), uncertain: false };
  return { ok: true, externalId: d.message_id ?? d.messages?.[0]?.id ?? d.id ?? null };
}

export async function sendInboxReply(ownerId: string, x: SendRequest): Promise<SendResult> {
  if (x.platform === "whatsapp") {
    const wa = await providerCredentials(ownerId, "whatsapp");
    if (!wa?.active || !wa.secrets.accessToken || !wa.settings.phoneNumberId || !/^\d{6,15}$/.test(x.recipient)) return { ok: false, error: "WHATSAPP_NOT_CONFIGURED", uncertain: false };
    const api = /^v\d+\.\d+$/.test(wa.settings.apiVersion ?? "") ? wa.settings.apiVersion : META_GRAPH_VERSION;
    return post(`https://graph.facebook.com/${api}/${wa.settings.phoneNumberId}/messages`, wa.secrets.accessToken, { messaging_product: "whatsapp", recipient_type: "individual", to: x.recipient, type: "text", text: { body: x.text, preview_url: true } });
  }
  if (x.platform !== "facebook" && x.platform !== "instagram") return { ok: false, error: "UNSUPPORTED_PLATFORM", uncertain: false };
  const meta = await providerCredentials(ownerId, "meta");
  if (!meta?.active || !meta.secrets.pageAccessToken) return { ok: false, error: "META_NOT_CONFIGURED", uncertain: false };
  const v = validGraphVersion(meta.settings.graphVersion ?? "");
  if (x.kind === "comment") {
    if (!x.replyTo || !/^[\w-]{1,100}$/.test(x.replyTo)) return { ok: false, error: "NO_COMMENT", uncertain: false };
    return post(`https://graph.facebook.com/${v}/${x.replyTo}/${x.platform === "instagram" ? "replies" : "comments"}`, meta.secrets.pageAccessToken, { message: x.text });
  }
  const target = x.platform === "instagram" ? meta.settings.instagramAccountId : meta.settings.pageId;
  if (!target) return { ok: false, error: "META_NOT_CONFIGURED", uncertain: false };
  return post(`https://graph.facebook.com/${v}/${target}/messages`, meta.secrets.pageAccessToken, { recipient: { id: x.recipient }, message: { text: x.text }, messaging_type: "RESPONSE" });
}
