// Route-contract helper for the Social / Marketing / video pages (self-contained; the TV contract tests have their own).
// It lets a test call the REAL exported route handlers (app/api/pms/**/route.ts) in-process against the REAL schema:
//  • module hooks resolve the «@/…» alias and extensionless imports the way Next does, and replace only
//    «next/headers» (cookies / headers come from the current fake request) and «next/navigation» (redirect throws);
//  • the database is PGlite with server/postgres-schema.sql, handed to lib/db through its own global pool slot
//    (globalThis.coraliPool), so lib/db, lib/auth and every lib module run unchanged;
//  • authentication is real: a staff user and a session row are inserted, and the session cookie is sent. Switching
//    user = switching cookie; permissions are the real role / permissions_json checks.
// Nothing here is imported by product code.
import { registerHooks } from "node:module";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { randomBytes } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { hashToken } from "../lib/security/tokens.ts";

export const ROOT = resolvePath(fileURLToPath(new URL("..", import.meta.url)));
export const OWNER = "hotel-corali";
export const PMS_ORIGIN = "https://pms.contract.test";
export const BOOKING_ORIGIN = "https://booking.contract.test";

type Ctx = { cookie: string | null; headers: Headers; jar?: Record<string, string> };
const g = globalThis as typeof globalThis & { __mkContract?: Ctx; coraliPool?: unknown };

const NEXT_HEADERS = `data:text/javascript,${encodeURIComponent(`
const ctx = () => globalThis.__mkContract ?? { cookie: null, headers: new Headers() };
const value = (c, n) => (n === "corali_pms_session" ? c.cookie : c.jar?.[n]) ?? null;
export async function cookies() { const c = ctx(); return { get: (n) => (value(c, n) ? { name: n, value: value(c, n) } : undefined), getAll: () => [], has: (n) => Boolean(value(c, n)), set() {}, delete() {} }; }
export async function headers() { return ctx().headers; }
`)}`;
const NEXT_NAVIGATION = `data:text/javascript,${encodeURIComponent(`
export function redirect(url) { throw new Error("NEXT_REDIRECT:" + url); }
export function notFound() { throw new Error("NEXT_NOT_FOUND"); }
export function useRouter() { throw new Error("client only"); }
`)}`;

const isFile = (p: string) => { try { return statSync(p).isFile(); } catch { return false; } };
function withExtension(base: string): string | null {
  for (const c of [base, `${base}.ts`, `${base}.tsx`, `${base}.mjs`, `${base}.js`, join(base, "index.ts")]) if (isFile(c)) return c;
  return null;
}

let hooked = false;
/** Install the module hooks (idempotent). Must run before any route module is imported. */
export function installHooks() {
  if (hooked) return;
  hooked = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "next/headers") return { url: NEXT_HEADERS, shortCircuit: true, format: "module" };
      if (specifier === "next/navigation") return { url: NEXT_NAVIGATION, shortCircuit: true, format: "module" };
      if (specifier.startsWith("@/")) {
        const f = withExtension(join(ROOT, specifier.slice(2)));
        if (f) return { url: pathToFileURL(f).href, shortCircuit: true };
      }
      if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL?.startsWith("file:")) {
        const base = fileURLToPath(new URL(specifier, context.parentURL));
        if (!isFile(base)) {
          const f = withExtension(base);
          if (f) return { url: pathToFileURL(f).href, shortCircuit: true };
        }
      }
      try {
        return nextResolve(specifier, context);
      } catch (e) {
        // Package subpaths without an «exports» map (e.g. «next/server») resolve to «<subpath>.js» under the bundler.
        if (/^[a-z@][^:]*\/[^/]+$/.test(specifier) && !specifier.endsWith(".js") && (e as { code?: string }).code === "ERR_MODULE_NOT_FOUND") return nextResolve(`${specifier}.js`, context);
        throw e;
      }
    },
  });
}

type Row = Record<string, unknown>;
export type ContractDb = Awaited<ReturnType<typeof startContractDb>>;

