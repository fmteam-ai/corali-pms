import { tvAccess } from "@/lib/tv-privacy";
import { mayActAsTv } from "../../../../../../scripts/tv-device-auth.mjs";
import { z } from "zod";
import { db } from "@/lib/db";
import { roomStay } from "@/lib/tv-stay";
import { recordInstay } from "@/lib/instay";
import { instayTopics } from "@/lib/instay-core";
import { allowAttempt } from "@/lib/request-limit";
import { hotelToday } from "@/lib/tape-chart";

const input = z.object({ good: z.boolean(), topics: z.array(z.enum(instayTopics)).max(7).default([]) });
const noStore = { "Cache-Control": "no-store", "X-Robots-Tag": "noindex" };

/** v176: the room TV answers «Is everything all right?» for the guest staying in the room now (once per stay). */
export async function POST(request: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  if (!/^[A-Za-z0-9_-]{20,80}$/.test(token)) return Response.json({ ok: false, error: "NOT_FOUND" }, { status: 404, headers: noStore });
  const parsed = input.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ ok: false, error: "INVALID" }, { status: 400, headers: noStore });
  // v206: only the room's verified TV (device session) — or a room without one (legacy) — may act for the room.
  const access = await tvAccess(token, request);
  if (!access) return Response.json({ ok: false, error: "NOT_FOUND" }, { status: 404 });
  if (!mayActAsTv(access)) return Response.json({ ok: false, error: "DEVICE_SESSION_REQUIRED" }, { status: 401, headers: { "Cache-Control": "no-store" } });
  const today = hotelToday();
  const scr = (await db().query(`SELECT owner_id,room_id FROM tv_screens WHERE token=$1 AND active=1`, [token])).rows[0];
  // owner 17/12/2026 (review LOW-2): the answer belongs to the guest the TV shows (lib/tv-stay), never a not-yet-arrived booking
  const stay = scr ? await roomStay(db(), String(scr.owner_id), Number(scr.room_id), today) : null;
  const s = stay ? { owner_id: scr!.owner_id, booking_id: stay.id } : null;
  if (!s?.booking_id) return Response.json({ ok: false, error: "NO_GUEST" }, { status: 404, headers: noStore });
  if (!(await allowAttempt(`tv-instay:${s.booking_id}`, 10, 15 * 60_000, 15 * 60_000))) return Response.json({ ok: false, error: "TOO_MANY" }, { status: 429, headers: noStore });
  const recorded = await recordInstay(String(s.owner_id), Number(s.booking_id), parsed.data.good, parsed.data.topics, "tv");
  return Response.json({ ok: true, recorded }, { headers: noStore });
}
