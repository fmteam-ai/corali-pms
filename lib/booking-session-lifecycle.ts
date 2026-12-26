import type { PoolClient } from "pg";
import { roomBooked, roomHeld } from "../scripts/room-hold-core.mjs";
import { enqueueAvailability } from "@/lib/channel-sync";
import { pushNotification } from "@/lib/pms-notifications";
import { loadBookingBreakdown } from "../scripts/booking-breakdown-core.mjs";

type Queryable = Pick<PoolClient, "query">;

/** Final states a payment hold can end in without a booking. Only a `payment_pending` hold blocks rooms. */
export type ReleaseReason = "payment_cancelled" | "expired" | "payment_failed";

/** Checkout creation limits (each checkout holds rooms): per IP and per guest email, in a 15-minute window. */
export const checkoutLimits = { perIp: 8, perEmail: 4, windowMs: 15 * 60_000, blockMs: 15 * 60_000 };

/** How long a hold is kept while Stripe reports an asynchronous payment (bank debit etc.) as still processing. */
export const ASYNC_HOLD_MS = 72 * 60 * 60_000;

/** Guest-facing state of a checkout, derived from the stored hold; never exposes other guests' data. */
/**
 * `checking`: the hold's time is up but Stripe could not be asked whether the guest paid — shown like `processing`
 * (never «try again»): the guest is emailed once the payment is confirmed.
 */
export type GuestCheckoutState = "processing" | "checking" | "confirmed" | "cancelled" | "expired" | "failed" | "needs_attention" | "unknown";

export function guestCheckoutState(status: string, recoveryDueAt: number, now = Date.now()): GuestCheckoutState {
  if (status === "completed") return "confirmed";
  if (status === "payment_pending") return recoveryDueAt > now ? "processing" : "expired";
  if (status === "payment_cancelled") return "cancelled";
  if (status === "expired") return "expired";
  if (status === "payment_failed" || status === "payment_creation_failed") return "failed";
  if (status === "paid_no_room") return "needs_attention";
  return "unknown";
}

/**
 * Release a hold so the rooms can be sold again. Only a hold that is still `payment_pending` changes, so a late
 * release can never undo a completed booking. Returns true when this call released it.
 */
export async function releaseHold(client: Queryable, ownerId: string, sessionId: number, reason: ReleaseReason, now = Date.now()): Promise<boolean> {
  const r = await client.query(
    `UPDATE booking_sessions SET status=$3,updated_at=$4 WHERE owner_id=$1 AND id=$2 AND status='payment_pending' RETURNING check_in,check_out`,
    [ownerId, sessionId, reason, now],
  );
  if (!r.rowCount) return false;
  await enqueueAvailability(client, ownerId, String(r.rows[0].check_in), String(r.rows[0].check_out), `hold_${reason}`);
  return true;
}

/** Stripe accepted an asynchronous payment that is still processing: keep the rooms held while it settles. */
export async function extendHoldForAsyncPayment(client: Queryable, ownerId: string, sessionId: number, now = Date.now()): Promise<boolean> {
  const r = await client.query(
    `UPDATE booking_sessions SET recovery_due_at=GREATEST(recovery_due_at,$3::bigint),async_pending_at=COALESCE(async_pending_at,$4::bigint),updated_at=$4 WHERE owner_id=$1 AND id=$2 AND status='payment_pending'`,
    [ownerId, sessionId, now + ASYNC_HOLD_MS, now],
  );
  return Boolean(r.rowCount);
}

/**
 * True when the session's rooms are free for its dates: no live booking and no other guest's active hold.
 * Used before honouring a payment that arrives after its own hold has ended (no overbooking on late confirmation).
 */
export async function roomsStillFree(client: Queryable, ownerId: string, source: { id: number; room_allocations: string; check_in: string; check_out: string }, now = Date.now()): Promise<boolean> {
  // Directive §3: the shared definition (scripts/room-hold-core.mjs), incl. confirmed late check-outs.
  const roomIds = JSON.parse(source.room_allocations) as number[];
  for (const roomId of roomIds) {
    if ((await roomBooked(client, ownerId, roomId, source.check_in, source.check_out)) || (await roomHeld(client, ownerId, roomId, source.check_in, source.check_out, now, Number(source.id)))) return false;
  }
  return true;
}

/**
 * A payment was secured but no room can be given (hold ended and the room was sold meanwhile, or a conflicting booking
 * appeared). Record it once, never create a booking, and tell staff to contact the guest and refund.
 */
