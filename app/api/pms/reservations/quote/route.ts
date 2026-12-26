import { z } from "zod";
import { requireApiUser } from "@/lib/auth";
import { assertTrustedOrigin } from "@/lib/security/origin";
import { receptionQuote } from "@/lib/reception-quote";

// Owner 26/12/2026: the reception's new reservation is priced by the booking engine (lib/reception-quote.ts) as soon as
// dates, room and guests are chosen. Read-only: nothing is booked or held here.
const input = z.object({
  roomId: z.number().int().positive().nullable(),
  checkIn: z.iso.date(),
  checkOut: z.iso.date(),
  adults: z.number().int().min(1).max(20).default(1),
  children: z.number().int().min(0).max(20).default(0),
}).refine((v) => v.checkOut > v.checkIn);

export async function POST(request: Request) {
  const user = await requireApiUser("reservations.create");
  if (user instanceof Response) return user;
  try {
    assertTrustedOrigin(request);
    const x = input.parse(await request.json());
    return Response.json({ ok: true, quote: await receptionQuote(user.ownerId, { ...x, lang: "el" }) }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    if (e instanceof z.ZodError) return Response.json({ ok: false, error: "INVALID_INPUT" }, { status: 400 });
    const m = e instanceof Error ? e.message : "";
    if (m === "INVALID_ROOM" || m === "INVALID_DATES" || m === "ROOMS_EXCEED_ADULTS") return Response.json({ ok: false, error: m }, { status: 400 });
    if (m === "UNTRUSTED_ORIGIN") return Response.json({ ok: false, error: m }, { status: 403 });
    console.error("reception quote failed", e);
    return Response.json({ ok: false, error: "QUOTE_FAILED" }, { status: 500 });
  }
}
