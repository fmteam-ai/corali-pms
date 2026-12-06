// Commercial 2027 §7 — Booking Economics Engine (read-only). What one booking really earns the hotel, and how sure we
// are of each number. Nothing is written; records, folios and invoices stay as they are.
//
// Definitions (one place, used by the Financial Intelligence dashboard and the 2025–2026 baseline):
//  • room revenue  = D-01 (lib/room-revenue-sql.ts): the per-night accommodation rates, or the stay price when the folio
//                    was never opened;
//  • other revenue = folio extras + adjustments − discounts (POS to the room, breakfast, late check-out …);
//  • pass-through  = city tax / fees collected for others — NOT revenue, shown separately;
//  • channel cost  = commission % × room revenue (OTA commission is charged on the room price);
//  • payment cost  = card fee % × card payments actually received (Stripe), never on cash;
//  • contribution  = room + other − channel cost − payment cost.
// Each cost carries its basis: "configured" (the hotel entered it in PMS → Revenue), "assumed" (a default for that
// channel — an estimate the hotel must confirm) or "unknown" (no rate at all: counted as 0 and flagged). VAT is not
// computed here: rates and the VAT base are an accountant's decision (Plan v2.1.1 legal/tax list).
// Alias-free so tests can import it.

export type CostBasis = "configured" | "assumed" | "unknown" | "none";
export type Rate = { commissionPercent: number; paymentFeePercent: number };
export type EconomicsInput = {
  id: number; reference: string; channel: string; status: string; checkIn: string; checkOut: string;
  roomRevenueCents: number; extrasCents: number; adjustmentsCents: number; discountsCents: number; passThroughCents: number;
  cardPaidCents: number; paidCents: number; refundedCents: number;
};
export type BookingEconomics = EconomicsInput & {
  nights: number; otherRevenueCents: number; grossRevenueCents: number;
  commissionCents: number; commissionBasis: CostBasis; paymentFeeCents: number; paymentFeeBasis: CostBasis;
  contributionCents: number; netAdrCents: number; costPercent: number; counted: boolean; flags: string[];
};

/** Typical published rates — an ESTIMATE until the hotel enters its contract rate (shown as «assumed»). */
export const ASSUMED_RATES: Record<string, Rate> = {
  direct: { commissionPercent: 0, paymentFeePercent: 1.5 },
  "booking.com": { commissionPercent: 15, paymentFeePercent: 0 },
  expedia: { commissionPercent: 18, paymentFeePercent: 0 },
  airbnb: { commissionPercent: 15, paymentFeePercent: 0 },
};
/** Channels with no commission by nature (the hotel sold it itself). */
const OWN_CHANNELS = new Set(["direct", "phone", "walk_in", "email", "website", "pms"]);
const NOT_COUNTED = new Set(["cancelled", "no_show"]);

const nightsOf = (a: string, b: string) => Math.max(0, Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000));
const pct = (cents: number, p: number) => Math.round((cents * p) / 100);
const int = (v: unknown) => { const n = Math.trunc(Number(v)); return Number.isSafeInteger(n) ? n : 0; };

export function rateFor(channel: string, configured: Record<string, Rate>): { rate: Rate; commission: CostBasis; fee: CostBasis } {
  const key = (channel || "direct").toLowerCase();
  if (configured[key]) return { rate: configured[key], commission: "configured", fee: "configured" };
  if (ASSUMED_RATES[key]) return { rate: ASSUMED_RATES[key], commission: OWN_CHANNELS.has(key) ? "none" : "assumed", fee: "assumed" };
  if (OWN_CHANNELS.has(key)) return { rate: { commissionPercent: 0, paymentFeePercent: 0 }, commission: "none", fee: "unknown" };
  return { rate: { commissionPercent: 0, paymentFeePercent: 0 }, commission: "unknown", fee: "unknown" };
}

