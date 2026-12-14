import type { PoolClient } from "pg";
import { evenNights, impliedInitialPayment, reconcileNights, summarizeFolio, type Night, type Payer } from "@/lib/folio";

type Queryable = Pick<PoolClient, "query">;

export async function loadFolio(client: Queryable, ownerId: string, bookingId: number) {
  const [nights, entries, payers] = await Promise.all([
    client.query(`SELECT stay_date,amount_cents,original_cents,payer,updated_by,updated_at FROM booking_nightly_rates WHERE owner_id=$1 AND booking_id=$2 ORDER BY stay_date`, [ownerId, bookingId]),
    client.query(`SELECT * FROM folio_entries WHERE owner_id=$1 AND booking_id=$2 ORDER BY created_at,id`, [ownerId, bookingId]),
    client.query(`SELECT payer_type,name,vat_number,tax_office,address,email FROM booking_payers WHERE owner_id=$1 AND booking_id=$2`, [ownerId, bookingId]),
  ]);
  return { nights: nights.rows as Night[], entries: entries.rows, payers: payers.rows, summary: summarizeFolio(nights.rows as Night[], entries.rows) };
}

/**
 * Give a booking a complete ledger the first time its folio is used: nightly accommodation rates from the booked
 * total and a line for any payment taken at booking time. Must run inside a transaction holding the booking row lock.
 */
export async function ensureFolio(client: Queryable, ownerId: string, booking: { id: number; total_cents: number; balance_cents: number; check_in: string; check_out: string; folio_initialized_at: number | null; created_at?: number }) {
  if (booking.folio_initialized_at) return;
  const now = Date.now();
  const existing = await client.query(`SELECT amount_cents FROM folio_entries WHERE owner_id=$1 AND booking_id=$2`, [ownerId, booking.id]);
  const nightly = await client.query(`SELECT 1 FROM booking_nightly_rates WHERE owner_id=$1 AND booking_id=$2 LIMIT 1`, [ownerId, booking.id]);
  if (!nightly.rowCount) {
    for (const night of evenNights(Number(booking.total_cents), booking.check_in, booking.check_out)) {
      await client.query(
        `INSERT INTO booking_nightly_rates(owner_id,booking_id,stay_date,amount_cents,original_cents,payer,updated_by,updated_at) VALUES($1,$2,$3,$4,$4,$5,'system',$6) ON CONFLICT DO NOTHING`,
        [ownerId, booking.id, night.stay_date, night.amount_cents, night.payer, now],
      );
    }
    const paid = impliedInitialPayment(Number(booking.total_cents), Number(booking.balance_cents), existing.rows.map((r) => Number(r.amount_cents)));
    if (paid > 0) {
      await client.query(
        `INSERT INTO folio_entries(owner_id,booking_id,entry_type,category,description,amount_cents,payer,actor_id,created_at,payment_method) VALUES($1,$2,'payment','other',$3,$4,'guest','system',$5,'prior')`,
        [ownerId, booking.id, "Πληρωμή κατά την κράτηση / Payment at booking", -paid, Number(booking.created_at ?? now)],
      );
    }
  }
  await client.query(`UPDATE bookings SET folio_initialized_at=$1 WHERE owner_id=$2 AND id=$3`, [now, ownerId, booking.id]);
}

/**
 * Recompute the stored total and balance from the ledger (single source of truth for reports and payments). A balance
 * that reaches zero also ends any automatic-cancellation deadline: a later charge must never cancel a paid booking.
 */
export async function recalcBooking(client: Queryable, ownerId: string, bookingId: number) {
  const folio = await loadFolio(client, ownerId, bookingId);
  if (!folio.nights.length) return folio.summary;
  await client.query(
    `UPDATE bookings SET total_cents=$1,balance_cents=GREATEST(0,$2::bigint),balance_deadline_at=CASE WHEN $2::bigint<=0 THEN NULL ELSE balance_deadline_at END,version=version+1 WHERE owner_id=$3 AND id=$4`,
    [folio.summary.charges, folio.summary.balance, ownerId, bookingId],
  );
  if (folio.summary.balance <= 0) await reviewUnknownOperations(client, ownerId, bookingId);
  return folio.summary;
}

