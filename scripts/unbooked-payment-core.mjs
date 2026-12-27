// T6 (27/12/2026): «Πληρωμή χωρίς κράτηση». An online payment that arrived after its hold ended, with the room sold
// meanwhile, is kept on the hold (booking_sessions status `paid_no_room`, unbooked_payment_*). How staff resolve it is
// kept in unbooked_payment_resolutions (no row = open): a refund of the whole amount in Stripe (state refund_pending →
// refunded; a refund Stripe reports failed / canceled puts it back to open with the reason), or «Επιλύθηκε εκτός PMS»
// with a note (resolved). Shared by the PMS action (lib/unbooked-payments.ts), the Stripe refund webhook
// (lib/stripe-refunds.ts) and the reconcile (scripts/stripe-reconcile-core.mjs). Never touches a folio or a booking.

/** An open one (or a refund that never got an answer) older than this is flagged by the reconcile / reliability. */
export const UNBOOKED_FLAG_HOURS = 12;
/** States that close the item. */
export const UNBOOKED_CLOSED = ["refunded", "resolved"];
const ACTIVE = ["pending", "requires_action"];
const FAILED = ["failed", "canceled"];
const idOf = (v) => (typeof v === "string" ? v : v && typeof v === "object" ? String(v.id) : null);

/**
 * The Stripe idempotency key of «Επιστροφή όλου του ποσού»: the hotel, the hold, its PaymentIntent and the attempt
 * (raised only when Stripe reported the previous refund failed / canceled). A double click, a retry after a timeout
 * or a second member of staff send the SAME key → one refund. Nothing read from Stripe is in it.
 */
export function unbookedRefundKey({ ownerId, sessionId, paymentIntent, attempt }) {
  if (!Number.isSafeInteger(Number(sessionId)) || !/^pi_[A-Za-z0-9_]+$/.test(String(paymentIntent ?? "")) || !(Number(attempt) >= 1)) throw Error("UNBOOKED_BAD_KEY");
  return `corali-unbooked-refund-${ownerId}-${Number(sessionId)}-${paymentIntent}-a${Number(attempt)}`;
}

/** What staff see: open / refund_pending / refunded / failed (open, the last refund failed) / resolved. */
export function unbookedDisplayState(row) {
  const s = row?.state ? String(row.state) : "open";
  if (s === "open") return row?.last_error ? "failed" : "open";
  return s;
}

const SELECT = `SELECT s.id,s.guest_first_name,s.guest_last_name,s.guest_email,s.guest_phone,s.check_in,s.check_out,s.room_key,s.rooms_count,s.room_allocations,s.unbooked_payment_provider,s.unbooked_payment_reference,s.unbooked_payment_cents,s.updated_at AS paid_at,s.created_at,
  r.state,r.attempt,r.refund_id,r.refund_cents,r.last_error,r.note,r.actor,r.updated_at AS resolution_at
  FROM booking_sessions s LEFT JOIN unbooked_payment_resolutions r ON r.owner_id=s.owner_id AND r.session_id=s.id`;

/** Every «Πληρωμή χωρίς κράτηση» of the hotel, open ones first, newest first. */
export async function listUnbookedPayments(q, ownerId, { limit = 200 } = {}) {
  const rows = (await q.query(`${SELECT} WHERE s.owner_id=$1 AND s.status='paid_no_room' ORDER BY (COALESCE(r.state,'open') IN ('refunded','resolved')),s.updated_at DESC LIMIT $2`, [ownerId, limit])).rows;
  return rows.map((r) => ({
    sessionId: Number(r.id), guestName: `${r.guest_first_name ?? ""} ${r.guest_last_name ?? ""}`.trim(), email: r.guest_email ? String(r.guest_email) : null, phone: r.guest_phone ? String(r.guest_phone) : null,
    checkIn: String(r.check_in), checkOut: String(r.check_out), roomType: r.room_key ? String(r.room_key) : null, rooms: Number(r.rooms_count ?? 1),
    provider: r.unbooked_payment_provider ? String(r.unbooked_payment_provider) : null, paymentReference: r.unbooked_payment_reference ? String(r.unbooked_payment_reference) : null,
    amountCents: Number(r.unbooked_payment_cents ?? 0), paidAt: Number(r.paid_at), state: unbookedDisplayState(r), attempt: Number(r.attempt ?? 1),
    refundId: r.refund_id ? String(r.refund_id) : null, refundCents: r.refund_cents === null || r.refund_cents === undefined ? null : Number(r.refund_cents),
    lastError: r.last_error ? String(r.last_error) : null, note: r.note ? String(r.note) : null, actor: r.actor ? String(r.actor) : null, resolutionAt: r.resolution_at === null || r.resolution_at === undefined ? null : Number(r.resolution_at),
  }));
}