/** The economics of one booking. Cancelled / no-show stays are kept (for the cash they retained) but not counted. */
export function bookingEconomics(raw: EconomicsInput, configured: Record<string, Rate>): BookingEconomics {
  const b: EconomicsInput = { ...raw, roomRevenueCents: int(raw.roomRevenueCents), extrasCents: int(raw.extrasCents), adjustmentsCents: int(raw.adjustmentsCents), discountsCents: Math.abs(int(raw.discountsCents)), passThroughCents: int(raw.passThroughCents), cardPaidCents: Math.max(0, int(raw.cardPaidCents)), paidCents: Math.max(0, int(raw.paidCents)), refundedCents: Math.max(0, int(raw.refundedCents)) };
  const nights = nightsOf(b.checkIn, b.checkOut);
  const counted = !NOT_COUNTED.has(b.status);
  const flags: string[] = [];
  const { rate, commission, fee } = rateFor(b.channel, configured);
  const otherRevenueCents = b.extrasCents + b.adjustmentsCents - b.discountsCents;
  let grossRevenueCents = b.roomRevenueCents + otherRevenueCents;
  let commissionCents = pct(b.roomRevenueCents, rate.commissionPercent);
  const paymentFeeCents = pct(b.cardPaidCents, rate.paymentFeePercent);
  if (!counted) {
    // What the hotel kept from a cancellation is the cash retained; OTA commission on cancellations varies by contract.
    grossRevenueCents = Math.max(0, b.paidCents - b.refundedCents);
    commissionCents = 0;
    flags.push("NOT_COUNTED_CANCELLED");
  }
  if (commission === "assumed") flags.push("COMMISSION_ASSUMED");
  if (commission === "unknown") flags.push("COMMISSION_UNKNOWN");
  if (fee === "assumed" && b.cardPaidCents > 0) flags.push("CARD_FEE_ASSUMED");
  if (fee === "unknown" && b.cardPaidCents > 0) flags.push("CARD_FEE_UNKNOWN");
  if (b.roomRevenueCents <= 0 && counted) flags.push("NO_ROOM_REVENUE");
  if (nights <= 0) flags.push("INVALID_DATES");
  const contributionCents = grossRevenueCents - commissionCents - paymentFeeCents;
  return {
    ...b, nights, otherRevenueCents, grossRevenueCents, commissionCents, commissionBasis: commission, paymentFeeCents, paymentFeeBasis: fee,
    contributionCents, netAdrCents: counted && nights ? Math.round((b.roomRevenueCents - commissionCents) / nights) : 0,
    costPercent: grossRevenueCents > 0 ? Math.round(((commissionCents + paymentFeeCents) / grossRevenueCents) * 1000) / 10 : 0,
    counted, flags,
  };
}

export type EconomicsTotals = {
  bookings: number; cancelled: number; roomNights: number; roomRevenueCents: number; otherRevenueCents: number; grossRevenueCents: number;
  commissionCents: number; paymentFeeCents: number; contributionCents: number; passThroughCents: number; retainedFromCancellationsCents: number;
  adrCents: number; netAdrCents: number; costPercent: number; estimatedCostCents: number; unknownCostBookings: number;
};

export function totalsOf(rows: BookingEconomics[]): EconomicsTotals {
  const t: EconomicsTotals = { bookings: 0, cancelled: 0, roomNights: 0, roomRevenueCents: 0, otherRevenueCents: 0, grossRevenueCents: 0, commissionCents: 0, paymentFeeCents: 0, contributionCents: 0, passThroughCents: 0, retainedFromCancellationsCents: 0, adrCents: 0, netAdrCents: 0, costPercent: 0, estimatedCostCents: 0, unknownCostBookings: 0 };
  for (const r of rows) {
    if (!r.counted) { t.cancelled++; t.retainedFromCancellationsCents += r.grossRevenueCents; t.paymentFeeCents += r.paymentFeeCents; t.contributionCents += r.contributionCents; continue; }
    t.bookings++; t.roomNights += r.nights; t.roomRevenueCents += r.roomRevenueCents; t.otherRevenueCents += r.otherRevenueCents; t.grossRevenueCents += r.grossRevenueCents;
    t.commissionCents += r.commissionCents; t.paymentFeeCents += r.paymentFeeCents; t.contributionCents += r.contributionCents; t.passThroughCents += r.passThroughCents;
    if (r.commissionBasis === "assumed") t.estimatedCostCents += r.commissionCents;
    if (r.paymentFeeBasis === "assumed") t.estimatedCostCents += r.paymentFeeCents;
    if (r.commissionBasis === "unknown" || (r.paymentFeeBasis === "unknown" && r.cardPaidCents > 0)) t.unknownCostBookings++;
  }
  t.adrCents = t.roomNights ? Math.round(t.roomRevenueCents / t.roomNights) : 0;
  t.netAdrCents = t.roomNights ? Math.round((t.roomRevenueCents - t.commissionCents) / t.roomNights) : 0;
  const cost = t.commissionCents + t.paymentFeeCents, base = t.grossRevenueCents + t.retainedFromCancellationsCents;
  t.costPercent = base > 0 ? Math.round((cost / base) * 1000) / 10 : 0;
  return t;
}

/** Group by a key (channel, check-in month, year …), largest contribution first. */
export function groupTotals(rows: BookingEconomics[], key: (r: BookingEconomics) => string): { key: string; totals: EconomicsTotals }[] {
  const g = new Map<string, BookingEconomics[]>();
  for (const r of rows) { const k = key(r); g.set(k, [...(g.get(k) ?? []), r]); }
  return [...g.entries()].map(([k, list]) => ({ key: k, totals: totalsOf(list) })).sort((a, b) => b.totals.contributionCents - a.totals.contributionCents);
}

/** Year-on-year change in percent (null when there is no base). */
export function yoy(current: number, previous: number): number | null {
  return previous ? Math.round(((current - previous) / Math.abs(previous)) * 1000) / 10 : null;
}

/**
 * Financial baseline 2025–2026: the same months of two years side by side (by check-in month), so the 2027 targets are
 * measured against what actually happened, with the same definitions.
 */
