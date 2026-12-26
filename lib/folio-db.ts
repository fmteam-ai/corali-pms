import type { PoolClient } from "pg";
import { evenNights, impliedInitialPayment, reconcileNights, summarizeFolio, type Night, type Payer } from "@/lib/folio";

type Queryable = Pick<PoolClient, "query">;

export async function loadFolio(client: Queryable, ownerId: string, bookingId: number) {
  const [nights, entries, payers] = await Promise.all([
    client.query(`SELECT stay_date,amount_cents,original_cents,payer,updated_by,updated_at FROM booking_nightly_rates WHERE owner_id=$1 AND booking_id=$2 ORDER BY stay_date`, [ownerId, bookingId]),
    client.query(`SELECT f.*, u.display_name AS actor_name FROM folio_entries f LEFT JOIN pms_staff_users u ON u.owner_id=f.owner_id AND u.id::text=f.actor_id WHERE f.owner_id=$1 AND f.booking_id=$2 ORDER BY f.created_at,f.id`, [ownerId, bookingId]), // actor_name: folio «Καταχώρησε»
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
  // (a card charge with an `unknown` result is never resolved by a balance at zero: the card may have paid twice;
  // scripts/payment-progress-core UNKNOWN_CHARGE_NOTICE)
  return folio.summary;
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
    await client.query(`UPDATE bookings SET balance_cents=GREATEST(0,balance_cents-$1::bigint),balance_deadline_at=CASE WHEN balance_cents-$1::bigint<=0 THEN NULL ELSE balance_deadline_at END,version=version+1 WHERE owner_id=$2 AND id=$3`, [amountCents, ownerId, bookingId]);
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

type OnlineSource = { check_in: string; check_out: string; language?: string | null };
type OnlineExtra = { extraId: number | null; name: string; guestName: string; quantity: number; amountCents: number; free?: boolean };
type OnlineRoom = { totalCents: number; paidCents: number; roomCents: number; extrasCents: number; charges: { name: string; category: string; amountCents: number }[]; extraItems?: OnlineExtra[] };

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
  const charge = async (category: string, description: string, amount: number): Promise<number | null> => {
    if (amount <= 0) return null;
    posted += amount;
    const r = await client.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,category,description,amount_cents,payer,actor_id,created_at) VALUES($1,$2,'charge',$3,$4,$5,'guest','online',$6) RETURNING id`, [ownerId, bookingId, category, description.slice(0, 300), amount, now]);
    return r.rows[0] ? Number(r.rows[0].id) : null;
  };
  // v208 (owner 26/12/2026): one line per extra with its name (× quantity) instead of one «Extras» line, and a confirmed
  // guest order per extra (PMS → Παραγγελίες επισκεπτών) so reception / housekeeping prepare it before arrival.
  // A free extra (price 0): the order to prepare it all the same, no folio line (a room's 0 share of a paid extra: neither).
  if (room.extraItems?.length) {
    for (const item of room.extraItems) {
      const amount = Math.trunc(Number(item.amountCents) || 0);
      const entryId = await charge("extra", item.name, amount);
      if (entryId === null && !(item.free && amount === 0)) continue;
      await client.query(`INSERT INTO guest_orders(owner_id,booking_id,kind,extra_id,title_el,title_guest,quantity,amount_cents,service_date,note,status,source,folio_entry_id,handled_at,created_at,lang) VALUES($1,$2,'extra',$3,$4,$5,$6,$7,$8,$9,'confirmed','booking',$10,$11,$11,$12)`, [ownerId, bookingId, item.extraId, item.name.slice(0, 300), (item.guestName || item.name).slice(0, 300), Math.max(1, Math.trunc(item.quantity) || 1), amount, source.check_in, "Προετοιμασία πριν την άφιξη / Prepare before arrival", entryId, now, String(source.language ?? "en").slice(0, 5)]);
    }
  } else await charge("extra", "Πρόσθετες υπηρεσίες / Extras", Math.trunc(Number(room.extrasCents) || 0));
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

/**
 * Owner 26/12/2026: itemised folio of a reception (phone / walk-in) booking at creation, like an online one: the nights
 * from the accommodation amount (the engine's price or the one staff typed), the stay's mandatory charges (climate
 * resilience fee as tax, other charges as fee — the same rule as allocateOnlineRooms) and what was already paid. The
 * stored total / balance are then recomputed from the ledger (the climate fee used to be missing: «Φόροι & τέλη 0,00 €»).
 * `climate`: the caller's lib/climate-fee isClimateFee (category or name) — the rule adjustClimateFeeOnMove reads back.
 */
export async function postReceptionFolio(client: Queryable, ownerId: string, bookingId: number, stay: { checkIn: string; checkOut: string; roomCents: number; charges: { name: string; category: string; amountCents: number; climate?: boolean }[]; paidCents: number; actor: string; createdAt: number }) {
  const now = Date.now();
  for (const night of evenNights(Math.max(0, Math.trunc(stay.roomCents)), stay.checkIn, stay.checkOut)) {
    await client.query(`INSERT INTO booking_nightly_rates(owner_id,booking_id,stay_date,amount_cents,original_cents,payer,updated_by,updated_at) VALUES($1,$2,$3,$4,$4,'guest',$5,$6) ON CONFLICT DO NOTHING`, [ownerId, bookingId, night.stay_date, night.amount_cents, stay.actor, now]);
  }
  for (const c of stay.charges) {
    const amount = Math.trunc(Number(c.amountCents) || 0);
    if (amount <= 0) continue;
    await client.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,category,description,amount_cents,payer,actor_id,created_at) VALUES($1,$2,'charge',$3,$4,$5,'guest',$6,$7)`, [ownerId, bookingId, (c.climate ?? /climate/.test(String(c.category ?? ""))) ? "tax" : "fee", String(c.name || "Χρέωση / Charge").slice(0, 300), amount, stay.actor, now]);
  }
  const paid = Math.max(0, Math.trunc(stay.paidCents));
  if (paid > 0) await client.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,category,description,amount_cents,payer,actor_id,created_at,payment_method) VALUES($1,$2,'payment','other',$3,$4,'guest',$5,$6,'prior')`, [ownerId, bookingId, "Πληρωμή κατά την κράτηση / Payment at booking", -paid, stay.actor, stay.createdAt]);
  await client.query(`UPDATE bookings SET folio_initialized_at=$1 WHERE owner_id=$2 AND id=$3`, [now, ownerId, bookingId]);
  return recalcBooking(client, ownerId, bookingId);
}
