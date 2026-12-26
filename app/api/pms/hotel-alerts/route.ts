import { audited } from "@/lib/audit";
import { requireApiUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { whatsappSenderNumber } from "@/lib/hotel-alerts";
import { assertTrustedOrigin } from "@/lib/security/origin";
import { HOTEL_ALERT_EVENTS, loadNoticeSettings, validateNoticeSettings } from "../../../../scripts/hotel-alert-core.mjs";

/**
 * Owner 26/12/2026 — PMS → Αυτόματα μηνύματα → «Ειδοποιήσεις ξενοδοχείου»: who in the hotel is told of new bookings,
 * changes, cancellations, payment problems, refunds due and unfinished online bookings (e-mails; WhatsApp numbers, off
 * by default — each message costs money with Meta), and the unpaid-booking reminder to the guest (on, after 10′).
 */
export async function GET() {
  const u = await requireApiUser("integrations.read");
  if (u instanceof Response) return u;
  const settings = await loadNoticeSettings(db(), u.ownerId);
  const recent = await db().query(`SELECT event,status,last_error,created_at,sent_at FROM hotel_alerts WHERE owner_id=$1 ORDER BY id DESC LIMIT 10`, [u.ownerId]).catch(() => ({ rows: [] }));
  return Response.json({ ok: true, settings, events: HOTEL_ALERT_EVENTS, recent: recent.rows });
}

async function handlePUT(request: Request) {
  const u = await requireApiUser("integrations.write");
  if (u instanceof Response) return u;
  try {
    assertTrustedOrigin(request);
    const body = await request.json().catch(() => null);
    // the sender's number is asked from Meta only when WhatsApp numbers are given
    const wantsWhatsapp = Array.isArray(body?.whatsapp) && body.whatsapp.some((x: unknown) => String(x ?? "").trim());
    const checked = validateNoticeSettings(body, { senderNumber: wantsWhatsapp ? await whatsappSenderNumber(u.ownerId) : "" });
    if (!checked.ok) return Response.json({ ok: false, error: checked.error, field: checked.field ?? null }, { status: 400 });
    const v = checked.value;
    await db().query(
      `INSERT INTO booking_notice_settings(owner_id,emails_json,whatsapp_json,events_json,email_enabled,whatsapp_enabled,abandoned_enabled,abandoned_minutes,updated_by,updated_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT(owner_id) DO UPDATE SET emails_json=$2,whatsapp_json=$3,events_json=$4,email_enabled=$5,whatsapp_enabled=$6,abandoned_enabled=$7,abandoned_minutes=$8,updated_by=$9,updated_at=$10`,
      [u.ownerId, JSON.stringify(v.emails), JSON.stringify(v.whatsapp), JSON.stringify(v.events), v.emailEnabled ? 1 : 0, v.whatsappEnabled ? 1 : 0, v.abandonedEnabled ? 1 : 0, v.abandonedMinutes, String(u.id), Date.now()],
    );
    return Response.json({ ok: true, settings: v });
  } catch (e) {
    return Response.json({ ok: false, error: e instanceof Error && e.message === "UNTRUSTED_ORIGIN" ? e.message : "SAVE_FAILED" }, { status: 400 });
  }
}

// The audit log keeps how many addresses / numbers were saved, not the addresses themselves.
export const PUT = audited("hotel_alerts", handlePUT, {
  redact: (b) => ({ ...b, emails: Array.isArray(b.emails) ? `${b.emails.length} address(es)` : b.emails, whatsapp: Array.isArray(b.whatsapp) ? `${b.whatsapp.length} number(s)` : b.whatsapp }),
});
