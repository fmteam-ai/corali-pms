// D-17 (commercial 2027, Κύμα 0): an OTA modification must not overwrite the folio.
// Before: total_cents/balance_cents were replaced by the revision's room amount (extras, taxes and payments vanished from
// the totals, the balance was zeroed or wrong) and booking_nightly_rates kept the old nights.
// Now: a booking whose ledger is in use gets new nightly accommodation lines for the new stay; extras, taxes and payments
// stay as they are; total and balance are recomputed from the ledger (same rules as lib/folio.ts summarizeFolio);
// an OTA-collected difference is recorded as an OTA payment / refund line; every change is audited.
// A booking with no ledger yet keeps the simple behaviour (its stored total is the room price).
import { leaveRoomByMove } from "./room-vacate.mjs";

const DAY = 86_400_000;

export function stayDates(checkIn, checkOut) {
  const out = [];
  for (let t = Date.parse(`${checkIn}T00:00:00Z`), end = Date.parse(`${checkOut}T00:00:00Z`); t < end && out.length < 400; t += DAY) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
}

/** Highest nightly amount accepted from a revision (cents): €50,000. Above it the revision is treated as malformed. */
export const MAX_NIGHT_CENTS = 5_000_000;

/**
 * Nightly accommodation cents for [checkIn, checkOut): the revision's per-day amounts when they cover every night, each
 * is within MAX_NIGHT_CENTS and they add up to the room total (±1 cent per night); otherwise an even split of the total.
 * Red team W0 M3: per-day amounts that disagree with the total no longer silently replace it.
 */
export function revisionNights(room, checkIn, checkOut) {
  const dates = stayDates(checkIn, checkOut);
  if (!dates.length) return [];
  const days = room.nights && typeof room.nights === "object" ? room.nights : null;
  const total0 = Math.trunc(Number(room.totalCents) || 0);
  if (days && dates.every((d) => Number.isSafeInteger(days[d]) && days[d] >= 0 && days[d] <= MAX_NIGHT_CENTS)) {
    const sum = dates.reduce((s, d) => s + days[d], 0);
    if (!(total0 > 0) || Math.abs(sum - total0) <= dates.length) return dates.map((d) => ({ stay_date: d, amount_cents: days[d] }));
  }
  const total = Math.max(0, Math.trunc(Number(room.totalCents) || 0));
  const base = Math.floor(total / dates.length), rest = total % dates.length;
  return dates.map((d, i) => ({ stay_date: d, amount_cents: base + (i < rest ? 1 : 0) }));
}

/** Same arithmetic as lib/folio.ts summarizeFolio (charges and balance only). */
export function folioTotals(nights, entries) {
  let accommodation = 0, other = 0, discounts = 0, payments = 0, refunds = 0;
  for (const n of nights) accommodation += Number(n.amount_cents);
  for (const e of entries) {
    const a = Number(e.amount_cents);
    if (e.entry_type === "payment") payments += -a;
    else if (e.entry_type === "refund") refunds += a;
    else if (e.entry_type === "discount") discounts += -a;
    else other += a;
  }
  const charges = accommodation + other - discounts;
  return { accommodation, charges, balance: charges - payments + refunds };
}

/**
 * Apply one revision room to one existing booking (inside the import transaction, booking row locked).
 * `stay` = { roomId, checkIn, checkOut, adults, children, roomType }, `rev` = normalized revision.
 */
