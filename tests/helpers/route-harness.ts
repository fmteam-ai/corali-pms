// Route contract harness: run a REAL Next.js route handler (app/api/**/route.ts) in-process, with a real Request, against
// the real schema (PGlite). Every module of the app is the real one (transpiled on the fly), except a small, contained
// set of stubs: the database pool (→ PGlite), the signed-in user (no cookies here), the step-up check (password + 2FA),
// next/headers and the environment. Not a test file itself (tests/*.test.ts only).
import { readFileSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createRequire } from "node:module";
import vm from "node:vm";
import ts from "typescript";
import { PGlite } from "@electric-sql/pglite";

type Row = Record<string, unknown>;
export type Q = (sql: string, params?: unknown[]) => Promise<{ rows: Row[]; rowCount: number }>;
type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export const OWNER = "hotel-corali";
export const ORIGIN = "https://pms.example";

/** A fresh PGlite with server/postgres-schema.sql — one connection, transactions serialised like pg row locks. */
export async function freshDb() {
  const pg = new PGlite();
  await pg.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const query: Q = async (sql, params = []) => { const r = await pg.query<Row>(sql, params); return { rows: r.rows, rowCount: r.affectedRows || r.rows.length }; };
  let chain: Promise<void> = Promise.resolve();
  const lock = async () => { let release!: () => void; const prev = chain; chain = new Promise<void>((r) => { release = r; }); await prev; return release; };
  const tx = async <T>(fn: (c: { query: Q }) => Promise<T>): Promise<T> => {
    const release = await lock();
    try { await query("BEGIN"); const r = await fn({ query }); await query("COMMIT"); return r; } catch (e) { await query("ROLLBACK"); throw e; } finally { release(); }
  };
  // pool.query is NOT serialised: code inside a transaction may call db().query (one connection, like the other tests)
  const pool = { query, connect: async () => { const release = await lock(); return { query, release }; } };
  return { pg, query, tx, pool, c: { query } };
}
export type DB = Awaited<ReturnType<typeof freshDb>>;

export type TestUser = { id: number; ownerId: string; username: string; role: string; permissions: Record<string, boolean>; displayName?: string };

/** What the stubs answer; tests change it between calls. */
export const harness: {
  db: DB | null;
  user: TestUser | null;
  /** verifyStepUp's answer: null = verified, else the refusal code (e.g. "STEP_UP_FAILED") */
  stepUp: (what: string, s: unknown, opts: { requireSecondFactor?: boolean }) => string | null;
  stepUpCalls: { what: string; requireSecondFactor: boolean }[];
} = {
  db: null,
  user: null,
  stepUp: (_w, s) => (s && typeof s === "object" && (s as { password?: string }).password ? null : "STEP_UP_REQUIRED"),
  stepUpCalls: [],
};

const ROOT = resolve(".");
const nodeRequire = createRequire(resolve("package.json"));
const cache = new Map<string, { exports: Any }>();
const stubs = new Map<string, Any>();

function resolveTs(from: string, spec: string): string | null {
  let base: string;
  if (spec.startsWith("@/")) base = resolve(ROOT, spec.slice(2));
  else if (spec.startsWith("./") || spec.startsWith("../")) base = resolve(dirname(from), spec);
  else return null;
  for (const cand of [base, `${base}.ts`, `${base}.tsx`, resolve(base, "index.ts")]) if (/\.(ts|tsx)$/.test(cand) && existsSync(cand)) return cand;
  return existsSync(base) ? base : null; // .mjs / .js / .json: Node's own loader
}

