// Channel zapping on the room TV. `playing` is an index into the channel list, which the screen refreshes by polling:
// when staff remove channels while one plays, the index can fall off the list (or the list can empty). Then nothing is
// playing any more — the screen must leave the player instead of swallowing every key (review 14/12/2026).

/** The channel still playing after a list refresh: the same index if it is still in the list, else null. */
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