export async function applyOtaStayChange(client, { owner, booking: b, room, rev, stay, now = Date.now() }) {
  const [nightRows, entryRows] = await Promise.all([
    client.query(`SELECT stay_date,amount_cents,original_cents,payer FROM booking_nightly_rates WHERE owner_id=$1 AND booking_id=$2 ORDER BY stay_date`, [owner, b.id]),
    client.query(`SELECT entry_type,amount_cents FROM folio_entries WHERE owner_id=$1 AND booking_id=$2`, [owner, b.id]),
  ]);
  const ledger = Boolean(b.folio_initialized_at) || nightRows.rows.length > 0 || entryRows.rows.length > 0;
  let droppedAdjustmentCents = 0;
  const guest = [rev.guestName, rev.guestEmail, rev.guestPhone, rev.notes];
  if (!ledger) {
    const balance = rev.paymentCollect === "ota" ? 0 : Math.max(0, Number(b.balance_cents) + room.totalCents - Number(b.total_cents));
    await client.query(
      `UPDATE bookings SET room_assigned_at=CASE WHEN room_id IS DISTINCT FROM $2 THEN $14 ELSE room_assigned_at END,room_id=$2,check_in=$3,check_out=$4,total_cents=$5,balance_cents=$6,adults=$7,children=$8,guest_name=$9,guest_email=COALESCE($10,guest_email),guest_phone=$11,special_requests=$12,external_room_type=$13,version=version+1 WHERE id=$1`,
      [b.id, stay.roomId, stay.checkIn, stay.checkOut, room.totalCents, balance, stay.adults, stay.children, ...guest, stay.roomType, now],
    );
  } else {
    let oldNights = nightRows.rows;
    if (!oldNights.length) {
      // Ledger in use (extras/payments posted) but nights never written: materialise them from the old stay first,
      // exactly as ensureFolio does, so the previous accommodation is known.
      oldNights = revisionNights({ totalCents: Number(b.total_cents) }, b.check_in, b.check_out).map((n) => ({ ...n, payer: "guest" }));
    }
    if (!b.folio_initialized_at) {
      // Payment taken at booking (implied by total − balance) becomes an explicit line, as in ensureFolio.
      const signed = entryRows.rows.reduce((s, e) => s + Number(e.amount_cents), 0);
      const paid = Math.max(0, Math.trunc(Number(b.total_cents) + signed - Number(b.balance_cents)));
      if (paid > 0) await client.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,category,description,amount_cents,payer,actor_id,created_at,payment_method) VALUES($1,$2,'payment','other',$3,$4,'guest','system',$5,'prior')`, [owner, b.id, "Πληρωμή κατά την κράτηση / Payment at booking", -paid, Number(b.created_at ?? now)]);
    }
    // Review W0 #1/#8: staff adjustments (amount − original, e.g. a comped night) and the payer of each date are carried
    // onto the same date of the new stay; the OTA difference is measured against what the OTA charged before (original),
    // never against staff-edited amounts.
    const payer = oldNights[0]?.payer ?? "guest";
    const oldBy = new Map(oldNights.map((n) => [String(n.stay_date), n]));
    const oldRoom = oldNights.reduce((s, n) => s + Number(n.original_cents ?? n.amount_cents), 0);
    const revNights = revisionNights(room, stay.checkIn, stay.checkOut);
    const next = revNights.map((n) => {
      const o = oldBy.get(n.stay_date);
      const adj = o ? Number(o.amount_cents) - Number(o.original_cents ?? o.amount_cents) : 0;
      return { stay_date: n.stay_date, original_cents: n.amount_cents, amount_cents: Math.max(0, n.amount_cents + adj), payer: o?.payer ?? payer };
    });
    const newRoom = revNights.reduce((s, n) => s + n.amount_cents, 0);
    // Review W0-2 #6: an adjustment on a date that is no longer in the stay is not silently moved or lost — it is
    // reported (audit + reception notification) so staff decide whether it still applies.
    const newDates = new Set(revNights.map((n) => n.stay_date));
    droppedAdjustmentCents = oldNights.filter((n) => !newDates.has(String(n.stay_date))).reduce((s, n) => s + Number(n.amount_cents) - Number(n.original_cents ?? n.amount_cents), 0);
    await client.query(`DELETE FROM booking_nightly_rates WHERE owner_id=$1 AND booking_id=$2`, [owner, b.id]);
    for (const n of next) await client.query(`INSERT INTO booking_nightly_rates(owner_id,booking_id,stay_date,amount_cents,original_cents,payer,updated_by,updated_at) VALUES($1,$2,$3,$4,$5,$6,'channex',$7)`, [owner, b.id, n.stay_date, n.amount_cents, n.original_cents, n.payer, now]);
    const delta = newRoom - oldRoom;
    if (rev.paymentCollect === "ota" && delta !== 0) {
      // (payer of the difference: the first night's payer of the new stay)
      // The OTA collects the stay: the difference is settled by the OTA, not owed by (or to) the guest.
      const ref = `ota-mod:${rev.revisionId}`;
      if (delta > 0) await client.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,category,description,amount_cents,payer,actor_id,created_at,payment_method,receipt_reference) VALUES($1,$2,'payment','other',$3,$4,$5,'channex',$6,'ota',$7) ON CONFLICT DO NOTHING`, [owner, b.id, `Τροποποίηση OTA: πληρωμή μέσω ${rev.channel} / OTA modification: paid via ${rev.channel}`, -delta, next[0]?.payer ?? payer, now, ref]);
      else await client.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,category,description,amount_cents,payer,actor_id,created_at,payment_method,receipt_reference) VALUES($1,$2,'refund','other',$3,$4,$5,'channex',$6,'ota',$7)`, [owner, b.id, `Τροποποίηση OTA: επιστροφή μέσω ${rev.channel} / OTA modification: refunded via ${rev.channel}`, -delta, next[0]?.payer ?? payer, now, ref]);
    }
    await client.query(
      `UPDATE bookings SET room_assigned_at=CASE WHEN room_id IS DISTINCT FROM $2 THEN $13 ELSE room_assigned_at END,room_id=$2,check_in=$3,check_out=$4,adults=$5,children=$6,guest_name=$7,guest_email=COALESCE($8,guest_email),guest_phone=$9,special_requests=$10,external_room_type=$11,folio_initialized_at=COALESCE(folio_initialized_at,$12),version=version+1 WHERE id=$1`,
      [b.id, stay.roomId, stay.checkIn, stay.checkOut, stay.adults, stay.children, ...guest, stay.roomType, now, now],
    );
    const entries = (await client.query(`SELECT entry_type,amount_cents FROM folio_entries WHERE owner_id=$1 AND booking_id=$2`, [owner, b.id])).rows;
    const t = folioTotals(next, entries);
    await client.query(`UPDATE bookings SET total_cents=$1,balance_cents=GREATEST(0,$2) WHERE id=$3`, [t.charges, t.balance, b.id]);
  }
  // 30th review MED-2: a checked-in guest the OTA moved to another room leaves the old one as a staff move does
  await leaveRoomByMove(client, owner, Number(b.id), String(b.status), b.room_id, stay.roomId, now);
  const after = (await client.query(`SELECT * FROM bookings WHERE id=$1`, [b.id])).rows[0];
  await client.query(`INSERT INTO reservation_audit(owner_id,booking_id,actor_id,action,before_json,after_json,created_at) VALUES($1,$2,'channex','ota_modify',$3,$4,$5)`, [owner, b.id, JSON.stringify({ ...b, revision: rev.revisionId }), JSON.stringify({ ...after, droppedAdjustmentCents }), now]);
  return { ledger, after, droppedAdjustmentCents };
}
