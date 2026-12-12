// Social Manager S6 — the ONE place the social inbox reads hotel facts from. S5: the owner's brand profile (the shared
// source of the hotel's official facts, also used by the guest assistant and the Content Studio truth check); with no
// profile saved, the defaults = the facts the guest assistant used to hard-code. The room catalogue stays the PMS's.
import { hotelCatalog } from "@/lib/guest-assistant";
import { db } from "@/lib/db";
import { hotelFactEntries } from "@/lib/marketing/brand-core";
import { loadBrand } from "@/lib/marketing/brand";
import { factLinesFromAssistant, type HotelFacts } from "@/lib/marketing/inbox-core";

/** Facts the inbox may state (fact lines in Greek / English) and the room catalogue text (amenities, extras). */
export async function getHotelFacts(ownerId: string): Promise<HotelFacts> {
  const [en, el, brand] = await Promise.all([hotelCatalog(ownerId, "en"), hotelCatalog(ownerId, "el"), loadBrand((sql, params) => db().query(sql, params) as Promise<{ rows: Record<string, unknown>[] }>, ownerId)]);
  return { lines: factLinesFromAssistant(hotelFactEntries(brand)), catalog: `${en}\n${el}` };
}
