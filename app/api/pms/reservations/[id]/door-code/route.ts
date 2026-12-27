import { z } from "zod";
import { audited } from "@/lib/audit";
import { forbidden, requireApiUser } from "@/lib/auth";
import { bookingLanguage } from "@/lib/booking-i18n";
import { db } from "@/lib/db";
import { sendEmail } from "@/lib/notifications/email";
import { allowAttempt } from "@/lib/request-limit";
import { assertTrustedOrigin } from "@/lib/security/origin";
import { can } from "@/lib/security/permissions";
import { bookingDoorCodes, guestDoorCode, markCodeCleared, markDoorCodeSent, regenerateDoorCode, revealDoorCode } from "@/lib/smart-locks";
import { auditBody } from "@/lib/smart-locks-core";
import { doorCodeTitle } from "../../../../../../scripts/door-code-worker.mjs";

const input = z.discriminatedUnion("action", [
  z.object({ action: z.literal("reveal"), id: z.number().int().positive(), clear: z.boolean().default(false) }),
  z.object({ action: z.literal("regenerate") }),
  z.object({ action: z.literal("send"), channel: z.enum(["email", "whatsapp"]) }),
  // review 26/12/2026: «Καθαρίστηκε στην κλειδαριά» (who / when recorded) — this booking's old code or another's on its room
  z.object({ action: z.literal("cleared"), id: z.number().int().positive() }),
]);
const noStore = { "Cache-Control": "no-store" };
const bookingId = async (context: { params: Promise<{ id: string }> }) => { const id = Number((await context.params).id); return Number.isSafeInteger(id) && id > 0 ? id : null; };

/** The reservation's door codes (status, mode, validity — never the value) and its room's entries. */
export async function GET(_request: Request, context: { params: Promise<{ id: string }> }) {
  const u = await requireApiUser("reservations.read");
  if (u instanceof Response) return u;
  const id = await bookingId(context);
  if (!id) return Response.json({ ok: false, error: "INVALID_ID" }, { status: 400 });
  const v = await bookingDoorCodes(u.ownerId, id);
  return v ? Response.json({ ok: true, ...v }, { headers: noStore }) : Response.json({ ok: false, error: "NOT_FOUND" }, { status: 404 });
}

/**
 * Reveal a code / its «clear» code, make a new code, or «Αποστολή κωδικού στον επισκέπτη» (e-mail, or a WhatsApp
 * link the staff member opens — no paid template). reservations.edit (reception and up). Audited without the code.
 */
async function handlePOST(request: Request, context: { params: Promise<{ id: string }> }) {
  const u = await requireApiUser("reservations.edit");
  if (u instanceof Response) return u;
  try {
    assertTrustedOrigin(request);
    const x = input.parse(await request.json());
    const id = await bookingId(context);
    if (!id) return Response.json({ ok: false, error: "INVALID_ID" }, { status: 400 });
    if (x.action === "reveal") {
      const code = await revealDoorCode(u.ownerId, id, x.id, x.clear);
      return code ? Response.json({ ok: true, code }, { headers: noStore }) : Response.json({ ok: false, error: "NOT_FOUND" }, { status: 404 });
    }
    if (x.action === "cleared") {
      // review 26/12/2026 (2nd): reservations.edit only for a current booking; a cancelled / past one takes rooms.write
      const err = await markCodeCleared(u.ownerId, x.id, u.id, id, can(u.role, "rooms.write", u.permissions));
      if (err === "FORBIDDEN") return forbidden(u, "rooms.write", "door_code.cleared");
      return Response.json({ ok: !err, error: err || undefined, ...(await bookingDoorCodes(u.ownerId, id)) }, { status: err ? 404 : 200 });
    }
    if (x.action === "regenerate") {
      if (!(await allowAttempt(`door-code:${u.ownerId}:${id}`, 10, 60 * 60_000, 60 * 60_000))) return Response.json({ ok: false, error: "TOO_MANY_ATTEMPTS" }, { status: 429 });
      const r = await regenerateDoorCode(u.ownerId, id, u.id);
      return Response.json({ ok: Boolean(r.ok), error: r.error, ...(await bookingDoorCodes(u.ownerId, id)) }, { status: r.ok ? 200 : 502 });
    }
    const b = (await db().query(`SELECT guest_email,guest_phone,guest_language,reference FROM bookings WHERE owner_id=$1 AND id=$2`, [u.ownerId, id])).rows[0];
    if (!b) return Response.json({ ok: false, error: "NOT_FOUND" }, { status: 404 });
    const lang = bookingLanguage(String(b.guest_language ?? "en"));
    const line = await guestDoorCode(u.ownerId, id, lang);
    if (!line) return Response.json({ ok: false, error: "NO_CODE" }, { status: 409 });
    if (x.channel === "email") {
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(b.guest_email ?? ""))) return Response.json({ ok: false, error: "NO_EMAIL" }, { status: 400 });
      if (!(await allowAttempt(`door-code-send:${u.ownerId}:${id}`, 5, 60 * 60_000, 60 * 60_000))) return Response.json({ ok: false, error: "TOO_MANY_ATTEMPTS" }, { status: 429 });
      await sendEmail(String(b.guest_email), `${doorCodeTitle(lang)} · ${String(b.reference)}`, line.text, { lang });
      await markDoorCodeSent(u.ownerId, id);
      return Response.json({ ok: true, sentTo: String(b.guest_email) }, { headers: noStore });
    }
    const phone = String(b.guest_phone ?? "").replace(/\D/g, "").replace(/^00/, "");
    if (phone.length < 10 || phone.length > 15) return Response.json({ ok: false, error: "NO_PHONE" }, { status: 400 });
    await markDoorCodeSent(u.ownerId, id);
    return Response.json({ ok: true, whatsappUrl: `https://wa.me/${phone}?text=${encodeURIComponent(line.text)}` }, { headers: noStore });
  } catch (e) {
    if (e instanceof z.ZodError) return Response.json({ ok: false, error: "INVALID_INPUT" }, { status: 400 });
    return Response.json({ ok: false, error: e instanceof Error && /SMTP|EMAIL|MAIL/i.test(e.message) ? "EMAIL_FAILED" : "FAILED" }, { status: 500 });
  }
}

export const POST = audited("door_code", handlePOST, { redact: auditBody });
