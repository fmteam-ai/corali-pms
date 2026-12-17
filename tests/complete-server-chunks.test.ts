// v207.1: a page whose own server chunks are missing from the package answers 500 (v207: every /pms/marketing page).
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, symlinkSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chunkRefs, completeServerChunks } from "../scripts/complete-server-chunks.mjs";

const put = (root: string, rel: string, body: string) => { mkdirSync(join(root, rel, ".."), { recursive: true }); writeFileSync(join(root, rel), body); };

test("chunk references of a Turbopack entry", () => {
  assert.deepEqual(chunkRefs(`var R=require("x")("server/app/a/page.js")\nR.c("server/chunks/ssr/a_1._.js")\nR.c("server/chunks/ssr/[root-of-the-server]__0b._.js")`), ["server/chunks/ssr/a_1._.js", "server/chunks/ssr/[root-of-the-server]__0b._.js"]);
});

test("copies the missing chunks (and the chunks they load) from the build; --check reports them", () => {
  const build = mkdtempSync(join(tmpdir(), "chunks-build-")), pkg = mkdtempSync(join(tmpdir(), "chunks-pkg-"));
  const entry = `R.c("server/chunks/ssr/app_pms_marketing_1._.js")\nR.c("server/chunks/ssr/shared._.js")`;
  for (const root of [build, pkg]) { put(root, "server/app/pms/marketing/page.js", entry); put(root, "server/chunks/ssr/shared._.js", "x"); }
  put(build, "server/chunks/ssr/app_pms_marketing_1._.js", `R.c("server/chunks/ssr/lib_marketing_2._.js")`);
  put(build, "server/chunks/ssr/lib_marketing_2._.js", "y");
  const before = completeServerChunks(build, pkg, { check: true });
  assert.deepEqual(before.missing, ["server/chunks/ssr/app_pms_marketing_1._.js"]);
  const fixed = completeServerChunks(build, pkg);
  assert.deepEqual(fixed.copied.sort(), ["server/chunks/ssr/app_pms_marketing_1._.js", "server/chunks/ssr/lib_marketing_2._.js"]);
  assert.equal(readFileSync(join(pkg, "server/chunks/ssr/lib_marketing_2._.js"), "utf8"), "y");
  assert.deepEqual(completeServerChunks(build, pkg, { check: true }).missing, []);
  const empty = mkdtempSync(join(tmpdir(), "chunks-none-"));
  put(empty, "server/app/x/page.js", `R.c("server/chunks/ssr/gone._.js")`);
  assert.deepEqual(completeServerChunks(build, empty).missing, ["server/chunks/ssr/gone._.js"]);
  assert.equal(existsSync(join(empty, "server/chunks/ssr/gone._.js")), false);
});

test("relative require of a chunk (the Turbopack runtime loader) counts too", () => {
  assert.deepEqual(chunkRefs(`require("../chunks/ssr/[turbopack]_runtime.js")\nrequire("../../x.js")`, "server/app/page.js"), ["server/chunks/ssr/[turbopack]_runtime.js"]);
  assert.deepEqual(chunkRefs(`require("../chunks/ssr/[turbopack]_runtime.js")`), [], "without the file's path only root-relative literals");
});

test("the command fails on a missing chunk or on no references at all — also when started through a symlink or a path with spaces", () => {
  const base = mkdtempSync(join(tmpdir(), "chunks cli "));
  const tool = join(base, "real dir", "complete-server-chunks.mjs");
  mkdirSync(join(tool, ".."), { recursive: true });
  writeFileSync(tool, readFileSync(new URL("../scripts/complete-server-chunks.mjs", import.meta.url)));
  symlinkSync(join(base, "real dir"), join(base, "link"));
  const bad = join(base, "bad"), none = join(base, "none"), good = join(base, "good");
  put(bad, "server/app/a/page.js", `R.c("server/chunks/ssr/gone._.js")`);
  put(none, "server/app/a/page.js", "nothing here");
  put(good, "server/app/a/page.js", `R.c("server/chunks/ssr/here._.js")\nrequire("../../chunks/ssr/[turbopack]_runtime.js")`);
  put(good, "server/chunks/ssr/here._.js", "x");
  put(good, "server/chunks/ssr/[turbopack]_runtime.js", "y");
  for (const path of [tool, join(base, "link", "complete-server-chunks.mjs")]) {
    const run = (dir: string) => spawnSync(process.execPath, [path, "-", dir, "--check"], { encoding: "utf8" });
    assert.equal(run(bad).status, 1, `${path}: missing chunk`);
    assert.match(run(bad).stderr, /MISSING server\/chunks\/ssr\/gone/);
    assert.equal(run(none).status, 1, `${path}: no references`);
    const ok = run(good);
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /2 referenced, 0 added from the build, 0 missing/);
  }
});