export async function recordPaidWithoutRoom(client: Queryable, ownerId: string, sessionId: number, payment: { provider: string; reference: string; amountCents: number }, now = Date.now()): Promise<boolean> {
  // payment_transactions needs a booking; the unbooked payment is kept on the hold itself until staff resolve it.
  const r = await client.query(
    `UPDATE booking_sessions SET status='paid_no_room',unbooked_payment_provider=$3,unbooked_payment_reference=$4,unbooked_payment_cents=$5,updated_at=$6 WHERE owner_id=$1 AND id=$2 AND status<>'completed' AND status<>'paid_no_room' RETURNING guest_first_name,guest_last_name,check_in,check_out`,
    [ownerId, sessionId, payment.provider, payment.reference, payment.amountCents, now],
  );
  if (!r.rowCount) return false;
  const s = r.rows[0];
  await pushNotification(client, ownerId, {
    kind: "payment",
    titleEl: `ΠΡΟΣΟΧΗ: πληρωμή χωρίς διαθέσιμο δωμάτιο · ${s.guest_first_name} ${s.guest_last_name} · ${s.check_in} → ${s.check_out}. Επικοινωνήστε με τον πελάτη για εναλλακτική ή επιστροφή χρημάτων.`,
    titleEn: `ATTENTION: payment without an available room · ${s.guest_first_name} ${s.guest_last_name} · ${s.check_in} → ${s.check_out}. Contact the guest for an alternative or a refund.`,
    link: "/pms/payments",
  });
  return true;
}

/** Result of asking the payment provider to close an open checkout. */
export type ProviderExpireResult = "expired" | "complete" | "unknown";

/**
 * The guest pressed "back/cancel" on the payment page. The provider checkout is closed first, so it can never be paid
 * after the rooms are released; only then is the hold released. If the provider says it was already paid, or cannot
 * be reached, nothing is released and the normal confirmation (or the 31-minute expiry) decides.
 */
export async function cancelCheckout(
  client: Queryable, ownerId: string, token: string, expireAtProvider: (providerSessionId: string) => Promise<ProviderExpireResult>, now = Date.now(),
): Promise<GuestCheckoutState> {
  const r = await client.query(`SELECT id,status,recovery_due_at,provider_session_id FROM booking_sessions WHERE owner_id=$1 AND token=$2`, [ownerId, token]);
  const row = r.rows[0];
  if (!row) return "unknown";
  if (row.status !== "payment_pending") return guestCheckoutState(String(row.status), Number(row.recovery_due_at), now);
  const outcome = row.provider_session_id ? await expireAtProvider(String(row.provider_session_id)) : "expired";
  if (outcome !== "expired") return "processing";
  await releaseHold(client, ownerId, Number(row.id), "payment_cancelled", now);
  const after = await client.query(`SELECT status,recovery_due_at FROM booking_sessions WHERE id=$1`, [row.id]);
  return guestCheckoutState(String(after.rows[0].status), Number(after.rows[0].recovery_due_at), now);
}

/** The provider's checkout as far as the return page needs it (Stripe Checkout Session: status, payment_status). */
export type ProviderCheckout = { status?: string | null; payment_status?: string | null };
/** Reads the provider's checkout; null (or a throw) when it cannot be asked (no key, provider failing). */
export type ProviderCheckoutReader = (providerSessionId: string) => Promise<ProviderCheckout | null>;

/**
 * A hold whose time is up (or released by the sweep, no booking made) is not «not completed» until the provider says
 * its checkout expired: the guest may have paid while the webhook is late. Complete (paid, nothing to pay, or still on
 * its way: bank debit, card hold) or still open → `processing`; provider not reachable → `checking`; expired → as stored.
 */
async function storedOrProvider(state: GuestCheckoutState, row: Record<string, unknown>, read?: ProviderCheckoutReader): Promise<GuestCheckoutState> {
  if (state !== "expired" || !read || !row.provider_session_id || row.reference) return state;
  const page = await Promise.resolve().then(() => read(String(row.provider_session_id))).catch(() => null);
  if (!page) return "checking";
  if (page.status === "expired") return "expired";
  return page.status === "complete" || page.status === "open" ? "processing" : "checking";
}

/**
 * What the paid part of the thank-you page shows, from what fulfilment recorded on the stay's reservations (not the
 * checkout amount): `paid` (booking totals − balances), `authorized` (held on the card, charged only when captured),
 * `card_saved` (a guarantee, nothing charged), `checking` (a deposit held for staff: refunded / disputed / not verified).
 */
