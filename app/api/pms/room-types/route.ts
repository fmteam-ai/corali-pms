// Owner 02/01/2027 «θελω να εχω το τυπο του δωματιου και να οριζω ποσα ειναι διαθεσιμα απο καθε τυπο»: one price per
// night for every room of a type and how many of the type are sold online (PMS → Δωμάτια → Τύποι δωματίων). Same
// permissions (pricing), origin check and audit as the neighbouring price API. A limit above the number of rooms of the
// type is refused (INVALID_SETTINGS / LIMIT); a limit equal to it is stored as «all rooms» (no limit).
import { z } from "zod";
import { audited } from "@/lib/audit";
import { requireApiUser } from "@/lib/auth";
import { enqueueAvailability } from "@/lib/channel-sync";
import { db, withTransaction } from "@/lib/db";
import { activeRoomCount, roomTypeOverview, roomTypeSnapshot, saveRoomTypeSettings } from "@/lib/room-type-settings-db";
import { assertTrustedOrigin } from "@/lib/security/origin";
import { addDays, hotelToday } from "@/lib/tape-chart";
import { validateTypeSettings } from "../../../../scripts/room-type-inventory-core.mjs";

const amount = z.union([z.number(), z.null(), z.literal("")]).optional();
const input = z.object({
  roomType: z.string().min(1).max(120),
  baseRateCents: amount,
  onlineLimit: amount,
  periods: z.array(z.object({ startsOn: z.string().max(10), endsOn: z.string().max(10), onlineLimit: amount })).max(20).default([]),
});

export async function GET(request: Request) {
  const u = await requireApiUser("pricing.read");
  if (u instanceof Response) return u;
  const lang = new URL(request.url).searchParams.get("lang") === "en" ? "en" : "el";
  return Response.json({ ok: true, types: await roomTypeOverview(db(), u.ownerId, lang) }, { headers: { "Cache-Control": "no-store" } });
}

async function handlePUT(request: Request) {
  const u = await requireApiUser("pricing.edit");
  if (u instanceof Response) return u;
  try {
    assertTrustedOrigin(request);
    const x = input.parse(await request.json());
    const count = await activeRoomCount(db(), u.ownerId, x.roomType);
    if (!count) return Response.json({ ok: false, error: "UNKNOWN_ROOM_TYPE" }, { status: 404 });
    const checked = validateTypeSettings({ baseRateCents: x.baseRateCents ?? null, onlineLimit: x.onlineLimit ?? null, periods: x.periods.map((p) => ({ startsOn: p.startsOn, endsOn: p.endsOn, onlineLimit: p.onlineLimit ?? null })) }, count);
    if (!checked.ok) return Response.json({ ok: false, error: "INVALID_SETTINGS", errors: checked.errors }, { status: 400 });
    await withTransaction(async (c) => {
      await saveRoomTypeSettings(c, u.ownerId, x.roomType, checked.value, Number(u.id) || null);
      // the OTAs get the new online numbers (and the booking engine reads them at once)
      const today = hotelToday();
      await enqueueAvailability(c, u.ownerId, today, addDays(today, 365), "room_type_settings");
    });
    return Response.json({ ok: true, roomType: x.roomType, ...checked.value });
  } catch (e) {
    if (e instanceof z.ZodError) return Response.json({ ok: false, error: "INVALID_INPUT" }, { status: 400 });
    if (e instanceof Error && /ORIGIN/.test(e.message)) return Response.json({ ok: false, error: "UNTRUSTED_ORIGIN" }, { status: 403 });
    console.error("room type settings save failed", e);
    return Response.json({ ok: false, error: "SAVE_FAILED" }, { status: 500 });
  }
}

export const PUT = audited("room_type_settings", handlePUT, { snapshot: (ownerId, body) => roomTypeSnapshot(db(), ownerId, String(body?.roomType ?? "")) });
