import { audited, recordAudit } from "@/lib/audit";
import { CONFIRMED_SKIP_NOTE, confirmedArrivalSql } from "../../../../scripts/journey-core.mjs";
import { automationSnapshot } from "@/lib/audit-snapshots";
import { savedEventFlags } from "@/lib/automation-event-flags";
import { z } from "zod";
import { requireApiUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { assertTrustedOrigin } from "@/lib/security/origin";
import { bookingLanguages } from "@/lib/booking-i18n";
import { historyFilter, historyPage, historyQuery } from "@/lib/delivery-history";
import { messageEvents, requiredVariables, withDefaultTemplates, type MessageEvent } from "@/lib/message-templates";

const template = z.object({ subject: z.string().trim().min(3).max(200), body: z.string().trim().min(10).max(4000), whatsappTemplate: z.string().trim().max(120).regex(/^[a-z0-9_]*$/) });
const localized = z.object({ el: template, en: template, fr: template, de: template, it: template, es: template });
const templates = z.object(Object.fromEntries(messageEvents.map((e) => [e, localized])) as Record<MessageEvent, typeof localized>);
const eventFlags = z.object(Object.fromEntries(messageEvents.map((e) => [e, z.boolean()])) as Record<MessageEvent, z.ZodBoolean>);
const publicUrl = z.union([z.url().startsWith("https://"), z.literal("")]);
const hour = z.number().int().min(0).max(23);
const input = z.object({
  enabled: z.boolean(), emailEnabled: z.boolean(), whatsappEnabled: z.boolean(),
  checkinDaysBefore: z.number().int().min(1).max(30), balanceDaysBeforeCheckout: z.number().int().min(0).max(30), reviewDaysAfterCheckout: z.number().int().min(1).max(30),
  sendHour: hour, preArrivalHour: hour.default(15), welcomeHour: hour.default(16), preDepartureHour: hour.default(18),
  reviewUrl: publicUrl, tripadvisorUrl: publicUrl.default(""),
  events: eventFlags, templates,
});

const defaultEvents: Record<MessageEvent, boolean> = { confirmation: true, pre_arrival: true, checkin: true, welcome: true, instay: false, balance: true, pre_departure: true, review: false, payment_failed: true, cancellation: true, modification: true };

export async function GET(request?: Request) {
  const u = await requireApiUser("integrations.read");
  if (u instanceof Response) return u;
  // owner 27/12/2026: the delivery history — the last 7 days by default, from–to (Athens days) and a booking
  // reference for older ones, filtered here with a row limit (`more` says there are more rows)
  const params = new URL(request?.url ?? "http://localhost/").searchParams;
  const filter = historyFilter(params);
  const hq = historyQuery(u.ownerId, filter);
  if (params.get("history") === "1") {
    const rows = (await db().query(hq.sql, hq.params)).rows;
    return Response.json({ ok: true, filter, ...historyPage(rows, filter.limit) });
  }
  const [row, historyRows] = await Promise.all([
    db().query(`SELECT * FROM message_automation_settings WHERE owner_id=$1`, [u.ownerId]),
    db().query(hq.sql, hq.params),
  ]);
  const page = historyPage(historyRows.rows, filter.limit);
  const s = row.rows[0];
  const parse = (v: string, fallback: unknown) => { try { return JSON.parse(v); } catch { return fallback; } };
  const settings = s
    ? {
        enabled: Boolean(Number(s.enabled)), emailEnabled: Boolean(Number(s.email_enabled)), whatsappEnabled: Boolean(Number(s.whatsapp_enabled)),
        checkinDaysBefore: Number(s.checkin_days_before), balanceDaysBeforeCheckout: Number(s.balance_days_before_checkout), reviewDaysAfterCheckout: Number(s.review_days_after_checkout),
        sendHour: Number(s.send_hour), preArrivalHour: Number(s.pre_arrival_hour ?? 15), welcomeHour: Number(s.welcome_hour ?? 16), preDepartureHour: Number(s.pre_departure_hour ?? 18),
        reviewUrl: s.review_url, tripadvisorUrl: s.tripadvisor_url ?? "",
        events: savedEventFlags(parse(s.events_json, {}), Number(s.enabled) === 1, defaultEvents), templates: withDefaultTemplates(parse(s.templates_json, {})),
      }
    : { enabled: false, emailEnabled: true, whatsappEnabled: false, checkinDaysBefore: 3, balanceDaysBeforeCheckout: 1, reviewDaysAfterCheckout: 2, sendHour: 10, preArrivalHour: 15, welcomeHour: 16, preDepartureHour: 18, reviewUrl: "", tripadvisorUrl: "", events: defaultEvents, templates: withDefaultTemplates({}) };
  return Response.json({ ok: true, settings, filter, ...page });
}

async function handlePUT(request: Request) {
  const u = await requireApiUser("integrations.write");
  if (u instanceof Response) return u;
  try {
    assertTrustedOrigin(request);
    const i = input.parse(await request.json());
    if (i.enabled && !i.emailEnabled && !i.whatsappEnabled) throw Error("CHANNEL_REQUIRED");
    if (i.enabled && i.events.review && !i.reviewUrl && !i.tripadvisorUrl) throw Error("REVIEW_URL_REQUIRED");
    for (const event of messageEvents) for (const lang of bookingLanguages) for (const variable of requiredVariables(event)) if (!i.templates[event][lang].body.includes(`{{${variable}}}`)) throw Error(`MISSING_${variable.toUpperCase()}_${event}_${lang}`);
    // owner 26/12/2026: the change message's WhatsApp template (booking_modified) is new and waits for Meta's approval —
    // until it is filled in, that message goes by e-mail only (the cron skips WhatsApp without a template), so saving is not blocked
    if (i.enabled && i.whatsappEnabled) for (const event of messageEvents) if (i.events[event] && event !== "modification") for (const lang of bookingLanguages) if (!i.templates[event][lang].whatsappTemplate) throw Error(`WHATSAPP_TEMPLATE_REQUIRED_${event}_${lang}`);
    await db().query(
      `INSERT INTO message_automation_settings(owner_id,enabled,email_enabled,whatsapp_enabled,checkin_days_before,balance_days_before_checkout,review_days_after_checkout,send_hour,review_url,events_json,templates_json,updated_at,tripadvisor_url,pre_arrival_hour,welcome_hour,pre_departure_hour)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
       ON CONFLICT(owner_id) DO UPDATE SET enabled=$2,email_enabled=$3,whatsapp_enabled=$4,checkin_days_before=$5,balance_days_before_checkout=$6,review_days_after_checkout=$7,send_hour=$8,review_url=$9,events_json=$10,templates_json=$11,updated_at=$12,tripadvisor_url=$13,pre_arrival_hour=$14,welcome_hour=$15,pre_departure_hour=$16`,
      [u.ownerId, i.enabled ? 1 : 0, i.emailEnabled ? 1 : 0, i.whatsappEnabled ? 1 : 0, i.checkinDaysBefore, i.balanceDaysBeforeCheckout, i.reviewDaysAfterCheckout, i.sendHour, i.reviewUrl, JSON.stringify(i.events), JSON.stringify(i.templates), Date.now(), i.tripadvisorUrl, i.preArrivalHour, i.welcomeHour, i.preDepartureHour],
    );
    return Response.json({ ok: true });
  } catch (e) {
    return Response.json({ ok: false, error: e instanceof z.ZodError ? "INVALID_INPUT" : e instanceof Error ? e.message : "SAVE_FAILED" }, { status: 400 });
  }
}

async function handlePATCH(request: Request) {
  const u = await requireApiUser("integrations.write");
  if (u instanceof Response) return u;
  let id: number;
  try {
    assertTrustedOrigin(request);
    ({ id } = z.object({ id: z.number().int().positive() }).parse(await request.json()));
  } catch (e) {
    // (40th review NIT-3: a request from another site is refused as such — 403, as on every other page)
    const m = e instanceof Error ? e.message : "";
    if (/^(UNTRUSTED_ORIGIN|NON_CANONICAL_ORIGIN)$/.test(m)) return Response.json({ ok: false, error: m }, { status: 403 });
    return Response.json({ ok: false, error: "INVALID_INPUT" }, { status: 400 });
  }
  // (39th review NIT-4: a database error is a server error, never «invalid input»)
  try {
    // (41st review LOW-2: sent now — as every other «retry» — never queued with its old date)
    // (35th review M1: not the pre-arrival message of a stay whose instructions were confirmed by hand — it is never sent)
    const r = await db().query(`UPDATE message_deliveries d SET status='pending',attempts=0,scheduled_at=$1,updated_at=$1,last_error=NULL WHERE d.owner_id=$2 AND d.id=$3 AND d.status='failed' AND NOT ${confirmedArrivalSql("d")} RETURNING d.id`, [Date.now(), u.ownerId, id]);
    if (r.rowCount) return Response.json({ ok: true });
    // (36th review LOW-4: refused because confirmed by hand — said so, not a generic failure; a waiting / failed row is
    // stopped now instead of at the next cron run, with the row's real state for the page. 37th/38th review: a row stopped
    // here is written to the audit log as what it is — a refused retry — never as a retry; a refusal that changes nothing
    // is not logged. No transaction needed: a confirmed row is never claimed, and the cron's sweep can only make the same
    // change)
    // (39th review NIT-3: the state it was stopped from, for the audit log. 40th review LOW-1: recordAudit never throws —
    // a failed log write still answers 409 with the row stopped, which the cron's sweep would do anyway)
    const stopped = await db().query(`WITH o AS (SELECT d.id,d.status FROM message_deliveries d WHERE d.owner_id=$3 AND d.id=$4 AND d.status IN ('pending','failed') AND ${confirmedArrivalSql("d")} FOR UPDATE)
      UPDATE message_deliveries m SET status='skipped',last_error=$1,updated_at=$2 FROM o WHERE m.id=o.id RETURNING m.id,o.status AS was`, [CONFIRMED_SKIP_NOTE, Date.now(), u.ownerId, id]);
    const row = (await db().query(`SELECT d.status FROM message_deliveries d WHERE d.owner_id=$1 AND d.id=$2 AND ${confirmedArrivalSql("d")}`, [u.ownerId, id])).rows[0];
    if (stopped.rowCount) await recordAudit({ ownerId: u.ownerId, userId: u.id, action: "retry_refused_confirmed_by_hand", entity: "message_deliveries", entityId: id, before: { id, status: String(stopped.rows[0].was) }, after: { id, status: "skipped" } });
    if (row) return Response.json({ ok: false, error: "CONFIRMED_BY_HAND", status: String(row.status), stopped: Boolean(stopped.rowCount) }, { status: 409 });
    // (39th review NIT-4: not failed any more — e.g. a colleague already queued it again — said so, with its state)
    const now = (await db().query(`SELECT status FROM message_deliveries WHERE owner_id=$1 AND id=$2`, [u.ownerId, id])).rows[0];
    return now ? Response.json({ ok: false, error: "NOT_FAILED", status: String(now.status) }, { status: 409 }) : Response.json({ ok: false, error: "NOT_FOUND" }, { status: 404 });
  } catch {
    return Response.json({ ok: false, error: "RETRY_FAILED" }, { status: 500 });
  }
}

export const PUT = audited("automation_settings", handlePUT, { snapshot: automationSnapshot });
export const PATCH = audited("automation_settings", handlePATCH, { snapshot: automationSnapshot });
