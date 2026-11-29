import { tvAccess } from "@/lib/tv-privacy";
import { mayActAsTv } from "../../../../../../../scripts/tv-device-auth.mjs";
import { photoResponse } from "@/lib/room-photos";
import { screenMessageImage } from "@/lib/tv-messages";

/** Photo of a reception message, only for the screens it was sent to. */
export async function GET(request: Request, { params }: { params: Promise<{ token: string; id: string }> }) {
  const { token, id } = await params;
  // v206: a reception message photo only for the room's verified TV (or a room without one).
  if (!mayActAsTv(await tvAccess(token, request))) return new Response("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });
  const messageId = Number(id);
  if (!Number.isSafeInteger(messageId) || messageId <= 0) return new Response("Not found", { status: 404 });
  return photoResponse(await screenMessageImage(token, messageId), "private, max-age=3600");
}
