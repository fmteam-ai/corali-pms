import type { PoolClient } from "pg";
import type Stripe from "stripe";
import { sessionDepositShares } from "@/lib/booking-fulfillment";
import { recordPayment } from "@/lib/pms-card-charge";
import { pushNotification } from "@/lib/pms-notifications";
import { BOOKING_HOLD_STATUSES, HOLD_FROM_AUTHORIZATION, PAYMENT_MISSING_NOTICE, STRIPE_LOOKUP_MAX_PAGES, STRIPE_LOOKUP_SKEW_S, clearAuthorizationRef, closeUnknownAttempt, closeVerdict, disputeHold, intentMoneyProblem, intentStillPayable, isIntentReference, isOperationReference, missingIntent, sameStaySql, stripeReadForbidden, stripeReadMissing, unknownCardCharges } from "../scripts/payment-progress-core.mjs";

// Staff resolve a money hold: a Stripe payment row whose result is `unknown` (scripts/payment-progress-core
// UNKNOWN_CHARGE_NOTICE: an operation the card may or may not have paid, or a PaymentIntent found refunded / disputed).
// Nothing else resolves one silently: «Keep the booking» only removes the deadline.
//  - «Η χρέωση έγινε — καταχώρηση» for a row that is a PaymentIntent (`pi_…`: a capture, a balance-link payment, a
//    deposit, a held charge): that PaymentIntent is retrieved (latest charge expanded) — no id to type — and recorded
//    by the same money rules (fully refunded / disputed → refused; partly refunded → the net kept, after confirming).
//  - «Η χρέωση έγινε — καταχώρηση» for an operation: staff give the Stripe payment id (pi_…, or pick one the lookup found). The server
//    retrieves it from Stripe (with its latest charge) and records it only when it succeeded, in EUR, for the booking's
//    Stripe customer and the charge's amount, was made after the charge was started (less the clock skew), was not made
//    for another operation, is not disputed or fully refunded, and is not recorded already; idempotent on the payment id
//    (a double click posts one line). Partly refunded: the net kept (amount received − refunded) is recorded, after staff
//    confirm the amounts (`CONFIRM_PARTIAL_REFUND:<kept>,<refunded>`). An automatic charge (`autoop_…`) then has a
//    `succeeded` attempt, as when the run records it.
//  - «Δεν έγινε χρέωση»: allowed after a fresh lookup at Stripe finds no matching charge, or only fully refunded ones
//    (Stripe's refund is the proof); when Stripe cannot tell (not reachable, no Stripe customer, too many payments to
//    read) or the only match is disputed or in another currency, only with a typed confirmation. The charge and its
//    attempt become `reviewed`, as when the run finds it never made.
// A money hold is per stay (payment-progress-core sameStaySql): a multi-room booking's hold (the deposit row sits on the
// first reservation) is shown and resolved from any of its reservations; the row's own reservation is the one written.
// A multi-room deposit recorded with «Η χρέωση έγινε» is split per room as online fulfilment splits a paid deposit
// (lib/booking-fulfillment sessionDepositShares): one folio line per room, `<pi>#<n>`, idempotent.
// Each call is audited with the staff member (app/api/pms/reservations/[id]/stripe, audited()) and leaves a notice.

type Q = Pick<PoolClient, "query">;
type Tx = <T>(fn: (c: Q) => Promise<T>) => Promise<T>;
export type UnknownChargeIntents = Pick<Stripe["paymentIntents"], "retrieve" | "list">;
type Charge = { refunded?: boolean; amount_refunded?: number; disputed?: boolean };
type Intent = { id: string; status: string; amount?: number | null; amount_received?: number | null; currency?: string; customer?: string | { id: string } | null; metadata?: Record<string, string> | null; created?: number; latest_charge?: string | Charge | null };
/** Why Stripe could not tell: `unreachable` (not configured / not answering), `no_customer` (the booking has no saved Stripe customer), `too_many` (more than STRIPE_LOOKUP_MAX_PAGES pages). */
export type LookupGap = "unreachable" | "no_customer" | "too_many";
type Op = { id: number; bookingId: number; status: string; reference: string; amountCents: number; createdAt: number; customer: string | null; bookingReference: string };

/** Typed by staff to confirm «Δεν έγινε χρέωση» when Stripe cannot be asked (either language; accents and case ignored). */
export const NO_CHARGE_CONFIRMATIONS = ["ΔΕΝ ΕΓΙΝΕ", "NO CHARGE"];
const typedForm = (x: string) => String(x ?? "").normalize("NFD").replace(/\p{M}/gu, "").replace(/\s+/g, " ").trim().toUpperCase();
export const noChargeConfirmed = (typed: string | undefined) => NO_CHARGE_CONFIRMATIONS.map(typedForm).includes(typedForm(typed ?? ""));
const euro = (c: number) => `€${(c / 100).toFixed(2)}`;
const customerOf = (i: Intent) => (typeof i.customer === "string" ? i.customer : (i.customer?.id ?? null));
const amountOf = (i: Intent) => Number(i.amount_received ?? 0);

/** «Keep the booking»: no automatic cancellation; any `unknown` card charge stays for staff to resolve (never reviewed here). */
export async function keepBooking(c: Q, ownerId: string, id: number) {
  const r = await c.query(`UPDATE bookings SET balance_deadline_at=NULL,version=version+1 WHERE owner_id=$1 AND id=$2 AND balance_deadline_at IS NOT NULL`, [ownerId, id]);
  return r.rowCount ?? 0;
}