/** Environment + PGlite with the real schema, wired into lib/db's global pool. Call once per test file. */
export async function startContractDb() {
  const media = mkdtempSync(join(tmpdir(), "corali-mk-contract-"));
  Object.assign(process.env, {
    NODE_ENV: "test", DATABASE_URL: "postgres://contract@localhost:5432/contract", SESSION_SECRET: "s".repeat(40),
    PMS_ORIGIN, BOOKING_ORIGIN, PMS_OWNER_ID: OWNER, PMS_DOCUMENT_KEY: "k".repeat(48), MARKETING_MEDIA_DIR: media,
  });
  installHooks();
  // pg (lib/db) returns BIGINT / NUMERIC as numbers; PGlite is told to do the same.
  const pg = new PGlite({ parsers: { 20: (v: string) => Number(v), 1700: (v: string) => Number(v) } });
  await pg.exec(readFileSync(join(ROOT, "server/postgres-schema.sql"), "utf8"));
  const run = async (text: string | { text: string; values?: unknown[] }, params?: unknown[]) => {
    const sql = typeof text === "string" ? text : text.text;
    const values = typeof text === "string" ? params : text.values ?? params;
    const r = await pg.query<Row>(sql, values as unknown[] | undefined);
    return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length, fields: r.fields };
  };
  // One PGlite session: transactions are serialised among themselves (plain queries are not, as with a real pool a
  // query issued inside a transaction's work would otherwise wait for itself).
  let chain: Promise<void> = Promise.resolve();
  const pool = {
    query: run,
    on() { return pool; },
    async end() { /* closed by stop() */ },
    async connect() {
      let release!: () => void;
      const prev = chain;
      chain = new Promise<void>((r) => { release = r; });
      await prev;
      return { query: run, release: () => release() };
    },
  };
  g.coraliPool = pool;
  g.__mkContract = { cookie: null, headers: new Headers() };

  let users = 0;
  /** A real staff user + session; returns its cookie token. */
  async function staff(role: "owner" | "admin" | "reception" | "readonly", permissions: Record<string, boolean> = {}, ownerId = OWNER) {
    users += 1;
    const now = Date.now(), token = randomBytes(32).toString("base64url");
    const id = Number((await run(`INSERT INTO pms_staff_users(owner_id,username,display_name,email,password_hash,totp_secret,permissions_json,active,created_at,updated_at,role) VALUES($1,$2,$3,$4,'x','',$5,1,$6,$6,$7) RETURNING id`,
      [ownerId, `${role}${users}`, `${role} ${users}`, `${role}${users}@contract.test`, JSON.stringify(permissions), now, role])).rows[0].id);
    await run(`INSERT INTO pms_sessions(owner_id,token_hash,expires_at,created_at,last_seen_at,staff_user_id) VALUES($1,$2,$3,$4,$4,$5)`, [ownerId, hashToken(token), now + 3_600_000, now, id]);
    return { id, token, role };
  }

  return {
    pg, query: run, media, staff,
    async stop() { await pg.close(); rmSync(media, { recursive: true, force: true }); },
  };
}

export type Staff = { id: number; token: string; role: string };
type Handler = (request: Request, context?: unknown) => Promise<Response>;
export type Answer = { status: number; body: Record<string, unknown> & { ok?: boolean; error?: string }; text: string; headers: Headers };

/** Call a route handler as the given staff user (null = signed out), from the PMS origin. */
export async function call(handler: Handler, as: Staff | null, init: { method?: string; url?: string; json?: unknown; body?: BodyInit; headers?: Record<string, string>; params?: Record<string, string>; cookies?: Record<string, string> } = {}): Promise<Answer> {
  const method = init.method ?? (init.json === undefined && init.body === undefined ? "GET" : "POST");
  const headers = new Headers({ origin: PMS_ORIGIN, "sec-fetch-site": "same-origin", ...(init.json !== undefined ? { "content-type": "application/json" } : {}), ...init.headers });
  const request = new Request(new URL(init.url ?? "/api/pms/x", PMS_ORIGIN), { method, headers, body: init.json !== undefined ? JSON.stringify(init.json) : init.body });
  g.__mkContract = { cookie: as?.token ?? null, headers, jar: init.cookies };
  try {
    const res = await handler(request, init.params ? { params: Promise.resolve(init.params) } : undefined);
    const text = await res.text();
    let body: Answer["body"] = {};
    try { body = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, body, text, headers: res.headers };
  } finally {
    g.__mkContract = { cookie: null, headers: new Headers() };
  }
}

/** Import a route module by its app path, e.g. "app/api/pms/marketing/assets/route.ts". */
export async function route<T = Record<string, Handler>>(path: string): Promise<T> {
  installHooks();
  const file = join(ROOT, path);
  if (!existsSync(file)) throw new Error(`route not found: ${path}`);
  return (await import(pathToFileURL(file).href)) as T;
}

/** Every field the page reads must be present (value may be null) — the contract. */
export function missing(body: Record<string, unknown>, fields: readonly string[]): string[] {
  return fields.filter((f) => {
    let cur: unknown = body;
    for (const k of f.split(".")) {
      if (cur === null || typeof cur !== "object" || !(k in (cur as Record<string, unknown>))) return true;
      cur = (cur as Record<string, unknown>)[k];
    }
    return false;
  });
}
