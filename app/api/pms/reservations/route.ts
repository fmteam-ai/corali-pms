import { audited } from "@/lib/audit";
import { assertRoomsFree } from "../../../../scripts/room-hold-core.mjs";
import { z } from "zod";
import { requireApiUser } from "@/lib/auth";
import { db, withTransaction } from "@/lib/db";
import { notifyHotel } from "@/lib/hotel-alerts";
import { bookingSource } from "../../../../scripts/hotel-alert-core.mjs";
import { assertTrustedOrigin } from "@/lib/security/origin";
import { listReservations } from "@/lib/reservations";
import { enqueueAvailability } from "@/lib/channel-sync";
import { postReceptionFolio } from "@/lib/folio-db";
import { receptionQuote, type ReceptionQuote } from "@/lib/reception-quote";
import { parseEuroAmount, validStoredPhone } from "@/lib/reception-input-core";
import { stayClosure } from "@/lib/closed-periods-db";

const createSchema = z.object({
  guestName: z.string().trim().min(2).max(160), guestEmail: z.string().email().nullable().optional(),
  // owner 12/12/2026: digits only (a «+» at the start, spaces) — the same rule as the form (lib/reception-input-core.ts)
  guestPhone: z.string().trim().max(40).default("").refine(validStoredPhone, { message: "INVALID_PHONE" }), guestCountry: z.string().trim().max(80).default(""),
  guestLanguage: z.string().trim().min(2).max(5).default("en"), roomId: z.number().int().positive().nullable(),
  checkIn: z.iso.date(), checkOut: z.iso.date(), channel: z.string().trim().max(40).default("direct"),
  adults: z.number().int().min(1).max(20).default(1), children: z.number().int().min(0).max(20).default(0),
  // v208: the accommodation amount and what was already paid, as typed (a number with up to 2 decimals, comma or dot);
  // the mandatory charges (climate resilience fee …) are added by the server. Older clients: totalCents / balanceCents.
  roomAmount: z.string().trim().max(20).optional(), paidAmount: z.string().trim().max(20).optional(),
  totalCents: z.number().int().min(0).max(100_000_000).optional(), balanceCents: z.number().int().min(0).max(100_000_000).optional(),
  ratePlanKey: z.string().trim().min(1).max(50).optional(),
  // a closed period («Κλείσιμο κρατήσεων») on a night of the stay: reception may still book, after a visible warning
  overrideClosed: z.boolean().default(false),
  specialRequests: z.string().trim().max(2000).default(""), whatsappOptIn:z.boolean().default(false),emailMarketingOptIn:z.boolean().default(false),
}).refine((value) => value.checkOut > value.checkIn, { message: "Check-out must be after check-in" });

export async function GET(request: Request) {
  const user = await requireApiUser("reservations.read"); if (user instanceof Response) return user;
  const q = new URL(request.url).searchParams.get("q") ?? "";
  return Response.json({ ok: true, reservations: await listReservations(user.ownerId, q) });
}