/** The hold (locked) and its resolution row, or null when it is not a `paid_no_room` of this hotel. */
export async function lockUnbooked(c, ownerId, where) {
  const cond = where.sessionId !== undefined ? `s.id=$2` : `s.unbooked_payment_reference=$2`;
  const s = (await c.query(`SELECT s.id,s.guest_first_name,s.guest_last_name,s.guest_email,s.check_in,s.check_out,s.unbooked_payment_provider,s.unbooked_payment_reference,s.unbooked_payment_cents,s.updated_at FROM booking_sessions s WHERE s.owner_id=$1 AND ${cond} AND s.status='paid_no_room' ORDER BY s.id LIMIT 1 FOR UPDATE`, [ownerId, where.sessionId ?? where.paymentIntent])).rows[0];
  if (!s) return null;
  const r = (await c.query(`SELECT * FROM unbooked_payment_resolutions WHERE owner_id=$1 AND session_id=$2 FOR UPDATE`, [ownerId, s.id])).rows[0] ?? null;
  return { session: s, resolution: r };
}

/** Writes the resolution row (insert or update) and one audit_logs record of the change. */
export async function saveUnbooked(c, ownerId, session, before, next, { actor, userId = null, action, now }) {
  const after = { state: next.state, attempt: next.attempt, refund_id: next.refund_id ?? null, refund_cents: next.refund_cents ?? null, last_error: next.last_error ?? null, note: next.note ?? null };
  await c.query(
    `INSERT INTO unbooked_payment_resolutions(owner_id,session_id,payment_reference,state,attempt,refund_id,refund_cents,last_error,note,actor,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11)
     ON CONFLICT (owner_id,session_id) DO UPDATE SET state=EXCLUDED.state,attempt=EXCLUDED.attempt,refund_id=EXCLUDED.refund_id,refund_cents=EXCLUDED.refund_cents,last_error=EXCLUDED.last_error,note=EXCLUDED.note,actor=EXCLUDED.actor,updated_at=EXCLUDED.updated_at`,
    [ownerId, session.id, String(session.unbooked_payment_reference ?? ""), after.state, after.attempt, after.refund_id, after.refund_cents, after.last_error, after.note, String(actor), now],
  );
  const was = before ? { state: before.state, attempt: Number(before.attempt), refund_id: before.refund_id ?? null, last_error: before.last_error ?? null } : { state: "open", attempt: 1 };
  await c.query(`INSERT INTO audit_logs(owner_id,user_id,action,entity_name,entity_id,payload_before,payload_after,created_at) VALUES($1,$2,$3,'unbooked_payment',$4,$5,$6,$7)`,
    [ownerId, userId, action, String(session.id), JSON.stringify({ ...was, payment: session.unbooked_payment_reference }), JSON.stringify({ ...after, payment: session.unbooked_payment_reference, actor: String(actor) }), now]);
  return after;
}

/**
 * The refunds Stripe lists for a `paid_no_room` PaymentIntent, applied to its hold in the caller's transaction:
 * the PMS refund (or the whole amount refunded in any way) succeeded → refunded; one still on its way → refund_pending;
 * the latest PMS refund failed / canceled → open with the reason, next attempt (a new idempotency key). A resolved one is
 * left as it is. Idempotent: a duplicate or late event changes nothing. `matched: false`: no `paid_no_room` has it.
 */
