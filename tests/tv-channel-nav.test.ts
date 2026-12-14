import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { validPlaying, zap } from "../app/tv/[token]/channel-nav.ts";

test("review 14/12: a channel removed while it plays (or an emptied list) leaves the player — keys are never captured by a missing channel", () => {
  assert.equal(validPlaying(2, 3), 2);
  assert.equal(validPlaying(3, 3), null, "index past the refreshed list");
  assert.equal(validPlaying(0, 0), null, "list emptied");
  assert.equal(validPlaying(Number.NaN, 3), null, "never NaN");
  assert.equal(validPlaying(null, 3), null);
  assert.equal(validPlaying(-1, 3), null);
});

test("review 14/12: zapping wraps and never produces NaN, even on an empty list", () => {
  assert.equal(zap(0, 3, "ArrowUp"), 2);
  assert.equal(zap(2, 3, "ChannelDown"), 0);
  assert.equal(zap(1, 3, "PageUp"), 0);
  assert.equal(zap(1, 3, "Enter"), 1);
  assert.equal(zap(0, 0, "ArrowUp"), 0, "(0 + 0 - 1) % 0 was NaN");
  assert.ok(Number.isFinite(zap(0, 0, "ArrowDown")));
});

test("review 14/12: the TV screen uses the guarded navigation and closes the player when the list loses the channel", () => {
  const src = readFileSync("app/tv/[token]/tv-screen.tsx", "utf8");
  assert.match(src, /import \{ validPlaying, zap \} from "\.\/channel-nav"/);
  assert.match(src, /const playing = data \? validPlaying\(playingRaw, data\.channels\.length\) : playingRaw;/, "derived on every render, so a refresh without the channel closes the player");
  assert.match(src, /if \(playing === null && playingRaw !== null\) setPlaying\(null\)/, "the key handler forgets the removed index");
  assert.doesNotMatch(src, /% channels\.length\)/, "no raw modulo on the channel count left");
});