/** The booking's unresolved `unknown` card charges for the PMS panel. */
export async function unknownChargesView(c: Q, ownerId: string, bookingId: number) {
  return (await unknownCardCharges(c, ownerId, bookingId)).map((x) => ({ id: x.id, amountCents: x.amountCents, createdAt: x.createdAt, automatic: x.reference.startsWith("autoop_"), paymentIntent: isIntentReference(x.reference) ? x.reference : null }));
}

/** The booking's active dispute hold for the PMS panel (scripts/payment-progress-core disputeHold), or null. */
export async function disputeHoldView(c: Q, ownerId: string, bookingId: number) {
  const d = await disputeHold(c, ownerId, bookingId);
  return d ? { id: d.id, amountCents: d.amountCents, createdAt: d.createdAt, kind: d.kind } : null;
}

/**
 * «Άρση»: staff lift the booking's hold — a dispute hold (the dispute was settled, or they take the payment another way)
 * or a close hold (closeCheck of a capture Stripe no longer finds: the previous Stripe account was checked): automatic
 * collection, payment links and payment requests go on. Audited by the route; a notice names the staff member.
 */
export async function releaseDisputeHold(c: Q, ownerId: string, bookingId: number, actor: string) {
  const b = (await c.query(`SELECT reference FROM bookings WHERE owner_id=$1 AND id=$2 FOR UPDATE`, [ownerId, bookingId])).rows[0];
  if (!b) throw Error("NOT_FOUND");
  // (the notice names the newest hold's kind: a dispute, or a closed check of a capture Stripe no longer finds)
  const kind = (await disputeHold(c, ownerId, bookingId))?.kind;
  // (a dispute hold is per stay, like every money hold: lifted for all the reservations of a multi-room booking)
  const r = await c.query(`UPDATE balance_collection_attempts SET status='reviewed' WHERE owner_id=$1 AND booking_id IN ${sameStaySql("$1", "$2")} AND status=ANY($3::text[]) RETURNING id`, [ownerId, bookingId, BOOKING_HOLD_STATUSES]);
  if (!r.rowCount) throw Error("NO_DISPUTE_HOLD");
  const what = kind === "close_hold" ? { el: "Άρση παύσης είσπραξης (κλείσιμο ελέγχου)", en: "Collection pause (closed check) lifted" } : { el: "Άρση αμφισβήτησης πληρωμής", en: "Payment dispute hold lifted" };
  await pushNotification(c, ownerId, { kind: "payment", titleEl: `${what.el} · ${b.reference} · χρήστης #${actor} — η αυτόματη είσπραξη και οι σύνδεσμοι πληρωμής συνεχίζουν`, titleEn: `${what.en} · ${b.reference} · user #${actor} — automatic collection and payment links resume`, link: `/pms/reservations/${bookingId}` });
  return { released: r.rowCount ?? 0 };
}

async function loadOp(c: Q, ownerId: string, bookingId: number, opId: number, lock: boolean): Promise<Op & { providerReference: string }> {
  if (lock) await c.query(`SELECT id FROM bookings WHERE owner_id=$1 AND id IN ${sameStaySql("$1", "$2")} ORDER BY id FOR UPDATE`, [ownerId, bookingId]);
  const r = (await c.query(`SELECT t.id,t.booking_id,t.status,t.provider_reference,t.amount_cents,t.created_at,b.payment_customer_ref,b.reference FROM payment_transactions t JOIN bookings b ON b.owner_id=t.owner_id AND b.id=t.booking_id
      WHERE t.owner_id=$1 AND t.booking_id IN ${sameStaySql("$1", "$2")} AND t.id=$3 AND t.provider='stripe' AND t.kind='payment'${lock ? " FOR UPDATE OF t" : ""}`, [ownerId, bookingId, opId])).rows[0];
  if (!r) throw Error("NOT_FOUND");
  const ref = String(r.provider_reference ?? "");
  return { id: Number(r.id), bookingId: Number(r.booking_id), status: String(r.status), reference: ref, providerReference: ref, amountCents: Number(r.amount_cents), createdAt: Number(r.created_at), customer: r.payment_customer_ref ? String(r.payment_customer_ref) : null, bookingReference: String(r.reference) };
}

/**
 * Whether a money hold was made from a card hold whose capture may have gone through: its capture was sent
 * (payment_transactions.capture_sent_at), or its `unknown` attempt is marked HOLD_FROM_AUTHORIZATION
 * (payment-progress-core holdTail). A card hold the PMS never sent a capture for (AUTHORIZATION_UNCAPTURED) is not.
 * Such a hold Stripe no longer finds is closed only with «Κλείσιμο ελέγχου» (second acknowledgement, close hold).
 */
export async function holdFromCardHold(c: Q, ownerId: string, op: { id: number; bookingId: number; reference: string }) {
  return Boolean((await c.query(`SELECT 1 FROM payment_transactions t WHERE t.id=$1 AND t.capture_sent_at IS NOT NULL
      UNION ALL SELECT 1 FROM balance_collection_attempts a WHERE a.owner_id=$2 AND a.booking_id=$3 AND a.provider_reference=$4 AND a.status='unknown' AND a.error=$5 LIMIT 1`, [op.id, ownerId, op.bookingId, op.reference, HOLD_FROM_AUTHORIZATION])).rowCount);
}

/**
 * A capture that may have gone through (holdFromCardHold) closed without Stripe's word on it: the stay's deadline is
 * removed (no automatic cancellation) and its automatic collection paused (`close_hold` attempt) until staff lift it
 * («Άρση», releaseDisputeHold). Called with the stay locked.
 */
