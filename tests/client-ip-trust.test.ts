// Review finding 5: CF-Connecting-IP is believed only when the request proved it came through Cloudflare (the origin
// key matched). Runs the REAL proxy.ts (route harness loader, PGlite) and reads the address it hands to the routes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { freshDb, harness, loadModule } from "./helpers/route-harness.ts";
import { CLIENT_IP_HEADER, EDGE_HEADER, edgeSecretHash, newEdgeSecret, pickClientIp } from "../scripts/security-core.mjs";

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const KEY = newEdgeSecret();
const g = globalThis as Any;

async function run(path: string, h: Record<string, string>, enforce = false) {
  harness.db ??= await freshDb();
  g.coraliEdge = { state: { hash: edgeSecretHash(KEY), enforce, lastSeenAt: Date.now(), policy: "open_all" }, at: Date.now() };
  const { proxy } = loadModule("proxy.ts");
  const { NextRequest } = loadModule("node_modules/next/server.js");
  const res = await proxy(new NextRequest(`https://pms.example${path}`, { headers: h }));
  return { status: res.status, ip: res.headers.get(`x-middleware-request-${CLIENT_IP_HEADER}`), cf: res.headers.get("x-middleware-request-cf-connecting-ip"), edge: res.headers.get(`x-middleware-request-${EDGE_HEADER}`) };
}

test("pickClientIp: CF-Connecting-IP only with viaCloudflare; else the right-most X-Forwarded-For, X-Real-IP, unknown", () => {
  const h = (x: Record<string, string>) => (n: string) => x[n] ?? null;
  assert.equal(pickClientIp(h({ "cf-connecting-ip": "9.9.9.9", "x-forwarded-for": "9.9.9.9, 203.0.113.7" })), "203.0.113.7");
  assert.equal(pickClientIp(h({ "cf-connecting-ip": "9.9.9.9" })), "unknown");
  assert.equal(pickClientIp(h({ "cf-connecting-ip": "84.1.2.3", "x-forwarded-for": "1.1.1.1, 84.1.2.3" }), { viaCloudflare: true }), "84.1.2.3");
  assert.equal(pickClientIp(h({ "cf-connecting-ip": "<x>", "x-forwarded-for": "84.1.2.3" }), { viaCloudflare: true }), "84.1.2.3");
  assert.equal(pickClientIp(h({ "x-real-ip": "10.0.0.5" })), "10.0.0.5");
});

test("proxy: a spoofed CF-Connecting-IP sent straight to the server (no origin key) is ignored and not passed on", async () => {
  const r = await run("/api/auth/login", { "cf-connecting-ip": "1.2.3.4", "x-forwarded-for": "1.2.3.4, 198.51.100.9" });
  assert.equal(r.ip, "198.51.100.9", "right-most X-Forwarded-For entry (added by our own front server)");
  assert.equal(r.cf, null, "the forged header is stripped");
  const wrongKey = await run("/api/auth/login", { "cf-connecting-ip": "1.2.3.4", "x-forwarded-for": "198.51.100.9", [EDGE_HEADER]: `${KEY}x` });
  assert.equal(wrongKey.ip, "198.51.100.9");
});

test("proxy: with the valid origin key, CF-Connecting-IP is honoured (and the key is not passed on)", async () => {
  const r = await run("/api/auth/login", { "cf-connecting-ip": "84.1.2.3", "x-forwarded-for": "6.6.6.6, 84.1.2.3, 172.70.1.1", [EDGE_HEADER]: KEY });
  assert.equal(r.ip, "84.1.2.3");
  assert.equal(r.cf, "84.1.2.3");
  assert.equal(r.edge, null);
  // exempt paths decide the same way when the key is sent
  assert.equal((await run("/api/health", { "cf-connecting-ip": "84.1.2.3", [EDGE_HEADER]: KEY })).ip, "84.1.2.3");
  assert.equal((await run("/api/health", { "cf-connecting-ip": "1.2.3.4" })).ip, "unknown");
});

