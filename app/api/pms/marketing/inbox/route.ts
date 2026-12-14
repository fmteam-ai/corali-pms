// Social Manager S6 — Social Inbox API. Every action needs marketing.inbox (reception has it), is scoped to the user's
// owner_id and recorded in audit_logs (audited). Replies go only to people who wrote first (an existing lead), one at a
// time; there is no bulk send and no way to start a conversation. The activation step: lowering = stop (approve or kill
// switch); step 2 = owner in pms-test; step 3 = owner + fresh verification (step-up) + the exact approval sentence.
import { z } from "zod";
import { audited } from "@/lib/audit";
import { currentUser, forbidden, requireApiUser } from "@/lib/auth";
import { withTransaction } from "@/lib/db";
import { testEnvironment } from "@/lib/provider-connections";
import { can } from "@/lib/security/permissions";
import { assertTrustedOrigin } from "@/lib/security/origin";
import { verifyStepUp } from "@/lib/step-up";
import type { Actor } from "@/lib/marketing/assets-core";
import { AssetError } from "@/lib/marketing/assets";
import {
  InboxError, analyzeReview, answerUgcPermission, assignLead, decideReviewDraft, discardSuggestion, importFeedbackReviews, leadDetail, requestUgcPermission,
  setActivation, setLeadStatus, staffSend, type Q,
} from "@/lib/marketing/inbox";
import { inboxDeps, inboxQuery, inboxState } from "@/lib/marketing/inbox-service";

const id = z.number().int().positive();
const input = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("send"), leadId: id, suggestionId: id.nullable().default(null), text: z.string().trim().min(1).max(1000) }),
  z.strictObject({ action: z.literal("discard"), suggestionId: id }),
  z.strictObject({ action: z.literal("assign"), leadId: id, role: z.enum(["reception", "owner"]), userId: id.nullable().default(null) }),
  z.strictObject({ action: z.literal("status"), leadId: id, to: z.enum(["won", "lost", "close", "reopen"]), note: z.string().trim().max(300).default("") }),
  z.strictObject({ action: z.literal("activation"), step: z.number().int().min(1).max(3), confirmationText: z.string().trim().max(200).optional(), stepUp: z.strictObject({ password: z.string().max(200), code: z.string().max(20).optional() }).optional() }),
  z.strictObject({ action: z.literal("review_analyze"), ref: z.string().trim().min(1).max(120), rating: z.number().int().min(1).max(5).nullable(), text: z.string().trim().min(1).max(5000), lang: z.enum(["el", "en"]).default("en") }),
  z.strictObject({ action: z.literal("review_import") }),
  z.strictObject({ action: z.literal("review_decide"), id, approve: z.boolean(), text: z.string().trim().max(2000).nullable().default(null) }),
  z.strictObject({ action: z.literal("ugc_request"), id, lang: z.enum(["el", "en"]).default("en") }),
  z.strictObject({ action: z.literal("ugc_answer"), id, granted: z.boolean(), evidence: z.string().trim().max(500).default(""), dataUrl: z.string().max(3_500_000).nullable().default(null), title: z.string().trim().max(200).optional() }),
]);

function fail(e: unknown) {
  if (e instanceof z.ZodError) return Response.json({ ok: false, error: "INVALID_INPUT" }, { status: 400 });
  if (e instanceof InboxError || e instanceof AssetError) {
    const status = e.code === "NOT_FOUND" ? 404 : /^(ALREADY_DECIDED|INVALID_TRANSITION|SUGGESTION_STALE|REPLY_WINDOW_CLOSED|ANOTHER_OPEN_LEAD|ALREADY_REGISTERED)$/.test(e.code) ? 409 : /^(OWNER_ONLY|NOT_ALLOWED|STEP_UP_REQUIRED|STEP2_TEST_ONLY)$/.test(e.code) ? 403 : 400;
    return Response.json({ ok: false, error: e.code, errors: e.details }, { status });
  }
  if (e instanceof Error && e.message === "UNTRUSTED_ORIGIN") return Response.json({ ok: false, error: "FORBIDDEN" }, { status: 403 });
  console.error("marketing inbox", e);
  return Response.json({ ok: false, error: "SAVE_FAILED" }, { status: 500 });
}

export async function GET(request: Request) {
  const u = await requireApiUser("marketing.inbox");
  if (u instanceof Response) return u;
  try {
    const lead = Number(new URL(request.url).searchParams.get("lead"));
    if (Number.isInteger(lead) && lead > 0) {
      const d = await leadDetail(inboxQuery, u.ownerId, lead);
      return d ? Response.json({ ok: true, detail: d }) : Response.json({ ok: false, error: "NOT_FOUND" }, { status: 404 });
    }
    return Response.json({ ok: true, ...(await inboxState(u.ownerId)) });
  } catch (e) { return fail(e); }
}