async function pauseStayCollection(c: Q, ownerId: string, bookingId: number, amountCents: number, ref: string, now: number) {
  await c.query(`UPDATE bookings SET balance_deadline_at=NULL,version=version+1 WHERE owner_id=$1 AND id IN ${sameStaySql("$1", "$2")} AND balance_deadline_at IS NOT NULL`, [ownerId, bookingId]);
  await c.query(`INSERT INTO balance_collection_attempts(owner_id,booking_id,amount_cents,status,provider_reference,created_at) VALUES($1,$2,$3,'close_hold',$4,$5)`, [ownerId, bookingId, amountCents, ref, now]);
}

/**
 * The customer's PaymentIntents since the charge (from STRIPE_LOOKUP_SKEW_S before it, latest charge expanded): every
 * page, or the pages up to the one holding this operation's own PaymentIntent (metadata.pms_operation) — then no more
 * are needed. `{ gap }` when Stripe cannot tell.
 */
async function customerIntents(intents: UnknownChargeIntents | null, customer: string | null, createdAt: number, operation: string): Promise<{ listed: Intent[] } | { gap: LookupGap; forbidden?: true }> {
  if (!intents) return { gap: "unreachable" };
  if (!customer) return { gap: "no_customer" };
  const all: Intent[] = [];
  let startingAfter: string | undefined;
  for (let pageNo = 0; pageNo < STRIPE_LOOKUP_MAX_PAGES; pageNo++) {
    let denied = false;
    const page = await intents.list({ customer, created: { gte: Math.floor(createdAt / 1000) - STRIPE_LOOKUP_SKEW_S }, limit: 100, expand: ["data.latest_charge"], ...(startingAfter ? { starting_after: startingAfter } : {}) }).catch((e: unknown) => { denied = stripeReadForbidden(e); return null; });
    // (the key may not read payments: said apart — not an answer about the payment)
    if (denied) return { gap: "unreachable", forbidden: true };
    if (!page || !Array.isArray(page.data)) return { gap: "unreachable" };
    all.push(...(page.data as Intent[]));
    if (!page.has_more || (page.data as Intent[]).some((i) => i.metadata?.pms_operation === operation)) return { listed: all };
    startingAfter = all.at(-1)?.id;
    if (!startingAfter) return { gap: "unreachable" };
  }
  return { gap: "too_many" };
}

/** PaymentIntent ids already on the ledger (a payment transaction or a folio payment line). */
async function recordedIntents(c: Q, ownerId: string, ids: string[]) {
  if (!ids.length) return new Set<string>();
  const r = await c.query(`SELECT provider_reference AS id FROM payment_transactions WHERE owner_id=$1 AND provider='stripe' AND provider_reference=ANY($2::text[]) AND status IN ('succeeded','processing')
      UNION SELECT split_part(receipt_reference,'#',1) AS id FROM folio_entries WHERE owner_id=$1 AND entry_type='payment' AND split_part(receipt_reference,'#',1)=ANY($2::text[])`, [ownerId, ids]);
  return new Set(r.rows.map((x) => String(x.id)));
}

/**
 * Fresh lookup for one `unknown` charge: the customer's PaymentIntents that may be it — made for this operation
 * (metadata.pms_operation) and charged or on their way (with `opts.payable`: or still payable by the guest —
 * payment-progress-core intentStillPayable), or any succeeded one of the same amount not on the ledger yet and
 * not made for another operation (e.g. a sibling room's charge). Each carries its `problem` (intentMoneyProblem reason,
 * with `keptCents` on a partial refund) and `live`: the hotel may hold its money (no problem, or partly refunded) — a
 * disputed, fully refunded or other-currency match is not live.
 * `{ candidates }` (with `missing: true` when the row's own PaymentIntent is not at Stripe for this key; `stillPayable: true`,
 * no candidates, when it awaits the guest and may still be paid — intentStillPayable), or
 * `{ unreachable: true, reason }` when Stripe cannot tell (LookupGap; `forbidden: true` when the key may not read it).
 */
export async function lookupUnknownCharge(tx: Tx, intents: UnknownChargeIntents | null, o: { ownerId: string; bookingId: number; opId: number }, opts: { payable?: boolean; now?: number } = {}) {
  const op = await tx((c) => loadOp(c, o.ownerId, o.bookingId, o.opId, false));
  if (op.status !== "unknown") throw Error("NOT_UNKNOWN");
  const live = ["succeeded", "processing", "requires_capture"];
  let candidates: Intent[];
  let missing = false;
  if (isIntentReference(op.reference)) {
    // a row that is a PaymentIntent: that one, retrieved (charged or on its way; canceled / failed = no charge)
    if (!intents) return { unreachable: true as const, reason: "unreachable" as LookupGap, candidates: [] };
    let intent: Intent | null;
    try {
      intent = (await intents.retrieve(op.reference, { expand: ["latest_charge"] })) as unknown as Intent;
    } catch (e) {
      if (stripeReadForbidden(e)) return { unreachable: true as const, reason: "unreachable" as LookupGap, forbidden: true as const, candidates: [] };
      if ((e as { code?: string })?.code !== "resource_missing") return { unreachable: true as const, reason: "unreachable" as LookupGap, candidates: [] };
      intent = null;
      missing = true;
    }
    if (intent && intent.status === "succeeded" && !(intent.latest_charge && typeof intent.latest_charge === "object")) return { unreachable: true as const, reason: "unreachable" as LookupGap, candidates: [] };
    // awaiting the guest and still payable (payment-progress-core intentStillPayable): not over — «Δεν έγινε» refuses it
    if (intent && intentStillPayable(intent, opts.now ?? Date.now())) return { unreachable: false as const, stillPayable: true as const, candidates: [] };
    candidates = intent && live.includes(intent.status) ? [intent] : [];
  } else {
    // only our operations can be matched by metadata; any other reference cannot be told at Stripe
    if (!isOperationReference(op.reference)) return { unreachable: true as const, reason: "unreachable" as LookupGap, candidates: [] };
    const found = await customerIntents(intents, op.customer, op.createdAt, op.reference);
    if ("gap" in found) return { unreachable: true as const, reason: found.gap, ...("forbidden" in found && found.forbidden ? { forbidden: true as const } : {}), candidates: [] };
    const recorded = await tx((c) => recordedIntents(c, o.ownerId, found.listed.map((i) => i.id)));
    const own = (i: Intent) => i.metadata?.pms_operation === op.reference;
    const otherOp = (i: Intent) => Boolean(i.metadata?.pms_operation) && !own(i);
    // (`payable`, for «Κλείσιμο ελέγχου»: the operation's own PaymentIntents the guest may still pay count too — not live)
    const payable = (i: Intent) => opts.payable === true && intentStillPayable(i, opts.now ?? Date.now());
    candidates = found.listed.filter((i) => (own(i) && (live.includes(i.status) || payable(i))) || (!otherOp(i) && i.status === "succeeded" && amountOf(i) === op.amountCents && !recorded.has(i.id)));
  }
  return { unreachable: false as const, ...(missing ? { missing: true as const } : {}), candidates: candidates.map((i) => {
    const p = intentMoneyProblem(i);
    return { id: i.id, status: i.status, amountCents: amountOf(i) || Number(i.amount ?? 0), created: Number(i.created ?? 0), problem: p?.reason ?? null, live: live.includes(i.status) && (!p || p.reason === "partial_refund"), ...(p?.reason === "partial_refund" ? { keptCents: p.keptCents } : {}) };
  }) };
}