test("proxy: a client-injected internal client-ip header is overwritten", async () => {
  const r = await run("/api/auth/login", { [CLIENT_IP_HEADER]: "7.7.7.7", "x-forwarded-for": "198.51.100.9" });
  assert.equal(r.ip, "198.51.100.9");
  const none = await run("/api/auth/login", { [CLIENT_IP_HEADER]: "7.7.7.7" });
  assert.equal(none.ip, "unknown");
});

test("proxy: lock on — no key still 403, the right key passes with the Cloudflare address", async () => {
  assert.equal((await run("/api/pms/reservations", { "cf-connecting-ip": "1.2.3.4" }, true)).status, 403);
  const ok = await run("/api/pms/reservations", { "cf-connecting-ip": "84.1.2.3", [EDGE_HEADER]: KEY }, true);
  assert.equal(ok.status, 200);
  assert.equal(ok.ip, "84.1.2.3");
});

test("request-limit clientIp(): without the proxy header, CF-Connecting-IP is not believed", () => {
  const { clientIp } = loadModule("lib/request-limit.ts");
  const req = (h: Record<string, string>) => new Request("https://pms.example/x", { headers: h });
  assert.equal(clientIp(req({ "cf-connecting-ip": "1.2.3.4", "x-forwarded-for": "198.51.100.9" })), "198.51.100.9");
  assert.equal(clientIp(req({ "cf-connecting-ip": "1.2.3.4" })), "unknown");
  assert.equal(clientIp(req({ [CLIENT_IP_HEADER]: "84.1.2.3", "cf-connecting-ip": "1.2.3.4" })), "84.1.2.3");
});

test("normalizeIp: strips ports, unwraps [v6], lowercases v6, rejects garbage (review 2, finding 2)", async () => {
  const { normalizeIp } = await import("../scripts/security-core.mjs");
  assert.equal(normalizeIp("1.2.3.4:5678"), "1.2.3.4");
  assert.equal(normalizeIp(" 1.2.3.4 "), "1.2.3.4");
  assert.equal(normalizeIp("[2001:DB8::1]:443"), "2001:db8::1");
  assert.equal(normalizeIp("[2001:db8::1]"), "2001:db8::1");
  assert.equal(normalizeIp("2001:DB8::1"), "2001:db8::1");
  assert.equal(normalizeIp("::ffff:1.2.3.4"), "::ffff:1.2.3.4");
  for (const bad of ["", "   ", "unknown", "1.2.3", "999.1.1.1", "1.2.3.4:99999", "1.2.3.4:", "::::::::::", "abc", "1.2.3.4.5", "<script>", "1.2.3.4 5.6.7.8", "2001:db8::1:8080:zz", null, undefined]) assert.equal(normalizeIp(bad as Any), null, String(bad));
});

test("pickClientIp: one address per client whatever the port, spaces and empty XFF entries", () => {
  const h = (x: Record<string, string>) => (n: string) => x[n] ?? null;
  assert.equal(pickClientIp(h({ "x-forwarded-for": "9.9.9.9, 203.0.113.7:51234" })), "203.0.113.7");
  assert.equal(pickClientIp(h({ "x-forwarded-for": "9.9.9.9 ,  203.0.113.7 , ," })), "203.0.113.7");
  assert.equal(pickClientIp(h({ "x-forwarded-for": "9.9.9.9, [2001:DB8::7]:443" })), "2001:db8::7");
  assert.equal(pickClientIp(h({ "x-forwarded-for": "9.9.9.9, garbage" })), "unknown", "a bad right-most entry is not skipped to a forgeable one");
  assert.equal(pickClientIp(h({ "cf-connecting-ip": "84.1.2.3:1" }), { viaCloudflare: true }), "84.1.2.3");
  assert.equal(pickClientIp(h({ "x-real-ip": " 10.0.0.5:80 " })), "10.0.0.5");
});

