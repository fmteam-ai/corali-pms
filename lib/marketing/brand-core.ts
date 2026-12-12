// Social Manager S5 — Brand profile (pure). The ONE source of the hotel's official facts for every text the PMS writes
// about itself: the guest assistant (booking engine), the AI Content Studio, the truth check before approval, and the
// social inbox (S6). Logo (an S2 asset id), colours, tone, official facts and the amenities the hotel really has —
// including the access facts (steps from the road, no lift) that must be mentioned whenever rooms / access are the topic.
// Nothing here is invented by the AI: the owner edits it (marketing.approve), the AI only reads it.
// Alias-free so tests can import it.

export const LANGS = ["el", "en", "fr", "de", "it", "es"] as const;
export type Lang = (typeof LANGS)[number];
export const LANGUAGE_NAMES: Record<Lang, string> = { el: "Greek", en: "English", fr: "French", de: "German", it: "Italian", es: "Spanish" };

/**
 * Amenities the truth check recognises in six languages. A text that mentions one of these (not negated) passes only if
 * the brand profile lists it. Patterns are lower-case, matched on lower-cased text without accents.
 */
/** Terms → one Unicode-aware regex: `*` = any letters; boundaries work for Greek too (JS \b is ASCII-only). */
export function lexicon(terms: string[]): RegExp {
  const esc = (t: string) => normalizeText(t).replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "\\p{L}*").replace(/ /g, "\\s+");
  return new RegExp(`(?<![\\p{L}\\p{N}])(?:${terms.map(esc).join("|")})(?![\\p{L}\\p{N}])`, "u");
}
const L = (el: string, en: string, terms: string[]) => ({ el, en, terms: lexicon(terms) });

/**
 * Amenities the truth check recognises in six languages. A text that mentions one of these (not negated) passes only if
 * the brand profile lists it. Terms are matched on lower-cased text without accents (normalizeText).
 */
