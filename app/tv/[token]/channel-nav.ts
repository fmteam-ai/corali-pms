// Channel zapping on the room TV. The channel list is refreshed by polling, so staff can add / remove / reorder
// channels while one plays. The playing channel is therefore kept by a stable key (its name + its stream), never by its
// index: removing a channel before the playing one must not silently switch to another channel, the playing channel
// removed (or the list emptied) means nothing plays any more — the screen leaves the player instead of swallowing every
// key (review 14/12/2026) — and a list that was emptied and refilled must not reopen the player (independent review
// 14/12/2026, finding 7). TvScreenData channels carry no id: name + stream URL identify one.

/** A channel of TvScreenData (only what identifies it). */
export type ChannelLike = { name: string; source: { embedUrl: string } | { url: string } };

/** The channel's stable key: name + stream (logo / category changes do not make it another channel). */
export function channelKey(c: ChannelLike): string {
  const stream = "embedUrl" in c.source ? c.source.embedUrl : c.source.url;
  return `${c.name}\n${stream}`;
}

/** The index of the playing channel in the (refreshed) list, or null when it is not in the list any more. */
export function playingIndex(channels: readonly ChannelLike[], key: string | null): number | null {
  if (key === null) return null;
  const i = channels.findIndex((c) => channelKey(c) === key);
  return i >= 0 ? i : null;
}

/** On a refresh of the list: keep the playing channel only if it is still listed (else forget it for good). */
export function keepPlaying(channels: readonly ChannelLike[], key: string | null): string | null {
  return playingIndex(channels, key) === null ? null : key;
}

/** The channel still playing after a list refresh (by index): the same index if it is still in the list, else null. */
export function validPlaying(playing: number | null, count: number): number | null {
  return playing !== null && Number.isInteger(playing) && playing >= 0 && playing < count ? playing : null;
}

/** The channel after a zap key (up / down, wrapping), or the same one for any other key. Only called with a valid index. */
export function zap(playing: number, count: number, key: string): number {
  if (count <= 0) return playing;
  if (["ArrowUp", "ChannelUp", "PageUp"].includes(key)) return (playing + count - 1) % count;
  if (["ArrowDown", "ChannelDown", "PageDown"].includes(key)) return (playing + 1) % count;
  return playing;
}

/**
 * The key of the channel after a zap key: the next / previous channel with ANOTHER key (an identical duplicate is
 * skipped), the same key for any other key, null when the playing channel is no longer listed.
 */
export function zapKey(channels: readonly ChannelLike[], key: string | null, keyName: string): string | null {
  const from = playingIndex(channels, key);
  if (from === null) return null;
  let i = from;
  for (let n = 0; n < channels.length; n++) {
    i = zap(i, channels.length, keyName);
    if (i === from) break;
    const k = channelKey(channels[i]);
    if (k !== key) return k;
  }
  return key;
}
