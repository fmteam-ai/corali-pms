// A minimal CommonJS bundler for the browser smoke tests: the app's .tsx / .ts / .mjs (transpiled with TypeScript)
// plus react / react-dom from node_modules, in one script. No build, no network.
// `@/…` resolves from the repository root (tsconfig paths); `next/image` is a plain <img> (no optimiser in a test page);
// `appStyles(ROOT)` is app/styles.css (the root layout's stylesheet) for a page that should look like the real one.
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import ts from "typescript";

/** Modules replaced in the browser bundle (spec → source). */
export const DEFAULT_STUBS = {
  // next/image → a plain <img> with the same src / alt / size (Next-only props dropped).
  "next/image": `export default function Image({ src, alt, width, height, priority, fill, quality, placeholder, blurDataURL, loader, unoptimized, ...rest }) {
  return <img src={typeof src === "string" ? src : src?.src} alt={alt} width={width} height={height} loading={priority ? "eager" : "lazy"} {...rest} />;
}`,
};

export function appStyles(ROOT) {
  return readFileSync(resolve(ROOT, "app/styles.css"), "utf8");
}

export function bundle(ROOT, entrySource, { stubs = DEFAULT_STUBS } = {}) {
  const mods = new Map(); // id → { code, deps: { spec: id } }
  const fromRoot = createRequire(resolve(ROOT, "package.json"));
  const file = (base, spec, from) => {
    for (const c of [base, `${base}.tsx`, `${base}.ts`, `${base}.mjs`, `${base}.js`, resolve(base, "index.tsx"), resolve(base, "index.ts")]) { try { if (readFileSync(c)) return c; } catch { /* next */ } }
    throw new Error(`cannot resolve ${spec} from ${from}`);
  };
  const resolveSpec = (from, spec) => {
    if (spec in stubs) return `<stub:${spec}>`;
    if (spec.startsWith("@/")) return file(resolve(ROOT, spec.slice(2)), spec, from);
    if (spec.startsWith(".")) return file(resolve(dirname(from), spec), spec, from);
    return createRequire(from.startsWith("<") ? resolve(ROOT, "package.json") : from).resolve(spec);
  };
  const add = (id, source) => {
    if (mods.has(id)) return;
    const own = /\.(tsx?|mjs)$/.test(id) || id.startsWith("<");
    if (source === undefined && id.startsWith("<stub:")) source = stubs[id.slice(6, -1)];
    const code = own ? ts.transpileModule(source ?? readFileSync(id, "utf8"), { fileName: id.startsWith("<") ? "entry.tsx" : id.replace(/\.mjs$/, ".js"), compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText : readFileSync(id, "utf8");
    const entry = { code, deps: {} };
    mods.set(id, entry);
    for (const m of code.matchAll(/\brequire\((["'])([^"']+)\1\)/g)) {
      const spec = m[2];
      const target = id.startsWith("<") && !spec.startsWith(".") && !spec.startsWith("@/") && !(spec in stubs) ? fromRoot.resolve(spec) : resolveSpec(id.startsWith("<") ? resolve(ROOT, "entry.tsx") : id, spec);
      entry.deps[spec] = target;
      add(target);
    }
  };
  add("<entry>", entrySource);
  const ids = [...mods.keys()];
  const idx = new Map(ids.map((id, i) => [id, i]));
  const parts = ids.map((id) => {
    const m = mods.get(id);
    const deps = Object.fromEntries(Object.entries(m.deps).map(([k, v]) => [k, idx.get(v)]));
    return `[function (require, module, exports) {\n${m.code}\n}, ${JSON.stringify(deps)}]`;
  });
  return `(function () { var process = { env: { NODE_ENV: "development" } }; window.process = process;
var defs = [${parts.join(",\n")}]; var cache = {};
function load(i) { if (cache[i]) return cache[i].exports; var module = { exports: {} }; cache[i] = module;
  defs[i][0](function (spec) { var j = defs[i][1][spec]; if (j === undefined) throw new Error("not bundled: " + spec); return load(j); }, module, module.exports); return module.exports; }
load(0); })();`;
}

