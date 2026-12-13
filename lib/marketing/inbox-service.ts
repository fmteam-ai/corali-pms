// Social Manager S6 — the inbox bound to the PMS: database, AI gateway (feature "marketing_inbox"), hotel facts, the
// live booking engine (S3), the platform sender and PMS notifications. Used by the webhooks, the API and the page.
import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { aiClient } from "@/lib/ai-gateway";
import { db } from "@/lib/db";
import { env } from "@/lib/env";
import { ASSISTANT_MODEL } from "@/lib/guest-assistant";
import { pushNotification } from "@/lib/pms-notifications";
import { anthropicApiKey, providerCredentials, testEnvironment } from "@/lib/provider-connections";
import { hotelToday } from "@/lib/tape-chart";
import { liveAvailability } from "@/lib/marketing/booking-links";
import { getHotelFacts } from "@/lib/marketing/hotel-facts";
import { AiClassificationSchema, CLASSIFIER_SYSTEM, autoSendAllowed, classifierUserContent, parseMetaChanges } from "@/lib/marketing/inbox-core";
import { listInbox, listReviewDrafts, listUgc, loadActivation, processInbound, storeInboundComment, storeMention, suggestionStats, type InboxDeps, type InboxNotice, type Q } from "@/lib/marketing/inbox";
import { sendInboxReply } from "@/lib/marketing/inbox-send";

export const inboxQuery: Q = (sql, params) => db().query(sql, params) as Promise<{ rows: Record<string, unknown>[] }>;

/** AI classification through the gateway (budgeted, logged); null when no key / any error — the rules then decide. */
async function classifyWithAi(ownerId: string, text: string): Promise<unknown> {
  const apiKey = await anthropicApiKey(ownerId);
  if (!apiKey) return null;
  try {
    const client = aiClient(ownerId, "marketing_inbox", { apiKey, maxRetries: 1, timeout: 20_000 });
    const response = await client.beta.messages.parse({
      model: ASSISTANT_MODEL,
      max_tokens: 400,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { effort: "low", format: zodOutputFormat(AiClassificationSchema) },
      system: CLASSIFIER_SYSTEM,
      messages: [{ role: "user", content: classifierUserContent(text) }],
    });
    if (response.stop_reason === "refusal") return null;
    return response.parsed_output ?? null;
  } catch (error) {
    if (error instanceof Anthropic.APIError) console.error(`Inbox classifier: API error ${error.status}`);
    else console.error("Inbox classifier failed", error);
    return null;
  }
}

async function notify(ownerId: string, n: InboxNotice) {
  const link = n.leadId ? `/pms/marketing/inbox?lead=${n.leadId}` : "/pms/marketing/inbox";
  const text = n.title.replace(/\s+/g, " ").slice(0, 80);
  const [el, en] =
    n.kind === "auto_sent" ? [`🤖 Αυτόματη απάντηση στάλθηκε: ${text}`, `🤖 Automatic reply sent: ${text}`]
    : n.kind === "critical_review" ? [`⚠️ Κρίσιμη κριτική (ρεσεψιόν & ιδιοκτήτης): ${text}`, `⚠️ Critical review (reception & owner): ${text}`]
    : n.kind === "send_uncertain" ? [`Αβέβαιη αποστολή απάντησης — ελέγξτε στην πλατφόρμα: ${text}`, `Reply delivery uncertain — check on the platform: ${text}`]
    : [`Μήνυμα social χρειάζεται απάντηση από άνθρωπο: ${text}`, `Social message needs a person's reply: ${text}`];
  await pushNotification(db(), ownerId, { kind: "guest_message", titleEl: el, titleEn: en, link });
}

export function inboxDeps(ownerId: string): InboxDeps {
  return {
    today: hotelToday(), origin: env().BOOKING_ORIGIN,
    facts: () => getHotelFacts(ownerId),
    classify: (text) => classifyWithAi(ownerId, text),
    live: (spec) => liveAvailability(ownerId, spec).catch(() => null),
    testEnvironment: () => testEnvironment(ownerId),
    send: (x) => sendInboxReply(ownerId, x),
    notify: (n) => notify(ownerId, n),
  };
}

/** After the webhook stored an incoming message (DM / WhatsApp): lead, intent, suggestion, gated auto-reply. */
export async function afterInboundMessage(ownerId: string, messageId: number) {
  try { return await processInbound(inboxQuery, ownerId, messageId, inboxDeps(ownerId)); } catch (e) { console.error("Inbox processing failed", e); return null; }
}

/** Facebook `feed` / Instagram `comments` & `mentions` changes from the (already signature-checked) Meta webhook. */
export async function handleMetaChanges(ownerId: string, body: unknown, now = Date.now()) {
  const meta = await providerCredentials(ownerId, "meta").catch(() => null);
  const own = [meta?.settings.pageId, meta?.settings.instagramAccountId].filter((x): x is string => Boolean(x));
  const { comments, mentions } = parseMetaChanges(body, own);
  let stored = 0;
  for (const c of comments) {
    const id = await storeInboundComment(inboxQuery, ownerId, c, now).catch(() => null);
    if (!id) continue;
    stored++;
    await afterInboundMessage(ownerId, id);
  }
  for (const m of mentions) if (await storeMention(inboxQuery, ownerId, m, now).catch(() => null)) stored++;
  return stored;
}

/** Everything the inbox page needs (leads in SLA order, activation and its live gate, step-1 measurement, reviews, UGC). */
export async function inboxState(ownerId: string) {
  const now = Date.now();
  const [leads, activation, testEnv, stats, reviews, ugc, staff] = await Promise.all([
    listInbox(inboxQuery, ownerId, now),
    loadActivation(inboxQuery, ownerId),
    testEnvironment(ownerId),
    suggestionStats(inboxQuery, ownerId, now - 30 * 86_400_000),
    listReviewDrafts(inboxQuery, ownerId),
    listUgc(inboxQuery, ownerId),
    inboxQuery(`SELECT id,display_name,role FROM pms_staff_users WHERE owner_id=$1 AND active=1 AND role IN ('owner','admin','reception') ORDER BY display_name`, [ownerId]),
  ]);
  return {
    leads, stats, reviews, ugc,
    staff: staff.rows.map((s) => ({ id: Number(s.id), name: String(s.display_name ?? ""), role: String(s.role) })),
    activation: { step: activation.step, productionApprovedAt: activation.productionApprovedAt, testEnvironment: testEnv, gate: autoSendAllowed(activation, testEnv) },
  };
}
export type InboxState = Awaited<ReturnType<typeof inboxState>>;
