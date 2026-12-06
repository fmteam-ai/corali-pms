// Directive 2027 §3 — Booking Economics, part 2: the seven revenue measures of Master Plan §13.2, commission and cost
// parameters kept as dated versions, immutable monthly snapshots that can be reproduced, and the monthly reconciliation
// (room revenue ↔ folio, collected ↔ Stripe, fiscal documents ↔ folio, commission ↔ OTA invoice). Read-only towards
// bookings, folios, payments and fiscal documents: nothing here writes to them, and myDATA is never called.
//
// The seven measures (never added to each other; every screen says which one it shows):
//  1 GBV                 room + mandatory charges + extras as sold, before commission — at the booking (creation) date;
//                        cancelled bookings stay in pace, shown apart as «cancelled GBV».
//  2 Room Revenue        nights only, after guest discounts, without taxes/fees/extras — per stay night (D-01 nights +
//                        room-price adjustments, minus discounts, spread over the nights in proportion).
//  3 Net Channel Revenue Room Revenue − channel commission − card fee, per stay night. A discount is deducted once (it is
//                        already inside Room Revenue); commission once, on the room revenue the channel charges on.
//  4 Contribution        Net Channel Revenue + extras − the owner's direct variable costs (per stay, per night) — per
//                        stay, at check-out.
//  5 Collected           payments − refunds, at the payment date (folio).
//  6 Outstanding         folio charges − collected, per booking, at the end of the period.
//  7 Incremental         only against a holdout / control group; with none it is «not measurable» (never estimated).
// Cancelled / no-show: Room / Net revenue = only what was retained (paid − refunded), recognised at the check-in date.
// Parameters are never applied retroactively: a commission or cost version starts on a date, and a booking uses the
// version valid on its check-in (commission) or check-out (costs) date. A version may start in the past only while no
// snapshot covers that month, with a reason (e.g. entering the 2025 contract rate before the baseline is locked).
// Alias-free so tests can import it.
import { createHash } from "node:crypto";
import { ASSUMED_RATES, type CostBasis, type Rate } from "./booking-economics-core.ts";

export const ENGINE_VERSION = "econ-2027.1";
const OWN = new Set(["direct", "phone", "walk_in", "email", "website", "pms"]);
const NOT_COUNTED = new Set(["cancelled", "no_show"]);
const DAY = 86_400_000;

export type CommissionVersion = { channel: string; commissionPercent: number; paymentFeePercent: number; validFrom: string };
export type CostVersion = { kind: "per_stay" | "per_night"; amountCents: number; validFrom: string };
export type Params = { engine: string; commissions: CommissionVersion[]; legacy: Record<string, Rate>; costs: CostVersion[] };

export type LedgerBooking = {
  id: number; reference: string; channel: string; status: string; createdAt: number; checkIn: string; checkOut: string;
  totalCents: number; balanceCents: number; folioOpened: boolean;
  nights: { date: string; cents: number }[];
  roomAdjustCents: number; discountsCents: number; extrasCents: number; passThroughCents: number;
  payments: { at: number; cents: number; method: string }[]; refunds: { at: number; cents: number }[];
  charges: { at: number; cents: number }[];
};

const int = (v: unknown) => { const n = Math.trunc(Number(v)); return Number.isSafeInteger(n) ? n : 0; };
const pct = (cents: number, p: number) => Math.round((cents * p) / 100);
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** Split `total` over `weights` (largest remainder), so the parts always add up to the total exactly. */
export function allocate(total: number, weights: number[]): number[] {
  if (!weights.length) return [];
  const w = weights.map((x) => Math.max(0, x)), sum = w.reduce((a, b) => a + b, 0);
  const base = sum > 0 ? w : w.map(() => 1), bs = sum > 0 ? sum : w.length;
  const raw = base.map((x) => (total * x) / bs), parts = raw.map((x) => Math.trunc(x));
  let rest = total - parts.reduce((a, b) => a + b, 0);
  const order = raw.map((x, i) => [Math.abs(x - Math.trunc(x)), i] as const).sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  for (let k = 0; rest !== 0 && k < order.length * 2; k++) { const i = order[k % order.length][1]; const s = Math.sign(rest); parts[i] += s; rest -= s; }
  return parts;
}

/** The commission version valid on `date` for `channel` (or the legacy/assumed rate when there is no version). */
export function commissionOn(channel: string, date: string, p: Params): { rate: Rate; basis: CostBasis; validFrom: string | null } {
  const key = (channel || "direct").toLowerCase();
  const own = p.commissions.filter((v) => v.channel === key).sort((a, b) => a.validFrom.localeCompare(b.validFrom));
  if (own.length) {
    const v = own.filter((x) => x.validFrom <= date).at(-1);
    if (v) return { rate: { commissionPercent: v.commissionPercent, paymentFeePercent: v.paymentFeePercent }, basis: "configured", validFrom: v.validFrom };
  }
  // Review §8-8: no version valid on that date (or none at all) → the configured single rate, as the Revenue page shows it.
  if (p.legacy[key]) return { rate: p.legacy[key], basis: "configured", validFrom: null };
  if (ASSUMED_RATES[key]) return { rate: ASSUMED_RATES[key], basis: OWN.has(key) ? "none" : "assumed", validFrom: null };
  return { rate: { commissionPercent: 0, paymentFeePercent: 0 }, basis: OWN.has(key) ? "none" : "unknown", validFrom: null };
}

