import { audited } from "@/lib/audit";
import { requireApiUser } from "@/lib/auth";
import { withTransaction } from "@/lib/db";
import { queueBalanceLinkMessage } from "@/lib/guest-balance-payment";
import { allowAttempt } from "@/lib/request-limit";
import { assertTrustedOrigin } from "@/lib/security/origin";

const known = ["NOT_FOUND", "NOT_ACTIVE", "NOTHING_DUE", "OTA", "PAYMENT_UNDER_REVIEW", "PAYMENT_IN_PROGRESS", "NO_CHANNEL", "DISABLED"];

/**
 * «Αποστολή συνδέσμου πληρωμής υπολοίπου»: the guest's «balance» message (Messages → templates; email, and WhatsApp
 * where the guest opted in) queued now; the message worker makes or reuses the balance link and sends it within a minute.
 */
async function handlePOST(request: Request, context: { params: Promise<{ id: string }> }) {
  const u = await requireApiUser("folios.write");
  if (u instanceof Response) return u;
  try {
    assertTrustedOrigin(request);
    const id = Number((await context.params).id);
    if (!Number.isSafeInteger(id) || id <= 0) return Response.json({ ok: false, error: "INVALID_ID" }, { status: 400 });
    if (!(await allowAttempt(`balance-link:${u.ownerId}:${id}`, 5, 60 * 60_000, 60 * 60_000))) return Response.json({ ok: false, error: "TOO_MANY_ATTEMPTS" }, { status: 429 });
    const channels = await withTransaction((c) => queueBalanceLinkMessage(c, u.ownerId, id));
    return Response.json({ ok: true, channels });
  } catch (e) {
    const m = e instanceof Error ? e.message : "";
    if (known.includes(m)) return Response.json({ ok: false, error: m }, { status: m === "NOT_FOUND" ? 404 : 409 });
    if (m === "UNTRUSTED_ORIGIN") return Response.json({ ok: false, error: m }, { status: 403 });
    console.error("Balance link send failed", e);
    return Response.json({ ok: false, error: "FAILED" }, { status: 500 });
  }
}

export const POST = audited("balance_link", handlePOST);
