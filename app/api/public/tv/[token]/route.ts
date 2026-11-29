import { tvAccess } from "@/lib/tv-privacy";
import { mayActAsTv } from "../../../../../scripts/tv-device-auth.mjs";
import { tvScreenData } from "@/lib/tv";
import { clientIp } from "@/lib/request-limit";
import { recordSecurityEvent } from "@/lib/security-center";

/** Data for a room's welcome screen (polled by the TV). Unknown or disabled links get 404. */
export async function GET(request: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  try {
    // v206: once the room has a verified TV, only that TV (its device session) gets the room's data — a copied link
    // gets nothing (no guest name, Wi-Fi password or messages) and does not keep the room «online».
    const access = await tvAccess(token, request);
    if (access && !mayActAsTv(access)) return Response.json({ ok: false, error: "DEVICE_SESSION_REQUIRED" }, { status: 401, headers: { "Cache-Control": "no-store", "X-Robots-Tag": "noindex" } });
    const data = access ? await tvScreenData(token, new URL(request.url).searchParams.get("lang")) : null;
    if (!data) void recordSecurityEvent("bad_tv_token", clientIp(request));
    if (!data) return Response.json({ ok: false, error: "NOT_FOUND" }, { status: 404, headers: { "Cache-Control": "no-store" } });
    return Response.json({ ok: true, ...data }, { headers: { "Cache-Control": "no-store", "X-Robots-Tag": "noindex" } });
  } catch (e) {
    console.error("TV screen failed", e);
    return Response.json({ ok: false, error: "UNAVAILABLE" }, { status: 503, headers: { "Cache-Control": "no-store" } });
  }
}
