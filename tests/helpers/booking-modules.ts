// Booking-engine modules loaded from source against PGlite (the pattern of tests/booking-multiroom-money.test.ts), for
// the go-live parity / gate tests: the real public availability engine, the real availability, checkout and guest
// date-change route handlers, the real fulfilment + folio, the reception quote. Stripe is a fake that records the exact
// parameters the checkout route sends. Not a test file itself (tests/*.test.ts only).
/* eslint-disable @typescript-eslint/no-explicit-any -- dynamic modules loaded from source for PGlite tests */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import ts from "typescript";
import { PGlite } from "@electric-sql/pglite";

// Resolved from lib/: the modules' own "../scripts/…" imports and the npm packages.
const require = createRequire(resolve("lib/__from_source.js"));
export function moduleFromSource(path: string, dependencies: Record<string, unknown> = {}) {
  const compiled = ts.transpileModule(readFileSync(path, "utf8"), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  const exports: Record<string, unknown> = {};
  vm.runInNewContext(compiled, { exports, require: (name: string) => (name in dependencies ? dependencies[name] : require(name)), console: { ...console, error: () => undefined }, Date, JSON, String, Number, Math, Map, Set, Array, Error, Promise, Object, Buffer, Intl, crypto, BigInt, Response, URL, performance }, { filename: path });
  return exports as Record<string, any>;
}
export type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, any>[]; rowCount: number }> };
const adapter = (d: PGlite): Q => ({ query: async (sql, params = []) => { const r = await d.query(sql, params); return { rows: r.rows as Record<string, any>[], rowCount: r.affectedRows || r.rows.length }; } });
export const plain = <T>(x: T): T => JSON.parse(JSON.stringify(x));

export const o = "hotel-corali";
export const tapeChart = moduleFromSource("lib/tape-chart.ts");
export const party = moduleFromSource("lib/booking-party-core.ts");
export const stripeOptionsModule = moduleFromSource("lib/stripe-options.ts");
export const paymentPolicy = moduleFromSource("lib/payment-policy.ts", { "./tape-chart.ts": tapeChart });
export const climateFee = moduleFromSource("lib/climate-fee.ts");
export const tokens = moduleFromSource("lib/security/tokens.ts");
const bookingI18n = moduleFromSource("lib/booking-i18n.ts");
const waitTexts = moduleFromSource("lib/payment-wait-i18n.ts");
/** The real «Important access information» settings (owner 30/12/2026): no row = today's box. */
export const bookingAccess = moduleFromSource("lib/booking-access-db.ts", { "@/lib/booking-i18n": bookingI18n });
const folio = moduleFromSource("lib/folio.ts");
const folioDb = moduleFromSource("lib/folio-db.ts", { "@/lib/folio": folio });
export const fulfillment = moduleFromSource("lib/booking-fulfillment.ts", { "@/lib/folio-db": folioDb, "@/lib/pms-notifications": { pushNotification: async () => 1 }, "@/lib/stripe-fulfillment": moduleFromSource("lib/stripe-fulfillment.ts"), "@/lib/channel-sync": { enqueueAvailability: async () => undefined } });

export const env = (extra: Record<string, unknown> = {}) => ({ env: () => ({ PMS_OWNER_ID: o, PUBLIC_BOOKING_MODE: "open", BOOKING_ORIGIN: "https://booking.example", ...extra }) });
export const stripeOptions = (fee: Record<string, unknown> = { mode: "none", value: 0, type: "percent" }) => ({ paymentType: "capture", submitType: "auto", automaticMethods: true, futureUsage: false, extendedAuth: false, companyName: "Corali", imageUrl: null, metadata: {}, checkoutNote: {}, fee });
/** Every Stripe call the routes make, with its exact parameters. */
export const stripeCalls: { method: string; params: Record<string, any> }[] = [];
export class FakeStripe {
  checkout = { sessions: { create: async (params: Record<string, any>) => { stripeCalls.push({ method: "checkout.sessions.create", params: plain(params) }); return { id: `cs_${crypto.randomUUID()}`, url: "https://checkout.stripe.example/pay" }; } } };
  customers = { create: async (params: Record<string, any>) => { stripeCalls.push({ method: "customers.create", params }); return { id: "cus_1" }; } };
}
export type Policy = { fullPayment: boolean; depositPercent: number; balanceDueDays: number; fullPaymentWindowActive: boolean; fullPaymentDaysBeforeArrival: number };
export const depositPolicy: Policy = { fullPayment: false, depositPercent: 30, balanceDueDays: 0, fullPaymentWindowActive: false, fullPaymentDaysBeforeArrival: 0 };