function load(abs: string): Any {
  if (stubs.has(abs)) return stubs.get(abs);
  const hit = cache.get(abs);
  if (hit) return hit.exports;
  if (!/\.(ts|tsx)$/.test(abs)) return nodeRequire(abs);
  const js = ts.transpileModule(readFileSync(abs, "utf8"), { fileName: abs, compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const mod = { exports: {} as Any };
  cache.set(abs, mod);
  const localRequire = createRequire(abs);
  const req = (spec: string) => {
    if (stubs.has(spec)) return stubs.get(spec);
    const p = resolveTs(abs, spec);
    return p ? load(p) : localRequire(spec);
  };
  const fn = vm.runInThisContext(`(function (exports, require, module, __filename, __dirname) {${js}\n})`, { filename: abs });
  fn(mod.exports, req, mod, abs, dirname(abs));
  return mod.exports;
}

let installed = false;
/** Install the stubs (once per process). */
export function installHarness() {
  if (installed) return;
  installed = true;
  const realEnv = load(resolve("lib/env.ts"));
  const testEnv = realEnv.parseEnv({ NODE_ENV: "test", DATABASE_URL: "postgres://pglite.invalid/test", SESSION_SECRET: "x".repeat(40), PMS_ORIGIN: ORIGIN, BOOKING_ORIGIN: "https://booking.example", PMS_OWNER_ID: OWNER, PMS_DOCUMENT_KEY: "k".repeat(64) });
  stubs.set(resolve("lib/env.ts"), { ...realEnv, env: () => testEnv, documentKey: () => testEnv.PMS_DOCUMENT_KEY });
  const cur = () => { if (!harness.db) throw new Error("harness.db not set"); return harness.db; };
  stubs.set(resolve("lib/db.ts"), { db: () => cur().pool, withTransaction: (fn: (c: unknown) => Promise<unknown>) => cur().tx(fn as never) });
  const { can } = load(resolve("lib/security/permissions.ts"));
  const currentUser = async () => harness.user;
  stubs.set(resolve("lib/auth.ts"), {
    currentUser,
    requireUser: currentUser,
    // a permission check inside a route (the real one also audits the denial)
    forbidden: async () => Response.json({ ok: false, error: "FORBIDDEN" }, { status: 403 }),
    requireApiUser: async (permission: string) => {
      const u = harness.user;
      if (!u) return Response.json({ ok: false, error: "UNAUTHENTICATED" }, { status: 401 });
      if (!can(u.role, permission, u.permissions)) return Response.json({ ok: false, error: "FORBIDDEN" }, { status: 403 });
      return u;
    },
  });
  stubs.set(resolve("lib/step-up.ts"), {
    STEP_UP_WINDOW_MS: 15 * 60_000, STEP_UP_MAX_FAILS: 5,
    verifyStepUp: async (_owner: string, _user: number, what: string, s: unknown, opts: { requireSecondFactor?: boolean } = {}) => {
      harness.stepUpCalls.push({ what, requireSecondFactor: opts.requireSecondFactor === true });
      return harness.stepUp(what, s, opts);
    },
  });
  stubs.set("next/headers", { headers: async () => new Headers(), cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }) });
}

/** The real route module (POST / GET exports), with the stubs above. */
export function loadRoute(path: string): { GET?: (req?: Request) => Promise<Response>; POST?: (req: Request, ctx?: unknown) => Promise<Response> } {
  installHarness();
  return load(resolve(path));
}
/** Any real app module (e.g. lib/tv-commands.ts) through the same loader — the same instance the routes use. */
export function loadModule(path: string): Any { installHarness(); return load(resolve(path)); }

export const owner = (id = 1): TestUser => ({ id, ownerId: OWNER, username: `owner${id}`, role: "owner", permissions: {} });
export const admin = (id = 2): TestUser => ({ id, ownerId: OWNER, username: `admin${id}`, role: "admin", permissions: {} });

/** POST a JSON body the way the browser does (same-origin fetch). Returns status + parsed body. */
export async function post(route: { POST?: (req: Request, ctx?: unknown) => Promise<Response> }, url: string, body: unknown) {
  const req = new Request(`${ORIGIN}${url}`, { method: "POST", headers: { "Content-Type": "application/json", Origin: ORIGIN, "Sec-Fetch-Site": "same-origin" }, body: JSON.stringify(body) });
  const res = await route.POST!(req, { params: Promise.resolve({}) });
  return { status: res.status, body: await res.json() as Any };
}
export async function get(route: { GET?: (req?: Request) => Promise<Response> }, url: string) {
  const res = await route.GET!(new Request(`${ORIGIN}${url}`, { headers: { "Sec-Fetch-Site": "same-origin" } }));
  return { status: res.status, body: await res.json() as Any };
}