/**
 * «Η χρέωση έγινε — καταχώρηση»: the PaymentIntent is retrieved from Stripe (latest charge expanded) and recorded on the
 * ledger (folio payment line, total and balance recomputed, overpayment flagged — as the run records a charge it finds)
 * only when it succeeded, in EUR, belongs to the booking's Stripe customer, has the charge's amount, was created after
 * the operation (less STRIPE_LOOKUP_SKEW_S: `PI_TOO_OLD`), was not made for another operation, is not disputed
 * (`PI_DISPUTED`: recorded by hand once the dispute ends) or fully refunded (`PI_REFUNDED`) and is not recorded already.
 * Partly refunded: the amount kept is recorded (folio line and transaction = kept, reference = the PaymentIntent) once
 * staff confirm it (`confirmPartial` = the `<kept>,<refunded>` they were shown; else, or when the figures changed meanwhile,
 * `CONFIRM_PARTIAL_REFUND:<kept>,<refunded>` for the prompt).
 * The `unknown` operation becomes that PaymentIntent's row
 * (`succeeded`), its attempt `reviewed`; an automatic charge gets a `succeeded` attempt as when the run records it.
 * Idempotent on the PaymentIntent id: a repeat returns `already`. Not at Stripe → `PI_NOT_FOUND`; the key may not read
 * it (401 / 403) → `STRIPE_PERMISSION`; no answer → `STRIPE_UNREACHABLE`.
 */
