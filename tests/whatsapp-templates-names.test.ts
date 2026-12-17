import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { LEGACY_WHATSAPP_TEMPLATE_NAMES, whatsappTemplateSuggestions } from "../scripts/email-brand-core.mjs";

// The PMS table lists every template the submit button creates, plus the older names it still shows.
test("PMS WhatsApp template table matches the templates submitted to Meta", () => {
  const src = readFileSync(new URL("../app/pms/automations/whatsapp-templates-submit.tsx", import.meta.url), "utf8");
  const names = JSON.parse(/const NAMES = (\[[^\]]*\]);/.exec(src)![1]) as string[];
  const legacy = JSON.parse(`[${/const LEGACY = new Set\(\[([^\]]*)\]\)/.exec(src)![1]}]`) as string[];
  const submitted = whatsappTemplateSuggestions({}).map((s) => s.name);
  assert.deepEqual([...names].filter((n) => !legacy.includes(n)).sort(), [...submitted].sort());
  assert.deepEqual(legacy.sort(), [...LEGACY_WHATSAPP_TEMPLATE_NAMES].sort());
  assert.doesNotMatch(src, /\b54\b|\b9 πρότυπα/);
});
