// Social Manager S6 — Social Inbox database layer. Alias-free (tests run it on PGlite): every function takes a query
// function and the owner, every row is scoped by owner_id, and everything external (AI classifier, hotel facts, live
// availability, sending, notifications, the test-environment check) comes in through `deps`, so nothing here can reach
// a network by itself. Leads are created ONLY from someone who wrote first; there is no way to start a conversation.
import { createHash } from "node:crypto";
import { parseStayRequest } from "../dm-availability.ts";
import { registerUgcAsset } from "./assets.ts";
import type { Actor } from "./assets-core.ts";
import type { LinkSpec, LiveAvailability } from "./booking-links-core.ts";
import { inboxAutoSendKilled, staffSendKilled } from "./kill-switches.ts";
import {
  DEFAULT_ACTIVATION, OPEN_LEAD_STATUSES, autoSendAllowed, classifyDeterministic, composeReply, detectReviewTopics, draftReviewReply, findPii,
  higherPriority, leadTransition, mergeClassification, preSendChecks, priorityFor, quoteStillValid, replayWindowOk, reviewCritical, routeDecision,
  SLA_MINUTES, slaDueAt, slaState, stayLinkSpec, ugcPermissionRequestText, ugcTransition, validateAiClassification, validateStepChange,
  type ActivationStep, type Classification, type HotelFacts, type HumanReason, type InboundComment, type InboundMention, type InboxActivation,
  type InboxLang, type Intent, type LeadAction, type Priority, type QuotedRoom,
} from "./inbox-core.ts";

