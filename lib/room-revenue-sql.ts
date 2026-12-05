// C0.5 (commercial 2027, D-01): one definition of ROOM revenue for every report, read-only.
//
// bookings.total_cents is the folio's total charges once the folio is touched (extras, POS charged to the room,
// city tax, adjustments), so it is NOT room revenue. The per-night accommodation rates in booking_nightly_rates are.
// A booking whose folio was never opened has no nightly rates; its total_cents is still the stay price from the
// booking engine / channel, so it is used as is. Nothing is written: records and invoices stay exactly as they are.

/** SQL expression (numeric cents) for the room revenue of the booking aliased `b` in the surrounding query. */
export function roomRevenueSql(b = "b"): string {
  return `COALESCE((SELECT sum(nr.amount_cents) FROM booking_nightly_rates nr WHERE nr.owner_id=${b}.owner_id AND nr.booking_id=${b}.id),${b}.total_cents)::numeric`;
}