export async function confirmUnknownCharged(tx: Tx, intents: UnknownChargeIntents, o: { ownerId: string; actor: string; bookingId: number; opId: number; paymentIntentId?: string; confirmPartial?: string }) {
  const first = await tx((c) => loadOp(c, o.ownerId, o.bookingId, o.opId, false));
  // a row that is a PaymentIntent is resolved with that PaymentIntent (nothing typed); an operation with the id staff give
  const ownIntent = isIntentReference(first.reference);
  const pi = ownIntent ? first.reference : String(o.paymentIntentId ?? "").trim();
  if (!/^pi_[A-Za-z0-9_]{1,200}$/.test(pi)) throw Error("INVALID_PAYMENT_ID");
  if (first.status === "succeeded" && first.providerReference === pi) return { already: true, reference: pi };
  if (first.status !== "unknown") throw Error("NOT_UNKNOWN");
  let intent: Intent;
  try {
    intent = (await intents.retrieve(pi, { expand: ["latest_charge"] })) as unknown as Intent;
  } catch (e) {
    throw Error((e as { code?: string })?.code === "resource_missing" ? "PI_NOT_FOUND" : stripeReadForbidden(e) ? "STRIPE_PERMISSION" : "STRIPE_UNREACHABLE");
  }
  if (!intent || intent.id !== pi) throw Error("PI_NOT_FOUND");
  if (intent.status !== "succeeded") throw Error("PI_NOT_SUCCEEDED");
  // (the row's own PaymentIntent needs no matching: it is the payment the row was made for)
  if (!ownIntent && (!first.customer || customerOf(intent) !== first.customer)) throw Error("PI_CUSTOMER_MISMATCH");
  if (String(intent.currency ?? "").toLowerCase() !== "eur") throw Error("PI_CURRENCY_MISMATCH");
  if (!ownIntent && amountOf(intent) !== first.amountCents) throw Error("PI_AMOUNT_MISMATCH");
  if (!ownIntent && intent.metadata?.pms_operation && intent.metadata.pms_operation !== first.reference) throw Error("PI_OTHER_OPERATION");
  if (!ownIntent && !(Number(intent.created) >= Math.floor(first.createdAt / 1000) - STRIPE_LOOKUP_SKEW_S)) throw Error("PI_TOO_OLD");
  // only the money still with the hotel is recorded: a dispute or a full refund never; a partial refund its net kept
  if (!intent.latest_charge || typeof intent.latest_charge !== "object") throw Error("STRIPE_UNREACHABLE");
  const problem = intentMoneyProblem(intent);
  // an open dispute (a won one is recordable; a lost one is a full refund)
  if (problem?.reason === "disputed") throw Error("PI_DISPUTED");
  if (problem?.reason === "refunded") throw Error("PI_REFUNDED");
  if (problem?.reason === "currency") throw Error("PI_CURRENCY_MISMATCH");
  const partial = problem?.reason === "partial_refund" ? { kept: problem.keptCents, refunded: problem.refundedCents } : null;
  // staff confirm the figures they were shown: refunded more meanwhile → asked again with the new ones
  if (partial && o.confirmPartial !== `${partial.kept},${partial.refunded}`) throw Error(`CONFIRM_PARTIAL_REFUND:${partial.kept},${partial.refunded}`);
  return tx(async (c) => {
    const op = await loadOp(c, o.ownerId, o.bookingId, o.opId, true);
    if (op.status === "succeeded" && op.providerReference === pi) return { already: true, reference: pi };
    if (op.status !== "unknown") throw Error("NOT_UNKNOWN");
    const taken = await c.query(`SELECT 1 FROM payment_transactions WHERE provider='stripe' AND provider_reference=$1 AND id<>$2`, [pi, op.id]);
    if (taken.rowCount || (await recordedIntents(c, o.ownerId, [pi])).size) throw Error("PI_ALREADY_RECORDED");
    const amount = partial ? partial.kept : amountOf(intent);
    await c.query(`UPDATE payment_transactions SET provider_reference=$1,status='succeeded',amount_cents=$2 WHERE id=$3 AND status='unknown'`, [pi, amount, op.id]);
    const automatic = op.reference.startsWith("autoop_") || intent.metadata?.kind === "balance_auto";
    // a multi-room booking's deposit (made by its checkout session): split per room as online fulfilment does
    const shares = intent.metadata?.booking_session_id ? await sessionDepositShares(c, o.ownerId, op.bookingId, amount) : null;
    const description = shares ? "Stripe online (επιβεβαίωση) / Stripe online (confirmed)" : automatic ? "Αυτόματη χρέωση υπολοίπου / Automatic balance charge" : op.reference.startsWith("pmsop_") || intent.metadata?.kind === "pms_charge" ? "Stripe card charge (PMS)" : "Πληρωμή Stripe (επιβεβαίωση) / Stripe payment (confirmed)";
    if (shares) {
      for (const share of shares) if (share.cents > 0) await recordPayment(c, o.ownerId, share.bookingId, `${pi}#${share.index + 1}`, share.cents, description, o.actor);
    } else await recordPayment(c, o.ownerId, op.bookingId, pi, amount, description, o.actor);
    await closeUnknownAttempt(c, o.ownerId, op.bookingId, op.reference);
    // an automatic charge: a `succeeded` attempt, as scripts/balance-collection-db recordAutoCharge writes when the run finds it
    if (automatic) {
      const done = await c.query(`SELECT 1 FROM balance_collection_attempts WHERE owner_id=$1 AND booking_id=$2 AND provider_reference=$3 AND status='succeeded' LIMIT 1`, [o.ownerId, op.bookingId, pi]);
      if (!done.rowCount) await c.query(`INSERT INTO balance_collection_attempts(owner_id,booking_id,amount_cents,status,provider_reference,created_at) VALUES($1,$2,$3,'succeeded',$4,$5)`, [o.ownerId, op.bookingId, amount, pi, Date.now()]);
    }
    const part = partial ? { el: ` · το ποσό που κρατήθηκε (έγινε επιστροφή ${euro(partial.refunded)})`, en: ` · the amount kept (refunded ${euro(partial.refunded)})` } : { el: "", en: "" };
    const rooms = shares ? { el: ` · ανά δωμάτιο (${shares.length})`, en: ` · per room (${shares.length})` } : { el: "", en: "" };
    await pushNotification(c, o.ownerId, { kind: "payment", titleEl: `Καταχωρήθηκε η χρέωση κάρτας ${euro(amount)}${part.el}${rooms.el} · ${op.bookingReference} (${pi}) · επιβεβαίωση από χρήστη #${o.actor}`, titleEn: `Card charge ${euro(amount)}${part.en}${rooms.en} · ${op.bookingReference} (${pi}) recorded · confirmed by user #${o.actor}`, link: `/pms/reservations/${op.bookingId}` });
    return { already: false, reference: pi };
  });
}

/**
 * «Δεν έγινε χρέωση»: a fresh lookup at Stripe must find no matching PaymentIntent (lookupUnknownCharge), else
 * `UNKNOWN_CHARGE_FOUND:<pi>` (a partly refunded match counts: the hotel kept money); only fully refunded matches →
 * allowed (Stripe's refund is the proof, said in the notice); a money hold made from a card hold whose capture may have
 * gone through (holdFromCardHold) whose PaymentIntent Stripe does not find → `USE_CLOSE_CHECK`, or that Stripe (configured)
 * does not answer about → `STRIPE_UNREACHABLE`: never closed here, only with «Κλείσιμο ελέγχου» (with no Stripe key at all
 * the typed close below also pauses the stay: deadline removed, `close_hold`, as closeCheck); the key may not read payments
 * → `STRIPE_PERMISSION` (any row); its PaymentIntent still payable by the guest → `CLOSE_CHECK_OPEN`; when Stripe
 * cannot tell, or a match is disputed or in another currency, staff must type a NO_CHARGE_CONFIRMATIONS text (`CONFIRM_NO_CHARGE:<unreachable|no_customer|
 * too_many|missing|currency|disputed>` otherwise, for the prompt; `missing`: a row not made from a card hold whose PaymentIntent
 * Stripe does not find with the current key — PAYMENT_MISSING_NOTICE, the money may be under another Stripe account). The charge and its attempt become `reviewed`: automatic
 * collection and cancellation of the booking go on — except after a disputed match: a `dispute_hold` attempt keeps
 * automatic charging of the booking's card off (balance-collection-core attemptAllowed) until staff act (charge from the
 * PMS, or take the payment another way).
 */
