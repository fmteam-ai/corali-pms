// D-10 / T25 (commercial 2027, Κύμα 0): the guest assistant must quote only prices computed by the server.
// The browser sends a free-text "context" (booking page search, or the website page title/URL). It is untrusted:
// anyone can post any text with any amounts. We keep only the search parameters (dates, guests, rooms) and drop
// every amount; the server then recomputes availability and prices itself and builds the context the model sees.
// Alias-free so tests can import it.

export type AssistantSearch = { checkIn: string; checkOut: string; adults: number; children: number; rooms: number };

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const DAY = 86_400_000;

function validDate(s: string): boolean {
  if (!ISO.test(s)) return false;
  const t = Date.parse(`${s}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === s;
}

/** Search parameters from the browser context, validated; null when none or invalid (no dates in the past, 1–60 nights). */
export function parseAssistantSearch(context: string, today: string): AssistantSearch | null {
  const m = /Dates:\s*(\d{4}-\d{2}-\d{2})\s+to\s+(\d{4}-\d{2}-\d{2})/.exec(context);
  if (!m || !validDate(m[1]) || !validDate(m[2])) return null;
  const [checkIn, checkOut] = [m[1], m[2]];
  const nights = Math.round((Date.parse(`${checkOut}T00:00:00Z`) - Date.parse(`${checkIn}T00:00:00Z`)) / DAY);
  if (nights < 1 || nights > 60) return null; // red team W0 L6: same limit as the booking engine (public-rate)
  if (validDate(today) && checkIn < today) return null;
  const num = (re: RegExp, def: number, min: number, max: number) => {
    const x = re.exec(context);
    const n = x ? Number(x[1]) : def;
    return Number.isInteger(n) && n >= min && n <= max ? n : null;
  };
  const adults = num(/adults\s+(\d{1,2})/, 2, 1, 12), children = num(/children\s+(\d{1,2})/, 0, 0, 10), rooms = num(/rooms\s+(\d{1,2})/, 1, 1, 5);
  if (adults === null || children === null || rooms === null) return null;
  return { checkIn, checkOut, adults, children, rooms };
}

/** Untrusted page text with every amount-like token removed (currency symbols/codes and the numbers next to them). */
export function stripAmounts(context: string): string {
  return context
    .replace(/(?:€|eur|euro|usd|\$|£|gbp)\s*\d[\d.,\s]*/gi, "[amount removed]")
    .replace(/\d[\d.,\s]*\s*(?:€|eur(?:o|os)?\b|usd|\$|£|gbp)/gi, "[amount removed]")
    .replace(/\d+[.,]\d{2}\b/g, "[amount removed]")
    .slice(0, 600);
}

type Plan = { name: string; totalCents: number; standardCents: number; referenceCents?: number };
type Room = { name: string; availableCount: number; plans: Plan[] };
type Charge = { name: string; total_cents: number };
export type ServerAvailability = { nights: number; rooms: Room[]; minStay?: { name: string; minNights: number }[]; soldOut?: { name: string }[]; charges?: Charge[]; closed?: { from: string; to: string; reopensOn: string; message: string; suggestion?: { checkIn: string; checkOut: string } | null } | null };

export function euros(cents: number): string {
  return `€${(Math.round(cents) / 100).toFixed(2)}`;
}

/** Context the model sees: server-computed prices only, labelled as such, and a fixed visitor-location sentence. */
export function serverContext(search: AssistantSearch | null, availability: ServerAvailability | null, pageText: string): string {
  const out: string[] = [];
  if (search && availability) {
    out.push(`SERVER-COMPUTED AVAILABILITY (the only prices you may quote) for ${search.checkIn} to ${search.checkOut} (${availability.nights} nights), adults ${search.adults}, children ${search.children}, rooms ${search.rooms}:`);
    // Owner 26/12/2026: a closed period — no booking or payment for these nights on any channel; say so and when it reopens.
    if (availability.closed) out.push(`THE HOTEL IS CLOSED FOR BOOKINGS from ${availability.closed.from} to ${availability.closed.to} (last closed night); it reopens on ${availability.closed.reopensOn}. No room can be booked for these dates.${availability.closed.suggestion ? ` First open dates for the same length of stay: ${availability.closed.suggestion.checkIn} to ${availability.closed.suggestion.checkOut}.` : ""}`);
    if (!availability.rooms.length) out.push("No rooms available for this search.");
    for (const r of availability.rooms) out.push(`${r.name}: ${r.availableCount} available; ${r.plans.map((p) => `${p.name} total ${euros(p.totalCents)}`).join("; ")}`);
    for (const m of availability.minStay ?? []) out.push(`${m.name}: minimum stay ${m.minNights} nights for these dates.`);
    // Owner 02/01/2027 «να εμφανιζεται ως sold out»: a room type that cannot be booked for these dates (online limit reached / full).
    for (const r of availability.soldOut ?? []) out.push(`${r.name}: SOLD OUT for these dates (cannot be booked).`);
    const fees = (availability.charges ?? []).filter((c) => c.total_cents > 0);
    if (fees.length) out.push(`Mandatory charges on top of the room total: ${fees.map((c) => `${c.name} ${euros(c.total_cents)}`).join("; ")}.`);
  } else {
    out.push("NO SERVER-COMPUTED PRICES for this conversation. Do not state any price or amount; ask the guest to search their dates on the booking page.");
  }
  // Red team W0 M6 / review #4: no free browser text reaches the model (blacklisting amounts could be bypassed: «49 ευρώ»,
  // full-width digits, a forged «SERVER-COMPUTED» header). Only a fixed sentence chosen from an allow-list is added.
  if (search && availability) out.push("Prices above are without any promotion code; if the guest applied a code, the booking page shows the final price.");
  if (/^The visitor is on the hotel website/.test(pageText)) out.push("VISITOR LOCATION: the hotel website, not the booking form. To see prices for their dates they should open the booking page.");
  else if (search) out.push("VISITOR LOCATION: the booking form.");
  return out.join("\n");
}
