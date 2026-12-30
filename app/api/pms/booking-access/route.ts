// The booking form «Important access information» box (owner 30/12/2026): shown or not, guest confirmation required or
// not, the owner's own wording (Greek + English). Same permissions, origin check and audit as the booking policy texts
// next to it on PMS → Τιμές → Προκαταβολές & πολιτική.
import { z } from "zod";
import { audited } from "@/lib/audit";
import { requireApiUser } from "@/lib/auth";
import { builtinAccessTexts, loadBookingAccessConfig, saveBookingAccessConfig } from "@/lib/booking-access-db";
import { db } from "@/lib/db";
import { assertTrustedOrigin } from "@/lib/security/origin";
import { validateBookingAccessConfig } from "../../../../scripts/booking-access-core.mjs";

const input = z.object({ config: z.record(z.string(), z.unknown()) });

export async function GET() {
  const u = await requireApiUser("pricing.read");
  if (u instanceof Response) return u;
  return Response.json({ ok: true, config: await loadBookingAccessConfig(db(), u.ownerId), builtin: builtinAccessTexts() });
}

async function handlePUT(request: Request) {
  const u = await requireApiUser("pricing.write");
  if (u instanceof Response) return u;
  try {
    assertTrustedOrigin(request);
    const checked = validateBookingAccessConfig(input.parse(await request.json()).config, builtinAccessTexts());
    if (!checked.ok) return Response.json({ ok: false, error: "INVALID_CONFIG", errors: checked.errors }, { status: 400 });
    await saveBookingAccessConfig(db(), u.ownerId, checked.config, u.id);
    return Response.json({ ok: true, config: checked.config });
  } catch (e) {
    return Response.json({ ok: false, error: e instanceof z.ZodError ? "INVALID_INPUT" : "SAVE_FAILED" }, { status: 400 });
  }
}

export const PUT = audited("booking_access_settings", handlePUT, { snapshot: (ownerId) => loadBookingAccessConfig(db(), ownerId) });