export async function confirmUnknownNotCharged(tx: Tx, intents: UnknownChargeIntents | null, o: { ownerId: string; actor: string; bookingId: number; opId: number; confirmText?: string }) {
  const lookup = await lookupUnknownCharge(tx, intents, o);
  // the key may not read payments: nothing is known — the key fixed first, never a typed close
  if ("forbidden" in lookup && lookup.forbidden) throw Error("STRIPE_PERMISSION");
  // the guest may still pay it: not over
  if ("stillPayable" in lookup && lookup.stillPayable) throw Error("CLOSE_CHECK_OPEN");
  // a card hold whose capture may have gone through: its PaymentIntent not at Stripe for this key → never «no charge»,
  // «Κλείσιμο ελέγχου» (second acknowledgement, collection paused) is its path; Stripe not answering → asked again later
  // (or «Κλείσιμο ελέγχου»); no Stripe key at all → the typed close also pauses the stay's collection, as closeCheck does
  let pause = false;
  if (("missing" in lookup && lookup.missing) || lookup.unreachable) {
    if (await tx(async (c) => holdFromCardHold(c, o.ownerId, await loadOp(c, o.ownerId, o.bookingId, o.opId, false)))) {
      if (!lookup.unreachable) throw Error("USE_CLOSE_CHECK");
      if (intents) throw Error("STRIPE_UNREACHABLE");
      pause = true;
    }
  }
  const live = lookup.candidates.find((x) => x.live);
  if (live) throw Error(`UNKNOWN_CHARGE_FOUND:${live.id}`);
  const problems = new Set(lookup.candidates.map((x) => x.problem));
  // (its PaymentIntent not at Stripe for this key — not a card hold: the key / account may have changed, the money may be
  // under the other account — never proof of «no charge»: typed, PAYMENT_MISSING_NOTICE in the prompt and the notice)
  const missing = "missing" in lookup && lookup.missing === true;
  const typed = lookup.unreachable ? lookup.reason : missing ? "missing" : problems.has("currency") ? "currency" : problems.has("disputed") ? "disputed" : null;
  if (typed && !noChargeConfirmed(o.confirmText)) throw Error(`CONFIRM_NO_CHARGE:${typed}`);
  // (left: only fully refunded matches — no typing, the notice says so)
  const why = typed ?? (lookup.candidates.length ? "refunded" : null);
  return tx(async (c) => {
    const op = await loadOp(c, o.ownerId, o.bookingId, o.opId, true);
    if (op.status !== "unknown") throw Error("NOT_UNKNOWN");
    await c.query(`UPDATE payment_transactions SET status='reviewed' WHERE id=$1 AND status='unknown'`, [op.id]);
    await closeUnknownAttempt(c, o.ownerId, op.bookingId, op.reference);
    // the guest disputes a charge on this card: never charged again automatically (staff decide)
    if (why === "disputed") await c.query(`INSERT INTO balance_collection_attempts(owner_id,booking_id,amount_cents,status,provider_reference,created_at) VALUES($1,$2,$3,'dispute_hold',$4,$5)`, [o.ownerId, op.bookingId, op.amountCents, op.reference, Date.now()]);
    if (pause) await pauseStayCollection(c, o.ownerId, op.bookingId, op.amountCents, op.reference, Date.now());
    const how = {
      unreachable: { el: "χωρίς έλεγχο Stripe (δεν απάντησε)", en: "without a Stripe check (unreachable)" },
      no_customer: { el: "χωρίς έλεγχο Stripe (η κράτηση δεν έχει πελάτη Stripe)", en: "without a Stripe check (no Stripe customer on the booking)" },
      too_many: { el: "Ο έλεγχος στο Stripe δεν ολοκληρώθηκε (πολλές πληρωμές)", en: "The Stripe check did not finish (too many payments)" },
      missing: { el: `Το Stripe δεν βρίσκει την πληρωμή με το τρέχον κλειδί (επιβεβαίωση με πληκτρολόγηση) · ${PAYMENT_MISSING_NOTICE.el}`, en: `Stripe does not find the payment with the current key (typed confirmation) · ${PAYMENT_MISSING_NOTICE.en}` },
      currency: { el: "στο Stripe χρέωση σε άλλο νόμισμα — επιβεβαίωση με πληκτρολόγηση", en: "Stripe shows a charge in another currency — typed confirmation" },
      disputed: { el: "στο Stripe χρέωση σε αμφισβήτηση — επιβεβαίωση με πληκτρολόγηση · η αυτόματη χρέωση της κάρτας σταματά για την κράτηση", en: "Stripe shows a disputed charge — typed confirmation · automatic charging of the card stops for this booking" },
      refunded: { el: "στο Stripe μόνο χρέωση με πλήρη επιστροφή χρημάτων", en: "Stripe shows only a fully refunded charge" },
      none: { el: "έλεγχος Stripe: καμία χρέωση", en: "Stripe check: no charge" },
    }[why ?? "none"];
    const paused = pause ? { el: " · η είσπραξη της εγγύησης μπορεί να έγινε — η αυτόματη είσπραξη σταμάτησε («Άρση» μετά τον έλεγχο)", en: " · the card hold capture may have gone through — automatic collection stopped («Lift» after checking)" } : { el: "", en: "" };
    await pushNotification(c, o.ownerId, { kind: "payment", titleEl: `«Δεν έγινε χρέωση»: ${euro(op.amountCents)} · ${op.bookingReference} · χρήστης #${o.actor} · ${how.el}${paused.el}`.slice(0, 300), titleEn: `«No charge»: ${euro(op.amountCents)} · ${op.bookingReference} · user #${o.actor} · ${how.en}${paused.en}`.slice(0, 300), link: `/pms/reservations/${op.bookingId}` });
    return { checkedAtStripe: !lookup.unreachable, ...(why ? { reason: why } : {}), ...(pause ? { paused: true } : {}) };
  });
}