// scripts/payment-progress-core.mjs REVIEW_UNKNOWN_OPERATIONS_SQL (same statements; inlined so this module keeps no
// script import): a balance paid to zero resolves any card charge with an `unknown` result — it no longer holds the
// automatic collection or cancellation of a later balance.
async function reviewUnknownOperations(client: Queryable, ownerId: string, bookingId: number) {
  await client.query(`UPDATE payment_transactions SET status='reviewed' WHERE owner_id=$1 AND booking_id=$2 AND provider='stripe' AND kind='payment' AND status='unknown' AND (provider_reference LIKE 'pmsop\\_%' OR provider_reference LIKE 'autoop\\_%')`, [ownerId, bookingId]);
  await client.query(`UPDATE balance_collection_attempts SET status='reviewed' WHERE owner_id=$1 AND booking_id=$2 AND status='unknown'`, [ownerId, bookingId]);
}

/**
 * recalcBooking after a payment line was posted (`posted`: the line is new). A stay without nights has no ledger to
 * recompute, so the stored balance goes down by the payment (a balance at zero ends any payment deadline) — exactly as
 * scripts/balance-collection-db postLedgerPayment does, so a payment always lowers the balance by every path.
 */
export async function recalcAfterPayment(client: Queryable, ownerId: string, bookingId: number, amountCents: number, posted: boolean) {
  const nights = await client.query(`SELECT 1 FROM booking_nightly_rates WHERE owner_id=$1 AND booking_id=$2 LIMIT 1`, [ownerId, bookingId]);
  if (nights.rowCount) return recalcBooking(client, ownerId, bookingId);
  if (posted) {
    const r = await client.query(`UPDATE bookings SET balance_cents=GREATEST(0,balance_cents-$1::bigint),balance_deadline_at=CASE WHEN balance_cents-$1::bigint<=0 THEN NULL ELSE balance_deadline_at END,version=version+1 WHERE owner_id=$2 AND id=$3 RETURNING balance_cents`, [amountCents, ownerId, bookingId]);
    if (r.rows[0] && Number(r.rows[0].balance_cents) <= 0) await reviewUnknownOperations(client, ownerId, bookingId);
  }
  return null;
}

/** Keep nightly rates aligned with the stay after a move or date change. */
export async function moveNights(client: Queryable, ownerId: string, bookingId: number, checkIn: string, checkOut: string, actor: string) {
  const current = await client.query(`SELECT stay_date,amount_cents,original_cents,payer FROM booking_nightly_rates WHERE owner_id=$1 AND booking_id=$2 ORDER BY stay_date`, [ownerId, bookingId]);
  if (!current.rowCount) return false;
  const next = reconcileNights(current.rows as Night[], checkIn, checkOut);
  await client.query(`DELETE FROM booking_nightly_rates WHERE owner_id=$1 AND booking_id=$2`, [ownerId, bookingId]);
  const now = Date.now();
  for (const n of next) {
    await client.query(`INSERT INTO booking_nightly_rates(owner_id,booking_id,stay_date,amount_cents,original_cents,payer,updated_by,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`, [ownerId, bookingId, n.stay_date, n.amount_cents, n.original_cents ?? n.amount_cents, n.payer as Payer, actor, now]);
  }
  return true;
}

