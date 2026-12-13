// Static guard for the Social / Marketing / video route contracts: every API call site in those pages must have an
// entry in tests/helpers-marketing-contract-list.ts (route + method + the fields the page reads), every entry must point
// at a route file that exports that method, and every error code a route answers literally must have a text in the
// page that calls it (or in the label modules it uses). A new fetch, a renamed route, or a new code fails here.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { CONTRACTS } from "./helpers-marketing-contract-list.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
// The Corali TV pages have their own contract tests.
const SCOPE = ["app/pms/marketing", "app/pms/social", "app/pms/campaigns", "app/pms/approvals", "app/pms/ai-usage"];

function files(dir: string): string[] {
  const abs = join(ROOT, dir);
  if (!existsSync(abs)) return [];
  return readdirSync(abs).flatMap((n) => {
    const p = join(abs, n);
    return statSync(p).isDirectory() ? files(relative(ROOT, p)) : /\.tsx?$/.test(n) ? [relative(ROOT, p)] : [];
  });
}

type Site = { file: string; line: number; url: string; method: string };
/** Every "/api/pms/…" reference in the scoped pages, with the HTTP method of the call it belongs to. */
function callSites(): Site[] {
  const out: Site[] = [];
  for (const file of SCOPE.flatMap(files)) {
    const src = read(file);
    for (const m of src.matchAll(/["'`](\/api\/pms\/[^"'`?$]*)/g)) {
      if (/\/api\/pms\/tv/.test(m[1])) continue;
      const tail = src.slice(m.index, m.index + 400).split("\n")[0];
      // fetch("/x", { method: "POST" … }) or a helper send("/x", "PUT", …); an <a href> / <img src> / plain fetch is a GET
      const line = src.slice(0, m.index).split("\n").length, url = m[1].replace(/\/$/, "");
      if (/\{\s*method\s*[,}]/.test(tail)) {
        // fetch(url, { method, … }) inside a helper: the methods are the ones its callers pass, e.g. call("PUT", …)
        const fn = [...src.slice(0, m.index).matchAll(/(?:function\s+(\w+)\s*\(|const\s+(\w+)\s*=\s*(?:async\s*)?\()/g)].at(-1);
        const name = fn?.[1] ?? fn?.[2] ?? "";
        const methods = new Set([...src.matchAll(new RegExp(`\\b${name}\\(\\s*["'](GET|POST|PUT|PATCH|DELETE)["']`, "g"))].map((x) => x[1]));
        assert.ok(name && methods.size, `${file}:${line}: cannot tell the HTTP method of this call`);
        for (const method of methods) out.push({ file, line, url, method });
        continue;
      }
      const method = /method:\s*["'](POST|PUT|PATCH|DELETE)["']/.exec(tail)?.[1] ?? /^["'`][^"'`]*["'`],\s*["'](POST|PUT|PATCH|DELETE)["']/.exec(tail)?.[1] ?? "GET";
      out.push({ file, line, url, method });
    }
  }
  return out;
}
/** "/api/pms/marketing/video-file/" (a template with an id) → the dynamic route file. */
function routeFileFor(url: string): string | null {
  const direct = `app${url}/route.ts`;
  if (existsSync(join(ROOT, direct))) return direct;
  const parent = url.replace(/\/[^/]*$/, "") || url;
  const dir = join(ROOT, `app${url.endsWith("/") ? url : parent}`);
  const base = existsSync(join(ROOT, `app${url}`)) ? join(ROOT, `app${url}`) : dir;
  if (existsSync(base)) for (const n of readdirSync(base)) if (/^\[.+\]$/.test(n) && existsSync(join(base, n, "route.ts"))) return relative(ROOT, join(base, n, "route.ts"));
  return null;
}
const exportsMethod = (src: string, method: string) => new RegExp(`export (async function|const) ${method}\\b`).test(src);

test("every API call site in the Social / Marketing / video pages has a contract entry and an existing route", () => {
  const sites = callSites();
  assert.ok(sites.length >= 20, `call sites found: ${sites.length}`);
  const problems: string[] = [];
  for (const s of sites) {
    const route = routeFileFor(s.url);
    if (!route) { problems.push(`${s.file}:${s.line} calls ${s.method} ${s.url} — no such route`); continue; }
    if (!exportsMethod(read(route), s.method)) problems.push(`${s.file}:${s.line} calls ${s.method} ${s.url} — ${route} does not export ${s.method}`);
    const c = Object.values(CONTRACTS).find((x) => x.route === route && x.method === s.method);
    if (!c) problems.push(`${s.file}:${s.line} ${s.method} ${s.url} — no entry in tests/helpers-marketing-contract-list.ts`);
    else if (!c.ui.includes(s.file)) problems.push(`${s.file}:${s.line} ${s.method} ${s.url} — the contract entry does not list this page`);
  }
  assert.deepEqual(problems, []);
});

test("every contract entry points at a real route method and is still used by its pages", () => {
  const sites = callSites();
  const problems: string[] = [];
  for (const [key, c] of Object.entries(CONTRACTS)) {
    if (!existsSync(join(ROOT, c.route))) { problems.push(`${key}: ${c.route} does not exist`); continue; }
    if (!exportsMethod(read(c.route), c.method)) problems.push(`${key}: ${c.route} does not export ${c.method}`);
    for (const ui of c.ui) {
      if (!existsSync(join(ROOT, ui))) { problems.push(`${key}: page ${ui} does not exist`); continue; }
      // the dashboard page reads the same state server-side (dashboardState) that GET /api/pms/marketing/analytics answers
      if (key === "analytics.get") { if (!/dashboardState\(/.test(read(ui))) problems.push(`${key}: ${ui} no longer reads dashboardState`); continue; }
      if (!sites.some((s) => s.file === ui && routeFileFor(s.url) === c.route && s.method === c.method)) problems.push(`${key}: ${ui} no longer calls ${c.method} ${c.route} (stale entry)`);
    }
  }
  assert.deepEqual(problems, []);
});

// Label modules the pages use for codes (studio, video editor, assets page via pms-i18n «ma.err.*»).
const LABELS = ["lib/marketing/studio-labels.ts", "lib/marketing/video-labels.ts"].map(read).join("\n");
const I18N = read("lib/pms-i18n.ts");
/** Codes a route answers literally (error: "X"); lib-thrown codes are covered by the flow tests. */
function literalCodes(route: string): string[] {
  const src = read(route);
  const own = [...src.matchAll(/error:\s*"([A-Z][A-Z0-9_]+)"/g)].map((m) => m[1]);
  // shared helpers the route answers through
  const shared = /from "\.\.\/(\.\.\/)?_shared"/.test(src) ? [...read("app/api/pms/marketing/_shared.ts").matchAll(/error:\s*"([A-Z][A-Z0-9_]+)"/g)].map((m) => m[1]) : [];
  return [...new Set([...own, ...shared, "UNAUTHENTICATED", "FORBIDDEN"])];
}
const mapped = (code: string, ui: string) => new RegExp(`\\b${code}\\s*:`).test(ui) || new RegExp(`\\b${code}\\s*:`).test(LABELS) || (/ma\.err\./.test(ui) && I18N.includes(`"ma.err.${code}"`));

test("every error code a route answers literally has a text in the page that calls it", () => {
  const problems: string[] = [];
  for (const [key, c] of Object.entries(CONTRACTS)) {
    if (!c.errorReads.includes("error")) continue; // GET-only state reads / file links show no code
    const ui = c.ui.map(read).join("\n");
    for (const code of literalCodes(c.route)) if (!mapped(code, ui)) problems.push(`${key}: ${c.route} answers ${code}; ${c.ui.join(", ")} has no text for it`);
  }
  assert.deepEqual(problems, []);
});
