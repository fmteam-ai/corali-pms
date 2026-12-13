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