export function costOn(kind: CostVersion["kind"], date: string, p: Params): number | null {
  const v = p.costs.filter((c) => c.kind === kind && c.validFrom <= date).sort((a, b) => a.validFrom.localeCompare(b.validFrom)).at(-1);
  return v ? v.amountCents : null;
}

export type NightLine = { date: string; roomCents: number; commissionCents: number; feeCents: number };
export type StayResult = {
  id: number; reference: string; channel: string; counted: boolean; gbvCents: number; createdDate: string; checkOut: string;
  nights: NightLine[]; extrasCents: number; variableCostCents: number; contributionCents: number;
  commissionBasis: CostBasis; commissionFrom: string | null; flags: string[];
};

// Review §8-9: days and months are the hotel's (Europe/Athens), not UTC — a payment at 01:30 on the 1st (Greek time)
// belongs to the new month. `dateOf` gives the hotel date of an instant; `msOf` the instant the hotel date begins.
const HOTEL_DAY = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Athens", year: "numeric", month: "2-digit", day: "2-digit" });
const HOTEL_PARTS = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Athens", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
const dateOf = (ms: number) => HOTEL_DAY.format(new Date(ms));
const offsetAt = (ms: number) => {
  const p = Object.fromEntries(HOTEL_PARTS.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second)) - Math.floor(ms / 1000) * 1000;
};

/** One booking: GBV, the per-night room / commission / fee lines, and its contribution (whole stay). */
export function stayLedger(b: LedgerBooking, p: Params): StayResult {
  const flags: string[] = [];
  const counted = !NOT_COUNTED.has(b.status);
  const c = commissionOn(b.channel, b.checkIn, p);
  if (c.basis === "assumed") flags.push("COMMISSION_ASSUMED");
  if (c.basis === "unknown") flags.push("COMMISSION_UNKNOWN");
  if (!b.folioOpened) flags.push("FOLIO_NOT_OPENED");
  // Room lines: the stored nights, or the stay price spread evenly when there are none (D-01).
  let nights = b.nights.filter((n) => n.date >= b.checkIn && n.date < b.checkOut);
  if (!nights.length) {
    const count = Math.max(0, Math.round((Date.parse(`${b.checkOut}T00:00:00Z`) - Date.parse(`${b.checkIn}T00:00:00Z`)) / DAY));
    const parts = allocate(Math.max(0, b.totalCents - (b.folioOpened ? b.extrasCents + b.passThroughCents : 0)), Array(count).fill(1));
    nights = parts.map((cents, i) => ({ date: addDays(b.checkIn, i), cents }));
    if (!count) flags.push("INVALID_DATES");
  }
  const cardPaid = b.payments.filter((x) => x.method === "stripe").reduce((a, x) => a + x.cents, 0);
  const paid = b.payments.reduce((a, x) => a + x.cents, 0), refunded = b.refunds.reduce((a, x) => a + x.cents, 0);
  const roomTotal = nights.reduce((a, n) => a + n.cents, 0) + b.roomAdjustCents - b.discountsCents;
  const gbvCents = Math.max(0, roomTotal) + b.passThroughCents + b.extrasCents;
  const fee = pct(cardPaid, c.rate.paymentFeePercent);
  let lines: NightLine[];
  if (counted) {
    const room = allocate(roomTotal, nights.map((n) => n.cents));
    // Review §8-5: a discount larger than the nights gives no room revenue — and no (negative) commission.
    const comm = allocate(pct(Math.max(0, roomTotal), c.rate.commissionPercent), room.map((x) => Math.max(0, x)));
    const fees = allocate(fee, room);
    lines = nights.map((n, i) => ({ date: n.date, roomCents: room[i], commissionCents: comm[i], feeCents: fees[i] }));
    if (roomTotal <= 0) flags.push("NO_ROOM_REVENUE");
  } else {
    // Cancelled / no-show: only what the hotel kept, on the check-in date; no commission (it varies by contract).
    lines = [{ date: b.checkIn, roomCents: Math.max(0, paid - refunded), commissionCents: 0, feeCents: fee }];
    flags.push("CANCELLED");
  }
  const perStay = costOn("per_stay", b.checkOut, p), perNight = costOn("per_night", b.checkOut, p);
  if (counted && perStay === null && perNight === null) flags.push("COSTS_NOT_SET");
  const variableCostCents = counted ? (perStay ?? 0) + (perNight ?? 0) * nights.length : 0;
  const ncr = lines.reduce((a, l) => a + l.roomCents - l.commissionCents - l.feeCents, 0);
  return {
    id: b.id, reference: b.reference, channel: (b.channel || "direct").toLowerCase(), counted, gbvCents, createdDate: dateOf(b.createdAt), checkOut: b.checkOut,
    nights: lines, extrasCents: counted ? b.extrasCents : 0, variableCostCents, contributionCents: ncr + (counted ? b.extrasCents : 0) - variableCostCents,
    commissionBasis: c.basis, commissionFrom: c.validFrom, flags,
  };
}

export type Period = { from: string; to: string }; // [from, to) as YYYY-MM-DD
const inP = (d: string, p: Period) => d >= p.from && d < p.to;
const msOf = (d: string) => {
  const utc = Date.parse(`${d}T00:00:00Z`);
  const first = utc - offsetAt(utc);
  return utc - offsetAt(first);
};

