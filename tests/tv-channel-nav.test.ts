import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { channelKey, keepPlaying, playingIndex, zap, zapKey } from "../app/tv/[token]/channel-nav.ts";

const ch = (name: string, id: string) => ({ name, logo: "", category: "news", source: { kind: "youtube" as const, embedUrl: `https://www.youtube.com/embed/${id}` } });
const A = ch("ERT", "aaaaaaaaaaa"), B = ch("Mega", "bbbbbbbbbbb"), C = ch("Skai", "ccccccccccc"), H = { name: "Port cam", logo: "", category: "local", source: { kind: "hls" as const, url: "https://cam.example/live.m3u8" } };

test("review 14/12: a channel removed while it plays (or an emptied list) leaves the player — keys are never captured by a missing channel", () => {
  // (2nd review NIT: the unused index helper validPlaying is gone — the screen tracks the channel by key, playingIndex)
  assert.equal(playingIndex([A, B, C], channelKey(C)), 2);
  assert.equal(playingIndex([A, B], channelKey(C)), null, "the playing channel removed from the refreshed list");
  assert.equal(playingIndex([], channelKey(A)), null, "list emptied");
  assert.equal(playingIndex([A, B, C], null), null, "nothing playing");
});

test("review 14/12: zapping wraps and never produces NaN, even on an empty list", () => {
  assert.equal(zap(0, 3, "ArrowUp"), 2);
  assert.equal(zap(2, 3, "ChannelDown"), 0);
  assert.equal(zap(1, 3, "PageUp"), 0);
  assert.equal(zap(1, 3, "Enter"), 1);
  assert.equal(zap(0, 0, "ArrowUp"), 0, "(0 + 0 - 1) % 0 was NaN");
  assert.ok(Number.isFinite(zap(0, 0, "ArrowDown")));
});

test("independent review 14/12 (finding 7): the playing channel is tracked by a stable key (name + stream), not by its index", () => {
  assert.notEqual(channelKey(A), channelKey(B));
  assert.notEqual(channelKey(A), channelKey({ ...A, name: "ERT 2" }), "same stream, another name: another channel");
  assert.notEqual(channelKey(A), channelKey(ch("ERT", "zzzzzzzzzzz")), "same name, another stream: another channel");
  const H2 = { ...H, logo: "https://x/logo.png", category: "news" };
  assert.equal(channelKey(H), channelKey(H2), "logo / category do not change the channel");
  const key = channelKey(C);
  assert.equal(playingIndex([A, B, C], key), 2);
  // staff remove a channel BEFORE the playing one: the same channel keeps playing (it was index 2, now index 1)
  assert.equal(playingIndex([B, C], key), 1, "removing an earlier channel does not switch to another channel");
  assert.equal(keepPlaying([B, C], key), key);
  // the playing channel itself removed: nothing plays
  assert.equal(playingIndex([A, B], key), null);
  assert.equal(keepPlaying([A, B], key), null);
  assert.equal(keepPlaying([A, B], null), null);
  assert.equal(playingIndex([A, B, C], null), null);
});

test("finding 7: an emptied list forgets the channel — refilled later, the player does not reopen", () => {
  let k: string | null = channelKey(B);
  k = keepPlaying([], k); // a refresh with no channels
  assert.equal(k, null);
  k = keepPlaying([A, B, C], k); // the next refresh brings them back
  assert.equal(k, null, "the player stays closed");
  assert.equal(playingIndex([A, B, C], k), null);
});

test("finding 7: zapping by key (wraps, skips identical duplicates, never a missing channel)", () => {
  assert.equal(zapKey([A, B, C], channelKey(A), "ArrowDown"), channelKey(B));
  assert.equal(zapKey([A, B, C], channelKey(A), "ArrowUp"), channelKey(C));
  assert.equal(zapKey([A, B, C], channelKey(C), "ChannelDown"), channelKey(A));
  assert.equal(zapKey([A, B, C], channelKey(B), "Enter"), channelKey(B), "other keys: the same channel");
  assert.equal(zapKey([A, { ...A }, B], channelKey(A), "ArrowDown"), channelKey(B), "a duplicate of the playing channel is skipped (no zap stuck on it)");
  assert.equal(zapKey([A], channelKey(A), "ArrowDown"), channelKey(A), "one channel: stays");
  assert.equal(zapKey([A, B], channelKey(C), "ArrowDown"), null, "a channel no longer listed: nothing plays");
  assert.equal(zapKey([], channelKey(C), "ArrowDown"), null);
});

test("finding 7: the TV screen keeps the channel's key, clears a stale key when the list is refreshed (not in an effect), and derives the index", () => {
  const src = readFileSync("app/tv/[token]/tv-screen.tsx", "utf8");
  assert.match(src, /import \{ channelKey, keepPlaying, playingIndex, zapKey \} from "\.\/channel-nav"/);
  assert.match(src, /const \[playingKey, setPlaying\] = useState<string \| null>\(null\);/);
  assert.match(src, /const playing = data \? playingIndex\(data\.channels, playingKey\) : null;/, "derived on every render, so a refresh without the channel closes the player");
  assert.match(src, /if \(d\.ok\) \{ setData\(d\); setPlaying\(\(k\) => keepPlaying\(d\.channels, k\)\);/, "a refresh forgets a channel that left the list (an emptied list never reopens the player)");
  assert.match(src, /onClick=\{\(\) => setPlaying\(channelKey\(c\)\)\}/);
  assert.match(src, /zapKey\(channels, playingKey, e\.key\)/);
  assert.doesNotMatch(src, /setPlaying\(i\)/, "never an index as the playing channel");
  assert.doesNotMatch(src, /% channels\.length\)/, "no raw modulo on the channel count left");
});