const poolDb = (pool: Q) => ({ db: () => pool, withTransaction: async (fn: (c: Q) => Promise<unknown>) => fn(pool) });
const gateFrom = (gate: Record<string, unknown> | null) => (gate ? { gateForStay: () => gate, loadBookingGate: async () => ({}) } : moduleFromSource("lib/booking-gate-core.ts"));

export function availabilityModule(pool: Q) {
  return moduleFromSource("lib/public-rate.ts", { "@/lib/db": poolDb(pool), "@/lib/booking-i18n": bookingI18n, "@/lib/room-pricing": moduleFromSource("lib/room-pricing.ts"), "@/lib/direct-pricing": moduleFromSource("lib/direct-pricing.ts"), "@/lib/amenity-icons": moduleFromSource("lib/amenity-icons.ts"), "@/lib/tape-chart": tapeChart, "@/lib/season-rates": moduleFromSource("lib/season-rates.ts"), "@/lib/min-stay": moduleFromSource("lib/min-stay.ts"), "@/lib/climate-fee": climateFee, "@/lib/room-card": moduleFromSource("lib/room-card.ts"), "@/lib/offers": moduleFromSource("lib/offers.ts") });
}
/** GET /api/public/availability (what the booking form receives). */
export function availabilityRoute(pool: Q, availability: Record<string, any>, policy: Policy, fee?: Record<string, unknown>) {
  return moduleFromSource("app/api/public/availability/route.ts", { "@/lib/env": env(), "@/lib/public-rate": availability, "@/lib/payment-policy-db": { getPaymentPolicy: async () => policy }, "@/lib/payment-policy": paymentPolicy, "@/lib/booking-policy": { policyTextsFrom: () => ({}) }, "@/lib/db": poolDb(pool), "@/lib/provider-connections": { stripeCredentials: async () => ({ secretKey: "sk_test_x", options: stripeOptions(fee) }) }, "@/lib/booking-gate-core": gateFrom({ open: true }), "@/lib/tape-chart": tapeChart, "@/lib/booking-party-core": party, "@/lib/booking-access-db": bookingAccess });
}
/** POST /api/public/checkout with the fake Stripe. */
export function checkoutRoute(pool: Q, availability: Record<string, any>, policy: Policy, fee?: Record<string, unknown>) {
  return moduleFromSource("app/api/public/checkout/route.ts", {
    stripe: { default: FakeStripe }, "@/lib/env": env(), "@/lib/db": poolDb(pool), "@/lib/public-rate": availability,
    "@/lib/payment-policy-db": { getPaymentPolicy: async () => policy }, "@/lib/payment-policy": paymentPolicy, "@/lib/booking-i18n": bookingI18n,
    "@/lib/provider-connections": { stripeCredentials: async () => ({ secretKey: "sk_test_x", options: stripeOptions(fee) }) }, "@/lib/stripe-options": stripeOptionsModule,
    "@/lib/request-limit": { allowAttempt: async () => true, clientIp: () => "203.0.113.1" }, "@/lib/booking-session-lifecycle": { checkoutLimits: { perIp: 99, perEmail: 99, windowMs: 1, blockMs: 1 } },
    "../../../../scripts/room-hold-core.mjs": require("../scripts/room-hold-core.mjs"), "../../../../scripts/room-type-inventory-core.mjs": require("../scripts/room-type-inventory-core.mjs"), "@/lib/booking-gate-core": gateFrom({ open: true }), "@/lib/tape-chart": tapeChart,
    "@/lib/marketing/booking-links-core": moduleFromSource("lib/marketing/booking-links-core.ts"), "@/lib/booking-party-core": party, "@/lib/payment-wait-i18n": waitTexts, "@/lib/booking-access-db": bookingAccess,
  });
}
/** lib/guest-self-service.ts with the REAL booking gate (env PUBLIC_BOOKING_MODE decides). */
export function selfServiceModule(pool: Q, availability: Record<string, any>, extraEnv: Record<string, unknown> = {}) {
  return moduleFromSource("lib/guest-self-service.ts", { "@/lib/ota-booking": moduleFromSource("lib/ota-booking.ts"), "@/lib/climate-fee": climateFee, "@/lib/channel-sync": { enqueueAvailability: async () => undefined }, "@/lib/db": poolDb(pool), "@/lib/env": env(extraEnv), "@/lib/folio": folio, "@/lib/folio-db": { ensureFolio: async () => undefined, recalcBooking: async () => undefined }, "@/lib/guest-changes": moduleFromSource("lib/guest-changes.ts"), "@/lib/pms-notifications": { pushNotification: async () => 1 }, "@/lib/public-rate": availability, "@/lib/security/tokens": tokens, "@/lib/guest-messages": { cancellationPayload: () => ({}), queueGuestMessage: async () => undefined }, "@/lib/tape-chart": tapeChart, "@/lib/booking-gate-core": gateFrom(null), "@/lib/balance-payment": { revokeOpenBalanceLinks: async () => [], revokeLinksForNewAmount: async () => ({ expire: [], inProgress: false, close: [] }) }, "@/lib/stripe-expire": { expireCheckoutSessions: async () => [], checkoutPageStates: async () => new Map() } });
}
/** POST /api/public/manage-booking/change (the guest's date change). */
export function changeRoute(pool: Q, self: Record<string, any>) {
  return moduleFromSource("app/api/public/manage-booking/change/route.ts", { "@/lib/booking-i18n": bookingI18n, "@/lib/db": poolDb(pool), "@/lib/guest-self-service": self });
}
/** lib/reception-quote.ts (POST /api/pms/reservations/quote → the reception's new-reservation form). */
export function receptionModule(pool: Q, availability: Record<string, any>, policy: Policy) {
  return moduleFromSource("lib/reception-quote.ts", { "@/lib/db": poolDb(pool), "@/lib/public-rate": availability, "@/lib/payment-policy-db": { getPaymentPolicy: async () => policy }, "@/lib/payment-policy": paymentPolicy, "@/lib/closed-periods-db": moduleFromSource("lib/closed-periods-db.ts"), "@/lib/climate-fee": climateFee });
}