async function handlePOST(request: Request) {
  const user = await requireApiUser("reservations.create"); if (user instanceof Response) return user;
  try {
    assertTrustedOrigin(request); const input = createSchema.parse(await request.json()); const now = Date.now();
    // Accommodation and paid amounts, validated on the server too (owner 12/12/2026).
    let roomCents: number | null, paidCents: number | null;
    if (input.roomAmount !== undefined) { roomCents = parseEuroAmount(input.roomAmount); paidCents = parseEuroAmount(input.paidAmount ?? "", true); }
    else if (input.totalCents !== undefined) { roomCents = input.totalCents; paidCents = Math.max(0, input.totalCents - (input.balanceCents ?? input.totalCents)); }
    else { roomCents = null; paidCents = 0; }
    if (roomCents === null || paidCents === null) return Response.json({ ok: false, error: "INVALID_AMOUNT" }, { status: 400 });
    // Review 26/12/2026: a closed period is checked on its own, for a stay of any length (the quote stops early for a
    // long stay and may fail): refused unless staff confirmed the override, which is then recorded.
    const closure = await stayClosure(db(), user.ownerId, input.checkIn, input.checkOut);
    if (closure && !input.overrideClosed) return Response.json({ ok: false, error: "HOTEL_CLOSED", closed: closure }, { status: 409 });
    // Owner 26/12/2026: the booking engine's price, plans and mandatory charges for this stay (lib/reception-quote.ts).
    // Review 26/12/2026: fail closed — a booking is never saved without its mandatory charges (climate fee) because the
    // quote failed; only an invalid room / dates is the caller's error.
    let quote: ReceptionQuote;
    try { quote = await receptionQuote(user.ownerId, { roomId: input.roomId, checkIn: input.checkIn, checkOut: input.checkOut, adults: input.adults, children: input.children, lang: "el" }); }
    catch (e) {
      if (e instanceof Error && (e.message === "INVALID_ROOM" || e.message === "INVALID_DATES")) throw e;
      console.error("reception quote failed", e);
      return Response.json({ ok: false, error: "QUOTE_FAILED" }, { status: 503 });
    }
    // The plan staff chose (refused when the engine does not offer it for this stay); none sent (older clients) → the
    // engine's first plan (Flexible), as online. No plan at all: no engine price (no room, long stay, nothing free).
    let plan: ReceptionQuote["plans"][number] | null;
    if (input.ratePlanKey) {
      plan = quote.plans.find((p) => p.key === input.ratePlanKey) ?? null;
      if (!plan) return Response.json({ ok: false, error: "UNKNOWN_RATE_PLAN" }, { status: 400 });
    } else plan = quote.plans.find((p) => p.key === "flexible") ?? quote.plans[0] ?? null;
    // climate: the fee recognised by category or name (lib/climate-fee), filed as tax and re-priced on a date change
    const charges = quote.charges.map((c) => ({ name: c.name, category: c.category, amountCents: c.totalCents, climate: c.climate }));
    const chargesCents = charges.reduce((a, c) => a + c.amountCents, 0);
    const totalCents = roomCents + chargesCents;
    const booking = await withTransaction(async (client) => {
      if (input.roomId) {
        // Directive §3: the shared lock + definition (scripts/room-hold-core.mjs), taken before reading the room.
        await assertRoomsFree(client, user.ownerId, [input.roomId], input.checkIn, input.checkOut, { now });
        const room = await client.query("SELECT operational_status FROM rooms WHERE owner_id=$1 AND id=$2 AND active=1", [user.ownerId,input.roomId]);
        if (!room.rowCount) throw new Error("INVALID_ROOM");
        // Rooms out of order (major defect) cannot take new bookings.
        if (room.rows[0].operational_status === "out_of_order") throw new Error("ROOM_OUT_OF_ORDER");
      }
      const reference = `CR-${new Date().getUTCFullYear()}-${crypto.randomUUID().slice(0,8).toUpperCase()}`;
      // The selected plan's cancellation days and refund share (same as online Flexible / Non-refundable), else the defaults.
      const inserted = await client.query(`INSERT INTO bookings (owner_id,reference,guest_name,guest_email,guest_phone,guest_country,guest_language,room_id,check_in,check_out,channel,status,total_cents,balance_cents,adults,children,special_requests,created_at,whatsapp_opt_in,email_marketing_opt_in,rate_policy,cancellation_days,refund_percent)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'confirmed',$12,$13,$14,$15,$16,$17,$18,$19,COALESCE($20,'flexible'),COALESCE($21::bigint,7),$22) RETURNING *`,
        [user.ownerId,reference,input.guestName,input.guestEmail??null,input.guestPhone,input.guestCountry,input.guestLanguage,input.roomId,input.checkIn,input.checkOut,input.channel,totalCents,Math.max(0,totalCents-paidCents!),input.adults,input.children,input.specialRequests,now,input.whatsappOptIn?1:0,input.emailMarketingOptIn?1:0,plan?.key ?? null,plan?.cancellationDays ?? null,plan ? plan.refundPercent : null]);
      const bookingId = Number(inserted.rows[0].id);
      await postReceptionFolio(client, user.ownerId, bookingId, { checkIn: input.checkIn, checkOut: input.checkOut, roomCents: roomCents!, charges, paidCents: paidCents!, actor: String(user.id), createdAt: now });
      const saved = (await client.query(`SELECT * FROM bookings WHERE owner_id=$1 AND id=$2`, [user.ownerId, bookingId])).rows[0];
      await client.query(`INSERT INTO reservation_audit (owner_id,booking_id,actor_id,action,before_json,after_json,created_at) VALUES ($1,$2,$3,'created','{}',$4,$5)`, [user.ownerId,bookingId,String(user.id),JSON.stringify(saved),now]);
      // A price typed by staff instead of the engine's: who, the engine's amount and the manual one (shown in the history).
      // No engine price for this stay (no room, a long stay, nothing priced): the typed amount is recorded as such.
      const by = user.username ?? String(user.id);
      if (!plan) await client.query(`INSERT INTO reservation_audit (owner_id,booking_id,actor_id,action,before_json,after_json,created_at) VALUES ($1,$2,$3,'price_override',$4,$5,$6)`, [user.ownerId,bookingId,String(user.id),JSON.stringify({ engineRoomCents: null, plan: null, noEnginePrice: true }),JSON.stringify({ manualRoomCents: roomCents, by }),now]);
      else if (plan.roomCents !== roomCents) await client.query(`INSERT INTO reservation_audit (owner_id,booking_id,actor_id,action,before_json,after_json,created_at) VALUES ($1,$2,$3,'price_override',$4,$5,$6)`, [user.ownerId,bookingId,String(user.id),JSON.stringify({ engineRoomCents: plan.roomCents, plan: plan.key }),JSON.stringify({ manualRoomCents: roomCents, by }),now]);
      if (closure) await client.query(`INSERT INTO reservation_audit (owner_id,booking_id,actor_id,action,before_json,after_json,created_at) VALUES ($1,$2,$3,'closed_period_override','{}',$4,$5)`, [user.ownerId,bookingId,String(user.id),JSON.stringify({ from: closure.from, to: closure.to, dates: closure.dates, by }),now]);
      await enqueueAvailability(client,user.ownerId,input.checkIn,input.checkOut,'manual_booking');
      // owner 26/12/2026: the hotel's notification (written with the booking, sent by the cron after commit)
      await notifyHotel({ ownerId:user.ownerId, event:"new_booking", reservationId:Number(inserted.rows[0].id), source:bookingSource(input.channel,"reception"), actorLabel:user.displayName||user.username }, client);
      return saved;
    });
    return Response.json({ ok:true, booking }, { status:201 });
  } catch (error) {
    if (error instanceof z.ZodError) return Response.json({ok:false,error:error.issues.some((i) => i.message === "INVALID_PHONE") ? "INVALID_PHONE" : "INVALID_INPUT",issues:error.issues},{status:400});
    if (error instanceof Error && error.message === "ROOM_UNAVAILABLE") return Response.json({ok:false,error:"ROOM_UNAVAILABLE"},{status:409});
    if (error instanceof Error && error.message === "ROOM_OUT_OF_ORDER") return Response.json({ok:false,error:"ROOM_OUT_OF_ORDER"},{status:409});
    if (error instanceof Error && error.message === "INVALID_ROOM") return Response.json({ok:false,error:"INVALID_ROOM"},{status:400});
    if (error instanceof Error && error.message === "INVALID_DATES") return Response.json({ok:false,error:"INVALID_INPUT"},{status:400});
    return Response.json({ok:false,error:"CREATE_FAILED"},{status:500});
  }
}

// audit_logs.entity_id = the new reservation (was the room id, from body.roomId); the room stays in the logged payload
export const POST = audited("reservation", handlePOST, { entityIdFromResponse: (json) => (json.booking as { id?: unknown } | undefined)?.id });
