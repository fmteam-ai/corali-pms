// Review 27/12/2026: a channel (OTA) booking for money purposes. Money the channel collected (folio «prior» at import,
// «ota» after a change) was never in the hotel's hands: it is refunded by the channel, never owed by the hotel.
// Imported from a channel (external_channel: Channex keeps any channel name, e.g. vrbo, hostelworld), or a channel name
// typed at the reception, matched as a whole word (never «rotary», «quota», «total»). No imports: route and tests share it.
export const OTA_WORD = "(booking|expedia|airbnb|agoda|hotels\\.?com|trip\\.?com|ota)";
/** The same rule for PostgreSQL (~*): \m … \M are its word boundaries. */
export const OTA_WORD_PG = `\\m${OTA_WORD}\\M`;
export function otaBooking(b: { channel?: string | null; external_channel?: string | null }): boolean {
  const channel = String(b.channel ?? "").trim();
  return Boolean(String(b.external_channel ?? "").trim()) || (new RegExp(`\\b${OTA_WORD}\\b`, "i").test(channel) && !/^direct$/i.test(channel));
}