export type Q = (sql: string, params: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;

export class InboxError extends Error {
  code: string;
  details: string[];
  constructor(code: string, details: string[] = []) { super(code); this.code = code; this.details = details; }
}

export type SendRequest = { platform: string; recipient: string; replyTo: string | null; kind: "dm" | "comment"; text: string };
export type SendResult = { ok: true; externalId: string | null } | { ok: false; error: string; uncertain: boolean };
export type InboxNotice = { kind: "needs_person" | "auto_sent" | "critical_review" | "send_uncertain"; leadId?: number; reviewId?: number; title: string; reasons?: string[]; toOwner?: boolean };

export type InboxDeps = {
  now?: () => number;
  /** Hotel date (YYYY-MM-DD) for parsing stay requests. */
  today: string;
  /** Booking engine origin for links. */
  origin: string;
  facts: () => Promise<HotelFacts>;
  /** Raw AI classification of the guest text (validated strictly here); null / absent → deterministic fallback. */
  classify?: ((text: string) => Promise<unknown>) | null;
  /** Live booking-engine answer for a stay (S3 liveAvailability); null when it could not be read. */
  live: (spec: LinkSpec) => Promise<LiveAvailability | null>;
  testEnvironment: () => Promise<boolean | null>;
  send?: ((x: SendRequest) => Promise<SendResult>) | null;
  notify?: ((n: InboxNotice) => Promise<void>) | null;
};

const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const json = <T>(v: unknown, d: T): T => { try { return v ? (JSON.parse(String(v)) as T) : d; } catch { return d; } };
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
/** Meta / WhatsApp accept a free-text DM only within 24 h of the guest's last message. */
export const DM_WINDOW_MS = 24 * 3_600_000;
/** At most this many automatic replies per lead per 24 h (stops reply loops with other bots). */
export const MAX_AUTO_REPLIES_PER_DAY = 3;

async function event(q: Q, ownerId: string, leadId: number, kind: string, actor: { kind: "staff" | "system" | "guest"; id?: number | null }, detail: Record<string, unknown>, now: number) {
  await q(`INSERT INTO marketing_lead_events(owner_id,lead_id,kind,actor_kind,actor_id,detail_json,created_at) VALUES($1,$2,$3,$4,$5,$6,$7)`,
    [ownerId, leadId, kind, actor.kind, actor.kind === "staff" ? actor.id : null, JSON.stringify(detail), now]);
}

// ───────────────────────────── ingestion ─────────────────────────────

/** A Facebook / Instagram comment → social_messages (kind 'comment'); deduplicated by comment id; replay window. */
export async function storeInboundComment(q: Q, ownerId: string, c: InboundComment, now = Date.now()): Promise<number | null> {
  if (!replayWindowOk(c.createdAt, now)) return null;
  const r = await q(`INSERT INTO social_messages(owner_id,platform,sender_id,sender_name,direction,body,external_id,status,created_at,kind,thread_ref)
    VALUES($1,$2,$3,$4,'in',$5,$6,'new',$7,'comment',$8) ON CONFLICT DO NOTHING RETURNING id`,
    [ownerId, c.platform, c.fromId, c.fromName || null, c.text.slice(0, 2000), `comment:${c.commentId}`, c.createdAt, c.postId || null]);
  return r.rows.length ? Number(r.rows[0].id) : null;
}

/** A tag / mention / story mention of the hotel → ugc_mentions (deduplicated); replay window. */
export async function storeMention(q: Q, ownerId: string, m: InboundMention, now = Date.now()): Promise<number | null> {
  if (!replayWindowOk(m.createdAt, now)) return null;
  const r = await q(`INSERT INTO ugc_mentions(owner_id,platform,external_id,kind,author_id,author_handle,media_ref,caption,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
    ON CONFLICT (owner_id,platform,external_id) DO NOTHING RETURNING id`,
    [ownerId, m.platform, m.externalId.slice(0, 300), m.kind, m.authorId, m.authorHandle.slice(0, 120), m.mediaRef?.slice(0, 1000) ?? null, m.caption.slice(0, 1000), m.createdAt]);
  return r.rows.length ? Number(r.rows[0].id) : null;
}

type MsgRow = { id: number; platform: string; senderId: string; senderName: string; body: string; kind: "dm" | "comment"; externalId: string | null; createdAt: number; leadId: number | null };
async function inboundMessage(q: Q, ownerId: string, id: number): Promise<MsgRow | null> {
  const r = (await q(`SELECT id,platform,sender_id,sender_name,body,kind,external_id,created_at,lead_id FROM social_messages WHERE owner_id=$1 AND id=$2 AND direction='in'`, [ownerId, id])).rows[0];
  if (!r) return null;
  return { id: Number(r.id), platform: String(r.platform), senderId: String(r.sender_id), senderName: String(r.sender_name ?? ""), body: String(r.body), kind: r.kind === "comment" ? "comment" : "dm", externalId: r.external_id ? String(r.external_id) : null, createdAt: Number(r.created_at), leadId: num(r.lead_id) };
}

type LeadRow = { id: number; status: string; priority: Priority; slaDueAt: number; firstResponseAt: number | null; createdAt: number; platform: string; senderId: string; sourceKind: string; intents: Intent[]; lastInboundAt: number; bookingId: number | null; assignedRole: string; assignedTo: number | null };
const leadFrom = (r: Record<string, unknown>): LeadRow => ({
  id: Number(r.id), status: String(r.status), priority: String(r.priority) as Priority, slaDueAt: Number(r.sla_due_at), firstResponseAt: num(r.first_response_at), createdAt: Number(r.created_at),
  platform: String(r.platform), senderId: String(r.sender_id), sourceKind: String(r.source_kind), intents: json<Intent[]>(r.intents_json, []), lastInboundAt: Number(r.last_inbound_at),
  bookingId: num(r.booking_id), assignedRole: String(r.assigned_role), assignedTo: num(r.assigned_to),
});
async function getLead(q: Q, ownerId: string, id: number): Promise<LeadRow | null> {
  const r = (await q(`SELECT * FROM marketing_leads WHERE owner_id=$1 AND id=$2`, [ownerId, id])).rows[0];
  return r ? leadFrom(r) : null;
}

/** The open lead of this sender, or a new one (one open lead per sender and platform — unique index). */
async function leadFor(q: Q, ownerId: string, m: MsgRow, now: number): Promise<{ lead: LeadRow; created: boolean }> {
  const find = async () => (await q(`SELECT * FROM marketing_leads WHERE owner_id=$1 AND platform=$2 AND sender_id=$3 AND status IN ('new','assigned','waiting_guest')`, [ownerId, m.platform, m.senderId])).rows[0];
  let r = await find();
  if (r) return { lead: leadFrom(r), created: false };
  const ins = await q(`INSERT INTO marketing_leads(owner_id,platform,sender_id,sender_name,source_kind,status,priority,sla_due_at,last_inbound_at,created_at,updated_at)
    VALUES($1,$2,$3,$4,$5,'new','normal',$6,$7,$8,$8) ON CONFLICT (owner_id,platform,sender_id) WHERE status IN ('new','assigned','waiting_guest') DO NOTHING RETURNING *`,
    [ownerId, m.platform, m.senderId, m.senderName.slice(0, 120), m.kind, slaDueAt("normal", m.createdAt), m.createdAt, now]);
  if (ins.rows.length) return { lead: leadFrom(ins.rows[0]), created: true };
  r = await find();
  if (!r) throw new InboxError("LEAD_RACE");
  return { lead: leadFrom(r), created: false };
}

export type ProcessResult = { leadId: number; suggestionId: number | null; decision: "auto_allowed" | "human"; reasons: string[]; autoSent: boolean; autoSendReason: string; classification: Classification };

/**
 * After an incoming message is stored: lead (create / update priority, SLA, history), intent, a reply suggestion
 * composed from tools, the pre-send checks, and — only when the activation step and environment allow it and every
 * check passes again with a second live availability check — the automatic send. Idempotent per message.
 */
export async function processInbound(q: Q, ownerId: string, messageId: number, deps: InboxDeps): Promise<ProcessResult | null> {
  const now = deps.now?.() ?? Date.now();
  const m = await inboundMessage(q, ownerId, messageId);
  if (!m) return null;
  const existing = (await q(`SELECT id,decision,human_reasons_json,status,intents_json,confidence,language,classifier FROM inbox_suggestions WHERE owner_id=$1 AND message_id=$2`, [ownerId, m.id])).rows[0];
  if (existing && m.leadId) {
    return { leadId: m.leadId, suggestionId: Number(existing.id), decision: existing.decision as ProcessResult["decision"], reasons: json<string[]>(existing.human_reasons_json, []), autoSent: existing.status === "auto_sent", autoSendReason: "ALREADY_PROCESSED",
      classification: { intents: json<Intent[]>(existing.intents_json, []), confidence: Number(existing.confidence), language: (existing.language as InboxLang | null) ?? null, injectionSuspected: false, source: existing.classifier === "ai" ? "ai" : "fallback" } };
  }
  const { lead, created } = await leadFor(q, ownerId, m, now);
  await q(`UPDATE social_messages SET lead_id=$3 WHERE owner_id=$1 AND id=$2`, [ownerId, m.id, lead.id]);
  if (created) await event(q, ownerId, lead.id, "created", { kind: "guest" }, { platform: m.platform, source: m.kind }, now);
  await event(q, ownerId, lead.id, "message_in", { kind: "guest" }, { messageId: m.id }, now);

  // 1. intent (rules always; AI only when the language is one we serve; strict validation)
  const det = classifyDeterministic(m.body, deps.today);
  let aiRaw: unknown = null;
  if (deps.classify && det.language) aiRaw = await deps.classify(m.body).catch(() => null);
  const c = mergeClassification(det, validateAiClassification(aiRaw));
  const route = routeDecision(c);
  const reasons: HumanReason[] = [...route.reasons];

  // 2. reply composed by code from the tools (facts, live availability)
  let draft: string | null = null, quoted: QuotedRoom[] = [], allowedNumbers: number[] = [], stayJson: unknown = null;
  let checks: { ok: boolean; problems: string[] } = { ok: false, problems: [] };
  if (c.language && !reasons.includes("HUMAN_INTENT") && !reasons.includes("PROMPT_INJECTION")) {
    const facts = await deps.facts();
    const wantsStay = c.intents.some((i) => i === "availability" || i === "prices" || i === "booking_link");
    const stay = wantsStay ? parseStayRequest(m.body, deps.today) : null;
    const live = stay && m.kind === "dm" ? await deps.live(stayLinkSpec(stay, c.language, m.platform, "dm", lead.id)).catch(() => null) : null;
    const composed = composeReply({ text: m.body, lang: c.language, intents: c.intents, facts, kind: m.kind, platform: m.platform, leadId: lead.id, origin: deps.origin, today: deps.today, live, stay });
    reasons.push(...composed.problems);
    if (!composed.problems.includes("NO_LIVE_AVAILABILITY")) {
      draft = composed.text; quoted = composed.quoted; allowedNumbers = composed.allowedNumbers; stayJson = composed.stay;
      checks = preSendChecks(draft, { allowedNumbers, origin: deps.origin, leadId: lead.id, liveRecheck: null });
      if (!checks.ok) reasons.push("PRE_SEND_CHECK_FAILED");
    }
  }
  const decision: "auto_allowed" | "human" = reasons.length ? "human" : "auto_allowed";
  const uniqueReasons = [...new Set(reasons)];

  // 3. lead: intents, priority, SLA (a new guest message after our reply starts a new SLA), status
  const restart = lead.status === "waiting_guest" || lead.firstResponseAt !== null;
  const priority = created || restart ? priorityFor(c.intents) : higherPriority(lead.priority, priorityFor(c.intents));
  // Before our first reply the SLA runs from the lead's first message (a higher priority only brings it forward).
  const start = created || restart ? m.createdAt : lead.slaDueAt - SLA_MINUTES[lead.priority] * 60_000;
  const due = created || restart ? slaDueAt(priority, start) : Math.min(lead.slaDueAt, slaDueAt(priority, start));
  const intents = [...new Set([...(restart ? [] : lead.intents), ...c.intents])];
  const status = leadTransition(lead.status, "guest_wrote") ?? lead.status;
  await q(`UPDATE marketing_leads SET intents_json=$3,language=$4,needs_human=$5,human_reasons_json=$6,priority=$7,sla_due_at=$8,first_response_at=CASE WHEN $9::boolean THEN NULL ELSE first_response_at END,
    last_inbound_at=GREATEST(last_inbound_at,$10),status=$11,updated_at=$12 WHERE owner_id=$1 AND id=$2`,
    [ownerId, lead.id, JSON.stringify(intents), c.language, decision === "human", JSON.stringify(uniqueReasons), priority, due, restart, m.createdAt, status, now]);
  await event(q, ownerId, lead.id, "classified", { kind: "system" }, { intents: c.intents, confidence: c.confidence, source: c.source, decision, reasons: uniqueReasons, priority }, now);

  // 4. suggestion (one per message)
  const ins = await q(`INSERT INTO inbox_suggestions(owner_id,message_id,lead_id,intents_json,confidence,language,classifier,decision,human_reasons_json,draft_text,draft_hash,facts_json,checks_json,status,created_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'suggested',$14) ON CONFLICT (owner_id,message_id) DO NOTHING RETURNING id`,
    [ownerId, m.id, lead.id, JSON.stringify(c.intents), Math.round(c.confidence * 1000) / 1000, c.language, c.source, decision, JSON.stringify(uniqueReasons), draft, draft ? sha(draft) : null,
      JSON.stringify({ quoted, allowedNumbers, stay: stayJson }), JSON.stringify(checks), now]);
  const suggestionId = ins.rows.length ? Number(ins.rows[0].id) : null;

  // 5. automatic send — only when every gate opens
  let autoSent = false, autoSendReason = decision === "human" ? "NEEDS_PERSON" : "";
  if (decision === "auto_allowed" && draft && suggestionId) {
    const gate = autoSendAllowed(await loadActivation(q, ownerId), await deps.testEnvironment().catch(() => null));
    // S7: a kill switch in the one source of truth ('all', 'inbox' or this platform) stops auto-send whatever the step.
    const killed = await inboxAutoSendKilled(q, ownerId, m.platform).catch(() => "KILL_SWITCH");
    if (killed) { gate.allowed = false; gate.reason = killed; }
    autoSendReason = gate.reason;
    const recent = Number((await q(`SELECT count(*)::int n FROM inbox_outbox WHERE owner_id=$1 AND lead_id=$2 AND mode='auto' AND created_at>$3`, [ownerId, lead.id, now - 86_400_000])).rows[0]?.n ?? 0);
    if (gate.allowed && recent >= MAX_AUTO_REPLIES_PER_DAY) autoSendReason = "TOO_MANY_AUTO_REPLIES";
    else if (gate.allowed && !deps.send) autoSendReason = "NO_SENDER";
    else if (gate.allowed) {
      const stay = stayJson as { checkIn: string; checkOut: string; adults: number; children: number } | null;
      const liveAgain = quoted.length && stay && c.language ? await deps.live(stayLinkSpec(stay, c.language, m.platform, "dm", lead.id)).catch(() => null) : null;
      const recheck = preSendChecks(draft, { allowedNumbers, origin: deps.origin, leadId: lead.id, liveRecheck: quoteStillValid(quoted, liveAgain) });
      if (!recheck.ok) {
        autoSendReason = "PRE_SEND_RECHECK_FAILED";
        await q(`UPDATE inbox_suggestions SET status='blocked',checks_json=$3 WHERE owner_id=$1 AND id=$2`, [ownerId, suggestionId, JSON.stringify(recheck)]);
        await q(`UPDATE marketing_leads SET needs_human=true,human_reasons_json=$3 WHERE owner_id=$1 AND id=$2`, [ownerId, lead.id, JSON.stringify(["PRE_SEND_CHECK_FAILED", ...recheck.problems])]);
      } else {
        const sent = await sendViaOutbox(q, ownerId, { leadId: lead.id, suggestionId, text: draft, mode: "auto", actorId: null, replyToMessageId: m.id }, deps);
        autoSent = sent.status === "sent";
        autoSendReason = autoSent ? gate.reason : `SEND_${sent.status.toUpperCase()}`;
        if (autoSent) await q(`UPDATE inbox_suggestions SET status='auto_sent',sent_text=$3,sent_at=$4 WHERE owner_id=$1 AND id=$2`, [ownerId, suggestionId, draft, now]);
      }
    }
  }
  if (!autoSent) await deps.notify?.({ kind: "needs_person", leadId: lead.id, title: m.body.slice(0, 80), reasons: decision === "human" ? uniqueReasons : [autoSendReason] }).catch(() => undefined);
  else await deps.notify?.({ kind: "auto_sent", leadId: lead.id, title: m.body.slice(0, 80) }).catch(() => undefined);
  return { leadId: lead.id, suggestionId, decision, reasons: uniqueReasons, autoSent, autoSendReason, classification: c };
}

// ───────────────────────────── sending (one send = one time) ─────────────────────────────

export type OutboxResult = { id: number; status: "sent" | "failed" | "uncertain" | "sending"; replay: boolean; error: string | null };

/**
 * The only way the inbox sends: to the person of an existing lead (they wrote first), one recipient, within the DM
 * window; written ahead as 'sending' under an idempotency key (a second call with the same key sends nothing).
 */
export async function sendViaOutbox(q: Q, ownerId: string, x: { leadId: number; suggestionId: number | null; text: string; mode: "auto" | "staff"; actorId: number | null; replyToMessageId?: number | null; idempotencyKey?: string }, deps: InboxDeps): Promise<OutboxResult> {
  const now = deps.now?.() ?? Date.now();
  const lead = await getLead(q, ownerId, x.leadId);
  if (!lead) throw new InboxError("NOT_FOUND");
  // Kill switches (lib/marketing/kill-switches.ts): 'all' stops every send, staff included; an automatic reply is also
  // stopped by 'inbox' or its platform's switch (checked again here, right before sending).
  const stopped = x.mode === "staff" ? await staffSendKilled(q, ownerId).catch(() => "KILL_SWITCH_ALL") : await inboxAutoSendKilled(q, ownerId, lead.platform).catch(() => "KILL_SWITCH");
  if (stopped) throw new InboxError(stopped);
  if (!(OPEN_LEAD_STATUSES as readonly string[]).includes(lead.status) && x.mode === "auto") throw new InboxError("LEAD_CLOSED");
  const text = String(x.text ?? "").trim();
  if (!text || text.length > 1000) throw new InboxError("INVALID_TEXT");
  // The message we answer: the given one, else the sender's latest incoming message.
  const target = (await q(`SELECT id,kind,external_id,created_at FROM social_messages WHERE owner_id=$1 AND lead_id=$2 AND direction='in'${x.replyToMessageId ? " AND id=$3" : ""} ORDER BY created_at DESC LIMIT 1`,
    x.replyToMessageId ? [ownerId, lead.id, x.replyToMessageId] : [ownerId, lead.id])).rows[0];
  if (!target) throw new InboxError("NO_INBOUND_MESSAGE");
  const kind: "dm" | "comment" = target.kind === "comment" ? "comment" : "dm";
  if (kind === "dm" && now - Number(target.created_at) > DM_WINDOW_MS) throw new InboxError("REPLY_WINDOW_CLOSED");
  if (lead.platform === "tiktok" || lead.platform === "email") throw new InboxError("MANUAL_PLATFORM");
  const replyTo = kind === "comment" ? String(target.external_id ?? "").replace(/^comment:/, "") : null;
  const key = x.idempotencyKey ?? (x.suggestionId ? `suggestion:${x.suggestionId}` : `lead:${lead.id}:${sha(text).slice(0, 24)}:${Number(target.id)}`);
  const ins = await q(`INSERT INTO inbox_outbox(owner_id,lead_id,suggestion_id,idempotency_key,platform,recipient,reply_to,body,mode,status,sent_by,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'sending',$10,$11)
    ON CONFLICT (owner_id,idempotency_key) DO NOTHING RETURNING id`, [ownerId, lead.id, x.suggestionId, key, lead.platform, lead.senderId, replyTo, text, x.mode, x.actorId, now]);
  if (!ins.rows.length) {
    const prev = (await q(`SELECT id,status,error FROM inbox_outbox WHERE owner_id=$1 AND idempotency_key=$2`, [ownerId, key])).rows[0];
    return { id: Number(prev?.id ?? 0), status: String(prev?.status ?? "sending") as OutboxResult["status"], replay: true, error: prev?.error ? String(prev.error) : null };
  }
  const id = Number(ins.rows[0].id);
  if (!deps.send) {
    await q(`UPDATE inbox_outbox SET status='failed',error='NO_SENDER',finished_at=$3 WHERE owner_id=$1 AND id=$2`, [ownerId, id, now]);
    return { id, status: "failed", replay: false, error: "NO_SENDER" };
  }
  let r: SendResult;
  try { r = await deps.send({ platform: lead.platform, recipient: lead.senderId, replyTo, kind, text }); } catch (e) { r = { ok: false, error: e instanceof Error ? e.message.slice(0, 200) : "SEND_ERROR", uncertain: true }; }
  const done = deps.now?.() ?? Date.now();
  if (!r.ok) {
    const status = r.uncertain ? "uncertain" : "failed";
    await q(`UPDATE inbox_outbox SET status=$3,error=$4,finished_at=$5 WHERE owner_id=$1 AND id=$2`, [ownerId, id, status, r.error.slice(0, 300), done]);
    await event(q, ownerId, lead.id, `send_${status}`, x.actorId ? { kind: "staff", id: x.actorId } : { kind: "system" }, { outboxId: id, error: r.error.slice(0, 200) }, done);
    if (status === "uncertain") await deps.notify?.({ kind: "send_uncertain", leadId: lead.id, title: text.slice(0, 80) }).catch(() => undefined);
    return { id, status, replay: false, error: r.error };
  }
  await q(`UPDATE inbox_outbox SET status='sent',external_id=$3,finished_at=$4 WHERE owner_id=$1 AND id=$2`, [ownerId, id, r.externalId, done]);
  await q(`INSERT INTO social_messages(owner_id,platform,sender_id,direction,body,external_id,status,sent_by,created_at,kind,lead_id,thread_ref) VALUES($1,$2,$3,'out',$4,$5,'sent',$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING`,
    [ownerId, lead.platform, lead.senderId, text, r.externalId ? `out:${r.externalId}` : null, x.actorId, done, kind === "comment" ? "comment" : null, lead.id, replyTo]);
  await q(`UPDATE social_messages SET status='answered' WHERE owner_id=$1 AND lead_id=$2 AND direction='in' AND status='new'`, [ownerId, lead.id]);
  const next = leadTransition(lead.status, "reply") ?? lead.status;
  await q(`UPDATE marketing_leads SET status=$3,first_response_at=COALESCE(first_response_at,$4),needs_human=CASE WHEN $5::boolean THEN false ELSE needs_human END,updated_at=$4 WHERE owner_id=$1 AND id=$2`, [ownerId, lead.id, next, done, x.mode === "staff"]);
  await event(q, ownerId, lead.id, x.mode === "auto" ? "auto_reply_sent" : "reply_sent", x.actorId ? { kind: "staff", id: x.actorId } : { kind: "system" }, { outboxId: id, suggestionId: x.suggestionId }, done);
  return { id, status: "sent", replay: false, error: null };
}

/**
 * Staff send (step 1: the person sends). Unchanged suggestion with quoted prices → live availability checked again
 * first (SUGGESTION_STALE if anything changed). The outcome is measured: sent unchanged vs edited.
 */
export async function staffSend(q: Q, ownerId: string, x: { leadId: number; suggestionId: number | null; text: string }, actor: Actor, deps: InboxDeps): Promise<OutboxResult & { unchanged: boolean | null }> {
  if (actor.kind !== "staff" || !(Number(actor.id) > 0)) throw new InboxError("ACTOR_NOT_PERSON");
  const lead = await getLead(q, ownerId, x.leadId);
  if (!lead) throw new InboxError("NOT_FOUND");
  let unchanged: boolean | null = null, replyTo: number | null = null;
  if (x.suggestionId) {
    const s = (await q(`SELECT id,message_id,draft_text,facts_json,status,language FROM inbox_suggestions WHERE owner_id=$1 AND id=$2 AND lead_id=$3`, [ownerId, x.suggestionId, lead.id])).rows[0];
    if (!s) throw new InboxError("NOT_FOUND");
    if (s.status !== "suggested" && s.status !== "blocked") throw new InboxError("ALREADY_DECIDED");
    replyTo = Number(s.message_id);
    unchanged = s.draft_text !== null && String(s.draft_text).trim() === x.text.trim();
    const facts = json<{ quoted: QuotedRoom[]; stay: { checkIn: string; checkOut: string; adults: number; children: number } | null }>(s.facts_json, { quoted: [], stay: null });
    if (unchanged && facts.quoted.length && facts.stay) {
      const live = await deps.live(stayLinkSpec(facts.stay, (s.language as InboxLang) ?? "en", lead.platform, "dm", lead.id)).catch(() => null);
      if (!quoteStillValid(facts.quoted, live)) throw new InboxError("SUGGESTION_STALE");
    }
  }
  const r = await sendViaOutbox(q, ownerId, { leadId: lead.id, suggestionId: x.suggestionId, text: x.text, mode: "staff", actorId: actor.id, replyToMessageId: replyTo }, deps);
  if (r.status === "sent" && x.suggestionId && !r.replay) {
    const now = deps.now?.() ?? Date.now();
    await q(`UPDATE inbox_suggestions SET status=$3,sent_text=$4,sent_by=$5,sent_at=$6 WHERE owner_id=$1 AND id=$2`, [ownerId, x.suggestionId, unchanged ? "sent_unchanged" : "sent_edited", x.text.trim(), actor.id, now]);
  }
  return { ...r, unchanged };
}

export async function discardSuggestion(q: Q, ownerId: string, suggestionId: number, actor: Actor, now = Date.now()) {
  if (actor.kind !== "staff" || !(Number(actor.id) > 0)) throw new InboxError("ACTOR_NOT_PERSON");
  const r = await q(`UPDATE inbox_suggestions SET status='discarded',sent_by=$3,sent_at=$4 WHERE owner_id=$1 AND id=$2 AND status IN ('suggested','blocked') RETURNING lead_id`, [ownerId, suggestionId, actor.id, now]);
  if (!r.rows.length) throw new InboxError("ALREADY_DECIDED");
  await event(q, ownerId, Number(r.rows[0].lead_id), "suggestion_discarded", { kind: "staff", id: actor.id }, { suggestionId }, now);
}

/** Step-1 measurement: how many suggestions people sent unchanged, edited or discarded (and auto-sent / blocked). */
export async function suggestionStats(q: Q, ownerId: string, sinceMs: number) {
  const rows = (await q(`SELECT status,count(*)::int n FROM inbox_suggestions WHERE owner_id=$1 AND created_at>=$2 AND draft_text IS NOT NULL GROUP BY status`, [ownerId, sinceMs])).rows;
  const by = { suggested: 0, sent_unchanged: 0, sent_edited: 0, discarded: 0, auto_sent: 0, blocked: 0 };
  for (const r of rows) if (String(r.status) in by) by[String(r.status) as keyof typeof by] = Number(r.n);
  const decided = by.sent_unchanged + by.sent_edited;
  return { ...by, unchangedPercent: decided ? Math.round((by.sent_unchanged / decided) * 1000) / 10 : null, sample: decided };
}

// ───────────────────────────── leads ─────────────────────────────

/** Assign to reception (any reception user, or a named staff user of this owner) or escalate to the owner. */
export async function assignLead(q: Q, ownerId: string, leadId: number, to: { role: "reception" | "owner"; userId: number | null }, actor: Actor, now = Date.now()) {
  if (actor.kind !== "staff" || !(Number(actor.id) > 0)) throw new InboxError("ACTOR_NOT_PERSON");
  const lead = await getLead(q, ownerId, leadId);
  if (!lead) throw new InboxError("NOT_FOUND");
  const next = leadTransition(lead.status, "assign");
  if (!next) throw new InboxError("INVALID_TRANSITION");
  if (to.userId !== null && !(await q(`SELECT 1 FROM pms_staff_users WHERE owner_id=$1 AND id=$2 AND active=1`, [ownerId, to.userId])).rows.length) throw new InboxError("UNKNOWN_USER");
  await q(`UPDATE marketing_leads SET status=$3,assigned_role=$4,assigned_to=$5,updated_at=$6 WHERE owner_id=$1 AND id=$2`, [ownerId, leadId, next, to.role, to.userId, now]);
  await event(q, ownerId, leadId, "assigned", { kind: "staff", id: actor.id }, { role: to.role, userId: to.userId }, now);
}

export async function setLeadStatus(q: Q, ownerId: string, leadId: number, action: Extract<LeadAction, "won" | "lost" | "close" | "reopen">, actor: Actor, note = "", now = Date.now()) {
  if (actor.kind !== "staff" || !(Number(actor.id) > 0)) throw new InboxError("ACTOR_NOT_PERSON");
  const lead = await getLead(q, ownerId, leadId);
  if (!lead) throw new InboxError("NOT_FOUND");
  const next = leadTransition(lead.status, action);
  if (!next) throw new InboxError("INVALID_TRANSITION");
  if (action === "reopen" && (await q(`SELECT 1 FROM marketing_leads WHERE owner_id=$1 AND platform=$2 AND sender_id=$3 AND status IN ('new','assigned','waiting_guest')`, [ownerId, lead.platform, lead.senderId])).rows.length) throw new InboxError("ANOTHER_OPEN_LEAD");
  await q(`UPDATE marketing_leads SET status=$3,updated_at=$4 WHERE owner_id=$1 AND id=$2`, [ownerId, leadId, next, now]);
  await event(q, ownerId, leadId, `status_${next}`, { kind: "staff", id: actor.id }, { note: String(note).slice(0, 300) }, now);
}

/**
 * Lead → booking: bookings whose S3 attribution carries `lead_id = L<id>` (from the inbox link) are linked to that
 * lead, which becomes «won». Read-only towards bookings.
 */
export async function syncLeadBookings(q: Q, ownerId: string, now = Date.now()): Promise<number> {
  const rows = (await q(`SELECT b.id,b.lead_id FROM bookings b WHERE b.owner_id=$1 AND b.lead_id ~ '^L[0-9]{1,15}$' AND b.status<>'cancelled'
    AND NOT EXISTS (SELECT 1 FROM marketing_leads l WHERE l.owner_id=b.owner_id AND l.booking_id=b.id) ORDER BY b.id LIMIT 200`, [ownerId])).rows;
  let linked = 0;
  for (const b of rows) {
    const leadId = Number(String(b.lead_id).slice(1));
    const r = await q(`UPDATE marketing_leads SET booking_id=$3,status='won',updated_at=$4 WHERE owner_id=$1 AND id=$2 AND booking_id IS NULL RETURNING id`, [ownerId, leadId, Number(b.id), now]);
    if (!r.rows.length) continue;
    await event(q, ownerId, leadId, "booking_linked", { kind: "system" }, { bookingId: Number(b.id) }, now);
    linked++;
  }
  return linked;
}

export type LeadView = {
  id: number; ref: string; platform: string; senderName: string; sourceKind: string; status: string; priority: Priority; assignedRole: string; assignedTo: number | null;
  intents: Intent[]; language: string | null; needsHuman: boolean; humanReasons: string[]; slaDueAt: number; sla: ReturnType<typeof slaState>;
  lastInboundAt: number; bookingId: number | null; lastMessage: string; suggestion: { id: number; draft: string | null; status: string; decision: string; reasons: string[] } | null; createdAt: number;
};

/** The inbox queue: open leads first (SLA order), then the latest closed ones. Lead → booking links are synced first. */
export async function listInbox(q: Q, ownerId: string, now = Date.now(), limit = 100): Promise<LeadView[]> {
  await syncLeadBookings(q, ownerId, now);
  const r = await q(`SELECT l.*,
      (SELECT body FROM social_messages m WHERE m.owner_id=l.owner_id AND m.lead_id=l.id AND m.direction='in' ORDER BY m.created_at DESC LIMIT 1) AS last_message,
      (SELECT row_to_json(t) FROM (SELECT x.id,x.draft_text,x.status,x.decision,x.human_reasons_json FROM inbox_suggestions x WHERE x.owner_id=l.owner_id AND x.lead_id=l.id ORDER BY x.id DESC LIMIT 1) t)::text AS suggestion
    FROM marketing_leads l WHERE l.owner_id=$1 ORDER BY (l.status IN ('new','assigned','waiting_guest')) DESC, CASE WHEN l.status IN ('new','assigned') THEN l.sla_due_at ELSE NULL END ASC NULLS LAST, l.updated_at DESC LIMIT $2`, [ownerId, limit]);
  return r.rows.map((x) => {
    const l = leadFrom(x);
    const s = json<{ id: number; draft_text: string | null; status: string; decision: string; human_reasons_json: string } | null>(x.suggestion, null);
    return {
      id: l.id, ref: `L${l.id}`, platform: l.platform, senderName: String(x.sender_name ?? ""), sourceKind: l.sourceKind, status: l.status, priority: l.priority, assignedRole: l.assignedRole, assignedTo: l.assignedTo,
      intents: l.intents, language: x.language ? String(x.language) : null, needsHuman: x.needs_human === true, humanReasons: json<string[]>(x.human_reasons_json, []),
      slaDueAt: l.slaDueAt, sla: slaState(l, now), lastInboundAt: l.lastInboundAt, bookingId: l.bookingId, lastMessage: String(x.last_message ?? "").slice(0, 500),
      suggestion: s ? { id: Number(s.id), draft: s.draft_text, status: s.status, decision: s.decision, reasons: json<string[]>(s.human_reasons_json, []) } : null, createdAt: l.createdAt,
    };
  });
}

/** One lead with its whole conversation, suggestions and history. */
export async function leadDetail(q: Q, ownerId: string, leadId: number) {
  const lead = await getLead(q, ownerId, leadId);
  if (!lead) return null;
  const [messages, events, suggestions] = await Promise.all([
    q(`SELECT id,direction,kind,body,created_at,status FROM social_messages WHERE owner_id=$1 AND lead_id=$2 ORDER BY created_at,id`, [ownerId, leadId]),
    q(`SELECT e.kind,e.actor_kind,e.actor_id,e.detail_json,e.created_at,u.display_name FROM marketing_lead_events e LEFT JOIN pms_staff_users u ON u.owner_id=e.owner_id AND u.id=e.actor_id WHERE e.owner_id=$1 AND e.lead_id=$2 ORDER BY e.created_at,e.id`, [ownerId, leadId]),
    q(`SELECT id,message_id,intents_json,confidence,classifier,decision,human_reasons_json,draft_text,status,created_at FROM inbox_suggestions WHERE owner_id=$1 AND lead_id=$2 ORDER BY id`, [ownerId, leadId]),
  ]);
  return {
    lead,
    messages: messages.rows.map((m) => ({ id: Number(m.id), direction: String(m.direction), kind: m.kind ? String(m.kind) : "dm", body: String(m.body), at: Number(m.created_at), status: String(m.status) })),
    history: events.rows.map((e) => ({ kind: String(e.kind), actorKind: String(e.actor_kind), actor: e.display_name ? String(e.display_name) : null, detail: json<Record<string, unknown>>(e.detail_json, {}), at: Number(e.created_at) })),
    suggestions: suggestions.rows.map((s) => ({ id: Number(s.id), messageId: Number(s.message_id), intents: json<Intent[]>(s.intents_json, []), confidence: Number(s.confidence), classifier: String(s.classifier), decision: String(s.decision), reasons: json<string[]>(s.human_reasons_json, []), draft: s.draft_text ? String(s.draft_text) : null, status: String(s.status), at: Number(s.created_at) })),
  };
}

// ───────────────────────────── activation (3 steps) ─────────────────────────────

/** Current step; the production approval counts only while its approver is still an active owner. */
export async function loadActivation(q: Q, ownerId: string): Promise<InboxActivation> {
  const r = (await q(`SELECT s.activation_step,s.production_approved_by,s.production_approved_at,s.production_approval_text,u.role AS approver_role,u.active AS approver_active
    FROM inbox_settings s LEFT JOIN pms_staff_users u ON u.owner_id=s.owner_id AND u.id=s.production_approved_by WHERE s.owner_id=$1`, [ownerId])).rows[0];
  if (!r) return { ...DEFAULT_ACTIVATION };
  const step = Number(r.activation_step);
  return {
    step: (step === 2 || step === 3 ? step : 1) as ActivationStep, productionApprovedBy: num(r.production_approved_by), productionApprovedAt: num(r.production_approved_at),
    productionApprovalText: r.production_approval_text ? String(r.production_approval_text) : null, productionApproverRole: Number(r.approver_active) === 1 && r.approver_role ? String(r.approver_role) : null,
  };
}

/**
 * Change the step. Lowering (back to suggestions) = stopping; raising to 2 = owner, pms-test only; raising to 3 = owner
 * with a fresh verification (step-up) and the exact approval sentence — recorded with who and when. Without those the
 * database CHECK also refuses step 3, so no code path can switch production on by itself.
 */
export async function setActivation(q: Q, ownerId: string, x: { to: number; actor: { id: number; role: string; mayApprove: boolean; mayStop: boolean }; stepUpVerified: boolean; confirmationText?: string | null }, testEnvironment: boolean | null, now = Date.now()): Promise<InboxActivation> {
  const cur = await loadActivation(q, ownerId);
  const errors = validateStepChange({ to: x.to, actorRole: x.actor.role, mayApprove: x.actor.mayApprove, mayStop: x.actor.mayStop, stepUpVerified: x.stepUpVerified, confirmationText: x.confirmationText, testEnvironment, current: cur.step });
  if (errors.length) throw new InboxError(errors[0], errors);
  if (x.to === 3) {
    const who = (await q(`SELECT role FROM pms_staff_users WHERE owner_id=$1 AND id=$2 AND active=1`, [ownerId, x.actor.id])).rows[0];
    if (!who || who.role !== "owner") throw new InboxError("OWNER_ONLY");
  }
  const flag = x.to === 3 ? [x.actor.id, now, String(x.confirmationText).trim()] : [null, null, null];
  await q(`INSERT INTO inbox_settings(owner_id,activation_step,production_approved_by,production_approved_at,production_approval_text,updated_by,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7)
    ON CONFLICT (owner_id) DO UPDATE SET activation_step=$2,production_approved_by=$3,production_approved_at=$4,production_approval_text=$5,updated_by=$6,updated_at=$7`,
    [ownerId, x.to, ...flag, x.actor.id, now]);
  return loadActivation(q, ownerId);
}

/** For the existing booking-message auto reply (ai_auto_reply): the same activation gate (plan S6, step 3). */
export async function inboxAutoSendGate(q: Q, ownerId: string, testEnvironment: boolean | null, channel = "email") {
  // S7: the booking-message auto reply is stopped by the master kill switch ('all'), the 'inbox' channel, or its own
  // channel — 'email' (it reaches the guest as an e-mail copy + app notification).
  const killed = await inboxAutoSendKilled(q, ownerId, channel).catch(() => "KILL_SWITCH");
  if (killed) return { allowed: false, reason: killed };
  return autoSendAllowed(await loadActivation(q, ownerId), testEnvironment);
}

// ───────────────────────────── reviews ─────────────────────────────

export type ReviewInput = { source: "feedback"; reviewRequestId: number } | { source: "manual"; ref: string; rating: number | null; text: string; lang: string };

/** Topics + a PII-free draft reply; critical ones are escalated (reception + owner). Idempotent per source item. */
export async function analyzeReview(q: Q, ownerId: string, input: ReviewInput, actor: Actor, deps: Pick<InboxDeps, "notify" | "now">) {
  const now = deps.now?.() ?? Date.now();
  let rating: number | null, text: string, lang: string, ref: string;
  if (input.source === "feedback") {
    const r = (await q(`SELECT rr.id,rr.rating,rr.comment,b.guest_language FROM review_requests rr LEFT JOIN bookings b ON b.owner_id=rr.owner_id AND b.id=rr.booking_id WHERE rr.owner_id=$1 AND rr.id=$2`, [ownerId, input.reviewRequestId])).rows[0];
    if (!r) throw new InboxError("NOT_FOUND");
    rating = num(r.rating); text = String(r.comment ?? ""); lang = String(r.guest_language ?? "") === "el" ? "el" : "en"; ref = String(r.id);
  } else {
    rating = input.rating; text = String(input.text ?? "").slice(0, 5000); lang = input.lang === "el" ? "el" : "en"; ref = String(input.ref).trim().slice(0, 120);
    if (!ref || !text.trim()) throw new InboxError("INVALID_INPUT");
  }
  const topics = detectReviewTopics(text);
  const critical = reviewCritical(rating, text);
  const draft = draftReviewReply({ lang, rating, topics });
  if (findPii(draft).length) throw new InboxError("PII_IN_DRAFT");
  const ins = await q(`INSERT INTO marketing_review_drafts(owner_id,source,source_ref,rating,language,topics_json,critical,draft_reply,created_by,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
    ON CONFLICT (owner_id,source,source_ref) DO NOTHING RETURNING id`, [ownerId, input.source, ref, rating, lang, JSON.stringify(topics), critical, draft, actor.kind === "staff" ? actor.id : null, now]);
  const row = (await q(`SELECT * FROM marketing_review_drafts WHERE owner_id=$1 AND source=$2 AND source_ref=$3`, [ownerId, input.source, ref])).rows[0];
  if (ins.rows.length && critical) await deps.notify?.({ kind: "critical_review", reviewId: Number(row.id), title: `${rating ?? "?"}★ ${topics.map((t) => t.topic).join(", ")}`, toOwner: true }).catch(() => undefined);
  return reviewView(row);
}

const reviewView = (r: Record<string, unknown>) => ({
  id: Number(r.id), source: String(r.source), sourceRef: String(r.source_ref), rating: num(r.rating), language: String(r.language), topics: json<{ topic: string; sentiment: string }[]>(r.topics_json, []),
  critical: r.critical === true, draft: String(r.draft_reply), status: String(r.status), createdAt: Number(r.created_at),
});

/** Rated private feedback with a comment that has no draft yet → drafts (at most 50 per run). */
export async function importFeedbackReviews(q: Q, ownerId: string, actor: Actor, deps: Pick<InboxDeps, "notify" | "now">) {
  const rows = (await q(`SELECT rr.id FROM review_requests rr WHERE rr.owner_id=$1 AND rr.rating IS NOT NULL AND COALESCE(rr.comment,'')<>''
    AND NOT EXISTS (SELECT 1 FROM marketing_review_drafts d WHERE d.owner_id=rr.owner_id AND d.source='feedback' AND d.source_ref=rr.id::text) ORDER BY rr.id LIMIT 50`, [ownerId])).rows;
  for (const r of rows) await analyzeReview(q, ownerId, { source: "feedback", reviewRequestId: Number(r.id) }, actor, deps);
  return rows.length;
}

export async function listReviewDrafts(q: Q, ownerId: string, limit = 50) {
  return (await q(`SELECT * FROM marketing_review_drafts WHERE owner_id=$1 ORDER BY (status='draft') DESC, critical DESC, id DESC LIMIT $2`, [ownerId, limit])).rows.map(reviewView);
}

/** A person approves (optionally edited — still checked for personal data) or discards a review reply draft. */
export async function decideReviewDraft(q: Q, ownerId: string, id: number, x: { approve: boolean; text?: string | null }, actor: Actor, now = Date.now()) {
  if (actor.kind !== "staff" || !(Number(actor.id) > 0)) throw new InboxError("ACTOR_NOT_PERSON");
  const text = x.text?.trim();
  if (x.approve && text && findPii(text).length) throw new InboxError("PII_IN_DRAFT", findPii(text));
  const r = await q(`UPDATE marketing_review_drafts SET status=$3,draft_reply=COALESCE($4,draft_reply),decided_by=$5,decided_at=$6 WHERE owner_id=$1 AND id=$2 AND status='draft' RETURNING *`,
    [ownerId, id, x.approve ? "approved" : "discarded", x.approve && text ? text.slice(0, 2000) : null, actor.id, now]);
  if (!r.rows.length) throw new InboxError("ALREADY_DECIDED");
  return reviewView(r.rows[0]);
}

// ───────────────────────────── UGC ─────────────────────────────

const ugcView = (r: Record<string, unknown>) => ({
  id: Number(r.id), platform: String(r.platform), externalId: String(r.external_id), kind: String(r.kind), authorHandle: String(r.author_handle ?? ""), mediaRef: r.media_ref ? String(r.media_ref) : null,
  permalink: r.permalink ? String(r.permalink) : null, caption: String(r.caption ?? ""), permissionStatus: String(r.permission_status), assetId: num(r.asset_id), createdAt: Number(r.created_at),
});
export async function listUgc(q: Q, ownerId: string, limit = 100) {
  return (await q(`SELECT * FROM ugc_mentions WHERE owner_id=$1 ORDER BY id DESC LIMIT $2`, [ownerId, limit])).rows.map(ugcView);
}

/** Mark the reuse request as asked and return the text for the person to send (to the creator who mentioned us). */
export async function requestUgcPermission(q: Q, ownerId: string, id: number, lang: string, actor: Actor, now = Date.now()) {
  if (actor.kind !== "staff" || !(Number(actor.id) > 0)) throw new InboxError("ACTOR_NOT_PERSON");
  const cur = (await q(`SELECT * FROM ugc_mentions WHERE owner_id=$1 AND id=$2`, [ownerId, id])).rows[0];
  if (!cur) throw new InboxError("NOT_FOUND");
  const next = ugcTransition(String(cur.permission_status), "request");
  if (!next) throw new InboxError("INVALID_TRANSITION");
  await q(`UPDATE ugc_mentions SET permission_status=$3,requested_by=$4,requested_at=$5 WHERE owner_id=$1 AND id=$2 AND permission_status=$6`, [ownerId, id, next, actor.id, now, cur.permission_status]);
  return { text: ugcPermissionRequestText(lang, String(cur.author_handle ?? "")) };
}

/**
 * The creator's answer, recorded by a person with the evidence (e.g. «replied YES in DM on 12/12»). Granted + the file →
 * S2 asset PENDING_RIGHTS (the rights themselves are still confirmed on the assets page).
 */
export async function answerUgcPermission(q: Q, ownerId: string, id: number, x: { granted: boolean; evidence: string; dataUrl?: string | null; title?: string }, actor: Actor, now = Date.now()) {
  if (actor.kind !== "staff" || !(Number(actor.id) > 0)) throw new InboxError("ACTOR_NOT_PERSON");
  const cur = (await q(`SELECT * FROM ugc_mentions WHERE owner_id=$1 AND id=$2`, [ownerId, id])).rows[0];
  if (!cur) throw new InboxError("NOT_FOUND");
  const next = ugcTransition(String(cur.permission_status), x.granted ? "grant" : "decline");
  if (!next) throw new InboxError("INVALID_TRANSITION");
  const evidence = String(x.evidence ?? "").trim().slice(0, 500);
  if (x.granted && !evidence) throw new InboxError("EVIDENCE_REQUIRED");
  let assetId: number | null = null;
  if (x.granted && x.dataUrl) {
    const a = await registerUgcAsset(q, ownerId, actor, {
      title: x.title?.trim() || `UGC ${cur.author_handle ? `@${String(cur.author_handle).replace(/^@/, "")}` : String(cur.platform)}`, dataUrl: x.dataUrl,
      ugcRef: `ugc:${String(cur.platform)}:${String(cur.id)}`, ugc: { platform: String(cur.platform), handle: String(cur.author_handle ?? ""), permalink: String(cur.permalink ?? ""), evidence },
    }, now);
    assetId = a.id;
  }
  await q(`UPDATE ugc_mentions SET permission_status=$3,answered_by=$4,answered_at=$5,permission_evidence=$6,asset_id=$7 WHERE owner_id=$1 AND id=$2 AND permission_status='requested'`, [ownerId, id, next, actor.id, now, evidence, assetId]);
  return ugcView((await q(`SELECT * FROM ugc_mentions WHERE owner_id=$1 AND id=$2`, [ownerId, id])).rows[0]);
}
