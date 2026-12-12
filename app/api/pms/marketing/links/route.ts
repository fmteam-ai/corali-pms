// Social Manager S3 — build a direct booking link for a campaign. The link is returned only when the live booking
// engine confirms availability and price right now (sold-out dates, a room type no longer free and unapproved /
// expired / non-applying offers get no link); the result says when the check was made (stale after 15 minutes).
import { z } from "zod";
import { audited } from "@/lib/audit";
import { requireApiUser } from "@/lib/auth";
import { assertTrustedOrigin } from "@/lib/security/origin";
import { buildCheckedLink } from "@/lib/marketing/booking-links";
import { LINK_CHECK_TTL_MS } from "@/lib/marketing/booking-links-core";
import { marketingFail } from "../_shared";

const input = z.object({
  checkIn: z.iso.date(), checkOut: z.iso.date(),
  adults: z.number().int().min(1).max(10).default(2), children: z.number().int().min(0).max(6).default(0), rooms: z.number().int().min(1).max(5).default(1),
  lang: z.enum(["el", "en", "fr", "de", "it", "es"]).default("el"),
  roomType: z.string().trim().max(120).nullable().optional(), offerCode: z.string().trim().toUpperCase().max(40).nullable().optional(),
  cid: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  utm: z.object({ source: z.string().trim().min(1).max(100), medium: z.string().trim().min(1).max(100), campaign: z.string().trim().min(1).max(100), content: z.string().trim().max(100).nullable().optional(), term: z.string().trim().max(100).nullable().optional() }),
  leadId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).nullable().optional(),
});

async function handlePOST(request: Request) {
  const u = await requireApiUser("marketing.draft");
  if (u instanceof Response) return u;
  try {
    assertTrustedOrigin(request);
    const x = input.parse(await request.json());
    const r = await buildCheckedLink(u.ownerId, { ...x, roomType: x.roomType || null, offerCode: x.offerCode || null });
    return Response.json({ ...r, validUntil: r.check.checkedAt + LINK_CHECK_TTL_MS }, { status: r.ok ? 200 : 409 });
  } catch (e) {
    return marketingFail(e, "Marketing link failed");
  }
}

export const POST = audited("marketing_link", handlePOST);
