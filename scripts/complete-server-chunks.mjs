// Package step (scripts/package-cpanel.sh): every server chunk that a page or API route loads must be in the package.
// The tracing excludes in next.config.ts (they keep ffmpeg and the whole project out of the marketing routes) also
// dropped those routes' own Turbopack chunks from the standalone copy, so in v207 every /pms/marketing page and
// /api/pms/marketing route answered «Internal Server Error». This copies each referenced chunk the standalone tree
// lacks from the build, follows chunks that load further chunks, and exits 1 if any is still missing.
// Usage: node scripts/complete-server-chunks.mjs <build .next> <standalone .next> [--check]
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, posix, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * Every "server/chunks/…​.js" a server file loads: the R.c("…") and manifest literals the Turbopack runtime resolves
 * from the .next root, and — when `fromRel` (the file's path from the .next root) is given — relative
 * require("../chunks/…​.js") such as the [turbopack]_runtime.js loader.
 */
export function chunkRefs(source, fromRel = "") {
  const text = String(source);
  const refs = [...text.matchAll(/["'](server\/chunks\/[^"'\s]+?\.js)["']/g)].map((m) => m[1]);
  if (fromRel) {
    for (const m of text.matchAll(/require\(\s*["'](\.{1,2}\/[^"'\s]*chunks\/[^"'\s]+?\.js)["']\s*\)/g)) {
      const ref = posix.normalize(posix.join(posix.dirname(fromRel), m[1]));
      if (ref.startsWith("server/chunks/")) refs.push(ref);
    }
  }
  return refs;
}

function jsFiles(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) jsFiles(p, out);
    else if (e.name.endsWith(".js")) out.push(p);
  }
  return out;
}

/** Copies what is missing (unless check), returns the chunks still missing. */
export function completeServerChunks(build, target, { check = false } = {}) {
  const queue = jsFiles(join(target, "server")), seen = new Set(), missing = new Set(), copied = [];
  while (queue.length) {
    const file = queue.pop();
    for (const ref of chunkRefs(readFileSync(file, "utf8"), relative(target, file).split(sep).join("/"))) {
      if (seen.has(ref)) continue;
      seen.add(ref);
      const dest = join(target, ref);
      if (existsSync(dest)) continue;
      const src = join(build, ref);
      if (check || !existsSync(src)) { missing.add(ref); continue; }
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(src, dest);
      copied.push(ref);
      queue.push(dest);
    }
  }
  return { checked: seen.size, copied, missing: [...missing] };
}

// Run as a command (also through a symlinked path or one with spaces — e.g. a cPanel /home → /home2 link).
const isMain = (() => { try { return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; } catch { return false; } })();
if (isMain) {
  const [build, target, flag] = process.argv.slice(2);
  if (!build || !target) { console.error("Usage: node scripts/complete-server-chunks.mjs <build .next> <standalone .next> [--check]"); process.exit(2); }
  const r = completeServerChunks(build, target, { check: flag === "--check" });
  console.log(`server chunks: ${r.checked} referenced, ${r.copied.length} added from the build, ${r.missing.length} missing`);
  for (const m of r.missing.slice(0, 20)) console.error(`MISSING ${m}`);
  // No reference at all means the chunk format changed (or the wrong folder): fail rather than pass without checking.
  if (!r.checked) console.error("No server chunk references found: the check cannot vouch for this build.");
  process.exit(r.missing.length || !r.checked ? 1 : 0);
}