export type BookingRow = { id: number; reference: string; channel: string; gbvCents: number; gbvCancelledCents: number; roomCents: number; commissionCents: number; feeCents: number; netChannelCents: number; contributionCents: number | null; flags: string[] };
export type Metrics = {
  gbvCents: number; gbvCancelledCents: number; roomRevenueCents: number; roomNights: number; commissionCents: number; feeCents: number;
  netChannelRevenueCents: number; contributionCents: number; contributionStays: number; variableCostCents: number;
  collectedCents: number; refundsCents: number; outstandingCents: number; creditCents: number; outstandingBookings: number;
  incremental: { cents: null; reason: "NO_CONTROL_GROUP" };
  estimatedCommissionCents: number; unknownCommissionBookings: number;
};

/** The seven measures for one period, plus the per-booking rows (the snapshot content). */
export function periodMetrics(bookings: LedgerBooking[], p: Params, period: Period): { metrics: Metrics; rows: BookingRow[] } {
  const m: Metrics = { gbvCents: 0, gbvCancelledCents: 0, roomRevenueCents: 0, roomNights: 0, commissionCents: 0, feeCents: 0, netChannelRevenueCents: 0, contributionCents: 0, contributionStays: 0, variableCostCents: 0, collectedCents: 0, refundsCents: 0, outstandingCents: 0, creditCents: 0, outstandingBookings: 0, incremental: { cents: null, reason: "NO_CONTROL_GROUP" }, estimatedCommissionCents: 0, unknownCommissionBookings: 0 };
  const rows: BookingRow[] = [];
  const end = msOf(period.to), start = msOf(period.from);
  for (const b of bookings) {
    const s = stayLedger(b, p);
    const r: BookingRow = { id: s.id, reference: s.reference, channel: s.channel, gbvCents: 0, gbvCancelledCents: 0, roomCents: 0, commissionCents: 0, feeCents: 0, netChannelCents: 0, contributionCents: null, flags: s.flags };
    if (inP(s.createdDate, period)) { if (s.counted) r.gbvCents = s.gbvCents; else r.gbvCancelledCents = s.gbvCents; }
    for (const l of s.nights) if (inP(l.date, period)) {
      r.roomCents += l.roomCents; r.commissionCents += l.commissionCents; r.feeCents += l.feeCents;
      if (s.counted) m.roomNights++;
    }
    r.netChannelCents = r.roomCents - r.commissionCents - r.feeCents;
    // Contribution: per stay at check-out (counted); a cancellation's retained amount at its check-in date.
    const contribAt = s.counted ? s.checkOut : s.nights[0]?.date ?? s.checkOut;
    if (inP(contribAt, period)) {
      r.contributionCents = s.contributionCents; m.contributionCents += s.contributionCents; m.contributionStays++; m.variableCostCents += s.variableCostCents;
    }
    m.gbvCents += r.gbvCents; m.gbvCancelledCents += r.gbvCancelledCents; m.roomRevenueCents += r.roomCents; m.commissionCents += r.commissionCents; m.feeCents += r.feeCents; m.netChannelRevenueCents += r.netChannelCents;
    if (r.commissionCents && s.commissionBasis === "assumed") m.estimatedCommissionCents += r.commissionCents;
    if (r.roomCents && s.commissionBasis === "unknown") m.unknownCommissionBookings++;
    // Collected in the period (payment date).
    for (const x of b.payments) if (x.at >= start && x.at < end) m.collectedCents += x.cents;
    for (const x of b.refunds) if (x.at >= start && x.at < end) { m.collectedCents -= x.cents; m.refundsCents += x.cents; }
    // Outstanding at the end of the period: stays that began before it and are not cancelled.
    if (s.counted && msOf(b.checkIn) < end) {
      const charged = b.folioOpened ? b.nights.reduce((a, n) => a + n.cents, 0) + b.charges.filter((x) => x.at < end).reduce((a, x) => a + x.cents, 0) : b.totalCents;
      const got = b.payments.filter((x) => x.at < end).reduce((a, x) => a + x.cents, 0) - b.refunds.filter((x) => x.at < end).reduce((a, x) => a + x.cents, 0);
      const due = charged - got;
      if (due > 0) { m.outstandingCents += due; m.outstandingBookings++; } else if (due < 0) m.creditCents += -due;
    }
    if (r.gbvCents || r.gbvCancelledCents || r.roomCents || r.contributionCents !== null) rows.push(r);
  }
  rows.sort((a, b) => a.id - b.id);
  return { metrics: m, rows };
}

/** Canonical JSON (sorted keys) so the same content always hashes the same. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(v);
}
export const paramsHash = (p: Params) => sha256(canonical(p));
export const rowsHash = (rows: BookingRow[]) => sha256(canonical(rows));

/** Compare a locked snapshot with a recomputation: which bookings differ, and how. */
export function compareRows(locked: BookingRow[], now: BookingRow[]) {
  const a = new Map(locked.map((r) => [r.id, r])), b = new Map(now.map((r) => [r.id, r]));
  const changed: { id: number; reference: string; field: string; locked: number | null; now: number | null }[] = [];
  const fields = ["gbvCents", "gbvCancelledCents", "roomCents", "commissionCents", "feeCents", "netChannelCents", "contributionCents"] as const;
  for (const id of new Set([...a.keys(), ...b.keys()])) {
    const x = a.get(id), y = b.get(id);
    for (const f of fields) {
      const lv = x ? x[f] : null, nv = y ? y[f] : null;
      if (lv !== nv) changed.push({ id, reference: (x ?? y)!.reference, field: f, locked: lv, now: nv });
    }
  }
  return changed;
}

