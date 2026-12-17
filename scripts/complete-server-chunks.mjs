// Package step (scripts/package-cpanel.sh): every server chunk that a page or API route loads must be in the package.
// The tracing excludes in next.config.ts (they keep ffmpeg and the whole project out of the marketing routes) also
// dropped those routes' own Turbopack chunks from the standalone copy, so in v207 every /pms/marketing page and
// /api/pms/marketing route answered «Internal Server Error». This copies each referenced chunk the standalone tree
// lacks from the build, follows chunks that load further chunks, and exits 1 if any is still missing.
// Usage: node scripts/complete-server-chunks.mjs <build .next> <standalone .next> [--check]
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** Every "server/chunks/…​.js" a server file loads (R.c("…") and any other literal the Turbopack runtime resolves). */
export function chunkRefs(source) {
  return [...String(source).matchAll(/["'](server\/chunks\/[^"'\s]+?\.js)["']/g)].map((m) => m[1]);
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
    for (const ref of chunkRefs(readFileSync(file, "utf8"))) {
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

if (import.meta.url === `file://${process.argv[1]}`) {
  const [build, target, flag] = process.argv.slice(2);
  if (!build || !target) { console.error("Usage: node scripts/complete-server-chunks.mjs <build .next> <standalone .next> [--check]"); process.exit(2); }
  const r = completeServerChunks(build, target, { check: flag === "--check" });
  console.log(`server chunks: ${r.checked} referenced, ${r.copied.length} added from the build, ${r.missing.length} missing`);
  for (const m of r.missing.slice(0, 20)) console.error(`MISSING ${m}`);
  process.exit(r.missing.length ? 1 : 0);
}
