// The package check (scripts/verify-package.sh) requires every `from "<name>"` in scripts/*.mjs to resolve to a package in
// node_modules — it reads comments too. 19/12/2026: a doc comment («… from "clean" …») failed the package build only at
// packaging time; the same scan runs here with the other tests.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";

test("every package the cron scripts name with `from \"…\"` (comments included) exists in node_modules", () => {
  const missing: string[] = [];
  for (const f of readdirSync("scripts").filter((x) => x.endsWith(".mjs"))) {
    const src = readFileSync(`scripts/${f}`, "utf8");
    for (const m of src.matchAll(/from ['"]([^.'"][^'"]*)['"]/g)) {
      const pkg = m[1];
      if (pkg.startsWith("node:")) continue;
      if (!existsSync(`node_modules/${pkg}/package.json`)) missing.push(`${f}: ${pkg}`);
    }
  }
  assert.deepEqual(missing, []);
});