export async function applyUnbookedRefunds(c, ownerId, paymentIntent, refunds, { actor = "stripe-webhook", now = Date.now() } = {}) {
  const found = await lockUnbooked(c, ownerId, { paymentIntent });
  if (!found) return { matched: false };
  const { session, resolution } = found;
  const sid = String(session.id), cents = Number(session.unbooked_payment_cents ?? 0);
  const before = resolution ? String(resolution.state) : "open";
  const out = { matched: true, sessionId: Number(session.id), before, state: before, changed: false, failed: null };
  if (before === "resolved") return out;
  const mine = (refunds ?? []).filter((r) => r && typeof r.id === "string" && idOf(r.payment_intent) === paymentIntent && Number(r.amount) > 0 && (!r.currency || String(r.currency).toLowerCase() === "eur"))
    .sort((a, b) => Number(a.created ?? 0) - Number(b.created ?? 0));
  if (!mine.length) return out;
  const ours = mine.filter((r) => (resolution?.refund_id && r.id === resolution.refund_id) || (r.metadata?.kind === "unbooked_refund" && String(r.metadata?.booking_session_id ?? "") === sid));
  const latest = ours.at(-1) ?? null;
  const succeeded = mine.filter((r) => String(r.status ?? "succeeded") === "succeeded");
  const succeededSum = succeeded.reduce((s, r) => s + Number(r.amount), 0);
  const attempt = Number(resolution?.attempt ?? 1);
  let next = null;
  if ((latest && String(latest.status ?? "succeeded") === "succeeded") || (cents > 0 && succeededSum >= cents)) {
    const r = latest && String(latest.status ?? "succeeded") === "succeeded" ? latest : succeeded.at(-1);
    next = { state: "refunded", attempt, refund_id: r.id, refund_cents: succeededSum, last_error: null, note: resolution?.note ?? null };
  } else if (mine.some((r) => ACTIVE.includes(String(r.status)))) {
    const r = [...mine].reverse().find((x) => ACTIVE.includes(String(x.status)));
    next = { state: "refund_pending", attempt, refund_id: r.id, refund_cents: Number(r.amount), last_error: null, note: resolution?.note ?? null };
  } else if (latest && FAILED.includes(String(latest.status))) {
    const reason = String(latest.failure_reason || latest.status);
    // the attempt that failed is in the refund's metadata: the next one is one more (a repeated event raises nothing)
    const failedAttempt = Number(latest.metadata?.attempt);
    const nextAttempt = Math.max(attempt, (Number.isSafeInteger(failedAttempt) && failedAttempt >= 1 ? failedAttempt : attempt) + 1);
    if (before === "open" && resolution?.last_error && resolution.refund_id === latest.id) return out; // reported already
    next = { state: "open", attempt: nextAttempt, refund_id: latest.id, refund_cents: null, last_error: reason, note: resolution?.note ?? null };
    out.failed = reason;
  }
  if (!next) return out;
  if (resolution && String(resolution.state) === next.state && Number(resolution.attempt) === next.attempt && (resolution.refund_id ?? null) === (next.refund_id ?? null) && (resolution.last_error ?? null) === (next.last_error ?? null) && Number(resolution.refund_cents ?? -1) === Number(next.refund_cents ?? -1)) { out.failed = null; return out; }
  await saveUnbooked(c, ownerId, session, resolution, next, { actor, action: `unbooked_payment.${next.state === "open" ? "refund_failed" : next.state}`, now });
  return { ...out, state: next.state, changed: true };
}

/** The not-closed `paid_no_room` holds with a Stripe PaymentIntent (for the reconcile). */
export async function openUnbookedPayments(q, ownerId) {
  return (await q.query(`SELECT s.id,s.guest_first_name,s.guest_last_name,s.check_in,s.unbooked_payment_reference AS ref,s.unbooked_payment_cents AS cents,s.updated_at AS paid_at,COALESCE(r.state,'open') AS state,r.last_error
    FROM booking_sessions s LEFT JOIN unbooked_payment_resolutions r ON r.owner_id=s.owner_id AND r.session_id=s.id
    WHERE s.owner_id=$1 AND s.status='paid_no_room' AND COALESCE(r.state,'open') NOT IN ('refunded','resolved') ORDER BY s.updated_at LIMIT 50`, [ownerId])).rows;
}