export const DEFAULT_CHARGES = `($1,'Cleaning','fee',2500,'per_booking',1,1),($1,'Climate resilience fee','climate_resilience',150,'per_room_night',1,1)`;
export async function setup(rooms: number, charges = DEFAULT_CHARGES) {
  const database = new PGlite();
  await database.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const pool = adapter(database);
  for (let i = 1; i <= rooms; i++) await database.query(`INSERT INTO rooms(id,owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,$2,$3,'double',2,1,10000,'available')`, [i, o, `10${i}`]);
  await database.query(`INSERT INTO rate_plans(owner_id,plan_key,name,adjustment_percent,payment_policy) VALUES($1,'flexible','Flexible',0,'flexible')`, [o]);
  if (charges) await database.query(`INSERT INTO mandatory_charges(owner_id,name,category,amount_cents,calculation_mode,active,created_at) VALUES${charges}`, [o]);
  return { database, pool };
}
export const checkoutBody = (x: Record<string, unknown>) => ({ checkIn: "2027-07-10", checkOut: "2027-07-11", adults: 2, children: 0, rooms: 1, roomType: "double", roomIds: [1], ratePlanKey: "flexible", selectedExtraIds: [], language: "el", guestFirstName: "Anna", guestLastName: "G", guestEmail: "anna@example.com", guestPhone: "+300000000", country: "GR", specialRequests: "", accessAcknowledged: true, policyAccepted: true, ...x });
export const postJson = (route: Record<string, any>, url: string, body: unknown) => route.POST(new Request(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })) as Promise<Response>;
export const bookingRow = async (pool: Q, self: Record<string, any>, id: unknown) => (await pool.query(`SELECT ${self.BOOKING_COLUMNS} FROM bookings b LEFT JOIN rooms r ON r.id=b.room_id AND r.owner_id=b.owner_id WHERE b.id=$1`, [id])).rows[0];
export async function manageToken(pool: Q, bookingId: unknown) {
  const token = tokens.newOpaqueToken();
  await pool.query(`INSERT INTO booking_manage_tokens(owner_id,booking_id,token_hash,status,expires_at,created_by,created_at) VALUES($1,$2,$3,'active',$4,'test',1)`, [o, bookingId, tokens.hashToken(token), Date.now() + 3_600_000]);
  return token;
}
export const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