/** Read-only folio view: a booking that has never been edited is shown with its derived ledger without writing it. */
export async function folioView(client: Queryable, ownerId: string, booking: { id: number; total_cents: number; balance_cents: number; check_in: string; check_out: string; folio_initialized_at: number | null; created_at?: number }) {
  const folio = await loadFolio(client, ownerId, booking.id);
  if (booking.folio_initialized_at || folio.nights.length) return { ...folio, initialized: true };
  const nights = evenNights(Number(booking.total_cents), booking.check_in, booking.check_out);
  const paid = impliedInitialPayment(Number(booking.total_cents), Number(booking.balance_cents), folio.entries.map((e) => Number(e.amount_cents)));
  const entries = paid > 0 ? [{ id: 0, entry_type: "payment", category: "other", description: "Πληρωμή κατά την κράτηση / Payment at booking", amount_cents: -paid, payer: "guest", payment_method: "prior", actor_id: "system", created_at: Number(booking.created_at ?? 0) }, ...folio.entries] : folio.entries;
  return { nights, entries, payers: folio.payers, summary: summarizeFolio(nights, entries), initialized: false };
}

type OnlineSource = { check_in: string; check_out: string };
type OnlineRoom = { totalCents: number; paidCents: number; roomCents: number; extrasCents: number; charges: { name: string; category: string; amountCents: number }[] };

/**
 * Itemised folio for a paid online booking (one booking per room, amounts per charge type from allocateOnlineRooms):
 * this room's nightly room rates, extras, mandatory charges (climate resilience fee as tax, others and the card
 * processing fee as fee), a card-payment discount, and the Stripe payment. Promo codes / offers are already in the room
 * price, as for one room.
 */
export async function postOnlineFolio(client: Queryable, ownerId: string, bookingId: number, source: OnlineSource, room: OnlineRoom, paymentReference: string) {
  const now = Date.now();
  const bookingTotal = room.totalCents, paid = room.paidCents;
  const roomCents = Math.max(0, Math.trunc(Number(room.roomCents) || 0));
  for (const night of evenNights(roomCents, source.check_in, source.check_out)) {
    await client.query(`INSERT INTO booking_nightly_rates(owner_id,booking_id,stay_date,amount_cents,original_cents,payer,updated_by,updated_at) VALUES($1,$2,$3,$4,$4,'guest','online',$5) ON CONFLICT DO NOTHING`, [ownerId, bookingId, night.stay_date, night.amount_cents, now]);
  }
  let posted = roomCents;
  const charge = async (category: string, description: string, amount: number) => {
    if (amount <= 0) return;
    posted += amount;
    await client.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,category,description,amount_cents,payer,actor_id,created_at) VALUES($1,$2,'charge',$3,$4,$5,'guest','online',$6)`, [ownerId, bookingId, category, description.slice(0, 300), amount, now]);
  };
  await charge("extra", "Πρόσθετες υπηρεσίες / Extras", Math.trunc(Number(room.extrasCents) || 0));
  for (const item of room.charges) await charge(item.category, item.name, Math.trunc(Number(item.amountCents) || 0));
  // A real discount not in the room price (paying by card with a card-fee discount set up): the «Booking discount» line,
  // as always (myDATA: reduces accommodation). Rounding never lands here (allocateOnlineRooms puts it on the nights). A
  // stored total above the lines (hand-edited row, never written by checkout) is kept as a «Pricing adjustment» charge
  // (category other), exactly as before multi-room pricing (45c2002), for one room and for each room of several.
  const difference = Math.trunc(bookingTotal) - posted;
  if (difference < 0) await client.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,category,description,amount_cents,payer,actor_id,created_at) VALUES($1,$2,'discount','other','Έκπτωση κράτησης / Booking discount',$3,'guest','online',$4)`, [ownerId, bookingId, difference, now]);
  if (difference > 0) await charge("other", "Διαφορά τιμολόγησης / Pricing adjustment", difference);
  if (paid > 0) await client.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,category,description,amount_cents,payer,actor_id,created_at,payment_method,receipt_reference) VALUES($1,$2,'payment','other','Stripe online',$3,'guest','stripe-webhook',$4,'stripe',$5) ON CONFLICT DO NOTHING`, [ownerId, bookingId, -paid, now, paymentReference]);
  await client.query(`UPDATE bookings SET folio_initialized_at=$1 WHERE owner_id=$2 AND id=$3`, [now, ownerId, bookingId]);
  await recalcBooking(client, ownerId, bookingId);
}
