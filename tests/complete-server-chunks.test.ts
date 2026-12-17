// v207.1: a page whose own server chunks are missing from the package answers 500 (v207: every /pms/marketing page).
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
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
