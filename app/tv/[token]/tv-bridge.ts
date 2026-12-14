"use client";
// Corali TV 1.30 (security review 14/12/2026, finding 2): the welcome page talks to the Android app over a private
// MessagePort instead of window.CoraliTVApp / window.CoraliTVVoice. Those globals (addJavascriptInterface) were injected
// into EVERY frame of the WebView, the YouTube player's iframe included. The 1.30 app gives the port only to the MAIN
// frame of the hotel's own origin (WebView.postWebMessage with that exact target origin, after every page load); a
// frame's own postMessage always has a source window, the app's has none — so an iframe can neither get the port nor
// pose as the app.
//
// Backwards compatible: a 1.29 (or older) app has no port but still injects the globals — then they are used as before.
// Every call is async (a port answers by message); a bridge that is absent or does not answer gives the «no» answer.
import { useEffect, useState } from "react";

/** The message the 1.30 app posts (with the port) to the page's main frame. */
export const BRIDGE_HELLO = "corali-tv-bridge:1";
const TIMEOUT_MS = 5_000;

type LegacyApp = { installed: (json: string) => string; open: (pkg: string) => boolean };
type LegacyVoice = { available: () => boolean; listen: (locale: string) => boolean; speak: (text: string, locale: string) => void; stop: () => void };
type Waiter = { resolve: (v: unknown) => void; timer: ReturnType<typeof setTimeout> };

let port: MessagePort | null = null;
let nextId = 1;
const waiters = new Map<number, Waiter>();
const listeners = new Set<() => void>();

const legacy = () => {
  if (typeof window === "undefined") return { app: undefined, voice: undefined };
  const w = window as unknown as { CoraliTVApp?: LegacyApp; CoraliTVVoice?: LegacyVoice };
  return { app: w.CoraliTVApp, voice: w.CoraliTVVoice };
};

/** Accept a port only from the app itself: the app's message has no source window (a frame's postMessage always has one). */
export function acceptBridgeMessage(e: { data: unknown; source: unknown; ports?: readonly MessagePort[] }): MessagePort | null {
  if (e.source !== null || e.data !== BRIDGE_HELLO || !e.ports || e.ports.length !== 1) return null;
  return e.ports[0];
}

function onReply(ev: MessageEvent) {
  let msg: { id?: unknown; result?: unknown };
  try { msg = JSON.parse(String(ev.data)); } catch { return; }
  const id = Number(msg.id);
  const w = waiters.get(id);
  if (!w) return;
  waiters.delete(id);
  clearTimeout(w.timer);
  w.resolve(msg.result);
}

// Registered when this module loads (before React hydrates): the app also re-offers the port until the page says hello.
if (typeof window !== "undefined") {
  window.addEventListener("message", (e) => {
    const p = acceptBridgeMessage(e);
    if (!p) return;
    try { port?.close(); } catch { /* old page context */ }
    port = p;
    port.onmessage = onReply;
    port.postMessage(JSON.stringify({ id: 0, op: "hello" }));
    for (const l of listeners) l();
  });
}

function call<T>(op: string, args: unknown[], fallback: T): Promise<T> {
  const p = port;
  if (!p) return Promise.resolve(fallback);
  return new Promise<T>((resolve) => {
    const id = nextId++;
    const timer = setTimeout(() => { waiters.delete(id); resolve(fallback); }, TIMEOUT_MS);
    waiters.set(id, { resolve: (v) => resolve(v === undefined || v === null ? fallback : (v as T)), timer });
    try { p.postMessage(JSON.stringify({ id, op, args })); } catch { clearTimeout(timer); waiters.delete(id); resolve(fallback); }
  });
}
function send(op: string, args: unknown[]) {
  try { port?.postMessage(JSON.stringify({ id: -1, op, args })); } catch { /* app gone */ }
}

/** Is any bridge there (the 1.30 port or the older app's globals)? Re-renders when the port arrives. */
export function useTvBridge(): boolean {
  const [, setTick] = useState(0);
  useEffect(() => {
    const l = () => setTick((n) => n + 1);
    listeners.add(l);
    return () => { listeners.delete(l); };
  }, []);
  return port !== null || Boolean(legacy().app || legacy().voice);
}

/** Of these package names, the ones installed (and openable) on this TV. */
export async function installedApps(packages: string[]): Promise<string[]> {
  if (port) {
    const r = await call<unknown>("installed", [JSON.stringify(packages)], "[]");
    try { const a = JSON.parse(String(r)); return Array.isArray(a) ? a.filter((x): x is string => typeof x === "string") : []; } catch { return []; }
  }
  const app = legacy().app;
  if (!app) return [];
  try { return JSON.parse(app.installed(JSON.stringify(packages))) as string[]; } catch { return []; }
}

export async function openApp(pkg: string): Promise<boolean> {
  if (port) return Boolean(await call("open", [pkg], false));
  try { return Boolean(legacy().app?.open(pkg)); } catch { return false; }
}

export async function voiceAvailable(): Promise<boolean> {
  if (port) return Boolean(await call("voiceAvailable", [], false));
  try { return Boolean(legacy().voice?.available()); } catch { return false; }
}

/** Opens the TV's voice input; the words come back through window.coraliVoiceResult (as before). */
export async function voiceListen(locale: string): Promise<boolean> {
  if (port) return Boolean(await call("listen", [locale], false));
  try { return Boolean(legacy().voice?.listen(locale)); } catch { return false; }
}

export function voiceSpeak(text: string, locale: string): void {
  if (port) { send("speak", [text, locale]); return; }
  try { legacy().voice?.speak(text, locale); } catch { /* no voice output */ }
}

export function voiceStop(): void {
  if (port) { send("stop", []); return; }
  try { legacy().voice?.stop(); } catch { /* nothing playing */ }
}
