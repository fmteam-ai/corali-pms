// A minimal CommonJS bundler for the browser smoke tests: the app's .tsx / .ts / .mjs (transpiled with TypeScript)
// plus react / react-dom from node_modules, in one script. No build, no network.
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import ts from "typescript";

export function bundle(ROOT, entrySource) {
  const mods = new Map(); // id → { code, deps: { spec: id } }
  const fromRoot = createRequire(resolve(ROOT, "package.json"));
  const resolveSpec = (from, spec) => {
    if (spec.startsWith(".")) {
      const base = resolve(dirname(from), spec);
      for (const c of [base, `${base}.tsx`, `${base}.ts`, `${base}.mjs`, `${base}.js`]) { try { if (readFileSync(c)) return c; } catch { /* next */ } }
      throw new Error(`cannot resolve ${spec} from ${from}`);
    }
    return createRequire(from.startsWith("<") ? resolve(ROOT, "package.json") : from).resolve(spec);
  };
  const add = (id, source) => {
    if (mods.has(id)) return;
    const own = /\.(tsx?|mjs)$/.test(id) || id.startsWith("<");
    const code = own ? ts.transpileModule(source ?? readFileSync(id, "utf8"), { fileName: id.startsWith("<") ? "entry.tsx" : id.replace(/\.mjs$/, ".js"), compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText : readFileSync(id, "utf8");
    const entry = { code, deps: {} };
    mods.set(id, entry);
    for (const m of code.matchAll(/\brequire\((["'])([^"']+)\1\)/g)) {
      const spec = m[2];
      const target = id.startsWith("<") && !spec.startsWith(".") ? fromRoot.resolve(spec) : resolveSpec(id.startsWith("<") ? resolve(ROOT, "entry.tsx") : id, spec);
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

