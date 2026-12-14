import { CLIENT_IP_HEADER, CLIENT_IP_SOURCE_HEADER } from "../../../../scripts/security-core.mjs";

export const dynamic = "force-dynamic";

/**
 * Read-only diagnostic (review 2, finding 3; docs/SECURITY-CLOUDFLARE.md): shows the caller ITS OWN address as the PMS
 * decided it (proxy.ts), which header decided, and the X-Forwarded-For chain as received. Nothing is stored and nothing
 * about anyone else is returned. Send forged X-Forwarded-For / CF-Connecting-IP / X-Real-IP headers: `ip` must stay
 * your real address (or a Cloudflare edge address), never a forged value.
 */
export async function GET(request: Request): Promise<Response> {
  const h = request.headers;
  return Response.json(
    { ok: true, ip: h.get(CLIENT_IP_HEADER) ?? "unknown", source: h.get(CLIENT_IP_SOURCE_HEADER) ?? "none", forwardedFor: (h.get("x-forwarded-for") ?? "").slice(0, 300) },
    { headers: { "Cache-Control": "no-store" } },
  );
}