test("Passenger's client-address header (review 2, finding 3): used only under Passenger, never a forged XFF", async () => {
  const { PASSENGER_CLIENT_HEADER, explainClientIp } = await import("../scripts/security-core.mjs");
  const h = (x: Record<string, string>) => (n: string) => x[n] ?? null;
  // What Node receives behind Passenger: the visitor's X-Forwarded-For, then Passenger's own entry, joined by Node.
  const viaPassenger = { "x-forwarded-for": "6.6.6.6, 203.0.113.9", [PASSENGER_CLIENT_HEADER]: "203.0.113.9", "cf-connecting-ip": "7.7.7.7" };
  assert.deepEqual(explainClientIp(h(viaPassenger), { passenger: true }), { ip: "203.0.113.9", source: "passenger" });
  assert.deepEqual(explainClientIp(h({ ...viaPassenger, "x-forwarded-for": "6.6.6.6, 1.1.1.1" }), { passenger: true }), { ip: "203.0.113.9", source: "passenger" }, "the Passenger header wins over any XFF");
  // Not under Passenger: the header could be sent by anyone, so it is ignored.
  assert.deepEqual(explainClientIp(h({ [PASSENGER_CLIENT_HEADER]: "1.2.3.4", "x-forwarded-for": "198.51.100.9" }), { passenger: false }), { ip: "198.51.100.9", source: "x-forwarded-for" });
  // The origin key still takes precedence (Apache's peer is then a Cloudflare edge address).
  assert.deepEqual(explainClientIp(h({ ...viaPassenger, "cf-connecting-ip": "84.1.2.3" }), { passenger: true, viaCloudflare: true }), { ip: "84.1.2.3", source: "cloudflare" });
  // Default follows IN_PASSENGER.
  const before = process.env.IN_PASSENGER;
  try {
    process.env.IN_PASSENGER = "1";
    assert.equal(pickClientIp(h(viaPassenger)), "203.0.113.9");
    delete process.env.IN_PASSENGER;
    assert.equal(pickClientIp(h({ [PASSENGER_CLIENT_HEADER]: "1.2.3.4" })), "unknown");
  } finally { if (before === undefined) delete process.env.IN_PASSENGER; else process.env.IN_PASSENGER = before; }
});

test("proxy under Passenger: forged XFF / CF-Connecting-IP / X-Real-IP do not change the address", async () => {
  const { PASSENGER_CLIENT_HEADER } = await import("../scripts/security-core.mjs");
  const before = process.env.IN_PASSENGER;
  process.env.IN_PASSENGER = "1";
  try {
    const r = await run("/api/auth/login", { "x-forwarded-for": "203.0.113.66, 192.0.2.10", "cf-connecting-ip": "203.0.113.77", "x-real-ip": "203.0.113.88", [PASSENGER_CLIENT_HEADER]: "192.0.2.10" });
    assert.equal(r.ip, "192.0.2.10");
  } finally { if (before === undefined) delete process.env.IN_PASSENGER; else process.env.IN_PASSENGER = before; }
});

test("GET /api/health/client-ip: echoes the address the PMS decided and its source (owner diagnostic)", async () => {
  const { GET } = loadModule("app/api/health/client-ip/route.ts");
  const res = await GET(new Request("https://pms.example/api/health/client-ip", { headers: { [CLIENT_IP_HEADER]: "192.0.2.10", "x-forwarded-for": "203.0.113.66, 192.0.2.10", "x-corali-client-ip-source": "passenger" } }));
  assert.equal(res.headers.get("cache-control"), "no-store");
  const body = await res.json();
  assert.equal(body.ip, "192.0.2.10");
  assert.equal(body.source, "passenger");
  assert.equal(body.forwardedFor, "203.0.113.66, 192.0.2.10");
});