async function recordedPayment(client: Queryable, ownerId: string, firstBookingId: unknown) {
  const stay = `SELECT x.id FROM bookings me JOIN bookings x ON x.owner_id=me.owner_id AND (x.id=me.id OR (me.booking_session_id IS NOT NULL AND x.booking_session_id=me.booking_session_id)) WHERE me.owner_id=$1 AND me.id=$2`;
  const totals = (await client.query(`SELECT COALESCE(SUM(total_cents),0)::bigint AS total,COALESCE(SUM(GREATEST(balance_cents,0)),0)::bigint AS balance,COALESCE(SUM(GREATEST(total_cents-balance_cents,0)),0)::bigint AS paid FROM bookings WHERE owner_id=$1 AND id IN (${stay})`, [ownerId, firstBookingId])).rows[0];
  const rows = (await client.query(`SELECT status,amount_cents FROM payment_transactions WHERE owner_id=$1 AND booking_id IN (${stay}) AND provider='stripe'`, [ownerId, firstBookingId])).rows;
  const has = (status: string) => rows.some((r) => String(r.status) === status);
  const heldCents = rows.filter((r) => r.status === "authorized" || r.status === "capturing").reduce((a, r) => a + Number(r.amount_cents), 0);
  const paymentMode = has("unknown") ? "checking" as const : heldCents > 0 ? "authorized" as const : has("card_saved") ? "card_saved" as const : "paid" as const;
  return { paymentMode, totalCents: Number(totals?.total ?? 0), paidCents: Number(totals?.paid ?? 0), balanceCents: Number(totals?.balance ?? 0), ...(paymentMode === "authorized" ? { heldCents } : {}) };
}

/**
 * What the return page may show: state, the booking reference once confirmed, the stay dates. Nothing else.
 * `readProvider`: asks the payment provider about a hold whose time is up (storedOrProvider); without it the stored state.
 */
export async function checkoutStatusForGuest(client: Queryable, ownerId: string, token: string, now = Date.now(), readProvider?: ProviderCheckoutReader, lang = "en") {
  const r = await client.query(
    `SELECT s.status,s.recovery_due_at,s.check_in,s.check_out,s.guests,s.children,s.rooms_count,s.guest_first_name,s.total_cents,s.payable_cents,s.provider_session_id,s.fulfilled_booking_id,b.reference FROM booking_sessions s LEFT JOIN bookings b ON b.owner_id=s.owner_id AND b.id=s.fulfilled_booking_id WHERE s.owner_id=$1 AND s.token=$2`,
    [ownerId, token],
  );
  const row = r.rows[0];
  if (!row) return { state: "unknown" as GuestCheckoutState };
  const state = await storedOrProvider(guestCheckoutState(String(row.status), Number(row.recovery_due_at), now), row, readProvider);
  const base = { state, checkIn: String(row.check_in), checkOut: String(row.check_out), adults: Number(row.guests), children: Number(row.children ?? 0), rooms: Number(row.rooms_count ?? 1) };
  if (state !== "confirmed") return { ...base, reference: null };
  // Thank-you page: only the guest's own confirmed stay (the token is the unguessable one from the return URL).
  const money = row.fulfilled_booking_id ? await recordedPayment(client, ownerId, row.fulfilled_booking_id) : { paymentMode: "checking" as const, totalCents: Number(row.total_cents), paidCents: 0, balanceCents: Number(row.total_cents) };
  // owner 26/12/2026: the full price breakdown of the whole stay (every room of the checkout), from the folio
  const breakdown = row.fulfilled_booking_id ? await stayBreakdown(client, ownerId, Number(row.fulfilled_booking_id), lang).catch(() => null) : null;
  return { ...base, reference: row.reference ? String(row.reference) : null, firstName: String(row.guest_first_name ?? "").slice(0, 60), ...money, ...(breakdown ? { breakdown } : {}) };
}

/** Price breakdown of a booking's whole stay (the rooms of the same online checkout, not cancelled). */
export async function stayBreakdown(client: Queryable, ownerId: string, bookingId: number, lang: string) {
  const ids = (await client.query(`SELECT x.id FROM bookings me JOIN bookings x ON x.owner_id=me.owner_id AND (x.id=me.id OR (me.booking_session_id IS NOT NULL AND x.booking_session_id=me.booking_session_id)) WHERE me.owner_id=$1 AND me.id=$2 AND (x.id=me.id OR x.status NOT IN ('cancelled','no_show')) ORDER BY x.id`, [ownerId, bookingId])).rows.map((r) => Number(r.id));
  return loadBookingBreakdown((t, v) => client.query(t, v as unknown[]), ownerId, ids, lang);
}
