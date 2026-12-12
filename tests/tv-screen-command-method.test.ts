import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// 12/12/2026 (TV 112): a screen on / off pressed in a room whose power method is not «android_agent» was queued and
// ended TIMEOUT · NOT_DELIVERED (agentCheck keeps screen commands back there). It must be refused at once, with a reason.
test("screenCommand: SCREEN_ON / SCREEN_OFF refused with NOT_ANDROID_AGENT before queueing; SHOW_WELCOME unaffected", () => {
  const route = readFileSync("app/api/pms/tv/route.ts", "utf8");
  const at = route.indexOf(`x.action === "screenCommand"`);
  assert.ok(at > 0);
  const block = route.slice(at, route.indexOf("queueCommand(", at));
  assert.match(block, /x\.command !== "SHOW_WELCOME"/);
  assert.match(block, /power_method/);
  assert.match(block, /"android_agent"/);
  assert.match(block, /NOT_ANDROID_AGENT/);
  // the hand-out side this mirrors
  assert.match(readFileSync("lib/tv-commands.ts", "utf8"), /row\.method !== "android_agent"/);
  // the room card explains where to change it
  assert.match(readFileSync("app/pms/tv/room-tv-cards.tsx", "utf8"), /NOT_ANDROID_AGENT: "[^"]*«Μέθοδος»[^"]*«Εφαρμογή Corali TV»/);
});