async function handlePOST(request: Request) {
  const u = await currentUser();
  if (!u) return Response.json({ ok: false, error: "UNAUTHENTICATED" }, { status: 401 });
  try {
    assertTrustedOrigin(request);
    const x = input.parse(await request.json());
    const may = (p: Parameters<typeof can>[1]) => can(u.role, p, u.permissions);
    if (x.action === "activation" ? !(may("marketing.approve") || may("marketing.killswitch")) : !may("marketing.inbox")) return forbidden(u, x.action === "activation" ? "marketing.approve" : "marketing.inbox", `marketing.inbox.${x.action}`);
    if (x.action === "ugc_answer" && x.dataUrl && !may("marketing.draft")) return forbidden(u, "marketing.draft", "marketing.inbox.ugc_asset");
    const actor: Actor = { kind: "staff", id: u.id };
    const tx = <T,>(work: (q: Q) => Promise<T>) => withTransaction((c) => work((sql, params) => c.query(sql, params) as Promise<{ rows: Record<string, unknown>[] }>));
    const deps = inboxDeps(u.ownerId);
    let extra: Record<string, unknown> = {};
    if (x.action === "send") {
      // Not in a transaction: the outbox row must survive whatever the platform call does (one send = one time).
      const r = await staffSend(inboxQuery, u.ownerId, { leadId: x.leadId, suggestionId: x.suggestionId, text: x.text }, actor, deps);
      if (r.status !== "sent") return Response.json({ ok: false, error: r.status === "uncertain" ? "SEND_UNCERTAIN" : "SEND_FAILED", detail: r.error }, { status: 502 });
      extra = { unchanged: r.unchanged };
    } else if (x.action === "discard") await discardSuggestion(inboxQuery, u.ownerId, x.suggestionId, actor);
    else if (x.action === "assign") await tx((q) => assignLead(q, u.ownerId, x.leadId, { role: x.role, userId: x.userId }, actor));
    else if (x.action === "status") await tx((q) => setLeadStatus(q, u.ownerId, x.leadId, x.to, actor, x.note));
    else if (x.action === "activation") {
      const why = x.step === 3 ? await verifyStepUp(u.ownerId, u.id, "marketing.inbox.production", x.stepUp, { requireSecondFactor: false }) : "STEP_UP_REQUIRED";
      // Review 2, finding 4: a specific verification answer (wrong password / 2FA, code already used, locked) is passed
      // on, so the page can say «wait for the next code» instead of a bare «verification needed».
      if (x.step === 3 && why && why !== "STEP_UP_REQUIRED") return Response.json({ ok: false, error: why }, { status: why === "STEP_UP_LOCKED" ? 429 : 403 });
      const stepUpVerified = why === null;
      await setActivation(inboxQuery, u.ownerId, { to: x.step, actor: { id: u.id, role: u.role, mayApprove: may("marketing.approve"), mayStop: may("marketing.killswitch") }, stepUpVerified, confirmationText: x.confirmationText }, await testEnvironment(u.ownerId));
    } else if (x.action === "review_analyze") extra = { review: await analyzeReview(inboxQuery, u.ownerId, { source: "manual", ref: x.ref, rating: x.rating, text: x.text, lang: x.lang }, actor, deps) };
    else if (x.action === "review_import") extra = { imported: await importFeedbackReviews(inboxQuery, u.ownerId, actor, deps) };
    else if (x.action === "review_decide") extra = { review: await decideReviewDraft(inboxQuery, u.ownerId, x.id, { approve: x.approve, text: x.text }, actor) };
    else if (x.action === "ugc_request") extra = await tx((q) => requestUgcPermission(q, u.ownerId, x.id, x.lang, actor));
    // «ugcAnswer», not «ugc»: inboxState's ugc list below would overwrite it (route contract audit).
    else extra = { ugcAnswer: await tx((q) => answerUgcPermission(q, u.ownerId, x.id, { granted: x.granted, evidence: x.evidence, dataUrl: x.dataUrl, title: x.title }, actor)) };
    return Response.json({ ok: true, ...extra, ...(await inboxState(u.ownerId)) });
  } catch (e) {
    return fail(e);
  }
}

// File data and the step-up password never go into the audit log.
export const POST = audited("marketing_inbox", handlePOST, { redact: (b) => ({ ...b, dataUrl: b.dataUrl ? "[file]" : undefined, stepUp: b.stepUp ? "[verification]" : undefined }) });
