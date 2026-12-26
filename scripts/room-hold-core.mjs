// Commercial 2027, Κύμα 0 (concurrent bookings): the one definition of «this room is taken for these nights», shared by
// the public checkout (room hold before Stripe) and the Channex OTA import, so both serialise on the same per-room
// advisory lock (pg_advisory_xact_lock(room id), always taken in ascending id order) and test the same conditions.
// Alias-free so the real-PostgreSQL concurrency test (tests/concurrency-w0.test.ts) runs this exact code.

/** Locks the rooms in ascending id order (the order every other room-locking path uses, so no deadlock between them). */
export async function lockRooms(client, roomIds) {
  for (const id of [...new Set(roomIds.map(Number))].sort((a, b) => a - b)) await client.query("SELECT pg_advisory_xact_lock($1)", [id]);
}

/**
 * A stay that occupies the room for any of [checkIn, checkOut) — or (D-15, review W0 #6b) a stay whose confirmed late
 * check-out keeps the room on its departure day when the new stay arrives that day.
 */
export async function roomBooked(client, ownerId, roomId, checkIn, checkOut, exceptBookingId = 0) {
  const r = await client.query(`SELECT 1 FROM bookings b WHERE b.owner_id=$1 AND b.room_id=$2 AND b.id<>$5 AND b.status NOT IN ('cancelled','checked_out','no_show')
      AND ((b.check_in<$4 AND b.check_out>$3)
        OR (b.check_out=$3 AND EXISTS (SELECT 1 FROM guest_orders o WHERE o.owner_id=b.owner_id AND o.booking_id=b.id AND o.kind='late_checkout' AND o.status='confirmed')))
     LIMIT 1`, [ownerId, Number(roomId), checkIn, checkOut, Number(exceptBookingId) || 0]);
  return Boolean(r.rowCount);
}

/** An unexpired online payment (booking session) holding the room for any of [checkIn, checkOut); `exceptSessionId` is the caller's own. */
export async function roomHeld(client, ownerId, roomId, checkIn, checkOut, now, exceptSessionId = 0) {
  const r = await client.query(`SELECT 1 FROM booking_sessions WHERE owner_id=$1 AND id<>$6 AND status='payment_pending' AND recovery_due_at>$5 AND check_in<$4 AND check_out>$3 AND room_allocations::jsonb @> jsonb_build_array($2::bigint) LIMIT 1`, [ownerId, Number(roomId), checkIn, checkOut, now, Number(exceptSessionId) || 0]);
  return Boolean(r.rowCount);
}

/**
 * Directive 2027 §3: every path that creates or changes a stay with a room (public checkout hold, payment fulfilment,
 * PMS reservation create/edit, guest self-service date change, OTA import) uses this one definition. Locks the rooms
 * (ascending id), then refuses if any is booked (incl. a confirmed late check-out) or held by another online payment.
 */
export async function assertRoomsFree(client, ownerId, roomIds, checkIn, checkOut, { now, exceptBookingId = 0, exceptSessionId = 0 }) {
  await lockRooms(client, roomIds);
  for (const id of roomIds) if ((await roomBooked(client, ownerId, id, checkIn, checkOut, exceptBookingId)) || (await roomHeld(client, ownerId, id, checkIn, checkOut, now, exceptSessionId))) throw new Error("ROOM_UNAVAILABLE");
}

/** Public checkout: lock the rooms, then refuse if any is booked or held. Call inside the transaction that inserts the hold. */
export async function assertRoomsFreeForHold(client, ownerId, roomIds, checkIn, checkOut, now) {
  await assertRoomsFree(client, ownerId, roomIds, checkIn, checkOut, { now });
}

/** OTA import: is this room free of stays (a held room is still usable — an OTA booking is never refused)? Locks it. */
export async function otaRoomFree(client, ownerId, roomId, checkIn, checkOut, exceptBookingId) {
  await lockRooms(client, [roomId]);
  return !(await roomBooked(client, ownerId, roomId, checkIn, checkOut, exceptBookingId));
}

