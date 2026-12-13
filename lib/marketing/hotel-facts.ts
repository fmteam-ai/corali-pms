// Social Manager S6 — the ONE place the social inbox reads hotel facts from. Today: the facts and room catalogue of the
// guest assistant (lib/guest-assistant.ts). S5 (brand profile) can repoint this function without touching the inbox.
import { GUEST_ASSISTANT_HOTEL_FACTS, hotelCatalog } from "@/lib/guest-assistant";
import { factLinesFromAssistant, type HotelFacts } from "@/lib/marketing/inbox-core";

/** Facts the inbox may state (fact lines in Greek / English) and the room catalogue text (amenities, extras). */
export async function getHotelFacts(ownerId: string): Promise<HotelFacts> {
  const [en, el] = await Promise.all([hotelCatalog(ownerId, "en"), hotelCatalog(ownerId, "el")]);
  return { lines: factLinesFromAssistant(GUEST_ASSISTANT_HOTEL_FACTS), catalog: `${en}\n${el}` };
}