/** Typed by staff for «Κλείσιμο ελέγχου» (either language; accents and case ignored). */
export const CLOSE_CHECK_CONFIRMATIONS = ["ΚΛΕΙΣΙΜΟ", "CLOSE"];
export const closeCheckConfirmed = (typed: string | undefined) => CLOSE_CHECK_CONFIRMATIONS.map(typedForm).includes(typedForm(typed ?? ""));

/**
 * «Κλείσιμο ελέγχου»: the staff exit of a blocking item that no other path can end — a money hold (`opId`: an `unknown`
 * row) or the reservation's open card hold (no `opId`: its `authorized` / `capturing` row, or the reference alone). Nothing
 * is posted: the row becomes `reviewed`, its collection attempt closed, the hold no longer offered (stay-wide), a notice
 * names the staff member (and the route audits the call). Allowed only with the typed confirmation
 * (CLOSE_CHECK_CONFIRMATIONS, else `CONFIRM_CLOSE_CHECK`) and only after a fresh Stripe read that is definitive:
 *  - a PaymentIntent (`pi_…`): not there for this key (404 `resource_missing` only: payment-progress-core closeVerdict
 *    `missing`) or over without money (canceled, fully refunded / dispute lost, never paid and past INTENT_OPEN_MS:
 *    `terminal`). Money kept (succeeded, not refunded) → `CLOSE_CHECK_MONEY:<pi>` (record it: «Η χρέωση έγινε» /
 *    «Είσπραξη»); still open (held on the card, processing, an open dispute, still payable by the guest) →
 *    `CLOSE_CHECK_OPEN`; the key may not read it (401 / 403) → `STRIPE_PERMISSION`; no answer → `STRIPE_UNREACHABLE`;
 *  - one of our operations (`pmsop_` / `autoop_`): a complete lookup (lookupUnknownCharge) with no match whose money the
 *    hotel holds (`CLOSE_CHECK_MONEY:<pi>` otherwise), none disputed or in another currency, and none of its own
 *    PaymentIntents still payable (`CLOSE_CHECK_OPEN`); the key may not list payments (401 / 403) → `STRIPE_PERMISSION`;
 *  - any other reference cannot be read definitively (`CLOSE_CHECK_NOT_DEFINITIVE`: «Δεν έγινε χρέωση» is its path).
 * A `missing` capture — a `capturing` row, an `authorized` one restored after a capture whose answer was lost
 * (`capture_sent_at` kept), or a money hold made from a card hold (its capture sent, or its attempt marked
 * HOLD_FROM_AUTHORIZATION) — may have gone through under a previous Stripe account: it needs a second acknowledgement
 * (`confirmCapture`, else `CONFIRM_CLOSE_CAPTURE`), and once closed the stay's deadline is removed and its automatic
 * collection paused (`close_hold` attempt, lifted by staff with «Άρση»).
 * A hold the run settled meanwhile (its row no longer open, or its reference gone) answers `authorization_settled`.
 */
