// 2nd independent review of Corali TV 1.30 (14/12/2026), findings 7 + 8: the page shim (app/tv/[token]/tv-bridge.ts)
// accepts the app's port only with no source window, an empty origin (what WebView.postWebMessage delivers) or the
// page's own origin, the exact hello and one port; a port the app REPLACES bumps a generation the page re-queries on.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

type Handler = (e: { data: unknown; source: unknown; origin: unknown; ports: unknown[] }) => void;
const ORIGIN = "https://booking.hotelcorali.gr";
let onMessage: Handler | null = null;
(globalThis as unknown as { window: unknown }).window = {
  addEventListener: (type: string, h: Handler) => { if (type === "message") onMessage = h; },
  location: { origin: ORIGIN },
};
const shim = await import("../app/tv/[token]/tv-bridge.ts");

/** A fake MessagePort: records what the page posts, answers «installed» with the packages it was asked. */
function fakePort(name: string) {
  const sent: string[] = [];
  const p = {
    name, sent, closed: false, onmessage: null as null | ((ev: { data: string }) => void),
    postMessage(m: string) {
      sent.push(m);
      const q = JSON.parse(m);
      if (q.op === "installed") queueMicrotask(() => p.onmessage?.({ data: JSON.stringify({ id: q.id, result: JSON.stringify([`${name}.pkg`]) }) }));
    },
    close() { p.closed = true; },
  };
  return p;
}
const hello = (port: unknown, origin: unknown = "", source: unknown = null) => onMessage!({ data: shim.BRIDGE_HELLO, source, origin, ports: [port] });

test("finding 7: the port is accepted only with origin \"\" (postWebMessage) or the page's own origin — never another origin", () => {
  const port = { postMessage() {} } as unknown as MessagePort;
  assert.equal(shim.acceptBridgeMessage({ data: shim.BRIDGE_HELLO, source: null, origin: "", ports: [port] }, ORIGIN), port, "the app: postWebMessage dispatches with an empty origin");
  assert.equal(shim.acceptBridgeMessage({ data: shim.BRIDGE_HELLO, source: null, origin: ORIGIN, ports: [port] }, ORIGIN), port, "the page's own origin");
  assert.equal(shim.acceptBridgeMessage({ data: shim.BRIDGE_HELLO, source: null, origin: "https://www.youtube.com", ports: [port] }, ORIGIN), null, "another origin");
  assert.equal(shim.acceptBridgeMessage({ data: shim.BRIDGE_HELLO, source: null, origin: "null", ports: [port] }, ORIGIN), null, "an opaque origin");
  assert.equal(shim.acceptBridgeMessage({ data: shim.BRIDGE_HELLO, source: null, ports: [port] }, ORIGIN), null, "no origin field at all");
  assert.equal(shim.acceptBridgeMessage({ data: shim.BRIDGE_HELLO, source: null, origin: ORIGIN, ports: [port] }, null), null, "own origin unknown: only \"\"");
  // the earlier checks stay
  assert.equal(shim.acceptBridgeMessage({ data: shim.BRIDGE_HELLO, source: {}, origin: "", ports: [port] }, ORIGIN), null, "a frame's postMessage has a source window");
  assert.equal(shim.acceptBridgeMessage({ data: "corali-tv-bridge:2", source: null, origin: "", ports: [port] }, ORIGIN), null, "not the exact hello");
  assert.equal(shim.acceptBridgeMessage({ data: shim.BRIDGE_HELLO, source: null, origin: "", ports: [port, port] }, ORIGIN), null, "two ports");
  assert.equal(shim.acceptBridgeMessage({ data: shim.BRIDGE_HELLO, source: null, origin: "", ports: [] }, ORIGIN), null, "no port");
});

test("finding 8: a replaced port bumps the generation (the page re-queries) and the next query goes to the NEW port", async () => {
  assert.ok(onMessage, "the shim listens for the app's message when it loads");
  assert.equal(shim.bridgeGeneration(), 0, "no bridge yet");
  const a = fakePort("a");
  hello(a);
  assert.equal(shim.bridgeGeneration(), 1);
  assert.deepEqual(await shim.installedApps(["x"]), ["a.pkg"]);
  hello(fakePort("evil"), "https://evil.example");
  assert.equal(shim.bridgeGeneration(), 1, "a refused message changes nothing");
  const b = fakePort("b");
  hello(b);
  assert.equal(shim.bridgeGeneration(), 2, "the app replaced its port (page reload / app restart): a new generation");
  assert.equal(a.closed, true, "the old port is closed");
  assert.deepEqual(await shim.installedApps(["x"]), ["b.pkg"], "asked again over the new port");
});

test("finding 8: the page reads the bridge with useSyncExternalStore and keys its queries on the generation", () => {
  const shimSrc = readFileSync("app/tv/[token]/tv-bridge.ts", "utf8");
  assert.match(shimSrc, /useSyncExternalStore\(subscribe, bridgeGeneration, \(\) => 0\)/);
  assert.doesNotMatch(shimSrc, /useState|setTick/, "no render-time read of module state behind a tick counter");
  assert.match(shimSrc, /NO third-party script may\s*\/\/\s*ever be loaded into the \/tv main frame/, "the main-frame rule is written down");
  const screen = readFileSync("app/tv/[token]/tv-screen.tsx", "utf8");
  assert.match(screen, /\}, \[appPackages, bridgeGen\]\);/, "installed apps re-queried on a new port");
  const assistant = readFileSync("app/tv/[token]/tv-assistant.tsx", "utf8");
  assert.match(assistant, /\}, \[bridgeGen\]\);/, "voice availability re-queried on a new port");
  for (const p of ["app/tv/[token]/tv-screen.tsx", "app/tv/[token]/tv-assistant.tsx", "app/tv/[token]/page.tsx", "app/tv/[token]/layout.tsx"]) {
    let s = ""; try { s = readFileSync(p, "utf8"); } catch { continue; }
    assert.doesNotMatch(s, /next\/script|<script[^>]+src=/i, `${p}: no third-party script in the TV page's main frame`);
  }
});