export const AMENITY_LEXICON: Record<string, { el: string; en: string; terms: RegExp }> = {
  lift: L("Ανελκυστήρας", "Lift / elevator", ["elevator*", "lift", "lifts", "ανελκυστηρ*", "ασανσερ*", "aufzug*", "fahrstuhl*", "ascenseur*", "ascensor*"]),
  pool: L("Πισίνα", "Swimming pool", ["pool", "pools", "swimming pool", "πισιν*", "piscine*", "piscina*", "schwimmbad*", "swimmingpool"]),
  spa: L("Spa", "Spa / wellness", ["spa", "wellness", "σπα"]),
  gym: L("Γυμναστήριο", "Gym / fitness", ["gym", "fitness", "γυμναστηρι*", "fitnessraum", "salle de sport", "palestra", "gimnasio"]),
  sauna: L("Σάουνα", "Sauna", ["sauna*", "σαουν*"]),
  jacuzzi: L("Τζακούζι", "Jacuzzi / hot tub", ["jacuzzi*", "hot tub*", "τζακουζι", "whirlpool", "idromassaggio", "hidromasaje"]),
  parking: L("Χώρος στάθμευσης", "Parking", ["parking", "car park", "παρκινγκ", "σταθμευσ*", "parkplatz*", "stationnement", "parcheggio", "aparcamiento"]),
  breakfast: L("Πρωινό", "Breakfast", ["breakfast*", "πρωινο", "fruhstuck*", "petit dejeuner", "petit-dejeuner", "colazione", "desayuno*"]),
  restaurant: L("Εστιατόριο", "Restaurant", ["restaurant*", "εστιατορι*", "ristorante*"]),
  bar: L("Μπαρ", "Bar", ["bar", "pool bar", "μπαρ"]),
  wifi: L("Wi-Fi", "Wi-Fi", ["wifi", "wi-fi", "wlan", "internet"]),
  air_conditioning: L("Κλιματισμός", "Air conditioning", ["air conditioning", "air-conditioning", "air conditioned", "air-conditioned", "a/c", "κλιματισ*", "klimaanlage", "klimatisiert*", "climatis*", "aria condizionata", "aire acondicionado"]),
  balcony: L("Μπαλκόνι", "Balcony", ["balcon*", "μπαλκον*", "balkon*"]),
  sea_view: L("Θέα θάλασσα", "Sea view", ["sea view*", "sea-view", "θεα στη θαλασσα", "θεα θαλασσα", "meerblick", "vue sur la mer", "vue mer", "vista mare", "vista sul mare", "vista al mar"]),
  kitchenette: L("Κουζινάκι", "Kitchenette", ["kitchenette*", "κουζινακι", "κουζινουλα", "kochnische", "angolo cottura", "coin cuisine", "cocina americana"]),
  room_service: L("Room service", "Room service", ["room service", "zimmerservice", "service en chambre", "servizio in camera", "servicio de habitaciones"]),
  reception_24h: L("24ωρη ρεσεψιόν", "24-hour reception", ["24-hour reception", "24h reception", "24 hour reception", "24ωρη ρεσεψιον", "rezeption rund um die uhr", "24-stunden-rezeption", "reception 24", "recepcion 24"]),
  transfer: L("Μεταφορά λιμάνι/αεροδρόμιο", "Port / airport transfer", ["transfer", "transfers", "shuttle", "μεταφορα απο"]),
  private_beach: L("Ιδιωτική παραλία", "Private beach", ["private beach", "ιδιωτικη παραλια", "privatstrand", "plage privee", "spiaggia privata", "playa privada"]),
  pets: L("Δεκτά κατοικίδια", "Pet friendly", ["pet friendly", "pet-friendly", "pets welcome", "pets are welcome", "κατοικιδι*", "haustiere*", "animaux admis", "animali ammessi", "mascotas"]),
  accessible: L("Προσβασιμότητα με αμαξίδιο", "Wheelchair accessible", ["wheelchair*", "accessible", "step-free", "step free", "αμαξιδι*", "προσβασιμ*", "rollstuhl*", "barrierefrei*", "fauteuil roulant", "sedia a rotelle", "accessibil*", "silla de ruedas"]),
  kids_club: L("Kids club", "Kids club", ["kids club", "kids' club", "mini club", "παιδικο ομιλο", "παιδικος ομιλος"]),
  tennis: L("Γήπεδο τένις", "Tennis court", ["tennis", "τενις"]),
};
export type AmenityKey = keyof typeof AMENITY_LEXICON;
export const AMENITY_KEYS = Object.keys(AMENITY_LEXICON);

export type BrandProfile = {
  name: string;
  /** S2 marketing asset used as the logo (must be usable to appear publicly); null = none. */
  logoAssetId: number | null;
  colours: { primary: string; secondary: string; accent: string };
  tone: { el: string; en: string };
  facts: { location: string; locationEl: string; checkIn: string; checkOut: string; phone: string; email: string; website: string; transfers: string; climateFee: string };
  /** Access facts: always told to guests with luggage / reduced mobility, always in room / access posts. */
  access: { stepsFromRoad: number; lift: false };
  /** Keys of AMENITY_LEXICON the hotel really has. */
  amenities: string[];
  hashtags: string[];
};

/**
 * Defaults = the facts that were hard-coded in lib/guest-assistant.ts (P0 audit SM-01): Piso Livadi, Paros, by the
 * harbour and beach; ~50 steps from the main road, no lift; check-in 13:00, check-out 11:00; transfers on request;
 * Climate Crisis Resilience Fee. Only amenities those facts state are listed — the owner adds the rest.
 */