/**
 * OTA import: a room for a new or moved OTA stay. Rooms not held by a guest paying online right now come first, so an
 * OTA booking takes a held room (and that payment then ends as paid_no_room with one refund) only when nothing else is
 * free. `orderSql` orders the candidates (e.g. ready rooms first). Returns the room id or null (imported without room).
 */
export async function assignOtaRoom(client, ownerId, roomType, checkIn, checkOut, exceptBookingId, now, orderSql = "r.code") {
  const rooms = (await client.query(`SELECT r.id FROM rooms r WHERE r.owner_id=$1 AND r.room_type=$2 AND r.active=1 AND r.operational_status<>'out_of_order' ORDER BY ${orderSql}`, [ownerId, roomType])).rows;
  // Review 6 Dec 2026: lock every candidate first, in ascending id order like every other path (locking in readiness
  // order could deadlock with a multi-room checkout), then choose in readiness order.
  await lockRooms(client, rooms.map((r) => r.id));
  let heldFallback = null;
  for (const room of rooms) {
    if (await roomBooked(client, ownerId, room.id, checkIn, checkOut, exceptBookingId)) continue;
    if (!(await roomHeld(client, ownerId, room.id, checkIn, checkOut, now))) return Number(room.id);
    heldFallback ??= Number(room.id);
  }
  return heldFallback;
}

// ── Booking history writes (owner 26/12/2026): one reservation_audit row per change of a booking, from every place that
// changes one outside the reception screens (online booking, Stripe, OTA, automatic cancellation, upgrade).
// Rows hold a compact snapshot of the fields the history shows (never card, payment-method or ID-document values).
// 'move' is reserved: the TV / room features read only action='move' rows, and those are written where they always were.
// (Kept in this packaged, alias-free module so the cron scripts and the app share it without a new packaged file.)

/** The booking fields kept in a history snapshot (what the reservation page can show as before → after). */
export const HISTORY_SNAPSHOT_FIELDS = ["reference", "status", "room_id", "check_in", "check_out", "adults", "children", "total_cents", "balance_cents", "guest_name", "guest_email", "guest_phone", "guest_country", "rate_policy", "channel", "external_channel", "booking_session_id"];

/** Only the history fields of a booking row (absent fields stay absent, so a diff never invents a change). */
export function historySnapshot(row) {
  const out = {};
  if (!row || typeof row !== "object") return out;
  for (const f of HISTORY_SNAPSHOT_FIELDS) if (f in row) out[f] = row[f] === undefined ? null : row[f];
  return out;
}

const SAVEPOINT = "booking_history_write";

/**
 * Append a history row. Inside a transaction it runs under a savepoint, so a failed history write never aborts the
 * booking change around it; outside one it is a plain insert. Never throws (returns false when nothing was written).
 * @param {{ query: (sql: string, params?: unknown[]) => Promise<unknown> }} client
 * @param {{ ownerId: string, bookingId: number|string, actor: string, action: string, before?: object|null, after?: object|null, now?: number, extra?: object }} x
 */
export async function recordBookingHistory(client, x) {
  const action = String(x.action ?? "").trim();
  if (!action || action === "move") { console.error("booking history: refused action", action); return false; }
  const before = JSON.stringify(historySnapshot(x.before));
  const after = JSON.stringify({ ...historySnapshot(x.after), ...(x.extra ?? {}) });
  const params = [x.ownerId, Number(x.bookingId), String(x.actor ?? "system").slice(0, 100), action.slice(0, 60), before, after, Number(x.now ?? Date.now())];
  const sql = `INSERT INTO reservation_audit(owner_id,booking_id,actor_id,action,before_json,after_json,created_at) VALUES($1,$2,$3,$4,$5,$6,$7)`;
  let inTx = false;
  try { await client.query(`SAVEPOINT ${SAVEPOINT}`); inTx = true; } catch { inTx = false; }
  try {
    await client.query(sql, params);
    if (inTx) await client.query(`RELEASE SAVEPOINT ${SAVEPOINT}`);
    return true;
  } catch (error) {
    if (inTx) { try { await client.query(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`); } catch { /* the transaction is gone either way */ } }
    console.error("booking history write failed", error);
    return false;
  }
}