export function baseline(rows: BookingEconomics[], years: [string, string]) {
  const byMonth = (y: string) => new Map(groupTotals(rows.filter((r) => r.checkIn.startsWith(y)), (r) => r.checkIn.slice(5, 7)).map((x) => [x.key, x.totals]));
  const a = byMonth(years[0]), b = byMonth(years[1]);
  const months = Array.from({ length: 12 }, (_, i) => String(i + 1).padStart(2, "0"));
  return months.map((m) => ({ month: m, a: a.get(m) ?? null, b: b.get(m) ?? null, contributionYoy: yoy(b.get(m)?.contributionCents ?? 0, a.get(m)?.contributionCents ?? 0) }));
}

/**
 * Per booking, everything the engine needs in one query (read-only): D-01 room revenue (+ room-price lines posted to the
 * folio: category accommodation and the online «Pricing adjustment»), folio by kind, card payments received (Stripe,
 * from the folio lines — one Stripe payment for several rooms is split per room there, not put on the first booking)
 * and refunds. `$1` owner, `$2` from (check-in ≥), `$3` to (check-in <).
 */
export const ECONOMICS_SQL = `SELECT b.id,b.reference,COALESCE(NULLIF(lower(b.channel),''),'direct') AS channel,b.status,b.check_in,b.check_out,
  (COALESCE((SELECT sum(nr.amount_cents) FROM booking_nightly_rates nr WHERE nr.owner_id=b.owner_id AND nr.booking_id=b.id),b.total_cents)
   + COALESCE((SELECT sum(f.amount_cents) FROM folio_entries f WHERE f.owner_id=b.owner_id AND f.booking_id=b.id AND f.entry_type NOT IN ('payment','refund','discount','adjustment') AND (f.category='accommodation' OR (f.entry_type='charge' AND f.category='other' AND f.description LIKE '%Pricing adjustment%'))),0))::bigint AS room_cents,
  COALESCE((SELECT sum(f.amount_cents) FROM folio_entries f WHERE f.owner_id=b.owner_id AND f.booking_id=b.id AND f.entry_type NOT IN ('payment','refund','discount','adjustment') AND f.category NOT IN ('accommodation','tax','fee') AND NOT (f.category='accommodation' OR (f.entry_type='charge' AND f.category='other' AND f.description LIKE '%Pricing adjustment%'))),0)::bigint AS extras_cents,
  COALESCE((SELECT sum(f.amount_cents) FROM folio_entries f WHERE f.owner_id=b.owner_id AND f.booking_id=b.id AND f.entry_type='adjustment'),0)::bigint AS adjustments_cents,
  COALESCE((SELECT sum(-f.amount_cents) FROM folio_entries f WHERE f.owner_id=b.owner_id AND f.booking_id=b.id AND f.entry_type='discount'),0)::bigint AS discounts_cents,
  COALESCE((SELECT sum(f.amount_cents) FROM folio_entries f WHERE f.owner_id=b.owner_id AND f.booking_id=b.id AND f.entry_type NOT IN ('payment','refund','discount','adjustment') AND f.category IN ('tax','fee')),0)::bigint AS pass_cents,
  COALESCE((SELECT sum(-f.amount_cents) FROM folio_entries f WHERE f.owner_id=b.owner_id AND f.booking_id=b.id AND f.entry_type='payment' AND f.payment_method='stripe'),0)::bigint AS card_cents,
  COALESCE((SELECT sum(-f.amount_cents) FROM folio_entries f WHERE f.owner_id=b.owner_id AND f.booking_id=b.id AND f.entry_type='payment'),0)::bigint AS paid_cents,
  COALESCE((SELECT sum(f.amount_cents) FROM folio_entries f WHERE f.owner_id=b.owner_id AND f.booking_id=b.id AND f.entry_type='refund'),0)::bigint AS refunded_cents
 FROM bookings b WHERE b.owner_id=$1 AND b.check_in>=$2 AND b.check_in<$3 ORDER BY b.check_in,b.id`;

type Q = (sql: string, params: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;

export async function loadEconomics(q: Q, ownerId: string, from: string, to: string): Promise<BookingEconomics[]> {
  const [rows, rates] = await Promise.all([
    q(ECONOMICS_SQL, [ownerId, from, to]).then((r) => r.rows),
    q(`SELECT lower(channel) AS channel,commission_percent,payment_fee_percent FROM channel_commissions WHERE owner_id=$1`, [ownerId]).then((r) => r.rows),
  ]);
  const configured: Record<string, Rate> = Object.fromEntries(rates.map((r) => [String(r.channel), { commissionPercent: Number(r.commission_percent), paymentFeePercent: Number(r.payment_fee_percent) }]));
  return rows.map((r) => bookingEconomics({
    id: Number(r.id), reference: String(r.reference ?? ""), channel: String(r.channel), status: String(r.status), checkIn: String(r.check_in), checkOut: String(r.check_out),
    roomRevenueCents: Number(r.room_cents), extrasCents: Number(r.extras_cents), adjustmentsCents: Number(r.adjustments_cents), discountsCents: Number(r.discounts_cents),
    passThroughCents: Number(r.pass_cents), cardPaidCents: Number(r.card_cents), paidCents: Number(r.paid_cents), refundedCents: Number(r.refunded_cents),
  }, configured));
}