export async function closeCheck(tx: Tx, intents: UnknownChargeIntents | null, o: { ownerId: string; actor: string; bookingId: number; opId?: number; confirmText?: string; confirmCapture?: boolean; now?: number }) {
  if (!closeCheckConfirmed(o.confirmText)) throw Error("CONFIRM_CLOSE_CHECK");
  const now = o.now ?? Date.now();
  const target = await tx(async (c) => {
    if (o.opId) {
      const op = await loadOp(c, o.ownerId, o.bookingId, o.opId, false);
      if (op.status !== "unknown") throw Error("NOT_UNKNOWN");
      // made from a card hold whose capture may have gone through (holdFromCardHold)
      const capture = await holdFromCardHold(c, o.ownerId, op);
      return { ref: op.reference, op, bookingId: op.bookingId, bookingReference: op.bookingReference, amountCents: op.amountCents, capture, settled: null };
    }
    const b = (await c.query(`SELECT reference,stripe_authorization_ref,stripe_authorized_cents FROM bookings WHERE owner_id=$1 AND id=$2`, [o.ownerId, o.bookingId])).rows[0];
    if (!b) throw Error("NOT_FOUND");
    if (!b.stripe_authorization_ref) throw Error("NO_AUTHORIZATION");
    const ref = String(b.stripe_authorization_ref);
    const row = (await c.query(`SELECT status,amount_cents,capture_sent_at FROM payment_transactions WHERE provider='stripe' AND provider_reference=$1`, [ref])).rows[0];
    // a money hold is closed from its own row (opId)
    if (row?.status === "unknown") throw Error("PAYMENT_UNKNOWN");
    // any other row the hold has left for good only leaves a stale reference: cleared, nothing to close
    if (row && !["authorized", "capturing"].includes(String(row.status))) return { ref, op: null, bookingId: o.bookingId, bookingReference: String(b.reference), amountCents: 0, capture: false, settled: String(row.status) };
    // capture_sent_at on a row back at `authorized` (restored after a lost capture answer): that capture may still land at
    // Stripe, so closing still demands the second acknowledgement (CONFIRM_CLOSE_CAPTURE) — on purpose, the safe side
    return { ref, op: null, bookingId: o.bookingId, bookingReference: String(b.reference), amountCents: Number(row?.amount_cents ?? b.stripe_authorized_cents ?? 0), capture: row?.status === "capturing" || row?.capture_sent_at != null, settled: null };
  });
  if (target.settled !== null) {
    await tx((c) => clearAuthorizationRef(c, o.ownerId, target.ref));
    return { action: "authorization_settled" as const, status: target.settled };
  }
  if (!intents) throw Error("STRIPE_UNREACHABLE");
  let why: "missing" | "terminal";
  if (isIntentReference(target.ref)) {
    let intent: Intent | ReturnType<typeof missingIntent> | null;
    try {
      intent = (await intents.retrieve(target.ref, { expand: ["latest_charge"] })) as unknown as Intent;
    } catch (e) {
      // the key may not read it: not an answer about the payment
      if (stripeReadForbidden(e)) throw Error("STRIPE_PERMISSION");
      intent = stripeReadMissing(e) ? missingIntent(target.ref) : null;
    }
    const verdict = closeVerdict(intent, target.ref, now);
    if (verdict === "money") throw Error(`CLOSE_CHECK_MONEY:${target.ref}`);
    if (verdict === "open") throw Error("CLOSE_CHECK_OPEN");
    if (verdict === "wait") throw Error("STRIPE_UNREACHABLE");
    why = verdict;
  } else if (target.op && isOperationReference(target.ref)) {
    const lookup = await lookupUnknownCharge(tx, intents, { ownerId: o.ownerId, bookingId: o.bookingId, opId: target.op.id }, { payable: true, now });
    if (lookup.unreachable) throw Error("forbidden" in lookup && lookup.forbidden ? "STRIPE_PERMISSION" : lookup.reason === "unreachable" ? "STRIPE_UNREACHABLE" : "CLOSE_CHECK_NOT_DEFINITIVE");
    const live = lookup.candidates.find((x) => x.live);
    if (live) throw Error(`CLOSE_CHECK_MONEY:${live.id}`);
    if (lookup.candidates.some((x) => x.problem === "disputed" || x.problem === "currency" || intentStillPayable(x, now))) throw Error("CLOSE_CHECK_OPEN");
    why = "terminal";
  } else throw Error("CLOSE_CHECK_NOT_DEFINITIVE");
  // a capture Stripe no longer finds: it may have gone through under a previous Stripe account — said, and acknowledged
  const captureGone = why === "missing" && target.capture;
  if (captureGone && o.confirmCapture !== true) throw Error("CONFIRM_CLOSE_CAPTURE");
  return tx(async (c) => {
    await c.query(`SELECT id FROM bookings WHERE owner_id=$1 AND id IN ${sameStaySql("$1", "$2")} ORDER BY id FOR UPDATE`, [o.ownerId, o.bookingId]);
    if (target.op) {
      const u = await c.query(`UPDATE payment_transactions SET status='reviewed' WHERE id=$1 AND status='unknown' RETURNING id`, [target.op.id]);
      if (!u.rowCount) throw Error("NOT_UNKNOWN");
      await closeUnknownAttempt(c, o.ownerId, target.bookingId, target.ref);
    } else {
      // settled by the run between the read and now (captured, released, held for staff): nothing to close here
      const still = await c.query(`SELECT 1 FROM bookings WHERE owner_id=$1 AND id=$2 AND stripe_authorization_ref=$3`, [o.ownerId, o.bookingId, target.ref]);
      const row = (await c.query(`SELECT status FROM payment_transactions WHERE provider='stripe' AND provider_reference=$1 FOR UPDATE`, [target.ref])).rows[0];
      if (row?.status === "unknown") throw Error("PAYMENT_UNKNOWN");
      if (!still.rowCount || (row && !["authorized", "capturing"].includes(String(row.status)))) {
        await clearAuthorizationRef(c, o.ownerId, target.ref);
        return { action: "authorization_settled" as const, status: String(row?.status ?? "") };
      }
      await c.query(`UPDATE payment_transactions SET status='reviewed' WHERE owner_id=$1 AND provider='stripe' AND provider_reference=$2 AND status IN ('authorized','capturing')`, [o.ownerId, target.ref]);
    }
    await clearAuthorizationRef(c, o.ownerId, target.ref);
    // no automatic cancellation and no automatic collection of the stay until staff lift it («Άρση»)
    if (captureGone) await pauseStayCollection(c, o.ownerId, target.bookingId, target.amountCents, target.ref, now);
    const how = why === "missing"
      ? { el: `${PAYMENT_MISSING_NOTICE.el}${captureGone ? " · η είσπραξη μπορεί να έγινε σε προηγούμενο λογαριασμό — η αυτόματη είσπραξη σταμάτησε («Άρση» μετά τον έλεγχο)" : ""}`, en: `${PAYMENT_MISSING_NOTICE.en}${captureGone ? " · the capture may have gone through under a previous account — automatic collection stopped («Lift» after checking)" : ""}` }
      : { el: "στο Stripe χωρίς χρήματα (ακυρώθηκε, δεν πληρώθηκε ή επιστράφηκε)", en: "no money at Stripe (canceled, unpaid or refunded)" };
    await pushNotification(c, o.ownerId, { kind: "payment", titleEl: `«Κλείσιμο ελέγχου»: ${euro(target.amountCents)} · ${target.bookingReference} (${target.ref}) · χρήστης #${o.actor} · δεν καταχωρήθηκε πληρωμή · ${how.el}`.slice(0, 300), titleEn: `«Close check»: ${euro(target.amountCents)} · ${target.bookingReference} (${target.ref}) · user #${o.actor} · no payment recorded · ${how.en}`.slice(0, 300), link: `/pms/reservations/${target.bookingId}` });
    return { closed: true, reason: why, ...(captureGone ? { paused: true } : {}) };
  });
}