export const DEFAULT_BRAND: BrandProfile = {
  name: "Hotel Corali",
  logoAssetId: null,
  colours: { primary: "#0b6e8a", secondary: "#f4efe6", accent: "#e07a5f" },
  tone: { el: "Ζεστός, οικογενειακός, σύντομος και ειλικρινής· χωρίς υπερβολές.", en: "Warm, family-run, short and honest; no exaggeration." },
  facts: {
    location: "Piso Livadi, Paros, Cyclades, Greece, by the harbour and beach",
    locationEl: "Πίσω Λιβάδι, Πάρος, Κυκλάδες, δίπλα στο λιμανάκι και την παραλία",
    checkIn: "13:00", checkOut: "11:00", phone: "", email: "", website: "",
    transfers: "Transfers from the port or airport can be requested during online check-in.",
    climateFee: "The Climate Crisis Resilience Fee is charged per room per night by Greek law.",
  },
  access: { stepsFromRoad: 50, lift: false },
  amenities: ["transfer"],
  hashtags: ["#Paros", "#PisoLivadi", "#HotelCorali", "#Cyclades"],
};

const str = (v: unknown, max: number, fallback: string) => (typeof v === "string" ? v.trim().slice(0, max) : fallback);
const colour = (v: unknown, fallback: string) => (typeof v === "string" && /^#[0-9a-fA-F]{6}$/.test(v) ? v.toLowerCase() : fallback);
const time = (v: unknown, fallback: string) => (typeof v === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(v) ? v : fallback);

/** Stored JSON → validated profile; anything malformed falls back to the default value. The lift is always false. */
export function parseBrand(raw: unknown): BrandProfile {
  let j: Record<string, unknown> = {};
  try { const v = typeof raw === "string" ? JSON.parse(raw) : raw; if (v && typeof v === "object" && !Array.isArray(v)) j = v as Record<string, unknown>; } catch { j = {}; }
  const d = DEFAULT_BRAND;
  const o = (k: string) => (j[k] && typeof j[k] === "object" && !Array.isArray(j[k]) ? (j[k] as Record<string, unknown>) : {});
  const c = o("colours"), t = o("tone"), f = o("facts"), a = o("access");
  const steps = Math.trunc(Number(a.stepsFromRoad));
  const logo = Number(j.logoAssetId);
  return {
    name: str(j.name, 120, d.name) || d.name,
    logoAssetId: Number.isSafeInteger(logo) && logo > 0 ? logo : null,
    colours: { primary: colour(c.primary, d.colours.primary), secondary: colour(c.secondary, d.colours.secondary), accent: colour(c.accent, d.colours.accent) },
    tone: { el: str(t.el, 500, d.tone.el) || d.tone.el, en: str(t.en, 500, d.tone.en) || d.tone.en },
    facts: {
      location: str(f.location, 300, d.facts.location) || d.facts.location, locationEl: str(f.locationEl, 300, d.facts.locationEl) || d.facts.locationEl,
      checkIn: time(f.checkIn, d.facts.checkIn), checkOut: time(f.checkOut, d.facts.checkOut),
      phone: str(f.phone, 40, ""), email: str(f.email, 120, ""), website: str(f.website, 200, ""),
      transfers: str(f.transfers, 300, d.facts.transfers), climateFee: str(f.climateFee, 300, d.facts.climateFee),
    },
    // The building has no lift: this is not editable (a profile can never claim one).
    access: { stepsFromRoad: Number.isFinite(steps) && steps >= 0 && steps <= 500 ? steps : d.access.stepsFromRoad, lift: false },
    amenities: Array.isArray(j.amenities) ? [...new Set((j.amenities as unknown[]).map(String).filter((k) => k in AMENITY_LEXICON && k !== "lift"))].sort() : [...d.amenities],
    hashtags: Array.isArray(j.hashtags) ? [...new Set((j.hashtags as unknown[]).map((h) => cleanHashtag(String(h))).filter((h): h is string => !!h))].slice(0, 30) : [...d.hashtags],
  };
}

/** `#Word` with letters / digits / underscore only (any script), ≤ 50 chars; anything else → null. */
export function cleanHashtag(h: string): string | null {
  const body = h.trim().replace(/^#+/, "").replace(/[^\p{L}\p{N}_]/gu, "");
  return body ? `#${body.slice(0, 50)}` : null;
}

/** The access sentence in each language (used by the guest assistant, fallback texts and the truth check's fix hint). */
export function accessSentence(b: BrandProfile, lang: Lang): string {
  const n = b.access.stepsFromRoad;
  return {
    el: `Η πρόσβαση γίνεται με περίπου ${n} σκαλοπάτια από τον κεντρικό δρόμο και δεν υπάρχει ανελκυστήρας.`,
    en: `Access is by about ${n} steps from the main road and there is no lift.`,
    fr: `L'accès se fait par environ ${n} marches depuis la route principale et il n'y a pas d'ascenseur.`,
    de: `Der Zugang erfolgt über etwa ${n} Stufen von der Hauptstraße, es gibt keinen Aufzug.`,
    it: `L'accesso avviene tramite circa ${n} gradini dalla strada principale e non c'è ascensore.`,
    es: `El acceso es por unos ${n} escalones desde la carretera principal y no hay ascensor.`,
  }[lang];
}

export type HotelFactEntry = { topic: "location" | "access" | "checkin_checkout" | "transfer" | "climate_fee"; text: string; el: string };

/**
 * The hotel facts as lines (English for the model + Greek for staff / the S6 inbox), from the profile only. With the
 * default profile the English lines are word for word the ones the guest assistant used to hard-code.
 */
export function hotelFactEntries(b: BrandProfile): HotelFactEntry[] {
  const n = b.access.stepsFromRoad;
  return [
    { topic: "location" as const, text: `Location: ${b.facts.location}.`, el: `Βρισκόμαστε: ${b.facts.locationEl}.` },
    { topic: "access" as const, text: `Access: about ${n} steps from the main road and no lift (mention this to guests with heavy luggage or reduced mobility).`, el: `Πρόσβαση: περίπου ${n} σκαλιά από τον κεντρικό δρόμο, χωρίς ανελκυστήρα.` },
    { topic: "checkin_checkout" as const, text: `Check-in from ${b.facts.checkIn}, check-out by ${b.facts.checkOut} (see policy).`, el: `Check-in από τις ${b.facts.checkIn}, check-out έως τις ${b.facts.checkOut}.` },
    { topic: "transfer" as const, text: b.facts.transfers, el: b.facts.transfers === DEFAULT_BRAND.facts.transfers ? "Μεταφορά από το λιμάνι ή το αεροδρόμιο μπορεί να ζητηθεί στο online check-in." : b.facts.transfers },
    { topic: "climate_fee" as const, text: b.facts.climateFee, el: b.facts.climateFee === DEFAULT_BRAND.facts.climateFee ? "Το Τέλος Ανθεκτικότητας στην Κλιματική Κρίση χρεώνεται ανά δωμάτιο και διανυκτέρευση, σύμφωνα με τον νόμο." : b.facts.climateFee },
  ].filter((f) => f.text.trim());
}

/** Hotel facts block for a model prompt (English: the model's instructions), from the profile only. */
export function brandFactsForPrompt(b: BrandProfile, mode: "content" | "assistant" = "content"): string {
  const amen = b.amenities.map((k) => AMENITY_LEXICON[k]?.en ?? k);
  return [
    `HOTEL FACTS`,
    ...hotelFactEntries(b).map((f) => `- ${f.text}`),
    mode === "content"
      ? `- Facilities the hotel really has: ${amen.length ? amen.join(", ") : "(none listed)"}. Never mention any other facility.`
      : amen.length ? `- Hotel-wide facilities: ${amen.join(", ")}. Room characteristics are listed under ROOM CATEGORIES.` : "",
  ].filter(Boolean).join("\n");
}

/** Lower-case and strip accents (Greek tonos included) so the lexicon matches every spelling. */
export function normalizeText(s: string): string {
  return s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/ς/g, "σ");
}
