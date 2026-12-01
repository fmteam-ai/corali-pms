import { tvAccess, tvLegacyPairing, tvLegacySeen } from "@/lib/tv-privacy";
import { legacyCookieHeader, mayActAsTv } from "../../../../../scripts/tv-device-auth.mjs";
import { tvScreenData } from "@/lib/tv";
import { allowAttempt, clientIp } from "@/lib/request-limit";
import { recordSecurityEvent } from "@/lib/security-center";
import { env } from "@/lib/env";

const noStore = { "Cache-Control": "no-store", "X-Robots-Tag": "noindex" };

/** Data for a room's welcome screen (polled by the TV). Unknown or disabled links get 404. */
export async function GET(request: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  try {
    // v206: once the room has a verified TV, only that TV (its device session) gets the room's data — a copied link
    // gets nothing (no guest name, Wi-Fi password or messages) and does not keep the room «online».
    const access = await tvAccess(token, request);
    // Red team P1: a room without a verified TV (Corali TV ≤ 1.20) gives its data only to the TV page staff paired
    // (code on the screen → PMS → Corali TV). Any other request gets the code screen, nothing of the room.
    if (access?.mode === "unpaired") {
      const ip = clientIp(request);
      if (!access.legacyPairing && !(await allowAttempt(`tv-legacy-pair:${ip}`, 30, 3_600_000, 3_600_000))) return Response.json({ ok: false, error: "TOO_MANY" }, { status: 429, headers: noStore });
      const p = await tvLegacyPairing(access, request, ip);
      const headers: Record<string, string> = { ...noStore };
      if (p?.isNew) headers["Set-Cookie"] = legacyCookieHeader(p.cookie, env().PMS_ORIGIN.startsWith("https:"));
      return Response.json({ ok: false, error: "PAIRING_REQUIRED", pairing: p ? { code: p.code } : null }, { status: 401, headers });
    }
    if (access && !mayActAsTv(access)) return Response.json({ ok: false, error: "DEVICE_SESSION_REQUIRED" }, { status: 401, headers: noStore });
    const data = access ? await tvScreenData(token, new URL(request.url).searchParams.get("lang")) : null;
    if (!data) void recordSecurityEvent("bad_tv_token", clientIp(request));
    if (!data) return Response.json({ ok: false, error: "NOT_FOUND" }, { status: 404, headers: { "Cache-Control": "no-store" } });
    const headers: Record<string, string> = { ...noStore };
    if (access?.mode === "legacy" && access.legacyPairing) {
      // The paired TV keeps its cookie (browsers drop a cookie after at most 400 days).
      headers["Set-Cookie"] = legacyCookieHeader(access.legacyPairing, env().PMS_ORIGIN.startsWith("https:"));
      await tvLegacySeen(access);
    }
    return Response.json({ ok: true, ...data }, { headers });
  } catch (e) {
    console.error("TV screen failed", e);
    return Response.json({ ok: false, error: "UNAVAILABLE" }, { status: 503, headers: { "Cache-Control": "no-store" } });
  }
}