// ───────────── monthly reconciliation (every difference is shown, nothing is corrected) ─────────────
export type Recon = {
  roomVsFolio: { id: number; reference: string; bookingCents: number; folioCents: number }[];
  collectedVsStripe: { folioCents: number; stripeCents: number; onlyFolio: { reference: string; cents: number }[]; onlyStripe: { reference: string; cents: number }[]; amountDiffers: { reference: string; folioCents: number; stripeCents: number }[] };
  fiscalVsFolio: { id: number; reference: string; folioCents: number; documentsCents: number; pending: number; issue: "NO_DOCUMENT" | "AMOUNT_DIFFERS" | "PENDING" }[];
  otaVsInvoice: { channel: string; computedCents: number; invoicedCents: number | null; differenceCents: number | null; reference: string | null }[];
};

export function reconcile(input: {
  bookings: { id: number; reference: string; totalCents: number; folioOpened: boolean; folioCents: number; counted: boolean }[];
  folioStripe: { reference: string; cents: number }[]; stripe: { reference: string; cents: number }[];
  fiscal: { id: number; reference: string; folioCents: number; documentsCents: number; pending: number }[];
  commissionByChannel: Record<string, number>; invoices: { channel: string; cents: number; reference: string }[];
}): Recon {
  const roomVsFolio = input.bookings.filter((b) => b.counted && b.folioOpened && b.folioCents !== b.totalCents).map((b) => ({ id: b.id, reference: b.reference, bookingCents: b.totalCents, folioCents: b.folioCents }));
  // Folio lines of one Stripe payment split over several rooms carry «<reference>#n»: add them back together.
  const fs = new Map<string, number>(); for (const x of input.folioStripe) { const k = x.reference.replace(/#\d+$/, ""); fs.set(k, (fs.get(k) ?? 0) + x.cents); }
  const st = new Map<string, number>(); for (const x of input.stripe) st.set(x.reference, (st.get(x.reference) ?? 0) + x.cents);
  const onlyFolio = [...fs].filter(([k]) => !st.has(k)).map(([reference, cents]) => ({ reference, cents }));
  const onlyStripe = [...st].filter(([k]) => !fs.has(k)).map(([reference, cents]) => ({ reference, cents }));
  const amountDiffers = [...fs].filter(([k, v]) => st.has(k) && st.get(k) !== v).map(([reference, v]) => ({ reference, folioCents: v, stripeCents: st.get(reference)! }));
  const fiscalVsFolio = input.fiscal.flatMap((f): Recon["fiscalVsFolio"] => {
    if (f.folioCents > 0 && f.documentsCents === 0 && f.pending === 0) return [{ ...f, issue: "NO_DOCUMENT" as const }];
    if (f.documentsCents !== f.folioCents && f.pending === 0) return [{ ...f, issue: "AMOUNT_DIFFERS" as const }];
    if (f.pending > 0) return [{ ...f, issue: "PENDING" as const }];
    return [];
  });
  const channels = new Set([...Object.keys(input.commissionByChannel).filter((k) => input.commissionByChannel[k] > 0), ...input.invoices.map((i) => i.channel)]);
  const otaVsInvoice = [...channels].sort().map((channel) => {
    const inv = input.invoices.find((i) => i.channel === channel), computed = input.commissionByChannel[channel] ?? 0;
    return { channel, computedCents: computed, invoicedCents: inv ? inv.cents : null, differenceCents: inv ? inv.cents - computed : null, reference: inv?.reference ?? null };
  });
  return { roomVsFolio, collectedVsStripe: { folioCents: [...fs.values()].reduce((a, b) => a + b, 0), stripeCents: [...st.values()].reduce((a, b) => a + b, 0), onlyFolio, onlyStripe, amountDiffers }, fiscalVsFolio, otaVsInvoice };
}

// ───────────── database (read-only except the four parameter / snapshot tables) ─────────────
type Q = (sql: string, params: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
export const monthPeriod = (month: string): Period => {
  const [y, m] = month.split("-").map(Number);
  return { from: `${month}-01`, to: m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, "0")}-01` };
};
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CHANNEL_RE = /^[a-z0-9._-]{1,40}$/;

export async function loadParams(q: Q, ownerId: string): Promise<Params> {
  const [c, l, k] = await Promise.all([
    q(`SELECT channel,commission_percent,payment_fee_percent,valid_from FROM channel_commission_versions WHERE owner_id=$1 ORDER BY channel,valid_from`, [ownerId]),
    q(`SELECT lower(channel) AS channel,commission_percent,payment_fee_percent FROM channel_commissions WHERE owner_id=$1 ORDER BY 1`, [ownerId]),
    q(`SELECT kind,amount_cents,valid_from FROM economics_cost_versions WHERE owner_id=$1 ORDER BY kind,valid_from`, [ownerId]),
  ]);
  return {
    engine: ENGINE_VERSION,
    commissions: c.rows.map((r) => ({ channel: String(r.channel), commissionPercent: Number(r.commission_percent), paymentFeePercent: Number(r.payment_fee_percent), validFrom: String(r.valid_from) })),
    legacy: Object.fromEntries(l.rows.map((r) => [String(r.channel), { commissionPercent: Number(r.commission_percent), paymentFeePercent: Number(r.payment_fee_percent) }])),
    costs: k.rows.map((r) => ({ kind: String(r.kind) as CostVersion["kind"], amountCents: Number(r.amount_cents), validFrom: String(r.valid_from) })),
  };
}

/**
 * Every booking that can touch the period: created in it, staying in it, checking out in it, paid / refunded in it, or
 * (for Outstanding at the period end) arrived before its end and either has a balance now or a folio movement since
 * the period began — a stay settled before the period with nothing after it owes nothing at its end. `$2` from, `$3` to (dates), `$4`/`$5` the same as epoch ms.
 */
const BOOKINGS_SQL = `SELECT b.id,b.reference,COALESCE(NULLIF(lower(b.channel),''),'direct') AS channel,b.status,b.created_at,b.check_in,b.check_out,b.total_cents,b.balance_cents,b.folio_initialized_at
 FROM bookings b WHERE b.owner_id=$1 AND ((b.check_in<$3 AND b.check_out>=$2) OR (b.created_at>=$4 AND b.created_at<$5)
   OR (b.check_in<$3 AND b.status NOT IN ('cancelled','no_show') AND (b.balance_cents<>0
       OR EXISTS (SELECT 1 FROM folio_entries f WHERE f.owner_id=b.owner_id AND f.booking_id=b.id AND f.created_at>=$4)))
   OR EXISTS (SELECT 1 FROM folio_entries f WHERE f.owner_id=b.owner_id AND f.booking_id=b.id AND f.entry_type IN ('payment','refund') AND f.created_at>=$4 AND f.created_at<$5)) ORDER BY b.id`;

export async function loadLedger(q: Q, ownerId: string, period: Period): Promise<LedgerBooking[]> {
  const startMs = msOf(period.from), endMs = msOf(period.to);
  const bk = (await q(BOOKINGS_SQL, [ownerId, period.from, period.to, startMs, endMs])).rows;
  if (!bk.length) return [];
  const ids = bk.map((r) => Number(r.id));
  const [nights, folio] = await Promise.all([
    q(`SELECT booking_id,stay_date,amount_cents FROM booking_nightly_rates WHERE owner_id=$1 AND booking_id=ANY($2::bigint[]) ORDER BY booking_id,stay_date`, [ownerId, ids]),
    q(`SELECT booking_id,entry_type,category,description,amount_cents,payment_method,created_at FROM folio_entries WHERE owner_id=$1 AND booking_id=ANY($2::bigint[]) ORDER BY booking_id,id`, [ownerId, ids]),
  ]);
  const byId = new Map<number, LedgerBooking>();
  for (const r of bk) byId.set(Number(r.id), {
    id: Number(r.id), reference: String(r.reference ?? ""), channel: String(r.channel), status: String(r.status), createdAt: int(r.created_at), checkIn: String(r.check_in), checkOut: String(r.check_out),
    totalCents: int(r.total_cents), balanceCents: int(r.balance_cents), folioOpened: r.folio_initialized_at !== null && r.folio_initialized_at !== undefined,
    nights: [], roomAdjustCents: 0, discountsCents: 0, extrasCents: 0, passThroughCents: 0, payments: [], refunds: [], charges: [],
  });
  for (const n of nights.rows) byId.get(Number(n.booking_id))?.nights.push({ date: String(n.stay_date), cents: int(n.amount_cents) });
  for (const f of folio.rows) {
    const b = byId.get(Number(f.booking_id)); if (!b) continue;
    const cents = int(f.amount_cents), at = int(f.created_at), type = String(f.entry_type), cat = String(f.category ?? "other");
    if (type === "payment") { b.payments.push({ at, cents: -cents, method: String(f.payment_method ?? "") }); continue; }
    if (type === "refund") { b.refunds.push({ at, cents }); continue; }
    b.charges.push({ at, cents });
    if (type === "discount") b.discountsCents += -cents;
    // Review finding 8: room-price lines posted to the folio (category accommodation, and the online «Pricing adjustment»
    // that makes the folio equal the charged room price) are room revenue, so commission applies to them.
    else if (cat === "accommodation" || (type === "charge" && cat === "other" && /Pricing adjustment/.test(String(f.description)))) b.roomAdjustCents += cents;
    else if (type === "adjustment") b.roomAdjustCents += cents;
    else if (cat === "tax" || cat === "fee") b.passThroughCents += cents;
    else b.extrasCents += cents;
  }
  // A folio never opened: the payment taken at booking is implied by total − balance (as the folio view shows it).
  for (const b of byId.values()) if (!b.folioOpened && !b.payments.length && b.totalCents - b.balanceCents > 0) b.payments.push({ at: b.createdAt, cents: b.totalCents - b.balanceCents, method: "prior" });
  return [...byId.values()];
}

export async function loadReconciliation(q: Q, ownerId: string, month: string, ledger: LedgerBooking[], p: Params): Promise<Recon> {
  const period = monthPeriod(month), s = msOf(period.from), e = msOf(period.to);
  const outs = ledger.filter((b) => b.checkOut > period.from && b.checkOut <= period.to);
  const [fs, st, docs, inv] = await Promise.all([
    q(`SELECT COALESCE(receipt_reference,'') AS ref,-amount_cents AS cents FROM folio_entries WHERE owner_id=$1 AND entry_type='payment' AND payment_method='stripe' AND created_at>=$2 AND created_at<$3`, [ownerId, s, e]),
    q(`SELECT provider_reference AS ref,amount_cents AS cents FROM payment_transactions WHERE owner_id=$1 AND provider='stripe' AND kind='payment' AND status='succeeded' AND created_at>=$2 AND created_at<$3`, [ownerId, s, e]),
    outs.length ? q(`SELECT booking_id,sum(CASE WHEN status='sent' THEN total_cents ELSE 0 END)::bigint AS sent,count(*) FILTER (WHERE status='pending')::bigint AS pending FROM fiscal_documents WHERE owner_id=$1 AND booking_id=ANY($2::bigint[]) AND cancellation_mark IS NULL GROUP BY booking_id`, [ownerId, outs.map((b) => b.id)]) : Promise.resolve({ rows: [] }),
    q(`SELECT channel,invoiced_cents,reference FROM ota_invoices WHERE owner_id=$1 AND month=$2`, [ownerId, month]),
  ]);
  const docBy = new Map(docs.rows.map((r) => [Number(r.booking_id), { sent: int(r.sent), pending: int(r.pending) }]));
  const folioCharges = (b: LedgerBooking) => b.nights.reduce((a, n) => a + n.cents, 0) + b.charges.reduce((a, x) => a + x.cents, 0);
  const commissionByChannel: Record<string, number> = {};
  for (const b of outs) { const sl = stayLedger(b, p); if (sl.counted) commissionByChannel[sl.channel] = (commissionByChannel[sl.channel] ?? 0) + sl.nights.reduce((a, l) => a + l.commissionCents, 0); }
  return reconcile({
    bookings: ledger.filter((b) => b.checkIn >= period.from && b.checkIn < period.to).map((b) => ({ id: b.id, reference: b.reference, totalCents: b.totalCents, folioOpened: b.folioOpened, folioCents: folioCharges(b), counted: !NOT_COUNTED.has(b.status) })),
    folioStripe: fs.rows.map((r) => ({ reference: String(r.ref), cents: int(r.cents) })), stripe: st.rows.map((r) => ({ reference: String(r.ref), cents: int(r.cents) })),
    fiscal: outs.filter((b) => !NOT_COUNTED.has(b.status)).map((b) => ({ id: b.id, reference: b.reference, folioCents: b.folioOpened ? folioCharges(b) : b.totalCents, documentsCents: docBy.get(b.id)?.sent ?? 0, pending: docBy.get(b.id)?.pending ?? 0 })),
    commissionByChannel, invoices: inv.rows.map((r) => ({ channel: String(r.channel), cents: int(r.invoiced_cents), reference: String(r.reference ?? "") })),
  });
}

/** Everything for one month: the seven measures with the current parameters. */
export async function monthEconomics(q: Q, ownerId: string, month: string) {
  if (!MONTH_RE.test(month)) throw Error("INVALID_MONTH");
  const p = await loadParams(q, ownerId), period = monthPeriod(month);
  const ledger = await loadLedger(q, ownerId, period);
  const { metrics, rows } = periodMetrics(ledger, p, period);
  return { month, params: p, ledger, metrics, rows };
}

/**
 * Review §8-7: versions and month locks of one owner are serialised — call inside ONE transaction (the API route uses
 * withTransaction), so a back-dated version cannot slip in between the «is it locked?» check and its insert, and a
 * lock is computed with the parameters as they are after every earlier version is in.
 */
export const ECON_LOCK_SQL = `SELECT pg_advisory_xact_lock(hashtext('corali_economics:' || $1))`;

// ───────────── snapshots: insert-only; a new lock of the same month is a new row, the old one stays ─────────────
export async function lockSnapshot(q: Q, ownerId: string, month: string, actor: number, now = Date.now()) {
  await q(ECON_LOCK_SQL, [ownerId]);
  const x = await monthEconomics(q, ownerId, month);
  if (monthPeriod(month).to > new Date(now).toISOString().slice(0, 10)) throw Error("MONTH_NOT_ENDED");
  const r = await q(`INSERT INTO economics_snapshots(owner_id,period,engine_version,params_json,params_hash,rows_json,rows_hash,totals_json,created_by,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
    [ownerId, month, ENGINE_VERSION, canonical(x.params), paramsHash(x.params), canonical(x.rows), rowsHash(x.rows), canonical(x.metrics), actor, now]);
  return { id: Number(r.rows[0].id), rowsHash: rowsHash(x.rows), paramsHash: paramsHash(x.params) };
}

export async function listSnapshots(q: Q, ownerId: string) {
  const r = await q(`SELECT id,period,engine_version,params_hash,rows_hash,totals_json,created_by,created_at FROM economics_snapshots WHERE owner_id=$1 ORDER BY period DESC,id DESC LIMIT 60`, [ownerId]);
  return r.rows.map((s) => ({ id: Number(s.id), period: String(s.period), engine: String(s.engine_version), paramsHash: String(s.params_hash), rowsHash: String(s.rows_hash), totals: JSON.parse(String(s.totals_json)) as Metrics, createdBy: Number(s.created_by), createdAt: Number(s.created_at) }));
}

/**
 * Reproduce a locked month: recompute it now (a) with the parameters stored in the snapshot — same rows hash means the
 * result is reproduced exactly; a difference can only come from data that changed after the lock (listed per booking) —
 * and (b) with today's parameters, which must give the same result because versions never act retroactively.
 */
export async function reproduceSnapshot(q: Q, ownerId: string, id: number) {
  const s = (await q(`SELECT period,params_json,rows_json,rows_hash,params_hash,engine_version,totals_json FROM economics_snapshots WHERE owner_id=$1 AND id=$2`, [ownerId, id])).rows[0];
  if (!s) throw Error("NOT_FOUND");
  const period = monthPeriod(String(s.period)), locked = JSON.parse(String(s.rows_json)) as BookingRow[], stored = JSON.parse(String(s.params_json)) as Params;
  const ledger = await loadLedger(q, ownerId, period);
  const a = periodMetrics(ledger, stored, period), withStored = a.rows;
  const current = await loadParams(q, ownerId);
  const b = periodMetrics(ledger, current, period), withCurrent = b.rows;
  const integrity = sha256(canonical(locked)) === String(s.rows_hash) && paramsHash(stored) === String(s.params_hash);
  // Review §8-4: Collected / Outstanding / refunds have no booking row — the stored measures are compared as well.
  const lockedTotals = JSON.parse(String(s.totals_json)) as Record<string, unknown>;
  const totalsChanges = diffTotals(lockedTotals, a.metrics as unknown as Record<string, unknown>);
  return {
    id, period: String(s.period), integrity, engineSame: String(s.engine_version) === ENGINE_VERSION,
    reproduced: integrity && rowsHash(withStored) === String(s.rows_hash) && !totalsChanges.length, dataChanges: compareRows(locked, withStored), totalsChanges,
    parametersRetroactive: rowsHash(withCurrent) !== rowsHash(withStored) || diffTotals(a.metrics as unknown as Record<string, unknown>, b.metrics as unknown as Record<string, unknown>).length > 0,
    parameterChanges: compareRows(withStored, withCurrent),
  };
}

/** The measures whose value differs between two snapshots of the seven measures (canonical compare per key). */
export function diffTotals(was: Record<string, unknown>, now: Record<string, unknown>) {
  return [...new Set([...Object.keys(was), ...Object.keys(now)])].sort().filter((k) => canonical(was[k]) !== canonical(now[k])).map((k) => ({ measure: k, was: was[k] ?? null, now: now[k] ?? null }));
}

// ───────────── parameter versions (never retroactive into a locked month) ─────────────
async function lockedFrom(q: Q, ownerId: string, validFrom: string): Promise<boolean> {
  const r = await q(`SELECT 1 FROM economics_snapshots WHERE owner_id=$1 AND period>=$2 LIMIT 1`, [ownerId, validFrom.slice(0, 7)]);
  return r.rows.length > 0;
}
async function checkStart(q: Q, ownerId: string, validFrom: string, reason: string, today: string) {
  if (!DATE_RE.test(validFrom) || Number.isNaN(Date.parse(`${validFrom}T00:00:00Z`))) throw Error("INVALID_DATE");
  await q(ECON_LOCK_SQL, [ownerId]);
  if (validFrom < today) {
    if (reason.trim().length < 5) throw Error("REASON_REQUIRED");
    if (await lockedFrom(q, ownerId, validFrom)) throw Error("PERIOD_LOCKED");
  }
}

/**
 * A new commission version. The first time a channel gets a version, its current single rate (if any) is kept as the
 * version for everything before, so past bookings keep the rate they were computed with.
 */
export async function addCommissionVersion(q: Q, ownerId: string, v: { channel: string; commissionPercent: number; paymentFeePercent: number; validFrom: string; reason?: string }, actor: number, now = Date.now()) {
  const channel = v.channel.toLowerCase();
  if (!CHANNEL_RE.test(channel)) throw Error("INVALID_CHANNEL");
  if (!(v.commissionPercent >= 0 && v.commissionPercent <= 60) || !(v.paymentFeePercent >= 0 && v.paymentFeePercent <= 20)) throw Error("INVALID_RATE");
  const today = new Date(now).toISOString().slice(0, 10);
  await checkStart(q, ownerId, v.validFrom, v.reason ?? "", today);
  const any = await q(`SELECT 1 FROM channel_commission_versions WHERE owner_id=$1 AND channel=$2 LIMIT 1`, [ownerId, channel]);
  if (!any.rows.length) {
    const legacy = (await q(`SELECT commission_percent,payment_fee_percent FROM channel_commissions WHERE owner_id=$1 AND lower(channel)=$2`, [ownerId, channel])).rows[0];
    if (legacy) await q(`INSERT INTO channel_commission_versions(owner_id,channel,commission_percent,payment_fee_percent,valid_from,reason,set_by,set_at) VALUES($1,$2,$3,$4,'1900-01-01','rate before versions',$5,$6) ON CONFLICT DO NOTHING`, [ownerId, channel, legacy.commission_percent, legacy.payment_fee_percent, actor, now]);
  }
  const r = await q(`INSERT INTO channel_commission_versions(owner_id,channel,commission_percent,payment_fee_percent,valid_from,reason,set_by,set_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(owner_id,channel,valid_from) DO NOTHING RETURNING id`,
    [ownerId, channel, v.commissionPercent, v.paymentFeePercent, v.validFrom, (v.reason ?? "").slice(0, 300), actor, now]);
  if (!r.rows.length) throw Error("VERSION_EXISTS");
}

export async function addCostVersion(q: Q, ownerId: string, v: { kind: CostVersion["kind"]; amountCents: number; validFrom: string; reason?: string }, actor: number, now = Date.now()) {
  if (v.kind !== "per_stay" && v.kind !== "per_night") throw Error("INVALID_KIND");
  if (!Number.isSafeInteger(v.amountCents) || v.amountCents < 0 || v.amountCents > 1_000_000) throw Error("INVALID_AMOUNT");
  await checkStart(q, ownerId, v.validFrom, v.reason ?? "", new Date(now).toISOString().slice(0, 10));
  const r = await q(`INSERT INTO economics_cost_versions(owner_id,kind,amount_cents,valid_from,reason,set_by,set_at) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(owner_id,kind,valid_from) DO NOTHING RETURNING id`, [ownerId, v.kind, v.amountCents, v.validFrom, (v.reason ?? "").slice(0, 300), actor, now]);
  if (!r.rows.length) throw Error("VERSION_EXISTS");
}

/** The OTA's own commission invoice for a month (entered by the owner from the OTA extranet; we never scrape). */
export async function setOtaInvoice(q: Q, ownerId: string, v: { channel: string; month: string; invoicedCents: number; reference: string }, actor: number, now = Date.now()) {
  const channel = v.channel.toLowerCase();
  if (!CHANNEL_RE.test(channel) || OWN.has(channel)) throw Error("INVALID_CHANNEL");
  if (!MONTH_RE.test(v.month)) throw Error("INVALID_MONTH");
  if (v.month > new Date(now).toISOString().slice(0, 7)) throw Error("FUTURE_MONTH");
  if (!Number.isSafeInteger(v.invoicedCents) || v.invoicedCents < 0 || v.invoicedCents > 100_000_000) throw Error("INVALID_AMOUNT");
  await q(`INSERT INTO ota_invoices(owner_id,channel,month,invoiced_cents,reference,set_by,set_at) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(owner_id,channel,month) DO UPDATE SET invoiced_cents=$4,reference=$5,set_by=$6,set_at=$7`,
    [ownerId, channel, v.month, v.invoicedCents, v.reference.slice(0, 120), actor, now]);
}

/** The legacy single-rate save (Revenue → Channel commissions) now also records a version from today. */
export async function saveLegacyCommission(q: Q, ownerId: string, row: { channel: string; commissionPercent: number; paymentFeePercent: number }, actor: number, now = Date.now()) {
  const today = new Date(now).toISOString().slice(0, 10);
  const cur = (await q(`SELECT channel,commission_percent,payment_fee_percent,valid_from FROM channel_commission_versions WHERE owner_id=$1 AND channel=$2 AND valid_from<=$3 ORDER BY valid_from DESC LIMIT 1`, [ownerId, row.channel.toLowerCase(), today])).rows[0];
  const same = cur && Number(cur.commission_percent) === row.commissionPercent && Number(cur.payment_fee_percent) === row.paymentFeePercent;
  if (!same) {
    const exists = cur && String(cur.valid_from) === today;
    if (exists) await q(`UPDATE channel_commission_versions SET commission_percent=$4,payment_fee_percent=$5,set_by=$6,set_at=$7 WHERE owner_id=$1 AND channel=$2 AND valid_from=$3`, [ownerId, row.channel.toLowerCase(), today, row.commissionPercent, row.paymentFeePercent, actor, now]);
    else await addCommissionVersion(q, ownerId, { ...row, validFrom: today }, actor, now);
  }
  await q(`INSERT INTO channel_commissions(owner_id,channel,commission_percent,payment_fee_percent,updated_by,updated_at) VALUES($1,$2,$3,$4,$5,$6)
     ON CONFLICT(owner_id,channel) DO UPDATE SET commission_percent=$3,payment_fee_percent=$4,updated_by=$5,updated_at=$6`, [ownerId, row.channel, row.commissionPercent, row.paymentFeePercent, actor, now]);
}

export async function listVersions(q: Q, ownerId: string) {
  const [c, k, i] = await Promise.all([
    q(`SELECT channel,commission_percent,payment_fee_percent,valid_from,reason,set_by,set_at FROM channel_commission_versions WHERE owner_id=$1 ORDER BY channel,valid_from DESC`, [ownerId]),
    q(`SELECT kind,amount_cents,valid_from,reason,set_by,set_at FROM economics_cost_versions WHERE owner_id=$1 ORDER BY kind,valid_from DESC`, [ownerId]),
    q(`SELECT channel,month,invoiced_cents,reference,set_at FROM ota_invoices WHERE owner_id=$1 ORDER BY month DESC,channel LIMIT 48`, [ownerId]),
  ]);
  return { commissions: c.rows, costs: k.rows, invoices: i.rows };
}

/**
 * Baseline 2025–2026 (Master Plan §13.1): the seven measures and the reconciliation counts per month, computed with the
 * parameters as they stand (read-only — run it on a protected copy, never on production). Each month carries a hash of
 * its rows, so a later lock of the same month can be compared to what this analysis saw.
 */
export async function baselineMonths(q: Q, ownerId: string, months: string[]) {
  const out = [];
  for (const month of months) {
    const x = await monthEconomics(q, ownerId, month);
    const r = await loadReconciliation(q, ownerId, month, x.ledger, x.params);
    out.push({
      month, metrics: x.metrics, rowsHash: rowsHash(x.rows), bookings: x.rows.length,
      flags: x.rows.flatMap((row) => row.flags).reduce<Record<string, number>>((a, f) => ({ ...a, [f]: (a[f] ?? 0) + 1 }), {}),
      reconciliation: { roomVsFolio: r.roomVsFolio.length, stripeOnlyFolio: r.collectedVsStripe.onlyFolio.length, stripeOnlyStripe: r.collectedVsStripe.onlyStripe.length, stripeAmountDiffers: r.collectedVsStripe.amountDiffers.length, fiscal: r.fiscalVsFolio.length, otaWithoutInvoice: r.otaVsInvoice.filter((o) => o.invoicedCents === null).length },
    });
  }
  return { engine: ENGINE_VERSION, paramsHash: paramsHash(await loadParams(q, ownerId)), months: out };
}
