import { NextRequest, NextResponse } from "next/server";
import { routeForRole, type ApplicationRole } from "@/lib/app-role";
import { edgeState, markEdgeSeen, notifyEdgeOpen, recordSecurityEvent } from "@/lib/security-center";
import { CORRELATION_HEADER } from "./scripts/telemetry-core.mjs";
import { CLIENT_IP_HEADER, CLIENT_IP_SOURCE_HEADER, EDGE_HEADER, SMOKE_HEADER, edgeDecision, edgeExempt, edgeKeyMatches, explainClientIp, smokeBypass } from "./scripts/security-core.mjs";

function configuredRole(): ApplicationRole {
  return process.env.APP_ROLE === "booking" ? "booking" : "pms";
}

// The paths the PMS / booking split applies to (before v180 these were the whole matcher).
const ROLE_PREFIXES = ["/pms", "/book", "/check-in", "/manage-booking", "/pay-balance", "/review", "/tv", "/partner", "/unsubscribe", "/api/auth", "/api/pms", "/api/v1", "/api/gateway", "/api/public", "/api/webhooks"];
const roleRouted = (path: string) => ["/", "/login", "/hk", "/staff"].includes(path) || ROLE_PREFIXES.some((p) => path === p || path.startsWith(`${p}/`));

export async function proxy(request: NextRequest) {
  const path = request.nextUrl.pathname;
  const locked = !edgeExempt(path) && !smokeBypass(process.env.CORALI_SMOKE_TOKEN, request.headers.get(SMOKE_HEADER));
  const edgeKey = request.headers.get(EDGE_HEADER);
  // The origin key proves the request came through Cloudflare; only then is CF-Connecting-IP believed (review
  // finding 5). Exempt paths read the key too when it is sent, so their address is decided the same way.
  const edge = locked || edgeKey ? await edgeState() : null;
  const keyOk = edge ? edgeKeyMatches(edgeKey, edge.hash) : false;
  // Under Passenger (cPanel), Passenger's own client-address header decides when there is no origin key (review 2,
  // finding 3 — see explainClientIp).
  const { ip, source: ipSource } = explainClientIp((name) => request.headers.get(name), { viaCloudflare: keyOk });

  // v180: Cloudflare origin lock (PMS → Security center).
  // v184: the installer's checks of a staged release (one-time token, only in that process) are not locked out.
  if (locked && edge) {
    if (keyOk) void markEdgeSeen();
    const now = Date.now();
    // v198: locked, but the key stopped arriving (stale) — the owner is told at once, whatever the policy does next.
    if (edge.enforce && !keyOk && edgeDecision({ enforce: true, keyOk: false, lastSeenAt: edge.lastSeenAt, now }) === "open") void notifyEdgeOpen(edge);
    if (edgeDecision({ enforce: edge.enforce, keyOk, lastSeenAt: edge.lastSeenAt, now, path, policy: edge.policy }) === "block") {
      void recordSecurityEvent("origin_blocked", ip, path.slice(0, 60));
      return new NextResponse("Forbidden", { status: 403 });
    }
  }

  // The routes read the trusted address from here; whatever the visitor sent under this name is replaced, and the
  // origin key is not passed on.
  const headers = new Headers(request.headers);
  headers.set(CLIENT_IP_HEADER, ip);
  headers.set(CLIENT_IP_SOURCE_HEADER, ipSource);
  // v201 telemetry: one correlation id per request (kept when a trusted caller already sent a well-formed one), passed
  // to the routes and returned to the client, so a log line, an incident and a support report can be matched.
  const incoming = request.headers.get(CORRELATION_HEADER) ?? "";
  const correlationId = /^[A-Za-z0-9-]{8,64}$/.test(incoming) ? incoming : crypto.randomUUID();
  headers.set(CORRELATION_HEADER, correlationId);
  headers.delete(EDGE_HEADER);
  headers.delete(SMOKE_HEADER);
  // Not proved to come through Cloudflare: a CF-Connecting-IP it carries was written by the sender, not passed on.
  if (!keyOk) headers.delete("cf-connecting-ip");
  const next = () => { const r = NextResponse.next({ request: { headers } }); r.headers.set(CORRELATION_HEADER, correlationId); return r; };

  if (!roleRouted(path)) return next();
  const role = configuredRole();
  const decision = routeForRole(role, path);

  if (decision.action === "allow") return next();
  if (decision.action === "not-found") {
    return NextResponse.json({ ok: false, error: "NOT_FOUND" }, { status: 404 });
  }

  if (role === "pms" && ["/book", "/check-in", "/manage-booking", "/pay-balance", "/review", "/tv", "/partner", "/unsubscribe"].some((p) => decision.destination === p || decision.destination.startsWith(`${p}/`))) {
    return NextResponse.redirect(new URL(decision.destination + request.nextUrl.search, process.env.BOOKING_ORIGIN));
  }
  return NextResponse.redirect(new URL(decision.destination, request.url));
}

export const config = {
  // v180: every request except the build's static files (the origin lock and the trusted address apply everywhere).
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
